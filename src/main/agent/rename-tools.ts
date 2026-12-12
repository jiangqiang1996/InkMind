// 角色改名 AI 工具：只允许程序扫描与语义判断展示。
// 实际替换由宿主 RENAME_SCAN/RENAME_APPLY IPC 在用户确认对话框中触发；模型侧不注册 apply 工具，
// 从工具定义层移除 userConfirmed 等任何可由模型自证的授权参数。
import { defineTool, type ToolExecution } from '@deepseek-ai/dsh-tools'
import { C } from '../../shared/app-config.js'
import { renameOperations, type RenameScope } from '../fs/rename-ops.js'
import { getAgentIdentity, type AgentIdentity } from './dsh-tools.js'

/** AI 扫描快照绑定哨兵（真实 webContents id 恒 ≥ 0，与宿主对话框车道天然隔离）。 */
const AI_LANE_SENDER_ID = -1

function jsonResult(value: unknown): string {
  return JSON.stringify(value)
}

function failed(code: string, message: string): string {
  return jsonResult({ ok: false, errorCode: code, message })
}

function denied(message: string): string {
  return failed('EAGENT_PERM', message)
}

/** 工具入口守卫：身份已注册 + 小说会话 + 非浮窗锁定会话。 */
function identityOf(exec: Readonly<ToolExecution>): AgentIdentity | string {
  const identity = getAgentIdentity(exec.agent)
  if (!identity) return failed('EAGENT_SESSION', '会话未初始化（代理身份未注册）')
  if (identity.scope.novelId === C().globalAssistant.sessionId) return denied('改名扫描工具仅在当前小说会话中可用')
  if (identity.allowedTargetPath) return denied('浮窗会话锁定单文件，跨文件扫描请在右侧对话面板发起')
  return identity
}

function scopeOf(identity: AgentIdentity): RenameScope {
  return { cwd: identity.cwd, novelId: identity.scope.novelId, senderId: AI_LANE_SENDER_ID }
}

export function createRenameScanTool() {
  return defineTool({
    name: 'rename_scan',
    description: '扫描当前小说工作空间中旧名称的全部字面命中（文件、行号、上下文快照），供 AI 判断归属并向用户展示替换数、排除数、理由和涉及文件。只扫描当前代理可读且可写的文件；返回 { scanId, truncated, hits, skipped }。本工具没有模型可调用的 apply 入口；展示完成后请引导用户使用宿主改名确认对话框，由用户在宿主内复扫、选择并确认应用。truncated=true 时结果不完整，应提示用户缩小范围后重新扫描。',
    parameters: {
      oldName: { type: 'string', required: true, description: '要扫描的旧名称（字面全文匹配）' },
    },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: String(value) }] },
    async execute(args, exec) {
      const identity = identityOf(exec)
      if (typeof identity === 'string') return identity
      const raw = args as { oldName?: unknown }
      if (typeof raw.oldName !== 'string' || !raw.oldName.trim()) {
        return jsonResult({ ok: false, errorCode: 'EAGENT_MODEL', message: '缺少 oldName 参数' })
      }
      const response = await renameOperations.scan(scopeOf(identity), { oldName: raw.oldName }, {
        // 权限模型下没有按代理区分的路径范围：扫描面就是会话文件域；
        // 浮窗单文件锁定仍然生效（只报命中那一份）
        fileFilter: relPath => !identity.allowedTargetPath || relPath === identity.allowedTargetPath,
      })
      if (!response.success) return failed('EAGENT_MODEL', response.reason)
      return jsonResult({
        ok: true,
        scanId: response.scanId,
        expiresAt: response.expiresAt,
        truncated: response.truncated,
        hitCount: response.hits.length,
        hits: response.hits,
        skipped: response.skipped,
      })
    },
  })
}

/** 只注册扫描工具。实际 apply 由宿主确认 IPC 独占。 */
export function registerRenameTools(ctx: { tools: { register: (definition: never) => () => void } }): () => void {
  const dispose = ctx.tools.register(createRenameScanTool() as never)
  return () => { dispose() }
}
