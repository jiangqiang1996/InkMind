// 小说 CRUD 操作（01-workspace R2/R4/R5）
import { join, sep, dirname, resolve, relative, basename } from 'node:path'
import { mkdir, rm, readFile, writeFile, lstat, readdir } from 'node:fs/promises'
import { existsSync, lstatSync, readdirSync, statSync } from 'node:fs'
import { assertCanonicalPathWithinRoot, filesystemPathKey, withWorkspaceMutationLock, currentWorkspaceMutationGeneration } from './workspace-path-guard.js'
import { withConfigWriteLock } from '../settings/settings-write-queue.js'
import { randomBytes } from 'node:crypto'
import type { NovelItem, NovelImportState, WorkTrack } from '../../shared/types/index.js'
import { resolveProjectKind } from './project-kind.js'
import { normalizeWorkKind, type WorkKind } from '../../shared/work-kind.js'
import { copySourceProjectReference } from './project-reference.js'
import { getTemplateDirectoryPathsForKind, topLevelDirectoryBaseNames } from '../../shared/design-catalog.js'
import { countTxtFiles, STATUS_SCHEMA_VERSION } from './status-store.js'
import { writeJson } from './json-ops.js'
import { C, compiledRegex } from '../../shared/app-config.js'
import { INKMIND_DIR } from '../../shared/protocol.js'
import { writeLog } from '../logger.js'
import { convergeNovelStructure } from './novel-structure-converge.js'
import { findNovelCover } from './novel-cover.js'
import { normalizePathSegmentForCompare } from '../../shared/rel-path.js'
import { hasForeignLiveTaskLease } from './background-lease.js'

import { describeError } from '../../shared/error-text.js'
// AGENTS.md 种子正文模板（写入用户文件的出厂文案；{name} 为展示名占位符）：
// 真源 paths.workspaceInstructionsSeedTemplate，使用点直读 C()

// 小说列表（01-workspace ui-ux.md NovelItem）
// 章节计数缓存（按变更代际判新）：每次刷新对每本书递归 readdir 正文树，无变更的连续刷新
// （建书/导入/删除各触发多个广播，同一动作重复刷新）是纯浪费。代际真源 = 工作空间变更锁
// 获取计数（workspace-path-guard，单点收口全部文件增删改）；不走该锁的变更不改计数：
// 小说删除的条目随书从清单消失，出图写盘与计数无关。
const chapterCountCache = new Map<string, { generation: number; count: number }>()

/** 递归统计指定扩展名文件数（剧本项目用 .script 统计集数；读取失败返回 0） */
async function countFilesWithExt(dirPath: string, ext: string): Promise<number> {
  let entries
  try {
    entries = await readdir(dirPath, { withFileTypes: true })
  } catch {
    return 0
  }
  let total = 0
  for (const entry of entries) {
    const full = join(dirPath, entry.name)
    if (entry.isDirectory()) total += await countFilesWithExt(full, ext)
    else if (entry.isFile() && entry.name.toLowerCase().endsWith(ext)) total += 1
  }
  return total
}

export async function listNovels(workspaceRoot: string, recordsPath: string): Promise<NovelItem[]> {
  const validEntries = await readValidNovelEntries(workspaceRoot, recordsPath)
  // 统计正文目录下 .txt 章节文件数量（无总量上限，续写不受限）；各小说目录相互独立，并行统计
  // （countTxtFiles 内部已对目录缺失/读取失败降级返回 0，Promise.all 不会因单条失败中断）
  // 宽容解析：lastOpenedAt 缺字段或非字符串一律按 null 归一（损坏记录防御 + 可选字段缺省）；
  // createdAt 是下方排序比较器直接调用 localeCompare 的字段（数字/对象会抛 TypeError 拖垮整个
  // 小说列表），必须与同处其它字段同口径归一（id/name 为展示透传、id 在 IPC 边界另有字符串校验）
  const generation = currentWorkspaceMutationGeneration()
  const novels: NovelItem[] = await Promise.all(validEntries.map(async ({ entry, novelPath }) => {
    // 封面位取片：列表响应只报「有没有 + 哪个文件名」，图片字节由 WORKSPACE_COVER_READ 按需读取
    // （不内联二进制，避免每次列表刷新把全部封面搬进渲染层）
    const cover = await findNovelCover(novelPath)
    const kind = resolveProjectKind(entry, novelPath)
    // 计数缓存命中（代际未变）不再递归 readdir：小说数 .txt 政文章节，剧本数 .script 集数
    const cachedCount = chapterCountCache.get(novelPath)
    const chapterCount = cachedCount && cachedCount.generation === generation
      ? cachedCount.count
      : kind === 'screenplay'
        ? await countFilesWithExt(join(novelPath, C().dirNames.screenplayBody), C().dirNames.screenplayBodyFileExt)
        : await countTxtFiles(join(novelPath, C().dirNames.mainText))
    chapterCountCache.set(novelPath, { generation, count: chapterCount })
    return {
      id: entry.id,
      name: entry.name,
      path: novelPath,
      createdAt: typeof entry.createdAt === 'string' ? entry.createdAt : '',
      lastOpenedAt: typeof entry.lastOpenedAt === 'string' ? entry.lastOpenedAt : null,
      chapterCount,
      kind,
      ...(entry.derivedFrom ? { derivedFrom: entry.derivedFrom } : {}),
      ...(cover ? { coverFileName: cover.fileName } : {}),
      // 导入态透传（列表卡片据此禁用点击；打开裁决在主进程开窗入口）
      ...(isValidImportState(entry.importState) ? { importState: entry.importState } : {}),
      // 作者名透传（封面文字渲染消费）：非字符串/空串按缺省归一
      ...(typeof entry.author === 'string' && entry.author.trim() ? { author: entry.author.trim() } : {})
    }
  }))

  // 最近打开优先（未打开过的按创建时间垫底）
  return novels.sort((a, b) => (b.lastOpenedAt ?? b.createdAt ?? '').localeCompare(a.lastOpenedAt ?? a.createdAt ?? ''))
}

