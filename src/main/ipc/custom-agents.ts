// 自定义代理 CRUD IPC（settings:customagent:list/save/delete）。
// 输入经 requireRecord 校验，失败返回 { success: false, reason }（中文，走 customAgent.messages）；
// 校验与落盘真源在 fs/custom-agent-store.ts。系统预设代理不可删除（store 层拒绝）；
// 删除前级联扫描全部作品工作流定义中的区块树代理引用，存在引用即拒绝并列出引用方（与 MCP 能力共用裁决）。
import { ipcMain } from 'electron'
import { getWorkspaceRoot } from '../fs/workspace-init.js'
import { listCustomAgents, saveCustomAgent } from '../fs/custom-agent-store.js'
import { deleteCustomAgentChecked } from '../fs/custom-agent-delete.js'
import type { CustomAgentDraft, CustomAgentListResponse, CustomAgentSaveResponse, CustomAgentDeleteResponse } from '../../shared/types/plan-features.js'
import type { WindowManager } from '../window-manager.js'
import { requireInkmindDir } from './workspace-dir.js'
import { requireRecord } from './validation.js'
import { C } from '../../shared/app-config.js'
import { writeLog } from '../logger.js'
import { describeError } from '../../shared/error-text.js'

export function registerCustomAgentsIpc(windowManager: WindowManager): void {
  ipcMain.handle(C().ipcChannels.SETTINGS_CUSTOMAGENT_LIST, async (): Promise<CustomAgentListResponse> => {
    try {
      const inkmindDir = await requireInkmindDir()
      const agents = await listCustomAgents(inkmindDir)
      return { success: true, agents }
    } catch (err) {
      return { success: false, agents: [], reason: describeError(err) }
    }
  })

  ipcMain.handle(C().ipcChannels.SETTINGS_CUSTOMAGENT_SAVE, async (_event, data: unknown): Promise<CustomAgentSaveResponse> => {
    try {
      const inkmindDir = await requireInkmindDir()
      const input = requireRecord(data, C().customAgent.messages.invalidInput)
      const draft = requireRecord(input.agent, C().customAgent.messages.invalidInput) as unknown as CustomAgentDraft
      const originalId = typeof input.originalId === 'string' && input.originalId.trim() ? input.originalId.trim() : undefined
      const agent = await saveCustomAgent(inkmindDir, draft, originalId)
      // 自定义代理记录携带技能集与工具面，二者都参与技能可见性：目录缓存必须失效。
      const { invalidateSkillCatalog } = await import('../skills/skill-provider.js')
      invalidateSkillCatalog()
      // 保存/改名成功留痕（用户代理数据覆盖属配置重写路径，须可追溯；originalId 存在即改名）
      writeLog('info', 'main', `自定义代理已保存 id=${agent.id}${originalId !== undefined && originalId !== agent.id ? ` originalId=${originalId}` : ''}`)
      // 跨窗口广播（含发起窗口，重复加载幂等）：小说窗代理选择器与其余设置面板同步刷新注册表
      windowManager.broadcastRendererConfigChanged({ kind: 'customAgents' })
      return { success: true, agent }
    } catch (err) {
      return { success: false, reason: describeError(err) }
    }
  })

  ipcMain.handle(C().ipcChannels.SETTINGS_CUSTOMAGENT_DELETE, async (_event, data: unknown): Promise<CustomAgentDeleteResponse> => {
    try {
      const inkmindDir = await requireInkmindDir()
      const input = requireRecord(data, C().customAgent.messages.invalidInput)
      // 入口统一 trim：引用扫描与 store 删除使用同一规范化 ID（store 内部 trim 会让
      // 带空格入参旁路引用防护——扫描恒不命中、删除照成）；与 SAVE 的 originalId 同口径
      if (typeof input.id !== 'string' || !input.id.trim()) throw new Error(C().customAgent.messages.invalidId)
      const id = input.id.trim()
      const root = await getWorkspaceRoot()
      await deleteCustomAgentChecked(root, inkmindDir, id)
      // 自定义代理记录携带技能集与工具面：删除后技能目录缓存必须失效。
      const { invalidateSkillCatalog } = await import('../skills/skill-provider.js')
      invalidateSkillCatalog()
      // 销毁留痕：自定义代理记录删除成功后落盘日志
      writeLog('info', 'main', `自定义代理已删除 id=${id}`)
      windowManager.broadcastRendererConfigChanged({ kind: 'customAgents' })
      return { success: true }
    } catch (err) {
      return { success: false, reason: describeError(err) }
    }
  })
}
