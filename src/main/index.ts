import { app, BrowserWindow, Menu, dialog } from 'electron'
import { join } from 'node:path'
import { initWorkspace, getWorkspaceRoot } from './fs/workspace-init.js'
import { initThemeFromConfig } from './theme.js'
import { initAppConfig } from './app-config.js'
import { C } from '../shared/app-config.js'
import { INKMIND_DIR } from '../shared/protocol.js'
import { initFileLogging, installConsoleHook, writeLog, flushLogs, perfMark } from './logger.js'
import { pinDshHome } from './agent/dsh-home.js'
import { installRendererHardening } from './security-hardening.js'
import { installPowerMonitor } from './power-monitor.js'
import type { MacWindow } from '../shared/mac-commands.js'
import { allowsMacCommand, macMenu, updateMacMenu } from './mac-menu.js'
import { markAppQuitting } from './lifecycle-state.js'

// 主进程启动热路径只保留配置、日志和工作区引导依赖；IPC、窗口和 MCP 图谱在 app ready 后按需载入，
// 避免 Electron 启动阶段解析完整 agent/renderer 依赖图。
// 全局窗口管理器（ADR-013：每小说一窗口，窗口关闭释放 AgentSession）；
// 初始化失败时永不赋值，可空性进入类型系统（消费点一律 ?. 守卫）
import type { WindowManager } from './window-manager.js'
import { setActiveWindowManager } from './active-window-manager.js'
import { describeError } from '../shared/error-text.js'
import { withSettingsFileLock } from './settings/settings-write-queue.js'
let windowManager: WindowManager | undefined
/** 电源事件监听卸载器（安装于 whenReady；退出清理时摘除） */
let uninstallPowerMonitor: (() => void) | null = null

// 应用常量装载（全进程常量唯一真源）+ preload 同步取数通道注册：模块顶层同步执行，
// 先于任何 writeLog/initFileLogging（C() 消费）与窗口创建（preload 脚本启动即 sendSync 取快照）
initAppConfig()
perfMark('constants-loaded')

// 全局未捕获错误留痕：诊断包需要覆盖软件自身逻辑异常。uncaughtExceptionMonitor 只观测不改变
// Node 原有崩溃语义；unhandledRejection 仅记录后继续保持原行为（不主动吞掉异步错误）。
process.on('uncaughtExceptionMonitor', error => {
  try { writeLog('error', 'main', `未捕获异常: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`) } catch { /* ignore */ }
})
process.on('unhandledRejection', reason => {
  try {
    const detail = reason instanceof Error ? (reason.stack ?? reason.message) : (() => {
      try { return typeof reason === 'object' && reason !== null ? JSON.stringify(reason) : String(reason) } catch { return String(reason) }
    })()
    writeLog('error', 'main', `未处理的 Promise 拒绝: ${detail}`)
  } catch { /* ignore */ }
})

// 自动化 Electron 测试会话会故意启动相互隔离的应用实例（NODE_ENV=test 跳过单实例锁）；
// CLI 模式同理：`墨灵 --cli ...` 要能与已开桌面端并存，单实例锁被拒会让 CLI 直接退出。
// 生产环境 GUI 形态保留 Electron 单实例保护。
const isCliMode = process.argv.includes('--cli')
// 自愈清除 ELECTRON_RUN_AS_NODE：运行期 dsh 引导会在主进程 env 上持久设置该变量（见
// agent/dsh-runtime.ts），它随 app.relaunch 继承到下一次启动；带值启动会让 electron.exe
// 把应用入口当纯 Node 脚本执行，启动即崩、无窗口。本进程是 GUI 应用，引导最早期清掉；
// 之后需要该变量的子进程由 dsh-runtime 按需重新设置。
if (process.env.ELECTRON_RUN_AS_NODE) delete process.env.ELECTRON_RUN_AS_NODE
// CLI 模式无需硬件加速：与已开桌面端共享 userData 时，GPU 进程的缓存锁报错会污染 CLI 输出
// （必须在 app ready 前设置；CLI 是一次性命令，无任何渲染需求）
if (isCliMode) app.disableHardwareAcceleration()
const gotTheLock = process.env.NODE_ENV === 'test' || isCliMode || app.requestSingleInstanceLock()

