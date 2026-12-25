import { app, BrowserWindow, dialog, ipcMain, shell, type WebPreferences } from 'electron'
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import type { FSWatcher } from 'node:fs'
import { existsSync } from 'node:fs'
import { performance } from 'node:perf_hooks'
import { watchTree, evictWordCountCache } from './fs/file-ops.js'
import { evictStatusStoreCache } from './fs/status-store.js'
import { C, appTitlePrefix } from '../shared/app-config.js'
import { loadBounds, saveBounds, restorePrimaryWindow, captureBounds, type WindowCategory, type WindowBounds } from './ipc/window-bounds.js'
import type { RendererConfigChangedPayload } from '../shared/types/index.js'
import { getThemeBackgroundColor } from './theme.js'
import { writeLog, perfMark } from './logger.js'
import { describeError, describeErrorDetail } from '../shared/error-text.js'
import { releaseVersionRepository } from './agent/version-repository-registry.js'
import { sendRendererEvent } from './renderer-events.js'
import { APP_ICON_PATH } from './app-icon.js'
import { isAppQuitting, isTrayCloseToTray } from './lifecycle-state.js'
import { attachTrayCloseInterception } from './tray/close-interception.js'

/** 本模块所在目录（ESM 模块的 import.meta.url 推导）。
 *  刻意不叫 __dirname：electron-vite 的 ESM 产物会给每个 chunk 注入 CJS 垫片
 *  （`const __dirname = import.meta.dirname`），模块内再声明同名绑定会与垫片撞名，
 *  打包器按原名重命名两者 → 产物成为「Identifier '__dirname' has already been declared」的非法 JS。 */
const MODULE_DIR = dirname(fileURLToPath(import.meta.url))

/** out 根目录解析：主进程入口可能被 Rollup 拆到 out/main/chunks/（动态导入引导触发代码分割），
 *  固定的 __dirname 相对假设（../renderer、../preload）会随拆分位置失效导致白屏；
 *  以 renderer/index.html 存在性为标记向上回溯，单文件与 chunks 两种产物布局同口径命中 */
function resolveOutRoot(): string {
  let dir = MODULE_DIR
  for (let depth = 0; depth < 4; depth += 1) {
    if (existsSync(join(dir, 'renderer', 'index.html'))) return dir
    dir = dirname(dir)
  }
  return dirname(MODULE_DIR)
}
export const OUT_ROOT = resolveOutRoot()

interface NovelWindowLifecycle {
  novelId: string
  cwd: string
  window: BrowserWindow
  /** 版本仓库初始化已吞掉展示异常并落盘；Promise settle 即代表旧目录不会再被初始化任务写入。 */
  initialization: Promise<void>
  disposal?: Promise<void>
}

// 应用图标路径单一真源 = app-icon.ts（托盘与三窗口同源；开发态 resources 在仓库根，打包态在应用根）

/** ADR-012 进程隔离硬约束：三类窗口 webPreferences 单一真源（preload 路径/隔离三件套/打包态 devtools/拼写检查/V8 缓存）。
 *  新增窗口类型复用本函数——隔离约束手工三处拷贝曾出现注释与取值漂移。
 *  category 只影响编译策略：小说窗口会被反复打开（同一套 renderer chunk 复用字节码缓存），
 *  首次打开即预编译值得；列表/设置是一窗口一次的入口，预编译整包只会拖慢首帧，用惰性编译。 */
export function isolatedWebPreferences(category: 'list' | 'settings' | 'novel' | 'snip' | 'pin'): WebPreferences {
  return {
    preload: join(OUT_ROOT, 'preload/index.cjs'),
    nodeIntegration: false,
    contextIsolation: true,
    sandbox: true,
    // 打包态禁 devtools（防盗版方案 P3-11）：切断解包后现场调试面；dev 态照常开放
    devTools: !app.isPackaged,
    // 中文创作应用：Chromium 拼写检查对中文全文标红波浪线（噪音且误导），三类窗口统一关闭
    spellcheck: false,
    // 小说窗口首次加载即写 V8 字节码缓存：后续同书窗口跳过冷编译，开窗提速；
    // 列表/设置/截图辅助窗口只加载一次，用 'code' 惰性编译（eager 预编译会在首帧前编译全部 chunk）
    v8CacheOptions: category === 'novel' ? 'bypassHeatCheckAndEagerCompile' : 'code'
  }
}

/**
 * 渲染页导航/弹窗硬化：默认拒绝一切跨源导航，仅放行渲染页自身来源。
 * 与 WindowManager 主窗口共用同一实现；截图选择层/贴图窗口也经本函数加固，禁止第二套口径。
 */
export function attachNavigationGuards(win: BrowserWindow, label: string, devUrl: string | undefined): void {
  const allowedOrigin = devUrl ? new URL(devUrl).origin : null
  const rendererDirPrefix = pathToFileURL(join(OUT_ROOT, 'renderer')).href + '/'
  const isAllowed = (target: string): boolean => {
    let url: URL
    try { url = new URL(target) } catch { return false }
    if (url.protocol === 'file:') return allowedOrigin === null && url.href.startsWith(rendererDirPrefix)
    return allowedOrigin !== null && url.origin === allowedOrigin
  }
  win.webContents.on('will-navigate', (event, url) => {
    if (isAllowed(url)) return
    event.preventDefault()
    writeLog('warn', 'main', `${label}拦截跨源导航: ${url}`)
  })
  // 子帧导航补闸：will-navigate 只覆盖主帧，注入的 iframe（markdown XSS 等）跨源加载后
  // 同帧继承 preload 暴露的全量 inkmind IPC 面；主帧分支跳过避免与 will-navigate 双重留痕
  win.webContents.on('will-frame-navigate', (event) => {
    if (event.isMainFrame || isAllowed(event.url)) return
    event.preventDefault()
    writeLog('warn', 'main', `${label}拦截跨源子帧导航: ${event.url}`)
  })
  win.webContents.setWindowOpenHandler(({ url }) => {
    // 外链白名单仅 http/https：URL 解析失败或其余协议一律不外发（shell.openExternal
    // 对未知协议会按系统注册拉起本地程序，属授权面之外的能力）
    let protocol = ''
    try { protocol = new URL(url).protocol } catch { protocol = '' }
    if (protocol === 'http:' || protocol === 'https:') {
      writeLog('info', 'main', `${label}外链转系统浏览器: ${url}`)
      shell.openExternal(url).catch(err => {
        writeLog('warn', 'main', `${label}外链打开失败: ${describeErrorDetail(err)}`)
      })
    } else {
      writeLog('warn', 'main', `${label}拦截弹窗: ${url}`)
    }
    return { action: 'deny' }
  })
}

// ── 窗口尺寸真源 defaults/constants.json 的 windows 段（经 C().windows 同步直读，引导期已装载）——
// 取值依据：设计稿默认布局；minWidth/minHeight 为最小可用布局下限，
// 低于该尺寸三栏编辑器/设置表单会出现不可用遮挡 ──

/**
 * 活动窗口管理器（主进程单例登记点）。
 *
 * 主进程级能力（对话驱动的工作流运行、对外 MCP 服务端）需要在没有渲染层事件上下文的
 * 地方访问窗口管理器：后台 cwd 登记与进度事件投递都经它。
 * 登记在引导期创建实例后写入，退出时摘除；读侧返回 null 即「宿主尚未就绪」。
 */
// 活动窗口管理器登记已拆到 active-window-manager（轻量模块）：本类只负责窗口生命周期，
// 不承载「谁是当前 manager」的全局读取面，避免 IPC 守卫因一次查询静态连上整片窗口图谱。

