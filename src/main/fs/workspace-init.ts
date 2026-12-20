// 工作空间初始化（ADR-002/003：首次启动选择 workspace 根目录并记住）
// 配置架构：出厂捆绑 defaults/ 在选择工作空间时一次性种子进工作空间（workspace-seed.ts），
// 此后工作空间副本即运行时真源——技能、代理配置、提示词、模板均可自由修改删除；
// 删除整个工作空间目录 = 恢复出厂设置，下次启动重新引导选择目录并再次种子。
import { join, normalize, parse, resolve, relative, sep, dirname } from 'node:path'
import { readFile, mkdir, cp, rename, rm, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { existsSync } from 'node:fs'
import { app } from 'electron'
import { INKMIND_DIR } from '../../shared/protocol.js'
import { C } from '../../shared/app-config.js'
import { isSafeRelativePath } from '../../shared/rel-path.js'
import type { NovelItem } from '../../shared/types/index.js'
import { writeJson } from './json-ops.js'
import { withConfigWriteLock } from '../settings/settings-write-queue.js'
import { seedWorkspaceDefaults } from './workspace-seed.js'
import { filesystemPathKey } from './workspace-path-guard.js'
import { isValidNovelId, mergeAdoptedNovelRecords, scanUnregisteredNovels, healStalledImportStates, assertNovelPath } from './novel-ops.js'

import { describeError } from '../../shared/error-text.js'
import { writeLog } from '../logger.js'
/** 配置目录回退（app.getPath 不可用时的兜底）：惰性函数——模块顶层固化 homedir 会在
 *  导入时刻求值，测试注入 HOME/单测复位 app 路径后仍取旧值 */
function fallbackConfigDir(): string {
  return join(homedir(), INKMIND_DIR)
}

export function getAppConfigDir(): string {
  try {
    return app.getPath('userData')
  } catch {
    return fallbackConfigDir()
  }
}

export function getAppConfigPath(): string {
  return join(getAppConfigDir(), 'config.json')
}

export interface InkMindConfig {
  workspaceRoot: string | null
  /** 与 novel-ops 写入 config.json 的 NovelItem 记录同源（旧内联副本缺 chapterCount 已漂移） */
  novels: NovelItem[]
  uiPreferences: {
    /** 外观轴：light | dark（严格相等比较，损坏值回落亮色） */
    themeVariant?: string
    /** 配色轴：取值域 = constants theme.palettes，非法值由 theme.ts normalizePalette 回落出厂默认 */
    themePalette?: string
  }
  /** 全局默认作者名（封面文字渲染等消费）；单本小说 NovelItem.author 优先，空/缺省回退此值 */
  defaultAuthorName?: string
}

/** 默认配置工厂：每次返回全新对象，novels/uiPreferences 不与任何模块级常量共享引用（消除共享可变默认值隐患） */
function defaultConfig(): InkMindConfig {
  return { workspaceRoot: null, novels: [], uiPreferences: {}, defaultAuthorName: '' }
}

/** 最小结构校验：类型损坏的字段回退默认值，避免损坏值流向调用方引发非受控错误
 * （initWorkspace / getWorkspaceRoot / readAppConfigStrict 共用的单一来源，勿再手写副本） */
function normalizeConfig(parsed: Partial<InkMindConfig>): InkMindConfig {
  return {
    ...parsed,
    workspaceRoot: typeof parsed.workspaceRoot === 'string' ? parsed.workspaceRoot : null,
    // 元素级过滤：[null,3,"x"] 不得透传为 NovelItem[]（migrateWorkspace 已自防证明元素损坏是现实威胁）
    novels: Array.isArray(parsed.novels) ? parsed.novels.filter(novel => novel !== null && typeof novel === 'object') : [],
    // 数组同样命中 typeof 'object'，须显式排除（与 rebuild 的锁定台账校验同口径）。
    // 内部 themeVariant 不再做类型回退：全链消费方（theme.ts initThemeFromConfig、settings.ts 导入链、
    // 渲染端 useTheme 对账/广播）一律与 'dark'/'light' 严格相等比较，非字符串损坏值天然回落亮色，无抛错路径
    uiPreferences: parsed.uiPreferences && typeof parsed.uiPreferences === 'object' && !Array.isArray(parsed.uiPreferences) ? parsed.uiPreferences : {},
    // defaultAuthorName 消费方（settings.ts AUTHOR_GET / image-service.getEffectiveNovelMeta）对其 ?.trim()，
    // 非字符串损坏值（如数字）会抛英文 TypeError 直达渲染端——此处按本函数口径回退空串
    defaultAuthorName: typeof parsed.defaultAuthorName === 'string' ? parsed.defaultAuthorName : ''
  }
}

/**
 * 工作空间所在卷是否可达：stat 工作空间返回 ENOENT 有两种成因——目录被删（卷仍在）与
 * 卷本身不存在（Windows 盘符拔出、网络盘断开时卷根的 stat 同样是 ENOENT）。
 * 卷根可达才允许按「用户删除工作空间」恢复出厂；卷根不可达一律按暂时不可用保留配置。
 * POSIX 卷根为 /（正常挂载下恒可达）：目录被删时按恢复出厂处理，避免启动被永久阻断。
 */
async function isWorkspaceVolumeReachable(target: string): Promise<boolean> {
  const volumeRoot = parse(resolve(target)).root
  try {
    await stat(volumeRoot)
    return true
  } catch {
    return false
  }
}

export async function initWorkspace(options: { healImportStates?: boolean } = {}): Promise<void> {
  const configDir = getAppConfigDir()
  const configFile = getAppConfigPath()
  // 确保配置目录存在
  if (!existsSync(configDir)) {
    await mkdir(configDir, { recursive: true })
  }

  // 读取或创建配置文件
  let config: InkMindConfig
  try {
    const raw = await readFile(configFile, 'utf-8')
    const parsed = JSON.parse(raw) as Partial<InkMindConfig>
    // 字面量 null / 数组等非对象配置在 normalizeConfig 读取字段时会被静默归一成空配置
    // （数组展开成数字键），必须在入口拒绝，避免后续写回时覆盖原内容
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('配置根不是对象')
    config = normalizeConfig(parsed)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      config = defaultConfig()
      // 唯一写入口（含 mtime 缓存失效）：直写 config.json 会绕开 getWorkspaceRoot 的缓存收口
      await writeAppConfig(config)
    } else {
      console.error('[workspace-init] 配置文件损坏，无法解析:', err)
      throw new Error('工作空间配置文件损坏，请手动检查或删除后重新初始化')
    }
  }

  // 工作空间目录消失的处置区分三种形态，避免把瞬时不可达误判为用户删除而不可逆清空配置：
  // - ENOENT 且所在卷仍可达（同盘目录确被删除）= 恢复出厂设置：清空配置回到未初始化状态，
  //   下次启动重新引导选择目录；
  // - ENOENT 且所在卷不可达（Windows 拔掉移动硬盘/网络盘掉线：卷根本身也 ENOENT）= 目录暂时
  //   不可达，与下面其它 errno 同处置——保留 novels 记录与 workspaceRoot，绝不 writeAppConfig；
  // - 其它 errno（EPERM/EACCES/ENOTDIR 等）= 目录暂时不可达：保留配置，留痕并中止本次初始化
  //   （卷恢复后配置完好）。三条之外绝无「静默清空」路径。
  if (config.workspaceRoot) {
    let workspaceInfo: Awaited<ReturnType<typeof stat>> | null = null
    try {
      workspaceInfo = await stat(config.workspaceRoot)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        if (!(await isWorkspaceVolumeReachable(config.workspaceRoot))) {
          console.error('[workspace-init] 工作空间所在卷不可达（外部卷未挂载或网络盘掉线），保留配置并中止本次初始化:', config.workspaceRoot)
          throw new Error('工作空间目录暂时不可达（外部卷未挂载或权限受限），配置已保留，请恢复后重试')
        }
        console.warn('[workspace-init] 工作空间目录已不存在，恢复出厂设置:', config.workspaceRoot)
        config = defaultConfig()
        await writeAppConfig(config)
      } else {
        console.error('[workspace-init] 工作空间目录暂时不可达，保留配置并中止本次初始化:', config.workspaceRoot, err)
        throw new Error('工作空间目录暂时不可达（外部卷未挂载或权限受限），配置已保留，请恢复后重试')
      }
    }
    // stat 成功但目标不是目录（被同名文件占据，手工改坏/外部占用）：放行会让
    // ensureWorkspaceStructure 的 mkdir 以英文 ENOTDIR 直达启动兜底。按「暂不可用」处置——
    // 保留配置与既有 novels，留痕并以中文原因中止，用户可自行移除该文件后重启
    if (workspaceInfo && !workspaceInfo.isDirectory()) {
      console.error('[workspace-init] 工作空间路径不是目录（被同名文件占据），保留配置并中止本次初始化:', config.workspaceRoot)
      throw new Error('工作空间路径不是目录（被同名文件占据），配置已保留，请移除该文件后重试')
    }
  }

  // 首次启动保留未配置状态，由列表页引导用户选择目录。
  if (config.workspaceRoot) {
    await ensureWorkspaceStructure(config.workspaceRoot, options)
    // 这里刻意不收编工作空间里未登记的小说目录：列表登记只经用户显式「扫描工作空间」（adoptUnregisteredNovels）。
    // 启动时自动收编会让「删除小说且不删文件」的下次启动把已删的书复活——用户已经表达过「不在这本书的列表里」，
    // 那是列表语义的一次显式裁决，不得被任何后台动作推翻（删除即删除，想找回由用户自己点扫描）。
  }
  // 启动路径刚完整读过 config.json：把结果直接灌进 getWorkspaceRoot 的 mtime 缓存，
  // 紧随其后的 workspace 初始化/建窗/主题读取不再为同一份文件再读一遍（写盘已在上方完成后 stat）。
  try {
    workspaceRootCache = { mtimeMs: (await stat(configFile)).mtimeMs, root: config.workspaceRoot }
  } catch {
    workspaceRootCache = null
  }
}

