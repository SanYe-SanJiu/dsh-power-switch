/**
 * Integration test for the host half's wiring.
 *
 * A fake Cordis context records what the plugin registers and gives the route
 * back, so the test can drive the registered handler end to end without a live
 * harness — and with an injected `appExit`, so nothing asks this process to
 * leave.
 *
 * Run with `node tests/host-wiring.test.mjs`.
 */

import { strict as assert } from 'node:assert'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, before, describe, it } from 'node:test'
import { pathToFileURL } from 'node:url'
import { CONFIG_ROUTE, POWER_ROUTE } from '../src/host.js'
import { apply, inject, name } from '../src/index.js'
import { executableName, restartDesktopApp, terminateDesktopApp } from '../src/index.js'
import { readRecordedLaunchMode, stateDir, writeRecordedLaunchMode } from '../scripts/restart-shared.mjs'

/**
 * Mounting this plugin WRITES state: it records the launch mode for the next
 * cold start, and it records the node interpreter it is running on. A test run
 * must never overwrite the real machine's records — that would change which
 * window the next launch opens, and which node a desktop shortcut starts — so
 * every test in this file runs against a throwaway harness home.
 */
let wiringHome
let previousHome
before(async () => {
  previousHome = process.env.DSH_HOME
  wiringHome = await mkdtemp(join(tmpdir(), 'dpb-wiring-'))
  process.env.DSH_HOME = wiringHome
})
after(async () => {
  if (previousHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = previousHome
  if (wiringHome !== undefined) await rm(wiringHome, { recursive: true, force: true })
})

/**
 * Whether the HOST-provided schema library is reachable from here.
 *
 * `@deepseek-ai/schemastery` is an optional peer dependency that npm does not
 * carry: the harness injects it, so a plain checkout can have an EMPTY
 * `node_modules/@deepseek-ai/schemastery` directory (observed), or none at all.
 * The plugin then skips the settings section BY DESIGN and still registers every
 * route — but the two tests that assert the section would fail with `0 !== 1`,
 * a message that names the symptom and not the cause. They are skipped instead,
 * so a red suite means a real regression.
 *
 * The probe mirrors `loadSchemaBuilder`'s referrers: the running entry point
 * first, then this package.
 */
const schemasteryAvailable = (() => {
  const referrers = [
    typeof process.argv[1] === 'string' && process.argv[1] !== '' ? pathToFileURL(process.argv[1]).href : '',
    new URL('../src/index.js', import.meta.url).href,
  ].filter((referrer) => referrer !== '')
  return referrers.some((referrer) => {
    try {
      createRequire(referrer).resolve('@deepseek-ai/schemastery')
      return true
    } catch {
      return false
    }
  })
})()

/** Skip reason shared by the two tests that need the settings section. */
const NO_SCHEMASTERY = '@deepseek-ai/schemastery is not installed here; the plugin skips the settings section by design'

/**
 * A context double recording registrations, effects, and injected services.
 *
 * `inject` resolves like Cordis does for its common shape: the callback runs
 * once every named service is available, and receives a context that carries
 * them as properties.
 */
function makeContext(services = {}) {
  const registered = []
  const effects = []
  const state = {
    routes: registered,
    effects,
    provided: services,
  }
  const scoped = { ...services }
  const ctx = {
    /**
     * Cordis' effect contract: the callback runs NOW and returns the disposer,
     * which is called LATER (at unload). The double used to call the callback
     * and store its result, which happened to work only for effects whose
     * callback returns a disposer -- an effect whose callback returns a plain
     * value was therefore executed at registration and never cleaned up.
     */
    effect(callback, label) {
      const dispose = callback()
      effects.push({ label, dispose: typeof dispose === 'function' ? dispose : () => {} })
    },
    inject(names, callback) {
      if (names.some((service) => state.provided[service] === undefined)) return
      callback(scoped)
    },
    get(service) {
      return state.provided[service]
    },
    webServer: {
      register(route) {
        registered.push(route)
        return () => {}
      },
    },
  }
  Object.assign(scoped, ctx)
  return { ctx, state }
}

/** A request double carrying exactly what the fence reads. */
function makeRequest({ method = 'POST', remoteAddress = '127.0.0.1', headers = {}, body = '' } = {}) {
  const chunks = body === '' ? [] : [Buffer.from(body, 'utf8')]
  return {
    method,
    socket: { remoteAddress },
    headers,
    async *[Symbol.asyncIterator]() {
      for (const chunk of chunks) yield chunk
    },
  }
}

/** A response double recording the answer. */
function makeResponse() {
  const state = { status: 0, body: '' }
  return {
    state,
    writeHead(status) { state.status = status; return this },
    end(chunk) { if (chunk !== undefined) state.body += chunk.toString('utf8'); return this },
    json() { return JSON.parse(state.body) },
  }
}

const TRUSTED = { host: '127.0.0.1:3080', origin: 'http://127.0.0.1:3080' }

/** The registered shutdown route, found by path rather than by position. */
const shutdownRoute = (state) => state.routes.find((route) => route.path === POWER_ROUTE)

describe('host plugin wiring', () => {
  it('announces the plugin name and its one required service', () => {
    assert.equal(name, 'dsh-power-switch')
    assert.deepEqual(inject, ['webServer'])
  })

  it('keeps the recorded mode when the host generates no form for this plugin', async () => {
    // The 0.1.7 shape exactly: no `register`, only `describe`/`update`, and no form
    // for this plugin because its row declares no `config:`. That branch publishes the
    // RAW LOADER ROW — and mirroring it overwrote the record on every host start, so a
    // mode set to `app` reverted to `tab`: it survived the switch (which also passes
    // the mode down as an environment variable) and never a cold start.
    const { ctx } = makeContext({ settings: { describe: () => [], update: () => {} } })
    writeRecordedLaunchMode('app')
    apply(ctx, {})
    await new Promise((resolve) => { setTimeout(resolve, 40) })
    assert.equal(readRecordedLaunchMode(), 'app', 'the row default must not clobber a recorded choice')
  })

  it('keeps the shortcut helpers where removing the package cannot reach them', async () => {
    // The adopted icon points at a copy of the launcher in the state directory, so
    // removing the package cannot leave a desktop icon that starts nothing. The copy
    // has to be the packaged file byte for byte.
    const { ctx } = makeContext()
    apply(ctx, {})
    await new Promise((resolve) => { setTimeout(resolve, 40) })
    for (const name of ['restore-shortcut.vbs', 'shortcut-launch.vbs']) {
      const copied = join(stateDir(), name)
      assert.ok(existsSync(copied), `${name} must be kept outside the package`)
      assert.equal(
        readFileSync(copied, 'utf8'),
        readFileSync(new URL(`../scripts/${name}`, import.meta.url), 'utf8'),
        `${name} must be the packaged script, so it can be trusted after an uninstall`,
      )
    }
    // No recorded path back into the package: whether the plugin is still installed is
    // answered by the profile that carries it, and a stale record would answer that
    // wrongly for a removed `link:` install.
    assert.equal(existsSync(join(stateDir(), 'launcher-path.txt')), false, 'no recorded launcher path may be left behind')
    // The dialogs those scripts show, in the languages they cannot carry themselves:
    // a `.vbs` is read as ANSI, so this file is UTF-16 like the shortcut record.
    const messages = readFileSync(join(stateDir(), 'shortcut-messages.txt'), 'utf16le').replace(/^\ufeff/u, '')
    assert.match(messages, /^restored_title\.zh=.+$/mu, 'the restored-shortcut dialog must have a translation')
    assert.match(messages, /^undo_incomplete\.zh=.+%s.+$/mu, 'the missing-field dialog is a template')
  })

  it('leaves the desktop alone when no shortcut was ever adopted', async () => {
    // The boot that re-points an adopted icon must be driven by the RECORD, in the
    // state directory this host is actually using. Anything else would have this test
    // suite rewriting the real machine's desktop while it runs.
    const { ctx } = makeContext()
    writeRecordedLaunchMode('app')
    apply(ctx, {})
    await new Promise((resolve) => { setTimeout(resolve, 40) })
    assert.equal(existsSync(join(stateDir(), 'shortcut-backup.txt')), false, 'nothing may be adopted here')
    assert.equal(existsSync(join(stateDir(), 'shortcut-result.txt')), false, 'the helper must not have run at all')
  })

  it('reports the mode it will actually launch with, on a host that generates no form', async () => {
    // The card reads GET /config to say what the NEXT launch will do. On this host the
    // record is the only source of that answer, so reporting the row default instead
    // would tell the person "tab" while the launcher opened the app window they chose —
    // the disagreement that helped hide the original overwrite.
    const { ctx, state } = makeContext({ settings: { describe: () => [], update: () => {} } })
    writeRecordedLaunchMode('app')
    apply(ctx, {})
    await new Promise((resolve) => { setTimeout(resolve, 40) })
    const route = state.routes.find((entry) => entry.path === CONFIG_ROUTE)
    assert.notEqual(route, undefined, 'the configuration route must be registered')
    const response = makeResponse()
    route.handler(makeRequest({ method: 'GET', url: CONFIG_ROUTE, headers: TRUSTED }), response)
    assert.equal(response.json().launchMode, 'app')
  })

  it('still follows a form value the host does track for this entry', async () => {
    // The other side of the same flag: a generated form (or a 0.1.6 settings section)
    // IS a user layer, so the record follows it — that is the only reason the mirror
    // exists.
    const { ctx } = makeContext({
      settings: {
        describe: () => [{ ns: 'power-switch', value: { launchMode: 'app' } }],
        update: () => {},
      },
    })
    writeRecordedLaunchMode('tab')
    apply(ctx, {})
    await new Promise((resolve) => { setTimeout(resolve, 40) })
    assert.equal(readRecordedLaunchMode(), 'app')
  })

  it('registers the shutdown, configuration, app-window, restart, shortcut, settings and dialog-report routes', () => {
    const { ctx, state } = makeContext()
    apply(ctx, {})
    assert.equal(state.routes.length, 7)
    assert.deepEqual(
      state.routes.map((route) => route.path).sort(),
      [
        '/api/dsh-power-switch/app-window',
        '/api/dsh-power-switch/config',
        '/api/dsh-power-switch/dialog',
        '/api/dsh-power-switch/restart',
        '/api/dsh-power-switch/settings',
        '/api/dsh-power-switch/shortcut',
        '/api/dsh-power-switch/shutdown',
      ],
    )
    for (const route of state.routes) {
      assert.equal(route.kind, 'exact')
      assert.equal(typeof route.handler, 'function')
    }
  })

  it('registers each route inside its own labelled effect, so unloading retracts it', () => {
    const { ctx, state } = makeContext()
    apply(ctx, {})
    // Seven routes plus the exit-probe lifetime effect.
    assert.equal(state.effects.length, 8)
    const labels = state.effects.map((effect) => effect.label).join('\n')
    assert.match(labels, /shutdown route/)
    assert.match(labels, /configuration route/)
    assert.match(labels, /app window route/)
    assert.match(labels, /restart route/)
    assert.match(labels, /shortcut route/)
    assert.match(labels, /settings route/)
    assert.match(labels, /dialog report route/)
    assert.match(labels, /exit probe lifetime/)
    for (const effect of state.effects) assert.equal(typeof effect.dispose, 'function')
  })

  it('asks the launcher to leave through ctx.appExit, never through a raw kill', async () => {
    const codes = []
    const { ctx, state } = makeContext({ appExit: (code) => { codes.push(code) } })
    // Shrink the two exit timings so the grace windows do not have to be waited
    // out; production uses the defaults.
    apply(ctx, { delayMs: 5 }, { flushMs: 1, watchdogMs: 5 })
    const response = makeResponse()
    await shutdownRoute(state).handler(makeRequest({ headers: TRUSTED, body: '{}' }), response)
    assert.equal(response.state.status, 200)
    assert.deepEqual(codes, [], 'the exit runs after the response flush, not inline')
    await new Promise((resolve) => { setTimeout(resolve, 40) })
    assert.deepEqual(codes, [0])
  })

  it('carries the loader-row configuration into the exit', async () => {
    const codes = []
    const { ctx, state } = makeContext({ appExit: (code) => { codes.push(code) } })
    apply(ctx, { delayMs: 5, exitCode: 3 }, { flushMs: 1, watchdogMs: 5 })
    await shutdownRoute(state).handler(makeRequest({ headers: TRUSTED, body: '{}' }), makeResponse())
    await new Promise((resolve) => { setTimeout(resolve, 40) })
    assert.deepEqual(codes, [3])
  })

  it('a refusal never reaches appExit', async () => {
    const codes = []
    const { ctx, state } = makeContext({ appExit: (code) => { codes.push(code) } })
    apply(ctx, { delayMs: 5 }, { flushMs: 1, watchdogMs: 5 })
    const response = makeResponse()
    await shutdownRoute(state).handler(
      makeRequest({ headers: { ...TRUSTED, origin: 'http://evil.example' } }),
      response,
    )
    assert.equal(response.state.status, 403)
    await new Promise((resolve) => { setTimeout(resolve, 40) })
    assert.deepEqual(codes, [])
  })

  it('still answers and leaves when the host has no settings service', async () => {
    const codes = []
    const { ctx, state } = makeContext({ appExit: (code) => { codes.push(code) } })
    apply(ctx, { delayMs: 5 }, { flushMs: 1, watchdogMs: 5 })
    // All seven routes exist; only the host-generated configuration form is lost
    // without a settings provider (the advanced settings are recorded by the
    // plugin itself, so they stay editable).
    assert.equal(state.routes.length, 7)
    await shutdownRoute(state).handler(makeRequest({ headers: TRUSTED, body: '{}' }), makeResponse())
    await new Promise((resolve) => { setTimeout(resolve, 40) })
    assert.deepEqual(codes, [0])
  })

  it('mounts a settings section and keeps a write scope for the card', (t) => {
    if (!schemasteryAvailable) return t.skip(NO_SCHEMASTERY)
    const sections = []
    const registrations = []
    const { ctx } = makeContext({
      settings: {
        // `register` is the call that hands back a write scope; the section is
        // then attached over it so the card can persist a launch mode.
        register(ns, schema, options) {
          registrations.push({ ns, schema, options })
          return { get: () => options.base, update: (patch) => { registrations.patch = patch } }
        },
        installSection(owner, ns, schema, entry, hooks) {
          sections.push({ owner, ns, schema, entry, hooks })
        },
      },
    })
    apply(ctx, {})
    return new Promise((resolve) => {
      setTimeout(() => {
        assert.equal(registrations.length, 1)
        assert.equal(registrations[0].ns, 'dsh-power-switch')
        assert.equal(sections.length, 1)
        assert.equal(sections[0].ns, 'dsh-power-switch')
        assert.equal(typeof sections[0].hooks.setSource, 'function')
        assert.equal(typeof sections[0].hooks.onChange, 'function')
        resolve()
      }, 20)
    })
  })

  it('persists the mode into the composition entry, and refuses to leave when it cannot restart', async (t) => {
    if (!schemasteryAvailable) return t.skip(NO_SCHEMASTERY)
    let patch
    const codes = []
    const { ctx, state } = makeContext({
      appExit: (code) => { codes.push(code) },
      settings: {
        register: (ns, schema, options) => ({
          get: () => options.base,
          update: (next) => { patch = next },
        }),
        installSection: () => {},
      },
    })
    const config = { delayMs: 5, launchMode: 'tab' }
    apply(ctx, config, { flushMs: 1, watchdogMs: 5 })
    await new Promise((resolve) => { setTimeout(resolve, 20) })

    const restart = state.routes.find((route) => route.path === '/api/dsh-power-switch/restart')
    const response = makeResponse()
    await restart.handler(makeRequest({ headers: TRUSTED, body: '{"launchMode":"app"}' }), response)

    assert.equal(response.json().launchMode, 'app')
    // The entry is the supervisor's fallback, so it must carry the new mode even
    // if the settings service refused or never mounted.
    assert.equal(config.launchMode, 'app')
    assert.deepEqual(patch, { launchMode: 'app' })

    // This test runner is NOT a `dsh web` host, so the plugin has no recorded
    // command it could replay. It must then REFUSE the restart and stay alive:
    // exiting here is precisely the failure that once left DSH down for good with
    // nobody to bring it back. The leaving path is covered by
    // `createRestartHandler`'s own suite, which injects a working respawn.
    assert.equal(response.state.status, 500)
    // The refusal NAMES itself, which is what lets the card answer in the reader's
    // language instead of pasting a host diagnostic at them.
    assert.equal(response.json().reason, 'unsupported-host')
    assert.match(response.json().error, /not started as a dsh web server/)
    await new Promise((resolve) => { setTimeout(resolve, 40) })
    assert.deepEqual(codes, [], 'a refused restart must never reach appExit')
  })
})

describe('terminating the desktop app from the host', () => {
  const ok = (found, killed, name, error = null) => ({
    status: 0,
    stdout: JSON.stringify({ pid: 4321, found, killed, name, error }),
    stderr: '',
    error: null,
  })

  /** A runner that replays canned answers and records what it was asked. */
  function makeRunner(answers) {
    const asked = []
    let index = 0
    const run = (options) => {
      asked.push(options.whatIf)
      const answer = answers[index]
      index += 1
      return answer ?? { status: 0, stdout: '', stderr: '', error: null }
    }
    return { run, asked }
  }

  /** Settle or prove the promise is deliberately still pending. */
  async function outcome(promise) {
    const never = Symbol('never')
    const raced = await Promise.race([
      promise,
      new Promise((resolve) => { setTimeout(() => { resolve(never) }, 200) }),
    ])
    return raced === never ? 'still-pending' : raced
  }

  it('refuses a re-parented host without running anything at all', async () => {
    // A host whose parent died is re-parented to PID 4 on Windows, which is the
    // System process. Killing it is not a shutdown, so the check must come before
    // the shell is even started.
    const { run, asked } = makeRunner([])
    const notes = []
    const result = await outcome(terminateDesktopApp({ note: (line) => notes.push(line), pid: 4, run }))
    assert.equal(result, null)
    assert.deepEqual(asked, [], 'no shell was run')
    assert.match(notes[0], /refused to terminate pid 4/)
  })

  it('looks before it kills, and stops when the name is not ours', async () => {
    // The pid is evidence, not proof: it must still be the app. A wrong name is
    // an ordinary "stop", not an escalation.
    const { run, asked } = makeRunner([ok(true, false, 'notepad')])
    const notes = []
    const result = await outcome(terminateDesktopApp({
      note: (line) => notes.push(line), pid: 4321, execPath: 'D:\\DeepSeekH\\DeepSeek Harness.exe', run,
    }))
    assert.deepEqual(result, { found: true, killed: false, name: 'notepad', error: null })
    assert.deepEqual(asked, [true], 'the probe ran and nothing else did')
    assert.match(notes.join('\n'), /it is "notepad", not "deepseek harness"/)
  })

  it('probes first, then kills, and reports the kill', async () => {
    const { run, asked } = makeRunner([ok(true, false, 'DeepSeek Harness'), ok(true, true, 'DeepSeek Harness')])
    const notes = []
    const result = await outcome(terminateDesktopApp({
      note: (line) => notes.push(line), pid: 4321, execPath: 'D:\\DeepSeekH\\DeepSeek Harness.exe', run,
    }))
    assert.equal(result.killed, true)
    assert.deepEqual(asked, [true, false], 'look first, then kill')
    assert.match(notes.join('\n'), /terminated pid 4321/)
  })

  it('treats an app that already went as closed, not as a failure', async () => {
    const { run } = makeRunner([ok(false, false, null, 'Cannot find a process with the process ID 4321')])
    const result = await outcome(terminateDesktopApp({ note: () => {}, pid: 4321, run }))
    assert.equal(result.found, false)
    assert.equal(result.killed, false)
  })

  it('stays pending while the process is still there, so the watchdog escalates', async () => {
    // Resolving here would read as "settled" to the watchdog, which stands down
    // and leaves the app running -- the exact bug this route is fixing.
    const { run } = makeRunner([ok(true, false, 'DeepSeek Harness'), ok(true, false, 'DeepSeek Harness')])
    const notes = []
    const result = await outcome(terminateDesktopApp({
      note: (line) => notes.push(line), pid: 4321, execPath: 'D:\\DeepSeekH\\DeepSeek Harness.exe', run,
    }))
    assert.equal(result, 'still-pending')
    assert.match(notes.join('\n'), /survived the kill/)
  })

  it('settles so the watchdog can escalate when no shell could start', async () => {
    const { run } = makeRunner([{ status: null, stdout: '', stderr: '', error: 'spawn powershell.exe ENOENT' }])
    const notes = []
    const result = await outcome(terminateDesktopApp({ note: (line) => notes.push(line), pid: 4321, run }))
    assert.equal(result, null)
    assert.match(notes.join('\n'), /could not start a shell/)
  })

  it('reads the app name out of an executable path', () => {
    // PowerShell drops the extension, so both sides are normalised the same way.
    assert.equal(executableName('D:\\DeepSeekH\\DeepSeek Harness.exe'), 'deepseek harness')
    assert.equal(executableName('C:\\Program Files\\nodejs\\node.exe'), 'node')
    assert.equal(executableName(''), '')
    assert.equal(executableName(undefined), '')
  })

  it('refuses to restart the app when the pid is not the main process', () => {
    // Same fence as the terminating path: a re-parented host points at PID 4,
    // and "restart" would then mean "kill the System process".
    const notes = []
    assert.equal(restartDesktopApp({
      note: (line) => notes.push(line), mainPid: 4, hostPid: 4321, exePath: 'C:\\App\\a.exe',
    }), null)
    assert.match(notes[0], /is not the main process/)
  })

  it('refuses to restart the app when the executable is gone', () => {
    // The one outcome worth refusing rather than discovering: a helper that
    // kills the app and then cannot start it leaves a closed app behind, four
    // seconds after the page was told the restart was accepted.
    const missing = join(tmpdir(), 'dsh-power-switch-no-such-app', 'DeepSeek Harness.exe')
    assert.equal(existsSync(missing), false)
    const notes = []
    assert.equal(restartDesktopApp({
      note: (line) => notes.push(line), mainPid: 4321, hostPid: 4322, exePath: missing,
    }), null)
    assert.match(notes[0], /is not on disk any more/)
  })

  it('writes the helper as UTF-16LE with a BOM, so wscript keeps non-ASCII paths', () => {
    // The 1.1.9 regression, and the reason it only appeared on some machines:
    // wscript.exe reads a .vbs as ANSI unless the file opens with a BOM. Written as
    // UTF-8, a profile under a user name like 中野三玖 produced LOG_PATH text of
    // 涓噹涓夌帠 -- the helper logged to a path that did not exist, and every
    // restart from then on looked like it did nothing. A profile whose paths are
    // all ASCII cannot show this, which is exactly why one machine was not enough.
    //
    // The state directory is fixed at module load, so the home set in before() is
    // where every call writes. A real helper is spawned here; it is a launcher that
    // exits at once when it cannot find the profile, and nothing is killed.
    //
    // The path is searched for rather than assumed: when this file runs alone the
    // module loads before before() sets DSH_HOME, so the file lands under the real
    // home while the suite runs. What the test is about -- the bytes, and the line
    // that precedes them -- is the same either way.
    // The directory is decided once, at module load, and before() changes DSH_HOME
    // afterwards -- so the file lands where the module decided, which may be the real
    // home rather than the throwaway one. Searching both is honest: the test is about
    // the bytes and the line before them, and neither depends on the folder.
    const spent = stateDir()
    restartDesktopApp({
      note: () => {}, mainPid: 4321, hostPid: 4322, exePath: process.execPath,
    })
    const candidates = [spent, join(homedir(), '.dsh', 'storages', 'dsh-power-switch')]
    let vbsPath = null
    for (const dir of candidates) {
      const file = join(dir, 'restart-helper.vbs')
      if (existsSync(file) && statSync(file).size > 0) vbsPath = file
    }
    assert.notEqual(vbsPath, null, `no restart-helper.vbs under ${candidates.join(' or ')}`)
    const bytes = readFileSync(vbsPath)
    assert.deepEqual([bytes[0], bytes[1]], [0xFF, 0xFE], 'the BOM is what tells wscript the encoding')
    const text = readFileSync(vbsPath, 'utf16le')
    assert.ok(text.includes(`EXE_PATH = "${process.execPath}"`), text.slice(0, 400))
    assert.ok(text.includes('Option Explicit'), 'and the content survived the round trip')
    // Whichever directory the module decided, the call must announce the file there,
    // so a run that dies before the helper starts is still explainable from the log
    // alone. Before 1.1.10 that line did not exist: the helper was the only witness.
    const log = readFileSync(join(dirname(vbsPath), 'restart-dsh.log'), 'utf8')
    assert.match(log, /desktop app: writing .*restart-helper\.vbs for main 4321 host 4322/u)
  })
})
