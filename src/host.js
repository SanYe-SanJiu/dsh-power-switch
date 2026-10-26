/**
 * Pure half of the power-switch host plugin: request trust checks, the
 * bounded shutdown scheduler, and the HTTP route body.
 *
 * Every effect enters through an injected function, so the whole thing is
 * testable without a live Cordis tree, a real server, or a real process exit.
 * `index.js` owns only the wiring.
 */

import { join } from 'node:path'

/** Route the card calls. Exact path, POST only. */
export const POWER_ROUTE = '/api/dsh-power-switch/shutdown'

/** Route the card asks to place (or repair) the desktop shortcut from. */
export const SHORTCUT_ROUTE = '/api/dsh-power-switch/shortcut'

/** Default delay between answering the request and leaving. */
export const DEFAULT_DELAY_MS = 1000

/** Upper bound a request may ask for. */
export const MAX_DELAY_MS = 30_000

/** Exit code used when a request names none. */
export const DEFAULT_EXIT_CODE = 0

/** Loopback literals a browser on this machine presents. */
const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1'])

/** Headers that mean the loopback peer is a proxy, not the person. */
const FORWARDING_HEADERS = ['forwarded', 'x-forwarded-for', 'x-real-ip', 'x-forwarded-host']

/**
 * Whether an Origin URL is the http(s) scheme and exactly this authority.
 * @param origin - the `Origin` header value.
 * @param host - the `Host` header value.
 * @returns true when they name the same authority over http(s).
 */
function sameAuthority(origin, host) {
  try {
    const parsed = new URL(origin)
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && parsed.host === host
  } catch {
    return false
  }
}

/**
 * Whether a READ request came from this Web host on loopback.
 *
 * Deliberately laxer than {@link isTrustedRequest}, because of a MEASURED
 * browser fact: a same-origin `GET` carries NO `Origin` header (only non-GET
 * requests do), so requiring one refused the page's own read every time. What
 * makes the laxer rule safe is that a GET changes nothing: a cross-origin page
 * can still make the browser SEND it, but it cannot read the response, so
 * nothing leaks and nothing happens.
 * @param request - the incoming request.
 * @returns true when the read may be answered.
 */
export function isTrustedReadRequest(request) {
  const address = request.socket?.remoteAddress
  if (!LOOPBACK.has(address)) return false
  for (const name of FORWARDING_HEADERS) {
    if (request.headers[name] !== undefined) return false
  }
  const origin = request.headers.origin
  const host = request.headers.host
  // Absent Origin on a same-origin GET is the normal browser shape. A missing
  // Host is still refused: without it there is nothing to check an Origin
  // against, and "cannot be checked" is not the same as "ours".
  if (host === undefined) return false
  if (origin === undefined) return true
  return sameAuthority(origin, host)
}

/**
 * Whether a process-control request came from this Web host on loopback.
 *
 * Same fence the market's restart route uses: a loopback peer, no forwarding
 * trace, and — when the caller sends an `Origin` — one that matches the `Host`
 * the browser reached us on.
 *
 * ## Why a missing Origin is allowed here
 *
 * This used to refuse outright, reasoning that every browser sends an `Origin`
 * on a same-origin POST, so its absence means a script rather than a person.
 * The first half of that is true and the conclusion does not follow: the desktop
 * app proxies `/api/*` from its own `dsh-app://app` origin to this host, and it
 * DELETES the `Origin` header before forwarding (its protocol handler has
 * already checked that the caller was `dsh-app://app`), replacing the cookie
 * with the launch token it minted. So every control request from the desktop app
 * arrived with no `Origin` and was answered `403 untrusted request` — from the
 * button's side, a click that did nothing, and a 403 that writes no log line.
 * That is the bug this paragraph exists because of.
 *
 * The fence is not weakened by allowing an absent `Origin`, because a MISSING
 * header is not something a hostile page can produce: a browser attaches
 * `Origin` to every cross-origin `POST` and the page cannot suppress or forge
 * it, so a cross-site request is still caught by the comparison below. What
 * remains reachable without an `Origin` is a local process, which can already
 * set or omit any header and reach loopback with no header at all — `Origin`
 * never fenced that off. A local process is answered by the same boundary that
 * always answered it: this route only ever runs on a loopback socket, and it can
 * only end a process on the machine that already runs it.
 *
 * This matches the reasoning already written for {@link isTrustedReadRequest},
 * which has allowed an absent `Origin` since it was first written.
 * @param request - the incoming request.
 * @returns true when the request is the person's own browser on this machine.
 */
export function isTrustedRequest(request) {
  const address = request.socket?.remoteAddress
  if (!LOOPBACK.has(address)) return false
  for (const name of FORWARDING_HEADERS) {
    if (request.headers[name] !== undefined) return false
  }
  const origin = request.headers.origin
  const host = request.headers.host
  // Still refused for an absent Origin: without a Host there is nothing an
  // Origin could have been checked against, and "cannot be checked" is not
  // the same as "ours".
  if (host === undefined) return false
  if (origin === undefined) return true
  return sameAuthority(origin, host)
}

/**
 * Read the process-control body a card may send.
 *
 * Every field is optional and clamped; an absent or malformed field falls back
 * to the configured default rather than refusing, because the button's job is
 * to leave and a wrong number is not worth an error the user cannot act on.
 * @param raw - the parsed request body, or undefined.
 * @param config - the resolved plugin configuration.
 * @returns the exit code, the delay, and whether to skip graceful disposal.
 */
export function readShutdownRequest(raw, config) {
  const body = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const delayMs = clampInteger(body.delayMs, 0, MAX_DELAY_MS, config.delayMs)
  const code = clampInteger(body.code, 0, 255, config.exitCode)
  const hard = typeof body.hard === 'boolean' ? body.hard : config.hard
  return { code, delayMs, hard }
}

/**
 * Clamp one value to an integer range.
 * @param value - the candidate.
 * @param min - inclusive lower bound.
 * @param max - inclusive upper bound.
 * @param fallback - value used when the candidate is not a finite number.
 * @returns the clamped integer.
 */
function clampInteger(value, min, max, fallback) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  const truncated = Math.trunc(value)
  if (truncated < min) return min
  if (truncated > max) return max
  return truncated
}

/**
 * Build the bounded shutdown scheduler.
 *
 * SUPERSEDED by {@link createExitResponder} and kept only until the last caller
 * is migrated: the responder fixes what this could not, namely an exit that
 * survives a graceful route which throws, hangs, or never returns. Nothing in
 * `src/` calls this. Do not add a caller back -- the exit must stay one path so
 * the launch mode can only ever change what happens AFTER the process is gone.
 * @deprecated use {@link createExitResponder}.
 * @param deps - the two ways out and an optional delay override.
 * @returns a function that schedules one exit, ignoring further calls.
 */
export function createShutdownScheduler(deps) {
  const { gracefulExit, forceExit, delayMs = DEFAULT_DELAY_MS } = deps
  let scheduled = false

  return (options) => {
    if (scheduled) return false
    scheduled = true
    const hold = options.delayMs ?? delayMs
    const leave = () => {
      try {
        if (options.hard) forceExit(options.code)
        else if (typeof gracefulExit === 'function') gracefulExit(options.code)
        else forceExit(options.code)
      } catch {
        try { forceExit(options.code) } catch { /* the process is already leaving */ }
      }
    }
    const timer = setTimeout(leave, hold)
    timer.ref?.()
    return true
  }
}

/** Minimal JSON response. */
export function sendJson(response, status, value) {
  const body = Buffer.from(`${JSON.stringify(value)}\n`, 'utf8')
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': String(body.length),
  })
  response.end(body)
}

/** How long to wait for a written response to reach the client before forcing exit. */
export const RESPONSE_FLUSH_MS = 1200

/**
 * How long after the graceful request to allow disposal before exiting anyway.
 *
 * This must sit ABOVE the CLI's own bound, not below it. `dsh` gives its
 * disposal 5000 ms (`PROCESS_SHUTDOWN_TIMEOUT_MS`) before forcing its own exit,
 * and that disposal is where sessions are written to disk. A watchdog that fired
 * first would not "rescue" anything -- it would pre-empt the flush this plugin
 * exists to protect, turning a graceful shutdown into a data-loss shutdown. So
 * it is deliberately the LAST resort, after the CLI's own deadline has passed.
 */
export const EXIT_WATCHDOG_MS = 6500

/**
 * Work out when each step of an exit should run.
 *
 * Pure and synchronous on purpose: the timing was the part that could silently
 * evaporate before, so it is separated from the timers that carry it out.
 *
 * `delayMs` is the configured "wait before exit", and it is honoured here or
 * nowhere: this function is the single place the timings are decided, and for two
 * releases it ignored the value while the card happily saved and displayed it --
 * every delay measured 1200/7700 ms, whatever the setting said. The configured
 * value is a HOLD, floored by the grace the answer needs to reach the browser: a
 * delay of 0 must not race the response it belongs to, so 0 means "as soon as the
 * answer is out", which is `flushMs`.
 *
 * `hard` skips the graceful request entirely. Otherwise the graceful request is
 * followed by a WATCHDOG that runs regardless of what the graceful route did --
 * including a graceful call that throws or never returns, which is exactly the
 * case that used to leave the process alive while the page waited. The watchdog
 * keeps its distance from the graceful request, so it still sits above the CLI's
 * own 5 s disposal bound however long the person asked to wait.
 * @param options - the exit code, the configured hold, and whether to skip graceful disposal.
 * @param flushMs - grace for the HTTP response to reach the browser.
 * @param watchdogMs - grace for disposal before the process is ended anyway.
 * @returns the moments, in milliseconds from now.
 */
