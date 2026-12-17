// Bridge the host Forge panel's Git commands into the WSL world.
//
// Forge inspects a Session's checkout through `ctx.subprocess` and confines
// non-dangerous commands with `ctx.sandbox`. On a WSL workspace the checkout
// path is a `\\wsl.localhost\...` UNC path:
//
// - the Windows ACL sandbox cannot open a security descriptor on the 9P share
//   (`GetNamedSecurityInfoW` fails with Win32 error 1), so every git command
//   fails before it starts;
// - even an unconfined Windows git refuses the share as "dubious ownership"
//   because its files belong to the distribution user, not a Windows SID.
//
// This module keeps the Host's path vocabulary (the Forge panel resolves and
// displays UNC paths) but runs Forge's Git commands with the distribution's
// own git. It bypasses the Windows ACL wrapper only for Forge's distinctive
// git argv on a WSL UNC workspace, and intercepts the matching subprocess
// spawn to execute it through the WSL broker. Absolute paths printed by git
// (`rev-parse --show-toplevel`, `--absolute-git-dir`, ...) are translated
// back to UNC so the Host filesystem can resolve them. Non-Forge commands and
// non-WSL workspaces are left untouched.

import { randomBytes } from 'node:crypto'
import { registry } from './registry.mjs'
import { userFor } from './settings.mjs'

const ORIGINAL = Symbol.for('cordis.original')
const SUBPROCESS_PATCH = Symbol.for('dsh-wsl/forge-git-subprocess')
const SANDBOX_PATCH = Symbol.for('dsh-wsl/forge-git-sandbox')
const GIT_EXE = /(^|[\\/])git(?:\.exe)?$/i
const FORGE_PREFIX_MARKERS = ['--no-optional-locks', 'core.hooksPath=/dev/null', 'core.fsmonitor=false']
const PATH_QUERY_FLAGS = ['--show-toplevel', '--absolute-git-dir', '--git-common-dir', '--git-dir', '--path-format=absolute']

function unwrap(value) {
  if (!value || (typeof value !== 'object' && typeof value !== 'function')) return value
  try { return value[ORIGINAL] ?? value } catch { return value }
}

/**
 * Parse a Windows WSL UNC path, including `\\wsl$\...`, forward-slash forms,
 * and the extended `\\?\UNC\...` spelling.
 * @param {unknown} value - path candidate.
 * @returns {{distro: string, linuxPath: string} | null} parsed target, or null.
 */
export function parseWslUnc(value) {
  const raw = String(value ?? '')
  if (raw.length === 0) return null
  const extended = /^\\\\\?\\UNC\\(?:wsl\.localhost|wsl\$)\\([^\\]+)(?:\\(.*))?$/i.exec(raw)
  if (extended) {
    return { distro: extended[1], linuxPath: '/' + (extended[2] ?? '').replace(/\\/g, '/') }
  }
  const normal = /^[\\/]{2}\??(?:wsl\.localhost|wsl\$)[\\/]([^\\/]+)(?:[\\/](.*))?$/i.exec(raw)
  if (!normal) return null
  return { distro: normal[1], linuxPath: '/' + (normal[2] ?? '').replace(/\\/g, '/') }
}