/** 手动扫描工作空间并收编未登记的小说目录（列表页「扫描工作空间」入口）：
 *  识别口径纯程序（书号形态 或 小说顶层目录结构），零模型参与；既有记录的 path 一律不碰，
 *  只按 id 追加缺失条目。零新增时零写盘，重复点击幂等。
 *  本函数是「未登记目录 → 小说记录」的唯一入口（启动与迁移都不再自动收编，见 initWorkspace 注释）。 */
export async function adoptUnregisteredNovels(workspaceRoot: string): Promise<NovelItem[]> {
  // 读-扫描-写整体并入 config.json 共享写队列（与 theme/AUTHOR_SAVE/novel-ops 记录写同一条）：
  // 扫描耗时期间并发的主题/作者名/建书删除不会被启动快照整档覆盖（静默丢失更新）
  return withConfigWriteLock(async () => {
    const config = await readAppConfigStrict()
    const adopted = await scanUnregisteredNovels(workspaceRoot, config.novels.map(novel => novel.id))
    const novels = mergeAdoptedNovelRecords(config.novels, adopted)
    if (novels === config.novels) return adopted
    await writeAppConfig({ ...config, novels })
    return adopted
  })
}

/** getWorkspaceRoot 的 mtime 缓存：settings 25+ 处理器、每轮对话、每工作流阶段都调用，
 *  此前每次全量 readFile+JSON.parse config.json。mtime 未变直接复用——用户手工改配置
 *  （mtime 变化）自动失效，语义与每次重读一致 */