export function createExitPlan(options, flushMs = RESPONSE_FLUSH_MS, watchdogMs = EXIT_WATCHDOG_MS) {
  const hard = options.hard === true
  // An absent or malformed hold means none: the caller that has a configured value
  // is `readShutdownRequest`, which always fills it in.
  const delayMs = Number.isFinite(options.delayMs) ? Math.max(0, Math.trunc(options.delayMs)) : 0
  const leaveAtMs = Math.max(flushMs, delayMs)
  return {
    hard,
    /** The configured hold, as the exit plan understood it. */
    delayMs,
    /** When the graceful request is made, or null when there is none. */
    gracefulAtMs: hard ? null : leaveAtMs,
    /** When the process is ended unconditionally. */
    forceAtMs: leaveAtMs + (hard ? 0 : watchdogMs),
  }
}

/**
 * Answer a request, then end the process.
 *
 * Nothing between the answer and the end is load-bearing: the graceful request
 * gets its window and the force step is on a timer registered BEFORE it, so a
 * graceful route that throws, hangs, or is absent cannot stop it. `forceExit` is
 * a direct `process.exit`, which no plugin disposal can stall.
 *
 * Two modes, one exit: the launch mode decides what happens AFTER the process
 * is gone (the helper reopens a tab or an app window), never whether it goes.
 *
 * ## `hard` cannot skip the exit on the desktop app
 *
 * `hard` means "skip graceful disposal and go now", and it used to do that by
 * calling `forceExit` directly whenever `gracefulAtMs` was null. On a plain
 * `dsh web` host that is correct: `process.exit` IS the exit, because nothing
 * else owns the process. The desktop app is different — this host is a CHILD of
 * the Electron main process, which stays alive and keeps the window open when
 * the child disappears, so `process.exit` alone ends the host and nothing else.
 * That is the reported symptom: "the child background processes died, the main
 * one did not".
 *
 * `mustTerminateHost: true` is the desktop app saying so. The graceful route
 * there is not "dispose and return" but "ask the parent to stop, then end the
 * parent process", and it is the only route that ends the app. So the hard stop
 * keeps its meaning (no graceful disposal, no waiting) while still using that
 * route: `gracefulAtMs` is treated as 0 rather than null, which starts it at
 * once and leaves the watchdog behind it as before.
 * @param deps - the two exit routes, a diagnostics sink, and the two timings.
 * @returns a function that answers, then leaves. It returns a promise that
 *   settles once the exit has been handed over (the watchdog stood down, or it
 *   fired); a production caller ignores it, a test awaits it instead of guessing
 *   at timings.
 */
export function createExitResponder(deps) {
  const {
    gracefulExit,
    forceExit,
    note,
    flushMs = RESPONSE_FLUSH_MS,
    watchdogMs = EXIT_WATCHDOG_MS,
    mustTerminateHost = false,
  } = deps
  let scheduled = false
  return (response, status, payload, options) => {
    sendJson(response, status, payload)
    if (scheduled) return Promise.resolve('already-scheduled')
    scheduled = true
    const plan = createExitPlan(options, flushMs, watchdogMs)
    // On a host this plugin must terminate (the desktop app), a hard stop keeps
    // its "no waiting" meaning but cannot skip the graceful route: that route is
    // the only thing that ends the app, since `process.exit` here only ends the
    // child. `gracefulAtMs` null becomes 0, so it starts immediately.
    const terminateHost = mustTerminateHost === true
    const gracefulAtMs = plan.gracefulAtMs === null && terminateHost ? 0 : plan.gracefulAtMs
    // Tell the operator what was decided BEFORE anything irreversible, so the
    // relaunch helper's log records why the death happened.
    note?.(`exit requested: code=${String(options.code)} hard=${String(plan.hard)} delay=${String(plan.delayMs)}ms gracefulAt=${String(gracefulAtMs)}ms forceAt=${String(plan.forceAtMs)}ms graceful=${typeof gracefulExit === 'function' ? 'yes' : 'no'}${terminateHost ? ' terminate-host=yes' : ''}`)

    if (gracefulAtMs === null) {
      // Nothing to wait for: the hard stop IS the exit, forced immediately
      // rather than after a window that no longer means anything.
      note?.('hard stop: skipping graceful disposal and ending the process now')
      forceExit(options.code)
      return Promise.resolve('hard')
    }
    if (typeof gracefulExit !== 'function') {
      // No graceful route is not "graceful settled": there is nothing to hand
      // over to, so waiting for it would be waiting for a call that will never
      // be made.
      note?.('no graceful exit available; ending the process now')
      forceExit(options.code)
      return Promise.resolve('hard')
    }
    return new Promise((resolve) => {
      setTimeout(() => {
        const graceful = Promise.resolve()
          .then(() => gracefulExit(options.code))
          .then(() => 'settled', (error) => {
            // A graceful request that THREW did not hand anything over, so this
            // is a failure to escalate, not a settled exit to stand down for.
            note?.(`graceful exit failed: ${String(error?.message ?? error)}`)
            return 'failed'
          })
        void armWatchdog(graceful, options.code, plan, forceExit, note).then(resolve)
      }, gracefulAtMs)
    })
  }
}

/**
 * End the process unless the graceful request settles first.
 *
 * A race, not a timer plus a floating continuation: `Promise.race` settles on
 * whichever finishes first and leaves nothing attached to the pending side. A
 * `.then` on a graceful request that never settles keeps a continuation alive
 * for the lifetime of the process, which is a handle leak in a function whose
 * entire job is to end one.
 *
 * Outcomes: `'stood-down'` (graceful settled in time), `'fired'` (it did not),
 * `'failed'` (it threw, so the exit is forced at once rather than waiting out a
 * window it can no longer use).
 * @param graceful - resolves to `'settled'` or `'failed'`, or never settles.
 * @param code - exit code to force with.
 * @param plan - the moments computed by {@link createExitPlan}.
 * @param forceExit - the direct exit.
 * @param note - diagnostics sink.
 * @returns the outcome of the watchdog.
 */
function armWatchdog(graceful, code, plan, forceExit, note) {
  const windowMs = plan.forceAtMs - plan.gracefulAtMs
  let timer
  const window = new Promise((resolve) => {
    timer = setTimeout(() => { resolve('watchdog') }, windowMs)
  })
  return Promise.race([graceful, window]).then((outcome) => {
    // Clear the loser. A race decides the OUTCOME, not the handles: the timer
    // that lost is still a live handle, and a live handle is exactly what stops
    // a process from exiting -- a strange thing for the function whose job is to
    // end one to leave behind.
    if (timer !== undefined) clearTimeout(timer)
    if (outcome === 'settled') {
      note?.('graceful exit settled; the watchdog stands down')
      return 'stood-down'
    }
    if (outcome === 'failed') {
      note?.('graceful exit failed outright; forcing the exit now')
      forceExit(code)
      return 'failed'
    }
    note?.(`watchdog: the graceful request has not settled after ${String(windowMs)}ms; ending the process`)
    forceExit(code)
    return 'fired'
  })
}

/**
 * Read a request body as JSON, tolerating an absent or malformed one.
 * @param request - the incoming request.
 * @param limitBytes - maximum accepted body size.
 * @returns the parsed body, or null.
 */
export async function readJsonBody(request, limitBytes = 8 * 1024) {
  const chunks = []
  let size = 0
  for await (const chunk of request) {
    size += chunk.length
    if (size > limitBytes) throw new Error('power button: request body too large')
    chunks.push(chunk)
  }
  if (chunks.length === 0) return null
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    return null
  }
}

/**
 * Build the shutdown route handler.
 *
 * Answer first, leave second -- and the leaving cannot evaporate: the shared
 * exit responder escalates to a direct `process.exit` after the graceful window,
 * so a plugin whose disposal stalls can no longer keep the process alive while
 * the page waits.
 * @param deps - current configuration and the exit responder.
 * @returns a `webServer` route handler.
 */
export function createPowerHandler(deps) {
  const { config, exitWith } = deps
  return async (request, response) => {
    if (request.method !== 'POST') {
      response.writeHead(405, { allow: 'POST' })
      response.end()
      return
    }
    if (!isTrustedRequest(request)) {
      sendJson(response, 403, { ok: false, error: 'untrusted request' })
      return
    }
    let body = null
    try {
      body = await readJsonBody(request)
    } catch {
      sendJson(response, 400, { ok: false, error: 'invalid body' })
      return
    }
    const still = config()
    const request_ = readShutdownRequest(body, still)
    exitWith(response, 200, {
      ok: true,
      shuttingDown: true,
      code: request_.code,
      delayMs: request_.delayMs,
      hard: request_.hard,
      pid: process.pid,
    }, request_)
  }
}

/**
 * Build the restart-handler.
 *
 * Saving a launch mode only matters for the NEXT launch, and the choice is
 * worthless if it means editing a file by hand and running a script -- so this
 * bridge does the whole gesture: persist, start the detached relaunch helper,
 * WAIT for it to prove it is up, answer the card, then leave through the same
 * graceful path the shutdown button uses.
 *
 * The waiting step is the difference between an error and an outage. Starting a
 * detached helper only proves a process was forked; if that helper then fails --
 * a locked log, a wrong path -- the host has already exited and the person is
 * left on a reconnecting page with nothing coming back. So the host refuses to
 * leave until the helper has checked in, and reports a refusal it can act on.
 * @param deps - configuration, persistence, the respawn hook, its handshake
 *   waiter, the exit responder, and `planProblem()` — which names WHY this host
 *   cannot be replaced (`{ reason, message }`), so the card can show localized
 *   copy for a known refusal instead of an English host error.
 * @returns a `webServer` route handler.
 */
