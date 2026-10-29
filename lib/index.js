/**
 * dsh-power-switch — host half.
 *
 * Registers three trusted HTTP routes on the composition's `webServer`: one to
 * read the effective configuration, one to shut down, and one to save a launch
 * mode and restart into it. The shutdown asks the launcher to leave through the
 * graceful path it already owns (`ctx.appExit`, provided by
 * `@deepseek-ai/dsh-cmdline` and wired to the CLI's bounded shutdown
 * controller) — the same call the headless and SDK apps use. Nothing here kills
 * a process directly: disposal flushes sessions and settings first, and a
 * stalled disposal still ends in a forced exit after the launcher's grace.
 */

import { spawn, spawnSync } from 'node:child_process'
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  dshHome,
  ensureStateDir,
  logPath,
  openWindow,
  readRecordedLaunchMode,
  readRecordedSettings,
  resolveLaunchMode,
  settingsPath,
  stateDir,
  writeBootRecord,
  writeNodePath,
  writeRecordedLaunchMode,
  writeRecordedSettings,
  writeRecordedTokenUrl,
} from '../scripts/restart-shared.mjs'
import {
  APP_WINDOW_ROUTE,
  CONFIG_ROUTE,
  DIALOG_ROUTE,
  POWER_ROUTE,
  RESTART_ROUTE,
  SETTINGS_ROUTE,
  SHORTCUT_ROUTE,
  createAppWindowHandler,
  createConfigHandler,
  createDialogReportHandler,
  createExitResponder,
  createPowerHandler,
  createRestartHandler,
  createSettingsHandler,
  createShortcutHandler,
  chooseShortcutAction,
  isDesktopHost,
  desktopRestartScript,
  desktopRestartVbs,
  desktopTerminateScript,
  parseDesktopTerminateResult,
  parseShortcutResult,
  relaunchPlan,
  renderShortcutMessages,
  resolveConfig,
  restartHelperEnv,
  schemasteryReferrers,
  shortcutVerdict,
  shouldOpenStartupWindow,
} from './host.js'

/**
 * The shared diagnostic log — under the harness home, NOT in this package.
 *
 * A log inside the installed package is wrong twice over: the package can live
 * in a read-only store, and the file it produces carries authenticated
 * `?token=…` URLs and this machine's paths into whatever repository holds the
 * checkout.
 */
const RESTART_LOG = logPath()

/**
 * What the detached restart helper did, step by step.
 *
 * A separate file from the host's log because it outlives the host: the host is
 * one of the two processes the helper kills, so anything written after that
 * point can only come from the helper. A restart that reports success in
 * `restart-dsh.log` and then does nothing leaves no other trace.
 */
const HELPER_LOG = join(dirname(RESTART_LOG), 'restart-helper.log')

/**
 * This package's own directory, which holds the CODE the helper runs.
 *
 * State no longer lives here (see `stateDir()`); only the `.vbs` wrappers and
 * the helper scripts are read from it, and those are read-only.
 */
const WORKSPACE_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')

/**
 * How this process was started, captured while it is running.
 *
 * This replaced a hard-coded `<checkout>/apps/cli/lib/bin.js`, which exists only
 * in a DSH source checkout: on any other machine the restart supervisor spawned
 * a path that was not there, and because that failure is asynchronous the host
 * had already exited — taking DSH down with nobody left to bring it back.
 */
const BOOT = {
  execPath: process.execPath,
  execArgv: process.execArgv,
  argv: process.argv.slice(1),
  cwd: process.cwd(),
}

/**
 * The derived relaunch command, or `{ error }` when this host cannot be replayed.
 * Filled in once per load; read by the restart route.
 */
let launchPlan = null

/**
 * The port this host actually serves on, once the Web server reports it.
 *
 * Handed to the restart helper: it probes the live host on this port and filters
 * the host's recorded URL by it, so a DSH on a non-default port is restarted
 * instead of being reported as "no host found".
 */
let livePort = null

/**
 * The desktop shortcut this plugin places, and what it says.
 *
 * The name is mode-neutral on purpose: the launcher reads the stored mode on
 * every launch, so a name claiming one shape would be wrong half the time. It is
 * deliberately NOT "DSH" either -- overwriting a shortcut the person already made
 * for themselves is not this plugin's business.
 */
const SHORTCUT_NAME = 'DSH 启动器'
const SHORTCUT_DESCRIPTION = '启动 DSH 并按卡片里存着的窗口模式打开（tab / app）。'

/* The route owns one exact path, so it cannot shadow a host surface. */
export const name = 'dsh-power-switch'

/**
 * The `webServer` routes are the whole delivery mechanism; `settings` only adds
 * a configuration page and is optional on purpose, so a deployment without a
 * settings provider still gets a working button.
 */
export const inject = ['webServer']

/** @typedef {{ delayMs?: number, exitCode?: number, hard?: boolean, launchMode?: 'tab'|'app' }} Config */

/**
 * Why the old file-URL fallback for schemastery is gone.
 *
 * It tried `<this package>/../../node_modules/@deepseek-ai/schemastery/lib/
 * index.mjs`. Measured with `new URL('../../', import.meta.url)`:
 *
 *   dev checkout  -> G:/test/c/node_modules/@deepseek-ai/schemastery/...   exists
 *   profile       -> <profile>/node_modules/node_modules/@deepseek-ai/...  never exists
 *
 * It only ever worked in a developer checkout — the one layout where the package
 * directory is a SIBLING of a `node_modules` — so it was a second chance that
 * could not fire where it was needed. The bare specifier is the only leg now, and
 * its failure is reported instead of swallowed.
 */

/**
 * Mount the power-switch routes.
 *
 * Two launch modes, ONE exit. The mode decides what happens after the process
 * is gone -- the detached helper reopens a tab or an app window -- and never
 * whether it goes: a mode-dependent exit would mean one of the two could stall,
 * which is exactly the failure this plugin has already had once.
 * @param ctx - host plugin context carrying `webServer`.
 * @param config - optional loader-row configuration.
 * @param timings - test seam for the two exit timings; production uses defaults.
 */
