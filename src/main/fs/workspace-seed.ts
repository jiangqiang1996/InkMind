// 工作空间出厂数据种子（选择工作空间时把出厂初始数据一次性复制到工作空间）
// 架构：出厂捆绑 defaults/ 是安装真源，工作空间副本是运行时真源——
// 技能、代理配置、代理提示词、工作流模板、模型配置、工作空间指令全部落盘工作空间，
// 与用户自装内容完全同权（可改可删）；删除整个工作空间目录 = 恢复出厂设置，
// 下次启动重新引导选择工作空间并再次种子。
// 种子标记文件（.seed-marker.json）保证全量种子只发生一次：用户删除的技能/配置不会在重启后复活；
// 标记内 seededSkills 清单记录已交付的出厂技能 ID——应用升级新增的出厂技能按清单增量交付
// （新增技能送达既有工作空间，清单内被用户删除的技能仍不复活），并合并其出厂绑定；
// 已交付但已从出厂下线（改名/合并/退役）的技能由同一入口回收：目录、绑定条目、清单与摘要
// 台账一并摘除，否则旧名技能永久残留，代理侧会同时看到新旧两个同名技能；
// seededSkillDigests 台账记录各技能交付时的包内容摘要——包内容变化的出厂技能整包覆盖更新
// （出厂技能包是出厂管理内容，工作空间副本的手改不是定制通道，定制走自装技能；删除仍受清单保护不复活）。
// 删除语义分两类（与技能实现同口径）：
// - 带出厂默认值的设置文件（agents/ 四矩阵、agent-presets、模板、models.json）：单文件删除/损坏后
//   读取时自动恢复出厂默认（各读取模块只读回退，不落盘）；「恢复默认」按钮 = reseedAgentConfig 重种子；
// - 内容包（.inkmind/skills 技能包、工作空间根 AGENTS.md）：删除即消失，重启不复活；
// - 删除整个 .inkmind 目录：种子标记随之消失，下次启动全量重种子 = 恢复出厂设置。
import { basename, dirname, join, relative, sep } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, readdir, rm, rename } from 'node:fs/promises'
import type { Dirent } from 'node:fs'
import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs'
import { C } from '../../shared/app-config.js'
import { listBundledSkills, readBundledAgentPresets, readBundledSkillBindings, readBundledToolBindings, readBundleText, resolveBundledDefaultsDir } from './builtin-defaults.js'
import { parseAgentPresetsText, updateAgentPresetsText } from './agent-presets-format.js'
import { CONSTANTS_FILE } from '../../shared/protocol.js'
import { copyTree } from './tree-copy.js'
import { persistSkillBindings, persistToolBindings } from './agent-config.js'
import { removeSkillsFromCustomAgents } from './custom-agent-store.js'
import { withSettingsFileLock } from '../settings/settings-write-queue.js'
import { readJson, writeJson, writeTextAtomically } from './json-ops.js'
import { assertCanonicalPathWithinRoot } from './workspace-path-guard.js'
import { resolveAppVersion } from '../app-version.js'

// 出厂捆绑内相对路径 → 工作空间 .inkmind/ 内相对路径（文本原样复制，保留 YAML/JSONC 注释）；
// main 侧禁止模块顶层 C()（引导期才填充），清单惰性构建
function copyFiles(): ReadonlyArray<{ from: string; to: string }> {
  const paths = C().paths
  return [
    { from: CONSTANTS_FILE, to: CONSTANTS_FILE },
    { from: paths.agentPresetsFile, to: paths.agentPresetsFile },
    { from: paths.modelsFile, to: paths.modelsFile },
    { from: join(paths.agentDir, paths.toolBindingsFile), to: join(paths.agentDir, paths.toolBindingsFile) },
    { from: join(paths.agentDir, paths.skillBindingsFile), to: join(paths.agentDir, paths.skillBindingsFile) },
    { from: join(paths.agentDir, paths.directoryMappingFile), to: join(paths.agentDir, paths.directoryMappingFile) },
    { from: join(paths.agentDir, paths.scopeMatrixFile), to: join(paths.agentDir, paths.scopeMatrixFile) },
  ]
}

/** 种子标记文件路径（.inkmind/ 下）：存在 = 本工作空间已完成出厂种子 */
export function seedMarkerPath(inkmindDir: string): string {
  return join(inkmindDir, C().paths.workspaceSeedMarkerFile)
}

/** 复制单个捆绑文件（目标已存在保留用户修改；I/O 失败留痕并跳过，路径身份异常仍 fail-closed）。 */
async function copyBundledFile(rootPath: string, bundledRel: string, target: string): Promise<void> {
  assertCanonicalPathWithinRoot(rootPath, target, { allowMissing: true, blockConfig: false })
  if (existsSync(target)) {
    const info = lstatSync(target)
    if (info.isSymbolicLink() || !info.isFile()) throw new Error(`出厂种子目标不是普通文件：${target}`)
    return
  }
  try {
    const content = await readBundleText(bundledRel)
    await mkdir(dirname(target), { recursive: true })
    assertCanonicalPathWithinRoot(rootPath, target, { allowMissing: true, blockConfig: false })
    await writeTextAtomically(target, content)
    assertCanonicalPathWithinRoot(rootPath, target, { kind: 'file', blockConfig: false })
  } catch (err) {
    if (err instanceof Error && /路径|链接/.test(err.message)) throw err
    console.warn(`[workspace-seed] 出厂文件复制失败（跳过）: ${bundledRel}`, err)
  }
}

/** 种子标记文件结构：seededSkills = 已交付到本工作空间的出厂技能 ID 清单（新增交付与删除保护的唯一口径记录）；
 */
export interface SeedMarker {
  seededAt: string
  seededSkills: string[]
  seededTools?: Record<string, string[]>
  seededSkillDigests?: Record<string, string>
  /** 出厂技能包自身摘要缓存（仅 appVersion 相同时复用；与 seededSkillDigests 交付台账分离，
   *  后者记录在盘/已交付摘要，不可拿来冒充捆绑包摘要） */
  skillBundleDigests?: Record<string, string>
  /** 出厂技能包集合聚合摘要：与 appVersion 一起决定摘要缓存是否可复用 */
  skillBundleDigest?: string
  /** 视觉资产独立代理一次性迁移标记（旧工作空间补齐新代理、预设、技能绑定与目录归属） */
  screenplayAssetsAgentMigrated?: boolean
  appVersion?: string
}

