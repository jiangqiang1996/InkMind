// 全局助手外部文件挂载登记：GLOBAL_CHAT 每次请求把 userContextFiles 的绝对路径归一化为
// 「目录授权根」登记进本会话集合（授权只向下覆盖，祖先目录不授权）；manage_skills 的源路径
// 只认该授权集合；导入工具另走带 intent 的来源登记，模型无法凭空指定磁盘任意位置。
// 目录授权单一真源 = dirRoots（宿主显式选择的目录，或挂载文件所在的那一层目录）：
// 授权只向下覆盖（根目录及其子项），祖先目录一律不授权——按字符串前缀向上推导会让单个深层文件
// 授权其全部祖先目录，模型即可把任意上层目录当作技能安装源。
// 目录内文件清单形态（文件选择器选目录后枚举出的文件）登记时按「文件所在目录」落根，
// 与用户选择该目录的语义等价；祖先命中与符号链接/junction 逃逸均已消除。
// 导入登记要求路径逐项精确命中，目录授权不扩大导入来源。
// 会话级键控（sessionId），集合随会话清空（clearSession / dispose）释放。
import { isAbsolute, join, resolve, sep, dirname } from 'node:path'
import { lstatSync, realpathSync } from 'node:fs'
import { C } from '../../shared/app-config.js'

interface ImportIntentRecord {
  /** 归一化路径键 → 登记时的规范化绝对路径（保留大小写供收编使用） */
  paths: Map<string, string>
  /**
   * 已置备标记：同一 intent 只允许成功置备一次。
   *
   * 导入无确认卡（`import_novel` 直调），若可重复消费，模型在同一轮连调 N 次即建 N 本同名占位书
   * 并跑 N 条完整工作流——全程无上限、无提示。置备成功即置位，之后的调用一律拒绝；
   * 置备失败不置位（抛错路径早退），模型可以重试修复后的同一批来源。
   */
  consumed: boolean
}

interface SessionMountState {
  /** 目录授权根：显式选择的目录 + 挂载文件所在目录；授权向下覆盖，祖先不授权。
   *  Map 存「归一键 → 登记时绝对路径」：键用于匹配，值保留大小写/短路径原形供 realpath 复核 */
  dirRoots: Map<string, string>
  /** 导入意图：每个 intent 绑定一组来源路径（忠实度档位随导入重构退役） */
  importIntents: ImportIntentRecord[]
}

interface ResolvedImportIntent {
  /** 按请求顺序返回的宿主登记绝对路径；不会回传模型自造的路径 */
  paths: string[]
}

const mounted = new Map<string, SessionMountState>()

/** 取得会话状态（只在实际登记时创建，避免空清单制造会话条目） */
function getOrCreateState(sessionId: string): SessionMountState {
  const existing = mounted.get(sessionId)
  if (existing) return existing
  const state: SessionMountState = { dirRoots: new Map(), importIntents: [] }
  mounted.set(sessionId, state)
  return state
}

/** 规范化绝对路径：折叠分隔符、相对段与尾斜杠；导入收编使用保留大小写的规范路径 */
function normalizeMountedPath(path: string): string {
  return resolve(path)
}

/** 挂载键归一（登记与判定共用单一口径）：path.resolve 折叠分隔符/相对段/尾斜杠，
 * win32 文件系统大小写不敏感再折小写——模型回传 c:/users/… 等价拼写不会误拒 */