/** 仅记录清单（不扫正文/封面）：只取展示名、路径、作者等记录字段时使用。
 *  listNovels 的章节统计与封面扫描分别是「每章一次 stat」与「每个小说一次封面目录读」，
 *  名称查询（打开/导出/统计标签）走全量扫描会让单次点击随章节总数线性变慢。 */
export async function listNovelRecords(workspaceRoot: string, recordsPath: string): Promise<NovelItem[]> {
  const validEntries = await readValidNovelEntries(workspaceRoot, recordsPath)
  const records = validEntries.map(({ entry, novelPath }) => {
    const kind = resolveProjectKind(entry, novelPath)
    return {
      id: entry.id,
      name: entry.name,
      path: novelPath,
      createdAt: typeof entry.createdAt === 'string' ? entry.createdAt : '',
      lastOpenedAt: typeof entry.lastOpenedAt === 'string' ? entry.lastOpenedAt : null,
      chapterCount: 0,
      kind,
      ...(entry.derivedFrom ? { derivedFrom: entry.derivedFrom } : {}),
      ...(isValidImportState(entry.importState) ? { importState: entry.importState } : {}),
      ...(typeof entry.author === 'string' && entry.author.trim() ? { author: entry.author.trim() } : {})
    }
  })
  // 与 listNovels 同序（最近打开优先）：CLI `run` 缺省取第一本等消费方依赖该顺序
  return records.sort((a, b) => (b.lastOpenedAt ?? b.createdAt ?? '').localeCompare(a.lastOpenedAt ?? a.createdAt ?? ''))
}

/** 记录读取 + 路径校验 + 目录存在过滤（listNovels 与 listNovelRecords 共用的前半段） */
async function readValidNovelEntries(
  workspaceRoot: string,
  recordsPath: string,
): Promise<Array<{ entry: NovelItem; novelPath: string }>> {
  const records = await readLocalRecords(recordsPath)
  // readLocalRecords 返回前已做 Array.isArray 强校验，novels 恒为数组，无需 ?? [] 兜底
  const validEntries: Array<{ entry: NovelItem; novelPath: string }> = []
  for (const entry of records.novels) {
    let novelPath: string
    try {
      novelPath = entry.path
      assertNovelPath(workspaceRoot, novelPath, entry.id)
    } catch (err) {
      // 单条坏记录（path 非字符串/非根直接子目录）跳过，不阻断其余小说展示（与下方目录缺失容错一致）
      // 残留记录清理路径：坏记录在列表中不可见，可凭同名 ID 走 deleteNovel 清除配置记录
      writeLog('warn', 'novel-ops', `小说记录无效，已跳过（可通过删除同名记录清理）: ${describeError(err)}`)
      continue
    }
    if (!existsSync(novelPath)) continue
    validEntries.push({ entry, novelPath })
  }
  return validEntries
}

/** 进入小说工作空间时刷新记录的「上次打开时间」（WORKSPACE_OPEN_NOVEL 挂点）。
 *  尽力而为：记录缺失/写盘失败仅留痕，不阻断开窗主流程。
 *  打开同时执行出厂结构收敛（出厂契约已删的产物路径物理清理，幂等）：
 *  记录读取成功才收敛（拿不到 novelPath 就没有清理对象），单路留痕不互相放大 */
export async function touchNovelOpened(novelId: string, recordsPath: string): Promise<void> {
  try {
    let novelPath = ''
    await withConfigWriteLock(async () => {
      const config = await readLocalRecords(recordsPath)
      const record = config.novels.find(novel => novel.id === novelId)
      if (!record) return
      record.lastOpenedAt = new Date().toISOString()
      await writeJson(recordsPath, config)
      novelPath = record.path
    })
    if (!novelPath) return
    try {
      await convergeNovelStructure(novelPath)
    } catch (err) {
      console.error('[novel-ops] 出厂结构收敛失败（不阻断开窗）:', err)
    }
  } catch (err) {
    console.error('[novel-ops] 上次打开时间更新失败（不阻断开窗）:', err)
  }
}

/** 路径分隔符/遍历符检测正则（workspace.ts IPC 校验共用，单一来源；validation.pathTraversalPattern 真源）。
 *  main 侧禁止模块顶层 C()/new RegExp，惰性取编译缓存 */
export function pathTraversalRegex(): RegExp {
  return compiledRegex(C().validation.pathTraversalPattern)
}

// 工作空间根下非小说的保留目录名：createNovel 会把它们当小说目录播种、
// deleteNovel(deleteFiles) 更会凭未注册 ID 递归删除整个配置/日志目录
//（凭据、权限矩阵、技能全部丢失）——渲染端输入按项目威胁模型视为可伪造，必须在入口拒绝。
// Windows/macOS 默认文件系统大小写不敏感，保留名与书号形态的比较必须使用同一归一口径。
function reservedRootNames(): Set<string> {
  // 全局助手伪会话 ID 一并保留：它经 WindowManager 锚点参与 getNovelCwd 路由，
  // 同名小说会让会话寻址二义（小说窗口事件误投列表窗）。
  // 临时目录同样保留：它由 ensureWorkspaceStructure 在工作空间根幂等创建，供全局助手落临时文件。
  // 漏掉它时收编逻辑会把它当「具备小说目录结构」的空壳目录登记成小说。
  const names = [INKMIND_DIR, C().paths.logsDir, C().dirNames.temp, C().globalAssistant.sessionId]
  return new Set(names.map(normalizePathSegmentForCompare))
}