export function createRestartHandler(deps) {
  const { config, persist, respawn, awaitRespawn, exitWith, planProblem } = deps
  return async (request, response) => {
    if (request.method !== 'POST') {
      response.writeHead(405, { allow: 'POST' })
      response.end()
      return
    }
    if (!isTrustedRequest(request)) {
      sendJson(response, 403, { ok: false, error: 'untrusted request' })
      return
    }
    let body = null
    try {
      body = await readJsonBody(request)
    } catch {
      sendJson(response, 400, { ok: false, error: 'invalid body' })
      return
    }
    const requested = body !== null && typeof body === 'object' ? body.launchMode : undefined
    if (requested !== undefined && requested !== 'app' && requested !== 'tab') {
      sendJson(response, 400, { ok: false, error: 'launchMode must be "app" or "tab"' })
      return
    }
    const mode = normalizeLaunchMode(requested ?? config().launchMode)
    // The write is STARTED here and AWAITED before any answer is built.
    //
    // Started first because the helper is what brings the service back, so
    // nothing may delay its spawn. Awaited because `persist` is async: reporting
    // the promise itself put `{}` (truthy) in the response, so "the settings
    // document refused the write" and "it was written" were indistinguishable to
    // every consumer of this API. The card does not read the field, which is
    // exactly why the mistake survived a full test suite.
    const pendingPersist = persist(mode)
    const started = respawn(mode)
    const persisted = await pendingPersist
    const pid = started === null ? null : started.pid
    if (pid === null) {
      // A stable CODE travels with the message. The card shows localized copy for
      // the known refusals instead of pasting an English host error at somebody
      // reading a Chinese page, and the message stays as the diagnostic detail.
      const problem = typeof planProblem === 'function' ? planProblem() : null
      sendJson(response, 500, {
        ok: false,
        persisted,
        launchMode: mode,
        reason: problem?.reason ?? 'helper-unavailable',
        error: problem?.message ?? 'the relaunch helper could not be started, so nothing would bring the service back',
      })
      return
    }
    // A helper that ends this host itself answers here, and the host does NOT
    // schedule its own exit.
    //
    // On the desktop app the helper has to kill the Electron main process and
    // then this host, because the host is a fork child that outlives its parent
    // as an orphan holding the port. If the host also ran the normal exit path,
    // two terminators would race for the same two pids: harmless in the end, but
    // it makes every log line ambiguous about which of them actually did it, and
    // it can kill the host before its own answer reaches the page.
    if (started.selfExiting === true) {
      sendJson(response, 200, {
        ok: true,
        restarting: true,
        launchMode: mode,
        persisted,
        helperPid: pid,
      })
      return
    }
    if (started.handshake !== undefined && typeof awaitRespawn === 'function') {
      const confirmed = await awaitRespawn(started.handshake)
      if (!confirmed) {
        sendJson(response, 500, {
          ok: false,
          persisted,
          launchMode: mode,
          reason: 'helper-not-confirmed',
          error: 'the relaunch helper started but never confirmed it was up; NOT restarting, so the service stays available',
        })
        return
      }
    }
    const still = config()
    exitWith(response, 200, {
      ok: true,
      restarting: true,
      launchMode: mode,
      persisted,
      helperPid: pid,
      delayMs: still.delayMs,
      code: still.exitCode,
      hard: still.hard,
    }, { code: still.exitCode, delayMs: still.delayMs, hard: still.hard })
  }
}

/** The shortcut operations the card may ask for, and nothing else. */
export const SHORTCUT_ACTIONS = ['scan', 'install', 'restore']

/** Route the launcher opens for an app window: it sizes the window, then hands over. */
export const APP_WINDOW_ROUTE = '/api/dsh-power-switch/app-window'

/** The URL fragment that marks a window as one the launcher opened for app mode. */
export const APP_WINDOW_HASH = '#dsh-power-switch-app'

/**
 * The hand-over URL an app window may be opened with, or null when it may not.
 *
 * The launcher opens the window on this plugin's own page rather than straight on
 * DSH, because the browser shows a window the moment it is created and a page that
 * resizes itself as its FIRST action does it before anybody can see the default
 * size (measured: the window was already the filled size at the first sample, 165 ms
 * after launch, where resizing from inside DSH's own boot flashed the half-width
 * window for as long as the app took to render).
 *
 * Only a loopback URL that carries a token may be handed over to, and only one
 * without characters that could close the quoting of the page: this is a redirect a
 * browser follows, so anything else here would be an open redirect.
 * @param raw - the `next` query parameter, or undefined.
 * @returns the absolute URL to redirect to, or null when it is not acceptable.
 */
