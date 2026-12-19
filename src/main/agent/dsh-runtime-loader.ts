// dsh 运行时按需加载缝（启动热路径与 AI 运行时的唯一隔离点）。
//
// 为什么需要这一层：dsh-runtime 静态导入 50+ 个 @deepseek-ai 官方包、pi-ai 供应商目录与
// 工作流栈，实测冷启动模块求值约 1.5–2.5 秒。主进程入口只负责建窗与
// 配置，AI 能力要等用户真正发起对话/打开设置/运行工作流才需要——把这条边留在入口 chunk 里，
// 每次启动都要为「可能用到的 AI」先付一遍解析成本。
//
// 用法：需要 dsh 运行时的非首帧路径（IPC 处理器、会话管理器、工作流引擎）静态导入本模块，
// 在真正执行动作的 async 分支里 `await loadDshRuntime()`。
//
// 单次缓存：并发/连续调用共享同一个模块 Promise。既省掉重复的模块表查询，也避免
// 「首个调用还在解析、后续调用各自 import」在测试桩环境下拿到不同模块实例的竞态。
//
// 约束：本模块不得静态导入 dsh-runtime 的任何值（只允许 `import type`），否则隔离失效；
// 构建警告 INEFFECTIVE_DYNAMIC_IMPORT 是这条约束被破坏的信号。
let runtimePromise: Promise<typeof import('./dsh-runtime.js')> | null = null

export function loadDshRuntime(): Promise<typeof import('./dsh-runtime.js')> {
  runtimePromise ??= import('./dsh-runtime.js')
  return runtimePromise
}