// config.json 读-改-写共用共享串行锁（真源 settings-write-queue.withConfigWriteLock，见顶部 import）：
// 本模块的记录写与应用配置的其它读-改-写路径（theme.ts 主题保存、settings.ts 作者名/迁移）
// 必须共用同一条队列——各持一把锁并存等于无锁，并发整档重写会互相覆盖丢记录。
// 队尾恒 settle 以延续队列，rejection 语义保留给调用方

/** 展示书名校验（name 域与路径域彻底分离：不落盘为路径，路径类规则全部撤出）。
 *  空/缺省回退占位名 C().app.untitledNovelName；允许重名（底层存储靠随机目录 ID 隔离） */
export function validateNovelDisplayName(name?: string | null): string {
  const trimmed = typeof name === 'string' ? name.trim() : ''
  if (!trimmed) return C().app.untitledNovelName
  if (trimmed.includes('\0')) throw new Error('小说名称无效')
  if (trimmed.length > C().validation.novelNameMaxLength) throw new Error(`小说名称不能超过 ${C().validation.novelNameMaxLength} 字符`)
  return trimmed
}

/** 作者名展示域校验：trim；空串=清除（回落全局默认作者名）；上限 validation.authorNameMaxLength */
export function validateAuthorName(author?: string | null): string {
  const trimmed = typeof author === 'string' ? author.trim() : ''
  if (trimmed.includes('\0')) throw new Error('作者名无效')
  if (trimmed.length > C().validation.authorNameMaxLength) throw new Error(`作者名不能超过 ${C().validation.authorNameMaxLength} 字符`)
  return trimmed
}

/** 随机小说目录 ID（书号解耦单源）：<前缀><hex>，配置真源 app.novelDirId。
 *  existsSync 查重循环，超 maxAttempts 抛中文错误（随机碰撞概率上不可达，留痕即可） */
export function generateNovelDirId(workspaceRoot: string): string {
  const { prefix, randomBytes: bytes, maxAttempts } = C().app.novelDirId
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const id = `${prefix}${randomBytes(bytes).toString('hex')}`
    if (!existsSync(join(workspaceRoot, id)) && !reservedRootNames().has(normalizePathSegmentForCompare(id))) return id
  }
  // 随机碰撞概率上不可达；真发生即环境异常（熵源/目录被占满），留痕供日志定位
  writeLog('error', 'novel-ops', `生成小说目录 ID 连续 ${maxAttempts} 次碰撞（root=${workspaceRoot}）`)
  throw new Error('生成小说目录 ID 失败：连续多次碰撞，请重试')
}

/** 目录名是否为出厂书号形态（<prefix> + randomBytes×2 位 hex，单一真源 app.novelDirId）。
 *  isValidNovelId 只挡非法字符、路径分隔与保留名，任意普通目录名（「素材」「MyNovels」）都能通过，
 *  据此收编会把用户的无关目录当小说登记；形态不符时改由目录结构这条证据裁决。
 *  main 侧禁止模块顶层 C()，故惰性取真源 */
export function isNovelDirIdShape(dirName: string): boolean {
  const { prefix, randomBytes: bytes } = C().app.novelDirId
  if (!dirName.startsWith(prefix)) return false
  const hex = dirName.slice(prefix.length)
  if (hex.length !== bytes * 2) return false
  for (const ch of hex) {
    const lower = ch.toLowerCase()
    if (!((lower >= '0' && lower <= '9') || (lower >= 'a' && lower <= 'f'))) return false
  }
  return true
}

/** 目录内是否具备小说目录结构（纯程序识别，目录里一个文件都不要求存在）：
 *  命中任意一个小说顶层目录名（清单 designCatalog 根节点：设计/伏笔/总纲/卷纲/章纲/正文/资料库）即认定。
 *  文件系统层面的证据（status.json、会话、台账、AGENTS.md）一概不作识别条件——
 *  旧工作空间里被清理过的书目录只剩空壳是常态，凭「缺文件」否掉整本等于逼用户重新导入一遍 */
function hasNovelDirectoryStructure(novelPath: string): boolean {
  let names: string[]
  try {
    names = readdirSync(novelPath)
  } catch {
    // 目录读不到（权限/已被移走）：无结构证据可采，交给书号形态那条判
    return false
  }
  const topLevel = topLevelDirectoryBaseNames()
  return names.some(name => topLevel.has(name))
}

/** 纯程序识别「这是一本小说」（两条并列证据，任一成立即认定，全程零模型参与）：
 *  ① 目录名是出厂书号形态——该名字空间由应用独占，最强信号，目录被清空也不失效；
 *  ② 目录内含小说顶层目录结构——书号丢失或目录被改名时靠结构认出。
 *  两条都要求「工作空间的直接子目录」且不是保留名（调用方在扫根时已过滤）。 */
function isRecognizedNovelDir(dirName: string, novelPath: string): boolean {
  return isNovelDirIdShape(dirName) || hasNovelDirectoryStructure(novelPath)
}

function validateNovelId(novelId: string): string {
  // 非法字符正则真源 validation.novelIdForbiddenChars（transfer 段近缘键语义不同不共用）
  if (!novelId || novelId.includes('\0') || pathTraversalRegex().test(novelId) || compiledRegex(C().validation.novelIdForbiddenChars).test(novelId) || novelId.length > C().validation.novelNameMaxLength) throw new Error('无效的小说 ID')
  // 单点 '.' 会被 join(workspaceRoot, '.') 归一为工作空间根本身：
  // deleteNovel(deleteFiles) 凭 '.' 会递归删除整个工作空间
  if (novelId === '.') throw new Error('无效的小说 ID')
  // 保留目录名不得作为 ID，堵住 deleteNovel 整目录删除系统配置的缺口
  if (reservedRootNames().has(normalizePathSegmentForCompare(novelId))) throw new Error('无效的小说 ID')
  return novelId
}