let workspaceRootCache: { mtimeMs: number; root: string | null } | null = null

export async function getWorkspaceRoot(): Promise<string | null> {
  const configFile = getAppConfigPath()
  let mtimeMs: number
  try {
    mtimeMs = (await stat(configFile)).mtimeMs
  } catch (err) {
    // 配置文件不存在（首次启动）为正常路径；stat 的其它故障（权限/句柄）留痕便于排查
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') console.error('[workspace-init] 配置读取失败:', err)
    workspaceRootCache = null
    return null
  }
  if (workspaceRootCache && workspaceRootCache.mtimeMs === mtimeMs) return workspaceRootCache.root
  try {
    const raw = await readFile(configFile, 'utf-8')
    // 与 initWorkspace / readAppConfigStrict 的结构校验同源（normalizeConfig）：损坏配置中的非字符串 root 不得流向调用方拼路径
    const root = normalizeConfig(JSON.parse(raw) as Partial<InkMindConfig>).workspaceRoot
    // 缓存记读前取得的 mtime：读盘窗口期文件被改写时缓存 mtime 早于磁盘实际值，下次调用失配重载
    workspaceRootCache = { mtimeMs, root }
    return root
  } catch (err) {
    // 读盘竞态（stat 后被删）按未配置处理；损坏 JSON/权限故障留痕（此前静默吞错，配置损坏无从排查）
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') console.error('[workspace-init] 配置读取失败:', err)
    workspaceRootCache = null
    return null
  }
}

