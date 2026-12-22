// 工作空间出厂数据种子（选择工作空间时把出厂初始数据一次性复制到工作空间）。
// 架构：出厂捆绑 defaults/ 是安装真源，工作空间副本是运行时真源——
// 技能、代理配置、代理提示词、工作空间指令全部落盘工作空间，与用户自装内容完全同权（可改可删）；
// 删除整个工作空间目录 = 恢复出厂设置，下次启动重新引导选择工作空间并再次种子。
// 种子标记文件（.seed-marker.json）保证全量种子只发生一次：用户删除的技能/配置不会在重启后复活；
// 标记内 seededSkills 清单记录已交付的出厂技能 ID——配置修复据此区分「用户主动删除」与「未交付/丢失」。
// 删除语义分两类（与技能实现同口径）：
// - 带出厂默认值的设置文件（agents/ 四矩阵、agent-presets、模型配置等）：单文件删除/损坏后
//   读取时自动恢复出厂默认（各读取模块只读回退，不落盘）；「恢复默认」按钮 = reseedAgentConfig 重种子；
// - 内容包（.inkmind/skills 技能包、工作空间根 AGENTS.md）：删除即消失，重启不复活；
// - 删除整个 .inkmind 目录：种子标记随之消失，下次启动全量重种子 = 恢复出厂设置。
import { basename, dirname, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { mkdir, readdir, rm, rename } from 'node:fs/promises'
import { existsSync, lstatSync } from 'node:fs'
import { C } from '../../shared/app-config.js'
import { listBundledSkills, readBundledSkillBindings, readBundleText, resolveBundledDefaultsDir } from './builtin-defaults.js'
import { CONSTANTS_FILE } from '../../shared/protocol.js'
import { copyTree } from './tree-copy.js'
import { persistSkillBindings } from './agent-config.js'
import { withSettingsFileLock } from '../settings/settings-write-queue.js'
import { readJson, writeJson, writeTextAtomically } from './json-ops.js'
import { assertCanonicalPathWithinRoot } from './workspace-path-guard.js'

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

/** 种子标记文件结构：seededSkills = 已交付到本工作空间的出厂技能 ID 清单（配置修复删除语义的唯一口径记录） */
export interface SeedMarker {
  seededAt: string
  seededSkills: string[]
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
 * 按目录名判定缺失才复制；返回本次交付的技能 ID 清单供种子标记记录。
 * 首次种子前已在盘的同名目录属于用户自装技能：原样保留且不登记为出厂交付。
 */
async function seedSkills(inkmindDir: string): Promise<string[]> {
  const skillsDir = join(inkmindDir, C().paths.skillsDir)
  assertCanonicalPathWithinRoot(inkmindDir, skillsDir, { allowMissing: true, blockConfig: false })
  await mkdir(skillsDir, { recursive: true })
  assertCanonicalPathWithinRoot(inkmindDir, skillsDir, { kind: 'directory', blockConfig: false })
  let bundled: Array<{ id: string; dir: string }> = []
  try {
    bundled = await listBundledSkills()
  } catch (err) {
    console.warn('[workspace-seed] 出厂技能目录读取失败（跳过技能种子）:', err)
    return []
  }
  const delivered: string[] = []
  for (const skill of bundled) {
    const target = join(skillsDir, skill.id)
    try {
      if (existsSync(target)) {
        assertCanonicalPathWithinRoot(inkmindDir, target, { kind: 'directory', blockConfig: false })
        continue
      }
      await replaceSkillPackage(inkmindDir, skill.dir, target)
      delivered.push(skill.id)
    } catch (err) {
      console.warn(`[workspace-seed] 出厂技能复制失败（跳过）: ${skill.id}`, err)
    }
  }
  return delivered
}

/**
 * 修复缺失出厂技能时合并其出厂绑定进工作空间 skill-bindings.json：
 * 只在既有代理数组上追加该技能 ID，用户对其余条目的定制原样保留；
 * 文件缺失/损坏时不写（缺失已由读取回退覆盖出厂全量绑定）；代理条目被用户
 * 删除/改成非数组时不重建（尊重用户现状，可在设置页手动绑定）。
 */
export async function mergeFactoryBindingsFor(inkmindDir: string, deliveredIds: readonly string[]): Promise<boolean> {
  return await withSettingsFileLock(async () => {
    const bindingsPath = join(inkmindDir, C().paths.agentDir, C().paths.skillBindingsFile)
    assertCanonicalPathWithinRoot(inkmindDir, bindingsPath, { allowMissing: true, blockConfig: false })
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

/**
 * 一次性出厂种子：首次为工作空间复制全部初始数据
 * （技能、代理配置、代理提示词、工作空间指令 AGENTS.md）。
 * 种子标记存在时直接返回——用户删除的内容不会被重启复活；删除整个工作空间目录后
 * 标记随目录消失，下次选择该目录即全新种子（= 恢复出厂设置）。
 */
export async function seedWorkspaceDefaults(workspaceRoot: string, inkmindDir: string): Promise<void> {
  const markerPath = seedMarkerPath(inkmindDir)
  if (existsSync(markerPath)) {
    assertCanonicalPathWithinRoot(inkmindDir, markerPath, { kind: 'file', blockConfig: false })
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
  const seededSkills = await seedSkills(inkmindDir)
  assertCanonicalPathWithinRoot(inkmindDir, markerPath, { allowMissing: true, blockConfig: false })
  await writeJson(markerPath, {
    seededAt: new Date().toISOString(),
    seededSkills,
  } satisfies SeedMarker)
}

/**
 * 恢复默认重种子（设置页「恢复默认」）：删除工作空间副本后从捆绑重新复制
 * 代理配置页所辖的带出厂默认值文件（代理配置四矩阵 + agent-presets）。
 * 模型供应商配置（models.json）与全局常量不在范围内：前者是用户凭据资产，
 * 后者由全局常量覆盖机制独立回落，不在此处重复重种子。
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
