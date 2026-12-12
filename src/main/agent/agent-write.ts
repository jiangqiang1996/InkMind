// 会话直写车道（单一真源）：全部非流水线 AI 写入共用同一实现——对话（含导入搬运 import-place
// 与改写会话 fs-access 的例外车道）、全局委派、子会话、对外 MCP 四条路径收口在此。
// 流水线单元不经这里——unit-runner.ts 的 writeArtifact 直落版本仓库、按写入时刻 CAS（无观察
// 台账语义，刻意分工）；正文 .txt 走章节事务（dsh-tools 六动词），同样不在本车道。
//
// 一条写入要依次经过：路径形态守卫 → 归属重键 → 文件锁执法（lock-guard，锁定目标拒绝写入）
// → 任务开始基线 CAS → 版本仓库写入（正文装配与字符完整性闸门在版本仓库内）→ 变更摘要记账与推送。
// 审阅提案车道已退役，任何写入都在这里落盘并留版本快照；用户对比与回滚走版本历史。
import { readTextIfExists } from '../fs/read-text.js'
import { join } from 'node:path'
import { C } from '../../shared/app-config.js'
import { isSafeRelativePath } from '../../shared/rel-path.js'
import type { FileChangeSummary } from '../../shared/types/index.js'
import { prepareBodyText } from '../../shared/body-format.js'
import { textIntegrityMessage } from '../../shared/text-integrity.js'
import { resolveNovelTarget, novelProductPathRoot } from './novel-path.js'
import { isVersionRepoPath, lineChanges } from './version-paths.js'
import { loadVersionRepository } from './version-repository-loader.js'
import { writeTextAtomicallyIfUnchanged } from './atomic-conditional-write.js'
import { writeLog } from '../logger.js'
import { lockViolation } from '../fs/lock-guard.js'
import { assertUniqueChapterOutlineTitle, withChapterTitleMutationLock } from '../fs/chapter-title-check.js'
import { chapterTitleDomainOf } from '../../shared/chapter-title-uniqueness.js'

import { describeError } from '../../shared/error-text.js'
interface AgentWriteParams {
  /** 会话 cwd（小说目录或工作空间根） */
  cwd: string
  /** 会话的小说归属；列表页全局会话传 C().globalAssistant.sessionId */
  novelId: string
  relPath: string
  content: string
  agentId: string
  taskId: string
  /**
   * 写入基线（内容；null = 该目标在本轮从未被观察到内容）。
   *
   * 传入时按 CAS 裁决：基线是内容 = 模型最近一次观察到的内容，观察之后磁盘被改动即拒绝，
   * 避免覆盖用户的编辑；基线为 null = 本轮从未观察到该文件（官方 FS_NOT_OBSERVED 同口径），
   * 文件却已存在时拒绝，模型先读取一次即可继续。
   * 缺省（undefined）表示不做漂移判定——用于一次性写入面（如 MCP 外部接入的直写）。
   */
  baseline?: string | null
  /**
   * 跳过版本历史（外部驱动模式的导入搬运用）：仍然走条件原子写与正文装配/完整性闸门，
   * 但不提交版本仓库。外部软件直接写盘的内容本来就不进版本历史，导入搬运保持同一口径。
   */
  skipVersion?: boolean
}

interface AgentWriteResult {
  /** 实际落盘的小说相对路径（重键后） */
  filePath: string
  /** 归属小说 id（重键后） */
  novelId: string
  /** 归属小说目录绝对路径（重键后） */
  cwd: string
  fileChange: FileChangeSummary
}

/** 「文件已落盘、历史提交失败」哨兵（构造与调用方的部分成功判定共用单一来源） */
export function isWriteOkHistoryFailed(error: unknown): boolean {
  return error instanceof Error && error.message.startsWith(C().uiMessages.writeOkHistoryFailed)
}

/**
 * 部分成功错误：文件已落盘、仅历史提交失败，携带本次落盘的变更摘要。
 * 调用方必须按「磁盘已变」记账（观察台账回填 / 文件变更卡 / 批量进度），再把错误交给模型——
 * 只抛不记账会让模型的下一次写入拿着陈旧基线被当成外部改动误拒，界面也看不到这次落盘。
 */
export class WriteOkHistoryFailedError extends Error {
  readonly fileChange: FileChangeSummary
  /** 归属重键后的落盘根（全局会话写 `<小说目录>/...` 时与调用方传入的 cwd 不同） */
  readonly cwd: string

  constructor(message: string, fileChange: FileChangeSummary, cwd: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'WriteOkHistoryFailedError'
    this.fileChange = fileChange
    this.cwd = cwd
  }
}

/**
 * 单文件直写。返回变更摘要供调用方记账与推送；写入失败（含漂移拒绝）以异常上抛，
 * 由调用方转成模型可见的错误文本或阶段失败。
 */