/** 包内容摘要（更新交付的唯一判定基线）：遍历技能包全部普通文件，
 *  按「相对路径 + 文件内容」逐项喂进 sha256。任一文件增删改即摘要变化，无需技能自报版本号。
 *  遍历顺序按相对路径排序保证同一份包在任何机器上摘要一致；符号链接与非常规条目跳过。
 *  任一目录/文件不可读即返回 null（不产出缺项摘要）：缺项摘要与真实摘要必然不同，会被当成
 *  「包内容变化」触发整包覆盖并把错误摘要写进缓存，导致每次启动重复覆盖。 */
function digestSkillPackage(skillDir: string): string | null {
  const hash = createHash('sha256')
  const entries: string[] = []
  const walk = (dir: string): boolean => {
    let items: Dirent[]
    try {
      items = readdirSync(dir, { withFileTypes: true })
    } catch {
      return false
    }
    for (const item of items) {
      const full = join(dir, item.name)
      if (item.isSymbolicLink()) continue
      if (item.isDirectory()) {
        if (!walk(full)) return false
        continue
      }
      if (!item.isFile()) continue
      entries.push(relative(skillDir, full).split(sep).join('/'))
    }
    return true
  }
  if (!walk(skillDir)) return null
  entries.sort()
  for (const rel of entries) {
    try {
      hash.update(rel)
      hash.update('\0')
      hash.update(readFileSync(join(skillDir, rel)))
      hash.update('\0')
    } catch {
      return null
    }
  }
  return hash.digest('hex')
}

/** 出厂技能包集合聚合摘要：按 id 排序拼接各包内容摘要，任一包变化即失效 */
function digestSkillBundle(digests: Record<string, string>): string {
  const hash = createHash('sha256')
  for (const id of Object.keys(digests).sort()) {
    hash.update(id)
    hash.update('\0')
    hash.update(digests[id] ?? '')
    hash.update('\0')
  }
  return hash.digest('hex')
}

/** 自愈技能包替换崩溃窗口：rename(target→backup) 后、rename(temp→target) 前进程被强杀时，
 *  目标目录缺失且留下内部备份；恢复最新备份后再由后续替换/交付流程继续，避免技能永久消失。
 *  同时清理已成功提交后残留的内部临时/备份目录（精确匹配 UUID 后缀，不碰用户手工备份）。 */
async function recoverInterruptedSkillReplacement(inkmindDir: string, target: string): Promise<void> {
  const skillsDir = dirname(target)
  if (!existsSync(skillsDir)) return
  const entries = await readdir(skillsDir).catch(() => [] as string[])
  const base = basename(target)
  const tempPrefix = `${base}.tmp-`
  const backupPrefix = `${base}.bak-`
  const uuidTail = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
  const temps: string[] = []
  const backups: string[] = []
  for (const name of entries) {
    if (name.startsWith(tempPrefix) && uuidTail.test(name.slice(tempPrefix.length))) temps.push(name)
    else if (name.startsWith(backupPrefix) && uuidTail.test(name.slice(backupPrefix.length))) backups.push(name)
  }
  if (temps.length === 0 && backups.length === 0) return
  if (!existsSync(target) && backups.length > 0) {
    const restore = join(skillsDir, backups[0]!)
    assertCanonicalPathWithinRoot(inkmindDir, restore, { kind: 'directory', blockConfig: false })
    await rename(restore, target)
    console.warn(`[workspace-seed] 已恢复被中断替换的技能包: ${target}`)
  }
  // 目标已就位后，内部临时目录与旧备份均为可丢弃中间产物
  const stale = [...temps, ...backups].map(name => join(skillsDir, name)).filter(path => path !== target && existsSync(path))
  for (const path of stale) {
    try {
      assertCanonicalPathWithinRoot(inkmindDir, path, { allowMissing: true, blockConfig: false })
      await rm(path, { recursive: true, force: true })
    } catch (error) {
      console.warn(`[workspace-seed] 技能内部残留清理失败: ${path}`, error)
    }
  }
}

/**
 * 同盘临时目录校验 + 原子替换：任一提交失败都恢复旧技能包，绝不留下半包。
 * 源可以是 app.asar 内的捆绑目录——复制走 tree-copy 的 asar 安全实现
 * （fs.cp 内部依赖未覆盖 asar 的 opendir，打包态恒失败）。
 * 工作空间配置修复（workspace-repair）与出厂种子共用本函数。
 */
export async function replaceSkillPackage(rootPath: string, source: string, target: string): Promise<void> {
  await recoverInterruptedSkillReplacement(rootPath, target)
  const targetState = assertCanonicalPathWithinRoot(rootPath, target, { allowMissing: true, kind: 'directory', blockConfig: false })
  const temp = `${target}.tmp-${randomUUID()}`
  const backup = `${target}.bak-${randomUUID()}`
  try {
    await copyTree(source, temp)
    assertCanonicalPathWithinRoot(rootPath, temp, { kind: 'directory', blockConfig: false })
    if (targetState.exists) {
      await rename(target, backup)
      try {
        await rename(temp, target)
      } catch (error) {
        await rename(backup, target).catch((restoreError: unknown) => {
          console.error(`[workspace-seed] 技能旧包恢复失败 skill=${target} backup=${backup}`, restoreError)
        })
        throw error
      }
      await rm(backup, { recursive: true, force: true }).catch((error: unknown) => {
        console.warn(`[workspace-seed] 技能旧包备份清理失败 skill=${target} backup=${backup}`, error)
      })
    } else {
      await rename(temp, target)
    }
    assertCanonicalPathWithinRoot(rootPath, target, { kind: 'directory', blockConfig: false })
  } catch (error) {
    await rm(temp, { recursive: true, force: true }).catch((cleanupError: unknown) => {
      console.warn(`[workspace-seed] 技能临时包清理失败 skill=${target} temp=${temp}`, cleanupError)
    })
    throw error
  }
}

/**
 * 出厂技能种子：捆绑 defaults/skills/<id>/ 逐个复制进 .inkmind/skills/<id>/。
 * 按目录名判定缺失才复制；返回已交付（本次复制或已在盘）的技能 ID 清单与本次落盘/盘上
 * 内容摘要供种子标记记录——已在盘的遗留目录按用户所有记录其当前摘要，后续更新交付不会覆盖。
 * 用户删除的技能由标记清单保护，重启不复活。
 */