/** validateNovelId 的布尔形态（迁移等「跳过并留痕」场景用，不得另写规则副本） */
export function isValidNovelId(novelId: string): boolean {
  try { validateNovelId(novelId); return true } catch { return false }
}

/** 剧本轨种子：目录与小说同构（顶层没有 剧本/ 一层）：设计/剧本设定、设计/角色设计、
 *  设计/视觉资产/{角色,场景,道具}、伏笔/{连续性台账.md} 与三份设定文件；已存在不覆盖。 */
async function seedScreenplayTrack(novelPath: string): Promise<string[]> {
  const d = C().dirNames
  await mkdir(join(novelPath, d.design, d.screenplaySettingsDir), { recursive: true })
  await mkdir(join(novelPath, d.design, d.characterDesign), { recursive: true })
  await mkdir(join(novelPath, d.design, d.screenplayVisualAssetsDir, d.screenplayVisualAssetsCharacterDir), { recursive: true })
  await mkdir(join(novelPath, d.design, d.screenplayVisualAssetsDir, d.screenplayVisualAssetsSceneDir), { recursive: true })
  await mkdir(join(novelPath, d.design, d.screenplayVisualAssetsDir, d.screenplayVisualAssetsPropDir), { recursive: true })
  await mkdir(join(novelPath, d.foreshadow), { recursive: true })
  const seeds: Array<{ rel: string; content: string }> = [
    { rel: `${d.design}/${d.screenplaySettingsDir}/${d.screenplaySettingsFile}`, content: C().screenplay.settingsTemplate },
    { rel: `${d.design}/${d.characterDesign}/${d.screenplayCharacterFile}`, content: C().screenplay.characterTemplate },
    { rel: `${d.foreshadow}/${d.screenplayContinuityFile}`, content: C().screenplay.continuityTemplate },
  ]
  const created: string[] = []
  for (const seed of seeds) {
    const target = join(novelPath, ...seed.rel.split('/'))
    assertCanonicalPathWithinRoot(novelPath, target, { allowMissing: true, blockConfig: true })
    try {
      await writeFile(target, seed.content, { encoding: 'utf-8', flag: 'wx' })
      created.push(seed.rel)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err
    }
  }
  return created
}

// 新建作品（小说 / 剧本两套完全独立的目录结构；目录名=随机 ID 终身不变，name 仅展示可后改、允许重名）。
// kind 创建时固化，不能互相转换；选择 sourceNovelId 时把来源作品必要产物复制到新项目 资料库/来源参考。
export async function createNovel(workspaceRoot: string, data: {
  name?: string
  author?: string
  kind?: WorkTrack
  sourceNovelId?: string
}, recordsPath: string): Promise<NovelItem> {
  const name = validateNovelDisplayName(data.name)
  const kind: WorkKind | null = data.kind === undefined ? 'novel' : normalizeWorkKind(data.kind)
  if (!kind) throw new Error('作品类型无效（只能是 novel 或 screenplay）')
  const novelId = generateNovelDirId(workspaceRoot)
  const novelPath = join(workspaceRoot, novelId)
  // 目录创建前也走 canonical 根围栏：工作空间根下的别名/链接不能被 init 目录树跟随。
  assertCanonicalPathWithinRoot(workspaceRoot, novelPath, { allowMissing: true, blockConfig: true })

  // 从预设目录清单生成初始目录路径（小说 / 剧本各自独立结构）
  const dirs = getTemplateDirectoryPathsForKind(kind)

  let derivedFrom: { id: string; name: string; kind: WorkTrack } | undefined
  let sourceCopy: { targetDir: string; copiedFiles: number } | undefined
  try {
    for (const dir of dirs) {
      await mkdir(join(novelPath, dir), { recursive: true })
    }

    // 创建 .inkmind 目录（状态标记与版本历史存储）
    await mkdir(join(novelPath, INKMIND_DIR), { recursive: true })

    const now = new Date().toISOString()

    // 初始化 status.json（锁定台账：文件/目录分表）
    await writeJson(join(novelPath, INKMIND_DIR, C().paths.novelStatusFile), {
      schemaVersion: STATUS_SCHEMA_VERSION,
      files: {},
      directories: {}
    })

    // 创建 AGENTS.md（作品工作空间级代理指令 ADR-015；除它之外所有目录初始为空。
    // 标题用展示名；后续改名不回写本文件——用户可编辑文件所有权归用户）
    const instructionsPath = join(novelPath, C().paths.workspaceInstructionsFile)
    assertCanonicalPathWithinRoot(novelPath, instructionsPath, { allowMissing: true, blockConfig: true })
    await writeFile(instructionsPath, C().paths.workspaceInstructionsSeedTemplates[kind].replace('{name}', () => name), { encoding: 'utf-8', flag: 'wx' })
    // 剧本项目骨架：设计/剧本设定、设计/角色设计、设计/视觉资产、伏笔/连续性台账（已存在不覆盖）
    if (kind === 'screenplay') await seedScreenplayTrack(novelPath)

    // 跨类型创作补偿：基于已有反类型作品复制必要产物到 资料库/来源参考
    const sourceId = typeof data.sourceNovelId === 'string' ? data.sourceNovelId.trim() : ''
    if (sourceId) {
      const records = await readLocalRecords(recordsPath)
      const source = records.novels.find(item => item.id === sourceId)
      if (!source) throw new Error('来源作品不存在或已从列表移除')
      assertNovelPath(workspaceRoot, source.path, source.id)
      const sourceKind = resolveProjectKind(source, source.path)
      if (sourceKind === kind) {
        throw new Error(`来源作品《${source.name}》与新建作品类型相同；转换参考仅在小说与剧本之间建立`)
      }
      const copied = await copySourceProjectReference({
        sourcePath: source.path,
        targetPath: novelPath,
        sourceKind,
        sourceName: source.name,
        sourceId: source.id,
        targetKind: kind,
      })
      sourceCopy = { targetDir: copied.targetDir, copiedFiles: copied.copiedFiles }
      derivedFrom = { id: source.id, name: source.name, kind: sourceKind }
    }

    // author trim 非空才落记录（契约 §2：空/缺省时消费方回退全局 defaultAuthorName，不落空串字段）
    const author = validateAuthorName(data.author)
    const novel: NovelItem = {
      id: novelId,
      name,
      path: novelPath,
      createdAt: now,
      lastOpenedAt: null,
      chapterCount: 0,
      kind,
      ...(derivedFrom ? { derivedFrom } : {}),
      ...(author ? { author } : {})
    }
    // 记录读-改-写入锁（与 deleteNovel/touchNovelOpened/导入注册共用一把锁）：并发写入不互相覆盖丢记录
    await upsertNovelRecord(novel, recordsPath)
    // 创建留痕（项目规则：关键数据动作凭日志文件可回溯）
    writeLog('info', 'novel-ops', `作品已创建: id=${novelId} name=${name} kind=${kind}${derivedFrom ? ` source=${derivedFrom.id}` : ''}${sourceCopy ? ` copiedFiles=${sourceCopy.copiedFiles}` : ''}`)
    return novel
  } catch (err) {
    // 初始化失败时清理已创建的 novelPath
    try {
      await rm(novelPath, { recursive: true, force: true })
    } catch {
      // 清理失败时忽略，避免掩盖原始错误
    }
    throw new Error(`创建作品失败：${(err as Error).message}`, { cause: err })
  }
}