function mountKey(path: string): string {
  const resolved = normalizeMountedPath(path)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

/** 通用挂载登记：调用方已完成 isAbsolute 校验。导入授权只经 registerImportIntent（显式意图），
 *  不经本函数，避免普通上下文选择意外获得 import_novel 授权。 */
export function registerMountedPaths(sessionId: string, paths: readonly string[]): void {
  if (typeof sessionId !== 'string' || !Array.isArray(paths) || paths.length === 0) return
  const state = getOrCreateState(sessionId)
  for (const path of paths) {
    if (typeof path !== 'string') continue
    const trimmed = path.trim()
    if (!trimmed || trimmed.includes('\0')) continue
    const resolved = normalizeMountedPath(trimmed)
    // 目录授权根：显式选择的目录自身，或挂载文件所在的那一层目录（目录内文件清单形态的等价语义）。
    // 只登记这一层及其以下，祖先目录永不入授权集合
    const root = isDirectoryPath(resolved) ? resolved : dirname(resolved)
    state.dirRoots.set(mountKey(root), root)
  }
}

/** 目标是否为已存在的普通目录（lstat 判定：符号链接/junction 不算目录授权根） */
function isDirectoryPath(path: string): boolean {
  try {
    const info = lstatSync(path)
    return !info.isSymbolicLink() && info.isDirectory()
  } catch {
    return false
  }
}

/**
 * 登记导入意图：宿主 UI 选稿后绑定来源路径。
 * 同批次不同选稿保持为独立 intent，模型只能命中同一批次内的来源子集。
 * 该登记不会把来源路径加入通用 manage_skills 挂载集合，避免导入选稿意外获得技能安装授权。
 */
export function registerImportIntent(sessionId: string, paths: readonly string[]): void {
  if (typeof sessionId !== 'string' || !Array.isArray(paths)) return
  if (paths.length === 0) return
  const entries = new Map<string, string>()
  for (const path of paths) {
    if (typeof path !== 'string') continue
    const trimmed = path.trim()
    if (!trimmed || trimmed.includes('\0') || !isAbsolute(trimmed)) continue
    const key = mountKey(trimmed)
    entries.set(key, normalizeMountedPath(trimmed))
  }
  if (entries.size === 0) return
  const state = getOrCreateState(sessionId)
  const duplicate = state.importIntents.some(record =>
    !record.consumed
    && record.paths.size === entries.size
    && [...entries.keys()].every(key => record.paths.has(key)),
  )
  if (!duplicate) state.importIntents.push({ paths: entries, consumed: false })
}

/**
 * 按宿主登记的导入意图解析模型请求：每个来源必须精确命中同一 intent。
 * 模型可请求已登记来源的子集；目录祖先命中不参与导入授权。返回 null 代表没有可证明的宿主意图。
 *
 * 已置备（consumed）的 intent 不再参与解析：置备成功即失效，杜绝同一批来源被反复建书。
 * 置备失败不置位（见 `commitImportIntent` 的调用时机），故修复后可重试。
 */
export function resolveImportIntent(
  sessionId: string,
  requestedPaths: readonly string[],
): ResolvedImportIntent | null {
  if (typeof sessionId !== 'string' || !Array.isArray(requestedPaths) || requestedPaths.length === 0) return null
  const state = mounted.get(sessionId)
  if (!state) return null
  const keys: string[] = []
  for (const path of requestedPaths) {
    if (typeof path !== 'string') return null
    const trimmed = path.trim()
    if (!trimmed || trimmed.includes('\0') || !isAbsolute(trimmed)) return null
    const key = mountKey(trimmed)
    if (!keys.includes(key)) keys.push(key)
  }
  const record = state.importIntents.find(item => !item.consumed && keys.every(key => item.paths.has(key)))
  if (!record) return null
  return {
    paths: keys.map(key => record.paths.get(key)!),
  }
}

/**
 * 置备成功收口：把命中的 intent 标记为已置备（幂等；未命中或已置备返回 false）。
 *
 * 调用时机是**收编成功之后**——早于置备会让一次失败把整批来源永久锁死，
 * 晚于置备成功则留下重复建书的窗口。模型侧无确认卡，这一步是无界建书的唯一闸门。
 * 调用方必须检查返回值：false（并发调用抢走消费 / 会话已清空）时不得继续启动迁移，
 * 刚置备出的占位书由调用方负责清理，否则留下重复书与重复迁移。
 */
export function commitImportIntent(sessionId: string, consumedPaths: readonly string[]): boolean {
  if (typeof sessionId !== 'string' || !Array.isArray(consumedPaths) || consumedPaths.length === 0) return false
  const state = mounted.get(sessionId)
  if (!state) return false
  const keys: string[] = []
  for (const path of consumedPaths) {
    if (typeof path !== 'string') return false
    const key = mountKey(path.trim())
    if (!keys.includes(key)) keys.push(key)
  }
  const record = state.importIntents.find(item => !item.consumed && keys.every(key => item.paths.has(key)))
  if (!record) return false
  record.consumed = true
  return true
}

/** 真实路径归一键（与 mountKey 同口径的 win32 大小写折叠；realpath 不改写大小写，
 *  直接按原形比较会让短路径/大写路径的真实包含性判定恒不成立） */
function realKey(path: string): string {
  return process.platform === 'win32' ? resolve(path).toLowerCase() : resolve(path)
}

/** 目录形态的挂载判定：目录本身是授权根，或位于某个授权根之下（授权只向下覆盖）。
 *  真实路径复核：授权根与候选目录都解析 realpath 后再判包含性，符号链接/junction 目录不获授权 */
export function isMountedDir(sessionId: string, dirPath: string): boolean {
  const roots = mounted.get(sessionId)?.dirRoots
  if (!roots || roots.size === 0) return false
  const key = mountKey(dirPath)
  if (roots.has(key)) return true
  // 未登记的祖先目录不授权：只做「授权根的严格后代」判定
  const candidateReal = realpathOrNull(resolve(dirPath))
  if (!candidateReal) return false
  for (const [rootKey, rootPath] of roots) {
    const prefix = rootKey.endsWith(sep) ? rootKey : rootKey + sep
    if (!key.startsWith(prefix)) continue
    const rootReal = realpathOrNull(rootPath)
    // 单条授权根解析不出 realpath（已删除/权限变更）只跳过它——直接 return false 会让
    // 后面本可命中的授权根不再参与判定，用户已挂载的合法目录被误判成「未挂载」
    if (!rootReal) continue
    const rootRealKey = realKey(rootReal)
    const rootPrefix = rootRealKey.endsWith(sep) ? rootRealKey : rootRealKey + sep
    if (realKey(candidateReal) === rootRealKey || realKey(candidateReal).startsWith(rootPrefix)) return true
  }
  return false
}

/** 真实路径（不存在或不可解析时返回 null：无法证明的目录不给授权） */
function realpathOrNull(path: string): string | null {
  try {
    return resolve(realpathSync(path))
  } catch {
    return null
  }
}

export function clearMountedPaths(sessionId: string): void {
  mounted.delete(sessionId)
}

/** 全量清空（列表窗关闭钩子专用）：全局助手的挂载登记键随渲染层会话轮换（UUID）派生，
 * 关窗时逐一枚举旧键不可行，整体释放防止 Map 随会话次数无界增长 */
export function clearAllMountedPaths(): void {
  mounted.clear()
}

/** 草稿区根目录（工作空间 .inkmind/<draftsDir>）：save_draft 工具与 createNovel 草稿复制共用。
 *  历史栖身 fs/import-novel.ts（工作流导入执行体，已随技能驱动导入退役删除） */
export function draftsRootDir(agentDir: string): string {
  return join(agentDir, C().globalAssistant.draftsDir)
}
