// 导入置备桥（建书 + 全量复制 + 导入态）。
// 规则全文见仓库根 AGENTS.md §3 的「外部小说导入」段。
// 本模块只做三件事：建匿名书、把外部源全量镜像进资料目录并出候选表、维护导入态（打开守卫的数据源）。
// 识别与归纳由模型在导入会话内完成（见 defaults/skills/import-novel）；搬运由搬运层按模型计划逐字执行。
// 不再有后台工作流：导入全程就是全局助手的一轮对话，模型每一步都在对话里可见。

import { basename, isAbsolute, join } from 'node:path'
import { writeFile, mkdir, readFile } from 'node:fs/promises'
import { isSafeRelativePath } from '../../shared/rel-path.js'
import { C } from '../../shared/app-config.js'
import { collectSources } from './import-collect.js'
import { IMPORT_CHAPTER_INDEX_LIMIT } from './import-place.js'
import { buildCandidateTable, type CandidateTable } from './import-candidates.js'
import { createNovel, deleteNovel, getNovelRecord, updateNovelImportState } from '../fs/novel-ops.js'
import { getAppConfigPath, getWorkspaceRoot } from '../fs/workspace-init.js'
import { acquireBackgroundTaskLease, releaseBackgroundTaskLease } from '../fs/background-lease.js'
import { writeLog } from '../logger.js'
import { sha256Hex } from '../fs/content-hash.js'
import type { WindowManager } from '../window-manager.js'

import { describeError } from '../../shared/error-text.js'
/** 窗口管理器注入（导入态收口的广播；模块不依赖窗口装配顺序） */
let windowManager: WindowManager | null = null

export function attachImportStagingWindowManager(manager: WindowManager): void {
  windowManager = manager
}

/** 解除登记（应用退出 / 窗口管理器释放；与 MCP 服务端登记同生命周期） */
export function detachImportStagingWindowManager(): void {
  windowManager = null
}

/** 在途导入登记：novelId → 发起它的任务 id。打开守卫的运行时判据（记录态之外的第二道），
 *  同时承担「任务收尾即收口」的归属关系：任务结束（含失败/中止/模型忘了调 import_finish）时
 *  由 session-manager 按任务 id 统一把仍在途的导入归一为 unfinished。 */
const activeImports = new Map<string, ActiveImport>()

interface ActiveImport {
  ownerTaskId: string
  timer: ReturnType<typeof setTimeout> | null
  novelDir: string
  leaseTaskId: string
}

/** 本次导入是否仍在途（开窗守卫：记录态为 importing 且本进程持有在途登记才拦） */
export function isImportRunning(novelId: string): boolean {
  return activeImports.has(novelId)
}

/** 校验在途导入归属（工具调用前）：非在途作品或其它任务发起的导入一律拒绝，避免任意
 *  novelId 借 import_place/import_finish 改写他书导入态或跳过搬运台账。
 *  通过校验即续期：租约超时按「最后一次合法活动之后」计，长导入不会被置备时的固定窗口误杀。 */
export function assertActiveImport(novelId: string, ownerTaskId?: string): string {
  const entry = activeImports.get(novelId)
  if (!entry) throw new Error(`作品 ${novelId} 当前没有进行中的导入（未发起或已收口）`)
  if (ownerTaskId !== undefined && entry.ownerTaskId !== ownerTaskId) {
    throw new Error(`无权操作其它任务发起的导入：${novelId}`)
  }
  armImportExpiry(novelId, entry)
  return entry.ownerTaskId
}

/** 跨进程导入忙判定：本进程登记或磁盘 importing 记录任一命中即拒绝并发写入。 */
export async function isImportBusy(novelId: string): Promise<boolean> {
  if (activeImports.has(novelId)) return true
  const root = await getWorkspaceRoot()
  if (!root) return false
  const record = await getNovelRecord(root, novelId, getAppConfigPath())
  return record?.importState === 'importing'
}

/** 重挂租约超时器：置备与每次合法活动（assertActiveImport）共用；无配置/已停用则不挂 */
function armImportExpiry(novelId: string, entry: ActiveImport): void {
  const timeoutMs = C().novelImport.stagingTimeoutMs
  if (entry.timer) clearTimeout(entry.timer)
  entry.timer = null
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return
  entry.timer = setTimeout(() => { void expireStagedImport(novelId, entry.ownerTaskId) }, timeoutMs)
  // 租约定时器不阻止进程退出
  entry.timer.unref?.()
}