export function apply(ctx, config = {}, timings = {}) {
  /**
   * The effective configuration: the composition's row config (or the last
   * settings section the host published), overlaid with what the card recorded.
   *
   * The recorded layer wins — the same precedence a settings document has on
   * 0.1.6, where a user edit outranks the row's base. It exists because DSH 0.1.7
   * has no writable plugin settings surface for a plugin that declares no schema,
   * which would otherwise leave `delayMs`, `exitCode` and `hard` editable only by
   * hand-editing the profile patch.
   * @param base - the row config, or the section the host last published.
   * @returns the effective configuration.
   */
  const applyRecorded = (base) => resolveConfig({ ...(base ?? {}), ...readRecordedSettings() })
  // Mutable so a settings write reaches the next request without re-registering.
  let current = applyRecorded(config)
  /** The settings scope, once one is attached: lets the card persist a choice. */
  let scope

  /**
   * Append one line to the restart log the relaunch helper also writes.
   *
   * The exit path used to fail silently: the response reached the card, the
   * helper started, and the process simply kept running, which left no evidence
   * anywhere because the helper's own log only began when the port went quiet.
   * This records the decision BEFORE anything irreversible happens, so the next
   * failure is diagnosable from a file instead of from a hung page.
   *
   * Declared BEFORE the settings injection on purpose. That injection can run
   * synchronously — `ctx.inject` calls back the moment the service exists, which
   * is immediately in a host that has one — and passing a `const` declared below
   * it threw `Cannot access 'note' before initialization`.
   * @param message - the line to append.
   */
  const note = (message) => {
    try {
      const line = `[${new Date().toLocaleTimeString('en-GB', { hour12: false })}] power-switch: ${message}\n`
      appendFileSync(RESTART_LOG, line)
    } catch {
      // Diagnostics never block an exit.
    }
  }

  /**
   * Take a configuration the host's settings store published.
   *
   * `mirrors` is load-bearing, not cosmetic. The plugin records the launch mode
   * itself for the readers that run OUTSIDE the host, and this sink is one of the
   * two events allowed to write that record; the other is the person's explicit
   * choice. A host that generates no settings form for this plugin publishes the
   * RAW LOADER ROW in its place — nobody chose that value — and mirroring it
   * overwrote the record the card had just written: a mode set to `app` reverted to
   * `tab` at every host start, and survived only the restart that also passed the
   * mode down as an environment variable. A cold start has no such variable, so it
   * read the clobbered file and opened a tab.
   * @param next - the resolved configuration.
   * @param mirrors - whether the value came from a real user layer.
   */
  const publishFromStore = (next, mirrors = true) => {
    current = applyRecorded(next)
    if (mirrors !== true) return
    try {
      writeRecordedLaunchMode(next.launchMode)
    } catch {
      // A record that cannot be written costs persistence, not the boot.
    }
  }

  ctx.inject(['settings'], (settingsCtx) => {
    installSettingsSection(
      settingsCtx,
      ctx,
      config,
      publishFromStore,
      (attached) => { scope = attached },
      note,
    )
  })

  /**
   * The mode the NEXT window should use.
   *
   * The settings DOCUMENT wins over the loader row, because that is where the
   * card writes its choice and the loader row carries no `launchMode` at all
   * (it is only ever changed in memory by a switch). Reading it here rather than
   * from `current` also removes a race: the settings section publishes into
   * `current` asynchronously, and a startup window must not depend on winning
   * that race.
   *
   * The plugin's own record is in the chain because DSH 0.1.7 retired the
   * settings document: on such a host the document answers nothing, and without
   * the record a stored "app" would silently open a tab on the next launch.
   * @returns `'app'` or `'tab'`.
   */
  const startupMode = () => resolveLaunchMode(settingsPath()) ?? current.launchMode

  // Seed the record when it is missing, so a host without a settings document
  // still has something to read on the next cold start. Never overwritten here:
  // an existing record is the user's last explicit choice, and the document (if
  // the host has one) is mirrored over it above.
  if (readRecordedLaunchMode() === null) {
    try {
      writeRecordedLaunchMode(startupMode())
    } catch {
      // A state directory that cannot be written costs persistence, not the boot.
    }
  }

  /**
   * Keep the pieces that a removed package can no longer provide.
   *
   * Adopting the desktop icon points it at this package's launcher, so uninstalling
   * the plugin used to leave a desktop icon that could not start DSH at all -- and
   * the record of the original, plus the tool that replays it, lived in the very
   * package being removed. Both are therefore kept in the state directory, written on
   * every boot (a few kilobytes, idempotent, refreshed so they track the installed
   * version):
   *
   *  - `shortcut-launch.vbs`, which the adopted shortcut points at. While a profile
   *    still carries the plugin it hands the launch to that profile's packaged
   *    launcher, so a normal start is unchanged; once none does, it puts the original
   *    shortcut back and says so;
   *  - `restore-shortcut.vbs`, the replayer, also reachable by double-clicking it;
   *  - `shortcut-messages.txt`, the dialogs those two show, in the languages beyond
   *    the English compiled into them. They cannot carry that text themselves: a
   *    `.vbs` is read as ANSI, and a UTF-16 script file would be a binary blob in the
   *    repository.
   *
   * What the copy must NOT be given is a recorded path back into this package. An
   * earlier build wrote one, and it answered "is the plugin installed?" wrongly for a
   * `link:` install: `dsh plugin remove` deletes the profile entry, not the checkout
   * the path pointed at, so the shortcut would have gone on launching a plugin that
   * was gone -- and the original would never have come back. The profile is the
   * authority. A stale record from that build is deleted below so it cannot come back
   * to life.
   */
  try {
    // Resolved HERE rather than from the module-load snapshot: these have to land in
    // the harness home the running host actually uses.
    const state = ensureStateDir()
    for (const name of ['shortcut-launch.vbs', 'restore-shortcut.vbs']) {
      copyFileSync(join(WORKSPACE_ROOT, 'scripts', name), join(state, name))
    }
    // UTF-16 with a BOM, like the shortcut record: the reader opens it as Unicode, and
    // a translated string is not necessarily ASCII.
    writeFileSync(join(state, 'shortcut-messages.txt'), `\ufeff${renderShortcutMessages()}`, 'utf16le')
    rmSync(join(state, 'launcher-path.txt'), { force: true })
  } catch (error) {
    note(`could not keep the shortcut helpers outside the package (${String(error?.message ?? error)})`)
  }

  // An icon this plugin adopted in an earlier version still points INSIDE the
  // package, which is the arrangement that breaks on uninstall. Re-point it at the
  // durable copy above, without waiting for the card to be touched: the record says
  // which shortcut is ours, so nothing has to be scanned or guessed.
  try {
    const owned = recordedShortcut()
    if (owned !== null && existsSync(owned)) {
      const { outcome, reported } = callShortcutHelper('apply', owned)
      const failure = shortcutVerdict('apply', outcome, reported, note)
      note(failure === null
        ? `shortcut: re-pointed the adopted icon at the durable launcher (${owned})`
        : `shortcut: could not re-point the adopted icon (${failure.error})`)
    }
  } catch (error) {
    note(`shortcut: could not re-point the adopted icon (${String(error?.message ?? error)})`)
  }

  /**
   * Read the launcher's exit callable.
   *
   * The launcher provides it before the tree mounts, so this is normally a hit
   * on the first read. The probe is kept because the only thing worse than no
   * exit is an exit whose availability was never recorded, but it is explicitly
   * bounded and cancelled: an uncancelled poll keeps the event loop alive.
   */
  const exitProbe = { cancelled: false }
  ctx.effect(() => () => { exitProbe.cancelled = true }, 'dsh-power-switch: exit probe lifetime')
  void (async () => {
    const exit = await resolveAppExit(ctx, exitProbe)
    if (exitProbe.cancelled) return
    note(`appExit resolved: ${exit === undefined ? 'absent' : 'available'}`)
  })().catch(() => {})

  /**
   * Record how this host was started, and decide whether a restart is possible.
   *
   * The command is derived from THIS process (`process.execPath` / `argv` /
   * `cwd`), so it is right on any machine and in any install layout, and it is
   * written to the state directory because two other processes need it: the
   * desktop launcher (a cold start) and the restart supervisor (the
   * replacement). It replaced a rebuilt `<checkout>/apps/cli/lib/bin.js` path
   * that only exists in a DSH source checkout.
   *
   * An unusable plan is NOT fatal. The restart route refuses before spawning
   * anything, the supervisor never writes its handshake, and this host keeps
   * serving — which is the difference between "restart is unavailable here" and
   * the failure that replaced it: DSH exiting with nothing left to bring it back.
   */
  launchPlan = relaunchPlan(BOOT, existsSync)
  if (launchPlan.error !== undefined) {
    if (isDesktopHost(process) === true) {
      // Not a defect: the desktop host's command line is a child command line,
      // and the restart path for it starts the executable instead.
      note('restart goes through the desktop executable here, not through a replay of the host command line')
    } else {
      note(`restart is unavailable in this host: ${launchPlan.error}`)
    }
  } else {
    try {
      writeBootRecord(launchPlan)
      // The interpreter too: `launch-dsh.vbs` runs the desktop launch, and a
      // machine whose Node came from nvm/fnm/volta has no
      // %ProgramFiles%\nodejs\node.exe to fall back on.
      writeNodePath(BOOT.execPath)
      note(`boot command recorded: ${launchPlan.execPath} ${launchPlan.args.join(' ')}`)
    } catch (error) {
      note(`could not record the boot command (${error.message}); the desktop launcher will fall back to dsh on PATH`)
    }
  }

  recordTokenUrl(ctx, note)

  const desktopHost = isDesktopHost(process) === true
  const exitWith = createExitResponder({
    ...timings,
    // A desktop host cannot be ended by `process.exit`: this host is a CHILD of
    // the Electron main process, and the main process keeps the window open when
    // the child goes. `hard` therefore cannot take its usual shortcut of forcing
    // the exit directly -- that is what produced "the child processes died, the
    // main one did not". See the `mustTerminateHost` note in `host.js`.
    mustTerminateHost: desktopHost,
    // The launcher's own bounded controller: disposal flushes sessions and
    // settings, then the process leaves. A graceful exit that throws is not the
    // end of the story -- the responder's watchdog ends the process regardless.
    gracefulExit: (code) => {
      // The desktop app is a different shape of host and needs a different
      // channel. Its `ctx.appExit` only sets `process.exitCode` and returns, and
      // an Electron main process keeps its event loop alive, so asking it that
      // way closes nothing: the route answers "ok", the page says "closing", and
      // DSH is still running afterwards.
      //
      // The desktop path, in order:
      //   1. ask the parent over IPC, so a host that CAN stop cleanly does;
      //   2. end the Electron main process, because on the packaged app step 1
      //      is not enough -- the host records the exit code, clears its own
      //      watchdog, and keeps running. See `desktopTerminateScript` for the
      //      measurements behind that claim.
      //
      // Only on the desktop: a CLI host has a working `appExit`, and killing a
      // process the operator started would be a worse bug than any delay.
      //
      // The returned promise is load-bearing. A graceful exit that resolves at
      // once reads as "settled" to the watchdog, which then stands down and
      // leaves the process alive -- exactly the bug that made this route report
      // success and close nothing for two releases. On the desktop the terminator
      // can only answer "it is gone", so the wait is on the pid disappearing;
      // it never settles while the pid is still there, and the watchdog's
      // escalation stays armed.
      if (desktopHost) {
        // The IPC ask used to come first. It does not any more: on the packaged
        // app it starts a shutdown the host cannot finish (see `host.js`), and
        // the window stays open regardless, so it bought a delay and nothing
        // else. The measurements in `desktopTerminateScript` are what replaced
        // it, and they are also why this must not be preceded by anything slow.
        return terminateDesktopApp({ note })
      }
      const exit = ctx.get('appExit')
      if (typeof exit === 'function') {
        exit(code)
        return
      }
      note('no appExit service; sending SIGTERM to self')
      process.kill(process.pid, 'SIGTERM')
    },
    forceExit: (code) => {
      if (desktopHost) {
        // `process.exit` is the crash dialog here. This host is a child of the
        // Electron main process: ending the child leaves the window open, and
        // the main process reports "dsh desktop host stopped" with a modal. The
        // terminator ends the app instead, so the watchdog uses the same route
        // as the graceful one -- there is only one exit on this host.
        note('desktop host: a forced exit would leave the window open; ending the app process instead')
        void terminateDesktopApp({
          note,
          // A forced exit is the last resort, so a refusal here has nobody left
          // to escalate to: fall back to ending the child, dialog and all.
          onRefused: () => { process.exit(code) },
        })
        return
      }
      process.exit(code)
    },
    note,
  })

  /**
   * Persist one launch mode, in the plugin's own record AND the host's store.
   *
   * The composition entry is updated FIRST, so the restart supervisor reads the
   * new mode even if the settings provider is absent or its write is refused.
   *
   * The plugin's own record is written before that, and unconditionally: it is
   * what a cold start reads on a host whose settings store no longer carries
   * plugin configuration (DSH 0.1.7 moved it into the profile patch and retired
   * `settings.yaml`). Without it, "switched to the app window" survives until the
   * process exits and then silently reverts to a tab.
   * @param mode - `'app'` or `'tab'`.
   * @returns whether the host's settings store also accepted it — `false` when no
   *   provider is attached or this DSH version has no writable plugin settings
   *   (the choice still governs the next launch, through the plugin's record).
   */
  const persistLaunchMode = async (mode) => {
    config.launchMode = mode
    // `current` too: on a host whose settings write goes nowhere (or has no
    // provider at all) the route set still has to report and act on the new mode.
    current = applyRecorded({ ...current, launchMode: mode })
    try {
      writeRecordedLaunchMode(mode)
    } catch (error) {
      note(`could not record the launch mode for the next cold start (${String(error?.message ?? error)})`)
    }
    // The in-memory switch is not persistence, and this used to be reported as
    // one. `scope` stays undefined until the settings provider resolves — and
    // stays undefined entirely when schemastery could not be loaded — while
    // `scope?.update?.()` neither writes nor throws, so the old `return true`
    // answered "persisted" with no file behind it and the next cold start fell
    // back to the default mode. Awaiting the call also stops a provider that
    // rejects from being reported as a success.
    const update = scope?.update
    if (typeof update !== 'function') return false
    try {
      await update.call(scope, { launchMode: mode })
      return true
    } catch {
      return false
    }
  }

  ctx.effect(
    () => ctx.webServer.register({
      kind: 'exact',
      path: POWER_ROUTE,
      handler: createPowerHandler({ config: () => current, exitWith }),
    }),
    'dsh-power-switch: shutdown route',
  )

  ctx.effect(
    () => ctx.webServer.register({
      kind: 'exact',
      path: CONFIG_ROUTE,
      handler: createConfigHandler({ config: () => current }),
    }),
    'dsh-power-switch: configuration route',
  )

  // The page an app window opens on. It is what makes the window arrive already
  // filled instead of showing its default size first: the browser shows a window the
  // moment it is created, so the only way to size it in time is to size it from the
  // first thing that page does, rather than from inside DSH's own boot.
  ctx.effect(
    () => ctx.webServer.register({
      kind: 'exact',
      path: APP_WINDOW_ROUTE,
      handler: createAppWindowHandler(),
    }),
    'dsh-power-switch: app window route',
  )

  ctx.effect(
    () => ctx.webServer.register({
      kind: 'exact',
      path: RESTART_ROUTE,
      handler: createRestartHandler({
        config: () => current,
        persist: persistLaunchMode,
        respawn: (mode) => spawnRestartHelper(mode, launchPlan, note),
        // Naming the reason is what lets the card answer in the reader's own
        // language; the message stays as the diagnostic detail. The desktop app
        // no longer has a problem to name: it restarts through its executable
        // instead of through a replay of the host's command line.
        planProblem: () => (isDesktopHost(process) === true
          ? null
          : launchPlan !== null && launchPlan.error !== undefined
            ? { reason: 'unsupported-host', message: launchPlan.error }
            : null),
        awaitRespawn: awaitHelperHandshake,
        exitWith,
      }),
    }),
    'dsh-power-switch: restart route',
  )

  ctx.effect(
    () => ctx.webServer.register({
      kind: 'exact',
      path: SHORTCUT_ROUTE,
      handler: createShortcutHandler({ run: (action) => runShortcutHelper(action, note) }),
    }),
    'dsh-power-switch: shortcut route',
  )

  // The advanced settings, editable from the card on a DSH with no writable
  // plugin settings surface (0.1.7 generates forms and a plugin with no schema
  // gets none). Same fence as every other write route.
  ctx.effect(
    () => ctx.webServer.register({
      kind: 'exact',
      path: DIALOG_ROUTE,
      handler: createDialogReportHandler({ note }),
    }),
    'dsh-power-switch: dialog report route',
  )

  ctx.effect(
    () => ctx.webServer.register({
      kind: 'exact',
      path: SETTINGS_ROUTE,
      handler: createSettingsHandler({
        save: async (patch) => {
          writeRecordedSettings(patch)
          // A host with the older registered-namespace API has a real user layer
          // (the settings document), so keep it in step: without this the form
          // and the card could show different values for the same three fields.
          const update = scope?.update
          if (typeof update === 'function') {
            try {
              await update.call(scope, patch)
            } catch (error) {
              note(`could not also write the advanced settings to the settings document (${String(error?.message ?? error)})`)
            }
          }
          current = applyRecorded({ ...current, ...patch })
          return { delayMs: current.delayMs, exitCode: current.exitCode, hard: current.hard }
        },
      }),
    }),
    'dsh-power-switch: settings route',
  )

  sweepOldHandshakes(note)
  installStartupWindow(ctx, startupMode, note)
}