export function appWindowTarget(raw) {
  if (typeof raw !== 'string' || raw === '') return null
  // Rejected before parsing: these are what a redirect target must never contain,
  // and a real token URL has none of them.
  if (/[\s"'<>\\]/u.test(raw)) return null
  let url
  try {
    url = new URL(raw)
  } catch {
    return null
  }
  if (url.protocol !== 'http:') return null
  if (!LOOPBACK.has(url.hostname) && url.hostname !== 'localhost') return null
  if (!/^[0-9]{1,5}$/u.test(url.port)) return null
  if (!url.searchParams.has('token')) return null
  return url.href
}

/**
 * The page an app window opens on: fill the work area, then hand over to DSH.
 * @param target - an absolute URL from {@link appWindowTarget}.
 * @returns the HTML document.
 */
export function appWindowPage(target) {
  // The URL travels as a JSON string literal so that nothing in it can end the
  // script element; `appWindowTarget` has already refused quotes and angle brackets.
  const handOver = `${target}${APP_WINDOW_HASH}`
  const literal = JSON.stringify(handOver).replace(/</gu, '\\u003c')
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>DSH</title>
<style>
html, body { margin: 0; height: 100%; background: #1b1b1b; color: #8a8a8a;
  font: 14px system-ui, -apple-system, "Segoe UI", sans-serif }
body { display: grid; place-items: center }
</style>
</head>
<body>
<p>Starting DSH…</p>
<script>
  // FIRST, before anything else: the browser has already shown this window at its
  // default size, and this is the earliest a page can change that.
  try {
    window.moveTo(0, 0);
    window.resizeTo(window.screen.availWidth, window.screen.availHeight);
  } catch (error) {
    // A window that refuses keeps the size the browser chose; DSH's own page tries
    // again once it is up.
  }
  window.location.replace(${literal});
</script>
</body>
</html>
`
}

/**
 * Build the route that hands an app window over to DSH after sizing it.
 *
 * Read-only GET, and fenced like every other read: a window opening this route is a
 * top-level navigation from this machine.
 * @returns a `webServer` route handler.
 */
export function createAppWindowHandler() {
  return (request, response) => {
    if (request.method !== 'GET') {
      response.writeHead(405, { allow: 'GET' })
      response.end()
      return
    }
    if (!isTrustedReadRequest(request)) {
      sendJson(response, 403, { ok: false, error: 'untrusted request' })
      return
    }
    const target = appWindowTarget(new URL(request.url ?? '/', 'http://127.0.0.1').searchParams.get('next') ?? undefined)
    if (target === null) {
      sendJson(response, 400, { ok: false, error: 'next must be a loopback http URL carrying a token' })
      return
    }
    const body = Buffer.from(appWindowPage(target), 'utf8')
    response.writeHead(200, {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'content-length': String(body.length),
    })
    response.end(body)
  }
}

/**
 * The dialogs the two `.vbs` helpers show, in languages other than the English that
 * is compiled into them.
 *
 * The scripts cannot carry this text: wscript reads a `.vbs` as ANSI, so Chinese
 * written into one lands on screen as mojibake -- and reading the file as UTF-16
 * instead would make it a binary blob in the repository, with no reviewable diff. So
 * the host writes these lines into `shortcut-messages.txt` in the state directory on
 * every boot, next to the two copies it writes, in the same UTF-16-with-BOM form as
 * the shortcut record; the scripts look a key up as `<key>.<language>` and keep their
 * own English when there is no entry.
 *
 * English is deliberately NOT duplicated here. It is the fallback compiled into each
 * call site, so there is one place to change it and the scripts stay readable.
 */
export const SHORTCUT_MESSAGES = Object.freeze({
  zh: Object.freeze({
    launch_failed: '无法启动 DSH 启动器。',
    launcher_label: '启动器：',
    restored_title: '改动这个快捷方式的插件已经卸载，原有的启动方式已放回。',
    restored_advice: '再双击一次图标，即可按你原来的方式启动 DSH。',
    nothing_title: '改动这个快捷方式的插件已经卸载，但没有找到还原记录，因此没有可放回的内容。',
    nothing_advice: '这个快捷方式目前启动的是：',
    nothing_advice2: '你可以删除它，或者把它指向你想要的 DSH 启动方式。',
    failed_title: '改动这个快捷方式的插件已经卸载，但原快捷方式没能放回。',
    failed_advice: '请手动运行这个文件：',
    undo_nothing: '没有可还原的内容：未找到快捷方式记录。',
    undo_looked: '已查找：',
    undo_unreadable: '无法读取记录：',
    undo_noname: '记录里没有指定快捷方式：',
    undo_delete_failed: '无法删除本插件创建的快捷方式：',
    undo_incomplete: '记录不完整（缺少 %s）：',
    undo_refused: '系统拒绝保存这个快捷方式：',
    undo_removed: '已删除本插件创建的快捷方式：',
    undo_restored: '已还原原快捷方式：',
    undo_target: '目标：',
    undo_arguments: '参数：',
  }),
})

/**
 * Render the message table as the `key.language=text` lines the scripts read.
 *
 * One line per message, because the reader splits on "=" and takes the first one; a
 * value containing a line break would silently lose its tail, which is why the tests
 * assert that none of them has one.
 * @returns the file's contents, without a BOM.
 */
export function renderShortcutMessages() {
  const lines = []
  for (const [language, table] of Object.entries(SHORTCUT_MESSAGES)) {
    for (const [key, text] of Object.entries(table)) lines.push(`${key}.${language}=${text}`)
  }
  return `${lines.join('\r\n')}\r\n`
}

/**
 * Build the route that checks, installs or restores the desktop shortcut.
 *
 * The card sends exactly one thing: which of the three operations it wants. It
 * cannot send a path, a name or a target -- the host derives all of those from its
 * own install location -- so this can never become a "write a shortcut to
 * anywhere" primitive. That is the whole security argument for a route whose
 * effect lands outside the package, and it is why the action is checked against a
 * fixed list rather than passed through.
 *
 * `scan` is read-only on purpose, and it is what makes adopting an existing
 * shortcut safe to offer: the person can see which icon was recognised before
 * anything is rewritten.
 * @param deps - the hook that performs the operation.
 * @returns a `webServer` route handler.
 */
export function createShortcutHandler(deps) {
  const { run } = deps
  return async (request, response) => {
    if (request.method !== 'POST') {
      response.writeHead(405, { allow: 'POST' })
      response.end()
      return
    }
    // A write, so the strict fence applies: loopback peer, no forwarding headers,
    // and an Origin that matches the Host exactly.
    if (!isTrustedRequest(request)) {
      sendJson(response, 403, { ok: false, error: 'untrusted request' })
      return
    }
    let body
    try {
      body = await readJsonBody(request)
    } catch {
      sendJson(response, 400, { ok: false, error: 'invalid body' })
      return
    }
    const requested = body !== null && typeof body === 'object' ? body.action : undefined
    if (requested !== undefined && !SHORTCUT_ACTIONS.includes(requested)) {
      sendJson(response, 400, { ok: false, error: 'action must be "scan", "install" or "restore"' })
      return
    }
    let result
    try {
      result = await run(requested ?? 'install')
    } catch (error) {
      sendJson(response, 500, { ok: false, error: String(error?.message ?? error) })
      return
    }
    sendJson(response, result.ok === true ? 200 : 500, result)
  }
}

/** Executables whose command line decides whether a shortcut starts DSH. */
const SCRIPT_HOSTS = new Set([
  'wscript.exe', 'cscript.exe', 'cmd.exe', 'powershell.exe', 'pwsh.exe', 'node.exe', 'nodejs.exe',
])

/** Binstubs of the DSH CLI itself. */
const DSH_TARGETS = new Set(['dsh', 'dsh.cmd', 'dsh.exe', 'dsh.ps1', 'dsh.bat'])

/** The file name of a path, lowercased, for comparing an executable. */
function executableName(target) {
  return String(target).split(/[\\/]/u).pop()?.toLowerCase() ?? ''
}

/**
 * Classify one desktop shortcut, for this plugin's purposes only.
 *
 * `'ours'` is a shortcut already pointing at the packaged launcher, `'dsh'` starts
 * DSH some other way and is therefore worth adopting, and `'other'` is none of this
 * plugin's business.
 *
 * The rules are narrow on purpose -- adopting the wrong icon rewrites somebody's
 * unrelated shortcut -- and they were broadened in one place for one MEASURED
 * reason. A real DSH shortcut on this machine looked like
 *
 *     target: wscript.exe
 *     args:   "D:\somewhere\dsh\start-dsh-web.vbs"
 *     name:   DeepSeek Harness.lnk
 *
 * and the old rule, which wanted the literal text `" web"` in the arguments, missed
 * it: the path spells `dsh-web`, not `dsh web`. So now a script host whose command
 * line -- or name, or working directory, or description -- MENTIONS dsh or deepseek
 * counts, while a shortcut to a browser, a game launcher or a chat app still does
 * not, because the target must be an interpreter rather than an application.
 * @param entry - one scan row: `{ path, name, target, args, workdir, description }`.
 * @param launcher - the packaged `launch-dsh.vbs` absolute path.
 * @returns `'ours'`, `'dsh'` or `'other'`.
 */
export function classifyShortcut(entry, launcher) {
  const target = String(entry?.target ?? '')
  const args = String(entry?.args ?? '')
  const base = executableName(target)
  if (base === '') return 'other'
  if (args.toLowerCase().includes(String(launcher).toLowerCase())) return 'ours'

  const haystack = [target, args, entry?.workdir, entry?.description, entry?.name, entry?.path]
    .map((part) => String(part ?? '').toLowerCase())
    .join(' ')
  // The Electron desktop app is a different product with its own shell; taking over
  // its icon would be worse than doing nothing. Both checks precede the "ours" one
  // below so that a launcher living under a path with these words cannot be lost.
  if (haystack.includes('desktop-host') || haystack.includes('electron')) return 'other'
  if (haystack.includes('dsh-power-switch')) return 'ours'

  if (DSH_TARGETS.has(base)) return 'dsh'
  if ((base === 'node.exe' || base === 'nodejs.exe') && haystack.includes('bin.js')) return 'dsh'
  if (SCRIPT_HOSTS.has(base) && (haystack.includes('dsh') || haystack.includes('deepseek'))) return 'dsh'
  return 'other'
}

/**
 * Decide what to do with the desktop, from one scan.
 *
 * The card is told about DSH-related icons ONLY. Reading every shortcut's target is
 * unavoidable -- no file name says which icon starts DSH -- but listing somebody's
 * unrelated icons is not this plugin's business; the rest are counted, and the full
 * list stays in the result file for a diagnosis.
 * @param entries - the scan rows.
 * @param launcher - the packaged launcher's absolute path.
 * @returns `{ action, path?, candidates, entries, others }`, where `action` is
 *   `'adopt'`, `'create'` or `'ambiguous'`.
 */
export function chooseShortcutAction(entries, launcher) {
  const classified = (Array.isArray(entries) ? entries : [])
    .map((entry) => ({ ...entry, kind: classifyShortcut(entry, launcher) }))
  const related = classified.filter((entry) => entry.kind !== 'other')
  const adoptable = classified.filter((entry) => entry.kind === 'dsh')
  const others = classified.length - related.length
  if (adoptable.length === 1) {
    return { action: 'adopt', path: adoptable[0].path, candidates: [], entries: related, others }
  }
  if (adoptable.length === 0) {
    return { action: 'create', candidates: [], entries: related, others }
  }
  // Refuse rather than guess: rewriting the wrong icon is worse than stopping.
  return {
    action: 'ambiguous',
    candidates: adoptable.map((entry) => entry.path),
    entries: related,
    others,
  }
}

/**
 * Turn one shortcut-helper run into either `null` (it worked) or the error answer.
 *
 * Pure, so the mapping from an exit status to a message is testable. Two failures
 * are worth naming separately: Windows Script Host being MISSING and Windows
 * Script Host being BLOCKED. One cannot be fixed on this machine at all, the
 * other is a policy the person or their administrator can allow -- and a machine
 * with Attack Surface Reduction rules or a script-host lockdown hits the second.
 *
 * A non-zero exit with NO result file is what a blocked script host looks like:
 * the helper opens its result file before it does anything else, and every
 * failure it knows about (1/2/3/4/6) leaves one behind. Silence therefore means
 * the script never executed -- a parse failure, or a policy stopping `cscript`.
 * @param action - the action that was attempted, for the log line.
 * @param outcome - the `spawnSync` result.
 * @param reported - the parsed result file; `ran` says whether one existed.
 * @param note - the shared log sink.
 * @returns `null` on success, otherwise the answer the card shows.
 */
export function shortcutVerdict(action, outcome, reported, note) {
  const log = typeof note === 'function' ? note : () => {}
  if (outcome.error !== undefined) {
    const code = outcome.error.code
    const reason = code === 'ENOENT'
      ? 'wsh-missing'
      : (code === 'EPERM' || code === 'EACCES' ? 'wsh-blocked' : 'wsh-failed')
    log(`FAILED: could not run the shortcut helper (${String(code ?? 'no code')}): ${outcome.error.message}`)
    return { ok: false, reason, error: `cscript could not be run: ${outcome.error.message}` }
  }
  if (outcome.status !== 0) {
    if (reported?.ran !== true) {
      log(`FAILED: the shortcut helper exited with code ${String(outcome.status)} without writing a result, so it never ran (Windows Script Host missing or blocked)`)
      return {
        ok: false,
        reason: 'wsh-blocked',
        code: outcome.status,
        candidates: reported?.candidates,
        error: 'the shortcut helper did not run: Windows Script Host (cscript.exe) is missing, or blocked by security policy (antivirus / Attack Surface Reduction / group policy)',
      }
    }
    const reason = reported.error ?? `the shortcut helper exited with code ${String(outcome.status)}`
    log(`FAILED: shortcut ${action}: ${reason}`)
    return { ok: false, error: reason, code: outcome.status, candidates: reported.candidates }
  }
  return null
}

/**
 * Parse the shortcut helper's result file.
 *
 * The format is one `key=value` per line, because that is what VBScript can write
 * without a JSON library, and the split is on the FIRST `=` so a path containing
 * The text arrives already decoded from UTF-16.
 *
 * Every row is returned here. The FILTER is the caller's: `chooseShortcutAction`
 * classifies each row and returns only the DSH-related ones, because reading
 * every desktop shortcut's target is unavoidable but putting the person's
 * unrelated icons on the card is not this plugin's business. Keeping the two
 * apart is also what makes the classifier testable — it is JS, not `.vbs`.
 * @param text - the helper's result file contents.
 * @returns the parsed keys, plus every scan row as `entries` and the ambiguous
 *   install candidates as `candidates`.
 */
export function parseShortcutResult(text) {
  const flat = {}
  for (const line of String(text).replace(/^\uFEFF/u, '').split(/\r?\n/u)) {
    if (line === '') continue
    const at = line.indexOf('=')
    if (at <= 0) continue
    flat[line.slice(0, at)] = line.slice(at + 1)
  }
  const entries = []
  for (let index = 0; flat[`lnk${String(index)}`] !== undefined; index += 1) {
    entries.push({
      path: flat[`lnk${String(index)}`],
      name: flat[`name${String(index)}`] ?? '',
      target: flat[`target${String(index)}`] ?? '',
      args: flat[`args${String(index)}`] ?? '',
      workdir: flat[`workdir${String(index)}`] ?? '',
      description: flat[`desc${String(index)}`] ?? '',
    })
  }
  const candidates = []
  for (let index = 0; flat[`candidate${String(index)}`] !== undefined; index += 1) {
    candidates.push(flat[`candidate${String(index)}`])
  }
  return { ...flat, entries, candidates }
}

/**
 * Resolve the plugin configuration from an entry and a possible settings layer.
 * @param entry - the `config` block of the loader row.
 * @param section - the resolved settings section, when one is attached.
 * @returns the effective configuration.
 */
export function resolveConfig(entry, section) {
  const source = section ?? entry ?? {}
  const delayMs = clampInteger(source.delayMs, 0, MAX_DELAY_MS, DEFAULT_DELAY_MS)
  const exitCode = clampInteger(source.exitCode, 0, 255, DEFAULT_EXIT_CODE)
  return { delayMs, exitCode, hard: source.hard === true, launchMode: normalizeLaunchMode(source.launchMode) }
}

/** Launch modes the plugin understands. */
export const LAUNCH_MODES = ['tab', 'app']

/** Environment switch that stops the startup window for one launch. */
export const NO_WINDOW_ENV = 'DSH_POWER_SWITCH_NO_WINDOW'

/**
 * Environment marker meaning somebody else is opening this boot's window.
 *
 * Set by the three processes that open a window on purpose: the switch
 * supervisor, the packaged desktop launcher, and the standalone restart script.
 * Without it the plugin would open a SECOND window on those paths.
 */
export const WINDOW_HANDLED_ENV = 'DSH_POWER_SWITCH_WINDOW_HANDLED'

/**
 * Whether this boot needs the plugin to open its own window.
 *
 * DSH's `dsh web` hands its URL to the default browser, so DSH itself always
 * opens a TAB: there is no app-window flag and the hand-off runs with a scrubbed
 * environment, so no plugin can influence it. Opening the window here is what
 * makes the card's "next launch" setting true for a launch the person starts
 * themselves, and not only for the switch that restarts DSH.
 *
 * Deliberately narrow, and both narrowings are load-bearing:
 *
 *  - `'app'` only. Tab mode is already served by DSH's own opener, so acting
 *    there would produce two tabs, which is worse than doing nothing.
 *  - opt-out and marker respected. A script that wants no browser at all sets
 *    the opt-out; the three deliberate openers set the marker.
 *
 * Pure so it can be tested without a context, a server, or a browser.
 * @param mode - the effective launch mode for the next window.
 * @param env - the process environment.
 * @returns true when the plugin should open the startup window itself.
 */
export function shouldOpenStartupWindow(mode, env = {}) {
  if (env[NO_WINDOW_ENV] === '1') return false
  if (env[WINDOW_HANDLED_ENV] === '1') return false
  return mode === 'app'
}

/** Route the card reads the effective configuration from. */
export const CONFIG_ROUTE = '/api/dsh-power-switch/config'

/** Route the card asks to save a launch mode and restart into it. */
export const RESTART_ROUTE = '/api/dsh-power-switch/restart'

/**
 * Route the card asks to change the advanced settings.
 *
 * It exists because DSH 0.1.7 has no writable plugin settings surface for a
 * plugin that declares no schema: `ctx.settings` became generated forms with no
 * `register`/`installSection`, so `delayMs`, `exitCode` and `hard` would be
 * editable only by hand-editing the profile patch. The card writes them through
 * here instead, and the plugin records them itself — the same approach the launch
 * mode already takes, and one that behaves identically on 0.1.6 and 0.1.7.
 */
export const SETTINGS_ROUTE = '/api/dsh-power-switch/settings'

/**
 * Route the card reports which confirmation dialog it drew, and what the page
 * says is on top of the answers.
 *
 * This exists because "the dialog is visible but nothing happens when I click"
 * has two very different causes that look identical from a screenshot: a host
 * dialog that some other element overlaps, and this plugin's own dialog trapped
 * in a positioned ancestor. The card cannot tell which without asking the
 * document, and a page has no way to write a log. So it reports here, and the
 * answer lands in the plugin's log next to everything else.
 *
 * It is a diagnostic, not a control channel: it changes nothing and is safe to
 * call on every open.
 */
export const DIALOG_ROUTE = '/api/dsh-power-switch/dialog'

/**
 * Build the dialog-report route handler.
 * @param deps - `{ note }`, the shared diagnostic sink.
 * @returns a `webServer` route handler.
 */
export function createDialogReportHandler(deps) {
  const { note } = deps
  return async (request, response) => {
    if (request.method !== 'POST') {
      sendJson(response, 405, { ok: false, error: 'POST only' })
      return
    }
    if (!isTrustedRequest(request)) {
      sendJson(response, 403, { ok: false, error: 'untrusted request' })
      return
    }
    let body = null
    try {
      body = await readJsonBody(request)
    } catch {
      sendJson(response, 400, { ok: false, error: 'invalid body' })
      return
    }
    const kind = body?.kind === 'fallback' ? 'fallback' : 'host'
    const parts = [`dialog: drew the ${kind} dialog`]
    if (typeof body?.viewport === 'string' && body.viewport !== '') parts.push(`viewport ${body.viewport}`)
    // The single most useful fact: what the document says is painted at the
    // centre, and on top of each answer. When the answer is not on top, that
    // names the element that is.
    if (typeof body?.centre === 'string' && body.centre !== '') parts.push(`centre is ${body.centre}`)
    for (const key of ['confirm', 'restart', 'cancel']) {
      const hit = body?.[`${key}Hit`]
      if (typeof hit === 'string' && hit !== '') parts.push(`${key} is ${hit}`)
    }
    note?.(parts.join('; '))
    sendJson(response, 200, { ok: true })
  }
}

/**
 * Validate the advanced settings a card may send.
 *
 * STRICT, unlike the shutdown body, which clamps: those fields are read once by a
 * route that is about to end the process, while these are numbers a person typed
 * and will look at again. Turning 99999 into 30000 silently would show them a
 * value they did not choose, and they would have no way to tell.
 * @param body - the parsed JSON body.
 * @returns `{ patch }`, or `{ error }` naming the field that is wrong.
 */
export function parseSettingsPatch(body) {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return { error: 'body must be an object' }
  const patch = {}
  if (body.delayMs !== undefined) {
    if (!Number.isInteger(body.delayMs) || body.delayMs < 0 || body.delayMs > MAX_DELAY_MS) {
      return { error: `delayMs must be an integer between 0 and ${String(MAX_DELAY_MS)}` }
    }
    patch.delayMs = body.delayMs
  }
  if (body.exitCode !== undefined) {
    if (!Number.isInteger(body.exitCode) || body.exitCode < 0 || body.exitCode > 255) {
      return { error: 'exitCode must be an integer between 0 and 255' }
    }
    patch.exitCode = body.exitCode
  }
  if (body.hard !== undefined) {
    if (typeof body.hard !== 'boolean') return { error: 'hard must be a boolean' }
    patch.hard = body.hard
  }
  if (Object.keys(patch).length === 0) return { error: 'name at least one of delayMs, exitCode, hard' }
  return { patch }
}

/**
 * Build the advanced-settings route handler.
 *
 * A write, so the strict fence applies: loopback peer, no forwarding headers, and
 * an `Origin` that matches the `Host` exactly — the same floor the shutdown,
 * restart and shortcut routes stand on.
 * @param deps - `{ save }`, which persists the patch and answers the new values.
 * @returns a `webServer` route handler.
 */
export function createSettingsHandler(deps) {
  const { save } = deps
  return async (request, response) => {
    if (request.method !== 'POST') {
      response.writeHead(405, { allow: 'POST' })
      response.end()
      return
    }
    if (!isTrustedRequest(request)) {
      sendJson(response, 403, { ok: false, error: 'untrusted request' })
      return
    }
    let body = null
    try {
      body = await readJsonBody(request)
    } catch {
      sendJson(response, 400, { ok: false, error: 'invalid body' })
      return
    }
    const parsed = parseSettingsPatch(body)
    if (parsed.error !== undefined) {
      sendJson(response, 400, { ok: false, error: parsed.error })
      return
    }
    try {
      sendJson(response, 200, { ok: true, settings: await save(parsed.patch) })
    } catch (error) {
      sendJson(response, 500, { ok: false, error: `the settings could not be saved: ${String(error?.message ?? error)}` })
    }
  }
}

/**
 * Pull the token URL out of a restart helper's output.
 *
 * The helper prints `dsh web: <url>` once the replacement is serving. Reading it
 * is the whole point of letting the helper own the relaunch: it waits for the
 * port, so its URL line is the only reliable "the replacement is up" signal.
 * @param text - the helper's captured stdout.
 * @returns the URL, or null when the helper has not announced one yet.
 */
export function parseHelperUrl(text) {
  return /https?:\/\/[^\s"']+\?token=[A-Za-z0-9_-]+/u.exec(text)?.[0] ?? null
}

/**
 * Coerce a stored launch-mode value.
 * @param value - the candidate.
 * @returns `'app'` or `'tab'`; anything else resolves to `'tab'`, which is what
 *   an unconfigured `dsh web` does.
 */
export function normalizeLaunchMode(value) {
  return value === 'app' ? 'app' : 'tab'
}

/**
 * Build the configuration route handler.
 *
 * The card needs to know the mode the NEXT launch should use, and it cannot
 * read the settings document itself: that surface is the host's. This exposes
 * exactly the three fields the card reasons about, and nothing else.
 * @param deps - current configuration.
 * @returns a `webServer` route handler.
 */
export function createConfigHandler(deps) {
  const { config } = deps
  return (request, response) => {
    if (request.method !== 'GET') {
      response.writeHead(405, { allow: 'GET' })
      response.end()
      return
    }
    if (!isTrustedReadRequest(request)) {
      sendJson(response, 403, { ok: false, error: 'untrusted request' })
      return
    }
    const current = config()
    sendJson(response, 200, {
      ok: true,
      launchMode: current.launchMode,
      delayMs: current.delayMs,
      exitCode: current.exitCode,
      hard: current.hard,
    })
  }
}

/**
 * CRITICAL LESSON — why the relaunch command is captured, never guessed.
 *
 * The first version rebuilt it: `<repoRoot>/apps/cli/lib/bin.js` plus a literal
 * `web --no-open`, with `repoRoot` defaulting to the author's checkout. On any
 * other machine that file does not exist, `spawn` fails asynchronously, the
 * supervisor had ALREADY written its handshake — so the host exited believing a
 * replacement was coming, and DSH stayed down for good. Deriving the command
 * from the live process removes both the guess and the failure mode.
 */

/**
 * The environment the detached restart helper is spawned with.
 *
 * The PORT is the one this host actually serves on, not a default. The helper
 * probes for the live host on it and filters the host's own recorded URL by it,
 * so a DSH configured for another port would otherwise be told to look at 3080,
 * find nothing, and refuse — safe, but useless to the person clicking.
 *
 * Pure, so this plumbing is testable without spawning a process.
 * @param options - `{ mode, hostLog, handshake, port }`.
 * @returns the environment overrides (the caller merges them over `process.env`).
 */
export function restartHelperEnv(options) {
  const { mode, hostLog, handshake, port } = options
  const env = {
    DSH_POWER_SWITCH_LAUNCH_MODE: mode,
    DSH_POWER_SWITCH_DELAY: '1',
    DSH_POWER_SWITCH_HOST_LOG: hostLog,
    DSH_POWER_SWITCH_HANDSHAKE: handshake,
  }
  if (typeof port === 'number' && Number.isFinite(port) && port > 0) {
    env.DSH_POWER_SWITCH_PORT = String(port)
  }
  return env
}

/**
 * Where to look for a package the HOST provides, in order.
 *
 * `@deepseek-ai/schemastery` is a host package that the runtime injects and npm
 * does not carry, so a plugin has to borrow the host's copy. Which referrer finds
 * it is not obvious, and getting it wrong is SILENT — measured:
 *
 *   plugin installed into node_modules -> Cannot find module
 *   plugin as a dev `link:`            -> resolved (a junction in the parent dir)
 *   the running host's entry point     -> resolved
 *
 * So the host's own entry comes first: it is the installation that actually
 * provides the package, and the copy the host itself uses. The plugin's own
 * location is the fallback, for a layout that hoists it where plugins can see it.
 * @param options - `{ hostEntry, self }`: the host's entry URL and the plugin's own.
 * @returns referrer URLs to resolve from, best first.
 */
export function schemasteryReferrers(options) {
  const { hostEntry, self } = options
  const referrers = []
  for (const candidate of [hostEntry, self]) {
    if (typeof candidate !== 'string' || candidate === '') continue
    if (!referrers.includes(candidate)) referrers.push(candidate)
  }
  return referrers
}

/**
 * Whether an argument list looks like the `dsh` web server entry point.
 *
 * Deliberately loose about the spelling (`dsh web`, `dsh --profile web`,
 * `dsh web --host …`) and strict about the conclusion: a host that was NOT
 * started as a CLI web server cannot be replaced by re-running its own argv.
 * That is the Electron/desktop case, and refusing there is correct — the
 * handshake is withheld and the running host keeps serving.
 * @param rest - the arguments after the script path.
 * @returns true when re-running them should start the same web server.
 */
export function looksLikeDshWeb(rest) {
  return rest.includes('web') || rest.includes('--profile')
}

/**
 * The command that restarts this exact host, from the host's own process facts.
 *
 * `--no-open` is forced on (and de-duplicated) because the caller — the
 * supervisor or the desktop launcher — opens the window itself: letting the
 * replacement hand the URL to the default browser would produce a second tab
 * on top of the chosen shape.
 *
 * Pure apart from the injected `exists` probe, so the whole decision is testable
 * without spawning anything.
 * @param boot - `{ execPath, execArgv, argv, cwd }` as read from the live process.
 * @param exists - file-existence probe, injected for tests.
 * @returns `{ execPath, args, cwd }`, or `{ error }` describing why it is unusable.
 */
export function relaunchPlan(boot, exists = () => true) {
  const execPath = typeof boot?.execPath === 'string' ? boot.execPath : ''
  if (execPath === '') return { error: 'the running host reported no executable path' }
  const argv = Array.isArray(boot?.argv)
    ? boot.argv.filter((value) => typeof value === 'string' && value !== '')
    : []
  if (argv.length === 0) return { error: 'the running host reported no command line' }
  const script = argv[0]
  if (!exists(script)) return { error: `the boot script is gone: ${script}` }
  const rest = argv.slice(1)
  if (!looksLikeDshWeb(rest)) {
    return { error: `this host was not started as a dsh web server (${rest.join(' ')}), so it cannot be restarted by replaying its own command line` }
  }
  const execArgv = Array.isArray(boot?.execArgv)
    ? boot.execArgv.filter((value) => typeof value === 'string')
    : []
  const args = [...execArgv, script, ...rest.filter((value) => value !== '--no-open'), '--no-open']
  const cwd = typeof boot?.cwd === 'string' && boot.cwd !== '' ? boot.cwd : undefined
  return { execPath, args, cwd }
}

/**
 * Whether the process this plugin is loaded into is the Electron desktop app's
 * host.
 *
 * The distinction decides which exit channel is correct, and the two are not
 * interchangeable. A CLI `dsh web` host owns its own process: `ctx.appExit` ends
 * it because the CLI's shutdown controller calls `process.exit` when disposal
 * settles. The desktop host is a CHILD of the Electron main process, and its
 * `ctx.appExit` only sets `process.exitCode` before returning -- measured in
 * `@deepseek-ai/dsh` 0.2.1-rc.2, whose `createProcessShutdown` calls
 * `completeOnce(code)` (`process.exitCode = code`) for a plain `shutdown()` and
 * only reaches `process.exit` when disposal overruns the 5 s bound. An Electron
 * main process keeps its own event loop alive, so setting the code closes
 * nothing: the request succeeded, the page said "closing", and DSH kept running.
 * The desktop host has its own channel for exactly this -- the Electron main
 * process asks it to stop with a `{ type: 'shutdown' }` IPC message.
 *
 * `process.send` is the signal, and it is a reliable one: it exists only when the
 * process was started with an IPC channel, which is how the desktop main process
 * starts this host (`child_process.fork`). A CLI web server has no channel, so
 * the check cannot mistake one host for the other. `execPath` is deliberately NOT
 * used: the desktop app renames nothing, but a checkout, a packaged build and a
 * custom installer all produce different executable names, and the IPC channel is
 * the fact that actually matters.
 * @param proc - the process to inspect, injected for tests.
 * @returns true when this host must be stopped through its parent.
 */
export function isDesktopHost(proc = process) {
  if (proc === null || typeof proc !== 'object') return false
  if (typeof proc.send !== 'function') return false
  // `connected` is true only while the channel is open. A child whose parent has
  // already gone away keeps `send` but reports `connected === false`, and a
  // message sent then is silently dropped -- so the caller must not treat that
  // as a delivered shutdown.
  return proc.connected === true
}

/**
 * Ask the Electron main process to stop this host.
 *
 * Resolves to whether the message was handed to the channel. A `false` answer is
 * NOT a refusal by DSH -- it means there is no desktop parent listening any more,
 * so the caller should fall back to the in-process exit rather than report a
 * success nobody honoured.
 *
 * The message shape is the desktop host's contract, not ours:
 * `process.on('message', … message.type === 'shutdown' → stop())` in
 * `@deepseek-ai/dsh-desktop-host`'s `lib/index.js`.
 * @param proc - the process owning the IPC channel, injected for tests.
 * @returns true when the message was delivered.
 */
export function requestDesktopShutdown(proc = process) {
  if (isDesktopHost(proc) !== true) return false
  try {
    proc.send({ type: 'shutdown' })
    return true
  } catch {
    return false
  }
}

/**
 * The PowerShell that ends the desktop app, for a host that has no clean way out.
 *
 * `process.send({ type: 'shutdown' })` is the polite channel, and it is used
 * first. It is NOT sufficient on its own: the desktop host answers it by calling
 * its own `shutdown()`, which in `@deepseek-ai/dsh` 0.2.1-rc.2 only sets
 * `process.exitCode` and clears the very watchdog timer that could have forced
 * the exit. The host therefore stays alive with an exit code recorded and no
 * handle left to end it -- and the Electron main process keeps its event loop, so
 * the window never closes. Measured on the packaged 0.2.0-rc.2 desktop app: the
 * route answered "ok", the page said "closing", and DSH was still running.
 *
 * So the desktop case needs a terminator outside the DSH tree, which this is.
 * What can NOT do the job, measured in this project:
 *
 *   Python `TerminateProcess` on the main pid   -> works, no leftovers
 *   `taskkill /PID <main> /F`                    -> ERROR: Access denied
 *   `tasklist` to confirm the kill               -> ERROR: Access denied
 *
 * The access-denied cases are not an artefact of a locked-down shell: the
 * packaged desktop app installs a policy (`dshMandatoryUpdatePolicy`) that
 * restricts what helper processes may do to the application, and a plain
 * `taskkill` falls under it. `TerminateProcess` with a real handle does not, and
 * PowerShell reaches it through `Process.Kill()`.
 *
 * Ending the MAIN process is what is wanted, not killing the host: the host is a
 * `child_process.fork` child, and terminating the main process ends the whole
 * app in one step with no orphan left behind (measured: three children, main
 * killed, zero survivors). Killing the host instead makes the main process
 * report a crash -- "dsh desktop host stopped" in a modal -- which is exactly the
 * dialog this route exists to avoid.
 *
 * The default parameter list is the safe one: the probe reports and changes
 * nothing, and the kill is the only thing that does.
 * @param options - `{ pid, whatIf }`.
 * @returns the script text, ready for `-EncodedCommand` transport.
 */
export function desktopTerminateScript(options) {
  const pid = Number.isFinite(options?.pid) ? Math.trunc(options.pid) : 0
  // Opt INTO the kill. `whatIf: false` (or anything else) means look only, so a
  // caller that loses its options object cannot end a process by accident.
  const kill = options?.whatIf === false ? '$target.Kill(); $result.killed = $true' : ''
  // A real script, newline-separated, not a `;`-joined one-liner: `try { … }`
  // needs its own lines, and PowerShell rejects statements after `}` on the same
  // line. Joined with `;` the block silently parsed as one malformed statement and
  // the probe reported `found: false` for a process that was running.
  //
  // Single quotes only: the whole thing travels as base64, and a double-quoted
  // PowerShell string would expand `$` inside it before it ever ran.
  // `[ordered]` keeps `ConvertTo-Json` from reordering, so the manifest reads the
  // same in the log every time.
  return [
    "$ErrorActionPreference = 'Stop'",
    `$targetPid = ${String(pid)}`,
    '$result = [ordered]@{ pid = $targetPid; found = $false; killed = $false; name = $null; error = $null }',
    'try {',
    '  $target = Get-Process -Id $targetPid -ErrorAction Stop',
    '  $result.found = $true',
    '  $result.name = $target.ProcessName',
    `  ${kill}`,
    '} catch {',
    '  $result.error = $_.Exception.Message',
    '}',
    '$result | ConvertTo-Json -Compress',
  ].join('\n')
}

/**
 * Decode a terminating script's JSON answer.
 *
 * Kept apart from the script so the contract is testable without PowerShell: the
 * caller needs to tell three outcomes apart, and only one of them may be reported
 * as success. A target that was already gone (`found: false`) is NOT a failure of
 * this request -- the app is closed either way -- but it must not be claimed as
 * "we killed it" either.
 * @param output - the captured stdout.
 * @returns `{ found, killed, name, error }` or null when nothing usable came back.
 */
export function parseDesktopTerminateResult(output) {
  if (typeof output !== 'string' || output.trim() === '') return null
  // PowerShell may prefix the object with warnings or a BOM; take the last line
  // that parses, which is the manifest.
  const lines = output.split(/\r?\n/u).map((line) => line.trim()).filter((line) => line !== '')
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    let parsed
    try {
      parsed = JSON.parse(lines[index])
    } catch {
      continue
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) continue
    return {
      found: parsed.found === true,
      killed: parsed.killed === true,
      name: typeof parsed.name === 'string' ? parsed.name : null,
      error: typeof parsed.error === 'string' && parsed.error !== '' ? parsed.error : null,
    }
  }
  return null
}

/**
 * The PowerShell that restarts the desktop app, for a host that cannot be
 * replayed.
 *
 * The web case restarts by re-running the host's own argv in a supervisor. That
 * is impossible here for a reason that is structural, not a missing feature: the
 * desktop host's argv is `app.asar\dsh <profile> <runtime> ...`, which is a child
 * command line, not the command that started the app. Replaying it starts a
 * SECOND host with no Electron around it, which is why `relaunchPlan` has always
 * refused -- and refusing was right, because the alternative was worse than
 * saying no.
 *
 * What does work was found by watching the packaged app close: killing the
 * Electron MAIN process ends the whole app in one step, with no orphans and no
 * crash dialog (`desktopTerminateScript` carries the measurements). Restarting
 * is that, plus starting the executable again. Both steps live in this one
 * script, outside the DSH tree, because the script has to outlive the processes
 * it kills.
 *
 * The order matters and is the whole design:
 *
 *   1. kill the main process   -- the window goes away here
 *   2. kill the host           -- a fork child of the main process; when the
 *                                 parent dies it survives as an orphan holding
 *                                 the port, and the new instance would collide
 *   3. wait                    -- Electron releases its single-instance lock on
 *                                 exit, and starting too early is silently
 *                                 treated as "already running" and discarded
 *   4. start the executable    -- same file, same working directory
 *
 * Step 4 is guarded: the executable must still exist, and a failure there leaves
 * the app closed rather than half-started. That is the one outcome worth being
 * explicit about to the person who asked -- a restart that cannot start is a
 * shutdown.
 *
 * The waits are polls, not sleeps, and that is not a micro-optimisation. The
 * first version slept a fixed 1200 ms for the main process to die and another
 * 2500 ms for the single-instance lock, so every restart took about four and a
 * half seconds even though the app was usually gone in a few hundred. A dead
 * process is a fact that can be checked, so it is checked: the loop watches for
 * the pid to disappear and moves on the moment it does. Only the last stretch is
 * a real sleep -- there is nothing to poll for a lock that lives inside a process
 * which is already gone.
 *
 * Single quotes only, for the same reason as the terminating script: the text
 * travels as base64 and a double-quoted PowerShell string would expand `$`.
 *
 * Every step is recorded in a log the caller names, and that is not decoration:
 * the helper is started with no stdio, so without a file there is no way to tell
 * "the kill was refused" from "the helper died with the process it was about to
 * replace". A restart that silently does nothing is exactly the failure this log
 * was added to end.
 *
 * The helper is started through WMI, and that is the second half of the design.
 * Measured on Windows 11 with this host: `detached: true` makes PowerShell exit
 * 0 without running a single statement, and a plain child is killed the moment
 * its parent exits -- so a helper started either way cannot survive the two
 * processes it is supposed to outlive. A process created by
 * `Win32_Process.Create` is a child of the WMI service instead, outside whatever
 * job object the app uses, and it does finish. If WMI refuses, the same script
 * runs in place as a fallback: worse odds, but still an attempt, and the log says
 * which path was taken.
 *
 * `wscript.exe`, not `powershell.exe`, and the window is the reason. A process
 * created by WMI gets a console of its own, and `-WindowStyle Hidden` only hides a
 * window that already exists: it still flashes, still takes a moment of taskbar,
 * and still belongs to whatever the user is looking at. A WScript host is a
 * GUI-subsystem program with no console to inherit, so there is nothing to show
 * and nothing to hide, and the helper needs none.
 *
 * The launcher here is only the process plumbing: it locates the helper script and
 * asks WMI to run it under `wscript.exe`. The steps above live in
 * `desktopRestartVbs`, because they need to run in a process that outlives both
 * the host and the window it belongs to.
 * @param options - `{ vbsPath, logPath }`.
 * @returns the launcher script text, ready for `-EncodedCommand` transport.
 */
export function desktopRestartScript(options) {
  // PowerShell escapes a literal quote by doubling it inside a single-quoted
  // string. Nothing else in a Windows path needs escaping, and single quotes are
  // legal in file names, so this is not paranoia.
  const quote = (value) => `'${String(value ?? '').replace(/'/gu, "''")}'`
  const vbs = quote(options?.vbsPath)
  const log = quote(options?.logPath)
  return [
    "$ErrorActionPreference = 'SilentlyContinue'",
    `$vbs = ${vbs}`,
    `$log = ${log}`,
    // A function, not inlined calls: the log path may be empty, in which case
    // every write must be a no-op rather than an error that stops the restart.
    'function Note([string]$text) {',
    '  if ($log -ne "" -and $log -ne $null) { try { Add-Content -LiteralPath $log -Value ((Get-Date -Format "HH:mm:ss") + " " + $text) } catch { } }',
    '}',
    'Note "launcher: starting the helper through WMI"',
    // wscript, not powershell. A process created by WMI gets a console of its own,
    // and a console window -- even one hidden a moment later -- is exactly what the
    // user asked not to see. wscript.exe is a GUI-subsystem program, so there is no
    // console to show, and the VBScript it runs can wait, kill and start without
    // ever needing one. `//B` suppresses every message box it could otherwise raise.
    // Resolved through SystemRoot rather than left to PATH. Every restart fails at
    // this first step on a machine whose PATH has no System32, or where a policy
    // replaced it -- a failure that looks like "the helper never ran" and leaves no
    // trace, which is the shape of the intermittent reports from other machines.
    "$scriptHost = $env:SystemRoot + '\\System32\\wscript.exe'",
    'if (-not (Test-Path -LiteralPath $scriptHost)) { $scriptHost = "wscript.exe" }',
    `$cmd = '"{0}" //B //Nologo "{1}"' -f $scriptHost, $vbs`,
    'try {',
    '  $created = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = $cmd }',
    '  if ($null -eq $created -or $created.ReturnValue -ne 0) { throw ("ReturnValue=" + $created.ReturnValue) }',
    '  Note ("launcher: helper " + $created.ProcessId + " is running outside this process tree")',
    '} catch {',
    '  Note ("launcher: WMI refused (" + $_.Exception.Message + "), running the helper in place")',
    '  cscript.exe //B //Nologo $vbs',
    '}',
  ].join('\n')
}

