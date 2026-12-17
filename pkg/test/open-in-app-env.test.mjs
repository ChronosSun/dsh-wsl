import assert from 'node:assert/strict'
import {
  OPEN_IN_APP_OPEN_PATH,
  exactRoutesOf,
  installLauncherPatch,
  patchOpenInAppLauncher,
} from '../src/open-in-app-env.mjs'

const ORIGINAL = Symbol.for('cordis.original')
const quiet = () => {}

/** A web server shaped like the composition's: an exact-route map of route objects. */
function fakeWebServer(handler) {
  const route = {
    kind: 'exact',
    path: OPEN_IN_APP_OPEN_PATH,
    handler: async (req, res) => {
      observed.push(process.env.ELECTRON_RUN_AS_NODE)
      return handler ? handler(req, res) : 'ok'
    },
  }
  const exact = new Map([[OPEN_IN_APP_OPEN_PATH, route]])
  return { webServer: { exact }, route, exact }
}

const observed = []
const setEnv = (value) => {
  if (value === undefined) delete process.env.ELECTRON_RUN_AS_NODE
  else process.env.ELECTRON_RUN_AS_NODE = value
}

// The route table is found through the same indirection the plugin's own
// registration uses, including the original-service escape hatch.
{
  const { exact } = fakeWebServer()
  assert.equal(exactRoutesOf({ exact }), exact)
  assert.equal(exactRoutesOf({ [ORIGINAL]: { exact } }), exact)
  assert.equal(exactRoutesOf({}), null)
  assert.equal(exactRoutesOf(null), null)
}

// The selector is gone for the duration of the call and back afterwards.
{
  observed.length = 0
  setEnv('1')
  const { webServer, route, exact } = fakeWebServer()
  const patched = patchOpenInAppLauncher(webServer, { warn: quiet })
  assert.equal(patched.installed, true)
  assert.notEqual(route.handler && exact.get(OPEN_IN_APP_OPEN_PATH).handler, undefined)

  const result = await route.handler({}, {})
  assert.equal(result, 'ok')
  assert.deepEqual(observed, [undefined], 'the core launcher sees no selector')
  assert.equal(process.env.ELECTRON_RUN_AS_NODE, '1', 'the host keeps its own selector')

  patched.restore()
  assert.equal(process.env.ELECTRON_RUN_AS_NODE, '1')
}

// Restored even when the core handler rejects.
{
  observed.length = 0
  setEnv('1')
  const failure = new Error('launch failed')
  const { webServer, route } = fakeWebServer(() => { throw failure })
  const patched = patchOpenInAppLauncher(webServer, { warn: quiet })
  await assert.rejects(() => route.handler({}, {}), /launch failed/)
  assert.equal(process.env.ELECTRON_RUN_AS_NODE, '1')
  patched.restore()
}

// Every Electron selector goes, not just the node-mode one.
{
  setEnv('1')
  process.env.ELECTRON_NO_ATTACH_CONSOLE = '1'
  const seen = []
  const { webServer } = fakeWebServer(() => {
    seen.push(Object.keys(process.env).filter((key) => key.startsWith('ELECTRON_')))
    return 'ok'
  })
  const patched = patchOpenInAppLauncher(webServer, { warn: quiet })
  await exactRoutesOf(webServer).get(OPEN_IN_APP_OPEN_PATH).handler({}, {})
  assert.deepEqual(seen, [[]])
  assert.equal(process.env.ELECTRON_NO_ATTACH_CONSOLE, '1')
  patched.restore()
  delete process.env.ELECTRON_NO_ATTACH_CONSOLE
  setEnv(undefined)
}

// Absent selector: the call still works and restore adds nothing back.
{
  setEnv(undefined)
  const { webServer, route } = fakeWebServer()
  const patched = patchOpenInAppLauncher(webServer, { warn: quiet })
  assert.equal(await route.handler({}, {}), 'ok')
  assert.equal(process.env.ELECTRON_RUN_AS_NODE, undefined)
  patched.restore()
}