// 窗口管理器（ADR-013：每小说一窗口，窗口关闭释放 AgentSession）
// 会话映射由 SessionManager 持有（Map<novelId, SessionState>），窗口关闭经 onNovelWindowClosed 通知其释放（ADR-013）
export class WindowManager {
  private listWindow: BrowserWindow | null = null
  private settingsWindow: BrowserWindow | null = null
  private novelWindows = new Map<string, BrowserWindow>()
  // 窗口标题锁 listener 登记（applyTitleLock 重入时摘旧挂新；WeakMap 随窗口销毁自然回收）
  private titleLocks = new WeakMap<BrowserWindow, () => void>()
  // 页面加载失败监听登记（loadRendererPage 重入时只摘自己上一次挂的那个）
  private loadFailureListeners = new WeakMap<Electron.WebContents, (event: Electron.Event, errorCode: number, errorDescription: string, validatedURL: string, isMainFrame: boolean) => void>()
  // 小说工作空间 cwd 映射（ADR-013：每窗口独立 cwd）
  private novelCwds = new Map<string, string>()
  // 窗口与版本库初始化共享生命周期：删除/迁移等待 closed 后继续等 initialization settle；
  // 旧窗口清理未完成时同小说重开先等待，杜绝旧初始化继续写旧目录。
  private novelWindowLifecycles = new Map<string, NovelWindowLifecycle>()
  private windowDisposals = new WeakMap<BrowserWindow, Promise<void>>()
  // 本管理器自己挂的 'closed' 监听（dispose 只摘这一个；removeAllListeners 会连带摘掉
  // waitForWindowClosed 等调用方的等待监听，删除/迁移路径会白等到超时）
  private novelClosedListeners = new WeakMap<BrowserWindow, () => void>()
  private novelWatchers = new Map<string, FSWatcher>()
  private novelWindowClosedHandlers = new Set<(novelId: string) => void>()
  // 主窗口（列表/设置/小说）全部关闭的通知：截图贴图据此在 Windows/Linux 退出路径先收起辅助窗口，
  // 否则贴图窗口会把应用挂在「只剩辅助窗口」的状态，window-all-closed 永不触发。
  private primaryWindowsClosedHandlers = new Set<() => void>()
  // 后台工作空间登记（无窗口会话）：导入工作流等窗口无关任务在列表页发起，执行期间无小说窗，
  // 经本登记让 getNovelCwd 可用（工作流执行器/会话管理器按 novelId 取 cwd 的契约不变）。
  // 同一小说可并发多个后台任务（列表页多次委派 + 导入工作流），登记按引用计数：
  // 先结束者不得摘掉仍在运行者的登记（否则 getWebContents 的「无窗后台会话回列表窗」路由失效，
  // 且先结束者的 unregister 会误逐出在途任务仍在使用中的 cwd 键控缓存）。
  // 终态释放由任务侧调用 unregisterBackgroundCwd（执行器 COMPLETE 转发后 / 失败清理路径）。
  private backgroundCwds = new Map<string, { cwd: string; refs: number }>()
  // 全局助手会话锚点（列表页对话窗）：伪小说会话 ID（C().globalAssistant.sessionId）的 cwd 登记。
  // 有意不入 novelWindows Map——getNovelIdByWebContents(列表窗) 保持 null，小说 IPC 的 sender
  // 反查与 assertNovelWindowAccess 天然拒绝列表窗冒充小说会话；事件转发经 getWebContents 特判回列表窗
  private globalSessionCwd: string | null = null
  // 加载/崩溃恢复弹框闩（每窗至多一个在途框）：渲染进程崩溃（loadFile 承诺以 ERR_FAILED 拒绝、
  // did-fail-load 不触发）与 did-fail-load 是两条独立失败路径，共用同一闩避免叠加弹框
  private recoveryDialogs = new WeakSet<BrowserWindow>()
  // 列表窗已被托盘收起（close 拦截 hide 而非 close）：托盘还原据此与「首帧门控隐藏」区分——
  // 门控隐藏不得提前曝光空壳，托盘隐藏则由还原动作直接 show
  private listWindowTrayHidden = false

  onNovelWindowClosed(handler: (novelId: string) => void): () => void {
    this.novelWindowClosedHandlers.add(handler)
    return () => this.novelWindowClosedHandlers.delete(handler)
  }

  /** 主窗口全部关闭通知（截图贴图等辅助窗口的宿主生命周期钩子）。
   *  返回退订函数；回调异常逐条隔离，不影响窗口关闭主流程。 */
  onAllPrimaryWindowsClosed(handler: () => void): () => void {
    this.primaryWindowsClosedHandlers.add(handler)
    return () => this.primaryWindowsClosedHandlers.delete(handler)
  }

  /** 是否仍有任一主窗口存活（辅助窗口不计入；destroy 中间态按已关闭处理） */
  hasPrimaryWindows(): boolean {
    return [this.listWindow, this.settingsWindow, ...this.novelWindows.values()]
      .some(win => !!win && !win.isDestroyed())
  }

  /** 是否仍有任一主窗口可见（托盘模式下列表窗可隐藏存活；macOS activate 据此决定是否还原） */
  hasVisiblePrimaryWindows(): boolean {
    return [this.listWindow, this.settingsWindow, ...this.novelWindows.values()]
      .some(win => !!win && !win.isDestroyed() && win.isVisible())
  }

  /** 托盘隐藏态的列表窗显形（restoreListWindow/showListWindow 共用）：
   *  show + 聚焦并清位，返回是否命中托盘隐藏态 */
  private revealTrayHiddenListWindow(win: BrowserWindow): boolean {
    if (win.isDestroyed() || !this.listWindowTrayHidden) return false
    this.listWindowTrayHidden = false
    if (win.isMinimized()) win.restore()
    win.show()
    win.focus()
    return true
  }

  /** 从托盘还原列表窗（托盘点击/右键菜单/二次启动/macOS activate 共用入口）：
   *  托盘隐藏态直接 show + 聚焦；其余情况走 showListWindow 常规路径（建窗或聚焦可见窗，
   *  首帧门控期的隐藏窗不曝光，仍由 reveal 兜底负责） */
  async restoreListWindow(): Promise<BrowserWindow> {
    const win = this.listWindow
    if (win && this.revealTrayHiddenListWindow(win)) return win
    return this.showListWindow()
  }

  /** 主窗口关闭后的统一收口点：计数归零才通知（回调可重复，调用方须幂等） */
  private notifyIfNoPrimaryWindows(): void {
    if (this.hasPrimaryWindows()) return
    for (const handler of this.primaryWindowsClosedHandlers) {
      try {
        handler()
      } catch (err) {
        writeLog('error', 'main', `主窗口全部关闭回调失败: ${describeErrorDetail(err)}`)
      }
    }
  }

  /** bounds 落盘挂 webContents 'destroyed'（三窗口共用）：渲染层 window.close() 走 webContents
   *  销毁通道不触发 'close'，旧挂点会静默丢 bounds；'destroyed' 覆盖原生/渲染层/destroy 三条路径，
   *  此刻窗口对象尚未销毁、getNormalBounds 仍有效（saveBounds 同步写，退出竞态免疫）。
   *  captureBounds 取 getNormalBounds + isMaximized：最大化时不把工作区尺寸存为普通 bounds，
   *  最小化时不存哨兵坐标，最大化态本身记忆供下次开窗还原 */
  private attachBoundsSave(win: BrowserWindow, category: WindowCategory, label: string): void {
    win.webContents.on('destroyed', () => {
      if (win.isDestroyed()) return
      try {
        saveBounds(category, captureBounds(win))
      } catch (err) {
        writeLog('warn', 'main', `${label} bounds 保存失败: ${describeErrorDetail(err)}`)
      }
    })
  }