async function seedSkills(inkmindDir: string): Promise<{ delivered: string[]; digests: Record<string, string>; skillBundleDigests: Record<string, string>; skillBundleDigest: string }> {
  const skillsDir = join(inkmindDir, C().paths.skillsDir)
  assertCanonicalPathWithinRoot(inkmindDir, skillsDir, { allowMissing: true, blockConfig: false })
  await mkdir(skillsDir, { recursive: true })
  assertCanonicalPathWithinRoot(inkmindDir, skillsDir, { kind: 'directory', blockConfig: false })
  let bundled: Array<{ id: string; dir: string }> = []
  try {
    bundled = await listBundledSkills()
  } catch (err) {
    console.warn('[workspace-seed] 出厂技能目录读取失败（跳过技能种子）:', err)
    return { delivered: [], digests: {}, skillBundleDigests: {}, skillBundleDigest: digestSkillBundle({}) }
  }
  const bundleDigests: Record<string, string> = {}
  const results = await Promise.all(bundled.map(async (skill): Promise<{ id: string; digest: string | null; delivered: boolean } | null> => {
    const bundledDigest = digestSkillPackage(skill.dir)
    if (bundledDigest !== null) bundleDigests[skill.id] = bundledDigest
    const target = join(skillsDir, skill.id)
    try {
      if (existsSync(target)) {
        assertCanonicalPathWithinRoot(inkmindDir, target, { kind: 'directory', blockConfig: false })
        // 首次种子前已在盘的同名目录属于用户自装技能：原样保留且不登记为出厂交付，
        // 否则后续出厂更新/下线回收会把用户技能当作托管包覆盖或删除。
        return { id: skill.id, digest: null, delivered: false }
      }
      await replaceSkillPackage(inkmindDir, skill.dir, target)
      return { id: skill.id, digest: bundledDigest, delivered: true }
    } catch (err) {
      console.warn(`[workspace-seed] 出厂技能复制失败（跳过）: ${skill.id}`, err)
      return null
    }
  }))
  const delivered: string[] = []
  const digests: Record<string, string> = {}
  for (const result of results) {
    if (!result || !result.delivered) continue
    delivered.push(result.id)
    if (result.digest) digests[result.id] = result.digest
  }
  return { delivered, digests, skillBundleDigests: bundleDigests, skillBundleDigest: digestSkillBundle(bundleDigests) }
}

/**
 * 已种子工作空间的出厂技能下线回收（改名 / 合并 / 退役的收敛路径，每次启动随种子入口执行）。
 *
 * 为什么必须有这一步：出厂技能改名或下线后，旧技能 ID 已不在捆绑目录里，
 * 而前两个方向（新增交付、内容更新）都只遍历捆绑清单——旧目录因此永久残留在工作空间，
 * 且 skill-bindings.json 的绑定、种子标记的清单与摘要台账里都还留着它。
 * 后果是同一件事在代理侧出现两个技能（旧名 + 新名各绑一次），模型看到两份近乎相同的
 * description 触发条件，去 AI 味这类技能会被重复执行；技能管理面板也列出两条。
 *
 * 回收口径（与「用户删除不复活」严格区分）：
 * - 只回收登记在种子标记 seededSkills 里、且已不在出厂捆绑清单中的 ID。
 *   登记在册 = 当初由出厂交付，删除它不违反「用户删除不复活」——那条保护针对的是
 *   用户主动删技能（目录缺失但仍在捆绑清单内），本路径的判定前提恰恰是「出厂已没有它」。
 * - 不在 seededSkills 里的同名目录是用户自装技能（拷进 .inkmind/skills 即装即用），
 *   出厂清单管不到，一律不碰。
 * - 绑定与停用清单里的同名条目同步摘除：指向已删技能的绑定是死引用，留着会让
 *   技能管理面板出现「已绑定但不可用」的幽灵行。
 * - 任一步失败只留痕跳过，不阻断其余升级交付；下次启动重试。
 */
async function retireFactorySkills(
  inkmindDir: string,
  bundledIds: ReadonlySet<string>,
  known: Set<string>,
  digests: Record<string, string>,
): Promise<string[]> {
  const retired = [...known].filter(id => !bundledIds.has(id))
  if (retired.length === 0) return []
  const skillsDir = join(inkmindDir, C().paths.skillsDir)
  assertCanonicalPathWithinRoot(inkmindDir, skillsDir, { allowMissing: true, blockConfig: false })
  const removed: string[] = []
  const clearedDirs: string[] = []
  for (const id of retired) {
    const target = join(skillsDir, id)
    try {
      // 路径身份异常（符号链接/目录联接/越界）一律 fail-closed：不删任何东西，只留痕。
      // 目录已缺失（用户已删）不是异常：仍须从清单/摘要台账摘除并回收绑定，否则标记永久残留。
      assertCanonicalPathWithinRoot(inkmindDir, target, { allowMissing: true, kind: 'directory', blockConfig: false })
      if (existsSync(target)) await rm(target, { recursive: true, force: true })
      clearedDirs.push(id)
    } catch (err) {
      console.warn(`[workspace-seed] 下线技能回收失败（保留现状，下次启动重试）: ${id}`, err)
    }
  }
  if (clearedDirs.length > 0) {
    // 目录删除成功后才摘绑定/自定义代理引用；任一步失败保留在 known/digests 里下次启动重试
    // （目录已缺失时 rm 幂等跳过），否则残留悬空引用永久留在配置里再无重试入口
    try {
      await pruneBindingsForRetiredSkills(inkmindDir, clearedDirs)
      await removeSkillsFromCustomAgents(inkmindDir, clearedDirs)
    } catch (err) {
      console.warn(`[workspace-seed] 已下线技能引用清理失败（保留清单，下次启动重试）: ${clearedDirs.join(', ')}`, err)
      return removed
    }
    for (const id of clearedDirs) {
      known.delete(id)
      delete digests[id]
      removed.push(id)
      console.info(`[workspace-seed] 回收已下线出厂技能: ${id}`)
    }
  }
  return removed
}

/**
 * 从工作空间 skill-bindings.json 摘除已回收技能的条目：bindings 各代理数组与 disabled 停用清单。
 * 文件缺失/损坏时不写（读取侧自动回退出厂默认值，出厂清单里本就没有这些 ID，等价于已摘除）；
 * 非数组值原样保留（尊重用户现状，不做猜测性重建）。
 */