/**
 * The plugin's own state directory, created on first use.
 *
 * Falls back to the un-created path when the harness home is not writable: every
 * writer below already tolerates a write failure, and a plugin that refuses to
 * load because it cannot write its own log would be worse than one without logs.
 */
const STATE_DIR = (() => {
  try {
    return ensureStateDir()
  } catch {
    return stateDir()
  }
})()

/**
 * Where the original shortcut is recorded, so the change can be undone.
 *
 * Resolved per call rather than once at module load, like everything else the
 * shortcut layer writes: these paths have to follow the harness home the RUNNING
 * host uses, and a boot that re-points an adopted icon must not read a record from,
 * or write one to, a different installation.
 */
const shortcutBackup = () => join(ensureStateDir(), 'shortcut-backup.txt')

/** Where the helper writes what it did; read back as UTF-16. */
const shortcutResult = () => join(ensureStateDir(), 'shortcut-result.txt')

/**
 * The launcher the adopted shortcut points at.
 *
 * NOT the packaged wrapper: this is the copy the host keeps in the state directory,
 * so uninstalling the plugin cannot leave the desktop icon pointing at a file that
 * no longer exists. While the package is installed that copy hands the launch to the
 * packaged wrapper -- see `scripts/shortcut-launch.vbs`.
 */