  // 窗口健康监听：渲染进程崩溃限次自动重载（超限留痕停止，防崩溃循环）；无响应仅记录 warn 日志
  private attachWindowDiagnostics(win: BrowserWindow, label: string): void {
    const reloadAttempts: number[] = []
    win.webContents.on('render-process-gone', (_event, details) => {
      writeLog('warn', 'main', `${label}渲染进程退出 (reason=${details.reason}, exitCode=${details.exitCode})`)
      // clean-exit/killed 是窗口关闭等正常退出路径，重载会把已关窗口复活
      if (details.reason === 'clean-exit' || details.reason === 'killed' || win.isDestroyed()) return
      const { crashReloadMaxAttempts, crashReloadWindowMs } = C().windowStartup
      const now = Date.now()
      while (reloadAttempts.length > 0 && now - reloadAttempts[0] > crashReloadWindowMs) reloadAttempts.shift()
      if (reloadAttempts.length >= crashReloadMaxAttempts) {
        writeLog('error', 'main', `${label}渲染进程在 ${crashReloadWindowMs}ms 内崩溃已达 ${crashReloadMaxAttempts} 次上限，停止自动重载`)
        // 超限后不得把窗口留在「已曝光但内容永远空白」的状态：弹框给出重载/关闭出口
        this.promptLoadRecovery(win, label, `渲染进程反复崩溃（${details.reason}，exitCode=${details.exitCode}）`)
        return
      }
      reloadAttempts.push(now)
      writeLog('info', 'main', `${label}渲染进程崩溃，自动重载（窗口期内第 ${reloadAttempts.length} 次）`)
      win.webContents.reload()
    })
    win.on('unresponsive', () => {
      writeLog('warn', 'main', `${label}无响应`)
    })
  }

  /** 加载/崩溃恢复出口（原生弹框：重新加载 / 关闭窗口）。
   *  渲染进程在页面加载期间崩溃时 loadFile/loadURL 只以 ERR_FAILED 拒绝且 did-fail-load 不触发，
   *  旧实现无任何提示、窗口停在空白页（用户侧即「长时间白屏」）；本方法把两类失败收敛到同一出口。
   *  每窗至多一个在途弹框；窗口已曝光（白屏可见）时先确保可见再弹。 */
  private promptLoadRecovery(win: BrowserWindow, label: string, detail: string): void {
    if (win.isDestroyed() || this.recoveryDialogs.has(win)) return
    this.recoveryDialogs.add(win)
    if (!win.isVisible()) win.show()
    void dialog.showMessageBox(win, {
      type: 'error',
      title: '页面加载失败',
      message: `${label}内容加载失败`,
      detail: `${detail}\n\n这通常由显卡驱动/硬件加速不稳定或系统资源不足导致。可先重新加载；若反复出现，请重启应用。`,
      buttons: ['重新加载', '关闭窗口'],
      defaultId: 0
    }).then(({ response }) => {
      if (win.isDestroyed()) return
      if (response === 0) win.webContents.reload()
      // 恢复框的「关闭窗口」必须真关闭：列表窗在托盘收窗模式下 close 被拦截成 hide，
      // 反复加载失败的用户点了关闭只会得到一个藏进托盘的坏窗口（白屏窗口消失、托盘还挂着）。
      // 框体本身已给出明确选择，此处绕过 close 拦截按 destroy 直接销毁
      else win.destroy()
    }).catch(err => writeLog('warn', 'main', `${label}加载失败提示框异常: ${describeErrorDetail(err)}`))
      .finally(() => { this.recoveryDialogs.delete(win) })
  }

  /**
   * 窗口显示门控（白屏治理）：show:false 建窗后保持隐藏，等渲染层首屏视图挂载完成
   * （WINDOW_RENDERER_READY，main.ts 在 router.isReady + DOM flush + rAF 后发出）才显示。
   * ready-to-show 在 Chromium 首帧绘制时触发，而首帧只含 index.html 静态空壳
   * （Vue 挂载与异步路由组件加载在其后的 JS 执行中），单独门控仍会曝光空壳窗口。
   * 超时兜底强制显示（窗口「迟开」可接受，「永不开」不可接受），超时值经 constants.json 可调。
   */
  private gateWindowDisplay(win: BrowserWindow, label: string, onRevealed?: () => void): void {
    const { rendererReadyFallbackMs } = C().windowStartup
    // 门控起点：曝光时刻减去它 = 本窗「建窗 → 可见」的真实等待时长（跨窗并发时全局 delta 不可归因，故逐窗自带）
    const gatedAt = performance.now()
    let revealed = false
    const reveal = (via: 'renderer-ready' | 'fallback' | 'closed'): void => {
      // 清理先于 isDestroyed 判定：门控期间窗口被销毁（did-fail-load 弹框选「关闭窗口」等）
      // 时若提前 return，WINDOW_RENDERER_READY 监听器永久滞留 ipcMain，后续任何窗口的
      // renderer-ready 事件会回调访问已销毁窗口的 webContents 抛「Object has been destroyed」
      if (revealed) return
      revealed = true
      ipcMain.removeListener(C().ipcChannels.WINDOW_RENDERER_READY, onRendererReady)
      clearTimeout(fallbackTimer)
      // 曝光回调先于 isDestroyed 判定：它只是「首帧已结束/不再等待」的信号（如延后启动的重活），
      // 门控期间窗口被销毁时也必须兑现，否则等待方永久悬挂
      onRevealed?.()
      if (win.isDestroyed()) return
      win.show()
      win.focus()
      perfMark('window-reveal', `label=${label} via=${via} sinceGate=${(performance.now() - gatedAt).toFixed(1)}`)
      if (via === 'fallback') {
        writeLog('warn', 'main', `${label}等待首屏就绪超时（${rendererReadyFallbackMs}ms），兜底强制显示`)
      }
    }
    const onRendererReady = (event: Electron.IpcMainEvent): void => {
      // 自愈守卫：监听滞留期间窗口已销毁（closed 事件未及触发）时访问 win.webContents
      // 会抛「Object has been destroyed」，直接走 reveal('closed') 清理监听器
      if (win.isDestroyed()) { reveal('closed'); return }
      if (event.sender === win.webContents) reveal('renderer-ready')
    }
    const fallbackTimer = setTimeout(() => reveal('fallback'), rendererReadyFallbackMs)
    // 兜底：窗口在门控期间销毁而 fallback 定时器未到期时同步清理，避免监听器滞留到下次事件
    win.once('closed', () => {
      if (!revealed) reveal('closed')
    })
    ipcMain.on(C().ipcChannels.WINDOW_RENDERER_READY, onRendererReady)
  }

  /**
   * 窗口标题以创建时的初始值为唯一真源：Chromium 把 document.title（index.html 静态 <title>
   * 与路由 afterEach 赋值）同步为窗口标题，设置/小说窗口加载期间任务栏会先闪「墨灵 - 小说列表」
   * 再切目标标题。Electron 44 实测 page-title-updated 的 preventDefault 不阻断原生同步，
   * 故在事件回调内强制回写创建值，把中间标题压制在同 tick 内；did-finish-load /
   * did-navigate-in-page 兜底提交路径的标题同步（.omp/verify-title-lock.mjs 钉住该行为）
   */
  private lockWindowTitle(win: BrowserWindow): void {
    this.applyTitleLock(win, win.getTitle())
  }

  /** 标题锁落地（可重入）：先摘除旧锁 listener 再以新值为唯一真源重锁。
   *  书籍信息更新（改名）经 updateNovelWindowTitle 复用本方法覆盖旧锁 */
  private applyTitleLock(win: BrowserWindow, title: string): void {
    const prev = this.titleLocks.get(win)
    if (prev) {
      win.webContents.off('page-title-updated', prev)
      win.webContents.off('did-finish-load', prev)
      win.webContents.off('did-navigate-in-page', prev)
    }
    win.setTitle(title)
    const restore = (): void => {
      if (!win.isDestroyed() && win.getTitle() !== title) win.setTitle(title)
    }
    this.titleLocks.set(win, restore)
    win.webContents.on('page-title-updated', restore)
    win.webContents.on('did-finish-load', restore)
    win.webContents.on('did-navigate-in-page', restore)
  }

