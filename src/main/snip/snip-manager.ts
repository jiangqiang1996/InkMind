// 截图贴图主进程编排：抓屏 → 全屏选择层 → 裁剪 + 复制剪贴板 → 全局置顶贴图窗口。
//
// 关键纪律：
// - 抓屏前先隐藏已有贴图（等一个合成器窗口），截图里不会出现贴图自己；选择层收口后恢复。
// - 贴图窗口是独立 BrowserWindow（alwaysOnTop + skipTaskbar），不随标签切换/主窗口操作消失；
//   应用退出或（Windows/Linux）最后一个主窗口关闭时统一销毁，不做跨进程持久化。
// - 选择层与贴图页共用同一套隔离 webPreferences 与导航硬化（window-manager 导出），不另立窗口安全口径。

import {
  app,
  BrowserWindow,
  ClipboardItem,
  clipboard,
  dialog,
  globalShortcut,
  screen,
  type BrowserWindowConstructorOptions,
  type Display,
  type NativeImage,
  type WebContents,
} from 'electron'
import { join } from 'node:path'
import { C } from '../../shared/app-config.js'
import type { SnipActionResult, SnipRect, SnipSessionInfo, SnipStartResult, SnipViewport } from '../../shared/types/snip.js'
import {
  clampPinPosition,
  initialSelectionRect,
  sanitizeSelectionRect,
  toPixelRect,
} from '../../shared/snip-geometry.js'
import { writeLog } from '../logger.js'
import { describeErrorDetail } from '../../shared/error-text.js'
import { OUT_ROOT, attachNavigationGuards, isolatedWebPreferences } from '../window-manager.js'
import { captureDisplay, SnipCaptureError } from './capture.js'
import { PinRegistry, type PinEntry } from './pin-registry.js'
import { savePinPng, showPinMenu } from './pin-menu.js'

export interface SnipWindowHost {
  showListWindow(): Promise<unknown>
  onAllPrimaryWindowsClosed(handler: () => void): () => void
}

interface SnipSession {
  display: Display
  overlay: BrowserWindow
  image: NativeImage
  /** 选择层内容区（全局 DIP）：既是预览视口，也是贴图落点原点 */
  content: SnipRect
  viewport: SnipViewport
  initialRect: SnipRect
  phase: 'selecting' | 'confirming'
  pinsHidden: boolean
  readyTimer: ReturnType<typeof setTimeout> | null
}

function delay(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function windowTypeOption(platform: NodeJS.Platform): Pick<BrowserWindowConstructorOptions, 'type'> {
  // Windows/Linux 用 toolbar 避开任务栏与 Alt+Tab；macOS 由 alwaysOnTop + 全空间可见承担。
  return platform === 'win32' || platform === 'linux' ? { type: 'toolbar' } : {}
}

function applyTopLevel(win: BrowserWindow, platform: NodeJS.Platform): void {
  win.setAlwaysOnTop(true)
  if (platform === 'darwin') {
    win.setAlwaysOnTop(true, 'screen-saver')
    win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true })
  }
}

/** 加载轻量辅助页（snip.html / pin.html）：开发态 dev server，生产态 out/renderer。
 *  这类窗口（全屏选择层 / 透明贴图）对渲染进程启动最敏感，首载偶发因渲染进程启动即崩溃而
 *  ERR_FAILED（打包态实测日志：snip.html/pin.html 均出现过 ERR_FAILED -2，用户侧表现为
 *  「截图失败 无法截取屏幕」）。一次性窗口不吃窗口级崩溃重载预算，这里自带一次重试覆盖瞬时故障；
 *  两次都失败才回调 onFailure（调用方据此收口会话并给出准确文案，而不是笼统的抓屏失败）。 */