const shortcutLauncher = () => join(ensureStateDir(), 'shortcut-launch.vbs')

/**
 * Run the mechanical helper once and read what it reported.
 *
 * Three things about the call are load-bearing:
 *
 *  - the ACTION is the only thing the card chooses. Every path, name and target is
 *    derived here, which is what keeps this from being a "write a shortcut
 *    anywhere" primitive;
 *  - the stdio is IGNORED. This runs inside the host process, and a piped child is
 *    the thing that fails with EPERM in a sandboxed host -- so the verdict travels
 *    by exit code and by a result FILE, not by captured output;
 *  - the result file is UTF-16, because the desktop path and the shortcut name may
 *    both contain non-ASCII characters.
 * @param action - `'scan'`, `'apply'`, `'create'` or `'restore'`.
 * @param targetLnk - the shortcut to adopt, for `'apply'` only.
 * @returns `{ outcome, reported }`.
 */
function callShortcutHelper(action, targetLnk) {
  // The DUPLICABLE launcher, not the packaged one: the shortcut must keep working
  // after the package is removed, so it points at the copy the host keeps outside it.
  const launcher = shortcutLauncher()
  const helper = join(WORKSPACE_ROOT, 'scripts', 'make-shortcut.vbs')
  // The desktop-shortcut feature is Windows Script Host plus `.lnk`, and the
  // manifest declares `os: win32` to match. This is the belt to those braces:
  // without it a non-Windows machine got `spawnSync cscript.exe ENOENT` — a raw
  // Node error — rendered in the card as if the plugin were broken.
  if (process.platform !== 'win32') {
    return {
      outcome: {
        error: new Error('placing a desktop shortcut needs Windows Script Host (cscript.exe), which this platform does not have'),
      },
      reported: {},
    }
  }
  // A stale result would otherwise be read back as this run's answer.
  try {
    rmSync(shortcutResult(), { force: true })
  } catch {
    // A result file that cannot be removed only costs us a fresh answer.
  }
  // The harness home rides along so the shortcut can record it: Explorer does not
  // necessarily carry DSH_HOME, and a launcher started from a shortcut without it
  // reads a different state directory, finds no boot record and refuses to start
  // anything -- a shortcut that looks like it does nothing.
  const args = ['//nologo', helper, action, launcher, dshHome(), shortcutBackup(), shortcutResult(), SHORTCUT_NAME, SHORTCUT_DESCRIPTION]
  if (targetLnk !== undefined) args.push(targetLnk)
  const outcome = spawnSync('cscript.exe', args, { stdio: 'ignore', windowsHide: true })
  return { outcome, reported: readShortcutResult() }
}

/** The shortcut this plugin's previous run took over or created, if any. */
function recordedShortcut() {
  try {
    return parseShortcutResult(readFileSync(shortcutBackup(), 'utf16le')).lnk ?? null
  } catch {
    return null
  }
}

/**
 * Check, adopt/create, or restore the desktop shortcut.
 *
 * The interesting property is REVERSIBILITY: adopting the shortcut somebody already
 * uses beats leaving a second icon beside it, but only if the original can be put
 * back. So the helper records the original before it changes anything, and
 * `restore` replays it.
 *
 * The DECISION -- which icon is the DSH one, adopt versus create versus refuse -- is
 * made here, by `chooseShortcutAction`, and not by the helper. That is deliberate: a
 * classifier inside a `.vbs` cannot be unit-tested, and one that could not be tested
 * is exactly how a real desktop shortcut was missed.
 * @param action - `'scan'`, `'install'` or `'restore'`.
 * @param note - the shared log sink.
 * @returns the answer the card shows.
 */
function runShortcutHelper(action, note) {
  const launcher = shortcutLauncher()
  const helper = join(WORKSPACE_ROOT, 'scripts', 'make-shortcut.vbs')
  if (!existsSync(helper)) return { ok: false, error: `the shortcut helper is missing: ${helper}` }
  if (action !== 'scan' && !existsSync(launcher)) {
    return { ok: false, error: `the launcher copy this plugin keeps outside the package is missing: ${launcher}` }
  }

  if (action === 'restore') {
    const { outcome, reported } = callShortcutHelper('restore')
    // Exit 6 is NOT a failure: it means there is no record of this plugin ever
    // changing a shortcut, so the desktop is already in its original state. Reporting
    // that as an error told the person their restore had failed when there was
    // simply nothing to restore.
    if (outcome.status === 6) {
      note('shortcut restore: nothing to undo (no record of a changed shortcut)')
      return { ok: true, action: 'nothing' }
    }
    const failure = shortcutVerdict('restore', outcome, reported, note)
    if (failure !== null) return failure
    const restored = reported.lnk ?? ''
    note(`shortcut restore: ${reported.action ?? 'ok'}${restored === '' ? '' : ` (${restored})`}`)
    return {
      ok: true,
      action: reported.action ?? 'restored',
      path: restored === '' ? null : restored,
    }
  }

  // Both remaining actions start from the same read-only scan.
  const scanned = callShortcutHelper('scan')
  const failure = shortcutVerdict('scan', scanned.outcome, scanned.reported, note)
  if (failure !== null) return failure
  const chosen = chooseShortcutAction(scanned.reported.entries, launcher)

  if (action === 'scan') {
    // Only DSH-related icons reach the card: reading every shortcut is unavoidable,
    // but showing somebody their unrelated icons is not this plugin's business.
    note(`shortcut scan: ${String(chosen.entries.length)} DSH-related, ${String(chosen.others)} other (full list in shortcut-result.txt)`)
    return { ok: true, action: 'scan', entries: chosen.entries, others: chosen.others }
  }

  // An existing record means a previous run is still in charge: re-apply to THAT
  // shortcut rather than scanning again, which would find no candidate (the icon it
  // took over is "ours" now) and create a second one beside it.
  const recorded = recordedShortcut()
  if (recorded !== null) {
    const reapplied = callShortcutHelper('apply', recorded)
    const verdict = shortcutVerdict('apply', reapplied.outcome, reapplied.reported, note)
    if (verdict !== null) return verdict
    note(`shortcut install: already in charge of ${recorded}`)
    return { ok: true, action: 'already', path: recorded }
  }

  if (chosen.action === 'ambiguous') {
    note(`FAILED: shortcut install: ${String(chosen.candidates.length)} shortcuts look like DSH`)
    return {
      ok: false,
      error: 'several desktop shortcuts look like DSH; rename or remove the extras, then try again',
      candidates: chosen.candidates,
      entries: chosen.entries,
    }
  }

  const applied = chosen.action === 'adopt'
    ? callShortcutHelper('apply', chosen.path)
    : callShortcutHelper('create')
  const verdict = shortcutVerdict(chosen.action === 'adopt' ? 'apply' : 'create', applied.outcome, applied.reported, note)
  if (verdict !== null) return verdict
  const where = applied.reported.lnk ?? ''
  note(`shortcut install: ${applied.reported.action ?? 'ok'}${where === '' ? '' : ` (${where})`}`)
  return {
    ok: true,
    action: applied.reported.action ?? chosen.action,
    path: where === '' ? null : where,
    was: applied.reported.was,
    entries: chosen.entries,
  }
}