  /** 书名变更后刷新小说窗口标题（WORKSPACE_UPDATE_NOVEL_META 挂点）：窗口未开/已销毁 no-op */
  updateNovelWindowTitle(novelId: string, novelName: string): void {
    // 只认小说窗口映射：getWebContents 的语义是事件推送目标（无窗会话/全局会话回落列表窗），
    // 用它反查会把列表窗标题锁成书名——列表页改名恰由列表窗发起，该小说此刻无窗但有后台会话登记时
    // 列表窗标题会被反复压回书名，再也回不到「墨灵 - 小说列表」
    const win = this.novelWindows.get(novelId)
    if (!win || win.isDestroyed()) return
    this.applyTitleLock(win, `${appTitlePrefix()}${novelName}`)
  }

  /**
   * 加载渲染页（开发态 dev server / 生产态打包文件），统一挂错误兜底：
   * dev server 未就绪或打包资源缺失时经 writeLog 留痕（与 attachWindowDiagnostics 策略一致），
   * 避免主进程 unhandled rejection 且窗口停留空白页无任何日志。
   * did-fail-load 主帧失败是另一条白屏路径（loadURL/loadFile 的 promise 只覆盖发起失败）：
   * 留痕 + 原生错误框给出重载/关闭出口，窗口不停留无日志空白页
   */
  private loadRendererPage(win: BrowserWindow, label: string, hash?: string): void {
    const devUrl = process.env.ELECTRON_RENDERER_URL
    // 导航硬化（纵深防御）：渲染层只经 hash 路由做同文档切换 + reload()，无任何 window.open/外部
    // 跳转/openExternal 通道。被攻陷的渲染进程（渲染 markdown 的 XSS、恶意 provider 响应）一旦
    // 导航到外部 URL 或 window.open，新页面会继承 preload 暴露的全量 inkmind IPC 面——
    // 默认拒绝跨源导航与一切弹窗，仅放行渲染页自身来源（dev server origin / OUT_ROOT 下的 file:）。
    attachNavigationGuards(win, label, devUrl)
    const loading = devUrl
      ? win.loadURL(hash ? `${devUrl}${hash}` : devUrl)
      : win.loadFile(join(OUT_ROOT, 'renderer/index.html'), hash ? { hash } : {})
    loading.catch(err => {
      writeLog('error', 'main', `${label}加载失败: ${describeErrorDetail(err)}`)
      // ERR_ABORTED(-3) 是重载/导航交叠的正常中断（崩溃自动重载路径常见），不构成加载失败；
      // 其余失败（渲染进程在加载期间崩溃 → ERR_FAILED，did-fail-load 不会触发）必须有可见出口，
      // 否则窗口停在空白页（用户侧即「长时间白屏」）
      if ((err as NodeJS.ErrnoException | undefined)?.code === 'ERR_ABORTED') return
      this.promptLoadRecovery(win, label, describeErrorDetail(err))
    })
    // 监听去重：本方法对同一 webContents 重入时只摘掉自己上一次挂的那个监听——
    // removeAllListeners 会把其他模块（崩溃自动重载诊断等）挂的 did-fail-load 一并清掉。
    const previous = this.loadFailureListeners.get(win.webContents)
    if (previous) win.webContents.off('did-fail-load', previous)
    // 弹框闩：崩溃自动重载（attachWindowDiagnostics）后再失败、或用户「重新加载」仍失败时，
    // 上一弹框未关闭期间不再叠加新框（每窗至多一个在途错误框）——闩在 promptLoadRecovery 内统一持有
    const onDidFailLoad = (_event: Electron.Event, errorCode: number, errorDescription: string, _validatedURL: string, isMainFrame: boolean) => {
      // 子帧失败与导航中断（-3 ABORTED，重载/重定向交叠时常见）不构成页面加载失败
      if (!isMainFrame || errorCode === -3) return
      writeLog('error', 'main', `${label}页面加载失败 (code=${errorCode}): ${errorDescription}`)
      this.promptLoadRecovery(win, label, `${errorDescription} (code=${errorCode})`)
    }
    this.loadFailureListeners.set(win.webContents, onDidFailLoad)
    win.webContents.on('did-fail-load', onDidFailLoad)
  }

  /** 单例窗口复用（列表/设置/小说三处共 6 个分支共用同一语义）：存活则先还原最小化再聚焦并返回实例，
   *  否则返回 null（调用方继续走建窗路径）。最小化态不还原会让聚焦落在不可见窗口上用户无感知；
   *  守卫/还原/聚焦三件套集中在此，避免各处拷贝漂移 */
  private reuseWindow(win: BrowserWindow | null | undefined): BrowserWindow | null {
    if (!win || win.isDestroyed()) return null
    if (win.isMinimized()) win.restore()
    win.focus()
    return win
  }

  // 创建小说列表首页窗口（PAGE-001）
  async createListWindow(): Promise<BrowserWindow> {
    const reused = this.reuseWindow(this.listWindow)
    if (reused) return reused

    const saved = await loadBounds('list')

    // TOCTOU 防护（与 openNovelWindow 同模式）：await loadBounds 期间的并发调用可能已先行建窗赋值。
    // 本处到 this.listWindow = win 之间不再有 await：先恢复者同步建窗赋值，后恢复者必在此命中并聚焦，
    // 避免后完成者覆盖单例引用使先建窗口成为孤儿（其 closed 清理因引用不匹配永不生效）
    const racedList = this.reuseWindow(this.listWindow)
    if (racedList) return racedList

    const win = new BrowserWindow({
      width: saved?.width ?? C().windows.listWidth,
      height: saved?.height ?? C().windows.listHeight,
      minWidth: C().windows.minWidth,
      minHeight: C().windows.minHeight,
      // 窗口标题与渲染层路由 meta.title 同源（Chromium 把 document.title 同步为窗口标题，
      // 见 lockWindowTitle 注释）：真源 windows.titles.list
      title: `${appTitlePrefix()}${C().windows.titles.list}`,
      backgroundColor: getThemeBackgroundColor(),
      // 首帧门控（白屏治理）：ready-to-show 前保持隐藏，gateWindowDisplay 挂显示与兜底定时器
      show: false,
      icon: APP_ICON_PATH,
      webPreferences: isolatedWebPreferences('list')
    })

    restorePrimaryWindow(win, saved)
    this.attachWindowDiagnostics(win, '列表窗口')
    this.lockWindowTitle(win)
    this.gateWindowDisplay(win, '列表窗口')

    this.attachBoundsSave(win, 'list', '列表窗口')
    // 托盘收窗拦截：最小化到托盘开启时，关闭列表窗 = hide 而非 close（应用常驻托盘）
    this.attachListWindowTrayInterception(win)

    // 窗口销毁后清空引用（与 showSettingsWindow 的 closed 清理保持一致）
    win.on('closed', () => {
      if (this.listWindow === win) this.listWindow = null
      // 托盘隐藏态随窗口销毁一并清位：陈旧标志会让重建的新窗被 restoreListWindow 误判为「托盘隐藏」，
      // 在首帧门控期被提前曝光
      this.listWindowTrayHidden = false
      // 列表窗关闭即释放全局助手会话（SessionManager.dispose 经 closed 钩子落盘历史并中止在途任务）
      this.unregisterGlobalSession()
      this.notifyIfNoPrimaryWindows()
    })

    // 开发环境加载 dev server，生产环境加载打包文件（加载失败留痕见 loadRendererPage）
    this.loadRendererPage(win, '列表窗口')

    this.listWindow = win
    writeLog('info', 'main', `列表窗口已创建 (id=${win.id})`)
    return win
  }