/** 导入态校验（记录可被手改：非法值一律按缺省处理，绝不让坏值进入开窗裁决） */
export function isValidImportState(value: unknown): value is NovelImportState {
  return value === 'importing' || value === 'unfinished'
}

/** 小说导入态更新（置备/收口的唯一记录写入口；state=undefined 即清除导入态字段）：
 *  记录不存在抛中文错误，与 updateNovelMeta 同口径（调用方广播列表自愈） */
export async function updateNovelImportState(
  workspaceRoot: string,
  novelId: string,
  state: NovelImportState | undefined,
  recordsPath: string,
): Promise<void> {
  validateNovelId(novelId)
  await withConfigWriteLock(async () => {
    const config = await readLocalRecords(recordsPath)
    const record = config.novels.find(novel => novel.id === novelId)
    if (!record) throw new Error('小说记录不存在')
    assertNovelPath(workspaceRoot, record.path, novelId)
    if (state === undefined) delete record.importState
    else record.importState = state
    await writeJson(recordsPath, config)
  })
}

/** 启动自愈：把上一进程遗留的 importing 记录归一为 unfinished。
 *  在途导入只存在于内存登记里，进程重启后没有任何导入还在跑；不归一会让这些书永远打不开。 */
export async function healStalledImportStates(recordsPath: string): Promise<number> {
  const isLiveImport = (novel: NovelItem): boolean => (
    typeof novel.path === 'string' && novel.path !== '' && hasForeignLiveTaskLease(novel.path)
  )
  const config = await readLocalRecords(recordsPath)
  const stalled = config.novels.filter(novel => novel.importState === 'importing' && !isLiveImport(novel))
  if (stalled.length === 0) return 0
  await withConfigWriteLock(async () => {
    const fresh = await readLocalRecords(recordsPath)
    for (const novel of fresh.novels) {
      if (novel.importState === 'importing' && !isLiveImport(novel)) novel.importState = 'unfinished'
    }
    await writeJson(recordsPath, fresh)
  })
  writeLog('info', 'novel-ops', `导入态自愈：${stalled.length} 本上次未收口的导入已标记为未完成`)
  return stalled.length
}

/** 书籍信息更新（书名/作者名，书号解耦后的唯一改名入口）：只动 novels.json 记录的展示字段，
 *  目录、id 与一切 novelId 锚定数据（会话键/工作流/台账）零迁移。
 *  patch.name 提供则更新书名（允许重名）；patch.author 提供则更新作者名（空串=清除字段，回落全局默认）。
 *  记录不存在抛中文错误（调用方经 broadcastNovelsChanged 让渲染层刷新自愈） */
export async function updateNovelMeta(workspaceRoot: string, novelId: string, patch: { name?: string; author?: string }, recordsPath: string): Promise<NovelItem> {
  validateNovelId(novelId)
  const nextName = patch.name === undefined ? undefined : validateNovelDisplayName(patch.name)
  const nextAuthor = patch.author === undefined ? undefined : validateAuthorName(patch.author)
  if (nextName === undefined && nextAuthor === undefined) throw new Error('未提供任何更新字段')
  return withConfigWriteLock(async () => {
    const config = await readLocalRecords(recordsPath)
    const record = config.novels.find(novel => novel.id === novelId)
    if (!record) throw new Error('小说记录不存在')
    // 路径可信度先于一切修改与落盘：记录 path 损坏时本次更新整体不落盘（失败即整体不生效），
    // 先落盘后校验会让调用方按失败处理、数据却已改变且无回滚
    assertNovelPath(workspaceRoot, record.path, novelId)
    if (nextName !== undefined) record.name = nextName
    if (nextAuthor !== undefined) {
      if (nextAuthor) record.author = nextAuthor
      else delete record.author
    }
    await writeJson(recordsPath, config)
    // 返回记录快照（chapterCount 由 listNovels 现算，此处透传记录值即可——消费方只取 name/author）
    return { ...record, path: record.path }
  })
}

