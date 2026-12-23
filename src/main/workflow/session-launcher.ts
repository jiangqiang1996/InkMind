// 工作流节点会话启动器（唯一会话创建入口）
//
// 铁律：一次节点尝试 = 一个新会话，结算即销毁，永不复用或恢复。
// 这里刻意不传 persistentId：dsh-runtime 走瞬态会话（随机 ID，dispose 自动清理），
// 不存在任何 resume 路径；sessionKey 仅作本次尝试的唯一标识记录在尝试详情里。
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { mkdir } from 'node:fs/promises'
import type { FileChangeSummary } from '../../shared/types/index.js'
import type { WorkflowNodeProgressPayload, WorkflowSessionProfile } from '../../shared/types/workflow.js'
import { C } from '../../shared/app-config.js'
import { INKMIND_DIR } from '../../shared/protocol.js'
import { describeError } from '../../shared/error-text.js'
import { hashString } from '../../shared/hash.js'
import { isSafeRelativePath } from '../../shared/rel-path.js'
import { matchesDeclaredWrite } from '../../shared/workflow/graph.js'
import { buildAgentPersona } from '../agent/agent-presets.js'
import { currentSessionSandboxMode } from '../agent/sandbox-enforcement.js'
import { createDshSession, type DshSession } from '../agent/dsh-runtime.js'
import { getVersionRepository } from '../agent/version-repository.js'
import { writeLog } from '../logger.js'
import { writeJson, writeJsonSync } from '../fs/json-ops.js'
import { readWorkspaceFile } from './artifact-io.js'

export type NodeProgressSink = Omit<WorkflowNodeProgressPayload, 'runId' | 'nodeId' | 'visit' | 'attempt'>

export interface OpenNodeSessionInput {
  cwd: string
  novelId: string
  agentDir: string
  runId: string
  nodeId: string
  nodeTitle: string
  visit: number
  attempt: number
  profile: WorkflowSessionProfile
  agentId: string
  declaredWrites: readonly string[]
  sessionKey: string
  signal: AbortSignal
  onProgress: (payload: NodeProgressSink) => void
}

export interface OpenedNodeSession {
  session: DshSession
  sessionKey: string
  taskId: string
  fileChanges: FileChangeSummary[]
}

export function workflowSessionKey(runId: string, nodeId: string, visit: number, attempt: number): string {
  return `wf:${runId}:${nodeId}:v${visit}:a${attempt}:${randomUUID()}`
}

