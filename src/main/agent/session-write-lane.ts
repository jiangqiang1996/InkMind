// 会话直写车道（对话轮与命令面临时会话共用）：写入基线 CAS、并发串行、部分成功记账与观察回填。
// 从 SessionManager.runChat 内联闭包抽出，避免命令面/goal 续行会话另写一份简化版导致
// 两条车道的漂移保护、版本记账与失败语义分叉。
import { join } from 'node:path'
import type { AgentFileCommit, AgentReadObservation, AgentWriteRequest } from './dsh-tools.js'
import type { FileChangeSummary } from '../../shared/types/index.js'
import { filesystemPathKey } from '../fs/workspace-path-guard.js'
import { readTextIfExists } from '../fs/read-text.js'
import { isSafeRelativePath } from '../../shared/rel-path.js'
import { writeAgentFile, WriteOkHistoryFailedError } from './agent-write.js'
import { writeLog } from '../logger.js'
import { describeError } from '../../shared/error-text.js'

export interface SessionWriteLaneOptions {
  novelId: string
  cwd: string
  /** 观察台账（模型最近一次观察到的内容；写入基线单一真源） */
  observations: Map<string, string | null>
  /** 写入归属引用：goal 续行轮会改指到该轮 taskId，每次写入现取 */
  taskIdRef: { taskId: string }
  /** 会话是否已中止/关闭：为真时拒绝新的直写 */
  aborted?: () => boolean
  /** 记账出口：宿主据此写 state.fileChanges 并转发文件变更/批量进度事件 */
  onRecorded: (fileChange: FileChangeSummary, notice: AgentFileCommit, ownerTaskId: string) => void
}

export interface SessionWriteLane {
  recordCommitted(notice: AgentFileCommit): void
  onWrite(params: AgentWriteRequest): Promise<{ filePath: string }>
  onRead(observation: AgentReadObservation): void
  getWriteBaseline(relPath: string): Promise<string | null | undefined>
}

export function createSessionWriteLane(options: SessionWriteLaneOptions): SessionWriteLane {
  const { novelId, cwd, observations, taskIdRef, aborted, onRecorded } = options
  const observationKey = (relPath: string): string => filesystemPathKey(relPath)

  const recordCommitted = (notice: AgentFileCommit): void => {
    const ownerTaskId = taskIdRef.taskId
    const fileChange: FileChangeSummary = { ...notice.fileChange, taskId: ownerTaskId }
    observations.set(observationKey(notice.relPath), notice.content)
    onRecorded(fileChange, notice, ownerTaskId)
  }

  /** 同一任务同一目标的显式写入串行：并发工具调用共享观察台账，后到者只能基于前一次成功结果继续。 */
  const directWriteQueues = new Map<string, Promise<unknown>>()

  const writeDirectTarget = async (params: AgentWriteRequest, targetPath: string): Promise<{ filePath: string }> => {
    if (aborted?.()) throw new Error('任务已中止')
    // 基线 CAS：模型最近一次观察到的内容即基线——观察后磁盘未变即放行，被改动即拒绝，
    // 绝不覆盖用户在任务期间的编辑；从观察过的目标按「必须仍不存在」裁决
    // （官方 FS_NOT_OBSERVED 同口径：先读取再写，模型读一次即可继续）。
    const baseline = params.baseline !== undefined ? params.baseline : observations.get(observationKey(targetPath)) ?? null
    let fileChange: FileChangeSummary
    let writtenFilePath = targetPath
    let writtenCwd = cwd
    /** 部分成功（磁盘已落新内容、仅历史提交失败）：记账后仍把错误交给模型 */
    let pendingError: WriteOkHistoryFailedError | null = null
    try {
      const written = await writeAgentFile({
        cwd,
        novelId,
        relPath: targetPath,
        content: params.content,
        agentId: params.agentId,
        taskId: taskIdRef.taskId,
        baseline,
      })
      fileChange = written.fileChange
      writtenFilePath = written.filePath
      writtenCwd = written.cwd
    } catch (error) {
      if (!(error instanceof WriteOkHistoryFailedError)) {
        writeLog('error', 'agent', `direct_write_failed novel=${novelId} task=${taskIdRef.taskId} path=${targetPath} error=${describeError(error)}`)
        throw error
      }
      pendingError = error
      fileChange = error.fileChange
      writtenFilePath = error.fileChange.filePath
      writtenCwd = error.cwd
    }
    // 回填基线取实际落盘内容而非请求内容：正文路径经 prepareBodyText 装配后与请求内容不同，
    // 用请求内容当基线会让同一文件的第二次写入被误判为漂移。
    // 回读失败（IO 故障）时退回请求内容：正文路径会因此保守地拒绝下一次写入（宁拒勿覆盖）。
    let observedContent = params.content
    try {
      observedContent = await readTextIfExists(join(writtenCwd, writtenFilePath)) ?? params.content
    } catch (error) {
      writeLog('warn', 'agent', `chat_write_backfill_read_failed novel=${novelId} task=${taskIdRef.taskId} path=${targetPath} error=${describeError(error)}`)
    }
    recordCommitted({
      relPath: targetPath,
      filePath: writtenFilePath,
      cwd: writtenCwd,
      content: observedContent,
      operation: baseline === null ? 'create' : 'replace',
      fileChange,
    })
    if (pendingError) {
      writeLog('error', 'agent', `direct_write_failed novel=${novelId} task=${taskIdRef.taskId} path=${targetPath} error=${describeError(pendingError)}`)
      throw pendingError
    }
    return { filePath: writtenFilePath }
  }

  const onWrite = (params: AgentWriteRequest): Promise<{ filePath: string }> => {
    const targetPath = params.relPath
    if (!isSafeRelativePath(targetPath)) throw new Error('写入目标路径无效')
    // 串行键按文件系统身份归一（大小写不敏感平台同一文件只有一条队列）：
    // 两种拼写各排一条队列时，同一目标的并发写入会同时落到版本仓库。
    const queueKey = filesystemPathKey(targetPath)
    const previous = directWriteQueues.get(queueKey) ?? Promise.resolve()
    // 只挂 onFulfilled 即可：directWriteQueues 的值恒为下面的 tail（两个分支都归一为 undefined，
    // 永不 reject），故 previous 不存在 rejected 态。
    const result = previous.then(() => writeDirectTarget(params, targetPath))
    const tail = result.then(() => undefined, () => undefined)
    directWriteQueues.set(queueKey, tail)
    void tail.finally(() => {
      if (directWriteQueues.get(queueKey) === tail) directWriteQueues.delete(queueKey)
    })
    return result
  }

  return {
    recordCommitted,
    onWrite,
    onRead: observation => {
      observations.set(observationKey(observation.relPath), observation.content)
    },
    getWriteBaseline: async relPath => observations.get(observationKey(relPath)) ?? null,
  }
}
