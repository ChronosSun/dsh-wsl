// Host Forge Git bridge for WSL workspaces: pure unit tests with a fake
// broker/subprocess/sandbox (no distribution needed).
// Run: node test/forge-git-wsl.test.mjs
import assert from 'node:assert/strict'
import {
  installWslForgeGit,
  isForgeGitArgv,
  isPathQueryArgs,
  linuxToWslUnc,
  parseWslUnc,
  translateGitPathOutput,
} from '../src/forge-git-wsl.mjs'

const ORIGINAL = Symbol.for('cordis.original')
const DISTRO = 'Ubuntu-24.04'
const USER = 'alice'
const ROOT = '/home/alice/repo'
const UNC = '\\\\wsl.localhost\\Ubuntu-24.04\\home\\alice\\repo'
const PREFIX = ['--no-optional-locks', '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false']
const GIT = 'D:\\Git\\cmd\\git.exe'

let failed = 0
function check(label, actual, expected) {
  let ok = true
  try { assert.deepEqual(actual, expected) } catch { ok = false }
  if (!ok) failed += 1
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}`)
  if (!ok) console.log(`      expected=${JSON.stringify(expected)} actual=${JSON.stringify(actual)}`)
}
function checkTrue(label, value) { check(label, Boolean(value), true) }

// Path parsing and translation.
check('parse wsl.localhost UNC', parseWslUnc(UNC), { distro: DISTRO, linuxPath: ROOT })
check('parse wsl$ UNC', parseWslUnc('\\\\wsl$\\Ubuntu-22.04\\srv\\app'), { distro: 'Ubuntu-22.04', linuxPath: '/srv/app' })
check('parse forward-slash UNC', parseWslUnc('//wsl.localhost/Ubuntu-24.04/home/a'), { distro: 'Ubuntu-24.04', linuxPath: '/home/a' })
check('parse extended UNC', parseWslUnc('\\\\?\\UNC\\wsl.localhost\\Ubuntu-24.04\\home\\a'), { distro: 'Ubuntu-24.04', linuxPath: '/home/a' })
check('parse distro root UNC', parseWslUnc('\\\\wsl.localhost\\Ubuntu-24.04'), { distro: 'Ubuntu-24.04', linuxPath: '/' })
check('ignore Windows drive path', parseWslUnc('C:\\repo'), null)
check('ignore Linux path', parseWslUnc('/home/alice/repo'), null)
check('linux path back to UNC', linuxToWslUnc(DISTRO, ROOT), UNC)
check('path output becomes UNC', translateGitPathOutput(`${ROOT}\n`, DISTRO), `${UNC}\n`)
check('path output keeps CRLF', translateGitPathOutput(`${ROOT}/.git\r\n`, DISTRO), `${UNC}\\.git\r\n`)
check('ordinary status output untouched', translateGitPathOutput(' M src/a.ts\n', DISTRO), ' M src/a.ts\n')
check('path lines inside a single output translated', translateGitPathOutput(`${ROOT}\n${ROOT}/.git\n`, DISTRO), `${UNC}\n${UNC}\\.git\n`)

// Forge argv recognition stays narrow.
const forgeArgv = [GIT, ...PREFIX, 'rev-parse', '--show-toplevel']
check('recognizes Forge git argv', isForgeGitArgv(forgeArgv), true)
check('recognizes bare git and .exe', isForgeGitArgv(['git', ...PREFIX, 'status']), true)
check('rejects plain host git argv', isForgeGitArgv([GIT, 'rev-parse', '--show-toplevel']), false)
check('rejects non-git program', isForgeGitArgv(['node.exe', ...PREFIX, 'status']), false)
check('recognizes refs path query', isPathQueryArgs([...PREFIX, 'rev-parse', '--path-format=absolute', '--git-common-dir']), true)
check('refs query is not a path query', isPathQueryArgs([...PREFIX, 'rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}']), false)
check('status is not a path query', isPathQueryArgs([...PREFIX, 'status', '--porcelain']), false)

// Fake service pair: the original calls are deliberately hostile so wrongly
// routed commands make the test fail loudly.
const originalCalls = []
function makeServices() {
  const raw = {
    spawn(spec) {
      originalCalls.push(spec)
      return { original: true }
    },
    async confine(argv, policy) {
      throw new Error(`windows-acl workspace grant failed for ${policy?.workspaceRoot}`)
    },
  }
  return raw
}

function makeCtx(subprocess, sandbox) {
  const listeners = new Map()
  return {
    get(name) {
      if (name === 'subprocess') return subprocess
      if (name === 'sandbox') return sandbox
      return undefined
    },
    on(name, fn) {
      listeners.set(name, fn)
      return () => listeners.delete(name)
    },
    listeners,
  }
}

function makeBroker(handler) {
  const calls = []
  const broker = {
    calls,
    call(op, args, options) {
      calls.push({ op, args, options })
      if (op === 'exec') return handler(args)
      if (op === 'abortExec') return Promise.resolve({ aborted: true })
      return Promise.resolve(undefined)
    },
  }
  return broker
}

const raw = makeServices()
const initialSpawn = raw.spawn
const initialConfine = raw.confine
const ctx = makeCtx(raw, raw)
const requests = []
const broker = makeBroker((request) => {
  requests.push(request)
  if (request.argv.includes('rev-parse') && request.argv.includes('--show-toplevel')) {
    return Promise.resolve({ code: 0, signal: null, out: `${ROOT}\n`, err: '', outTruncated: false, errTruncated: false })
  }
  if (request.argv.includes('status')) {
    return Promise.resolve({ code: 0, signal: null, out: ' M src/a.ts\n', err: '', outTruncated: false, errTruncated: false })
  }
  if (request.argv.includes('diff')) {
    return Promise.resolve({ code: 128, signal: null, out: '', err: 'fatal: bad revision\n', outTruncated: false, errTruncated: false })
  }
  return Promise.resolve({ code: 0, signal: null, out: '', err: '', outTruncated: false, errTruncated: false })
})
const brokerKeys = []
const patch = installWslForgeGit(ctx, {
  brokerFor: (distro, user) => {
    brokerKeys.push([distro, user])
    return broker
  },
  userFor: () => USER,
  warn: () => {},
})
check('status reports both patches', patch.status().installed, true)
check('subprocess patch flag', patch.subprocess, true)
check('sandbox patch flag', patch.sandbox, true)

// The Windows ACL wrapper is bypassed only for Forge git on a WSL UNC root.
{
  const originalConfine = raw.confine
  const policy = { mode: 'workspace-write', workspaceRoot: UNC }
  const passed = await raw.confine(forgeArgv, policy, new AbortController().signal)
  check('WSL Forge argv bypasses windows-acl', passed.argv, forgeArgv)
  check('bypass does not call original confine', raw.confine === originalConfine, true)
  let failedOnHost = false
  try { await raw.confine(forgeArgv, { ...policy, workspaceRoot: 'C:\\repo' }) } catch { failedOnHost = true }
  check('non-WSL root still uses original confine', failedOnHost, true)
  let failedOnOther = false
  try { await raw.confine([GIT, 'status'], policy) } catch { failedOnOther = true }
  check('non-Forge argv still uses original confine', failedOnOther, true)
}

// Non-Forge spawn calls go to the original provider unchanged.
{
  const originalSpec = {
    argv: [GIT, 'status'],
    cwd: UNC,
    stdio: { stdin: 'ignore', stdout: { maxBytes: 1024 }, stderr: { maxBytes: 1024 } },
    graceMs: 100,
  }
  check('non-Forge spawn untouched', raw.spawn(originalSpec), { original: true })
  check('original spawn recorded', originalCalls.includes(originalSpec), true)
}

// Forge rev-parse --show-toplevel runs in WSL and returns a Host UNC path.
{
  const spec = {
    argv: forgeArgv,
    cwd: UNC,
    env: {
      GIT_CONFIG_COUNT: '0',
      GIT_TERMINAL_PROMPT: '0',
      GIT_OPTIONAL_LOCKS: '0',
      GIT_NO_LAZY_FETCH: '1',
      PATH: 'C:\\Windows\\System32',
      PATHEXT: '.EXE',
    },
    stdio: { stdin: 'ignore', stdout: { maxBytes: 1024 }, stderr: { maxBytes: 512 } },
    graceMs: 100,
  }
  const handle = raw.spawn(spec)
  check('spawn returns a handle synchronously', typeof handle.then, 'undefined')
  const outcome = await handle.done
  check('outcome forwards exit code', outcome, { exitCode: 0, signal: null })
  check('broker key uses distro and configured user', brokerKeys[brokerKeys.length - 1], [DISTRO, USER])
  const request = requests[requests.length - 1]
  check('broker command is Linux git with Forge args', request.argv, ['git', ...PREFIX, 'rev-parse', '--show-toplevel'])
  check('broker cwd is the Linux path', request.cwd, ROOT)
  check('GIT env reaches the Linux child', request.env.GIT_NO_LAZY_FETCH, '1')
  check('Windows PATH does not leak', request.env.PATH, undefined)
  check('Windows PATHEXT does not leak', request.env.PATHEXT, undefined)
  check('stdout and stderr caps are forwarded', [request.stdoutMaxBytes, request.stderrMaxBytes], [1024, 512])
  check('ignored stdin becomes an immediately closed pipe', [request.stdin, request.stdinData], ['', false])
  const stdout = handle.collected.stdout.readFrom(0)
  check('absolute path output is translated to UNC', stdout, {
    text: `${UNC}\n`, nextOffset: Buffer.byteLength(`${UNC}\n`), lossy: false,
  })
  check('stderr reader is present', handle.collected.stderr.readFrom(0).text, '')
  check('handle has no raw piped streams', [handle.stdin, handle.stdout, handle.stderr, handle.control], [undefined, undefined, undefined, undefined])
}

// A status listing is not a path query, so its output stays untouched.
{
  const handle = raw.spawn({
    argv: [GIT, ...PREFIX, 'status', '--porcelain'],
    cwd: UNC,
    env: {},
    stdio: { stdin: 'ignore', stdout: { maxBytes: 1024 }, stderr: { maxBytes: 512 } },
    graceMs: 100,
  })
  const outcome = await handle.done
  check('status outcome ok', outcome, { exitCode: 0, signal: null })
  check('status output untouched', handle.collected.stdout.readFrom(0).text, ' M src/a.ts\n')
}

// Non-zero exits stay structured for Forge to classify.
{
  const handle = raw.spawn({
    argv: [GIT, ...PREFIX, 'diff', '--', 'a.ts'],
    cwd: UNC,
    env: {},
    stdio: { stdin: 'ignore', stdout: { maxBytes: 1024 }, stderr: { maxBytes: 512 } },
    graceMs: 100,
  })
  const outcome = await handle.done
  check('non-zero exit is reported, not thrown', outcome, { exitCode: 128, signal: null })
  check('stderr text survives', handle.collected.stderr.readFrom(0).text, 'fatal: bad revision\n')
}

// A UNC path passed as an argument is translated too.
{
  await raw.spawn({
    argv: [GIT, ...PREFIX, 'diff', '--', '\\\\wsl.localhost\\Ubuntu-24.04\\home\\alice\\repo\\a.ts'],
    cwd: UNC,
    env: {},
    stdio: { stdin: 'ignore', stdout: { maxBytes: 1024 }, stderr: { maxBytes: 512 } },
    graceMs: 100,
  }).done
  check('UNC arg translated to Linux path', requests[requests.length - 1].argv.at(-1), '/home/alice/repo/a.ts')
}

// Independent stdout/stderr truncation flags become reader.lossy.
{
  for (const [label, result, wantOut, wantErr] of [
    ['stdout only', { code: 0, signal: null, out: 'partial', err: 'short', outTruncated: true, errTruncated: false }, true, false],
    ['stderr only', { code: 0, signal: null, out: 'short', err: 'partial', outTruncated: false, errTruncated: true }, false, true],
    ['legacy combined flag', { code: 0, signal: null, out: 'short', err: 'short', truncated: true }, true, true],
  ]) {
    const truncating = makeBroker(() => Promise.resolve(result))
    const raw2 = makeServices()
    const patch2 = installWslForgeGit(makeCtx(raw2, raw2), { brokerFor: () => truncating, userFor: () => USER, warn: () => {} })
    const h = raw2.spawn({
      argv: [GIT, ...PREFIX, 'status'],
      cwd: UNC,
      env: {},
      stdio: { stdin: 'ignore', stdout: { maxBytes: 5 }, stderr: { maxBytes: 5 } },
      graceMs: 100,
    })
    await h.done
    check(`${label}: stdout lossy`, h.collected.stdout.readFrom(0).lossy, wantOut)
    check(`${label}: stderr lossy`, h.collected.stderr.readFrom(0).lossy, wantErr)
    patch2.dispose()
  }
}

// A broker failure rejects `done` with the error.
{
  const failing = makeBroker(() => Promise.reject(new Error('broker unavailable')))
  const raw3 = makeServices()
  const patch3 = installWslForgeGit(makeCtx(raw3, raw3), { brokerFor: () => failing, userFor: () => USER, warn: () => {} })
  const h = raw3.spawn({
    argv: [GIT, ...PREFIX, 'status'],
    cwd: UNC,
    env: {},
    stdio: { stdin: 'ignore', stdout: { maxBytes: 5 }, stderr: { maxBytes: 5 } },
    graceMs: 100,
  })
  let message = ''
  try { await h.done } catch (error) { message = error.message }
  check('broker rejection reaches done', message, 'broker unavailable')
  check('error counter increments', patch3.stats().errors, 1)
  patch3.dispose()
}

// Abort/terminate settles done promptly and asks the helper to kill the child.
{
  let release
  const pending = new Promise((resolve) => { release = resolve })
  const hanging = makeBroker((request) => {
    // A late completion must be ignored after abort.
    setTimeout(() => release({ code: 0, out: 'late', err: '', outTruncated: false, errTruncated: false }), 20)
    return pending
  })
  const raw4 = makeServices()
  const patch4 = installWslForgeGit(makeCtx(raw4, raw4), { brokerFor: () => hanging, userFor: () => USER, warn: () => {} })
  const controller = new AbortController()
  const h = raw4.spawn({
    argv: [GIT, ...PREFIX, 'status'],
    cwd: UNC,
    env: {},
    stdio: { stdin: 'ignore', stdout: { maxBytes: 5 }, stderr: { maxBytes: 5 } },
    graceMs: 100,
    signal: controller.signal,
  })
  controller.abort()
  const outcome = await h.done
  check('aborted spawn reports termination outcome', outcome, { exitCode: null, signal: 'SIGTERM' })
  const abortCalls = hanging.calls.filter((call) => call.op === 'abortExec')
  check('abortExec carries the request token', abortCalls.length >= 1 && abortCalls[0].args.token === hanging.calls.find((c) => c.op === 'exec').args.token, true)
  h.terminate()
  h.terminate()
  check('terminate is idempotent', hanging.calls.filter((call) => call.op === 'abortExec').length, abortCalls.length)
  await new Promise((resolve) => setTimeout(resolve, 30))
  check('late broker result does not change outcome', h.collected.stdout.readFrom(0).text, '')
  patch4.dispose()
}

// Dispose restores both service methods.
{
  patch.dispose()
  check('dispose reports both off', patch.status().installed, false)
  check('dispose restores spawn', raw.spawn, initialSpawn)
  check('dispose restores confine', raw.confine, initialConfine)
}

// Services mounted after apply are patched through internal/service.
{
  const listeners = []
  const ctxLate = {
    get: () => undefined,
    on(name, fn) { listeners.push(fn); return () => { const at = listeners.indexOf(fn); if (at >= 0) listeners.splice(at, 1) } },
  }
  const rawLateSub = makeServices()
  const rawLateSandbox = makeServices()
  const lateSpawn = rawLateSub.spawn
  const lateConfine = rawLateSandbox.confine
  const patchLate = installWslForgeGit(ctxLate, { brokerFor: () => broker, userFor: () => USER, warn: () => {} })
  check('late services start uninstalled', patchLate.installed, false)
  for (const fn of [...listeners]) fn('subprocess', rawLateSub)
  check('subprocess alone is partial', [patchLate.subprocess, patchLate.sandbox], [true, false])
  for (const fn of [...listeners]) fn('sandbox', rawLateSandbox)
  check('late services end installed', patchLate.installed, true)
  patchLate.dispose()
  check('late dispose restores', [rawLateSub.spawn === lateSpawn, rawLateSandbox.confine === lateConfine, patchLate.installed], [true, true, false])
}

// A Cordis-original wrapper is unwrapped too.
{
  const raw5 = makeServices()
  raw5[ORIGINAL] = raw5
  const wrapped = Object.create(raw5)
  const patch5 = installWslForgeGit(makeCtx(wrapped, wrapped), { brokerFor: () => broker, userFor: () => USER, warn: () => {} })
  check('original wrapper unwraps to raw service', patch5.status().installed, true)
  patch5.dispose()
}

console.log(failed === 0 ? '\nALL PASS' : `\n${failed} FAILED`)
process.exit(failed === 0 ? 0 : 1)