  /** 列表窗托盘收窗拦截与隐藏态登记：close 命中即 hide（窗口存活）并置隐藏位；
   *  'show'（托盘还原/系统唤醒等任何可见路径）清位，与真实可见性保持同向 */
  private attachListWindowTrayInterception(win: BrowserWindow): void {
    attachTrayCloseInterception(win, {
      shouldIntercept: () => isTrayCloseToTray() && !isAppQuitting(),
      onHide: () => {
        this.listWindowTrayHidden = true
        writeLog('info', 'main', '列表窗口已收进系统托盘（最小化到托盘已启用）')
      },
    })
    win.on('show', () => {
      this.listWindowTrayHidden = false
    })
  }

  // 返回小说列表首页并聚焦单例窗口
  async showListWindow(): Promise<BrowserWindow> {
    const win = await this.createListWindow()
    if (win.isDestroyed()) return win
    // 托盘隐藏态：reuseWindow 只还原最小化，对隐藏窗 focus 是 no-op——
    // 不显形的话小说窗/设置窗里点「返回小说列表」会毫无反应（与托盘还原同语义）
    this.revealTrayHiddenListWindow(win)
    // 首帧门控期（隐藏中）focus 无意义且可能提前曝光空白帧：仅对已显示窗口聚焦，新窗由 reveal 负责
    if (!win.isDestroyed() && win.isVisible()) win.focus()
    return win
  }

  /** 首窗真正可见的信号（MCP 等重活等首帧交互就绪后再起）。
   *  已可见立即 true；门控期等 'show'；窗口在门控期被关闭返回 false（不再做后台引导）。 */
  whenListWindowVisible(): Promise<boolean> {
    const win = this.listWindow
    if (!win || win.isDestroyed()) return Promise.resolve(false)
    if (win.isVisible()) return Promise.resolve(true)
    return new Promise(resolve => {
      const onShown = (): void => {
        cleanup()
        resolve(true)
      }
      const onClosed = (): void => {
        cleanup()
        resolve(false)
      }
      const cleanup = (): void => {
        win.off('show', onShown)
        win.off('closed', onClosed)
      }
      win.once('show', onShown)
      win.once('closed', onClosed)
    })
  }

  /** 获取小说列表窗口的 WebContents（用于推送事件，与 getWebContents 同守卫口径：
   *  窗口 destroy 与清理之间存在窗口期，win.isDestroyed() 为 false 时 webContents 可能已销毁）；
   *  窗口不存在或已销毁时返回 null */
  getListWebContents(): Electron.WebContents | null {
    return this.listWindow && !this.listWindow.isDestroyed() && !this.listWindow.webContents.isDestroyed()
      ? this.listWindow.webContents
      : null
  }

  /** 注册全局助手会话锚点（GLOBAL_CHAT 入口惰性调用；工作空间迁移后重注册刷新 cwd）。
   *  重复注册仅更新 cwd（SessionManager 侧 getOrCreateState 已持有 state 时不覆盖，
   *  历史键与在途任务不受影响；cwd 消费点在每次 chat() 经 getNovelCwd 现取） */
  registerGlobalSession(cwd: string): void {
    this.globalSessionCwd = cwd
  }

  /** 释放全局助手会话锚点：触发小说窗口关闭钩子（SessionManager.dispose(GLOBAL_ID) 同款清理路径）。
   *  未注册时为无操作（幂等：列表窗 closed 与显式释放可能先后到达） */
  unregisterGlobalSession(): void {
    if (this.globalSessionCwd === null) return
    const globalId = C().globalAssistant.sessionId
    this.globalSessionCwd = null
    for (const handler of this.novelWindowClosedHandlers) {
      try {
        handler(globalId)
      } catch (err) {
        writeLog('error', 'main', `全局助手会话关闭回调失败: ${describeErrorDetail(err)}`)
      }
    }
    writeLog('info', 'main', '全局助手会话锚点已释放')
  }

  /** 小说记录变更广播（创建/删除/zip 导入/对话导入/失败清理）：列表窗订阅后刷新小说卡片 */
  broadcastNovelsChanged(): void {
    const webContents = this.getListWebContents()
    if (!webContents) return
    sendRendererEvent(webContents, C().ipcChannels.WORKSPACE_NOVELS_CHANGED)
  }

  /** 主题变更跨窗口广播：source 窗口（切换发起方）已本地应用，跳过；其余存活窗口推送 settings:theme-changed。
   *  两轴同载荷下发（外观 + 配色），渲染层按载荷整体覆盖本地状态——分轴下发会让另一轴停留旧值。 */
  broadcastThemeChange(payload: { variant: 'light' | 'dark'; palette: string }, source: Electron.WebContents): void {
    for (const win of [this.listWindow, this.settingsWindow, ...this.novelWindows.values()]) {
      if (!win || win.isDestroyed()) continue
      if (win.webContents === source || win.webContents.isDestroyed()) continue
      sendRendererEvent(win.webContents, C().ipcChannels.SETTINGS_THEME_CHANGED, payload)
    }
  }

  /** 渲染层配置变更跨窗口广播（选区快捷操作/代理建议/技能绑定保存成功后调用）。
   *  与 broadcastThemeChange 的差异——不排除 source 窗口：主题切换发起方已本地应用，跳过防重复；
   *  配置保存方 store 虽已本地更新，收到广播仅触发一次幂等重新加载，却让保存窗口内其它
   *  消费面板同步刷新，无需维护「发送方是否自刷新」的双口径 */
  broadcastRendererConfigChanged(payload: RendererConfigChangedPayload): void {
    let sent = 0
    for (const win of [this.listWindow, this.settingsWindow, ...this.novelWindows.values()]) {
      if (!win || win.isDestroyed() || win.webContents.isDestroyed()) continue
      sendRendererEvent(win.webContents, C().ipcChannels.SETTINGS_RENDERER_CONFIG_CHANGED, payload)
      sent++
    }
    // 留痕在唯一出口：调用方各自 console.log 会随新增保存通道双写漂移
    console.log(`[window-manager] 已广播渲染层配置变更 kind=${payload.kind} 接收窗口=${sent}`)
  }

  // 创建/聚焦设置单例窗口（PAGE-003）
  async showSettingsWindow(): Promise<BrowserWindow> {
    const reused = this.reuseWindow(this.settingsWindow)
    if (reused) return reused

    const saved = await loadBounds('settings')

    // TOCTOU 防护（与 createListWindow 同模式）：await loadBounds 期间的并发调用可能已先行建窗赋值，
    // 本处到 this.settingsWindow = win 之间不再有 await，后恢复者必在此命中并聚焦，避免孤儿窗口
    const racedSettings = this.reuseWindow(this.settingsWindow)
    if (racedSettings) return racedSettings

    const win = new BrowserWindow({
      width: saved?.width ?? C().windows.settingsWidth,
      height: saved?.height ?? C().windows.settingsHeight,
      minWidth: C().windows.minWidth,
      minHeight: C().windows.minHeight,
      // 窗口标题真源 windows.titles.settings（与列表窗标题同批入册）
      title: `${appTitlePrefix()}${C().windows.titles.settings}`,
      backgroundColor: getThemeBackgroundColor(),
      // 首帧门控（白屏治理）：与列表窗口同口径（gateWindowDisplay）
      show: false,
      icon: APP_ICON_PATH,
      webPreferences: isolatedWebPreferences('settings')
    })

    restorePrimaryWindow(win, saved)
    this.attachWindowDiagnostics(win, '设置窗口')
    this.lockWindowTitle(win)
    this.gateWindowDisplay(win, '设置窗口')

    this.attachBoundsSave(win, 'settings', '设置窗口')

    this.loadRendererPage(win, '设置窗口', `#${C().routes.settings}`)

    win.on('closed', () => {
      if (this.settingsWindow === win) this.settingsWindow = null
      this.notifyIfNoPrimaryWindows()
    })
    this.settingsWindow = win
    writeLog('info', 'main', `设置窗口已创建 (id=${win.id})`)
    return win
  }

