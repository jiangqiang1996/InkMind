// 活动窗口管理器登记（主进程级单例读取面）。
//
// 独立成模块的原因：WindowManager 类连到 file-ops / version-repository / 会话释放等一整片
// 启动图谱；对话驱动的流水线与对外 MCP 只需要「当前 manager 是谁」这一条引用。把登记放在
// 轻量模块里，入口与 IPC 处理器可以静态读取它，而 WindowManager 本体仍按需动态载入。
// 类型导入只在编译期存在，不产生运行时边。
import type { WindowManager } from './window-manager.js'

let activeWindowManager: WindowManager | null = null

export function setActiveWindowManager(manager: WindowManager | null): void {
  activeWindowManager = manager
}

export function getActiveWindowManager(): WindowManager | null {
  return activeWindowManager
}
