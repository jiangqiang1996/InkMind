// dsh 子进程运行时的 Electron 适配：只在真正拉起子进程的同步窗口内设置 ELECTRON_RUN_AS_NODE。
//
// 背景：官方 subprocess runner 以 [process.execPath, runner] 启动，Electron 主进程的 execPath 是
// electron.exe：没有 ELECTRON_RUN_AS_NODE 时子进程会被当作新的 GUI 应用启动而不是执行 runner
// （句柄永不收口）。但该变量不能常驻主进程环境：Chromium 之后惰性拉起的 utility 子进程
// （典型是首次打印时的「打印合成器服务」）会继承它，Node CLI 解析器拒绝 --type=utility 启动参数，
// 子进程 exit 9，printToPDF 永不返回（真实 Electron 实测：剧本 PDF 导出恒 60s 超时）。
// 官方包每次 spawn 同步读取父进程环境，因此把变量限定在 spawn 调用期间即可满足 runner，
// 又不会污染 Electron 自己的子进程。
import { LocalSubprocessRuntime } from '@deepseek-ai/dsh-subprocess-local'
import type { SubprocessHandle, SubprocessSpawnSpec } from '@deepseek-ai/dsh-subprocess'

/** 在同步回调期间设置 ELECTRON_RUN_AS_NODE=1，结束后恢复原值（原本未设置则删除） */
export function withElectronRunAsNode<T>(run: () => T): T {
  const previous = process.env.ELECTRON_RUN_AS_NODE
  process.env.ELECTRON_RUN_AS_NODE = '1'
  try {
    return run()
  } finally {
    if (previous === undefined) delete process.env.ELECTRON_RUN_AS_NODE
    else process.env.ELECTRON_RUN_AS_NODE = previous
  }
}

/**
 * 子进程运行时：spawn 的同步窗口内提供 ELECTRON_RUN_AS_NODE（官方 runner 以 electron.exe 按
 * Node 语义执行），窗口结束立即恢复环境，主进程其余时刻保持干净。
 * 只包装 spawn：终端走 node-pty 直接拉起 shell，不经过 Electron runner。
 */
export class ElectronSubprocessRuntime extends LocalSubprocessRuntime {
  override spawn(spec: SubprocessSpawnSpec): SubprocessHandle {
    return withElectronRunAsNode(() => super.spawn(spec))
  }
}