  // 打开/聚焦小说工作空间窗口（PAGE-002，R3：重复点击聚焦已有窗口）
  async openNovelWindow(novelId: string, novelName: string, cwd: string): Promise<BrowserWindow> {
    // 同一小说不可重复打开多窗口（ADR-013 负向空间）
    const existing = this.reuseWindow(this.novelWindows.get(novelId))
    if (existing) return existing

    // 上一个窗口已 closed、版本库初始化/资源释放仍在收尾时，先等其 settle。
    // await 后重新查窗，覆盖多个并发打开请求在等待期间完成建窗的竞态。
    const closingLifecycle = this.novelWindowLifecycles.get(novelId)
    if (closingLifecycle) await (closingLifecycle.disposal ?? closingLifecycle.initialization)

    const saved = await loadBounds('novel')
    // TOCTOU 防护：await loadBounds 期间同一小说的并发打开请求（如双击触发两次 IPC）可能已先行完成注册。
    // 本处到下方 novelWindows.set 之间不再有 await：先恢复者同步建窗入 Map，后恢复者必在此命中并聚焦
    const raced = this.reuseWindow(this.novelWindows.get(novelId))
    if (raced) return raced

    const win = new BrowserWindow({
      width: saved?.width ?? C().windows.novelWidth,
      height: saved?.height ?? C().windows.novelHeight,
      minWidth: C().windows.minWidth,
      minHeight: C().windows.minHeight,
      title: `${appTitlePrefix()}${novelName}`,
      backgroundColor: getThemeBackgroundColor(),
      // 首帧门控（白屏治理）：与列表窗口同口径（gateWindowDisplay）
      show: false,
      icon: APP_ICON_PATH,
      webPreferences: isolatedWebPreferences('novel')
    })

    restorePrimaryWindow(win, saved)
    this.attachWindowDiagnostics(win, `小说窗口(${novelId})`)
    this.lockWindowTitle(win)
    // 首帧结束信号（renderer-ready / 兜底曝光 / 窗口销毁三选一，幂等）
    let markRevealed: () => void = () => {}
    const revealed = new Promise<void>(resolve => { markRevealed = resolve })
    this.gateWindowDisplay(win, `小说窗口(${novelId})`, markRevealed)

    this.attachBoundsSave(win, 'novel', `小说窗口(${novelId})`)

    // 编解码口径：hash 内 novelId 经 encodeURIComponent（'#'/'?' 等保留字不截断路由），渲染端
    // params.id 为解码值；窗口注册键（下方 novelWindows.set）保持原始 novelId——常规名两侧一致，
    // 特殊字符名的失配由 IPC 层 sender 反查兜底（ipc/workflow.ts requireNovelContext）
    this.loadRendererPage(win, `小说窗口(${novelId})`, `#${C().routes.novelPrefix}${encodeURIComponent(novelId)}`)

    this.novelWindows.set(novelId, win)
    this.novelCwds.set(novelId, cwd)
    writeLog('info', 'main', `小说窗口已创建 (novelId=${novelId}, id=${win.id})`)
    this.armNovelWatcher(novelId, cwd, win)

    // 版本库初始化纳入窗口生命周期：Promise 在 closed/迁移等待路径可观察，settle 前 cwd 资源保持存活。
    // 延后到首帧结束（revealed）再开始：冷装载要重放全量历史 + 整树安全复核（2231 条 ≈数秒主线程 I/O），
    // 与首帧门控重叠会把「进入小说工作空间」拖成长时间白屏——先让窗口可见，重活压到首帧之后
    // （同进程重复开窗命中派生条目缓存，后续装载近乎零成本）。窗口在曝光前被关闭时 revealed 也会
    // 在 reveal('closed') 中兑现，初始化总会被触发，disposal 等待不会永挂。
    const initialization = revealed
      .then(() => import('./agent/version-repository.js'))
      .then(({ getVersionRepository }) => getVersionRepository(cwd, novelId).initialize())
      .catch(error => {
        // detail 供用户对话框（保持简短消息）；日志条目带完整堆栈便于落盘定位
        const detail = describeError(error)
        writeLog('error', 'main', `小说(${novelId})版本历史初始化失败: ${describeErrorDetail(error)}`)
        if (!win.isDestroyed()) {
          void dialog.showMessageBox(win, { type: 'error', title: '版本历史不可用', message: detail })
            .catch(displayError => writeLog('warn', 'main', `小说(${novelId})版本历史错误提示失败: ${describeErrorDetail(displayError)}`))
        }
      })
    const lifecycle: NovelWindowLifecycle = { novelId, cwd, window: win, initialization }
    this.novelWindowLifecycles.set(novelId, lifecycle)

    // 统一委托 disposeNovelWindow：关窗与退出走同一条清理路径（watcher/会话/版本库/缓存），
    // 消除双路径发散；dispose 只摘本管理器挂的这一条监听，不会误摘调用方的关闭等待
    const onClosed = (): void => {
      void this.disposeNovelWindow(novelId)
    }
    this.novelClosedListeners.set(win, onClosed)
    win.on('closed', onClosed)

    return win
  }

  /** 为小说窗口建立目录树监听并登记（openNovelWindow 与 rearmNovelWatchers 共用同一实现）。
   *  目录被外部删除时 fs.watch 同步抛 ENOENT（file-ops.ts watchTree）：降级为无监听并留痕
   *  （与 loadRendererPage 的兜底策略一致）；捕获后不影响窗口存活，重挂时同样降级 */
  private armNovelWatcher(novelId: string, cwd: string, win: BrowserWindow): void {
    // 重挂前先关旧 watcher：唤醒重建路径会先命中已登记的失效句柄，不关会泄漏 OS 监听
    this.novelWatchers.get(novelId)?.close()
    try {
      this.novelWatchers.set(novelId, watchTree(cwd, (_event, relPath) => {
        // 树推送只在：webContents.isDestroyed 单独判定（与 getWebContents 同口径）：关窗瞬间变更
        // 事件先于 watcher.close() 到达时 win.isDestroyed() 仍为 false，send 抛异常会成为
        // 主进程未捕获异常
        if (!win.isDestroyed() && !win.webContents.isDestroyed()) {
          sendRendererEvent(win.webContents, C().ipcChannels.EDITOR_TREE_CHANGED, { changedPaths: [relPath] })
        }
      }))
    } catch (err) {
      writeLog('warn', 'main', `小说窗口(${novelId})文件监听创建失败，降级为无监听: ${describeErrorDetail(err)}`)
    }
  }

  /** 系统唤醒后重建全部小说窗口的目录树监听（powerMonitor 'resume' 挂点）。
   *  Windows 上 fs.watch 跨睡眠/唤醒常静默停止投递事件（watcher 句柄存活但不再回调），
   *  旧行为只能靠重开小说窗口恢复；本方法幂等重建，唤醒后文件树与自动同步免重开即续 */
  rearmNovelWatchers(): void {
    let rearmed = 0
    for (const [novelId, win] of this.novelWindows) {
      if (win.isDestroyed()) continue
      const cwd = this.novelCwds.get(novelId)
      if (!cwd) continue
      this.armNovelWatcher(novelId, cwd, win)
      rearmed++
    }
    if (rearmed > 0) writeLog('info', 'main', `系统唤醒：已重建 ${rearmed} 个小说窗口的目录树监听`)
  }

  // 获取小说窗口对应的 AgentSession cwd（全局助手会话 ID 特判回锚点登记值）
  getNovelCwd(novelId: string): string | null {
    if (novelId === C().globalAssistant.sessionId) return this.globalSessionCwd
    return this.novelCwds.get(novelId) ?? this.backgroundCwds.get(novelId)?.cwd ?? null
  }