async function pruneBindingsForRetiredSkills(inkmindDir: string, retiredIds: readonly string[]): Promise<void> {
  await withSettingsFileLock(async () => {
    const bindingsPath = join(inkmindDir, C().paths.agentDir, C().paths.skillBindingsFile)
    assertCanonicalPathWithinRoot(inkmindDir, bindingsPath, { allowMissing: true, blockConfig: false })
    if (!existsSync(bindingsPath)) return
    const current = await readJson<{ bindings?: unknown; disabled?: unknown } | null>(bindingsPath, null)
    if (!current || typeof current !== 'object') return
    const retired = new Set(retiredIds)
    const raw = current.bindings
    let changed = false
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      for (const [agentId, ids] of Object.entries(raw as Record<string, unknown>)) {
        if (!Array.isArray(ids)) continue
        const kept = ids.filter(id => typeof id === 'string' && !retired.has(id))
        if (kept.length !== ids.length) {
          ;(raw as Record<string, unknown>)[agentId] = kept
          changed = true
        }
      }
    }
    if (Array.isArray(current.disabled)) {
      const keptDisabled = current.disabled.filter(id => typeof id === 'string' && !retired.has(id))
      if (keptDisabled.length !== current.disabled.length) {
        current.disabled = keptDisabled
        changed = true
      }
    }
    if (!changed) return
    // 写失败必须上抛：调用方据此保留种子标记清单，下次启动重试摘除（不得吞成已清理）
    assertCanonicalPathWithinRoot(inkmindDir, bindingsPath, { kind: 'file', blockConfig: false })
    await writeJson(bindingsPath, current)
    console.info('[workspace-seed] 已下线技能的绑定条目已摘除:', retiredIds.join(', '))
  })
}

/**
 * 已种子工作空间的出厂技能增量交付（升级路径，每次启动随种子入口执行），三个方向：
 * - 新增：只交付 seededSkills 清单外的捆绑技能 ID——升级新增的出厂技能送达，
 *   用户删除的技能因仍在清单内而不复活；交付成功后把出厂绑定合并进工作空间
 *   skill-bindings.json（只追加新交付 ID，不动其余用户定制）；
 * - 更新：在盘技能的内容摘要与捆绑摘要不一致（含旧标记无摘要台账的一次性归一）即整包覆盖——
 *   出厂技能包是出厂管理内容（脚本契约等随应用升级变化），手改工作空间副本不是定制通道。
 *   判定只看包内容，技能自报 version 是可选元数据、不参与本裁决；
 * - 下线：出厂已改名/合并/退役的技能从工作空间回收（见 retireFactorySkills），
 *   否则旧名目录与绑定永久残留，代理侧会同时看到新旧两个技能。
 * 回写种子标记清单与摘要台账；写入失败留痕，下次启动重试。
 */