/**
 * The part that actually kills and restarts, as VBScript.
 *
 * VBScript, not PowerShell, and the reason is the one the user kept pointing at:
 * a window. PowerShell is a console program, so any process that starts it gets a
 * console window, and `-WindowStyle Hidden` only hides one that already exists --
 * it still flashes and still costs a taskbar entry for the moment it lives. A
 * WScript host is a GUI-subsystem program with no console to inherit, and the
 * script below does everything the PowerShell worker did -- per-pid termination
 * through WMI, polling for the pid to be gone, and starting the executable again --
 * without one ever existing.
 *
 * The numbers and paths are written into the script rather than passed as
 * arguments because that keeps every quoting rule in one place: `vbsQuote` below.
 * @param options - `{ mainPid, hostPid, exePath, logPath }`.
 * @returns the helper script text.
 */
export function desktopRestartVbs(options) {
  const whole = (value) => {
    const number = Number(value)
    return Number.isFinite(number) && number > 0 ? String(Math.trunc(number)) : '0'
  }
  // VBScript escapes a literal quote by doubling it. Newlines are stripped rather
  // than escaped: there is no way to write one into a string literal without
  // changing the line structure, and a path cannot legitimately contain one.
  const vbsQuote = (value) => `"${String(value ?? '').replace(/[\r\n]/gu, '').replace(/"/gu, '""')}"`
  const mainPid = whole(options?.mainPid)
  const hostPid = whole(options?.hostPid)
  const exe = vbsQuote(options?.exePath)
  const log = vbsQuote(options?.logPath)
  return [
    'Option Explicit',
    // Written per restart: the pids and paths below belong to this run only.
    'Dim MAIN_PID, HOST_PID, EXE_PATH, LOG_PATH, EXE_DIR, EXE_NAME',
    `MAIN_PID = ${mainPid}`,
    `HOST_PID = ${hostPid}`,
    `EXE_PATH = ${exe}`,
    `LOG_PATH = ${log}`,
    '',
    // "Start the same executable again" needs the folder it lives in, not just the
    // path it arrived as. WScript.Shell launches a process in the script's own
    // working directory, and a WMI-created helper's is System32 -- so without this
    // the app would start somewhere it has never run from. The PowerShell launcher
    // this replaced did set it, which made the omission a regression rather than a
    // thing that never worked.
    'EXE_DIR = Left(EXE_PATH, InStrRev(EXE_PATH, "\\"))',
    'EXE_NAME = Mid(EXE_PATH, InStrRev(EXE_PATH, "\\") + 1)',
    '',
    'Dim fso, shell, wmi',
    'Set fso = CreateObject("Scripting.FileSystemObject")',
    'Set shell = CreateObject("WScript.Shell")',
    'Set wmi = GetObject("winmgmts:\\\\.\\root\\cimv2")',
    '',
    "' Every log write is swallowed: a restart must not stop because a log path",
    "' became unwritable, and the last thing this script needs is an error dialog.",
    'Sub Note(text)',
    '  On Error Resume Next',
    '  Dim file',
    '  If LOG_PATH <> "" Then',
    '    Set file = fso.OpenTextFile(LOG_PATH, 8, True)',
    '    file.WriteLine Stamp() & " " & text',
    '    file.Close',
    '  End If',
    'End Sub',
    '',
    'Function Stamp()',
    '  Stamp = Right("0" & Hour(Time), 2) & ":" & Right("0" & Minute(Time), 2) & ":" & Right("0" & Second(Time), 2)',
    'End Function',
    '',
    'Function Alive(pid)',
    '  Dim rows',
    '  If pid <= 4 Then',
    '    Alive = False',
    '  Else',
    '    Set rows = wmi.ExecQuery("SELECT ProcessId FROM Win32_Process WHERE ProcessId = " & pid)',
    '    Alive = (rows.Count > 0)',
    '  End If',
    'End Function',
    '',
    'Sub KillPid(pid, label)',
    '  Dim rows, p, rc',
    '  If pid <= 4 Then',
    '    Note label & ": refusing pid " & pid',
    '    Exit Sub',
    '  End If',
    '  Set rows = wmi.ExecQuery("SELECT * FROM Win32_Process WHERE ProcessId = " & pid)',
    '  If rows.Count = 0 Then',
    '    Note label & ": pid " & pid & " is already gone"',
    '    Exit Sub',
    '  End If',
    '  For Each p In rows',
    '    On Error Resume Next',
    '    rc = p.Terminate()',
    '    If Err.Number <> 0 Then',
    '      Note label & ": kill failed: " & Err.Description',
    '      Err.Clear',
    '    ElseIf rc <> 0 Then',
    '      Note label & ": kill returned " & rc',
    '    End If',
    '    On Error GoTo 0',
    '  Next',
    'End Sub',
    '',
    'Sub WaitGone(pid, label)',
    '  Dim waited',
    '  waited = 0',
    '  Do While waited < 3000',
    '    If Not Alive(pid) Then Exit Do',
    '    WScript.Sleep 50',
    '    waited = waited + 50',
    '  Loop',
    '  Note label & ": pid " & pid & " gone after " & waited & "ms = " & (Not Alive(pid))',
    'End Sub',
    '',
    "' How many processes carry this executable's name right now. Used only to tell",
    "' whether the instance this script just started actually survived -- Windows",
    "' gives no handle back from Shell.Run, and an Electron app that loses the",
    "' single-instance race exits again within a second of starting.",
    'Function CountByName(name)',
    '  Dim rows',
    '  CountByName = 0',
    '  On Error Resume Next',
    // The name comes from a path, so it cannot contain a quote, and WMI wants
    // doubled quotes inside a string literal -- which VBScript has no way to write
    // for a single quote except through Chr(39).
    '  Set rows = wmi.ExecQuery("SELECT ProcessId FROM Win32_Process WHERE Name = " & Chr(39) & name & Chr(39))',
    '  If Err.Number = 0 Then CountByName = rows.Count',
    '  Err.Clear',
    '  On Error GoTo 0',
    'End Function',
    '',
    'Sub StartExe()',
    '  Dim attempt, running',
    '  attempt = 0',
    '  Do While attempt < 2',
    '    attempt = attempt + 1',
    '    Note "helper: starting the executable (attempt " & attempt & ")"',
    '    On Error Resume Next',
    '    shell.CurrentDirectory = EXE_DIR',
    '    shell.Run """" & EXE_PATH & """", 1, False',
    '    If Err.Number <> 0 Then',
    '      Note "helper: start failed: " & Err.Description',
    '      Err.Clear',
    '    End If',
    '    On Error GoTo 0',
    // Longer than any measured cold start: the point is to notice an instance that
    // was discarded, not to wait for a slow one.
    '    WScript.Sleep 1500',
    '    running = CountByName(EXE_NAME)',
    '    Note "helper: " & running & " process(es) named " & EXE_NAME & " after attempt " & attempt',
    '    If running > 0 Then Exit Sub',
    '  Loop',
    '  Note "helper: the executable did not stay up"',
    'End Sub',
    '',
    'Note "helper: main=" & MAIN_PID & " host=" & HOST_PID & " exe=" & EXE_PATH',
    // Let the answer reach the page before the window it was painted on begins to
    // disappear. Cutting this to zero made the reply race the teardown; it is short
    // because a fetch plus one render is measured in tens of milliseconds.
    'WScript.Sleep 400',
    'Note "helper: killing main"',
    'KillPid MAIN_PID, "helper"',
    'WaitGone MAIN_PID, "helper"',
    'Note "helper: killing host"',
    'KillPid HOST_PID, "helper"',
    'WaitGone HOST_PID, "helper"',
    // The one wait that cannot be observed from outside: the single-instance lock
    // is released by the exit itself, so a short margin is cheaper than a probe
    // that does not exist.
    'WScript.Sleep 400',
    'If fso.FileExists(EXE_PATH) Then',
    // Starting a second instance while the first still holds the lock produces a
    // process that exits again immediately -- which from the outside is
    // indistinguishable from "restart did nothing". So the terminator's own result
    // decides whether there is any point in starting one at all, and the answer is
    // written to the log either way.
    '  If Alive(MAIN_PID) Or Alive(HOST_PID) Then',
    '    Note "helper: the old process is still there after the kill; not starting a second one, because it would be discarded"',
    '  Else',
    // Window state 1: the app's own window shows. Nothing is inherited from this
    // script -- it has no console and belongs to no job object, because WMI created
    // it -- so the window that appears is the app's, and closing any other window
    // cannot take it down.
    '    StartExe',
    '  End If',
    'Else',
    '  Note "helper: the executable is not on disk"',
    'End If',
    'Note "helper: done"',
  ].join('\n')
}