export async function openWorkflowNodeSession(input: OpenNodeSessionInput): Promise<OpenedNodeSession> {
  const { cwd, novelId, agentDir, runId, nodeId, visit, attempt, profile, agentId, signal, sessionKey } = input
  const taskId = `workflow-${hashString(`${runId}\u0000${nodeId}\u0000${visit}\u0000${attempt}`).slice(0, 12)}`
  const fileChanges: FileChangeSummary[] = []

  const recordChange = (summary: FileChangeSummary): void => {
    fileChanges.push(summary)
    input.onProgress({ fileChange: summary })
  }

  const writeArtifact = async (params: { relPath: string; content: string; agentId: string; taskId: string; baseline?: string | null }): Promise<{ filePath: string }> => {
    if (signal.aborted) throw new Error('任务已中止')
    if (profile !== 'prompt-write') throw new Error('只读节点不得写入文件')
    const relPath = params.relPath.replace(/\\/g, '/')
    if (!isSafeRelativePath(relPath) || !matchesDeclaredWrite(input.declaredWrites, relPath)) {
      throw new Error(`工作流节点不得写入未声明路径：${params.relPath}`)
    }
    const existing = params.baseline !== undefined
      ? { exists: params.baseline !== null, content: params.baseline ?? '' }
      : await readWorkspaceFile(cwd, relPath)
    const operation = existing.exists ? 'replace' as const : 'create' as const
    let fileChange: FileChangeSummary
    try {
      const written = await getVersionRepository(cwd, novelId).write({
        filePath: relPath,
        content: params.content,
        expectedContent: existing.content ?? '',
        expectMissing: !existing.exists,
        source: 'ai',
        agentId: params.agentId || agentId,
        taskId: params.taskId || taskId,
        operation: 'replace',
      })
      if (!written) throw new Error('版本写入未返回变更摘要')
      fileChange = written
    } catch (error) {
      if (!(error instanceof Error && error.message.startsWith(C().uiMessages.writeOkHistoryFailed))) throw error
      await saveWriteRecovery(cwd, runId, nodeId, visit, attempt, relPath, operation, existing.content ?? '', params.content, error)
      throw error
    }
    recordChange({ ...fileChange, filePath: relPath, operation: fileChange.operation ?? 'replace' })
    return { filePath: relPath }
  }

  const persona = await buildAgentPersona(agentDir, agentId)
  const session = await createDshSession({
    agentDir,
    cwd,
    agentId,
    workflow: {
      runId, nodeId, visit, attempt, profile,
      allowedWrites: profile === 'prompt-write' ? [...input.declaredWrites] : [],
    },
    feature: 'workflow',
    scope: { novelId, sessionId: sessionKey, taskId, hostSurface: 'novel' },
    persona,
    sandboxMode: await currentSessionSandboxMode(),
    approvalExempt: true,
    readonlySession: profile !== 'prompt-write',
    errors: {
      missingModel: `节点「${input.nodeTitle}」的代理 ${agentId} 未绑定模型`,
      missingProvider: (providerId: string) => `供应商 ${providerId} 配置缺失`,
      missingApiKey: (providerId: string) => `供应商 ${providerId} 的 API Key 未配置`,
    },
    denyTools: ['ask_user_question'],
    onWrite: profile === 'prompt-write'
      ? async params => writeArtifact(params)
      : async () => { throw new Error('只读节点不得写入文件') },
    getWriteBaseline: async relPath => {
      const artifact = await readWorkspaceFile(cwd, relPath)
      return artifact.exists ? artifact.content ?? '' : null
    },
    onFileCommitted: notice => {
      recordChange(notice.fileChange)
    },
  })
  return { session, sessionKey, taskId, fileChanges }
}

export async function disposeWorkflowNodeSession(session: DshSession | undefined, options: { cwd: string; taskId?: string }): Promise<void> {
  if (!session) return
  try {
    await session.dispose()
  } catch (error) {
    writeLog('warn', 'workflow', `node_session_dispose_failed detail=${describeError(error)}`)
  }
  if (options.taskId) {
    try {
      const { discardDraftsForTask } = await import('../agent/chapter-draft.js')
      discardDraftsForTask(options.taskId)
    } catch (error) {
      writeLog('warn', 'workflow', `node_draft_discard_failed detail=${describeError(error)}`)
    }
  }
}

async function saveWriteRecovery(
  cwd: string,
  runId: string,
  nodeId: string,
  visit: number,
  attempt: number,
  filePath: string,
  operation: 'create' | 'replace',
  beforeContent: string,
  attemptedContent: string,
  error: unknown,
): Promise<void> {
  const dir = join(cwd, INKMIND_DIR, C().paths.workflowRunsDir, runId, 'write-recovery')
  const path = join(dir, `${hashString(`${nodeId}:${visit}:${attempt}:${filePath}`)}.json`)
  const payload = {
    schemaVersion: 1,
    createdAt: new Date().toISOString(),
    runId,
    nodeId,
    visit,
    attempt,
    filePath,
    operation,
    beforeContent,
    attemptedContent,
    error: describeError(error),
  }
  try {
    await mkdir(dir, { recursive: true })
    await writeJson(path, payload)
  } catch (writeError) {
    try {
      writeJsonSync(path, payload)
    } catch (fallbackError) {
      writeLog('error', 'workflow', `write_recovery_failed path=${path} detail=${describeError(fallbackError)}`)
    }
  }
}