/**
 * Read the helper's result file and hand it to the pure parser.
 *
 * The file is UTF-16 because the desktop path and the shortcut name may both
 * contain non-ASCII characters.
 *
 * `ran` records whether the file existed at all, and that is what separates "the
 * helper ran and refused" from "the helper never executed": the script opens this
 * file before it does anything else, so a missing one means a policy or a parse
 * failure stopped it (see `shortcutVerdict`).
 * @returns the parsed result, plus `ran`.
 */
function readShortcutResult() {
  try {
    return { ...parseShortcutResult(readFileSync(shortcutResult(), 'utf16le')), ran: true }
  } catch {
    return { entries: [], candidates: [], others: 0, ran: false }
  }
}

/**
 * Remove the handshake files earlier restarts left behind.
 *
 * The supervisor writes one per run, named after the moment it started, and the host
 * only ever waits for the file ITS run was promised -- every earlier one is inert, and
 * without this they pile up in the package directory one per restart forever.
 *
 * Boot is the one moment a leftover provably cannot be needed: anything still waiting
 * on a handshake would be the host that this boot replaced, and that host has already
 * exited (that is what started the replacement). So the sweep cannot race the restart
 * that is currently in flight.
 * @param note - the shared log sink.
 */
function sweepOldHandshakes(note) {
  let removed = 0
  try {
    for (const entry of readdirSync(STATE_DIR)) {
      // Strictly this plugin's own naming: nothing else in the directory is touched.
      if (!/^restart-handshake-.*\.txt$/u.test(entry)) continue
      try {
        rmSync(join(STATE_DIR, entry), { force: true })
        removed += 1
      } catch {
        // A file that will not go away is not worth failing a boot over.
      }
    }
  } catch {
    // An unreadable state directory simply means there is nothing to sweep.
  }
  if (removed > 0) note(`startup: removed ${String(removed)} stale handshake file(s)`)
}

/**
 * Open this boot's window when the stored mode asks for an app window.
 *
 * `dsh web` hands its URL to the default browser, so DSH itself always produces a
 * TAB: there is no app-window flag, and that hand-off runs a platform opener with
 * a scrubbed environment, so no plugin can influence it. A plugin CAN open a
 * window of its own, and that is what makes the card's "next launch" setting true
 * for a launch the person starts from their desktop -- not only for the switch
 * that restarts DSH.
 *
 * `connection` is injected rather than required: a composition without it must
 * still get the shutdown route and the card, so this feature simply does not
 * happen there. `shouldOpenStartupWindow` decides whether it should happen at all
 * (app mode, no opt-out, nobody else opening this boot's window).
 * @param ctx - the plugin context, which already carries `webServer`.
 * @param mode - reads the effective launch mode at the moment of opening.
 * @param note - the shared log sink.
 */
function installStartupWindow(ctx, mode, note) {
  if (!shouldOpenStartupWindow(mode(), process.env)) {
    // Still worth a line when the mode is app: it is the difference between
    // "the setting is ignored" and "someone else is already opening it".
    if (mode() === 'app') note('startup window: not opening one (handled elsewhere or switched off)')
    return
  }
  ctx.inject(['connection'], (connectionCtx) => {
    void (async () => {
      // Re-read here: the settings section publishes asynchronously, and the
      // gate above ran before the tree finished mounting.
      const wanted = mode()
      if (!shouldOpenStartupWindow(wanted, process.env)) return
      const port = await servingPort(ctx)
      if (port === null) {
        note('startup window: the Web server never reported a port; not opening one')
        return
      }
      const url = connectionCtx.connection.authenticatedUrl(`http://127.0.0.1:${String(port)}/`)
      if (!(await answers(url))) {
        note('FAILED: the host never answered, so no startup window was opened')
        return
      }
      note(`startup window: opening the stored mode "${wanted}"`)
      openWindow(url, wanted, note)
    })().catch((error) => {
      note(`FAILED: could not open the startup window: ${String(error?.message ?? error)}`)
    })
  })
}

/**
 * Record this run's authenticated URL, so nothing has to scavenge it later.
 *
 * The restart helper and the desktop launcher must both prove WHICH process is
 * serving before they touch it, and they used to do that by reading whatever log
 * the host's stdout landed in — a file chosen by whatever STARTED the host.
 * Measured failure: a person whose own launcher writes that log inside the
 * checkout got `no host token URL in any log`, so the switch saved the mode and
 * adopted the shortcut, then refused to restart. The port and the URL are both
 * knowable right here, so they are written down instead.
 * @param ctx - the plugin context.
 * @param note - the shared log sink. The URL itself is never logged.
 */
function recordTokenUrl(ctx, note) {
  ctx.inject(['connection'], (connectionCtx) => {
    void (async () => {
      const port = await servingPort(ctx)
      if (port === null) {
        note('token record: the Web server never reported a port; the helper will have to read the logs')
        return
      }
      // Remembered for the restart helper's probe, whatever port it is.
      livePort = port
      try {
        writeRecordedTokenUrl(connectionCtx.connection.authenticatedUrl(`http://127.0.0.1:${String(port)}/`))
        // The URL itself is never logged: a log is readable, a token is not for it.
        note(`token record: stored this run's authenticated URL (port ${String(port)})`)
      } catch (error) {
        note(`token record: could not mint the authenticated URL (${String(error?.message ?? error)})`)
      }
    })().catch(() => {})
  })
}

/**
 * The port the Web server settled on.
 *
 * Polled rather than read once: the tree may still be binding, and a configured
 * `0` means the OS is choosing.
 * @param ctx - the plugin context.
 * @param timeoutMs - how long to wait for a usable port.
 * @returns the port, or null when none appeared.
 */
async function servingPort(ctx, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const port = ctx.get('webServer')?.port
    if (typeof port === 'number' && port > 0) return port
    await new Promise((resolve) => { setTimeout(resolve, 100) })
  }
  return null
}

/**
 * Whether the authenticated URL is serving yet.
 *
 * The window must not open onto a server that is still binding, and the URL line
 * DSH prints is not available to this process. A token URL answers 303 while it
 * mints the session cookie, or 200 once the cookie is already held, so either
 * status means the page is there.
 * @param url - the authenticated URL.
 * @param timeoutMs - how long to keep asking.
 * @returns true once the host answered.
 */
async function answers(url, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url, { redirect: 'manual' })
      if (response.status === 200 || response.status === 303) return true
    } catch {
      // Not listening yet.
    }
    await new Promise((resolve) => { setTimeout(resolve, 250) })
  }
  return false
}