// Idempotent: a second install reports why instead of wrapping twice.
{
  setEnv('1')
  const { webServer } = fakeWebServer()
  const first = patchOpenInAppLauncher(webServer, { warn: quiet })
  const second = patchOpenInAppLauncher(webServer, { warn: quiet })
  assert.equal(first.installed, true)
  assert.equal(second.installed, false)
  assert.equal(second.reason, 'already-patched')
  second.restore()
  first.restore()
  setEnv(undefined)
}

// A build whose tables live elsewhere stays untouched and says so.
{
  const patched = patchOpenInAppLauncher({}, { warn: quiet })
  assert.equal(patched.installed, false)
  assert.equal(patched.reason, 'route-not-found')
  patched.restore()
  const noHandler = { exact: new Map([[OPEN_IN_APP_OPEN_PATH, { kind: 'exact' }]]) }
  assert.equal(patchOpenInAppLauncher({ exact: noHandler.exact }, { warn: quiet }).installed, false)
}

// The disposer puts the original handler back and a later install works again.
{
  setEnv('1')
  const { webServer, route, exact } = fakeWebServer()
  const original = route.handler
  const patched = patchOpenInAppLauncher(webServer, { warn: quiet })
  assert.notEqual(route.handler, original)
  patched.restore()
  assert.equal(route.handler, original)
  assert.equal(exact.get(OPEN_IN_APP_OPEN_PATH).handler, original)
  assert.equal(patchOpenInAppLauncher(webServer, { warn: quiet }).installed, true)
  setEnv(undefined)
}

console.log('open-in-app-env: ok')

// The installer retries until the core row has registered its route, then stops.
{
  setEnv('1')
  const exact = new Map()
  const webServer = { exact }
  const launcher = installLauncherPatch(webServer, { warn: quiet, retryDelaysMs: [0, 5, 10] })
  assert.deepEqual(launcher.status(), { installed: false, reason: 'route-not-found', attempts: 1 })
  exact.set(OPEN_IN_APP_OPEN_PATH, { kind: 'exact', handler: async () => 'late' })
  await new Promise((resolve) => setTimeout(resolve, 40))
  assert.deepEqual(launcher.status(), { installed: true, reason: null, attempts: 2 })
  assert.equal(await exact.get(OPEN_IN_APP_OPEN_PATH).handler({}, {}), 'late')
  launcher.restore()
  setEnv(undefined)
}

// A route that never appears leaves the core behavior alone and says so.
{
  const launcher = installLauncherPatch({}, { warn: quiet, retryDelaysMs: [0, 5] })
  await new Promise((resolve) => setTimeout(resolve, 30))
  assert.deepEqual(launcher.status(), { installed: false, reason: 'route-not-found', attempts: 2 })
  launcher.restore()
  assert.deepEqual(launcher.status(), { installed: false, reason: 'disposed', attempts: 2 })
}

// Already wrapped by an earlier instance: no retry loop, no double wrap.
{
  setEnv('1')
  const { webServer, route } = fakeWebServer()
  const first = installLauncherPatch(webServer, { warn: quiet, retryDelaysMs: [0, 5] })
  assert.equal(first.status().installed, true)
  const second = installLauncherPatch(webServer, { warn: quiet, retryDelaysMs: [0, 5] })
  assert.equal(second.status().reason, 'already-patched')
  await new Promise((resolve) => setTimeout(resolve, 15))
  assert.equal(second.status().attempts, 1)
  second.restore()
  first.restore()
  setEnv(undefined)
}

console.log('open-in-app-env: installer ok')

// The route wrapper preserves the third `peer` argument: /open-in-app/open
// requires peer.principal.kind === 'owner', so dropping it turns every open
// into 403 forbidden (workspace "Show in folder", Open In, ...).
{
  setEnv('1')
  const peer = { principal: { kind: 'owner' } }
  const exact = new Map([[OPEN_IN_APP_OPEN_PATH, {
    kind: 'exact',
    handler: async (req, res, given) => ({ method: req.method, seenPeer: given }),
  }]])
  const patched = patchOpenInAppLauncher({ exact }, { warn: quiet })
  const result = await exact.get(OPEN_IN_APP_OPEN_PATH).handler({ method: 'POST' }, {}, peer)
  assert.deepEqual(result, { method: 'POST', seenPeer: peer })
  patched.restore()
  setEnv(undefined)
}