function loadAuxPage(
  win: BrowserWindow,
  label: string,
  page: string,
  onFailure: (detail: string) => void,
): void {
  const devUrl = process.env.ELECTRON_RENDERER_URL
  attachNavigationGuards(win, label, devUrl)
  const load = (): Promise<void> => (devUrl
    ? win.loadURL(`${devUrl.replace(/\/+$/, '')}/${page}`)
    : win.loadFile(join(OUT_ROOT, 'renderer', page)))
  void (async () => {
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      try {
        await load()
        return
      } catch (err) {
        // 窗口已销毁（用户取消/退出）不是加载失败
        if (win.isDestroyed()) return
        const detail = describeErrorDetail(err)
        writeLog('error', 'main', `${label}加载失败${attempt < 2 ? '，重试一次' : ''}: ${detail}`)
        if (attempt === 2) onFailure(detail)
      }
    }
  })()
}

function createOverlayWindow(display: Display, platform: NodeJS.Platform): BrowserWindow {
  const win = new BrowserWindow({
    x: display.bounds.x,
    y: display.bounds.y,
    width: display.bounds.width,
    height: display.bounds.height,
    title: C().snip.ui.overlayTitle,
    frame: false,
    show: false,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    hasShadow: false,
    ...windowTypeOption(platform),
    webPreferences: isolatedWebPreferences('snip'),
  })
  applyTopLevel(win, platform)
  return win
}

function createPinWindow(bounds: SnipRect, platform: NodeJS.Platform): BrowserWindow {
  const win = new BrowserWindow({
    x: Math.round(bounds.x),
    y: Math.round(bounds.y),
    width: Math.max(1, Math.round(bounds.width)),
    height: Math.max(1, Math.round(bounds.height)),
    title: C().snip.ui.pinWindowTitle,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    show: false,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    hasShadow: false,
    focusable: true,
    roundedCorners: false,
    ...windowTypeOption(platform),
    webPreferences: isolatedWebPreferences('pin'),
  })
  applyTopLevel(win, platform)
  return win
}

export class SnipManager {
  private readonly pins = new PinRegistry()
  private session: SnipSession | null = null
  private starting = false
  private disposed = false
  private installed = false
  private hotkeyRegistered = false
  private hotkeyAccelerator = ''
  private hotkeyBusy = false
  private unsubscribePrimary: (() => void) | null = null
  private willQuitHandler: (() => void) | null = null
  private readonly pinReadyTimers = new Map<string, ReturnType<typeof setTimeout>>()

  constructor(
    private readonly windows: SnipWindowHost,
    private readonly platform: NodeJS.Platform = process.platform,
    private readonly shortcut: string = C().snip.shortcut,
  ) {}

  /** 引导期安装：全局快捷键 + 主窗口全关钩子 + 退出清理。幂等。 */
  install(): void {
    if (this.installed || this.disposed) return
    this.installed = true
    this.unsubscribePrimary = this.windows.onAllPrimaryWindowsClosed(() => {
      if (this.platform !== 'darwin') this.closeForAppExit()
    })
    this.willQuitHandler = () => this.unregisterHotkey()
    app.on('will-quit', this.willQuitHandler)
    this.registerHotkey()
    writeLog('info', 'main', `截图贴图已安装（快捷键=${this.hotkeyAccelerator || '未配置'}，注册=${this.hotkeyRegistered ? '成功' : '失败/跳过'}）`)
  }

  /** 应用退出（before-quit 清理链）：销毁选择层与全部贴图，注销快捷键。幂等。 */
  shutdown(): void {
    if (this.disposed) return
    this.disposed = true
    this.closeForAppExit()
    this.unregisterHotkey()
    if (this.willQuitHandler) {
      app.removeListener('will-quit', this.willQuitHandler)
      this.willQuitHandler = null
    }
    this.unsubscribePrimary?.()
    this.unsubscribePrimary = null
    this.installed = false
    writeLog('info', 'main', '截图贴图已卸载')
  }