// 确保工作空间结构与出厂数据种子（ADR-004/005）
// 三段幂等：目录补齐 → 出厂种子（首次全量 / 已有工作空间增量交付）→ 配置修复
// （缺失或损坏的出厂配置与技能包从捆绑恢复落盘，损坏原件先备份；用户按删除语义移除的内容不复活）
// 导出供「恢复出厂设置」复用：清盘后走同一条种子/修复链路，与启动初始化同源。
export async function ensureWorkspaceStructure(workspaceRoot: string, options: { healImportStates?: boolean } = {}): Promise<void> {
  const inkmindDir = join(workspaceRoot, INKMIND_DIR)

  // 创建 .inkmind 目录及子目录（agents/ 存代理配置，skills/ 存技能包，local/ 存加密凭据）
  const paths = C().paths
  const subDirs = [
    inkmindDir,
    join(inkmindDir, paths.agentDir),
    join(inkmindDir, paths.skillsDir),
    join(inkmindDir, paths.localDir),
    join(workspaceRoot, C().dirNames.temp),
  ]

  for (const dir of subDirs) {
    if (!existsSync(dir)) {
      await mkdir(dir, { recursive: true })
    }
  }

  // 出厂初始数据一次性种子（技能、代理配置、提示词、模板、模型配置、AGENTS.md）：
  // 种子标记存在即跳过，用户删除的内容重启不复活
  await seedWorkspaceDefaults(workspaceRoot, inkmindDir)
  // 出厂配置修复（缺失/损坏的配置与技能包收敛回出厂基线）已移出建窗关键路径：
  // 首窗不消费任何被修复的配置（小说列表走 novels.json，不在此列），改在主进程
  // index.ts 的首窗可见后台链执行（修复后广播刷新面板）。运行时对损坏的代理矩阵
  // 自带回退出厂捆绑，修复与运行时预热的先后不构成正确性依赖。
  // 导入态自愈：上一进程遗留的「导入中」归一为「未完成」（在途导入只存在于内存登记，
  // 重启后没有任何导入还在跑；不归一会让这些书永远进不去工作空间）
  if (options.healImportStates !== false) {
    await healStalledImportStates(getAppConfigPath()).catch(error => {
      console.warn('[workspace-init] 导入态自愈失败（不影响启动）:', error)
    })
  }
}


/**
 * 严格读取应用配置（读-改-写路径专用）：仅容忍配置文件不存在（ENOENT 回默认配置），
 * 读取/解析失败一律抛出——调用方随后要 writeAppConfig 落盘，若像宽容版一样静默回默认值，
 * 瞬时 EBUSY/损坏时会以默认值覆盖清空用户已有的 novels 与 workspaceRoot（与 migrateWorkspace 读-改-写防御口径一致）
 */
