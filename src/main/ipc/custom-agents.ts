// 自定义代理 CRUD IPC（settings:customagent:list/save/delete）。
// 输入经 requireRecord 校验，失败返回 { success: false, reason }（中文，走 customAgent.messages）；
// 校验与落盘真源在 fs/custom-agent-store.ts。系统预设代理不可删除（store 层拒绝）；
// 删除前级联扫描工作流定义与模板的区块树代理引用，存在引用即拒绝并列出引用方（消除运行期延迟失败）。
import { ipcMain } from 'electron'
import { join } from 'node:path'
import { readdir, readFile } from 'node:fs/promises'
import type { Dirent } from 'node:fs'
import { INKMIND_DIR } from '../../shared/protocol.js'
import { getWorkspaceRoot, getAppConfigPath } from '../fs/workspace-init.js'
import { listCustomAgents, saveCustomAgent, deleteCustomAgent } from '../fs/custom-agent-store.js'
import { listNovelRecords } from '../fs/novel-ops.js'
import type { CustomAgentDraft, CustomAgentListResponse, CustomAgentSaveResponse, CustomAgentDeleteResponse } from '../../shared/types/plan-features.js'
import type { WindowManager } from '../window-manager.js'
import { requireInkmindDir } from './workspace-dir.js'
import { requireRecord } from './validation.js'
import { C } from '../../shared/app-config.js'
import { writeLog } from '../logger.js'
import { describeError } from '../../shared/error-text.js'
/** 引用扫描结果：references 命中清单；incomplete 为未能覆盖的来源清单（IO/解析故障） */
interface WorkflowReferenceScan {
  references: string[]
  incomplete: string[]
}

/** 图是否引用指定代理：读取节点执行/审查代理（审查节点缺省取默认审查代理） */
function graphReferencesAgent(graph: unknown, agentId: string): boolean | null {
  if (!graph || typeof graph !== 'object' || Array.isArray(graph)) return null
  const nodes = (graph as { nodes?: unknown }).nodes
  if (!Array.isArray(nodes)) return null
  const defaultReviewer = C().workflow.defaultReviewerAgentId
  for (const node of nodes) {
    if (!node || typeof node !== 'object' || Array.isArray(node)) return null
    const record = node as { kind?: unknown; agentId?: unknown }
    if (record.kind === 'prompt') {
      if (record.agentId === agentId) return true
    } else if (record.kind === 'review') {
      if ((typeof record.agentId === 'string' ? record.agentId : defaultReviewer) === agentId) return true
    } else {
      return null
    }
  }
  return false
}

/** 扫描引用了指定代理 ID 的小说工作流定义（名称清单）：
 *  各小说目录下的 .inkmind/workflows/*.json；扫描失败（目录列举/读取/解析/图形态损坏）
 *  一律记入 incomplete 并阻断删除（「扫不到」不代表「没引用」）。 */
async function findWorkflowReferences(root: string, agentId: string): Promise<WorkflowReferenceScan> {
  type FileScan = { failed: true; path: string } | { failed: false; reference: boolean; name?: string }
  const referencing: string[] = []
  const incomplete: string[] = []
  const entries = await readdir(root, { withFileTypes: true }).catch((error: unknown) => {
    writeLog('warn', 'ipc', `[custom-agents] 小说目录列举失败，引用扫描判不完整: ${root} ${String(error)}`)
    incomplete.push(root)
    return [] as Dirent[]
  })
  const novelNames = new Map<string, string>()
  try {
    for (const novel of await listNovelRecords(root, getAppConfigPath())) novelNames.set(novel.id, novel.name)
  } catch (error) {
    writeLog('warn', 'ipc', `[custom-agents] 小说列表读取失败，引用清单回落目录名: ${String(error)}`)
  }
  const scanDir = async (dir: string, label: string): Promise<{ references: string[]; incomplete: string[] }> => {
    const dirReferences: string[] = []
    const dirIncomplete: string[] = []
    let files: string[]
    try { files = await readdir(dir) } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code
      if (code !== 'ENOENT') {
        writeLog('warn', 'ipc', `[custom-agents] 工作流目录列举失败: ${dir} ${String(error)}`)
        dirIncomplete.push(dir)
      }
      return { references: dirReferences, incomplete: dirIncomplete }
    }
    const scans = await Promise.all(files.filter(file => file.endsWith('.json')).map(async (file): Promise<FileScan> => {
      const filePath = join(dir, file)
      const content = await readFile(filePath, 'utf-8').catch((error: unknown) => {
        writeLog('warn', 'ipc', `[custom-agents] 引用扫描读取失败: ${filePath} ${String(error)}`)
        return null
      })
      if (content === null) return { failed: true, path: filePath }
      try {
        const parsed = JSON.parse(content) as { name?: unknown; graph?: unknown }
        const referenced = graphReferencesAgent(parsed.graph, agentId)
        if (referenced === null) {
          writeLog('warn', 'ipc', `[custom-agents] 工作流图形态损坏: ${filePath}`)
          return { failed: true, path: filePath }
        }
        if (!referenced) return { failed: false, reference: false }
        return { failed: false, reference: true, ...(typeof parsed.name === 'string' && parsed.name ? { name: parsed.name } : {}) }
      } catch (error) {
        writeLog('warn', 'ipc', `[custom-agents] 工作流文件损坏: ${filePath} ${String(error)}`)
        return { failed: true, path: filePath }
      }
    }))
    for (const scan of scans) {
      if (scan.failed) dirIncomplete.push(scan.path)
      else if (scan.reference) dirReferences.push(scan.name ? `${label}「${scan.name}」` : label)
    }
    return { references: dirReferences, incomplete: dirIncomplete }
  }
  const directoryScans = await Promise.all(
    entries
      .filter(entry => entry.isDirectory() && entry.name !== INKMIND_DIR)
      .map(entry => scanDir(join(root, entry.name, INKMIND_DIR, C().paths.workflowsDir), `小说 ${novelNames.get(entry.name) ?? entry.name} 工作流`)),
  )
  for (const scan of directoryScans) {
    referencing.push(...scan.references)
    incomplete.push(...scan.incomplete)
  }
  return { references: referencing, incomplete }
}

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
      const id = typeof input.id === 'string' ? input.id.trim() : ''
      const messages = C().customAgent.messages
      // requireInkmindDir 已保证工作空间存在，root 恒非空；根缺失属异常态：扫描无法覆盖任何
      // 工作流/模板来源，按 fail-closed 拒绝删除（不静默跳过引用防护）
      const root = await getWorkspaceRoot()
      if (root === null) {
        writeLog('warn', 'main', `自定义代理删除：工作空间根缺失，拒绝删除 id=${id}`)
        return { success: false, reason: messages.deleteWorkspaceMissing }
      }
      const scan = await findWorkflowReferences(root, id)
      if (scan.references.length > 0) {
        // 文件名/书名可含 $& 等替换模式字符：replacer 函数式替换防注入
        return { success: false, reason: messages.deleteReferenced.replace('{references}', () => scan.references.join('、')) }
      }
      if (scan.incomplete.length > 0) {
        writeLog('warn', 'main', `自定义代理删除：引用扫描未覆盖全部来源，已阻止删除 id=${id} sources=${scan.incomplete.join(',')}`)
        return { success: false, reason: messages.deleteScanIncomplete.replace('{count}', () => String(scan.incomplete.length)) }
      }
      await deleteCustomAgent(inkmindDir, id)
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