  /** 登记无窗口会话的工作空间 cwd（按引用计数，重复登记覆盖 cwd 并累加计数）。
   *  同小说并发多个后台任务时各自持有一份登记，先结束者不得摘掉仍在运行者的登记。
   *  不注册 watcher/版本仓库——后台任务只做工作流读写，窗口能力（树推送/标题锁）不参与 */
  registerBackgroundCwd(novelId: string, cwd: string): void {
    const entry = this.backgroundCwds.get(novelId)
    if (entry) {
      entry.cwd = cwd
      entry.refs += 1
      return
    }
    this.backgroundCwds.set(novelId, { cwd, refs: 1 })
  }

  /** 释放后台登记（幂等）：计数归零才摘除登记并按需释放 cwd 键控缓存，无登记 no-op。
   *  窗口已注册同 novelId 时不触碰窗口映射。
   *  用户中途从列表页打开了同一本小说时，cwd 键控缓存的所有权已移交给窗口，此处必须跳过释放：
   *  版本仓库/字数/状态缓存被逐出则令窗口下一次操作重新读盘重建。窗口关闭时由 disposeNovelWindow 统一释放。 */
  unregisterBackgroundCwd(novelId: string): void {
    const entry = this.backgroundCwds.get(novelId)
    if (!entry) return
    entry.refs -= 1
    if (entry.refs > 0) return
    this.backgroundCwds.delete(novelId)
    if (this.novelWindows.has(novelId)) return
    // 已关闭窗口的版本库初始化可能仍在写 cwd。disposal 已等待 initialization 并会重新检查
    // backgroundCwds；此分支只登记“最后一个后台引用已结束”，实际释放统一由该 disposal 收口。
    if (this.novelWindowLifecycles.get(novelId)?.disposal) return
    this.releaseCwdScopedCaches(novelId, entry.cwd)
  }

  /** 该小说是否有无窗后台会话在途（跨书委派 / 工作流引擎的 backgroundCwd 登记）：
   *  删除守卫的判据之一——后台会话不受关窗影响，删盘后会继续写已删目录 */
  hasBackgroundCwd(novelId: string): boolean {
    return this.backgroundCwds.has(novelId)
  }

  /** 存活小说窗口的 novelId 清单（恢复出厂设置的关窗循环用）：只认窗口注册表——
   *  仅后台 cwd 登记的会话（列表页导入/委派）没有可关闭的窗口，不得回落去关列表窗 */
  listNovelWindowIds(): string[] {
    return [...this.novelWindows.entries()]
      .filter(([, win]) => !win.isDestroyed())
      .map(([novelId]) => novelId)
  }

  /** 关闭小说窗口（幂等）：返回被关闭的窗口实例（未注册/已销毁返回 null）。
   *  调用方（迁移/删书搬目录前的关窗兜底）需以返回值经 waitForWindowClosed 等待 closed——
   *  close() 异步完成，不等待即搬目录会与窗口 teardown 写入竞态 */
  closeNovelWindow(novelId: string): BrowserWindow | null {
    const win = this.novelWindows.get(novelId)
    if (win && !win.isDestroyed()) {
      win.close()
      return win
    }
    return null
  }

  /** 等待窗口真正关闭（'closed' 事件），超时后 resolve（返回的 Promise 在调用时同步挂监听，
   *  调用方先取 Promise 再触发 win.close()/win.destroy()，两种关闭语义均由调用方保留）。
   *  删除/迁移小说目录前调用（settings WORKSPACE_MIGRATE 与 workspace DELETE_NOVEL 共用），
   *  避免残留窗口的自动保存把已删/已迁目录复活成半截孤儿；close 尊重渲染层 beforeunload 的
   *  未保存确认，用户取消则窗口保持打开：调用方超时后据 win.isDestroyed() 判定是否中止 */
  waitForWindowClosed(win: BrowserWindow, timeoutMs: number): Promise<void> {
    if (win.isDestroyed()) return this.windowDisposals.get(win) ?? Promise.resolve()
    const closed = new Promise<void>(resolve => {
      // beforeunload 第一次拦截时仍可能保存后放行。只在目标窗口明确取消后立即结束等待。
      const channel = C().ipcChannels.WINDOW_CLOSE_CANCELLED
      const finish = (): void => {
        clearTimeout(timer)
        win.removeListener('closed', finish)
        ipcMain.removeListener(channel, onCancel)
        resolve()
      }
      const onCancel = (event: Electron.IpcMainEvent): void => {
        if (!win.isDestroyed() && event.sender === win.webContents) finish()
      }
      const timer = setTimeout(finish, timeoutMs)
      ipcMain.on(channel, onCancel)
      win.once('closed', finish)
    })
    // closed 只表示 Chromium 窗口销毁；版本库初始化与 cwd 资源释放由 disposeNovelWindow 另收口。
    // 删除/迁移在 closed 后继续等待 disposal，确保搬目录前旧初始化已 settle。
    return closed.then(async () => {
      // 取消或超时后窗口仍存活；此时不等待 disposal，调用方据存活状态中止搬移。
      if (!win.isDestroyed()) return
      await this.windowDisposals.get(win)
    })
  }

  /**
   * 关闭全部小说窗口并等待 closed（恢复出厂设置 / 工作空间迁移的前置）。
   *
   * 串行关闭（多个未保存确认框不叠置）；close 尊重渲染层 beforeunload，
   * 用户取消即窗口存活 → 抛中文原因中止后续清盘（不清一半的工作空间）。
   * 只含真实小说窗口，不会把「仅有后台 cwd 登记」的会话回落成关闭列表窗。
   */
  async closeAllNovelWindows(timeoutMs: number): Promise<void> {
    for (const novelId of this.listNovelWindowIds()) {
      const win = this.closeNovelWindow(novelId)
      if (!win || win.isDestroyed()) continue
      await this.waitForWindowClosed(win, timeoutMs)
      if (!win.isDestroyed()) throw new Error(C().factoryReset.ui.closeWindowFailed)
    }
  }

  hasEditableWindows(): boolean {
    return this.listNovelWindowIds().length > 0 || (!!this.settingsWindow && !this.settingsWindow.isDestroyed())
  }

  /** 设置也有独立的未保存确认。超时只会取消退出，不强制销毁任何仍然存活的窗口。 */
  async closeEditableWindows(timeoutMs: number): Promise<void> {
    await this.closeAllNovelWindows(timeoutMs)
    const win = this.settingsWindow
    if (!win || win.isDestroyed()) return
    win.close()
    await this.waitForWindowClosed(win, timeoutMs)
  }

  // 通过 webContents 获取对应小说 ID
  getNovelIdByWebContents(webContents: Electron.WebContents): string | null {
    for (const [novelId, win] of this.novelWindows) {
      // isDestroyed 守卫与 getWebContents 对齐：destroy 与 Map 清理之间的窗口内访问 webContents 会抛「Object has been destroyed」
      if (!win.isDestroyed() && win.webContents === webContents) return novelId
    }
    return null
  }


  // 通过 IPC 事件获取对应小说工作空间 cwd
  getNovelCwdByEvent(event: Electron.IpcMainInvokeEvent): string | null {
    const novelId = this.getNovelIdByWebContents(event.sender)
    if (!novelId) return null
    return this.getNovelCwd(novelId)
  }

  isKnownRenderer(sender: Electron.WebContents): boolean {
    return [this.listWindow, this.settingsWindow, ...this.novelWindows.values()]
      .some(win => !!win && !win.isDestroyed() && !win.webContents.isDestroyed() && win.webContents === sender)
  }

  /**
   * 获取「对话宿主面」的 WebContents（问答卡、确认卡等对话交互事件的投递目标）。
   *
   * 与 getWebContents 的区别是两个语义：getWebContents 回答「谁在看着这本书的文件」
   * （窗口优先，无窗后台会话回落列表窗），本方法回答「谁在看着这段对话」。
   * 跨书委派会话（global-delegate）两者答案不同：文件域是目标小说，对话面是列表窗的
   * 全局助手面板。按文件域路由会把列表窗发起的提问投到小说窗口，对话被劈成两半。
   *
   * hostSurface='list' → 恒定列表窗；'novel' → 该小说窗口，无窗时回落列表窗（与文件面同口径）
   */
  getConversationHostWebContents(novelId: string, hostSurface: 'list' | 'novel'): Electron.WebContents | null {
    if (hostSurface === 'list') return this.getListWebContents()
    return this.getWebContents(novelId)
  }