  /** 右上角按钮 / snip:start：开始一次选区会话。重复触发静默忽略。 */
  async startCapture(): Promise<SnipStartResult> {
    if (this.disposed || this.starting || this.session) return { started: false }
    this.starting = true
    let hiddenCount = 0
    try {
      const cursor = screen.getCursorScreenPoint()
      const display = screen.getDisplayNearestPoint(cursor)
      hiddenCount = this.pins.hideAll()
      if (hiddenCount > 0) await delay(C().snip.capture.pinHideDelayMs)
      const image = await captureDisplay(display)
      if (this.disposed) {
        if (hiddenCount > 0) this.pins.restoreAll()
        return { started: false }
      }
      const overlay = createOverlayWindow(display, this.platform)
      const content = overlay.getContentBounds()
      const viewport = { width: content.width, height: content.height }
      const initialRect = initialSelectionRect(
        { x: cursor.x - content.x, y: cursor.y - content.y },
        viewport,
        C().snip.overlay.initialWidthRatio,
        C().snip.overlay.initialHeightRatio,
        C().snip.overlay.minSelectionPx,
      )
      const session: SnipSession = {
        display,
        overlay,
        image,
        content,
        viewport,
        initialRect,
        phase: 'selecting',
        pinsHidden: hiddenCount > 0,
        readyTimer: null,
      }
      this.session = session
      overlay.once('closed', () => this.handleOverlayClosed(overlay))
      // 选择层渲染进程崩溃：全屏置顶窗口会变成一个无法交互的空白幕布（Esc/拖选全在渲染层），
      // 必须立刻收口会话并提示，不能留用户面对死窗口
      overlay.webContents.on('render-process-gone', () => {
        if (this.session?.overlay !== overlay) return
        writeLog('error', 'main', '截图选择层渲染进程退出，已取消本次截图')
        this.finishSession()
        this.reportCaptureFailure(C().snip.ui.captureFailedTitle, C().snip.ui.overlayLoadFailedBody)
      })
      loadAuxPage(overlay, '截图选择层', 'snip.html', () => {
        if (this.session?.overlay !== overlay) return
        this.finishSession()
        this.reportCaptureFailure(C().snip.ui.captureFailedTitle, C().snip.ui.overlayLoadFailedBody)
      })
      session.readyTimer = setTimeout(() => {
        if (this.session?.overlay !== overlay) return
        writeLog('warn', 'main', '截图选择层就绪超时，已取消本次截图')
        this.finishSession()
        this.reportCaptureFailure(C().snip.ui.captureFailedTitle, C().snip.ui.overlayLoadFailedBody)
      }, C().snip.capture.overlayReadyTimeoutMs)
      return { started: true }
    } catch (err) {
      if (this.session) this.finishSession()
      else if (hiddenCount > 0) this.pins.restoreAll()
      this.reportCaptureError(err)
      return { started: false, reason: this.captureFailureBody(err) }
    } finally {
      this.starting = false
    }
  }

  /** 选择层页面首帧就绪：显示并聚焦窗口，开始接收鼠标/键盘。 */
  readyOverlay(sender: WebContents): SnipActionResult {
    const session = this.requireSession(sender)
    if (session.readyTimer) {
      clearTimeout(session.readyTimer)
      session.readyTimer = null
    }
    if (!session.overlay.isDestroyed()) {
      applyTopLevel(session.overlay, this.platform)
      session.overlay.show()
      session.overlay.focus()
    }
    return { success: true }
  }

  getSession(sender: WebContents): SnipSessionInfo {
    const session = this.requireSession(sender)
    return {
      image: session.image.toDataURL(),
      viewport: session.viewport,
      initialRect: session.initialRect,
    }
  }