/** 在途登记（置备成功后登记；收口、任务结束或租约超时摘除）。
 *  同时写跨进程后台租约：GUI 启动自愈与其它进程的删除守卫据存活租约识别 CLI/外部导入仍在进行。 */
function markImportActive(novelId: string, novelDir: string, ownerTaskId: string): void {
  const leaseTaskId = `import-${ownerTaskId}`
  acquireBackgroundTaskLease(novelDir, leaseTaskId)
  const entry: ActiveImport = { ownerTaskId, timer: null, novelDir, leaseTaskId }
  activeImports.set(novelId, entry)
  armImportExpiry(novelId, entry)
}

/** 摘除在途登记并清理租约定时器与跨进程租约 */
function clearActiveImport(novelId: string): ActiveImport | undefined {
  const entry = activeImports.get(novelId)
  if (!entry) return undefined
  if (entry.timer) clearTimeout(entry.timer)
  activeImports.delete(novelId)
  releaseBackgroundTaskLease(entry.novelDir, entry.leaseTaskId)
  return entry
}

/** 置备后调用方主动回滚（如授权意图已被并发消费、占位书已删除）时摘除在途登记 */
export function abandonStagedImport(novelId: string): void {
  clearActiveImport(novelId)
}

/** 在途导入租约超时：自动归一为 unfinished 并释放登记，外部客户端中断不再永久锁书 */
async function expireStagedImport(novelId: string, ownerTaskId: string): Promise<void> {
  const current = activeImports.get(novelId)
  if (!current || current.ownerTaskId !== ownerTaskId) return
  const root = await getWorkspaceRoot().catch(() => null)
  // 写盘前复核：等待期间 import_finish 可能已收口并摘除登记（它的终态写盘优先），
  // 此时不得再用 unfinished 覆盖刚写好的 done
  const still = activeImports.get(novelId)
  if (!still || still.ownerTaskId !== ownerTaskId) return
  clearActiveImport(novelId)
  if (root) {
    await updateNovelImportState(root, novelId, 'unfinished', getAppConfigPath()).catch(error => {
      writeLog('warn', 'main', `[import-staging] 导入租约超时归一失败 novel=${novelId}: ${describeError(error)}`)
    })
  }
  writeLog('warn', 'main', `[import-staging] 导入租约超时未收口，已标记未完成 novel=${novelId} owner=${ownerTaskId}`)
  windowManager?.broadcastNovelsChanged()
}

/**
 * 源路径校验（形态 / 绝对路径 / 数量）。
 * 存在性与格式判定不在此层：存在性由 import_novel 工具逐条 stat 回报（区分授权缺失与路径不存在），
 * 格式判定在置备层（那里才知道能不能解码）。相对路径必须在此拦掉——
 * 否则会以宿主进程 cwd 解析，越出用户显式选择的范围。
 */
export async function resolveImportSources(rawPaths: unknown): Promise<string[]> {
  if (!Array.isArray(rawPaths) || rawPaths.length === 0) throw new Error(C().uiMessages.importExternalNoSources)
  if (rawPaths.length > C().limits.externalPickMaxFileCount) throw new Error(C().uiMessages.importExternalSourcesExceeded)
  const sources: string[] = []
  for (const item of rawPaths) {
    if (typeof item !== 'string' || !item.trim()) throw new Error(C().uiMessages.importExternalInvalidPath)
    const abs = item.trim()
    if (!isAbsolute(abs)) throw new Error(C().uiMessages.importExternalInvalidPath)
    sources.push(abs)
  }
  return sources
}

interface StageResult {
  novelId: string
  novelDir: string
  sourceDirRel: string
  /** 候选表相对路径（模型裁决的输入） */
  candidateFileRel: string
  /** 清单相对路径（逐项复制台账） */
  manifestFileRel: string
  /** 候选表（直接随工具回执给模型，省一次读盘） */
  candidates: CandidateTable
  /** 主条目数 / 副本数 / 仅留原件数 */
  usableTextCount: number
  duplicateCount: number
  archiveOnlyCount: number
}

