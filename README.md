# dsh-power-switch

English | [中文](README.zh.md)

A DeepSeek Harness (DSH) plugin that adds a power button to the sidebar and lets you switch how DSH opens next time, between an app window and a normal tab. Windows only.

## Features

**Shut down**
Use the ⏻ button at the bottom of the sidebar, or the "Shut down DSH" button on the card under **Settings → Plugins**. It asks for confirmation first, then saves your sessions and settings before exiting. If exiting hangs, it is forced to end after a few seconds. In normal tab mode the browser won't let the page close a tab you opened yourself, so press Ctrl+W; in app window mode the page closes itself.

**Restart**
The confirmation dialog also offers "Restart DSH". It stops the current DSH and starts it again the same way.

**Switch launch mode**
A button on the card switches between the two modes:

| | App window | Normal tab |
|---|---|---|
| How it opens | a standalone window without an address bar | a tab in your default browser |
| Size | fills the screen | whatever the browser decides |
| After shutting down | the page closes itself | press Ctrl+W |

One click saves the setting, updates the desktop shortcut, and restarts DSH. Switching to app window takes over your existing DSH desktop shortcut (or creates one if there isn't one); switching back to a normal tab restores it. Press F11 inside the window for true fullscreen, since browsers only allow it from a user action.

**Advanced settings**
The "Advanced settings" section at the bottom of the card holds these:

| Setting | Default | What it does |
|---|---|---|
| Shutdown delay (`delayMs`) | 1000 ms | How long to wait before exiting. Minimum is 1200 ms, since the response has to reach the browser first |
| Exit code (`exitCode`) | 0 | The code DSH returns to the terminal or script that started it; non-zero lets a wrapper tell a user-initiated exit apart from a crash |
| Force close (`hard`) | off | Skip the normal exit path and end the process directly |

These mainly apply to DSH started from the command line or a script. The desktop app manages its own exit, so they mostly don't matter there.

## Requirements

- Windows 10 or later
- DSH `>=0.1.6-alpha.2`
- Node.js `>=20`
- `wscript.exe` must work (if antivirus or group policy blocks it, desktop-shortcut features will report a failure)

## Install

Go to your DeepSeek Harness folder first, then run:

```powershell
dsh plugin --profile web add github:SanYe-SanJiu/dsh-power-switch#v1.1.10
```

For a source checkout of DSH, run this from the repo root:

```powershell
pnpm dsh plugin --profile web add github:SanYe-SanJiu/dsh-power-switch#v1.1.10
```

To install from a local copy (for example while testing changes):

```powershell
dsh plugin --profile web add link:G:/your/path/dsh-power-switch
```

Restart DSH when it's done. If you see the "DSH power button" card under **Settings → Plugins** and a ⏻ button at the bottom of the sidebar, it worked.

**Desktop app**: it uses a different profile. The command is the same, just with `desktop` instead of `web`:

```powershell
dsh plugin --profile desktop add github:SanYe-SanJiu/dsh-power-switch#v1.1.10
```

Shutdown and restart work in the desktop app. Switching launch mode is not available there, because the desktop app has no tab mode.

## Install troubleshooting

**`ERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION`**

If a plugin in your profile was published recently, pnpm blocks every install operation. Allow it for this one command:

```powershell
dsh plugin --profile web add github:SanYe-SanJiu/dsh-power-switch#v1.1.10 --config.minimum-release-age=0
```

Use the kebab-case spelling `minimum-release-age`. Don't follow the suggestion to run `pnpm clean --lockfile`; it reinstalls your other plugins too.

**Slow download or timeout**

A `github:` install fetches the whole repo, which can take longer than pnpm's default 60-second timeout. Add a timeout setting:

```powershell
dsh plugin --profile web add github:SanYe-SanJiu/dsh-power-switch#v1.1.10 --config.minimum-release-age=0 --config.fetchTimeout=600000
```

**Installed but not updated**

Without the `#v1.1.10` suffix, pnpm caches by branch, so running `add` again may leave you on the old version. Remove and install again, or always include the version tag.

**Uninstall**

```powershell
dsh plugin --profile web remove dsh-power-switch
```

If you're in app window mode, switch back to a normal tab on the card before removing, so your desktop shortcut is restored right away. If you forget, it gets restored the next time you double-click the icon.

**Other**

- Don't install the GitHub build and a local `link:` build into the same profile; the later one replaces the earlier.
- If GitHub doesn't load, clone the repo and use the local install command instead.
- If you get a permission or write error, try again from a normal terminal.

## After uninstalling

The desktop shortcut and state files live in the DSH user directory (by default `~/.dsh/storages/dsh-power-switch/`), not in the plugin folder. After you remove the plugin, a shortcut in app window mode gets restored the next time you double-click it.

## License

MIT
