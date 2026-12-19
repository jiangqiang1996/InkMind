import { C } from '@shared/app-config'

/** Electron IPC 拒绝的包装前缀：ipcMain.handle 抛出物经 invoke 传回渲染层时的固定形态
 *  （"Error invoking remote method '<channel>': "）。它对作者零信息量，整段剥掉。 */
const IPC_INVOKE_PREFIX = /^Error invoking remote method '[^']*':\s*/

/** 错误类名前缀：Electron 序列化抛出物用 toString()，形如 "WorkflowHostReadError: 清单文件不存在"。
 *  只剥「像错误类名」的形态（以 Error/Exception 收尾）；普通英文前缀（ENOENT: 等）保留。 */
const ERROR_CLASS_PREFIX = /^(?:[A-Za-z_$][A-Za-z0-9_$]*)?(?:Error|Exception):(?:\s|$)/

/** 剥掉跨进程传输带来的包装与错误类名，只留作者看得懂的原因正文。 */
function stripTransportNoise(text: string): string {
  return text.replace(IPC_INVOKE_PREFIX, '').replace(ERROR_CLASS_PREFIX, '').trim()
}

/** 非 Error 抛出物归一为可读中文细节：全仓 catch 分支的错误文案单一来源，
 *  禁止再内联 `e instanceof Error ? e.message : '…'` 三元式。
 *  取值优先级：Error.message → null/undefined → fallback；字符串按同口径归一（剥包装后为空即 fallback）；
 *  普通对象依次取 message/name（IPC/跨进程抛出物常见形态），均缺时 String(e)，
 *  最终仍为空串（如 throw ''）归一 fallback——错误文案不得为空导致用户看到空白提示。
 *  取到的正文统一剥掉跨进程包装（IPC 通道前缀 + 错误类名）：那些是传输细节不是原因，
 *  作者要看到的是主进程给出的中文原因本身。
 *  例外（有意保留）：普通对象的 message/name 属性读取不在兜底 try 内，带抛错 getter 的畸形载荷
 *  仍会向上抛出，作为「载荷不可信」防御路径的构造性触发点（测试依赖见
 *  tests/unit/renderer/stores/fontSize-cov.spec.ts 的 reload 异常用例）；自 String(e) 起的
 *  转换才由 try 兜底，保证 toString/valueOf 覆写不会击穿 ErrorBoundary。
 *  fallback 供调用方给出上下文专属兜底文案（如「保存模板失败」），缺省「未知错误」 */
export function describeThrown(e: unknown, fallback = '未知错误'): string {
  if (e instanceof Error) {
    const message = e.message
    if (typeof message !== 'string' || !message) return fallback
    return stripTransportNoise(message) || fallback
  }
  if (e === null || e === undefined) return fallback
  if (typeof e === 'string') return stripTransportNoise(e) || fallback
  const record = e as { message?: unknown; name?: unknown }
  if (typeof record.message === 'string' && record.message) return stripTransportNoise(record.message) || fallback
  if (typeof record.name === 'string' && record.name) return record.name
  // String(e) 对无原型对象（Object.create(null)）或 toString/valueOf 被覆写抛错的恶意对象
  // 会升级为新异常——catch 分支内二次崩溃会击穿 ErrorBoundary 等防御点，故再包一层回退 fallback
  try {
    return stripTransportNoise(String(e)) || fallback
  } catch {
    return fallback
  }
}

/** 读盘「文件不存在或已被移动」判定：Electron 不跨 IPC 保留 Error.code，main 侧 ENOENT
 *  归一文案（file-ops.readFile）是渲染层唯一判据；文案真源与 main 抛出共用
 *  C().uiMessages.fileMissing（同 workspaceNotReady 的 main 抛出/渲染层比较口径）。
 *  以 includes 匹配：IPC 包装前缀「Error invoking remote method …」不含该文案，不影响判定 */
export function isMissingFileError(e: unknown): boolean {
  return describeThrown(e).includes(C().uiMessages.fileMissing)
}