/**
 * 置备：建匿名书 + 外部源全量镜像进资料目录 + 出章节候选表 + 置导入态。
 * 全程无模型调用，秒级返回；识别与归纳交由模型在导入会话内完成。
 */
export async function stageImport(sources: readonly string[], options: { signal?: AbortSignal; ownerTaskId: string }): Promise<StageResult> {
  const config = C().novelImport
  const root = await getWorkspaceRoot()
  if (!root) throw new Error(C().uiMessages.workspaceNotReady)
  const novel = await createNovel(root, { name: config.placeholderName }, getAppConfigPath())
  // 建书之后的全部副作用（建目录、置导入态、广播）都在同一 try 临界区内：
  // 任一失败走 catch 的 deleteNovel 整体回滚——登记段留在 try 外时，导入态落盘失败会让
  // 占位书残留列表、activeImports 泄漏、导入意图未消费导致重试再建第二本占位书
  try {
    const sourceDirAbs = join(novel.path, C().dirNames.material, config.sourceDir)
    // 候选表与台账同落置备目录；目录由置备层创建（不依赖收编层的建目录副作用）
    await mkdir(sourceDirAbs, { recursive: true })
    // 建书即置导入态：镜像大目录可达分钟级，期间占位书必须以「导入中」出现在列表并被打开守卫拒绝，
    // 否则用户可以进入空书并发写入，甚至删除正在被导入方持续写入的目录。
    markImportActive(novel.id, novel.path, options.ownerTaskId)
    await updateNovelImportState(root, novel.id, 'importing', getAppConfigPath())
    windowManager?.broadcastNovelsChanged()
    const collected = await collectSources(novel.path, novel.id, sources, options.signal)
    const candidates = buildCandidateTable(collected.texts)
    await writeFile(
      join(sourceDirAbs, config.candidateFile),
      `${JSON.stringify(candidates, null, 2)}\n`,
      'utf8',
    )
    const duplicateCount = collected.manifest.entries.filter(item => item.duplicateOf !== null).length
    const archiveOnlyCount = collected.manifest.entries.filter(item => item.textPath === null).length
    if (collected.texts.length === 0) {
      writeLog(
        'warn',
        'main',
        `[import-staging] 未获得可读文本，仍建书并保留原件全量镜像 novel=${novel.id} 留档=${archiveOnlyCount} 拒绝=${collected.manifest.rejected.length}`,
      )
    } else {
      writeLog(
        'info',
        'main',
        `[import-staging] 置备完成 novel=${novel.id} 文本=${collected.texts.length} 副本=${duplicateCount} 留档=${archiveOnlyCount} 拒绝=${collected.manifest.rejected.length}`,
      )
    }
    return {
      novelId: novel.id,
      novelDir: basename(novel.path),
      sourceDirRel: `${C().dirNames.material}/${config.sourceDir}`,
      candidateFileRel: `${C().dirNames.material}/${config.sourceDir}/${config.candidateFile}`,
      manifestFileRel: `${C().dirNames.material}/${config.sourceDir}/${config.manifestFile}`,
      candidates,
      usableTextCount: collected.usableTextCount,
      duplicateCount,
      archiveOnlyCount,
    }
  } catch (error) {
    // 置备失败即整体回滚：占位书连同已复制的原件一起清掉（用户重新发起即可），
    // 绝不留「一本空壳匿名书」在列表里
    await deleteNovel(root, novel.id, true, getAppConfigPath()).catch(cleanError => {
      writeLog('warn', 'main', `[import-staging] 置备失败清理未竟 novel=${novel.id}: ${describeError(cleanError)}`)
    })
    clearActiveImport(novel.id)
    throw error
  }
}

/**
 * 收口前的程序侧核对（done 专用）：搬运校验台账是程序侧事实，模型忽略工具回执里的逐条失败
 * 而直接报「完成」时靠它拦住——这类书会以 0 章「完成」的面目进列表，用户看不到任何缺失信号。
 * 台账缺失/损坏/有条目未成功一律拒绝：先修计划重跑 import_place，或改用 outcome=unfinished 收口。
 */
