# dsh-power-switch

[English](README.md) | 中文

DSH（DeepSeek Harness）插件：在侧边栏放一个关机按钮，并能在「应用窗口」和「普通标签页」之间切换下次启动的方式。仅支持 Windows。

## 功能

**关闭进程**
侧边栏底部的 ⏻ 按钮，或者「设置 → 插件」卡片上的「关闭 DSH 进程」。点一下先弹确认框，确认后先保存会话和设置，再退出 DSH；要是退出卡住了，几秒后会自动强制结束。普通标签页模式下浏览器不允许页面自己关标签，需要手动按 Ctrl+W；应用窗口模式下页面会自己关掉。

**重启**
确认框里除了关闭，还有「重启 DSH」。会停掉当前的 DSH，再用同样的方式重新启动。

**切换启动方式**
卡片上的按钮在两种模式之间切换：

| | 应用窗口 | 普通标签页 |
|---|---|---|
| 打开方式 | 不带地址栏的独立窗口 | 默认浏览器里的标签页 |
| 窗口大小 | 自动铺满屏幕 | 浏览器决定 |
| 关闭之后 | 页面自动关掉 | 按 Ctrl+W |

点一次按钮会依次保存设置、改好桌面快捷方式、重启 DSH。切到应用窗口时，会把桌面上原有的 DSH 快捷方式接管过来（没有就新建一个），切回普通标签页时会还原。想真全屏就在窗口里按 F11，浏览器只允许用户自己触发全屏。

**高级设置**
卡片底部可以展开「高级设置」，里面有：

| 设置 | 默认值 | 说明 |
|---|---|---|
| 延迟关闭（`delayMs`） | 1000 毫秒 | 关掉前等多久。最少 1200 毫秒，因为响应要先送回浏览器 |
| 退出码（`exitCode`） | 0 | DSH 退出时返回给启动它的终端或脚本的代码，非 0 可以区分主动关闭和程序崩溃 |
| 强制关闭（`hard`） | 关 | 跳过正常退出流程，直接结束进程 |

这几项只对从命令行或脚本启动的 DSH 有效。桌面版由它自己的主进程管理退出，这些设置基本用不上。

## 系统要求

- Windows 10 或更高
- DSH `>=0.1.6-alpha.2`
- Node.js `>=20`
- 系统里的 `wscript.exe` 能正常运行（被杀毒软件或组策略禁用时，桌面快捷方式相关功能会提示失败）

## 安装

先进入 DeepSeek Harness 目录，然后执行：

```powershell
dsh plugin --profile web add github:SanYe-SanJiu/dsh-power-switch#v1.1.10
```

如果用的是源码版 DSH，在仓库根目录下运行：

```powershell
pnpm dsh plugin --profile web add github:SanYe-SanJiu/dsh-power-switch#v1.1.10
```

从本地代码安装（改了代码之后测试用）：

```powershell
dsh plugin --profile web add link:G:/你的路径/dsh-power-switch
```

装完重启 DSH。打开 **设置 → 插件**，能看到「DSH 电源按钮」卡片，侧边栏底部多出一个 ⏻ 按钮，就是装好了。

**桌面版**用的是另一个 profile，装法和上面一样，把 `web` 换成 `desktop`：

```powershell
dsh plugin --profile desktop add github:SanYe-SanJiu/dsh-power-switch#v1.1.10
```

桌面版里关闭和重启都能用，只有启动方式切换不可用（桌面版本来就没有标签页模式）。

## 安装出问题

**报 `ERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION`**

profile 里装了刚发布没几天的插件，pnpm 会拦住所有操作。给这条命令加个开关放行：

```powershell
dsh plugin --profile web add github:SanYe-SanJiu/dsh-power-switch#v1.1.10 --config.minimum-release-age=0
```

参数要写成带连字符的 `minimum-release-age`。提示里让运行 `pnpm clean --lockfile` 最好别照做，会把其他插件也重新装一遍。

**下载超时或很慢**

`github:` 安装要拉整个仓库，网络慢时可能超过 pnpm 默认的 60 秒。再加一个超时设置：

```powershell
dsh plugin --profile web add github:SanYe-SanJiu/dsh-power-switch#v1.1.10 --config.minimum-release-age=0 --config.fetchTimeout=600000
```

**装了但没升级**

不写 `#v1.1.10` 时，pnpm 会按分支缓存，重复执行可能拿到的还是旧版本。先卸载再装，或者每次都带上版本号。

**卸载**

```powershell
dsh plugin --profile web remove dsh-power-switch
```

正在用应用窗口模式的话，先在卡片里切回普通标签页再卸载，桌面快捷方式会恢复原样。忘了也没关系，下次双击图标时会自动还原。

**其他**

- 同一个 profile 里不要混装 GitHub 版和本地 `link:` 版，后装会覆盖先装的。
- GitHub 打不开的话，clone 仓库后改用本地安装命令。
- 提示权限不足或写入失败，换普通终端再执行一次。

## 卸载之后

桌面快捷方式、状态记录都放在 DSH 用户目录（默认是 `~/.dsh/storages/dsh-power-switch/`）里，不在插件目录里。卸载插件后，如果之前是应用窗口模式，快捷方式会在下次双击时自动还原为原来的样子。

## 许可证

MIT
