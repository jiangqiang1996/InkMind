// 当前选中文件（渲染层目录树选中项）的主进程镜像
//
// 背景：模型在右栏对话里没有「用户现在在看哪个文件」的感知——「帮我分析当前章节内容」
// 这类请求缺少指称对象。选中项只存在于渲染层 Pinia（editor.selectedPath），
// 主进程工具读不到，故由渲染层在选中变化时推一次、主进程按小说窗口留一份镜像。
//
// 口径（三条，缺一不可）：
// - 按小说窗口（novelId）分域：列表窗的全局助手 cwd 是工作空间根，没有小说目录树，
//   渲染层不上报，工具对它自然落到「未上报」态，不与任何小说窗口串域。
// - null 表示「明确没有选中」（用户清空选择），与「尚未上报过」区分开：
//   两者对模型都是拿不到指称对象，但后者是通道未初始化，工具多给一句基础设施原因，
//   免得把「窗口刚开还没动过」说成「用户没选文件」。
// - 这里只做形状归一（禁绝对路径与上溯、反斜杠转正斜杠、禁 NUL）：
//   镜像值只是「渲染层报告的一个工作空间相对路径」回传给模型，
//   真要读内容仍走 read 工具的围栏与权限矩阵裁决，此处不构成绕过。
//
// 不在镜像里判文件/目录：树节点的 path 对目录不带尾斜杠，形状上与文件无法区分，
// 目录判定与存在性核验交给工具按 cwd 实盘 stat（唯一真源是磁盘，不是渲染层的自述）。
import { isSafeRelativePath } from '../../shared/rel-path.js'

const selections = new Map<string, string | null>()
/** 已上报过的小说窗口集合：区分「明确无选中」与「通道未初始化」 */
const reported = new Set<string>()

/**
 * 记录渲染层上报的选中项。
 *
 * path 为 null、空串或纯空白 = 用户明确没有选中任何条目（渲染层的 selectedPath 初值即 null）。
 * 返回是否被接受：形状非法（绝对路径 / 上溯 / 非字符串）返回 false 且不覆盖既有值——
 * 脏上报不得把合法选中清掉。
 */
export function reportCurrentFile(novelId: string, path: unknown): boolean {
  if (path === null || path === undefined) {
    selections.set(novelId, null)
    reported.add(novelId)
    return true
  }
  if (typeof path !== 'string') return false
  const trimmed = path.trim()
  if (!trimmed) {
    selections.set(novelId, null)
    reported.add(novelId)
    return true
  }
  const posix = trimmed.replace(/\\/g, '/')
  if (posix.includes('\0') || !isSafeRelativePath(posix)) return false
  selections.set(novelId, posix)
  reported.add(novelId)
  return true
}

/** 小说窗口关闭时清掉镜像：下次打开的「当前文件」必须来自新上报，不留跨会话残值 */
export function clearCurrentFile(novelId: string): void {
  selections.delete(novelId)
  reported.delete(novelId)
}

/**
 * 读取当前选中项：{ path, initialized }。
 * initialized 为通道是否已上报过；path 为工作空间相对路径（null = 明确未选中）。
 */
export function getCurrentFile(novelId: string): { path: string | null; initialized: boolean } {
  return { path: selections.get(novelId) ?? null, initialized: reported.has(novelId) }
}

/** 仅供测试：清空全部分域状态 */
export function resetCurrentFileState(): void {
  selections.clear()
  reported.clear()
}
