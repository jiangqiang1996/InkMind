# 墨灵 macOS 桌面版

## 安装

Apple 芯片的 Mac 使用 `arm64` 包。打开 DMG 后，将墨灵拖到右侧的「应用程序」。使用 ZIP 时，先解压，再将 `墨灵.app` 移到「应用程序」。

本地构建使用临时签名，未经 Apple 公证。首次启动如提示无法验证开发者，请核实下载来源及 SHA-256，并参阅 [Apple 的应用打开说明](https://support.apple.com/zh-cn/guide/mac-help/mh40616/mac)。

## 原生菜单和快捷键

菜单根据前台窗口启用。新建作品沿用作品列表当前选中的小说或剧本类型。

| 当前窗口 | 操作 |
| --- | --- |
| 作品列表 | ⌘N 新建作品、⌘O 导入作品包，文件菜单可扫描工作空间 |
| 作品编辑器 | ⇧⌘N 新建文件、⌘P 快速打开、⌘S 保存，文件菜单可打开全书改名 |
| 作品编辑器 | ⇧⌘F 在作品中查找、⇧⌘P 命令面板、⇧⌘B 文件侧栏、⇧⌘J 悬浮助手、⌥⌘V 版本历史 |
| 作品列表和编辑器 | ⌘J 显示或隐藏 AI 助手 |
| 设置 | ⌘L 聚焦搜索框并选中原有搜索词 |
| 上述三个窗口 | ⇧⌘T 切换深浅外观 |

按 ⌘, 打开设置，⌘1 返回作品列表，⌘W 关闭当前标签或普通窗口，⌘⌥W 关闭窗口，⌘Q 退出。退出前若有待保存的内容，取消退出可保留草稿并继续使用菜单。

## 本地构建

在 Mac 上从仓库根目录执行以下命令，生成 DMG 和包含应用的 ZIP。

```sh
npm ci
CSC_IDENTITY_AUTO_DISCOVERY=false npm run dist:mac:all -- --arch=arm64
hdiutil verify dist/InkMind-2.2.0-mac-arm64.dmg
codesign --verify --deep --strict --verbose dist/mac-arm64/墨灵.app
unzip -tq dist/InkMind-2.2.0-mac-arm64.zip
```

安装界面背景由 `swift scripts/pack/mac-background.swift` 生成普通及 Retina 两种尺寸。图标位置由 `electron-builder.yml` 的 `dmg.contents` 控制，Finder 绘制应用与「应用程序」链接。

## 桌面回归检查

```sh
npm run build
npm run test:e2e -- mac-desktop.spec.ts compact-workspace.spec.ts
```

- 作品列表与设置窗口检查菜单切换、字号、明暗外观和导航选中状态。打开设置和查看供应商不预读钥匙串，保存非空密钥时仍检查加密能力。
- 在窄栏挂载多份长文件名附件，检查移除和发送按钮。输入多行后拉高版本历史，检查输入区、审批方式和斜杠命令。
- 修改设置后取消退出，检查草稿保留、菜单响应和窗口监听清理。

## 界面预览

下图使用 1280 × 720 的测试工作空间。展开可查看完整截图。

<details>
<summary>作品列表与全局助手</summary>

![作品列表与全局助手](images/macos/mac-assistant.png)

</details>

<details>
<summary>深色外观下的设置导航</summary>

![深色设置窗口](images/macos/mac-settings-alt.png)

</details>

<details>
<summary>版本历史拉高后的编辑器和助手输入区</summary>

![编辑器与版本历史](images/macos/editor-history.png)

</details>