async function syncFactorySkillPackages(inkmindDir: string): Promise<void> {
  const markerPath = seedMarkerPath(inkmindDir)
  assertCanonicalPathWithinRoot(inkmindDir, markerPath, { kind: 'file', blockConfig: false })
  const marker = await readJson<SeedMarker | null>(markerPath, null)
  // 标记缺失/损坏（含 seededSkills 非数组）：跳过增量交付，不做猜测性补种——
  // 与 readJson 宽容解析同口径，损坏标记按「无已种子记录可依据」处理
  if (!marker || typeof marker !== 'object' || !Array.isArray(marker.seededSkills)) return
  let bundled: Array<{ id: string; dir: string }> = []
  try {
    bundled = await listBundledSkills()
  } catch (err) {
    console.warn('[workspace-seed] 出厂技能目录读取失败（跳过增量技能交付）:', err)
    return
  }
  const known = new Set(marker.seededSkills)
  const digests: Record<string, string> = { ...(marker.seededSkillDigests ?? {}) }
  const currentAppVersion = resolveAppVersion()
  const cacheReusable = marker.appVersion === currentAppVersion && typeof marker.skillBundleDigest === 'string'
  const currentBundleDigests: Record<string, string> = {}
  // 捆绑包摘要缓存只在同一应用版本内复用：必须与 seededSkillDigests（在盘交付台账）分开存储，
  // 否则旧工作空间台账里记录的在盘摘要会被当成捆绑摘要，导致篡改/旧包永远不被更新。
  const cachedBundleDigests = cacheReusable ? (marker.skillBundleDigests ?? {}) : {}
  const skillsDir = join(inkmindDir, C().paths.skillsDir)
  assertCanonicalPathWithinRoot(inkmindDir, skillsDir, { allowMissing: true, blockConfig: false })
  const bundledIds = new Set(bundled.map(skill => skill.id))
  const delivered: string[] = []
  const updated: string[] = []
  let digestsChanged = false
  for (const skill of bundled) {
    const target = join(skillsDir, skill.id)
    if (existsSync(skillsDir)) await recoverInterruptedSkillReplacement(inkmindDir, target)
    const bundledDigest = cachedBundleDigests[skill.id] ?? digestSkillPackage(skill.dir)
    if (bundledDigest === null || bundledDigest === undefined) {
      // 捆绑包读不全时不产出摘要、也不覆盖工作空间：缺项摘要会被当成「包内容已变化」，
      // 既会用可能不完整的包替换现有技能，又会把错误摘要写进缓存导致每次启动重复覆盖。
      console.warn(`[workspace-seed] 出厂技能包摘要读取失败（跳过交付/更新）: ${skill.id}`)
      continue
    }
    currentBundleDigests[skill.id] = bundledDigest
    // 畸形捆绑包（缺 SKILL.md 或链接形态）不覆盖工作空间：不能拿空壳替换用户在盘技能
    let bundleValid = false
    try {
      const skillMd = lstatSync(join(skill.dir, 'SKILL.md'))
      bundleValid = skillMd.isFile() && !skillMd.isSymbolicLink()
    } catch {
      bundleValid = false
    }
    if (!bundleValid) {
      console.warn(`[workspace-seed] 出厂技能包缺少有效 SKILL.md，跳过交付/更新: ${skill.id}`)
      continue
    }
    if (existsSync(target)) {
      assertCanonicalPathWithinRoot(inkmindDir, target, { kind: 'directory', blockConfig: false })
      // 判定基线是**在盘包内容**与捆绑包内容，而不是旧标记台账：工作空间副本被改写/损坏
      // 后即整包恢复，不能靠台账摘要一致跳过恢复。
      const onDiskDigest = digestSkillPackage(target)
      const factoryOwned = known.has(skill.id) || Object.hasOwn(digests, skill.id)
      if (!factoryOwned) {
        // 未登记为出厂交付（清单与摘要台账均无记录）的同名目录属于用户自装技能：绝不覆盖、不纳入出厂托管。
        // 仅当内容与出厂包完全一致（如上次交付后标记写盘前中断）才认领交付并补合并绑定。
        if (onDiskDigest !== bundledDigest) {
          console.info(`[workspace-seed] 跳过用户自装同名技能: ${skill.id}`)
          continue
        }
        known.add(skill.id)
        delivered.push(skill.id)
        digests[skill.id] = bundledDigest
        digestsChanged = true
        continue
      }
      if (!known.has(skill.id)) {
        // 摘要台账有交付记录但旧标记缺 seededSkills 条目（旧版本台账形态）：补记并合并出厂绑定
        known.add(skill.id)
        delivered.push(skill.id)
      }
      if (onDiskDigest !== bundledDigest) {
        try {
          await replaceSkillPackage(inkmindDir, skill.dir, target)
          digests[skill.id] = bundledDigest
          digestsChanged = true
          updated.push(skill.id)
          console.info(`[workspace-seed] 更新交付出厂技能: ${skill.id}（包内容变化）`)
        } catch (err) {
          // 替换失败时旧包仍在盘，摘要台账不推进，下次启动继续重试。
          console.warn(`[workspace-seed] 出厂技能更新交付失败（保留旧包）: ${skill.id}`, err)
        }
      } else if (digests[skill.id] !== bundledDigest) {
        // 在盘内容已与捆绑包一致（如手工恢复或旧台账漂移）：只校正台账，不触发包复制
        digests[skill.id] = bundledDigest
        digestsChanged = true
      }
      continue
    }
    if (known.has(skill.id)) continue
    try {
      await mkdir(skillsDir, { recursive: true })
      await replaceSkillPackage(inkmindDir, skill.dir, target)
      known.add(skill.id)
      delivered.push(skill.id)
      digests[skill.id] = bundledDigest
      console.info(`[workspace-seed] 增量交付出厂技能: ${skill.id}`)
    } catch (err) {
      console.warn(`[workspace-seed] 出厂技能增量复制失败（跳过）: ${skill.id}`, err)
    }
  }
  // 下线回收放在交付/更新之后：本轮新交付的 ID 已在 known 内且属于捆绑清单，
  // 不会被误判为下线项
  const nextBundleDigest = digestSkillBundle(currentBundleDigests)
  const retired = await retireFactorySkills(inkmindDir, bundledIds, known, digests)
  // 稳态（无新交付、无更新、无下线、清单无变化）不回写，避免每次启动的无谓写盘；
  // 但 appVersion 落后时必须推进一次（一次小写盘，之后整个版本周期回到零写盘）：
  // 摘要缓存按 appVersion / 包集合摘要判定复用，停在旧版本会让升级后每次启动都全量重算
  // 全部捆绑包摘要（asar 逐文件同步读，启动热路径）
  if (delivered.length === 0 && updated.length === 0 && retired.length === 0 && !digestsChanged && known.size === marker.seededSkills.length) {
    if (marker.appVersion !== currentAppVersion || marker.skillBundleDigest !== nextBundleDigest
      || JSON.stringify(marker.skillBundleDigests ?? {}) !== JSON.stringify(currentBundleDigests)) {
      try {
        await writeJson(markerPath, { ...marker, seededSkills: [...known], seededSkillDigests: digests, skillBundleDigests: currentBundleDigests, skillBundleDigest: nextBundleDigest, appVersion: currentAppVersion })
      } catch (err) {
        console.warn('[workspace-seed] 种子标记版本推进写入失败（下次启动重试）:', err)
      }
    }
    return
  }
  if (delivered.length > 0) {
    const bindingsReady = await mergeFactoryBindingsFor(inkmindDir, delivered)
    if (!bindingsReady) {
      for (const id of delivered) known.delete(id)
    }
  }
  try {
    // appVersion 同步推进：摘要缓存按它判定是否可复用，停在旧版本会每次启动都重算一遍
    await writeJson(markerPath, { ...marker, seededSkills: [...known], seededSkillDigests: digests, skillBundleDigests: currentBundleDigests, skillBundleDigest: nextBundleDigest, appVersion: currentAppVersion })
  } catch (err) {
    console.warn('[workspace-seed] 种子标记技能清单写入失败（下次启动重试）:', err)
  }
}

/**
 * 为新交付技能合并出厂绑定进工作空间 skill-bindings.json：
 * 只在既有代理数组上追加新交付的技能 ID，用户对其余条目的定制原样保留；
 * 文件缺失/损坏时不写（缺失已由读取回退覆盖出厂全量绑定）；代理条目被用户
 * 删除/改成非数组时不重建（尊重用户现状，可在设置页手动绑定）。
 */
export async function mergeFactoryBindingsFor(inkmindDir: string, deliveredIds: readonly string[]): Promise<boolean> {
  // 读-改-写整段并入 settings 写锁（可重入，持锁调用方直接执行）：修复链已移到首窗可见后的
  // 后台执行，此时设置页可并发保存技能绑定——裸的「读整档→追加→整档覆盖」会以旧快照回写，
  // 静默覆盖（或被覆盖丢出厂新绑定）。与 skills-manager / ipc 保存路径同一互斥点。
  return await withSettingsFileLock(async () => {
    const bindingsPath = join(inkmindDir, C().paths.agentDir, C().paths.skillBindingsFile)
    assertCanonicalPathWithinRoot(inkmindDir, bindingsPath, { allowMissing: true, blockConfig: false })
    // 文件缺失时读取侧会自动回退出厂全量绑定，无需写入，视为已完成。
    if (!existsSync(bindingsPath)) return true
    const current = await readJson<{ bindings?: unknown } | null>(bindingsPath, null)
    const bindings = current?.bindings
    if (!bindings || typeof bindings !== 'object' || Array.isArray(bindings)) return true
    let factory: Record<string, string[]>
    try {
      factory = await readBundledSkillBindings()
    } catch (err) {
      console.warn('[workspace-seed] 出厂技能绑定读取失败（跳过绑定合并）:', err)
      return false
    }
    const next = bindings as Record<string, unknown>
    let changed = false
    for (const [agentId, factoryIds] of Object.entries(factory)) {
      const additions = factoryIds.filter(id => deliveredIds.includes(id))
      if (additions.length === 0) continue
      const existing = next[agentId]
      if (!Array.isArray(existing)) continue
      for (const id of additions) {
        if (!existing.includes(id)) {
          existing.push(id)
          changed = true
        }
      }
    }
    if (!changed) return true
    try {
      assertCanonicalPathWithinRoot(inkmindDir, bindingsPath, { kind: 'file', blockConfig: false })
      await persistSkillBindings(inkmindDir, next as Record<string, string[]>)
      console.info('[workspace-seed] 新交付技能的出厂绑定已合并:', deliveredIds.join(', '))
      return true
    } catch (err) {
      console.warn('[workspace-seed] 技能绑定合并写入失败（技能已交付，下次启动重试）:', err)
      return false
    }
  })
}