/** 单条记录查询（渲染层展示名数据源 WORKSPACE_GET_NOVEL）：不存在返回 null（渲染层回退占位名） */
export async function getNovelRecord(workspaceRoot: string, novelId: string, recordsPath: string): Promise<NovelItem | null> {
  validateNovelId(novelId)
  const config = await readLocalRecords(recordsPath)
  const record = config.novels.find(novel => novel.id === novelId)
  if (!record) return null
  assertNovelPath(workspaceRoot, record.path, novelId)
  // 与 listNovels 同口径归一可选字段：打开/导出/CLI 都消费该记录，缺字段时不得把
  // undefined 传给排序键或导出清单（旧记录可能没有 createdAt/chapterCount）
  const { author, importState, ...rest } = record
  const normalizedAuthor = typeof author === 'string' ? author.trim() : ''
  const kind = resolveProjectKind(record, record.path)
  return {
    ...rest,
    path: record.path,
    kind,
    createdAt: typeof record.createdAt === 'string' ? record.createdAt : '',
    lastOpenedAt: typeof record.lastOpenedAt === 'string' ? record.lastOpenedAt : null,
    chapterCount: Number.isFinite(record.chapterCount) ? record.chapterCount : 0,
    ...(isValidImportState(importState) ? { importState } : {}),
    ...(normalizedAuthor ? { author: normalizedAuthor } : {}),
  }
}
/** 按工作空间根下目录名反查小说记录（全局会话写 `<novelDir>/...` 形态路径的小说归属单一入口）：
 *  目录名即记录 id（书号解耦：目录名=随机 ID），形态非法或记录缺失返回 null（调用方按未命中回落）。
 *  Windows/macOS 文件系统大小写不敏感：`NV-AB…` 与记录 `nv-ab…` 指向同一物理目录，比较必须按
 *  文件系统身份归一——只做精确比较会让大写拼写的路径绕过小说归属重键，进而跳过该书文件锁、
 *  正文车道与版本库（写进同一物理文件却落到工作空间级台账）。 */
export async function resolveNovelByDirName(workspaceRoot: string, dirName: string, recordsPath: string): Promise<NovelItem | null> {
  if (!isValidNovelId(dirName)) return null
  const exact = await getNovelRecord(workspaceRoot, dirName, recordsPath)
  if (exact) return exact
  const key = normalizePathSegmentForCompare(dirName)
  const config = await readLocalRecords(recordsPath)
  const record = config.novels.find(novel => normalizePathSegmentForCompare(novel.id) === key)
  if (!record) return null
  return getNovelRecord(workspaceRoot, record.id, recordsPath)
}

/** 小说记录 upsert（按 id 去重后追加）：createNovel 与小说导入（fs/transfer）共用的记录写入单一入口。
 *  读-改-写经共享串行锁（withConfigWriteLock），并发创建/删除/导入整档重写不互相覆盖丢记录 */
export async function upsertNovelRecord(novel: NovelItem, recordsPath: string): Promise<void> {
  await withConfigWriteLock(async () => {
    const config = await readLocalRecords(recordsPath)
    // 按 id 去重后追加：目录被外部删除后重建同名小说时，顺带清除陈旧记录，避免首页出现重复条目
    config.novels = [...config.novels.filter(n => n.id !== novel.id), novel]
    await mkdir(dirname(recordsPath), { recursive: true })
    await writeJson(recordsPath, config)
  })
}

/** 收编展示名：取小说根 AGENTS.md 的首个一级标题（createNovel 建书时写入的展示名）。
 *  文件缺失/读失败/首行非标题一律回退空串，由 validateNovelDisplayName 落占位名 */
async function readAdoptedNovelName(novelPath: string): Promise<string> {
  let raw: string
  try {
    raw = await readFile(join(novelPath, C().paths.workspaceInstructionsFile), 'utf-8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      writeLog('warn', 'novel-ops', `小说指令文件读取失败，展示名回退占位: ${novelPath} (${describeError(err)})`)
    }
    return ''
  }
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim()
    // 空行跳到首个非空行；首个非空行不是标题即认为没有可用展示名，不再往下找
    if (!trimmed) continue
    if (!trimmed.startsWith('#')) break
    return trimmed.replace(/^#+\s*/, '').trim()
  }
  return ''
}

/** 收编创建时间：目录创建时间（birthtime 缺失时回退 mtime）；取不到即留空串，
 *  listNovels 的排序把空值垫底（未知时间不冒充最新），不伪造时间 */
function readAdoptedCreatedAt(novelPath: string): string {
  try {
    const info = statSync(novelPath)
    const ms = info.birthtimeMs > 0 ? info.birthtimeMs : info.mtimeMs
    return ms > 0 ? new Date(ms).toISOString() : ''
  } catch (err) {
    writeLog('warn', 'novel-ops', `小说目录创建时间读取失败，按未知时间收编: ${novelPath} (${describeError(err)})`)
    return ''
  }
}

/** 工作空间根下已有、尚未登记的小说目录（选择旧工作空间时的收编面，纯程序识别）。
 *  识别口径：工作空间根的直接子目录（readdir 的 Dirent，天然排除文件与符号链接）、
 *  非保留目录名、且命中「书号形态 / 小说目录结构」任一证据（isRecognizedNovelDir）；
 *  目录里缺 status.json、AGENTS.md、会话与台账一概不影响识别。
 *  已登记的 id 幂等跳过，重复调用零副作用。
 *  根目录读不到或单条目录取名/取时失败：整批或逐条跳过并留痕，绝不阻断启动与迁移主链 */
