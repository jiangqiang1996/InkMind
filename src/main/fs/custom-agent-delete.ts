// 自定义代理安全删除：删除前级联扫描全部作品工作流定义中的代理引用，
// 存在引用或扫描不完整一律拒绝（IPC 与 MCP 能力共用同一裁决，避免能力面绕过引用防护）。
import { join } from 'node:path'
import { readdir, readFile } from 'node:fs/promises'
import type { Dirent } from 'node:fs'
import { C } from '../../shared/app-config.js'
import { INKMIND_DIR } from '../../shared/protocol.js'
import { replacePlaceholder } from '../../shared/text-template.js'
import { agentLabels } from '../../shared/types/agent.js'
import type { WorkKind } from '../../shared/work-kind.js'
import { workflowDefaultAgentId } from '../../shared/workflow/graph.js'
import { getAppConfigPath } from './workspace-init.js'
import { listNovelRecords } from './novel-ops.js'
import { deleteCustomAgent, listCustomAgents } from './custom-agent-store.js'
import { writeLog } from '../logger.js'

/** 引用扫描结果：references 命中清单；incomplete 为未能覆盖的来源清单（IO/解析故障） */
export interface WorkflowReferenceScan {
  references: string[]
  incomplete: string[]
}

/** 图是否引用指定代理：执行节点读取 agentId，判断节点读取 agentId（缺省取默认判断代理），循环节点不引用代理 */
function graphReferencesAgent(graph: unknown, agentId: string, projectKind: WorkKind): boolean | null {
  if (!graph || typeof graph !== 'object' || Array.isArray(graph)) return null
  const nodes = (graph as { nodes?: unknown }).nodes
  if (!Array.isArray(nodes)) return null
  const defaultDecision = workflowDefaultAgentId(projectKind)
  for (const node of nodes) {
    if (!node || typeof node !== 'object' || Array.isArray(node)) return null
    const record = node as { kind?: unknown; agentId?: unknown }
    if (record.kind === 'prompt') {
      if (record.agentId === agentId) return true
    } else if (record.kind === 'decision') {
      if ((typeof record.agentId === 'string' ? record.agentId : defaultDecision) === agentId) return true
    } else if (record.kind === 'loop') {
      continue
    } else {
      return null
    }
  }
  return false
}

/** 扫描引用了指定代理 ID 的小说工作流定义（名称清单）：各小说目录下的 .inkmind/workflows/*.json；
 *  扫描失败（目录列举/读取/解析/图形态损坏）一律记入 incomplete 并阻断删除。 */
export async function findWorkflowReferences(root: string, agentId: string): Promise<WorkflowReferenceScan> {
  type FileScan = { failed: true; path: string } | { failed: false; reference: boolean; name?: string }
  const referencing: string[] = []
  const incomplete: string[] = []
  const entries = await readdir(root, { withFileTypes: true }).catch((error: unknown) => {
    writeLog('warn', 'ipc', `[custom-agents] 小说目录列举失败，引用扫描判不完整: ${root} ${String(error)}`)
    incomplete.push(root)
    return [] as Dirent[]
  })
  const novelNames = new Map<string, string>()
  const novelKinds = new Map<string, WorkKind>()
  try {
    for (const novel of await listNovelRecords(root, getAppConfigPath())) {
      novelNames.set(novel.id, novel.name)
      novelKinds.set(novel.id, novel.kind === 'screenplay' ? 'screenplay' : 'novel')
    }
  } catch (error) {
    writeLog('warn', 'ipc', `[custom-agents] 小说列表读取失败，引用清单回落目录名: ${String(error)}`)
  }
  const scanDir = async (dir: string, label: string, projectKind: WorkKind): Promise<{ references: string[]; incomplete: string[] }> => {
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
        const referenced = graphReferencesAgent(parsed.graph, agentId, projectKind)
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
      .map(entry => scanDir(
        join(root, entry.name, INKMIND_DIR, C().paths.workflowsDir),
        `小说 ${novelNames.get(entry.name) ?? entry.name} 工作流`,
        novelKinds.get(entry.name) ?? 'novel',
      )),
  )
  for (const scan of directoryScans) {
    referencing.push(...scan.references)
    incomplete.push(...scan.incomplete)
  }
  return { references: referencing, incomplete }
}

/** 引用扫描通过后才允许删除；根缺失/存在引用/扫描不完整分别抛出用户可读中文原因 */
export async function deleteCustomAgentChecked(root: string | null, inkmindDir: string, rawId: string): Promise<void> {
  const id = rawId.trim()
  const messages = C().customAgent.messages
  if (Object.hasOwn(agentLabels(), id)) throw new Error(messages.builtinDeleteRejected)
  if (root === null) {
    writeLog('warn', 'main', `自定义代理删除：工作空间根缺失，拒绝删除 id=${id}`)
    throw new Error(messages.deleteWorkspaceMissing)
  }
  const existing = (await listCustomAgents(inkmindDir)).find(agent => agent.id === id)
  if (!existing) throw new Error(messages.notFound)
  const scan = await findWorkflowReferences(root, id)
  if (scan.references.length > 0) {
    throw new Error(replacePlaceholder(messages.deleteReferenced, '{references}', scan.references.join('、')))
  }
  if (scan.incomplete.length > 0) {
    writeLog('warn', 'main', `自定义代理删除：引用扫描未覆盖全部来源，已阻止删除 id=${id} sources=${scan.incomplete.join(',')}`)
    throw new Error(replacePlaceholder(messages.deleteScanIncomplete, '{count}', String(scan.incomplete.length)))
  }
  await deleteCustomAgent(inkmindDir, id)
}