/** Convert a Linux absolute path into the `\\wsl.localhost\<distro>\...` spelling. */
export function linuxToWslUnc(distro, linuxPath) {
  const rest = String(linuxPath ?? '').replace(/^\/+/, '').replace(/\//g, '\\')
  return `\\\\wsl.localhost\\${distro}${rest === '' ? '' : `\\${rest}`}`
}

/**
 * Whether argv belongs to the host Forge panel's Git calls. The markers are
 * Forge's fixed `--no-optional-locks ... core.hooksPath=/dev/null` prefix;
 * workspace-changes and other host callers use different argv and must stay
 * on the Windows subprocess provider.
 * @param {readonly string[] | undefined} argv
 */
export function isForgeGitArgv(argv) {
  if (!Array.isArray(argv) || argv.length === 0) return false
  if (!GIT_EXE.test(String(argv[0] ?? ''))) return false
  return FORGE_PREFIX_MARKERS.every((marker) => argv.includes(marker))
}

/** Whether a Forge git call prints absolute filesystem paths that need translating to UNC. */
export function isPathQueryArgs(args) {
  return Array.isArray(args) && args.includes('rev-parse')
    && PATH_QUERY_FLAGS.some((flag) => args.includes(flag))
}

/**
 * Translate absolute Linux path lines in a git path-query result into UNC
 * paths. Other output is byte-for-byte untouched.
 */
export function translateGitPathOutput(text, distro) {
  const value = String(text ?? '')
  if (!distro) return value
  return value.replace(/(^|\n)(\/[^\n\r]*)/g, (match, lead, pathLine) => {
    if (!pathLine.startsWith('/')) return match
    return lead + linuxToWslUnc(distro, pathLine)
  })
}

function translateArg(arg) {
  const parsed = parseWslUnc(arg)
  return parsed ? parsed.linuxPath : arg
}

function cleanEnv(env) {
  const out = {}
  for (const [key, value] of Object.entries(env ?? {})) {
    if (typeof value !== 'string') continue
    if (/^(?:path|pathext)$/i.test(key)) continue
    out[key] = value
  }
  return out
}

function maxBytesOf(mode, fallback) {
  return mode && typeof mode === 'object' && Number.isFinite(mode.maxBytes) && mode.maxBytes >= 0
    ? mode.maxBytes
    : fallback
}

function outputReader(getText, getLossy) {
  return {
    readFrom(fromByte = 0) {
      const text = getText()
      if (fromByte !== 0) return { text: '', nextOffset: fromByte, lossy: false }
      return { text, nextOffset: Buffer.byteLength(text, 'utf8'), lossy: getLossy() }
    },
  }
}

/**
 * Install the WSL Forge Git bridge on the host context's `subprocess` and
 * `sandbox` services. Services may be mounted after this plugin row; both
 * direct lookup and the `internal/service` event are handled.
 *
 * @param {object} ctx - host context with `get` and optional `on`.
 * @param {object} [options] - test seams and diagnostics.
 * @param {(distro: string, user: string) => { call: Function }} [options.brokerFor]
 * @param {(distro: string) => string} [options.userFor]
 * @param {(message: string) => void} [options.warn]
 * @returns {{ installed: boolean, subprocess: boolean, sandbox: boolean, status: () => object, stats: () => object, dispose: () => void }}
 */
export function installWslForgeGit(ctx, options = {}) {
  const brokerFor = options.brokerFor ?? ((distro, user) => registry.get(distro, user))
  const userOf = options.userFor ?? userFor
  const disposers = []
  const state = { subprocess: false, sandbox: false }
  const stats = { spawns: 0, confined: 0, errors: 0, aborted: 0 }
  let seq = 0

  const spawnWslGit = (spec, target) => {
    const args = spec.argv.slice(1)
    const pathQuery = isPathQueryArgs(args)
    const stdout = spec.stdio?.stdout
    const stderr = spec.stdio?.stderr
    const outCap = maxBytesOf(stdout, 1 << 20)
    const errCap = maxBytesOf(stderr, 1 << 20)
    const stdinMode = spec.stdio?.stdin
    const input = stdinMode && typeof stdinMode === 'object' && typeof stdinMode.data === 'string'
      ? stdinMode.data
      : undefined
    const token = `forge-git-${++seq}-${process.pid}-${randomBytes(4).toString('hex')}`
    const broker = brokerFor(target.distro, userOf(target.distro))
    const controller = new AbortController()
    let settled = false
    let aborted = false
    let stdoutText = ''
    let stderrText = ''
    let stdoutLossy = false
    let stderrLossy = false
    let resolveDone
    let rejectDone
    const done = new Promise((resolve, reject) => { resolveDone = resolve; rejectDone = reject })
    done.catch(() => {})

    const finish = (outcome, error) => {
      if (settled) return
      settled = true
      spec.signal?.removeEventListener('abort', onAbort)
      if (error !== undefined) rejectDone(error)
      else resolveDone(outcome)
    }
    const terminate = () => {
      if (aborted) return
      aborted = true
      stats.aborted += 1
      controller.abort()
      try { broker.call('abortExec', { token }).catch(() => {}) } catch {}
      finish({ exitCode: null, signal: 'SIGTERM' })
    }
    const onAbort = () => terminate()
    if (spec.signal?.aborted) throw Object.assign(new Error('subprocess-wsl: aborted'), { code: 'SUBPROCESS_ABORTED' })
    spec.signal?.addEventListener('abort', onAbort, { once: true })
    stats.spawns += 1

    const linuxArgs = args.map(translateArg)
    const request = {
      argv: ['git', ...linuxArgs],
      cwd: target.linuxPath,
      env: cleanEnv(spec.env),
      stdin: input === undefined ? '' : input,
      stdinData: input !== undefined,
      stdoutMaxBytes: outCap,
      stderrMaxBytes: errCap,
      token,
    }
    let call
    try { call = broker.call('exec', request, { signal: controller.signal }) } catch (error) { call = Promise.reject(error) }
    Promise.resolve(call).then((result) => {
      if (settled) return
      const rawOut = String(result?.out ?? '')
      const rawErr = String(result?.err ?? '')
      stdoutText = pathQuery ? translateGitPathOutput(rawOut, target.distro) : rawOut
      stderrText = rawErr
      const combinedTruncated = result?.truncated === true
      stdoutLossy = result?.outTruncated === true || (result?.outTruncated === undefined && combinedTruncated)
      stderrLossy = result?.errTruncated === true || (result?.errTruncated === undefined && combinedTruncated)
      finish({
        exitCode: typeof result?.code === 'number' ? result.code : null,
        signal: result?.signal ?? null,
      })
    }, (error) => {
      if (settled) return
      stats.errors += 1
      finish(null, error)
    })

    return {
      stdin: undefined,
      stdout: undefined,
      stderr: undefined,
      control: undefined,
      collected: {
        stdout: outputReader(() => stdoutText, () => stdoutLossy),
        stderr: outputReader(() => stderrText, () => stderrLossy),
      },
      done,
      terminate,
      async waitForExit() { return true },
    }
  }

  const installSubprocess = (service) => {
    const raw = unwrap(service)
    if (!raw || typeof raw.spawn !== 'function') return false
    if (raw[SUBPROCESS_PATCH] === true) {
      state.subprocess = true
      return true
    }
    const original = raw.spawn
    const hadOwn = Object.prototype.hasOwnProperty.call(raw, 'spawn')
    const descriptor = hadOwn ? Object.getOwnPropertyDescriptor(raw, 'spawn') : undefined
    const wrapped = function spawnWslForgeGit(spec) {
      let target = null
      try {
        target = parseWslUnc(spec?.cwd)
      } catch {}
      if (!target || !isForgeGitArgv(spec?.argv)) return original.call(raw, spec)
      if (spec?.stdio?.stdout && typeof spec.stdio.stdout !== 'object') return original.call(raw, spec)
      if (spec?.stdio?.stderr && typeof spec.stdio.stderr !== 'object') return original.call(raw, spec)
      return spawnWslGit(spec, target)
    }
    try {
      Object.defineProperty(raw, 'spawn', {
        configurable: true, enumerable: false, writable: true, value: wrapped,
      })
    } catch {
      return false
    }
    try {
      Object.defineProperty(raw, SUBPROCESS_PATCH, {
        configurable: true, enumerable: false, writable: true, value: true,
      })
    } catch {}
    state.subprocess = true
    const dispose = () => {
      if (raw.spawn === wrapped) {
        if (hadOwn && descriptor) Object.defineProperty(raw, 'spawn', descriptor)
        else DeleteKey(raw, 'spawn')
      }
      try { delete raw[SUBPROCESS_PATCH] } catch {}
      state.subprocess = false
    }
    disposers.push(dispose)
    return true
  }

  const installSandbox = (service) => {
    const raw = unwrap(service)
    if (!raw || typeof raw.confine !== 'function') return false
    if (raw[SANDBOX_PATCH] === true) {
      state.sandbox = true
      return true
    }
    const original = raw.confine
    const hadOwn = Object.prototype.hasOwnProperty.call(raw, 'confine')
    const descriptor = hadOwn ? Object.getOwnPropertyDescriptor(raw, 'confine') : undefined
    const wrapped = async function confineWslForgeGit(argv, policy, signal) {
      if (state.subprocess && isForgeGitArgv(argv) && parseWslUnc(policy?.workspaceRoot)) {
        stats.confined += 1
        return {
          argv: [...argv],
          enforcement: 'partial',
          denialSignatures: [],
          runnerFailureRules: [],
        }
      }
      return original.call(raw, argv, policy, signal)
    }
    try {
      Object.defineProperty(raw, 'confine', {
        configurable: true, enumerable: false, writable: true, value: wrapped,
      })
    } catch {
      return false
    }
    try {
      Object.defineProperty(raw, SANDBOX_PATCH, {
        configurable: true, enumerable: false, writable: true, value: true,
      })
    } catch {}
    state.sandbox = true
    const dispose = () => {
      if (raw.confine === wrapped) {
        if (hadOwn && descriptor) Object.defineProperty(raw, 'confine', descriptor)
        else DeleteKey(raw, 'confine')
      }
      try { delete raw[SANDBOX_PATCH] } catch {}
      state.sandbox = false
    }
    disposers.push(dispose)
    return true
  }

  const attach = (name, install) => {
    let current
    try { current = ctx.get(name) } catch { current = undefined }
    if (current && install(current)) return
    const off = ctx.on?.('internal/service', (serviceName, value) => {
      if (serviceName === name) install(value)
    })
    if (typeof off === 'function') disposers.push(off)
  }
  attach('subprocess', installSubprocess)
  attach('sandbox', installSandbox)

  const status = () => ({
    installed: state.subprocess && state.sandbox,
    subprocess: state.subprocess,
    sandbox: state.sandbox,
    stats: { ...stats },
  })
  return {
    get installed() { return state.subprocess && state.sandbox },
    get subprocess() { return state.subprocess },
    get sandbox() { return state.sandbox },
    status,
    stats: () => ({ ...stats }),
    dispose() {
      for (const dispose of disposers.splice(0).reverse()) {
        try { dispose() } catch {}
      }
    },
  }
}

function DeleteKey(object, key) {
  try { delete object[key] } catch {}
}