  async confirmSelection(sender: WebContents, request: SnipRect): Promise<SnipActionResult> {
    const session = this.requireSession(sender)
    if (session.phase !== 'selecting') return { success: false, reason: C().snip.ui.selectionTooSmall }
    const rect = sanitizeSelectionRect(request, session.viewport, C().snip.overlay.minSelectionPx)
    if (!rect) return { success: false, reason: C().snip.ui.selectionTooSmall }
    session.phase = 'confirming'
    try {
      const pixelRect = toPixelRect(rect, session.viewport, session.image.getSize())
      if (pixelRect.width < 1 || pixelRect.height < 1) throw new Error('empty crop rect')
      const cropped = session.image.crop(pixelRect)
      if (cropped.isEmpty()) throw new Error('empty cropped image')
      const png = cropped.toPNG()
      if (png.length === 0) throw new Error('empty png buffer')
      // Electron 44 的 clipboard 走 W3C 形状：ClipboardItem + Blob，同步 writeImage 已退役。
      try {
        const bytes = new Uint8Array(png.length)
        bytes.set(png)
        await clipboard.write([new ClipboardItem({ 'image/png': new Blob([bytes], { type: 'image/png' }) })])
      } catch (err) {
        writeLog('warn', 'main', `贴图复制到剪贴板失败: ${describeErrorDetail(err)}`)
      }
      // 剪贴板写入在途期间用户已取消/选区窗被关闭：不得再凭旧会话创建贴图
      if (this.session !== session || session.overlay.isDestroyed()) {
        return { success: false, reason: C().snip.ui.sessionUnavailable }
      }
      const bounds: SnipRect = {
        x: Math.round(session.content.x + rect.x),
        y: Math.round(session.content.y + rect.y),
        width: Math.max(1, Math.round(rect.width)),
        height: Math.max(1, Math.round(rect.height)),
      }
      const win = createPinWindow(bounds, this.platform)
      const entry = this.pins.add(win, png)
      win.once('closed', () => {
        this.clearPinTimer(entry.id)
        this.pins.remove(entry.id)
      })
      this.armPinReady(entry)
      // 贴图渲染进程崩溃：窗口还活着但内容永远空白，直接收起并给出可执行提示
      win.webContents.on('render-process-gone', () => {
        if (!this.pins.get(entry.id)) return
        writeLog('error', 'main', `贴图渲染进程退出 ${entry.id}，已收起`)
        this.closePinById(entry.id, 'renderer-gone')
        this.reportCaptureFailure(C().snip.ui.pinLoadFailed, C().snip.ui.pinLoadFailedBody)
      })
      loadAuxPage(win, '贴图', 'pin.html', detail => {
        if (!this.pins.get(entry.id)) return
        writeLog('error', 'main', `贴图加载失败已收起 ${entry.id}: ${detail}`)
        this.closePinById(entry.id, 'load-failed')
        this.reportCaptureFailure(C().snip.ui.pinLoadFailed, C().snip.ui.pinLoadFailedBody)
      })
      writeLog('info', 'main', `贴图已创建 ${entry.id} bounds=${bounds.x},${bounds.y} ${bounds.width}x${bounds.height}`)
      this.finishSession()
      return { success: true }
    } catch (err) {
      if (this.session === session) session.phase = 'selecting'
      writeLog('error', 'main', `确认截图选区失败: ${describeErrorDetail(err)}`)
      return { success: false, reason: C().snip.ui.captureFailedBody }
    }
  }

  cancelSelection(sender: WebContents): SnipActionResult {
    this.requireSession(sender)
    this.finishSession()
    return { success: true }
  }

  getPinState(sender: WebContents): { image: string } {
    const entry = this.requirePin(sender)
    return { image: `data:image/png;base64,${entry.png.toString('base64')}` }
  }

  readyPin(sender: WebContents): SnipActionResult {
    const entry = this.requirePin(sender)
    this.clearPinTimer(entry.id)
    if (!entry.win.isDestroyed()) {
      applyTopLevel(entry.win as unknown as BrowserWindow, this.platform)
      entry.win.showInactive()
      entry.win.moveTop()
    }
    writeLog('info', 'main', `贴图已显示 ${entry.id}`)
    return { success: true }
  }

  focusPin(sender: WebContents): SnipActionResult {
    const entry = this.requirePin(sender)
    if (!entry.win.isDestroyed() && entry.win.isVisible()) {
      entry.win.focus()
      entry.win.moveTop()
    }
    return { success: true }
  }

