// 贴图窗口注册表（纯内存、不落盘）：应用退出即清空，符合「贴图只活到本次软件运行结束」。
// 只依赖窗口的结构化最小面（hide/showInactive/moveTop/destroy/...），便于单测用假窗口覆盖。

export interface PinWindowLike {
  webContents: { id: number }
  isDestroyed(): boolean
  isVisible(): boolean
  hide(): void
  showInactive(): void
  moveTop(): void
  destroy(): void
  focus(): void
  getBounds(): { x: number; y: number; width: number; height: number }
  setPosition(x: number, y: number): void
}

export interface PinEntry {
  id: string
  win: PinWindowLike
  /** 裁剪后的 PNG 字节：贴图页按需转 data URL，右键另存直接写盘 */
  png: Buffer
  /** 右键另存对话框在途闩（同一贴图不叠加保存框） */
  saving: boolean
}

export class PinRegistry {
  private entries = new Map<string, PinEntry>()
  private sequence = 0
  private hiddenForCapture: string[] = []

  add(win: PinWindowLike, png: Buffer): PinEntry {
    this.sequence += 1
    const entry: PinEntry = { id: `pin-${this.sequence}`, win, png, saving: false }
    this.entries.set(entry.id, entry)
    return entry
  }

  get(id: string): PinEntry | null {
    return this.entries.get(id) ?? null
  }

  getByWebContents(webContents: { id: number }): PinEntry | null {
    for (const entry of this.entries.values()) {
      if (entry.win.isDestroyed()) continue
      if (entry.win.webContents.id === webContents.id) return entry
    }
    return null
  }

  list(): PinEntry[] {
    return [...this.entries.values()].filter(entry => !entry.win.isDestroyed())
  }

  remove(id: string): void {
    this.entries.delete(id)
    this.hiddenForCapture = this.hiddenForCapture.filter(hiddenId => hiddenId !== id)
  }

  /** 抓屏前隐藏全部贴图；返回隐藏数量（0 = 无需等待合成器刷新） */
  hideAll(): number {
    this.hiddenForCapture = []
    for (const entry of this.entries.values()) {
      if (entry.win.isDestroyed() || !entry.win.isVisible()) continue
      entry.win.hide()
      this.hiddenForCapture.push(entry.id)
    }
    return this.hiddenForCapture.length
  }

  /** 抓屏/选择层收口后恢复；按原插入顺序 showInactive，最后一张仍在最上层 */
  restoreAll(): void {
    const ids = this.hiddenForCapture
    this.hiddenForCapture = []
    for (const id of ids) {
      const entry = this.entries.get(id)
      if (!entry || entry.win.isDestroyed()) continue
      entry.win.showInactive()
      entry.win.moveTop()
    }
  }

  /** 应用退出/最后一个主窗口关闭：销毁全部贴图并清空登记 */
  closeAll(): void {
    this.hiddenForCapture = []
    const entries = [...this.entries.values()]
    this.entries.clear()
    for (const entry of entries) {
      if (!entry.win.isDestroyed()) entry.win.destroy()
    }
  }
}