/** 台账形状归一：只保留「agentId → 工具名数组」条目；非映射值（数组/标量/undefined）返回 null，
 *  由调用方回退基线——readJson 只做 JSON.parse 不校验形状，台账退化为非映射对象会让既有条目
 *  把出厂全部工具名并回、用户显式移除的授权重启后复活（与 seededSkills 的数组校验不对称） */
function normalizeToolLedger(value: unknown): Record<string, string[]> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  return Object.fromEntries(Object.entries(value).filter(([, tools]) => Array.isArray(tools)) as Array<[string, string[]]>)
}

/**
 * 已种子工作空间的工具矩阵增量交付（升级路径，每次启动随种子入口执行）：
 * 工作空间副本停留在种子时点的出厂形状，代理条目缺升级新增的工具名
 * （fork_subagent 等工具）→ 官方工具对模型可见却经 guard 恒拒（EAGENT_PERM 死循环）。
 * 台账口径（种子标记 seededTools）：只补「出厂有、台账无、工作空间无」的新增授权——
 * 用户显式移除的工具（台账内有）不复活；旧标记无台账时以工作空间矩阵现状为基线
 * （现状即用户实际持有的授权面），一次性补齐全部升级差额后记台账。
 * 工作空间无条目且台账亦无记录的代理（升级新增内置代理）整条交付；
 * 工作空间副本缺失/损坏/顶层形状无效不落盘合并（读取回退出厂全量已覆盖该形态），
 * 合并/台账写入失败留痕跳过，下次启动重试，不阻断其余升级交付。
 */
async function syncFactoryToolMatrixAdditions(inkmindDir: string): Promise<void> {
  // 读-改-写整段并入 settings 写锁（mergeFactoryBindingsFor 同病同治）：启动后台链执行时
  // 设置页可并发保存代理工具绑定，裸的整档覆盖会以旧快照回写、静默覆盖用户刚保存的绑定
  return await withSettingsFileLock(async () => {
    const markerPath = seedMarkerPath(inkmindDir)
    const marker = await readJson<SeedMarker | null>(markerPath, null)
    if (!marker || typeof marker !== 'object' || !Array.isArray(marker.seededSkills)) return
    const factory = await readBundledToolBindings().catch((error: unknown) => {
      console.warn('[workspace-seed] 出厂工具矩阵读取失败（跳过矩阵增量交付）:', error)
      return null
    })
    if (!factory) return
    const matrixPath = join(inkmindDir, C().paths.agentDir, C().paths.toolBindingsFile)
    let raw: string
    try {
      raw = await readFile(matrixPath, 'utf-8')
    } catch {
      // 文件缺失/不可读：读取侧 effectiveToolBindings 已回退出厂全量，无需合并
      return
    }
    let workspace: unknown
    try {
      workspace = JSON.parse(raw)
    } catch {
      // 损坏副本：读取侧回退出厂全量，合并无意义
      return
    }
    if (!workspace || typeof workspace !== 'object' || Array.isArray(workspace)) return
    // 文件形状 = { bindings: { <agentId>: string[] } }（与 persistToolBindings 同源）：
    // 合并对象必须是 bindings 内层映射，取文件根会让每个代理都判成「无条目」，
    // 轻则升级新增绑定永不补齐，重则把代理行写到根上再被 persist 包一层 → 用户取消的绑定被静默恢复
    const bindingsMap = (workspace as { bindings?: unknown }).bindings
    if (!bindingsMap || typeof bindingsMap !== 'object' || Array.isArray(bindingsMap)) return
    const current = bindingsMap as Record<string, unknown>
    // 台账基线：已记录台账优先（形状非法视同无台账）；旧标记无台账时以工作空间现状为基线（用户实际持有的授权面）
    const recordedLedger = normalizeToolLedger(marker.seededTools)
    const ledger = recordedLedger ?? normalizeToolLedger(current) ?? {}
    let changed = false
    // 出厂工具退役回收：旧台账里出厂授予、新出厂矩阵不再授予的工具从工作空间副本摘除；
    // 用户自己追加的条目（不在旧台账里）与 MCP 通配名原样保留，不误伤自定义授权。
    if (recordedLedger) {
      for (const [agentId, oldTools] of Object.entries(recordedLedger)) {
        const existing = current[agentId]
        if (!Array.isArray(existing)) continue
        const factoryTools = factory[agentId] ?? []
        const retired = new Set(oldTools.filter(tool => !factoryTools.includes(tool)))
        if (retired.size === 0) continue
        const kept = existing.filter(tool => !(typeof tool === 'string' && retired.has(tool)))
        if (kept.length !== existing.length) {
          current[agentId] = kept
          changed = true
        }
      }
    }
    for (const [agentId, factoryTools] of Object.entries(factory)) {
      const existing = current[agentId]
      if (!Array.isArray(existing)) {
        // 工作空间无该代理条目：台账亦无记录 = 升级新增内置代理，整条交付；
        // 台账有记录 = 用户删除的条目，不复活
        if (!Array.isArray(ledger[agentId])) {
          current[agentId] = [...factoryTools]
          changed = true
        }
        continue
      }
      const delivered = Array.isArray(ledger[agentId]) ? ledger[agentId] : []
      const merged = [...existing]
      for (const tool of factoryTools) {
        if (delivered.includes(tool) || merged.includes(tool)) continue
        merged.push(tool)
        changed = true
      }
      // merged 与 existing 等长即内容一致（增量循环仅追加），赋值幂等无需长度判定
      current[agentId] = merged
    }
    const ledgerStale = !recordedLedger || JSON.stringify(recordedLedger) !== JSON.stringify(factory)
    if (changed) {
      try {
        await persistToolBindings(inkmindDir, current as Record<string, string[]>)
        console.info('[workspace-seed] 工具矩阵增量交付：补齐出厂新增工具授权:', matrixPath)
      } catch (error) {
        console.warn('[workspace-seed] 工具矩阵增量落盘失败（跳过，下次启动重试）:', error)
        return
      }
    } else if (!ledgerStale) {
      // 稳态（台账已记录且无新增）不回写，避免每次启动的无谓写盘
      return
    }
    try {
      // 台账记出厂快照（与首种子同口径、序稳定）：消费侧只按 includes/存在性裁决，
      // 工作空间现状含用户追加项入台账会污染「已交付」判定且序随盘漂移
      await writeJson(markerPath, { ...marker, seededTools: factory })
    } catch (error) {
      console.warn('[workspace-seed] 种子标记工具台账写入失败（下次启动重试）:', error)
    }
  })
}