  // 获取小说窗口的 WebContents（用于推送文件/树等文件面事件）。
  // webContents.isDestroyed 单独判定：窗口 destroy 与 Map 清理之间存在窗口期，
  // 期间 win.isDestroyed() 仍为 false 而访问已销毁 webContents 会抛「Object has been destroyed」
  getWebContents(novelId: string): Electron.WebContents | null {
    // 全局助手会话的事件（AGENT_* 流式转发与确认卡推送）投递到列表窗
    if (novelId === C().globalAssistant.sessionId) return this.getListWebContents()
    const win = this.novelWindows.get(novelId)
    if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) {
      return win.webContents
    }
    // 无窗后台会话（列表页发起的导入工作流）：事件回列表窗，导入任务卡实时呈现进度；
    // 窗口已登记的同小说优先走窗口（用户中途开窗后进度迁移到小说窗）
    if (this.backgroundCwds.has(novelId)) return this.getListWebContents()
    return null
  }

  // 窗口关闭时释放资源（ADR-013）。同步摘除窗口所有权并中止会话；版本库初始化 settle 后
  // 异步释放 cwd 资源，删除/迁移经 waitForWindowClosed 等待该 Promise。
  disposeNovelWindow(novelId: string): Promise<void> {
    const lifecycle = this.novelWindowLifecycles.get(novelId)
    if (lifecycle?.disposal) return lifecycle.disposal
    const win = this.novelWindows.get(novelId)
    // 只摘本管理器挂的 'closed' 监听（对照 dispose()）：外部单独调用本方法后窗口再触发 closed
    // 不会重复清理；waitForWindowClosed 等调用方的监听必须原样保留，否则删除/迁移会白等到超时
    if (win) {
      const onClosed = this.novelClosedListeners.get(win)
      if (onClosed) win.removeListener('closed', onClosed)
      this.novelClosedListeners.delete(win)
    }
    // 异常隔离：任一 handler 抛错不得中断循环，否则其后的 watcher 关闭与三个 Map 清理被跳过（文件监听器泄漏）
    for (const handler of this.novelWindowClosedHandlers) {
      try {
        handler(novelId)
      } catch (err) {
        writeLog('error', 'main', `小说窗口(${novelId})关闭回调失败: ${describeErrorDetail(err)}`)
      }
    }
    try {
      this.novelWatchers.get(novelId)?.close()
    } catch (error) {
      writeLog('error', 'main', `小说窗口(${novelId})watcher 关闭失败: ${describeErrorDetail(error)}`)
    }
    const cwd = this.novelCwds.get(novelId)
    this.novelWatchers.delete(novelId)
    this.novelWindows.delete(novelId)
    this.novelCwds.delete(novelId)
    this.notifyIfNoPrimaryWindows()

    const initialization = lifecycle?.initialization ?? Promise.resolve()
    const disposal = initialization
      .then(() => {
        // 后台任务与窗口共享 cwd 资源。关闭最后一个所有者后才释放；等待期间出现新窗口时由新窗口接管。
        if (cwd && !this.novelWindows.has(novelId) && !this.backgroundCwds.has(novelId)) {
          this.releaseCwdScopedCaches(novelId, cwd)
          writeLog('info', 'main', `小说窗口(${novelId})版本初始化已收口，cwd 资源已释放`)
        } else if (this.backgroundCwds.has(novelId)) {
          writeLog('info', 'main', `小说窗口(${novelId})关闭，后台 cwd 仍被引用，资源延后释放`)
        }
      })
      .catch((error: unknown) => {
        // initialization 已自身记录；此处覆盖资源释放异常，保证迁移等待不会永久 reject。
        writeLog('error', 'main', `小说窗口(${novelId})异步资源释放失败: ${describeErrorDetail(error)}`)
      })
      .finally(() => {
        if (this.novelWindowLifecycles.get(novelId) === lifecycle) this.novelWindowLifecycles.delete(novelId)
      })
    if (lifecycle) lifecycle.disposal = disposal
    if (win) this.windowDisposals.set(win, disposal)
    return disposal
  }

  /** 释放按 cwd 键控的主进程缓存（关窗与后台登记释放两条路径共用）。
   *  这些缓存的键都是小说工作目录，而生命周期终点有两处：小说窗口关闭、后台无窗会话结束
   *  （列表页导入 / 后台工作流的 COMPLETE 转发）。此前只有关窗路径释放，后台路径创建的条目
   *  没有可挂的事件，永驻内存——其中版本仓库（isomorphic-git 对象库元数据）是每本小说最重的项。 */
  private releaseCwdScopedCaches(novelId: string, cwd: string): void {
    const releases: Array<[string, () => void]> = [
      // 版本仓库登记表是轻量模块：从未用过版本历史时这里只是空删，不会为一次释放加载 git 栈
      ['version-repository', () => releaseVersionRepository(cwd, novelId)],
      ['word-count-cache', () => evictWordCountCache(cwd)],
      ['status-store-cache', () => evictStatusStoreCache(cwd)],
    ]
    for (const [name, release] of releases) {
      try {
        release()
      } catch (error) {
        // 各资源独立释放：前一项失败不得跳过后续缓存清理。
        writeLog('error', 'main', `小说(${novelId}) ${name} 释放失败: ${describeErrorDetail(error)}`)
      }
    }
  }

  dispose(): void {
    // destroy() 不触发 'close'（Electron 契约：仅发 closed）：退出释放窗口前先补一次 bounds 保存，
    // 否则菜单 Quit 路径的窗口位置尺寸不落盘、下次启动恢复陈旧值。
    // bounds 必须在 destroy 前同步捕获；按类别分键落盘（window-bounds 为同步读改写，无并发写问题）
    const pendingBounds: Array<{ category: WindowCategory; bounds: WindowBounds }> = []
    if (this.listWindow && !this.listWindow.isDestroyed()) pendingBounds.push({ category: 'list', bounds: captureBounds(this.listWindow) })
    if (this.settingsWindow && !this.settingsWindow.isDestroyed()) pendingBounds.push({ category: 'settings', bounds: captureBounds(this.settingsWindow) })
    // 多个小说窗口共用 'novel' 类别：取任一存活窗口的 bounds（实现取 novelWindows 中最早登记、即最早打开的存活窗口）
    for (const win of this.novelWindows.values()) {
      if (!win.isDestroyed()) { pendingBounds.push({ category: 'novel', bounds: captureBounds(win) }); break }
    }
    for (const entry of pendingBounds) {
      try {
        saveBounds(entry.category, entry.bounds)
      } catch (err) {
        writeLog('warn', 'main', `退出补存 ${entry.category} bounds 失败: ${describeErrorDetail(err)}`)
      }
    }
    this.listWindow?.destroy()
    this.settingsWindow?.destroy()
    // 收集 ID 再遍历，避免 'closed' 事件回调中修改 Map 导致的并发修改问题。
    // 先移除 'closed' 监听器再销毁窗口，防止 disposeNovelWindow 与 closed 回调重复清理。
    const novelIds = [...this.novelWindows.keys()]
    for (const novelId of novelIds) {
      const win = this.novelWindows.get(novelId)
      if (win && !win.isDestroyed()) {
        const onClosed = this.novelClosedListeners.get(win)
        if (onClosed) win.removeListener('closed', onClosed)
        this.novelClosedListeners.delete(win)
        win.destroy()
      }
      void this.disposeNovelWindow(novelId)
    }
    this.notifyIfNoPrimaryWindows()
    writeLog('info', 'main', `窗口管理器已释放全部窗口（小说窗口 ${novelIds.length} 个）`)
  }
}