async function inspectPlaceLedger(root: string, novelId: string): Promise<string | null> {
  const config = C().novelImport
  const record = await getNovelRecord(root, novelId, getAppConfigPath())
  if (!record) return `小说不存在: ${novelId}`
  const ledgerPath = join(record.path, C().dirNames.material, config.sourceDir, config.checksumFile)
  const raw = await readFile(ledgerPath, 'utf-8').catch(() => null)
  if (raw === null) {
    return '未找到搬运校验台账：done 之前必须先完成 import_place 搬运；确定不再补的改用 outcome=unfinished'
  }
  let ledger: {
    failed?: Array<{ index?: number; reason?: string }>
    rejections?: string[]
    chapters?: unknown[]
    design?: unknown[]
    holes?: Array<number | string>
  }
  try {
    ledger = JSON.parse(raw) as typeof ledger
  } catch {
    return '搬运校验台账损坏：先重跑 import_place，或改用 outcome=unfinished'
  }
  const failed = Array.isArray(ledger.failed) ? ledger.failed : []
  const rejections = Array.isArray(ledger.rejections) ? ledger.rejections : []
  const chapters = Array.isArray(ledger.chapters) ? ledger.chapters : []
  const design = Array.isArray(ledger.design) ? ledger.design : []
  const holes = Array.isArray(ledger.holes) ? ledger.holes : []
  // 0 章与章号空洞同属「未搬完」：只查 failed/rejections 会让空计划与缺章蒙混过关
  if (chapters.length === 0) {
    return '搬运台账里没有任何已落盘章节：先修计划重跑 import_place，或改用 outcome=unfinished'
  }
  if (holes.length > 0) {
    return `章号有空洞（缺第 ${holes.slice(0, 5).join('、')} 章${holes.length > 5 ? '…' : ''}）：先修计划重跑 import_place 补齐，或改用 outcome=unfinished`
  }
  const verifyArtifact = async (relPath: string, expected: string): Promise<string | null> => {
    if (!isSafeRelativePath(relPath)) return `台账路径非法: ${relPath}`
    const content = await readFile(join(record.path, ...relPath.split('/'))).catch(() => null)
    if (content === null) return `台账登记的文件不存在: ${relPath}`
    if (content.length === 0) return `台账登记的文件为空: ${relPath}`
    if (sha256Hex(content) !== expected) return `文件内容与搬运台账不一致: ${relPath}`
    return null
  }
  const indexes: number[] = []
  for (const [position, value] of chapters.entries()) {
    const entry = value as { index?: unknown; bodyPath?: unknown; sha256?: unknown } | null
    if (!entry || !Number.isInteger(entry.index) || typeof entry.bodyPath !== 'string' || typeof entry.sha256 !== 'string') {
      return `搬运台账第 ${position + 1} 条已落盘章节记录损坏：先重跑 import_place，或改用 outcome=unfinished`
    }
    const broken = await verifyArtifact(entry.bodyPath, entry.sha256)
    if (broken) return `${broken}（台账与磁盘不符，先重跑 import_place 或改用 outcome=unfinished）`
    indexes.push(entry.index as number)
  }
  // 台账可被改写：章号唯一与 1..max 连续必须由程序复核，不能只信记录
  if (new Set(indexes).size !== indexes.length) {
    return '搬运台账存在重复章号：先重跑 import_place，或改用 outcome=unfinished'
  }
  const maxIndex = Math.max(...indexes)
  // 台账可被手工改写：章号上限先于 1..max 展开校验，否则一行超大章号就能让主进程长时间空转
  if (maxIndex > IMPORT_CHAPTER_INDEX_LIMIT) {
    return `搬运台账章号超出上限（最大 ${maxIndex}）：先修计划重跑 import_place，或改用 outcome=unfinished`
  }
  const present = new Set(indexes)
  // 空洞总数 O(1) 可得（章号唯一），只为提示收集前 5 个缺失章号，不做全量展开
  const holeCount = maxIndex - present.size
  if (holeCount > 0) {
    const firstHoles: number[] = []
    for (let index = 1; index <= maxIndex && firstHoles.length < 5; index += 1) if (!present.has(index)) firstHoles.push(index)
    return `章号有空洞（缺第 ${firstHoles.join('、')} 章${holeCount > 5 ? '…' : ''}）：先修计划重跑 import_place 补齐，或改用 outcome=unfinished`
  }
  for (const [position, value] of design.entries()) {
    const entry = value as { target?: unknown; sha256?: unknown } | null
    if (!entry || typeof entry.target !== 'string' || typeof entry.sha256 !== 'string') {
      return `搬运台账第 ${position + 1} 条设计稿记录损坏：先重跑 import_place，或改用 outcome=unfinished`
    }
    const broken = await verifyArtifact(entry.target, entry.sha256)
    if (broken) return `${broken}（台账与磁盘不符，先重跑 import_place 或改用 outcome=unfinished）`
  }
  if (failed.length === 0 && rejections.length === 0) return null
  const detail = [
    ...failed.slice(0, 5).map(item => `第${item.index ?? '?'}章 ${item.reason ?? '未搬运成功'}`),
    ...rejections.slice(0, 3),
  ].join('；')
  return `仍有 ${failed.length + rejections.length} 项未搬运成功（${detail}）：先修计划重跑 import_place 全部成功后再收口，或改用 outcome=unfinished`
}