/**
 * Wait briefly for the launcher's exit callable, so the log records whether the
 * graceful route was available at all.
 *
 * The exit path never waits on this: the responder reads the service when it
 * fires and its watchdog ends the process when the service is missing. This is
 * diagnostics only, so it is bounded AND cancellable -- a poll that outlives its
 * owner keeps the event loop alive and can stop a test run from finishing.
 * @param ctx - the plugin context.
 * @param token - cancelled when the owning fiber unloads.
 * @returns the callable, or undefined when the host never provided one.
 */
async function resolveAppExit(ctx, token = { cancelled: false }) {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    if (token.cancelled) return undefined
    const exit = ctx.get('appExit')
    if (typeof exit === 'function') return exit
    await new Promise((resolve) => { setTimeout(resolve, 50) })
  }
  return undefined
}

/**
 * End the Electron desktop app from inside its own host process.
 *
 * The host cannot end it by asking: see `desktopTerminateScript` for the
 * measurements. What has to happen instead is a terminator outside the DSH tree,
 * aimed at the MAIN process, because that one ends the window, the host and the
 * renderers in a single step and leaves no orphan behind.
 *
 * Which pid is the main process is the part that has to be established, not
 * assumed. The host is forked by it, so `process.ppid` names it -- but only for
 * as long as the parent is alive. A host whose parent has already gone away is
 * re-parented (to PID 4 on Windows, to init on POSIX), and killing PID 4 would be
 * a catastrophe rather than a shutdown. So the pid is confirmed against the
 * executable before anything is killed:
 *
 *   - the process must exist;
 *   - its name must match this app's own executable basename.
 *
 * `process.ppid <= 4` is refused without asking PowerShell at all.
 *
 * The probe runs first as a separate call on purpose. A single script that
 * checked and killed in one pass would give the same answer, but with no record
 * of WHY it went wrong when the name check failed -- and the previous two
 * attempts at this feature both failed silently for exactly that reason.
 *
 * Resolves when the app process is gone, and never resolves while it is not:
 * see the caller for why the settled/never-settled distinction is the whole point.
 * @param options - `{ note, pid, execPath, kill }`, all injected for tests.
 * @returns a promise for what PowerShell reported, or one that never settles
 *   while the pid is still alive. Null when the probe could not run at all,
 *   which settles so the watchdog can escalate.
 */
export function terminateDesktopApp(options) {
  const note = options?.note
  const onRefused = typeof options?.onRefused === 'function' ? options.onRefused : null
  const pid = Number.isFinite(options?.pid) ? Math.trunc(options.pid) : process.ppid
  const execPath = typeof options?.execPath === 'string' ? options.execPath : process.execPath
  const runner = typeof options?.run === 'function' ? options.run : runDesktopPowerShell
  const refused = (message) => {
    note?.(message)
    if (onRefused !== null) onRefused()
  }

  // 4 is the Windows "System" process and 2 is its kernel; a host re-parented
  // after its parent died reports one of those. There is no app there to close.
  if (!Number.isFinite(pid) || pid <= 4) {
    refused(`desktop app: refused to terminate pid ${String(pid)}; that is not the Electron main process`)
    return Promise.resolve(null)
  }
  const expected = executableName(execPath)
  // A line before the first shell starts, because a run that never gets to
  // report anything is otherwise indistinguishable from one that was never
  // made -- which is exactly how this route looked while the IPC ask was
  // killing the host first.
  note?.(`desktop app: probing pid ${String(pid)} (expecting "${expected}")`)
  const probeResult = readTerminateManifest(runner({ pid, whatIf: true }), note, 'probe')
  if (probeResult === null) {
    if (onRefused !== null) onRefused()
    return Promise.resolve(null)
  }
  if (probeResult.found !== true) {
    refused(`desktop app: pid ${String(pid)} is not running any more (${String(probeResult.error)}); nothing to close`)
    return Promise.resolve(probeResult)
  }
  if (expected !== '' && probeResult.name !== null && probeResult.name.toLowerCase() !== expected.toLowerCase()) {
    refused(`desktop app: refused to terminate pid ${String(pid)}: it is "${String(probeResult.name)}", not "${expected}"`)
    return Promise.resolve(probeResult)
  }
  const result = readTerminateManifest(runner({ pid, whatIf: false }), note, 'terminate')
  if (result === null) {
    if (onRefused !== null) onRefused()
    return Promise.resolve(null)
  }
  if (result.killed === true) note?.(`desktop app: terminated pid ${String(pid)} (${String(result.name)})`)
  else note?.(`desktop app: pid ${String(pid)} was not terminated (${String(result.error)})`)
  // Still there after the kill was asked for -- the name matched, so this is a
  // refusal, not a race. Never settle: the watchdog has to escalate.
  if (result.killed !== true && result.found === true) {
    note?.(`desktop app: pid ${String(pid)} survived the kill; leaving the escalation to the watchdog`)
    if (onRefused !== null) onRefused()
    return new Promise(() => {})
  }
  return Promise.resolve(result)
}

/**
 * The basename of an executable, without its `.exe` suffix and lower-cased.
 *
 * PowerShell's `ProcessName` drops the extension (`DeepSeek Harness` for
 * `DeepSeek Harness.exe`), so both sides are normalised the same way before the
 * comparison in {@link terminateDesktopApp}.
 * @param execPath - an absolute executable path.
 * @returns the comparable name, or `''` when there is none.
 */
export function executableName(execPath) {
  if (typeof execPath !== 'string' || execPath === '') return ''
  const base = execPath.split(/[\\/]/u).pop() ?? ''
  return base.replace(/\.exe$/iu, '').trim().toLowerCase()
}

/**
 * Run one terminating script and turn its output into a manifest.
 *
 * PowerShell is started with `-EncodedCommand`, so the script never has to be
 * escaped into a command line: the pid and the app name travel as data.
 * @param options - `{ pid, whatIf }`.
 * @returns `{ status, stdout, stderr, error }`, the shape a test can fake.
 */
function runDesktopPowerShell(options) {
  const script = desktopTerminateScript(options)
  const encoded = Buffer.from(script, 'utf16le').toString('base64')
  const candidates = ['powershell.exe', 'pwsh.exe']
  let lastError = 'PowerShell was not found'
  for (const command of candidates) {
    const result = spawnSync(command, [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded,
    ], { windowsHide: true, encoding: 'utf8', timeout: 15000 })
    if (result.error !== undefined && result.error !== null) {
      lastError = `${command}: ${String(result.error.message ?? result.error)}`
      continue
    }
    return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '', error: null }
  }
  return { status: null, stdout: '', stderr: '', error: lastError }
}

/**
 * Start the detached helper that restarts the desktop app.
 *
 * Detached and unref'd on purpose: this process is about to be killed by the
 * helper, so a helper that died with its parent would kill exactly the thing it
 * was started to do. `stdio: 'ignore'` for the same reason -- a pipe to a dying
 * parent is a broken pipe inside the helper.
 *
 * `spawn` rather than `spawnSync`: the helper sleeps for seconds by design, and
 * blocking the host through that sleep would delay the answer the page is
 * waiting for and then die mid-write.
 *
 * @param options - `{ mainPid, hostPid, exePath, note }`.
 * @returns `{ pid, selfExiting: true }`, or null when nothing could be started.
 */