export async function scanUnregisteredNovels(workspaceRoot: string, registeredIds: Iterable<string>): Promise<NovelItem[]> {
  // 已登记 id 与目录名按平台的目录名归一口径比较：Windows/macOS 默认大小写不敏感，
  // 用户在工作空间里做一次「只改大小写」的目录改名后，原字符串比较会把同一本书再收编一份
  // （两条记录指向同一目录；删其中一条并删文件，另一条就成了指向已删目录的幽灵记录）
  const known = new Set([...registeredIds].map(normalizePathSegmentForCompare))
  let entries: Array<{ name: string; isDirectory(): boolean }>
  try {
    entries = await readdir(workspaceRoot, { withFileTypes: true })
  } catch (err) {
    writeLog('warn', 'novel-ops', `工作空间根目录读取失败，跳过小说收编: ${workspaceRoot} (${describeError(err)})`)
    return []
  }
  const adopted: NovelItem[] = []
  for (const entry of entries) {
    const dirName = entry.name
    if (!entry.isDirectory() || known.has(normalizePathSegmentForCompare(dirName))) continue
    // isValidNovelId 内部已含保留目录名判定（validateNovelId 走同一份 reservedRootNames + 同一归一化比较），
    // 此处不再重复判定
    if (!isValidNovelId(dirName)) continue
    const novelPath = join(workspaceRoot, dirName)
    if (!isRecognizedNovelDir(dirName, novelPath)) continue
    let name: string
    try {
      name = validateNovelDisplayName(await readAdoptedNovelName(novelPath))
    } catch (err) {
      // 展示名超长等校验失败：跳过该本并留痕（其余目录照常收编），不因一本坏数据丢掉整批
      writeLog('warn', 'novel-ops', `小说展示名非法，跳过收编: ${dirName} (${describeError(err)})`)
      continue
    }
    const adoptedKind = resolveProjectKind(null, novelPath)
    adopted.push({
      id: dirName,
      name,
      path: novelPath,
      createdAt: readAdoptedCreatedAt(novelPath),
      lastOpenedAt: null,
      chapterCount: 0,
      kind: adoptedKind
    })
    writeLog('info', 'novel-ops', `收编工作空间已有小说目录: id=${dirName} name=${name} root=${workspaceRoot}`)
  }
  if (adopted.length > 0) writeLog('info', 'novel-ops', `工作空间小说目录收编完成: 共 ${adopted.length} 本 root=${workspaceRoot}`)
  return adopted
}

/** 收编结果并入小说记录（纯函数，调用方据此判定是否需要落盘）：
 *  已登记 id 幂等跳过（与 scanUnregisteredNovels 同一平台归一化口径：大小写不敏感的平台上
 *  只改大小写的目录名指向同一物理目录，不得登记两份），无新增时原样返回入参引用
 *  （引用相等即「零变化」信号） */
export function mergeAdoptedNovelRecords(existing: NovelItem[], adopted: NovelItem[]): NovelItem[] {
  if (adopted.length === 0) return existing
  const known = new Set(existing.map(novel => normalizePathSegmentForCompare(novel.id)))
  const fresh = adopted.filter(novel => !known.has(normalizePathSegmentForCompare(novel.id)))
  return fresh.length === 0 ? existing : [...existing, ...fresh]
}

/** 批量删除的逐本结果：deleted=已删除的 novelId；failed=未删除项及中文原因。
 *  批量删除里「删盘不可回滚」，隐藏失败项会让用户以为全部删除成功，故逐本回报 */
export interface NovelDeletionReport {
  deleted: string[]
  failed: Array<{ novelId: string; reason: string }>
}

/** 错误取中文原因（非 Error 异常按字符串兜底，渲染层直接展示） */
function reasonOf(error: unknown): string {
  return describeError(error)
}

/** 单本删除的锁内实现（记录写锁由调用方持有）：校验 → 路径可信度复核 → 可选删盘 → 摘记录落盘。
 *  失败一律抛中文错误（记录不存在/路径非普通目录等），调用方决定整批中止还是逐本隔离 */
async function removeNovelLocked(
  workspaceRoot: string,
  novelId: string,
  deleteFiles: boolean,
  recordsPath: string,
  config: { novels: NovelItem[] }
): Promise<void> {
  const record = config.novels.find((novel) => novel.id === novelId)
  if (!record) throw new Error('小说不存在')
  let pathTrusted = true
  try {
    assertNovelPath(workspaceRoot, record.path, novelId)
  } catch (error) {
    // 记录存在但路径身份不可信：只清理配置记录，绝不对未验证路径执行递归删除。
    pathTrusted = false
    writeLog('warn', 'novel-ops', `小说记录路径无效，仅删除配置记录、不动磁盘文件: ${reasonOf(error)}`)
  }
  const commitRecord = async (): Promise<void> => {
    const nextConfig = { ...config, novels: config.novels.filter((novel) => novel.id !== novelId) }
    await mkdir(dirname(recordsPath), { recursive: true })
    await writeJson(recordsPath, nextConfig)
    // 落盘成功后才更新内存快照：批量删除单本写失败时，后续本的成功写盘不得顺带抹掉失败本的记录
    config.novels = nextConfig.novels
  }
  if (!pathTrusted) {
    await commitRecord()
    return
  }
  // 磁盘路径另取共享 per-path 锁：校验、删除与记录提交同一事务边界
  await withWorkspaceMutationLock(workspaceRoot, record.path, async () => {
    if (deleteFiles) {
      const target = assertCanonicalPathWithinRoot(workspaceRoot, record.path, { allowMissing: true, kind: 'directory' })
      if (target.exists) {
        const info = await lstat(record.path)
        if (info.isSymbolicLink() || !info.isDirectory()) throw new Error('小说路径必须是普通目录')
        // rm 前再次确认真实身份仍为该 novelId 的直接子目录。
        assertNovelPath(workspaceRoot, record.path, novelId)
        await rm(record.path, { recursive: true, force: false })
        // 章节计数缓存条目随书退场（不清理会残留指向已删路径的陈旧键）
        chapterCountCache.delete(record.path)
      } else {
        writeLog('warn', 'novel-ops', `小说目录已不存在，仅清理配置记录: id=${novelId}`)
      }
    }
    await commitRecord()
    writeLog('info', 'novel-ops', `小说已删除: id=${novelId} name=${record.name} deleteFiles=${deleteFiles}`)
  })
}