export async function readAppConfigStrict(): Promise<InkMindConfig> {
  let raw: string
  try {
    raw = await readFile(getAppConfigPath(), 'utf-8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return defaultConfig()
    throw new Error(`工作空间配置文件读取失败：${(err as Error).message}`, { cause: err })
  }
  let parsed: Partial<InkMindConfig>
  try {
    parsed = JSON.parse(raw) as Partial<InkMindConfig>
  } catch (err) {
    throw new Error('工作空间配置文件损坏，请手动检查或删除后重新初始化', { cause: err })
  }
  // 字面量 null / 非对象（合法 JSON 但结构损坏）：同样转中文友好错误，
  // 防止 null 取属性抛英文 TypeError 绕过本契约、经 IPC rejection 原样抵达渲染端 toast
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('工作空间配置文件损坏，请手动检查或删除后重新初始化')
  }
  // 与 initWorkspace 的最小结构校验同源（normalizeConfig）：非字符串 workspaceRoot / 非对象 uiPreferences 不得流向调用方（settings 迁移入口、theme）
  return normalizeConfig(parsed)
}

/** 宽容读取应用配置（只读路径用）：读取/解析失败回退默认值并留痕，绝不用于读-改-写（见 readAppConfigStrict） */
export async function readAppConfig(): Promise<InkMindConfig> {
  try {
    return await readAppConfigStrict()
  } catch (err) {
    // 回退默认值意味着小说列表/工作空间瞬时「清空」，必须留痕便于定位（ENOENT 已在 strict 内正常回默认，不会走到这里）
    console.warn('[workspace-init] 应用配置读取失败，已回退默认配置:', err)
    return defaultConfig()
  }
}

export async function writeAppConfig(config: InkMindConfig): Promise<void> {
  await mkdir(getAppConfigDir(), { recursive: true })
  await writeJson(getAppConfigPath(), config)
  // 落盘成功后立即失效 mtime 缓存：NTFS 的 mtime 惰性更新窗口内 stat 可能仍返回旧值，
  // getWorkspaceRoot 命中陈旧缓存会返回旧根（迁移后 reinitFileLogging 重定向回旧目录）——
  // 收口在唯一写入口，migrateWorkspace / 回滚写盘一律生效
  workspaceRootCache = null
}

/** 移动目录：优先 rename；跨磁盘分区（EXDEV，Windows 换卷迁移常见）降级为递归复制 + 删除源目录 */
async function moveDirectory(from: string, to: string): Promise<void> {
  try {
    await rename(from, to)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EXDEV') throw err
    try {
      await cp(from, to, { recursive: true })
    } catch (cpErr) {
      // cp 中途失败（ENOSPC/句柄占用）会在目标位置留下半成品副本：moved 尚未登记，上层回滚不会清理，
      // 目标根非本次创建（createdNewRoot=false）时残留永久占用目标路径且重试被「目标目录已存在」拦死
      //——就地清除后再抛原始错误
      try {
        await rm(to, { recursive: true, force: true })
      } catch (cleanupError) {
        await logMigrationFailure('清理跨分区迁移半成品', cleanupError)
      }
      throw cpErr
    }
    try {
      await rm(from, { recursive: true, force: true })
    } catch (e) {
      // rm 失败（Windows 句柄占用）时数据已复制到新位置而旧位置残留副本：
      // 用户会看到新旧两份数据，必须留痕提示人工清理，不得静默吞错
      await logMigrationFailure(`跨分区迁移后清理旧目录 ${from}`, e)
    }
  }
}

async function logMigrationFailure(stage: string, error: unknown): Promise<void> {
  const detail = error instanceof Error ? error.stack ?? error.message : String(error)
  try {
    // logger 与 workspace-init 共享函数级引用（双方都不在模块求值期调用对方）；引导期日志
    // 通道异常时降级到原始 console，不得让留痕失败掀翻迁移错误。
    writeLog('error', 'workspace-init', `工作空间迁移${stage}失败: ${detail}`)
  } catch (logError) {
    console.error(`[workspace-init] 工作空间迁移${stage}失败且日志模块不可用:`, detail, logError)
  }
}

/** 创建/确认迁移目标根目录，返回「是否本次创建」：判定取自非递归 mkdir 的原子结果——
 *  existsSync 采样与 mkdir 之间存在 TOCTOU 窗口，期间目标被其它进程/用户创建时，
 *  迁移失败的回滚会 rm 整棵非本次创建的目录（数据丢失）。EEXIST=已存在，ENOENT=父目录缺失 */