export function restartDesktopApp(options) {
  const note = options?.note
  const mainPid = Number(options?.mainPid)
  const hostPid = Number(options?.hostPid)
  const exePath = typeof options?.exePath === 'string' ? options.exePath : ''
  if (!Number.isFinite(mainPid) || mainPid <= 4) {
    note?.(`desktop app: not restarting; ${String(options?.mainPid)} is not the main process`)
    return null
  }
  if (exePath === '') {
    note?.('desktop app: not restarting; there is no executable path to start again')
    return null
  }
  // Checked here rather than inside the script: a helper that cannot start is
  // reported to the page as "the restart did not happen", which is the only
  // honest answer. Discovering it 4 seconds later, after the app is already
  // closed, would leave the person with a closed app and no explanation.
  if (!existsSync(exePath)) {
    note?.(`desktop app: not restarting; ${exePath} is not on disk any more`)
    return null
  }
  const shell = `${process.env.SystemRoot ?? 'C:\\Windows'}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`
  if (!existsSync(shell)) {
    note?.(`desktop app: not restarting; ${shell} is missing`)
    return null
  }
  // The helper script is a file rather than a command line because wscript runs a
  // document, not an encoded blob. It is rewritten every restart because the pids
  // and paths inside it belong to this run only, and it is checked after writing
  // for the same reason the executable is checked before: a helper that cannot
  // start has to be reported now, not discovered after the app is gone.
  const vbsPath = join(dirname(HELPER_LOG), 'restart-helper.vbs')
  try {
    // The log line is written from Node before the helper exists, so a machine where
    // the helper never runs still leaves a trace of the attempt. Without this the
    // only witness was the helper, and a helper that dies early says nothing.
    mkdirSync(dirname(HELPER_LOG), { recursive: true })
    appendFileSync(RESTART_LOG, `${new Date().toISOString()} power-switch: desktop app: writing ${vbsPath} for main ${String(Math.trunc(mainPid))} host ${String(Math.trunc(hostPid))}\n`)
    // UTF-16LE with a BOM, and the encoding is the whole point. wscript.exe reads a
    // .vbs as ANSI unless the file opens with a BOM, so written as plain UTF-8 every
    // non-ASCII character in the paths arrives mangled, and the helper logs to a path
    // that does not exist and leaves no trace of what it did. Measured: a profile
    // under C:\Users\中野三玖 wrote LOG_PATH as C:\Users\涓噹涓夌帠, and from then on
    // every restart looked like nothing happened. The PowerShell launcher this
    // replaced passed its script as an -EncodedCommand base64 blob, which is why the
    // problem did not exist before the helper became a file.
    writeFileSync(vbsPath, Buffer.concat([
      Buffer.from([0xFF, 0xFE]),
      Buffer.from(desktopRestartVbs({ mainPid, hostPid, exePath, logPath: HELPER_LOG }), 'utf16le'),
    ]))
  } catch (error) {
    note?.(`desktop app: not restarting; could not write ${vbsPath} (${String(error?.message ?? error)})`)
    return null
  }
  // Read back what was written. A file that is 2598 bytes on disk is not proof that
  // the paths inside it are the paths this process meant to write -- the mangling
  // that caused the 1.1.9 regressions would have been caught right here, by the
  // process that still has the original strings.
  try {
    const written = readFileSync(vbsPath, 'utf16le')
    if (!written.includes(exePath) || !written.includes(HELPER_LOG)) {
      note?.(`desktop app: not restarting; ${vbsPath} did not keep the paths it was given`)
      return null
    }
  } catch (error) {
    note?.(`desktop app: not restarting; could not read ${vbsPath} back (${String(error?.message ?? error)})`)
    return null
  }
  const script = desktopRestartScript({ vbsPath, logPath: HELPER_LOG })
  const encoded = Buffer.from(script, 'utf16le').toString('base64')
  try {
    // NOT detached. Measured on this machine: a detached PowerShell exits 0
    // without executing a single statement, so the launcher would be spawned,
    // report a pid, and do nothing at all -- the exact silent failure this route
    // exists to end. A plain child is enough because the launcher only has to
    // live about 400 ms: it hands the real work to WMI and exits long before the
    // helper starts killing this process.
    const child = spawn(shell, [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded,
    ], { stdio: 'ignore', windowsHide: true })
    child.unref()
    note?.(`desktop app: helper ${String(child.pid ?? '?')} will stop pid ${String(Math.trunc(mainPid))} and start ${exePath} again`)
    return { pid: child.pid ?? null, selfExiting: true }
  } catch (error) {
    note?.(`desktop app: could not start the restart helper (${String(error?.message ?? error)})`)
    return null
  }
}

/**
 * Read a manifest out of one PowerShell run, logging why it was unusable.
 * @param run - the runner result.
 * @param note - diagnostics sink.
 * @param stage - `'probe'` or `'terminate'`, for the log line.
 * @returns the parsed manifest, or null when the run produced nothing usable.
 */
function readTerminateManifest(run, note, stage) {
  if (run === null || run === undefined) {
    note?.(`desktop app: ${stage} produced no result`)
    return null
  }
  if (typeof run.error === 'string' && run.error !== '') {
    note?.(`desktop app: ${stage} could not start a shell: ${run.error}`)
    return null
  }
  const parsed = parseDesktopTerminateResult(run.stdout)
  if (parsed === null) {
    const detail = String(run.stderr ?? '').trim().slice(0, 300)
    note?.(`desktop app: ${stage} answered nothing usable (status ${String(run.status)}${detail === '' ? '' : `: ${detail}`})`)
    return null
  }
  return parsed
}

/**
 * Start the detached supervisor that relaunches DSH after this process leaves.
 *
 * It is the same helper the package ships for manual restarts, spawned
 * DETACHED so it survives the process it is replacing -- a child of this
 * process would be reaped with it.
 *
 * The supervisor gets a PER-RUN host log path, not the shared one. This process
 * was started with its stdout redirected into dsh-web.log, so that file stays
 * locked for as long as this process lives -- and a replacement opened onto it
 * fails with EBUSY. Waiting for the port to free up does not help, because the
 * port going quiet is not the same moment as this process letting go of its own
 * output. A fresh name removes the contention instead of racing it.
 * @param mode - the launch mode the replacement should use.
 * @param plan - the captured relaunch command, or `{ error }` when unavailable.
 * @returns the supervisor's pid, or null when it could not start.
 */
function spawnRestartHelper(mode, plan, note) {
  // The desktop app does not restart by replaying anything, so it does not go
  // through the plan at all. See `desktopRestartScript` for why: the host's argv
  // is a child command line, and replaying it starts a second host with no
  // Electron around it.
  if (isDesktopHost(process) === true) {
    return restartDesktopApp({ mainPid: process.ppid, hostPid: process.pid, exePath: BOOT.execPath, note })
  }
  // Refuse BEFORE anything is promised to the caller. The route turns this into
  // a 500 with the reason, the host never exits, and the page stays usable --
  // instead of the old path, where a supervisor that could not start its child
  // still counted as "restart in hand" and DSH went down for good.
  if (plan === null || plan === undefined || plan.error !== undefined) {
    return null
  }
  try {
    const helper = new URL('../scripts/restart-from-inside.mjs', import.meta.url)
    const stamp = new Date().toISOString().replace(/[:.]/gu, '-').slice(0, 19)
    const hostLog = join(STATE_DIR, `dsh-web.${stamp}.log`)
    const handshake = join(STATE_DIR, `restart-handshake-${stamp}.txt`)
    const child = spawn(process.execPath, [fileURLToPath(helper)], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      // The PORT travels too: the helper probes for the live host on it and
      // filters the host's recorded URL by it, so a DSH serving on anything but
      // the default would otherwise be told to look at 3080 and refuse.
      env: { ...process.env, ...restartHelperEnv({ mode, hostLog, handshake, port: livePort }) },
    })
    child.unref()
    return { pid: child.pid ?? null, handshake }
  } catch {
    return null
  }
}