export async function writeAgentFile(params: AgentWriteParams): Promise<AgentWriteResult> {
  if (!isSafeRelativePath(params.relPath)) throw new Error('写入目标路径无效')
  if (params.content.includes('\0')) throw new Error('写入内容不能包含空字符')
  // 小说归属重键（列表页会话 cwd=工作空间根）：`<novelDir>/...` 形态剥离首段归入该书，
  // 让版本历史、变更推送与小说窗口的版本面板同口径；未命中（临时目录等根级路径）
  // 保持会话自身归属。
  const globalSession = params.novelId === C().globalAssistant.sessionId
  const target = await resolveNovelTarget(params.cwd, params.relPath, globalSession ? null : params.novelId)
  const cwd = target?.cwd ?? params.cwd
  const filePath = target?.relPath ?? params.relPath
  const novelId = target?.novelId ?? params.novelId
  // 列表页会话（cwd=工作空间根）把小说产物写到根级 = 书外落盘：路径必须带 `<小说目录>/` 前缀
  if (globalSession && !target && novelProductPathRoot(filePath)) {
    throw new Error(C().uiMessages.novelPathNeedsPrefix)
  }
  // 锁定执法：锁定文件（或所在目录被锁定）禁止一切 AI 写入——版本仓库车道会再校验一次
  // （人类保存/章节事务同车道），非版本旁路只在这里命中。
  const lockReason = await lockViolation(cwd, filePath, 'write')
  if (lockReason) throw new Error(lockReason)
  // 先于版本仓库装载/任何写盘拒绝重复章纲；版本车道落盘时 file-ops 还会在写锁内复核一次。
  await assertUniqueChapterOutlineTitle(cwd, filePath)
  // 跳过版本历史时，版本仓库不再代劳正文装配与完整性闸门；在入口按同一装配器先求磁盘结果，
  // 保证外部导入与内部 AI 写入的正文格式仍由同一份 shared/body-format 决定。
  let content = params.content
  if (params.skipVersion) {
    const prepared = prepareBodyText(filePath, params.content)
    if (!prepared.ok) throw new Error(`写入被完整性闸门拒收：${prepared.findings.map(textIntegrityMessage).join('；')}`)
    content = prepared.content
  }
  if (params.baseline !== undefined) {
    const current = await readTextIfExists(join(cwd, filePath))
    if (current !== params.baseline) {
      // 两条拒绝原因分流（文案各指一个补救动作，模型据此知道下一步该做什么）：
      // 基线为 null = 本轮从未观察到这个文件（官方 FS_NOT_OBSERVED 同口径，先读一次即可写）；
      // 基线是内容 = 观察之后磁盘被改动（真并发冲突，重新读取即可拿到最新内容再写）。
      const notObserved = params.baseline === null
      writeLog('warn', 'agent', `agent_write_drift_rejected novel=${params.novelId} task=${params.taskId} path=${filePath} reason=${notObserved ? 'not_observed' : 'changed_after_observation'}`)
      throw new Error(notObserved ? C().uiMessages.writeTargetNotObserved : C().uiMessages.writeConflictDetected)
    }
  }
  if (!isVersionRepoPath(filePath) || params.skipVersion === true) {
    const writeWithoutHistory = async (): Promise<AgentWriteResult> => {
      // 旁路不经过 file-ops，必须在同一把标题写锁内重新查重，再交给条件原子写。
      await assertUniqueChapterOutlineTitle(cwd, filePath)
      // 版本仓库管辖外（.csv/.png 等杂项）：无历史提交，但仍执行与版本车道同口径的条件原子写。
      // baseline 缺省（undefined）时以「文件当前内容」为基线（等价于无条件覆盖，供一次性写入面使用）。
      // baseline === null（任务开始时登记为「文件不存在」）在此被降级为 no-replace 语义：
      // 传给条件原子写的是 undefined（不再比对内容），由 writeTextAtomicallyIfUnchanged 自身的
      // 「仅当文件不存在才创建」规则挡住撞名覆盖——版本车道走 expectMissing，非版本车道走创建判定，
      // 两条车道对 baseline=null 的语义一致，都是「必须仍不存在」。
      const baseline = params.baseline === undefined ? await readTextIfExists(join(cwd, filePath)) : params.baseline
      await writeTextAtomicallyIfUnchanged(cwd, filePath, content, baseline ?? undefined)
      const changes = lineChanges(baseline ?? '', content)
      writeLog('info', 'agent', `agent_write_without_history novel=${novelId} path=${filePath} baseline=${baseline === null ? 'missing' : 'content'}`)
      return {
        filePath,
        novelId,
        cwd,
        fileChange: {
          versionId: '',
          filePath,
          operation: 'replace',
          ...changes,
          lineChanges: changes.addedLines + changes.removedLines,
          taskId: params.taskId,
        },
      }
    }
    return chapterTitleDomainOf(filePath) === 'outline'
      ? withChapterTitleMutationLock(cwd, writeWithoutHistory)
      : writeWithoutHistory()
  }
  let fileChange: FileChangeSummary | undefined
  try {
    const { getVersionRepository } = await loadVersionRepository()
    fileChange = await getVersionRepository(cwd, novelId).write({
      filePath,
      content,
      ...(params.baseline !== undefined ? { expectedContent: params.baseline ?? undefined } : {}),
      ...(params.baseline === null ? { expectMissing: true } : {}),
      source: 'ai',
      agentId: params.agentId,
      taskId: params.taskId,
      operation: 'replace',
    })
  } catch (error) {
    if (!isWriteOkHistoryFailed(error)) throw error
    // 部分成功：磁盘已是新内容（版本仓库先写盘、后提交历史）。摘要按实际落盘内容与基线算差，
    // 交调用方按落盘事实记账；回读失败按请求内容估算（统计只用于展示，不影响放行判定）。
    const after = await readTextIfExists(join(cwd, filePath)).catch(() => null) ?? content
    const changes = lineChanges(params.baseline ?? '', after)
    throw new WriteOkHistoryFailedError(
      describeError(error),
      {
        versionId: '',
        filePath,
        operation: 'replace',
        ...changes,
        lineChanges: changes.addedLines + changes.removedLines,
        taskId: params.taskId,
      },
      cwd,
      { cause: error },
    )
  }
  // write() 仅对 source='user' 且内容未变返回 undefined；此处 source 固定 'ai'，undefined 即契约破坏。
  if (!fileChange) throw new Error('版本写入未返回变更摘要')
  return { filePath, novelId, cwd, fileChange }
}
