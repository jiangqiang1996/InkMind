// 自动审批的作用域裁决：文件工具按实际目标路径判定，命令、脚本、工作流与外部 MCP
// 无法在调用前证明只影响会话文件域，自动模式下仍交给用户确认。
import { dirname, relative, resolve } from 'node:path'
import { validatePath } from '../fs/path-fence.js'
import type { AgentIdentity } from './dsh-tools.js'

const PATH_KEYS = ['file_path', 'output_dir'] as const

export function approvalWorkspaceRoot(identity: AgentIdentity): string {
  // 自动审批根按会话工具域：列表页全局会话覆盖整个工作空间（dirname(agentDir)），
  // 小说域会话（含对话面在列表窗的跨书委派 / 外部 MCP 会话）只覆盖其文件域 cwd
  const domain = identity.toolDomain ?? (identity.scope.hostSurface === 'list' ? 'list' : 'novel')
  return domain === 'list' ? dirname(identity.agentDir) : identity.cwd
}

function targetInsideWorkspace(identity: AgentIdentity, rawPath: unknown): boolean {
  if (typeof rawPath !== 'string' || !rawPath.trim() || rawPath.includes('\0')) return false
  const root = approvalWorkspaceRoot(identity)
  const absolute = resolve(identity.cwd, rawPath)
  const relPath = relative(root, absolute)
  if (!relPath) return true
  try {
    return validatePath(root, relPath).canonicalRel !== undefined
  } catch {
    return false
  }
}

export function autoApprovesToolCall(identity: AgentIdentity, toolName: string, args: unknown): boolean {
  if (toolName === 'chapter_commit') return true
  if (!['write', 'edit', 'chapter_write', 'chapter_patch', 'chapter_begin', 'script', 'generate_image'].includes(toolName)) return false
  if (typeof args !== 'object' || args === null) return false
  const record = args as Record<string, unknown>
  return PATH_KEYS.every(key => record[key] === undefined || targetInsideWorkspace(identity, record[key]))
}

/** 「仅可查看」下注定被拒的文件写入工具：沙箱在落盘入口无条件拒绝，审批面不该再问用户。
 *
 *  与 `shouldAsk` 早已确立的口径同源——「未授权/被会话隐藏的工具交给单调 guard 拒绝，
 *  不为一次注定失败的调用打扰用户」。read-only 与「工具被隐藏」在这一点上完全同类：
 *  用户已经表态「这个会话不写文件」，再弹一张只会被拒绝的审批卡，既拖慢模型也误导用户。
 *
 *  只收「落盘」动词：shell / MCP / 技能脚本仍可做非文件副作用（它们照常走审批面），
 *  沙箱轴对它们无裁决权，不能因为档位看起来更严就把可批准的调用一并吞掉。 */
const FILE_WRITE_TOOL_NAMES: readonly string[] = [
  'write', 'edit', 'chapter_write', 'chapter_begin', 'chapter_commit', 'chapter_patch', 'script', 'generate_image',
]

export function isFileWriteTool(toolName: string): boolean {
  return FILE_WRITE_TOOL_NAMES.includes(toolName)
}