/**
 * Wait for the supervisor to prove it is up.
 *
 * Without this, "the supervisor could not start" and "the supervisor started"
 * look identical to the host, which then exits either way -- leaving the person
 * on a reconnecting page with nothing coming back. The supervisor touches this
 * file before it does anything else, so its appearance is the one signal that
 * means "something is now responsible for bringing the service back".
 * @param handshake - the path the supervisor was told to touch.
 * @param timeoutMs - how long to wait for it. The helper spends part of this
 *   window finding the live host before it spawns the supervisor, so this must
 *   stay comfortably larger than that helper's own per-candidate probe budget;
 *   otherwise a slow-but-working restart is reported as a failed one.
 * @returns true when the supervisor checked in.
 */
async function awaitHelperHandshake(handshake, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (existsSync(handshake)) return true
    await new Promise((resolve) => { setTimeout(resolve, 100) })
  }
  return false
}

/**
 * Offer the plugin's configuration surface, on either settings model.
 *
 * DSH 0.1.6 and earlier: a registered namespace with a schema, a write scope and
 * an installed section. DSH 0.1.7 replaced that with generated forms — the
 * service loses `register`/`installSection` and exposes `describe`/`update`
 * instead. The two paths are detected, not version-sniffed, because a host can
 * also be built from a checkout at any version.
 *
 * Either way this is a convenience: absent schemastery, absent a settings
 * service, or a host with neither API, the shutdown button, the card and the
 * mode switch keep working — and the choice is recorded by the plugin itself for
 * the next launch.
 * @param settingsCtx - context carrying the settings service.
 * @param owner - the plugin context that owns the section's lifetime.
 * @param config - the loader-row configuration.
 * @param publish - sink receiving each newly resolved configuration; its second
 *   argument says whether that value came from a real user layer.
 * @param expose - sink receiving the write scope, so the card can persist.
 * @param note - the shared log sink, so a skipped section is not silent.
 */
function installSettingsSection(settingsCtx, owner, config, publish, expose, note) {
  void (async () => {
    const settings = settingsCtx.settings
    if (typeof settings.register !== 'function') {
      installGeneratedForm(settings, config, publish, expose, note)
      return
    }
    const schema = await buildSchema(note)
    if (schema === undefined) return
    // `register` is the only call that hands back a write scope, and
    // `installSection` is its composition with the entry/base hooks. Register
    // first for the scope, then attach the section so the composition entry
    // stays the base layer and the card can write through `scope.update`.
    const scope = settings.register('dsh-power-switch', schema, { base: config })
    expose(scope)
    try {
      // The hook hands over a thunk, but a value is accepted too so a host that
      // reads it eagerly cannot silently disable the configuration page.
      settings.installSection(owner, 'dsh-power-switch', schema, config, {
        setSource: (source) => {
          publish(resolveConfig(typeof source === 'function' ? source() : source, undefined))
        },
        onChange: () => {},
      })
    } catch {
      // A host whose installSection differs still has a working scope above.
      publish(resolveConfig(scope.get(), undefined))
    }
  })().catch(() => {
    // A settings surface is a convenience; failing to mount it must never cost
    // the user the shutdown route itself.
  })
}

/**
 * The DSH 0.1.7+ settings path: find this plugin's generated form, write through
 * `update`.
 *
 * There is no registration call any more — a form exists for each Loader entry
 * that declares configuration — so the entry is FOUND rather than announced.
 * Matching on the live value is deliberate: the entry id is chosen by the
 * profile's composition (this package's patch row is `power-switch`, and nothing
 * promises that stays the id), while the shape of the value is this plugin's own.
 * @param settings - the host's `SettingsForms` service.
 * @param config - the loader-row configuration.
 * @param publish - sink receiving each newly resolved configuration; its second
 *   argument is `false` for a value nobody chose (the raw loader row).
 * @param expose - sink receiving the write adapter.
 * @param note - the shared log sink.
 */
function installGeneratedForm(settings, config, publish, expose, note) {
  const rows = typeof settings.describe === 'function' ? settings.describe() : []
  const row = (Array.isArray(rows) ? rows : []).find((entry) => entry !== null && typeof entry === 'object'
    && entry.value !== null && typeof entry.value === 'object'
    && typeof entry.value.launchMode === 'string')
  if (row === undefined || typeof row.ns !== 'string') {
    note('this DSH generates settings forms and has none for this plugin; the switch still works, and the choice is recorded for the next launch')
    // NOT mirrored — and the recorded choice is ADOPTED. On this host the record is the
    // only place the person's choice lives, so the effective configuration has to follow
    // it; otherwise the card reports `tab` (the row default) while the launcher and the
    // supervisor open the app window the record asks for. That disagreement is part of
    // what made the original overwrite hard to see.
    const fallback = resolveConfig(config, undefined)
    const recorded = readRecordedLaunchMode()
    publish(recorded === null ? fallback : { ...fallback, launchMode: recorded }, false)
    return
  }
  publish(resolveConfig(row.value, undefined))
  if (typeof settings.update !== 'function') {
    note('the host settings service is read-only here; a switched mode still governs the next launch')
    return
  }
  // The same shape the legacy scope has, so the restart route does not need to
  // know which DSH version it is running on.
  expose({ update: (patch) => settings.update(row.ns, patch) })
}

/**
 * Load the schema builder the HOST provides.
 *
 * Measured failure this replaces: a plugin installed into the profile's
 * `node_modules` cannot resolve `@deepseek-ai/schemastery` at all — npm does not
 * carry it, the runtime injects it — so `buildSchema` failed, the settings
 * section was skipped, and a switched mode no longer survived a restart. Only the
 * dev `link:` layout could see it, through a junction one directory above the
 * package, which is exactly why "it works on my machine" hid it.
 *
 * The running host's own entry point resolves it in every layout (verified for a
 * node_modules install, a dev link AND the host), so that is the first referrer;
 * the plugin's own location stays as the fallback for a layout that hoists it.
 * @returns the schema builder, or null when no referrer could reach it.
 */
async function loadSchemaBuilder() {
  const referrers = schemasteryReferrers({
    hostEntry: typeof process.argv[1] === 'string' && process.argv[1] !== ''
      ? pathToFileURL(process.argv[1]).href
      : '',
    self: import.meta.url,
  })
  for (const referrer of referrers) {
    try {
      const resolved = createRequire(referrer).resolve('@deepseek-ai/schemastery')
      const loaded = await import(pathToFileURL(resolved).href)
      const z = loaded.default ?? loaded
      if (typeof z?.object === 'function') return z
    } catch {
      // Try the next referrer.
    }
  }
  return null
}

/**
 * Build the section schema, or nothing when schemastery cannot be resolved.
 *
 * When that fails there is no configuration page — but the shutdown button, the
 * card, and the switch itself all keep working, so it is reported and not fatal.
 * It is reported because the failure is otherwise invisible: the only symptom is
 * a mode that does not survive a cold start.
 * @param note - the shared log sink.
 * @returns the schema, or undefined when none could be built.
 */
async function buildSchema(note) {
  const z = await loadSchemaBuilder()
  if (z === null) {
    note('schemastery is not resolvable (neither the host nor this package provides it); the settings section is skipped, so a switched mode is not persisted across a restart')
    return undefined
  }
  return z.object({
    launchMode: z.union([z.const('tab'), z.const('app')]).default('tab')
      .description('下次启动 DSH 时用什么窗口打开这个页面：tab = 普通标签页（关闭时按 Ctrl+W），app = 应用窗口（关闭后页面会自己消失）。'),
    delayMs: z.number().step(1).min(0).max(30_000).default(1000)
      .description('点击「关闭」后、进程真正退出前的等待毫秒数：先把 HTTP 响应送出去，再开始优雅退出。'),
    exitCode: z.number().step(1).min(0).max(255).default(0)
      .description('进程退出码。0 表示正常关闭。'),
    hard: z.boolean().default(false)
      .description('跳过优雅退出，直接强制结束进程。仅在你需要立刻断开时开启。'),
  })
}