  movePin(sender: WebContents, x: number, y: number): SnipActionResult {
    const entry = this.requirePin(sender)
    if (entry.win.isDestroyed()) return { success: false, reason: C().snip.ui.sessionUnavailable }
    const bounds = entry.win.getBounds()
    const displays = screen.getAllDisplays().map(item => ({
      x: item.bounds.x,
      y: item.bounds.y,
      width: item.bounds.width,
      height: item.bounds.height,
    }))
    const target = clampPinPosition(x, y, bounds.width, bounds.height, displays, C().snip.pin.minVisiblePx)
    entry.win.setPosition(target.x, target.y)
    return { success: true }
  }

  showPinMenu(sender: WebContents): SnipActionResult {
    const entry = this.requirePin(sender)
    const ui = C().snip.ui
    showPinMenu(entry.win as unknown as BrowserWindow, { save: ui.pinMenuSave, close: ui.pinMenuClose }, {
      save: () => {
        if (entry.saving) return
        entry.saving = true
        void savePinPng(entry.win as unknown as BrowserWindow, entry.png)
          .then(path => {
            if (path) writeLog('info', 'main', `贴图另存完成 ${entry.id}: ${path}`)
          })
          .catch(err => this.reportPinSaveError(entry, err))
          .finally(() => { entry.saving = false })
      },
      close: () => this.closePinById(entry.id, 'menu'),
    })
    return { success: true }
  }

  closePin(sender: WebContents): SnipActionResult {
    const entry = this.requirePin(sender)
    this.closePinById(entry.id, 'page')
    return { success: true }
  }

  closeAllPins(): void {
    for (const entry of this.pins.list()) this.clearPinTimer(entry.id)
    this.pins.closeAll()
  }

  private requireSession(sender: WebContents): SnipSession {
    const session = this.session
    if (!session || session.overlay.isDestroyed() || session.overlay.webContents !== sender) {
      throw new Error(C().snip.ui.sessionUnavailable)
    }
    return session
  }

  private requirePin(sender: WebContents): PinEntry {
    const entry = this.pins.getByWebContents(sender)
    if (!entry) throw new Error(C().snip.ui.sessionUnavailable)
    return entry
  }

  /** 正常收口（取消/确认）：销毁选择层并恢复抓屏前隐藏的旧贴图；新贴图不在隐藏清单里，保持待显示。 */
  private finishSession(): void {
    const session = this.session
    if (!session) return
    this.discardSession()
    if (session.pinsHidden) this.pins.restoreAll()
    writeLog('info', 'main', '截图选择会话已收口')
  }

  /** 不恢复贴图（应用退出/最后主窗口关闭）：调用方随后统一销毁贴图 */
  private discardSession(): void {
    const session = this.session
    if (!session) return
    this.session = null
    if (session.readyTimer) {
      clearTimeout(session.readyTimer)
      session.readyTimer = null
    }
    if (!session.overlay.isDestroyed()) session.overlay.destroy()
  }

  private handleOverlayClosed(win: BrowserWindow): void {
    const session = this.session
    if (!session || session.overlay !== win) return
    this.session = null
    if (session.readyTimer) {
      clearTimeout(session.readyTimer)
      session.readyTimer = null
    }
    if (session.pinsHidden) this.pins.restoreAll()
    writeLog('info', 'main', '截图选择层已关闭')
  }

  private armPinReady(entry: PinEntry): void {
    const timer = setTimeout(() => {
      this.pinReadyTimers.delete(entry.id)
      if (!this.pins.get(entry.id) || entry.win.isDestroyed()) return
      writeLog('warn', 'main', `贴图页面上屏超时 ${entry.id}`)
      this.closePinById(entry.id, 'timeout')
      this.reportCaptureFailure(C().snip.ui.pinLoadFailed, C().snip.ui.pinLoadFailedBody)
    }, C().snip.capture.pinReadyTimeoutMs)
    this.pinReadyTimers.set(entry.id, timer)
  }