if (!gotTheLock) {
  // 单实例锁被拒：尽力落盘一条 warn 后退出（初始化失败也不阻塞退出流程）
  void initFileLogging()
    .then(() => writeLog('warn', 'main', '单实例锁获取失败：已有实例在运行，本实例退出'))
    .then(() => flushLogs())
    .catch(() => undefined)
    .finally(() => app.quit())
} else {
  app.whenReady().then(async () => {
    perfMark('app-ready')
    app.on('second-instance', () => {
      writeLog('info', 'main', '检测到第二个实例启动，置前已有列表窗口')
      // 最小化到托盘开启时列表窗处于隐藏态：走还原入口而非纯聚焦，否则窗口不出现
      windowManager?.restoreListWindow().catch(err => console.error('[main] second-instance 置前窗口失败:', err))
    })
    try {
      // app ready 前不解析重量级 agent/IPC/窗口模块，缩短 Electron 主进程冷启动热路径。
      // 动态导入纳入 try：加载失败若成为 whenReady().then 回调内的未处理拒绝，会跳过下方
      //「错误框 + quit」兜底致应用无窗口静默卡死；纳入后与初始化失败同口径兜底退出。
      // second-instance 监听置于 import 之前：启动窗口期内第二实例触发的置前事件不丢失。
      const [{ registerAllIpcHandlers }, { WindowManager }] = await Promise.all([
        import('./ipc/index.js'),
        import('./window-manager.js')
      ])
      perfMark('boot-modules')
      writeLog('info', 'main', '应用就绪（app ready）')
      // 文件日志先于工作空间初始化：初始化前的行进入内存缓冲，目录解析后统一刷入。
      // 日志初始化纳入 try：失败同样走下方「错误框 + quit」兜底，不得静默卡在 ready 阶段
      await initFileLogging()
      installConsoleHook()
      perfMark('file-logging')
      if (process.platform !== 'darwin' || isCliMode) Menu.setApplicationMenu(null)
      // Windows 通知归属：未设置 AppUserModelID 时 Notification 静默不显示（无任务栏/通知中心归属）。
      // 打包 appId 与 electron-builder.yml 的 appId 同源一致（defaults/constants.json app.appId，
      // 与 electron-builder.yml 的 appId 键改动须双侧同步）；开发态用 electron 可执行文件路径（Electron 开发惯例）
      app.setAppUserModelId(app.isPackaged ? C().app.appId : process.execPath)
      // 渲染层全局安全面（session 权限白名单 + webview 拒绝）：建窗前安装，先于任何页面加载
      installRendererHardening()
      perfMark('renderer-hardening')
      // 子进程崩溃留痕（Electron app 'child-process-gone'）：GPU/utility/renderer 子进程异常退出
      // 落文件日志（reason/exitCode），崩溃排查凭日志定位；渲染进程崩溃的自动重载在
      // window-manager attachWindowDiagnostics（'render-process-gone'）已覆盖，本处只补跨类型留痕
      app.on('child-process-gone', (_event, details) => {
        writeLog('warn', 'main', `子进程退出 (type=${details.type}, reason=${details.reason}, exitCode=${details.exitCode}, name=${details.name ?? ''})`)
      })

      // 初始化工作空间（ADR-002/003：首次启动选择 workspace 根目录并记住）
      // CLI 与桌面端可并存：不得把另一进程仍在导入的 books 自愈为 unfinished。
      await initWorkspace({ healImportStates: !isCliMode })
      const workspaceRoot = await getWorkspaceRoot()
      writeLog('info', 'main', `工作空间根目录: ${workspaceRoot ?? '（未配置）'}`)
      perfMark('workspace')

      // dsh 主目录 = 工作空间根（插件数据目录、profile、档位声明都在这里）：
      // **引导最早期**就钉住（不等到 harness 引导期）
      pinDshHome(workspaceRoot)

      // CLI 模式（`墨灵 --cli <命令>`）：不建窗口、不注册 IPC，复用主进程模块执行命令后退出。
      // 与 GUI 共用同一工作空间、同一配置与同一 agent 内核；输出走进程 stdout/stderr。
      // Windows 打包产物（GUI 子系统）fd 1 不可写时经 cli-console 尽力挂回父控制台；
      // stdin 为交互终端时提供行读取（交互式 shell）。
      if (isCliMode) {
        const cliIndex = process.argv.indexOf('--cli')
        const [{ runCli }, { openCliConsole, createStdinLineReader }] = await Promise.all([
          import('./cli.js'),
          import('./cli-console.js'),
        ])
        const sink = await openCliConsole()
        const write = (chunk: string, toStderr = false): void => {
          if (sink) {
            if (toStderr) sink.err(chunk)
            else sink.out(chunk)
            return
          }
          if (toStderr) process.stderr.write(chunk)
          else process.stdout.write(chunk)
        }
        // 交互式行读取：终端 TTY，或启动器显式标记交互模式（Electron 为 GUI 子系统进程，
        // 宿主终端下 stdin.isTTY 探测在部分环境不可靠；见 scripts/cli/inkmind.mjs）。
        // 提示符走 CLI 输出通道（控制台接管时与正文输出同一目标）
        const readLine = process.stdin.isTTY || process.env.INKMIND_CLI_INTERACTIVE === '1'
          ? createStdinLineReader({ writePrompt: chunk => { write(chunk) } })
          : undefined
        let code = 1
        try {
          code = await runCli(process.argv.slice(cliIndex + 1), {
            stdout: line => { write(`${line}\n`) },
            stderr: line => { write(`${line}\n`, true) },
            raw: chunk => { write(chunk) },
            ...(readLine ? { readLine } : {}),
          })
        } finally {
          sink?.restore()
        }
        perfMark('cli-done')
        await flushLogs().catch(() => undefined)
        app.exit(code)
        return
      }

      // 恢复主题偏好：新窗口背景色与暗色主题一致，避免暗色下开窗闪白
      //（窗口门控/尺寸参数经 C().windowStartup / C().windows 同步直读，无需启动载入步骤）
      await initThemeFromConfig()
      perfMark('theme')

      // 注册所有 IPC 处理器（03/06 api.md 契约）
      windowManager = new WindowManager()
      // 活动窗口管理器登记（主进程级能力：对话驱动的工作流运行与对外 MCP 服务端经它做
      // 后台 cwd 登记与进度投递；退出链摘除）
      setActiveWindowManager(windowManager)

      registerAllIpcHandlers(windowManager)
      perfMark('ipc-registered')

      const wm = windowManager
      if (process.platform === 'darwin') {
        const open = (settings: boolean) => {
          if (quitting || checkingWindows) return
          // 首次启动尚未选择工作空间时复用欢迎窗口，避免在设置窗再开一份向导。
          void getWorkspaceRoot().then(root => {
            if (quitting || checkingWindows) return
            return settings && root ? wm.showSettingsWindow() : wm.restoreListWindow()
          }).catch(err => writeLog('error', 'main', '菜单打开窗口失败 ' + describeError(err)))
        }
        const scopeOf = (win: BrowserWindow | null): MacWindow | null => {
          if (!win || win.isDestroyed() || win.webContents.isDestroyed()) return null
          const sender = win.webContents
          if (!wm.isKnownRenderer(sender)) return null
          const route = sender.getURL().split('#')[1]?.split('?')[0]
          if (route === C().routes.settings) return 'settings'
          if (route === '/' && sender === wm.getListWebContents()) return 'library'
          if (route?.startsWith(C().routes.novelPrefix) && wm.getNovelIdByWebContents(sender)) return 'editor'
          return null
        }
        const menu = Menu.buildFromTemplate(macMenu(C().app.name, () => open(true), () => open(false), id => {
          // 焦点可能在菜单展开期间转移，派发时再核对一次。欢迎页、截图和贴图窗不接收。
          const win = BrowserWindow.getFocusedWindow()
          if (quitting || checkingWindows || !win || !allowsMacCommand(id, scopeOf(win))) return
          win.webContents.send(C().ipcChannels.WINDOW_MAC_MENU, id)
        }))
        Menu.setApplicationMenu(menu)
        app.on('browser-window-focus', (_, win) => updateMacMenu(menu, scopeOf(win)))
        app.on('browser-window-blur', () => updateMacMenu(menu, null))
        app.on('browser-window-created', (_, win) => {
          // 首次配置完成后欢迎页会在同一窗口切到作品列表。
          win.webContents.on('did-navigate-in-page', () => {
            if (!win.isDestroyed() && win.isFocused()) updateMacMenu(menu, scopeOf(win))
          })
        })
      }

      // 电源事件韧性：唤醒后重建各小说窗口的 fs.watch（Windows 跨睡眠唤醒常静默失效）。
      // 挂在 windowManager 建好之后：hooks 经闭包引用它（rearmNovelWatchers）
      uninstallPowerMonitor = installPowerMonitor({
        rearmWatchers: () => {
          wm.rearmNovelWatchers()
          // 唤醒后配置目录监听常静默失效（Windows 跨睡眠），一并重挂；动态导入保持启动热路径轻量
          void import('./settings/workspace-config-watch.js')
            .then(module => module.restartWorkspaceConfigWatch())
            .catch(err => writeLog('warn', 'main', `配置目录监听唤醒重挂失败: ${describeError(err)}`))
          // 插件目录监听同病同治：句柄「存活但不回调」与 error 事件都不可感知，唤醒后重挂
          // （startPluginWatch 幂等：同根 no-op；error 停机后的自动重挂也由这里兜住）
          void import('./agent/plugin-loader.js')
            .then(module => module.startPluginWatch())
            .catch(err => writeLog('warn', 'main', `插件目录监听唤醒重挂失败: ${describeError(err)}`))
        }
      })

      // 创建小说列表首页窗口（PAGE-001）
      await wm.createListWindow()
      perfMark('list-window')

      // 系统托盘（最小化到托盘）：按 settings.yaml 意图创建/销毁并派生关窗拦截位；
      // 引导期失败只留痕（托盘是增强行为，不阻断启动）。设置变更经 runtime-settings 广播热切换。
      // 建窗后、渲染层首帧前初始化：窗口此刻仍是 show:false（gateWindowDisplay 门控），
      // 用户不可能在托盘意图读完前关窗；把托盘 churn 移出建窗关键路径，与渲染层启动并行。
      await import('./tray/tray-manager.js')
        .then(module => module.initTrayFeature(wm))
        .catch(err => writeLog('warn', 'main', `托盘初始化失败（按无托盘运行）: ${describeError(err)}`))
      perfMark('tray')

      // 首窗可见之前的同步/异步工作全部让位：dsh 运行时图谱、对外 MCP 服务与插件监听
      // 都等首屏真正显示后再起，避免与渲染层首帧争抢主线程/CPU。
      // 监听只触发一次；窗口在门控期被关闭时返回 false，不再做后台引导（避免与退出收口竞争）。
      const afterListWindowVisible = wm.whenListWindowVisible()

      // 后台链执行时刻现取工作空间根并与引导期快照比对：启动后数秒内完成工作空间迁移时，
      // 迁移已把 .inkmind 搬走并钉住新 DSH_HOME，晚到的后台链不得在旧根里 mkdir 重建半截
      // 孤儿目录（修复链）或把运行时预热/工作流恢复绑回旧 DSH_HOME。根已变化即跳过本轮。
      const currentRootIfUnchanged = async (): Promise<string | null> => {
        if (!workspaceRoot) return null
        const current = await getWorkspaceRoot()
        return current === workspaceRoot ? current : null
      }

      // 出厂配置修复（缺失/损坏的配置与技能包收敛回出厂基线）：首窗可见后的后台链执行，
      // 不占建窗关键路径（工作空间初始化里只做一次性种子；首窗消费不到被修复的配置）。
      // 有实际恢复动作时广播刷新面板；单项失败已在 repair 内部记日志不阻断。修复先于
      // 后台链的运行时预热起跑（无额外空闲等待），预热读到的多是修复后的配置。
      void afterListWindowVisible.then(async shown => {
        if (!shown || !workspaceRoot) return
        const root = await currentRootIfUnchanged()
        if (!root) return
        const { repairWorkspaceConfig } = await import('./fs/workspace-repair.js')
        // 与其他设置写入同一把可重入锁：修复读到的旧快照不得覆盖用户同时保存的配置
        const report = await withSettingsFileLock(() => repairWorkspaceConfig(join(root, INKMIND_DIR)))
        if (report.restoredFiles.length > 0 || report.restoredSkills.length > 0) {
          writeLog('info', 'main', `[workspace-repair] 后台修复完成: 文件=${report.restoredFiles.length} 技能=${report.restoredSkills.length}`)
          wm.broadcastRendererConfigChanged({ kind: 'skillBindings' })
          wm.broadcastRendererConfigChanged({ kind: 'customAgents' })
        }
      }).catch(err => writeLog('warn', 'main', `工作空间配置后台修复失败（下次启动重试）: ${describeError(err)}`))

      void afterListWindowVisible.then(async shown => {
        if (!shown) return
        const { syncMcpServerEnabledWithWorkspace } = await import('./mcp-server/index.js')
        const { attachMcpServerWindowManager } = await import('./mcp-server/window-manager.js')
        attachMcpServerWindowManager(wm)
        await syncMcpServerEnabledWithWorkspace(app.getPath('userData')).catch(err => {
          writeLog('warn', 'main', `对外 MCP 服务启停收敛失败（按未运行处理）: ${describeError(err)}`)
        })
      }).catch(err => writeLog('warn', 'main', `对外 MCP 服务延迟引导失败: ${describeError(err)}`))

      // dsh 运行时后台预热：首窗可见后等一个短空闲窗口，让列表首帧与首轮交互先完成。
      void afterListWindowVisible
        .then(shown => shown
          ? new Promise<boolean>(resolve => setTimeout(() => resolve(true), C().windowStartup.runtimeWarmupDelayMs))
          : false)
        .then(async ready => {
          if (!ready) return
          const warmRuntime = workspaceRoot
            ? import('./agent/dsh-runtime-loader.js')
              .then(async loader => {
                const root = await currentRootIfUnchanged()
                if (!root) return
                const runtime = await loader.loadDshRuntime()
                await runtime.getDshRuntime(join(root, INKMIND_DIR))
              })
              .catch(err => {
                writeLog('warn', 'main', `dsh 运行时后台预热失败（首次对话时会重试）: ${describeError(err)}`)
              })
            : Promise.resolve()
          await warmRuntime
          // 进程重启后扫描未终态工作流并从检查点续跑（在运行时预热之后，确保模型栈可用）。
          const manager = windowManager
          const resumeRoot = manager ? await currentRootIfUnchanged() : null
          if (resumeRoot && manager) {
            const { resumeIncompleteWorkflows } = await import('./workflow/startup-recovery.js')
            await resumeIncompleteWorkflows({
              windowManager: manager,
              workspaceRoot: resumeRoot,
              agentDir: join(resumeRoot, INKMIND_DIR),
            }).catch(err => {
              writeLog('warn', 'main', `工作流启动恢复扫描失败: ${describeError(err)}`)
            })
          }
        })
        .catch(err => writeLog('warn', 'main', `后台预热失败: ${describeError(err)}`))

      // 工作空间配置目录监听（磁盘配置改动立即生效）：技能目录缓存失效 + 各窗口面板刷新广播；
      // 失败只留痕，不阻断启动（热更新是增强项）。根目录变化由迁移/唤醒两处重挂。
      // 监听建立含 mkdir + 两个递归 fs.watch，不能占在渲染层 ready 之前的主线程上；
      // 失败只留痕（热更新是增强项），onChanged 仍按窗口管理器实时取。
      void import('./settings/workspace-config-watch.js')
        .then(({ startWorkspaceConfigWatch }) => startWorkspaceConfigWatch({
          onChanged: kind => {
            const wm = windowManager
            if (!wm) return
            if (kind === 'skills') {
              wm.broadcastRendererConfigChanged({ kind: 'skillBindings' })
              return
            }
            // 代理矩阵落盘：绑定/作用域/自定义代理三类面板数据都可能变化，两个 kind 各广播一次
            wm.broadcastRendererConfigChanged({ kind: 'skillBindings' })
            wm.broadcastRendererConfigChanged({ kind: 'customAgents' })
          }
        }))
        .catch(err => writeLog('warn', 'main', `配置目录监听启动失败（热更新不可用）: ${describeError(err)}`))

      // dsh 官方插件目录监听（「放到指定目录自动生效」）：目录里放进来/拿走插件即重引导运行时，
      // 新会话立刻拿到新插件面。监听失败只留痕——插件能力是增强项，不是启动前置条件。
      const pluginLoader = await import('./agent/plugin-loader.js')
      pluginLoader.startPluginWatch()
      // 运行时图谱只在插件集合真正变化时按需载入：静态求值 50+ 官方包（1.5–2.5s）不能占启动热路径。
      pluginLoader.onPluginsChanged(() => {
        void import('./agent/dsh-runtime.js')
          .then(runtimeModule => runtimeModule.rebuildRuntimeForPlugins())
          .catch(err => writeLog('warn', 'main', `插件变更后重建运行时失败: ${describeError(err)}`))
      })
      perfMark('boot-done')
    } catch (err) {
      writeLog('error', 'main', `初始化失败: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`)
      console.error('[main] 初始化失败:', err)
      // 无窗口阶段的原生错误框：避免初始化失败时无任何提示直接闪退（应用名读 app.name 真源，不双写文案）
      dialog.showErrorBox(`${C().app.name}启动失败`, describeError(err))
      app.quit()
    }

    app.on('activate', () => {
      if (quitting || checkingWindows) return
      if (BrowserWindow.getAllWindows().length === 0) {
        // 可选链：初始化失败时 windowManager 可能未赋值；catch 避免 unhandled rejection
        windowManager?.createListWindow().catch(err => console.error('[main] activate 重建窗口失败:', err))
        return
      }
      // 最小化到托盘：窗口全部隐藏（收进托盘）时点任务栏/程序坞图标 = 还原列表窗；
      // 仍有可见窗口时不抢焦点（维持系统默认的「仅激活应用」语义）
      if (windowManager && !windowManager.hasVisiblePrimaryWindows()) {
        windowManager.restoreListWindow().catch(err => console.error('[main] activate 还原窗口失败:', err))
      }
    })
  })

  let quitting = false
  let checkingWindows = false
  app.on('window-all-closed', () => {
    writeLog('info', 'main', '所有窗口已关闭（window-all-closed）')
    // 退出清理期间不再触发 app.quit()，避免重复进入清理流程。
    if (process.platform !== 'darwin' && !quitting) {
      app.quit()
    }
  })

  app.on('before-quit', event => {
    // macOS 的菜单、Dock、Cmd+Q 共用此路径。destroy() 会跳过渲染层的
    // beforeunload，必须先让作品和设置窗口有机会保存或取消退出。
    event.preventDefault()
    if (quitting || checkingWindows) return
    if (process.platform === 'darwin' && windowManager?.hasEditableWindows()) {
      checkingWindows = true
      const wm = windowManager
      void wm.closeEditableWindows(C().misc.migrationWindowCloseTimeoutMs).then(() => {
        checkingWindows = false
        if (!wm.hasEditableWindows()) app.quit()
      }).catch(err => {
        checkingWindows = false
        writeLog('warn', 'main', '窗口未关闭，已中止退出 ' + describeError(err))
      })
      return
    }
    quitting = true
    // 同步置共享退出位：托盘收窗拦截（window-manager close 事件）据此放行原生关闭，
    // 否则 quit 期间的窗口关闭被拦截成 hide，退出流程挂起
    markAppQuitting()
    writeLog('info', 'main', '应用即将退出（before-quit）')
    try {
      uninstallPowerMonitor?.()
      uninstallPowerMonitor = null
    } catch (err) {
      writeLog('error', 'main', `电源事件监听卸载失败: ${describeError(err)}`)
    }
    try {
      windowManager?.dispose()
    } catch (err) {
      writeLog('error', 'main', `窗口管理器释放失败: ${describeError(err)}`)
    }
    setActiveWindowManager(null)
    // MCP stdio 子进程（npx/uvx/python 等）随应用退出终止：不 shutdown 会留孤儿进程。
    // shutdown 首步 await reloadChain，fire-and-forget 下进程可能在 kill 落地前退出留下孤儿——
    // 拦截本次退出，await 完成（带超时兜底，防 reload 在途 I/O 挂死退出流程）后再真正 quit
    void (async () => {
      const cleanup = (async (): Promise<void> => {
        try {
          // 一次性读取授权的进程内台账清空（selection ticket / 任务读取授权 / 外部选区批准）：
          // 授权本就是任务级一次性凭据，退出即整体作废，清空为退出链的标准收口
          const { clearTaskReadGrantState } = await import('./agent/task-read-grant.js')
          clearTaskReadGrantState()
        } catch (err) {
          writeLog('warn', 'main', `清空读取授权台账失败: ${describeError(err)}`)
        }
        try {
          const { stopWorkflowRecovery } = await import('./workflow/startup-recovery.js')
          stopWorkflowRecovery()
        } catch (err) {
          writeLog('warn', 'main', `停止工作流启动恢复扫描失败: ${describeError(err)}`)
        }
        // 动态导入例外（ts-no-dynamic-import）：MCP supervisor/settings 依赖图（dsh-mcp-client +
        // yaml）仅在退出路径需要，静态导入会把它拉进 Electron 启动热路径（与本文件 ipc/window-manager
        // 按需载入同口径，见文件头注）
        const { stopMcpServer } = await import('./mcp-server/index.js')
        const { disposeMcpSupervisor } = await import('./mcp/mcp-supervisor.js')
        const { getMcpShutdownTimeoutMs } = await import('./mcp/mcp-config.js')
        const { detachMcpServerWindowManager } = await import('./mcp-server/window-manager.js')
        const { stopWorkspaceConfigWatch } = await import('./settings/workspace-config-watch.js')
        stopWorkspaceConfigWatch()
        // dsh 插件目录监听在退出时收口（与配置目录监听同点位；此前只在引导期启动、无停止路径）
        const { stopPluginWatch } = await import('./agent/plugin-loader.js')
        stopPluginWatch()
        // 窗口管理器已随 windowManager.dispose() 释放：先解除 MCP 侧的登记引用，
        // 避免退出流程里还有在途工具调用往已释放的管理器上登记后台 cwd
        detachMcpServerWindowManager()
        const timeoutMs = getMcpShutdownTimeoutMs()
        const shutdownWithTimeout = Promise.race([
          disposeMcpSupervisor().catch(err => writeLog('error', 'main', `MCP 卸载失败: ${describeError(err)}`)),
          new Promise<void>(resolve => setTimeout(resolve, timeoutMs)),
        ])
        writeLog('info', 'main', '退出清理：开始收口 MCP 与本地服务')
        const results = await Promise.allSettled([
          shutdownWithTimeout,
          // 对外 MCP 服务端口随进程退出即释放，停服只做日志收口（幂等，无在途请求时立即返回）
          stopMcpServer().catch(err => writeLog('warn', 'main', `对外 MCP 服务停止失败: ${describeError(err)}`)),
          // 截图贴图：销毁选择层/贴图并注销全局快捷键（窗口自身销毁不保证注销快捷键）
          import('./ipc/snip.js')
            .then(module => module.shutdownSnipFeature())
            .catch(err => writeLog('warn', 'main', `截图贴图退出清理失败: ${describeError(err)}`)),
          // 系统托盘：销毁图标并摘除设置订阅（图标残留会误导用户应用仍在运行）
          import('./tray/tray-manager.js')
            .then(module => module.shutdownTrayFeature())
            .catch(err => writeLog('warn', 'main', `托盘退出清理失败: ${describeError(err)}`)),
          flushLogs(),
        ])
        for (const result of results) {
          if (result.status === 'rejected') writeLog('error', 'main', `退出清理项失败: ${describeError(result.reason)}`)
        }
        writeLog('info', 'main', '退出清理完成，提交退出')
        await flushLogs().catch(err => writeLog('warn', 'main', `退出日志冲刷失败: ${describeError(err)}`))
      })()
      // 退出清理总预算：单项挂起不得阻断退出提交；清理完成后若 Electron 进程仍不结束，
      // 硬退出兜底保证退出链路始终收敛（两者均先尽力落盘诊断日志）
      const cleanupTimeoutMs = C().misc.quitCleanupTimeoutMs
      let cleanupTimer: NodeJS.Timeout | undefined
      await Promise.race([
        cleanup.catch(err => {
          writeLog('error', 'main', `退出清理失败: ${describeError(err)}`)
          void flushLogs().catch(() => undefined)
        }),
        new Promise<void>(resolve => {
          cleanupTimer = setTimeout(() => {
            writeLog('error', 'main', `退出清理超时（${cleanupTimeoutMs}ms），直接提交退出`)
            void flushLogs().catch(() => undefined)
            resolve()
          }, cleanupTimeoutMs)
        }),
      ])
      if (cleanupTimer) clearTimeout(cleanupTimer)
      // 清理全部完成后直接退出进程：实测 Windows 上窗口已销毁后二次 app.quit() 会挂死，
      // app.exit 在原生 Chromium 子进程收尾阶段也会阻塞数十秒（宿主满载时曾超过 60s）；
      // process.exit 直接终止主进程，子进程由 Chromium job 对象回收，日志已在退出前冲刷落盘
      process.exit(0)
    })().catch(err => {
      // 「退出清理失败」恰是最需留痕的条目：先 writeLog 再冲刷落盘（此前的 writeLog 后直接 quit，
      // 该条目停留微批缓冲随进程退出丢失），冲刷有界后强制退出（防递归）
      writeLog('error', 'main', `退出清理失败: ${describeError(err)}`)
      void Promise.race([
        flushLogs().catch(() => undefined),
        new Promise<void>(resolve => setTimeout(resolve, 500)),
      ]).finally(() => process.exit(1))
    })
  })
}
