/**
 * Runtime fix for the core "Open In" launcher on the Desktop build.
 *
 * The Desktop Host runs in Electron's node mode, so `ELECTRON_RUN_AS_NODE=1` is
 * part of its own environment. The core launcher
 * (`@deepseek-ai/dsh-host-open-in-app`) spawns an application with
 * `{ ...scrubbedParentEnv(), ...launch.env }`; the scrub removes credentials and
 * `DSH_*` but keeps `ELECTRON_*`, so every Electron application in the catalog
 * receives the selector, executes as plain Node and exits before a window
 * exists. The Host then reports the launch as failed, and the UI shows its
 * generic "open failed, retry" toast. Applications that are not Electron
 * binaries (the file managers, the terminal) never noticed.
 *
 * The launcher is core code, so the fix is done in memory rather than by
 * rewriting the installation: wrap the `POST /open-in-app/open` route so the
 * Electron selectors are absent from `process.env` for the duration of that one
 * call, then put them back. `scrubbedParentEnv()` copies `process.env` when it
 * is called, which is inside the wrapped call, so the child never sees them.
 *
 * Two deliberate limits:
 *
 * - The selectors are restored in a `finally`, including on rejection. Deleting
 *   them permanently would break the subprocess runtime: it starts its Node
 *   runner through the same Electron executable and relies on inheriting the
 *   variable. This is why the fix is scoped to the route instead of the
 *   environment as a whole.
 * - The window covers the whole handler, which can be as long as the core's
 *   `launchWatchMs` (about a second). A subprocess spawned by another session
 *   during exactly that window would inherit the stripped environment; the
 *   window is kept as short as the core handler allows and nothing else is
 *   touched, so this is a deliberate, documented trade for a working menu.
 *
 * Routes live in the web server's private tables, so this is best effort: on a
 * build whose tables differ the patch reports `installed: false` and the core
 * behavior stays exactly as it was.
 */

/** The core route that resolves one application and launches it. */
export const OPEN_IN_APP_OPEN_PATH = '/open-in-app/open'

/** The selector Electron reads to run as plain Node instead of as an app. */
const SELECTOR_PREFIX = 'ELECTRON_'

const ORIGINAL = Symbol.for('cordis.original')
const PATCHED = Symbol.for('dsh-wsl.openInAppLauncherPatched')

/**
 * The exact-route table of a web server, through the same indirection the
 * plugin's own route registration uses.
 * @param webServer - the composition's web server service.
 * @returns the exact map, or null when this build keeps routes elsewhere.
 */
export function exactRoutesOf(webServer) {
  const raw = webServer?.[ORIGINAL] ?? webServer
  const exact = raw?.exact
  return exact instanceof Map ? exact : null
}

/**
 * Snapshot and remove every inherited Electron selector.
 * @returns the removed entries, in a form {@link restoreSelectors} accepts.
 */
function takeSelectors() {
  const taken = []
  for (const key of Object.keys(process.env)) {
    if (!key.toUpperCase().startsWith(SELECTOR_PREFIX)) continue
    taken.push([key, process.env[key]])
    delete process.env[key]
  }
  return taken
}

/**
 * Put the selectors saved by {@link takeSelectors} back.
 * @param taken - the entries to restore.
 */
function restoreSelectors(taken) {
  for (const [key, value] of taken) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
}

/**
 * Wrap the core launch route so it cannot pass Electron selectors to the child.
 * @param webServer - the composition's web server service.
 * @param options - route path override and diagnostics sink.
 * @returns `installed` plus a `restore` disposer; both are safe to call twice.
 */
export function patchOpenInAppLauncher(webServer, options = {}) {
  const path = options.path ?? OPEN_IN_APP_OPEN_PATH
  const warn = options.warn ?? ((message) => console.warn(message))
  const table = exactRoutesOf(webServer)
  const route = table?.get(path)
  if (route === undefined || typeof route.handler !== 'function') {
    return { installed: false, reason: 'route-not-found', restore: () => {} }
  }
  if (route[PATCHED] === true) {
    return { installed: false, reason: 'already-patched', restore: () => {} }
  }
  const original = route.handler
  const wrapped = async (req, res, ...rest) => {
    const taken = takeSelectors()
    try {
      return await original(req, res, ...rest)
    } finally {
      restoreSelectors(taken)
    }
  }
  route.handler = wrapped
  route[PATCHED] = true
  warn(`[dsh-wsl] launcher selectors are stripped for ${path}`)
  return {
    installed: true,
    restore: () => {
      if (route.handler !== wrapped) return
      route.handler = original
      delete route[PATCHED]
    },
  }
}

/**
 * Install {@link patchOpenInAppLauncher} once the core row has registered its
 * route.
 *
 * Plugin rows and core rows resolve their dependencies concurrently, so the
 * route is not guaranteed to exist during this plugin's own `apply`. Retrying a
 * few times costs nothing when it is already there (the first attempt wins) and
 * is what makes the seam reliable on a cold boot.
 *
 * @param webServer - the composition's web server service.
 * @param options - `retryDelaysMs` (attempt schedule) plus the patch options.
 * @returns `status()` for diagnostics and a disposer stopping pending retries.
 */
export function installLauncherPatch(webServer, options = {}) {
  const delays = options.retryDelaysMs ?? [0, 250, 1000, 3000]
  const warn = options.warn ?? ((message) => console.warn(message))
  let state = { installed: false, reason: 'pending', attempts: 0 }
  let patch
  let timer
  const attempt = (index) => {
    state = { ...patchOpenInAppLauncher(webServer, options), attempts: index + 1 }
    patch = state.installed ? state : undefined
    if (state.installed || index + 1 >= delays.length) return
    if (state.reason === 'already-patched') return
    timer = setTimeout(() => attempt(index + 1), delays[index + 1])
    if (typeof timer.unref === 'function') timer.unref()
  }
  attempt(0)
  return {
    status: () => ({ installed: state.installed, reason: state.reason ?? null, attempts: state.attempts }),
    restore: () => {
      if (timer !== undefined) clearTimeout(timer)
      timer = undefined
      patch?.restore()
      state = { ...state, installed: false, reason: 'disposed' }
    },
  }
}