  private clearPinTimer(id: string): void {
    const timer = this.pinReadyTimers.get(id)
    if (!timer) return
    clearTimeout(timer)
    this.pinReadyTimers.delete(id)
  }

  private closePinById(id: string, reason = 'command'): void {
    const entry = this.pins.get(id)
    if (!entry) return
    this.clearPinTimer(id)
    this.pins.remove(id)
    if (!entry.win.isDestroyed()) entry.win.destroy()
    writeLog('info', 'main', `贴图已关闭 ${id}（${reason}）`)
  }

  private closeForAppExit(): void {
    this.discardSession()
    this.closeAllPins()
  }

  private registerHotkey(): void {
    if (this.hotkeyRegistered) return
    const accelerator = this.shortcut.trim()
    this.hotkeyAccelerator = accelerator
    if (!accelerator) {
      writeLog('info', 'main', '截图快捷键为空，已跳过全局注册（右上角按钮仍可用）')
      return
    }
    try {
      const registered = globalShortcut.register(accelerator, () => {
        void this.handleHotkey()
      })
      this.hotkeyRegistered = registered
      if (!registered) {
        writeLog('warn', 'main', `截图快捷键注册失败（可能被其他软件占用）: ${accelerator}`)
      }
    } catch (err) {
      this.hotkeyRegistered = false
      writeLog('warn', 'main', `截图快捷键注册异常: ${accelerator} - ${describeErrorDetail(err)}`)
    }
  }

  private unregisterHotkey(): void {
    if (!this.hotkeyRegistered) return
    try {
      globalShortcut.unregister(this.hotkeyAccelerator)
    } catch (err) {
      writeLog('warn', 'main', `截图快捷键注销失败: ${describeErrorDetail(err)}`)
    }
    this.hotkeyRegistered = false
  }

  private async handleHotkey(): Promise<void> {
    if (this.disposed || this.hotkeyBusy) return
    this.hotkeyBusy = true
    try {
      await this.startCapture()
    } catch (err) {
      writeLog('warn', 'main', `截图快捷键触发被拒绝: ${describeErrorDetail(err)}`)
      await this.windows.showListWindow().catch(showErr => {
        writeLog('warn', 'main', `截图提示置前失败: ${describeErrorDetail(showErr)}`)
      })
    } finally {
      this.hotkeyBusy = false
    }
  }

  private captureFailureBody(err: unknown): string {
    if (err instanceof SnipCaptureError) {
      if (err.failure === 'permission') return C().snip.ui.screenPermissionBody
      if (err.failure === 'no-source') return C().snip.ui.noDisplaySource
    }
    return C().snip.ui.captureFailedBody
  }

  private reportCaptureError(err: unknown): void {
    const title = err instanceof SnipCaptureError && err.failure === 'permission'
      ? C().snip.ui.screenPermissionTitle
      : C().snip.ui.captureFailedTitle
    writeLog('error', 'main', `截图失败: ${describeErrorDetail(err)}`)
    this.reportCaptureFailure(title, this.captureFailureBody(err))
  }

  private reportCaptureFailure(title: string, body: string): void {
    if (this.disposed) return
    void dialog.showMessageBox({ type: 'error', title, message: body }).catch(err => {
      writeLog('warn', 'main', `截图失败提示框异常: ${describeErrorDetail(err)}`)
    })
  }

  private reportPinSaveError(entry: PinEntry, err: unknown): void {
    if (this.disposed || entry.win.isDestroyed()) return
    void dialog.showMessageBox(entry.win as unknown as BrowserWindow, {
      type: 'error',
      title: C().snip.ui.saveFailedTitle,
      message: C().snip.ui.saveFailedBody,
    }).catch(dialogErr => {
      writeLog('warn', 'main', `贴图保存失败提示框异常: ${describeErrorDetail(dialogErr)}`)
    })
    writeLog('error', 'main', `贴图保存失败 ${entry.id}: ${describeErrorDetail(err)}`)
  }
}