async function ensureMigrateTargetRoot(newRoot: string): Promise<boolean> {
  try {
    await mkdir(newRoot)
    return true
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code === 'EEXIST') {
      // 已存在：仅接受目录（与 recursive mkdir 的既有语义一致——同名文件立即中止迁移，
      // 不带着「目标根是文件」继续搬迁后才失败）
      if (!(await stat(newRoot)).isDirectory()) throw new Error(`工作空间路径已存在同名文件：${newRoot}`)
      return false
    }
    if (code !== 'ENOENT') throw err
    // 父目录缺失（深层新路径）：目标必然不存在（本次创建），递归补齐
    await mkdir(newRoot, { recursive: true })
    return true
  }
}

export async function migrateWorkspace(oldRoot: string | null, newRoot: string): Promise<void> {
  // typeof 校验先行：非字符串（IPC 载荷损坏）不得以英文 TypeError 穿透渲染端
  if (typeof newRoot !== 'string' || !newRoot.trim()) throw new Error('工作空间路径不能为空')
  // 目标/旧根统一规范化为绝对路径：相对路径落进 config.workspaceRoot 会在下次启动随 cwd 漂移
  newRoot = normalize(resolve(newRoot))
  if (oldRoot) oldRoot = normalize(resolve(oldRoot))
  // 双配置分离：configBefore 为不可变回滚快照；迁移循环只突变 configNext，
  // 失败回滚写回 configBefore（原始路径），成功写回 configNext（新路径）。
  // 严格读取：本函数是读-改-写路径（下方 writeAppConfig 落盘），瞬时 EBUSY/损坏必须抛错中止迁移，
  // 不得静默回默认值后覆盖清空用户已有的 novels（见 readAppConfigStrict 契约）
  const configBefore = await readAppConfigStrict()
  let configNext = structuredClone(configBefore)
  const moved: Array<{ from: string; to: string }> = []
  // createdNewRoot 由 mkdir 的原子结果赋值（见 ensureMigrateTargetRoot）；未赋值即创建失败，
  // 此时目标目录不存在，回滚不得删除任何东西
  let createdNewRoot = false
  // 目标根下 .inkmind 是否本次新建（ensureWorkspaceStructure 会建目录并种子化）：迁移失败时
  // 只清理本次产物，否则残留配置目录会让下次迁移被「目标目录已存在 .inkmind 配置目录」拦死
  let newInkmindExisted = true
  let configCommitAttempted = false
  try {
    createdNewRoot = await ensureMigrateTargetRoot(newRoot)
    // 工作副本：configNext 在搬迁循环中就地更新 path；configBefore 保持不可变供回滚。
    // 无搬迁时（oldRoot 缺失/同址）configNext 与 configBefore 等值，统一以 configNext 落盘。
    // 同址按文件系统身份判定：Windows/macOS 大小写变体指向同一目录，不能进入搬迁分支把
    // 自身的 .inkmind 误判成「目标已存在配置目录」而中止。
    const sameWorkspaceDir = oldRoot !== null && filesystemPathKey(oldRoot) === filesystemPathKey(newRoot)
    if (oldRoot && !sameWorkspaceDir) {
      // .inkmind 配置目录（供应商/加密密钥/定制差量/用户技能/会话历史）必须随工作空间整体
      // 迁移：滞留旧根时新根只有出厂配置，全部用户定制与凭据静默丢失。
      // 先于小说目录搬迁，失败同走 moved 回滚
      const oldInkmind = join(oldRoot, INKMIND_DIR)
      const newInkmind = join(newRoot, INKMIND_DIR)
      if (existsSync(oldInkmind)) {
        if (existsSync(newInkmind)) throw new Error(`目标目录已存在 ${INKMIND_DIR} 配置目录，为避免覆盖既有配置已中止迁移，请选择空目录或先移除该目录`)
        await moveDirectory(oldInkmind, newInkmind)
        moved.push({ from: oldInkmind, to: newInkmind })
      }
      // 工作空间根 AGENTS.md（全局代理指令，GLOBAL_SAVE 持久化对象）必须随迁：滞留旧根时
      // 新根的 seedWorkspaceDefaults 因 .inkmind 种子标记已存在直接跳过，出厂文件也不补种，
      // 设置页「工作空间指令」变空、用户级指令静默丢失
      const instructionsFile = C().paths.workspaceInstructionsFile
      const oldInstructions = join(oldRoot, instructionsFile)
      const newInstructions = join(newRoot, instructionsFile)
      if (existsSync(oldInstructions)) {
        if (existsSync(newInstructions)) throw new Error(`目标目录已存在 ${instructionsFile}，为避免覆盖既有指令已中止迁移，请选择空目录或先移除该文件`)
        // rename 对单文件同样适用；跨分区回退 cp+rm 由 moveDirectory 内部处理
        await moveDirectory(oldInstructions, newInstructions)
        moved.push({ from: oldInstructions, to: newInstructions })
      }
      // 工作空间根下的 dsh 资产（DSH_HOME = 工作空间根）：已装插件、用户覆写 profile 与对话附件
      // 都不在 .inkmind 里。滞留旧根会让新根重新生成空 profile、已装插件消失，
      // 用户清理旧目录即永久丢失。
      const dshEntries = [
        C().app.ecosystemAdapters.pluginDir,
        'profiles',
        ...C().factoryReset.workspaceAttachmentDirs,
      ]
      for (const rel of dshEntries) {
        // 常量覆盖层可被手改：空串/绝对路径/上溯段一律跳过（否则 join 出来是工作空间根本身，
        // 会把「目标已存在」误判成冲突并中止迁移）
        if (!isSafeRelativePath(rel)) continue
        const from = join(oldRoot, rel)
        if (!existsSync(from)) continue
        const to = join(newRoot, rel)
        if (existsSync(to)) throw new Error(`目标目录已存在 ${rel}，为避免覆盖既有数据已中止迁移，请选择空目录或先移除该路径`)
        await mkdir(dirname(to), { recursive: true })
        await moveDirectory(from, to)
        moved.push({ from, to })
      }
      const resolvedOldRoot = resolve(oldRoot)
      // 遍历快照：分支内用 filter 原地清除无效记录，直接遍历原数组会跳过紧邻的下一条
      for (const novel of [...configNext.novels]) {
        // 与 novel-ops validateNovelId 同口径消毒：config.json 可被手工改坏，id/path 可能为非字符串
        // （?? 只挡 null/undefined），直接 join/existsSync 会抛英文 TypeError 穿透迁移流程；
        // id 还须不含分隔符/遍历符/保留名——含 '..\' 的 id 会让 join(newRoot, id) 逃出工作空间，
        // 搬迁把小说目录移到任意位置且回滚不覆盖
        if (typeof novel.id !== 'string' || !isValidNovelId(novel.id)
          || typeof novel.path !== 'string' || !novel.path) {
          // 与源目录缺失分支同口径：无效记录不得以旧根绝对路径写进新配置（永久断链卡片）
          configNext.novels = configNext.novels.filter(item => item !== novel)
          console.warn('[workspace-init] 小说记录 id/path 无效，迁移时清除:', novel)
          continue
        }
        // path 须为旧根直接子目录——指向根外或更深层级的条目不可信（搬迁会把任意目录整体移动），
        // 清除并留痕（保留旧绝对路径会在新根下永久断链）
        const resolvedFrom = resolve(novel.path)
        const rel = relative(resolvedOldRoot, resolvedFrom)
        if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || rel.includes(sep) || rel.includes('/')) {
          configNext.novels = configNext.novels.filter(item => item !== novel)
          console.warn(`[workspace-init] 小说 ${novel.id} 的 path 不是旧工作空间根的直接子目录，迁移时清除:`, novel.path)
          continue
        }
        const from = novel.path
        const to = join(newRoot, novel.id)
        try {
          // 与列表/打开链路同一把尺：拒绝符号链接、非目录、保留子目录与 id/目录名不一致，
          // 避免迁移把链接目标或工作空间日志目录整体搬进小说目录。
          assertNovelPath(resolvedOldRoot, from, novel.id)
        } catch (error) {
          configNext.novels = configNext.novels.filter(item => item !== novel)
          console.warn(`[workspace-init] 小说 ${novel.id} 的 path 不符合小说目录契约，迁移时清除: ${from} (${describeError(error)})`)
          continue
        }
        if (existsSync(from)) {
          if (existsSync(to)) throw new Error(`目标小说目录已存在：${novel.id}`)
          await moveDirectory(from, to)
          moved.push({ from, to })
          novel.path = to
        } else {
          // 源目录缺失（用户手工删除/移动过）：记录指向的目录已不存在，搬迁无对象；
          // 保留旧根绝对路径会让记录在新根下永久断链（assertNovelPath 拒绝非新根直接子目录，
          // listNovels 逐次跳过 + 每次列表查询刷 warn）——迁移即清理孤儿记录，闭环不残留
          configNext.novels = configNext.novels.filter(item => item !== novel)
          console.warn(`[workspace-init] 小说 ${novel.id} 的源目录不存在，迁移时清除孤儿记录: ${from}`)
        }
      }
    }
    // ensureWorkspaceStructure 会在目标下建 .inkmind 并种子化：采样「迁移前是否已存在」，
    // 供回滚判定该目录是否为本次产物（目标目录非本次创建时不得整棵删除，只清本次产物）。
    newInkmindExisted = existsSync(join(newRoot, INKMIND_DIR))
    await ensureWorkspaceStructure(newRoot)
    // 与启动同款：迁移不收编目标根下未登记的小说目录。迁移只搬运「已在列表里」的书，
    // 目标根里的陌生目录（含用户此前从旧工作空间移除过的书）由用户点「扫描工作空间」决定是否入库。
    // 配置提交放在所有可回滚文件操作之后；成功路径绝不回写旧配置。
    configCommitAttempted = true
    await writeAppConfig({ ...configNext, workspaceRoot: newRoot })
  } catch (err) {
    let rollbackFailed = false
    for (const item of moved.reverse()) {
      try {
        await moveDirectory(item.to, item.from)
      } catch (rollbackError) {
        rollbackFailed = true
        await logMigrationFailure(`回滚目录 ${item.to} → ${item.from}`, rollbackError)
      }
    }
    if (createdNewRoot) {
      // 回滚失败时有目录只剩新根这一份副本：绝对不能整棵删除（那会把唯一副本永久抹掉）。
      // 保留目标根并把路径写进错误回执，让用户/后续启动从新根找回数据。
      if (!rollbackFailed) {
        try {
          await rm(newRoot, { recursive: true, force: true })
        } catch (rollbackError) {
          await logMigrationFailure('清理新建目标根目录', rollbackError)
        }
      } else {
        await logMigrationFailure('迁移回滚未完成，保留目标根目录以便找回数据', new Error(newRoot))
      }
    } else if (!newInkmindExisted && !rollbackFailed) {
      // 目标目录非本次创建（不得整棵删除）：只清理本次新建的 .inkmind 产物。
      try {
        await rm(join(newRoot, INKMIND_DIR), { recursive: true, force: true })
      } catch (rollbackError) {
        await logMigrationFailure('清理新建 .inkmind 目录', rollbackError)
      }
    }
    // 仅在配置提交已经尝试后恢复旧配置；提交前失败时磁盘配置仍是原始快照。
    // 回滚失败时保留已提交的新根配置：数据此刻横跨两处，指回旧根会让记录指向缺失目录。
    if (configCommitAttempted && !rollbackFailed) {
      try {
        await writeAppConfig(configBefore)
      } catch (rollbackError) {
        await logMigrationFailure('恢复旧应用配置', rollbackError)
      }
    }
    const detail = describeError(err)
    throw new Error(rollbackFailed
      ? `工作空间迁移失败且部分目录回滚未完成：${detail}。已保留目标目录 ${newRoot}（含未回滚的数据），请勿删除，并从中找回文件后重试`
      : `工作空间迁移失败：${detail}`, { cause: err })
  }
}