/**
 * 导入收口（模型在识别与搬运完成后调用）：
 *  done = 清除导入态（可正常进入工作空间）；unfinished = 标记未完成（可进入查看已落盘内容）。
 *  两种结局都会摘除在途登记并广播列表——书永远不会卡在「导入中」进不去。
 *  done 另过一道程序侧核对（搬运校验台账），不达标即抛错退回模型，不动导入态。
 */
export async function finishImport(novelId: string, outcome: 'done' | 'unfinished', note?: string, ownerTaskId?: string): Promise<void> {
  // 归属/在途校验先于任何写盘：对未在途或他任务发起的导入拒收，不能凭任意 novelId 改书状态
  assertActiveImport(novelId, ownerTaskId)
  const root = await getWorkspaceRoot()
  if (outcome === 'done') {
    // fail-closed：拿不到工作空间就无从核对台账，done 一律拒绝——不能放行一本没核对过的书进列表
    if (!root) throw new Error('工作空间不可用，无法核对搬运台账：恢复工作空间后重试，或改用 outcome=unfinished')
    const blocked = await inspectPlaceLedger(root, novelId)
    if (blocked) throw new Error(blocked)
  }
  if (root) {
    // 先落状态再摘在途登记：写盘失败时保持「导入中」，模型重试可修复；先摘登记会向模型
    // 谎报成功，而磁盘记录永久停在 importing（只能等启动自愈）。
    await updateNovelImportState(root, novelId, outcome === 'done' ? undefined : 'unfinished', getAppConfigPath())
  }
  clearActiveImport(novelId)
  writeLog('info', 'main', `[import-staging] 导入收口 novel=${novelId} outcome=${outcome}${note ? ` note=${note}` : ''}`)
  windowManager?.broadcastNovelsChanged()
}

/**
 * 任务收尾的导入收口（session-manager.finishTask 调用；stop/aborted/error 一律调用）：
 * 模型没来得及（或任务被中止/失败）调 import_finish 时，书不能永远停在「导入中」——
 * 在途登记摘除、记录归一为 unfinished（可进入查看已落盘内容），并在下一次需要时由启动自愈兜底。
 * 正常收口（import_finish 已执行）的条目已从表里摘除，此处为 no-op。
 */
export async function settleStagedImportsForTask(taskId: string): Promise<void> {
  const root = await getWorkspaceRoot()
  for (const [novelId, entry] of [...activeImports]) {
    if (entry.ownerTaskId !== taskId) continue
    // 摘登记必须复用统一收口（清超时器 + 释放跨进程后台租约）：只删 Map 会留下心跳定时器
    // 与租约文件永久续命，CLI/其它进程的删除守卫会一直判定该书仍有导入在途
    clearActiveImport(novelId)
    if (!root) continue
    await updateNovelImportState(root, novelId, 'unfinished', getAppConfigPath()).catch(error => {
      writeLog('warn', 'main', `[import-staging] 任务收尾导入态归一失败 novel=${novelId}: ${describeError(error)}`)
    })
    writeLog('warn', 'main', `[import-staging] 任务 ${taskId} 结束仍有未收口导入，已标记未完成 novel=${novelId}`)
    windowManager?.broadcastNovelsChanged()
  }
}