// 删除小说（R4：可选删除目录文件）
export async function deleteNovel(workspaceRoot: string, novelId: string, deleteFiles: boolean, recordsPath: string): Promise<void> {
  validateNovelId(novelId)
  // 记录读-改-写（含磁盘删除）整体入锁
  await withConfigWriteLock(async () => {
    const config = await readLocalRecords(recordsPath)
    await removeNovelLocked(workspaceRoot, novelId, deleteFiles, recordsPath, config)
  })
}

/** 批量删除小说（列表页多选删除）：逐本独立事务，单本失败不影响其余本完成。
 *  与 deleteNovel 共用 removeNovelLocked，差别只在失败语义——批量不抛错而是逐本回报原因。
 *  非法 ID、记录缺失、目录非普通目录等都只落在该本的 failed 上；ids 去重后逐个处理 */
export async function deleteNovels(
  workspaceRoot: string,
  novelIds: readonly string[],
  deleteFiles: boolean,
  recordsPath: string
): Promise<NovelDeletionReport> {
  const targets = [...new Set(novelIds)]
  const report: NovelDeletionReport = { deleted: [], failed: [] }
  if (targets.length === 0) return report
  await withConfigWriteLock(async () => {
    const config = await readLocalRecords(recordsPath)
    for (const novelId of targets) {
      try {
        validateNovelId(novelId)
        await removeNovelLocked(workspaceRoot, novelId, deleteFiles, recordsPath, config)
        report.deleted.push(novelId)
      } catch (error) {
        const reason = reasonOf(error)
        report.failed.push({ novelId, reason })
        writeLog('error', 'novel-ops', `小说删除失败: id=${novelId} deleteFiles=${deleteFiles} reason=${reason}`)
      }
    }
  })
  return report
}

async function readLocalRecords(path: string): Promise<{ novels: NovelItem[] }> {
  let raw: string
  try {
    raw = await readFile(path, 'utf-8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { novels: [] }
    // 读取失败（权限/IO 等）：保留原始错误信息，与「记录损坏」区分
    throw new Error(`读取小说列表记录失败：${(err as Error).message}`, { cause: err })
  }
  let parsed: { novels?: unknown } | null
  try {
    parsed = JSON.parse(raw) as { novels?: unknown } | null
  } catch (err) {
    throw new Error(`小说列表记录损坏：${path}`, { cause: err })
  }
  // 结构校验：novels 必须是数组，否则视为记录损坏；元素级剔除 null/标量/数组与 id 非字符串的坏记录，
  // 避免单条坏记录把列表、删除、自愈等整条链路打成英文 TypeError（id 是路径段归一的必填键）
  if (!Array.isArray(parsed?.novels)) throw new Error(`小说列表记录损坏：${path}`)
  const novels = parsed.novels.filter((entry): entry is NovelItem => (
    entry !== null && typeof entry === 'object' && !Array.isArray(entry)
    && typeof (entry as { id?: unknown }).id === 'string'
    && (entry as { id: string }).id.length > 0
  ))
  // 保留 workspaceRoot/uiPreferences 等其余配置字段：读-改-写入口以此对象整档回写 config.json
  return { ...parsed, novels }
}

export function assertNovelPath(workspaceRoot: string, novelPath: unknown, novelId?: string): void {
  if (typeof novelPath !== 'string' || !novelPath) throw new Error('小说工作空间路径无效')
  const root = resolve(workspaceRoot)
  const candidate = resolve(novelPath)
  const rel = relative(root, candidate)
  // 回拼一致性按文件系统身份键比较：Windows/macOS 上根或目标的大小写变体是同一路径，
  // 裸字符串比较会误拒合法记录
  if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || rel.includes(sep)
    || filesystemPathKey(resolve(root, rel)) !== filesystemPathKey(candidate)) {
    throw new Error('小说工作空间路径必须是全局工作空间根目录的直接子目录')
  }
  const canonical = assertCanonicalPathWithinRoot(root, candidate, { allowMissing: true, blockConfig: true })
  if (novelId !== undefined) {
    // 段级身份归一走单源 normalizePathSegmentForCompare（Win32 尾随点/空格剥离 + 大小写），
    // 与本文件其余目录归属比较（novelId/正文目录）同一口径——内联 lowercase 副本漏掉尾随点剥离
    if (normalizePathSegmentForCompare(basename(candidate)) !== normalizePathSegmentForCompare(novelId)) {
      throw new Error('小说工作空间路径与小说 ID 不一致')
    }
    if (canonical.exists && normalizePathSegmentForCompare(basename(canonical.realPath)) !== normalizePathSegmentForCompare(novelId)) {
      throw new Error('小说工作空间路径真实身份与小说 ID 不一致')
    }
  }
  if (canonical.exists) {
    if (!canonical.isDirectory) throw new Error('小说工作空间路径必须是普通目录')
    // exists 复核与 lstat 之间目录可能被删（删书竞态）：原生 ENOENT 是英文串会直达渲染层
    // toast，归一为与本函数入口一致的中文口径
    let info: import('node:fs').Stats
    try {
      info = lstatSync(candidate)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') throw new Error('小说工作空间路径无效')
      throw err
    }
    if (info.isSymbolicLink()) throw new Error('小说工作空间路径不能是链接')
  }
}