/**
 * 旧工作空间一次性迁移：拆出独立视觉资产代理（screenplay-assets）后，升级已有的
 * agent-presets / skill-bindings / directory-mapping / scope-matrix，避免旧项目继续把
 * 视觉资产交给角色设计代理。只在标记缺失时执行；保留用户对预设与绑定的其它定制，
 * 仅追加新代理条目、把 extract-visual-assets 从角色代理移交给新代理、更新目录归属。
 */
export async function syncScreenplayAssetsAgent(inkmindDir: string): Promise<void> {
  return await withSettingsFileLock(async () => {
    const markerPath = seedMarkerPath(inkmindDir)
    const marker = await readJson<SeedMarker | null>(markerPath, null)
    if (!marker || typeof marker !== 'object' || !Array.isArray(marker.seededSkills) || marker.screenplayAssetsAgentMigrated === true) return
    const agentsDir = join(inkmindDir, C().paths.agentDir)
    const failed: string[] = []

    // 1) 技能绑定：新代理获得 extract-visual-assets；角色设计代理只保留角色设计技能
    const skillPath = join(agentsDir, C().paths.skillBindingsFile)
    try {
      const raw = await readFile(skillPath, 'utf-8')
      const parsed = JSON.parse(raw) as { bindings?: unknown; disabled?: unknown }
      const bindings = parsed.bindings
      if (bindings && typeof bindings === 'object' && !Array.isArray(bindings)) {
        const map = bindings as Record<string, unknown>
        // 任一现有条目被用户改坏（非数组）时整文件跳过：迁移不得丢弃或重建用户行
        if (Object.values(map).every(value => Array.isArray(value))) {
          const factory = await readBundledSkillBindings()
          const next: Record<string, string[]> = {}
          for (const [agentId, value] of Object.entries(map)) {
            next[agentId] = (value as unknown[]).filter((item): item is string => typeof item === 'string')
          }
          let changed = false
          const character = next['screenplay-character']
          if (character?.includes('extract-visual-assets')) {
            next['screenplay-character'] = character.filter(id => id !== 'extract-visual-assets')
            changed = true
          }
          const assetsFactory = factory['screenplay-assets'] ?? []
          const assetsExisting = next['screenplay-assets'] ?? []
          const merged = [...assetsExisting]
          for (const id of assetsFactory) if (!merged.includes(id)) { merged.push(id); changed = true }
          if (merged.length > 0) next['screenplay-assets'] = merged
          if (changed) await persistSkillBindings(inkmindDir, next)
        }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') failed.push(`skill-bindings: ${String(error)}`)
    }

    // 2) 目录映射：设计/视觉资产/ 归属新代理
    const mappingPath = join(agentsDir, C().paths.directoryMappingFile)
    try {
      const raw = await readFile(mappingPath, 'utf-8')
      const parsed = JSON.parse(raw) as Record<string, unknown>
      const screenplay = parsed.screenplay
      if (screenplay && typeof screenplay === 'object' && !Array.isArray(screenplay)) {
        const section = screenplay as Record<string, unknown>
        if (section['设计/视觉资产/'] !== 'screenplay-assets') {
          section['设计/视觉资产/'] = 'screenplay-assets'
          await writeJson(mappingPath, parsed)
        }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') failed.push(`directory-mapping: ${String(error)}`)
    }

    // 3) 作用域矩阵：补齐新代理
    const scopePath = join(agentsDir, C().paths.scopeMatrixFile)
    try {
      const raw = await readFile(scopePath, 'utf-8')
      const parsed = JSON.parse(raw) as Record<string, unknown>
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && parsed['screenplay-assets'] === undefined) {
        parsed['screenplay-assets'] = 'novel'
        await writeJson(scopePath, parsed)
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') failed.push(`scope-matrix: ${String(error)}`)
    }

    // 4) 代理预设：补齐新代理 persona；若旧角色代理文案仍是出厂原文则同步更新
    const presetsPath = join(inkmindDir, C().paths.agentPresetsFile)
    try {
      const raw = await readFile(presetsPath, 'utf-8')
      const workspacePresets = parseAgentPresetsText(raw)
      const factoryPresets = parseAgentPresetsText(await readBundledAgentPresets())
      let changed = false
      const factoryAssets = factoryPresets.agents['screenplay-assets']
      if (factoryAssets && !workspacePresets.agents['screenplay-assets']) {
        workspacePresets.agents['screenplay-assets'] = factoryAssets
        changed = true
      }
      const oldCharacterPrefix = '你是剧本项目的角色与视觉资产设计师——人物必须有可演的目标、阻碍、弧光与可辨识声线，外形与音色描述必须能直接服务选角、美术与拍摄；你按项目设定克制地做减法，不堆无功能角色与装饰性道具。'
      const factoryCharacter = factoryPresets.agents['screenplay-character']
      if (factoryCharacter && workspacePresets.agents['screenplay-character']?.prefix === oldCharacterPrefix) {
        workspacePresets.agents['screenplay-character'] = factoryCharacter
        changed = true
      }
      if (changed) await writeTextAtomically(presetsPath, updateAgentPresetsText(raw, workspacePresets))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') failed.push(`agent-presets: ${String(error)}`)
    }

    // 文件被用户删除/损坏时读取侧会自动回退出厂默认；迁移仍记已完成避免每次启动重复尝试
    try {
      await writeJson(markerPath, { ...marker, screenplayAssetsAgentMigrated: true })
    } catch (error) {
      console.warn('[workspace-seed] 视觉资产代理迁移标记写入失败，下次启动重试:', error)
      return
    }
    if (failed.length > 0) console.warn('[workspace-seed] 视觉资产代理迁移部分文件跳过:', failed.join(' | '))
    else console.info('[workspace-seed] 视觉资产独立代理迁移完成')
  })
}

/**
 * 一次性出厂种子：首次为工作空间复制全部初始数据
 * （技能、代理配置、代理提示词、模板、模型配置、工作空间指令 AGENTS.md）。
 * 种子标记存在时直接返回——用户删除的内容不会被重启复活；删除整个工作空间目录后
 * 标记随目录消失，下次选择工作空间即全新种子（= 恢复出厂设置）。
 */
export async function seedWorkspaceDefaults(workspaceRoot: string, inkmindDir: string): Promise<void> {
  const markerPath = seedMarkerPath(inkmindDir)
  if (existsSync(markerPath)) {
    assertCanonicalPathWithinRoot(inkmindDir, markerPath, { kind: 'file', blockConfig: false })
    // 已种子工作空间：全量种子跳过，增量交付升级新增的出厂技能并按版本台账覆盖更新版本变化的技能。
    // 工作空间指令 AGENTS.md 是作者自有文件：只在首次种子时写入，此后软件不再改写
    // （此前每次启动按 replace 策略回写四个出厂段，会静默覆盖作者修改）。
    await syncFactorySkillPackages(inkmindDir)
    await syncFactoryToolMatrixAdditions(inkmindDir)
    await syncScreenplayAssetsAgent(inkmindDir)
    return
  }
  console.info('[workspace-seed] 开始出厂数据种子:', inkmindDir)
  await mkdir(inkmindDir, { recursive: true })
  // 各捆绑文件相互独立（不同目标路径），并行复制
  await Promise.all(copyFiles().map(file => copyBundledFile(inkmindDir, file.from, join(inkmindDir, file.to))))
  // 工作空间级代理指令（AGENTS.md 指令插件的项目根基线）：种子到工作空间根。
  // 这是所有代理的环境契约，种子失败必须在写标记前暴露，不能吞成「下次启动看起来已交付」的永久缺文件。
  const instructionsPath = join(workspaceRoot, C().paths.workspaceInstructionsFile)
  await copyBundledFile(workspaceRoot, C().paths.workspaceInstructionsFile, instructionsPath)
  // 只在出厂捆绑确实带 AGENTS.md 时校验：测试/精简捆绑可以没有该文件（此时不伪装成成功，
  // 但也不把缺源当成目标写入失败）；生产包里存在源文件却写不出来，才必须中止种子。
  const bundledInstructions = join(resolveBundledDefaultsDir(), C().paths.workspaceInstructionsFile)
  if (existsSync(bundledInstructions) && (!existsSync(instructionsPath) || !lstatSync(instructionsPath).isFile())) {
    throw new Error(`工作空间指令文件种子失败：${instructionsPath}`)
  }
  const { delivered: seededSkills, digests: seededSkillDigests, skillBundleDigests: seededSkillBundleDigests, skillBundleDigest } = await seedSkills(inkmindDir)
  // 工具台账与矩阵种子同源：首种子副本即出厂全量，台账记出厂矩阵；
  // 读取失败留空（下次启动经增量路径以出厂为基线补齐台账）
  const seededTools = await readBundledToolBindings().catch((error: unknown) => {
    console.warn('[workspace-seed] 出厂工具矩阵读取失败（种子标记台账留空，下次启动补齐）:', error)
    return null
  })
  // 权限台账与工具台账同源：首种子副本即出厂全量，台账记出厂矩阵；读取失败留空（下次启动经增量路径补齐）
  assertCanonicalPathWithinRoot(inkmindDir, markerPath, { allowMissing: true, blockConfig: false })
  await writeJson(markerPath, {
    seededAt: new Date().toISOString(),
    seededSkills,
    seededSkillDigests,
    skillBundleDigests: seededSkillBundleDigests,
    skillBundleDigest,
    ...(seededTools ? { seededTools } : {}),
    appVersion: resolveAppVersion(),
  } satisfies SeedMarker)
}

/**
 * 恢复默认重种子（设置页「恢复默认」）：删除工作空间副本后从捆绑重新复制
 * 代理配置页所辖的带出厂默认值文件（代理配置四矩阵 + agent-presets）。
 * 模型供应商配置（models.json）与全局常量不在范围内：前者是用户凭据资产，
 * 后者由全局常量覆盖机制独立回落，不在此处重复重种子。
 * constants.json 是全局常量覆盖（非代理配置页所辖，删除即自动回退内置，无需重种子入口）；
 * 技能包与加密凭据（local/auth.json）保持原状（前者用户可自由增删、后者是用户密钥）。
 */
export async function reseedAgentConfig(inkmindDir: string): Promise<void> {
  console.info('[workspace-seed] 恢复默认：重新种子全部带默认值的设置文件:', inkmindDir)
  // 恢复默认重种子范围 = 代理配置页所辖的带出厂默认值文件（agent-presets + 代理配置四矩阵），排除项见函数头注
  const paths = C().paths
  const reseedFiles = copyFiles().filter(file => file.to !== paths.modelsFile && file.to !== CONSTANTS_FILE)
  // 删除范围与重种子白名单精确对齐（逐文件 rm）：整目录 rm 会把用户置于 .inkmind/agents/ 下的
  // 自定义文件一并永久删除，删除面大于恢复面是脆弱的隐式不变量
  for (const file of reseedFiles) {
    const target = join(inkmindDir, file.to)
    assertCanonicalPathWithinRoot(inkmindDir, target, { allowMissing: true, blockConfig: false })
    await rm(target, { force: true })
  }
  for (const file of reseedFiles) {
    await copyBundledFile(inkmindDir, file.from, join(inkmindDir, file.to))
  }
}
