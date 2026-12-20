/**
 * 工作空间配置修复单元测试（src/main/fs/workspace-repair.ts）
 *
 * 契约：带出厂默认值的配置（.inkmind/constants.json、代理配置（agent-presets.yml）、工作流模板、
 * models.json、代理配置四文件）缺失/语法损坏/顶层结构损坏时，损坏原件先备份再从捆绑 defaults/ 恢复落盘；
 * 技能包按「种子标记交付清单」裁决：未交付或内容损坏 → 整包恢复，已交付且被用户删除 → 尊重删除。
 * 捆绑目录用仓库真实 defaults/（electron 桩让 resolveBundledDefaultsDir 走向上查找）。
 *
 * 超时口径：夹具要重跑整轮出厂种子（19 个技能包整包交付），满载 worker 下偏慢，统一 60s 上限。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { rmWithRetry } from '../../helpers/cleanup'

// workspace-seed 依赖链 builtin-defaults 顶层 import electron；桩为抛错让捆绑目录定位走向上查找
const { mockGetPath } = vi.hoisted(() => ({ mockGetPath: vi.fn() }))
vi.mock('electron', () => ({
  app: {
    getPath: (...args: unknown[]) => mockGetPath(...args),
    getAppPath: () => { throw new Error('electron app 在单测中不可用') },
  },
}))
mockGetPath.mockImplementation(() => { throw new Error('electron app 在单测中不可用') })

import { seedWorkspaceDefaults, seedMarkerPath } from '../../../src/main/fs/workspace-seed'
import { repairWorkspaceConfig } from '../../../src/main/fs/workspace-repair'
import { readBundleText, listBundledSkills } from '../../../src/main/fs/builtin-defaults'
import { C } from '../../../src/shared/app-config'
import { CONSTANTS_FILE } from '../../../src/shared/protocol'

const BUNDLED_SKILLS = await listBundledSkills()
// 出厂配置文件清单（唯一真源 = workspace-repair 的 configSpecs）：八项，含 agents 下四份代理配置
const CONFIG_RELS = [
  CONSTANTS_FILE,
  C().paths.agentPresetsFile,
  C().paths.modelsFile,
  join(C().paths.agentDir, C().paths.toolBindingsFile),
  join(C().paths.agentDir, C().paths.skillBindingsFile),
  join(C().paths.agentDir, C().paths.directoryMappingFile),
  join(C().paths.agentDir, C().paths.scopeMatrixFile),
]

let wsRoot: string
let inkmindDir: string
let skillsDir: string

/** 出厂种子生成真实工作空间夹具（夹具即出厂真源，不硬编码出厂数据） */
async function seedWorkspace(): Promise<void> {
  await seedWorkspaceDefaults(wsRoot, inkmindDir)
}

function target(rel: string): string {
  return join(inkmindDir, rel)
}

beforeEach(async () => {
  wsRoot = await mkdtemp(join(tmpdir(), 'workspace-repair-test-'))
  inkmindDir = join(wsRoot, '.inkmind')
  skillsDir = join(inkmindDir, C().paths.skillsDir)
})

afterEach(async () => {
  vi.restoreAllMocks()
  await rmWithRetry(wsRoot)
})

describe('repairWorkspaceConfig · 出厂配置文件', () => {
  it('完好工作空间零改动：全部校验通过、不产生备份', async () => {
    await seedWorkspace()

    const report = await repairWorkspaceConfig(inkmindDir)

    expect(report.restoredFiles).toEqual([])
    expect(report.backups).toEqual([])
    expect(report.restoredSkills).toEqual([])
    expect(report.failures).toEqual([])
    expect(report.intactFiles).toBe(CONFIG_RELS.length)
    expect(report.intactSkills).toBe(BUNDLED_SKILLS.length)
    expect(report.skippedSkills).toEqual([])
  }, 60_000)

  it('文件缺失：从出厂恢复落盘且不产生备份', async () => {
    await seedWorkspace()
    const toolBindingsRel = join(C().paths.agentDir, C().paths.toolBindingsFile)
    await rm(target(toolBindingsRel), { force: true })
    await rm(target(C().paths.modelsFile), { force: true })

    const report = await repairWorkspaceConfig(inkmindDir)

    expect(report.restoredFiles.sort()).toEqual(
      [toolBindingsRel, C().paths.modelsFile].map(rel => rel.replace(/\\/g, '/')).sort(),
    )
    // 缺失恢复没有原件可备份：备份位为空串
    expect(report.backups).toEqual(['', ''])
    expect(report.failures).toEqual([])
    expect(await readFile(target(C().paths.modelsFile), 'utf-8')).toBe(await readBundleText(C().paths.modelsFile))
    // 出厂工具绑定原样恢复（与捆绑逐字一致）
    expect(await readFile(target(toolBindingsRel), 'utf-8')).toBe(await readBundleText(toolBindingsRel))
  }, 60_000)

  it('语法损坏：先备份损坏原件再从出厂恢复（备份内容可回查）', async () => {
    await seedWorkspace()
    const broken = '{ 这不是合法 JSON'
    const toolBindingsRel = join(C().paths.agentDir, C().paths.toolBindingsFile)
    await writeFile(target(toolBindingsRel), broken, 'utf-8')
    // agent-presets.yml 顶层不是条目列表：YAML 可解析但结构损坏，同样判损坏并恢复
    await writeFile(target(C().paths.agentPresetsFile), '{ "base": 123 }', 'utf-8')

    const report = await repairWorkspaceConfig(inkmindDir)

    expect(report.restoredFiles).toHaveLength(2)
    expect(report.backups).toHaveLength(2)
    const suffix = C().paths.configCorruptBackupSuffix
    for (const backup of report.backups) {
      expect(existsSync(backup)).toBe(true)
      expect(backup).toContain(suffix)
    }
    const toolBindingsBackup = report.backups.find(p => p.includes(C().paths.toolBindingsFile))
    expect(await readFile(toolBindingsBackup!, 'utf-8')).toBe(broken)
    // 备份命名按 `<原文件名><后缀><时间戳>`：agent-presets.yml 的损坏原件同样按名留底
    const presetsBackup = report.backups.find(p => p.includes(C().paths.agentPresetsFile))
    expect(presetsBackup).toBeTruthy()
    expect(await readFile(presetsBackup!, 'utf-8')).toBe('{ "base": 123 }')
    expect(await readFile(target(toolBindingsRel), 'utf-8')).toBe(await readBundleText(toolBindingsRel))
  }, 60_000)

  it('顶层结构损坏同样恢复：数组形态矩阵、缺 bindings 的技能绑定与工具绑定', async () => {
    await seedWorkspace()
    await writeFile(target(join(C().paths.agentDir, C().paths.scopeMatrixFile)), '[]', 'utf-8')
    await writeFile(target(join(C().paths.agentDir, C().paths.skillBindingsFile)), '{}', 'utf-8')
    await writeFile(target(join(C().paths.agentDir, C().paths.toolBindingsFile)), '[1,2]', 'utf-8')
    await writeFile(target(C().paths.modelsFile), '"字符串"', 'utf-8')

    const report = await repairWorkspaceConfig(inkmindDir)

    expect(report.restoredFiles).toHaveLength(4)
    expect(report.failures).toEqual([])
    expect(JSON.parse(await readFile(target(C().paths.modelsFile), 'utf-8'))).toEqual(
      JSON.parse(await readBundleText(C().paths.modelsFile)),
    )
    expect(JSON.parse(await readFile(target(join(C().paths.agentDir, C().paths.skillBindingsFile)), 'utf-8'))).toEqual(
      JSON.parse(await readBundleText(join(C().paths.agentDir, C().paths.skillBindingsFile))),
    )
    expect(JSON.parse(await readFile(target(join(C().paths.agentDir, C().paths.toolBindingsFile)), 'utf-8'))).toEqual(
      JSON.parse(await readBundleText(join(C().paths.agentDir, C().paths.toolBindingsFile))),
    )
  }, 60_000)

  it('合法 JSON 但嵌套结构损坏同样恢复：providers/bindings/映射/作用域逐项严格校验', async () => {
    await seedWorkspace()
    await writeFile(target(C().paths.modelsFile), '{"providers":"oops"}', 'utf-8')
    await writeFile(target(join(C().paths.agentDir, C().paths.toolBindingsFile)), '{"bindings":"oops"}', 'utf-8')
    await writeFile(target(join(C().paths.agentDir, C().paths.skillBindingsFile)), '{"bindings":{"novel-writer":"oops"}}', 'utf-8')
    await writeFile(target(join(C().paths.agentDir, C().paths.directoryMappingFile)), '{"正文/":3}', 'utf-8')
    await writeFile(target(join(C().paths.agentDir, C().paths.scopeMatrixFile)), '{"novel-writer":"everywhere"}', 'utf-8')

    const report = await repairWorkspaceConfig(inkmindDir)

    expect(report.restoredFiles).toHaveLength(5)
    expect(report.failures).toEqual([])
    expect(JSON.parse(await readFile(target(C().paths.modelsFile), 'utf-8'))).toEqual(
      JSON.parse(await readBundleText(C().paths.modelsFile)),
    )
    expect(JSON.parse(await readFile(target(join(C().paths.agentDir, C().paths.toolBindingsFile)), 'utf-8'))).toEqual(
      JSON.parse(await readBundleText(join(C().paths.agentDir, C().paths.toolBindingsFile))),
    )
    expect(JSON.parse(await readFile(target(join(C().paths.agentDir, C().paths.directoryMappingFile)), 'utf-8'))).toEqual(
      JSON.parse(await readBundleText(join(C().paths.agentDir, C().paths.directoryMappingFile))),
    )
  }, 60_000)

  it('配置校验边界：providers 非对象元素、imageProviders 非数组、默认图像模型非法、disabled 非数组均恢复', async () => {
    await seedWorkspace()
    await writeFile(target(C().paths.modelsFile), '{"providers":[],"imageProviders":"oops","defaultImageModelId":3}', 'utf-8')
    await writeFile(target(join(C().paths.agentDir, C().paths.skillBindingsFile)), '{"bindings":{},"disabled":"no"}', 'utf-8')
    const first = await repairWorkspaceConfig(inkmindDir)
    expect(first.restoredFiles).toHaveLength(2)
    await writeFile(target(C().paths.modelsFile), '{"providers":[null]}', 'utf-8')
    const second = await repairWorkspaceConfig(inkmindDir)
    expect(second.restoredFiles).toEqual([C().paths.modelsFile])
  }, 60_000)

  it('用户合法定制（可解析但与出厂不同）不被覆盖', async () => {
    await seedWorkspace()
    const toolBindingsRel = join(C().paths.agentDir, C().paths.toolBindingsFile)
    const custom = JSON.stringify({ bindings: { writer: ['read'] } })
    await writeFile(target(toolBindingsRel), custom, 'utf-8')
    // 结构合法的自定义代理配置（YAML 列表形态）：与出厂不同但可解析，不得被覆盖
    const customPresets = [
      '- id: inkmind-system-prompt',
      "  name: '@deepseek-ai/dsh-system-prompt'",
      '  config:',
      "    personaSuffix: '我的基础提示词'",
    ].join('\n')

    await writeFile(target(C().paths.agentPresetsFile), customPresets, 'utf-8')
    const report = await repairWorkspaceConfig(inkmindDir)

    expect(report.restoredFiles).toEqual([])
    expect(await readFile(target(toolBindingsRel), 'utf-8')).toBe(custom)
    expect(await readFile(target(C().paths.agentPresetsFile), 'utf-8')).toBe(customPresets)
  }, 60_000)

  it('同名目录占位（围栏判定非普通文件）：记录失败并保留现状，不盲目覆盖', async () => {
    await seedWorkspace()
    await rm(target(C().paths.modelsFile), { force: true })
    await mkdir(target(C().paths.modelsFile), { recursive: true })

    const report = await repairWorkspaceConfig(inkmindDir)

    expect(report.failures).toHaveLength(1)
    expect(report.failures[0].target).toBe(C().paths.modelsFile)
    expect(report.failures[0].reason).toContain('路径不是普通文件')
    expect(existsSync(target(C().paths.modelsFile))).toBe(true)
  }, 60_000)

  it('配置目录被同名文件占位：逐项记录失败，不阻断启动', async () => {
    await seedWorkspace()
    await rm(join(inkmindDir, C().paths.agentDir), { recursive: true, force: true })
    await writeFile(join(inkmindDir, C().paths.agentDir), '不是目录', 'utf-8')

    const report = await repairWorkspaceConfig(inkmindDir)

    // agents 下四份代理配置全部因父级非目录失败，其余配置与技能不受影响
    expect(report.failures).toHaveLength(4)
    expect(report.failures.every(f => f.target.startsWith(`${C().paths.agentDir}/`))).toBe(true)
    expect(report.intactFiles).toBe(CONFIG_RELS.length - 4)
  }, 60_000)

  it('常量覆盖层恢复后重载快照（工作空间覆盖重新生效）', async () => {
    await seedWorkspace()
    const appConfig = await import('../../../src/main/app-config')
    const reload = vi.spyOn(appConfig, 'reloadAppConstants')
    await rm(target('constants.json'), { force: true })

    const report = await repairWorkspaceConfig(inkmindDir)

    expect(report.restoredFiles).toContain('constants.json')
    expect(reload).toHaveBeenCalledTimes(1)
  }, 60_000)

  it('常量重载抛错时只记录失败，不向上抛（修复不阻断启动）', async () => {
    await seedWorkspace()
    const appConfig = await import('../../../src/main/app-config')
    vi.spyOn(appConfig, 'reloadAppConstants').mockImplementation(() => { throw new Error('重载桩故障') })
    await rm(target('constants.json'), { force: true })

    const report = await repairWorkspaceConfig(inkmindDir)

    expect(report.restoredFiles).toContain('constants.json')
    expect(report.failures.some(f => f.target === 'constants.json' && f.reason.includes('重载桩故障'))).toBe(true)
  }, 60_000)
})

describe('repairWorkspaceConfig · 出厂技能包', () => {
  it('目录缺失且未交付（种子标记无记录）：整包恢复并合并出厂绑定', async () => {
    await seedWorkspace()
    // 模拟打包态复制失败留下的空交付清单：技能目录全缺
    await writeFile(seedMarkerPath(inkmindDir), JSON.stringify({ seededAt: '2026-01-01T00:00:00.000Z', seededSkills: [] }), 'utf-8')
    await rm(skillsDir, { recursive: true, force: true })
    await mkdir(skillsDir, { recursive: true })
    // 绑定文件也被清成无该技能：恢复后必须由出厂绑定合并回来，否则技能对模型不可见
    const bindingsPath = target(join(C().paths.agentDir, C().paths.skillBindingsFile))
    const bindings = JSON.parse(await readFile(bindingsPath, 'utf-8')) as { bindings: Record<string, string[]> }
    const agentId = Object.keys(bindings.bindings).find(id => bindings.bindings[id].includes(BUNDLED_SKILLS[0].id))!
    bindings.bindings[agentId] = []
    await writeFile(bindingsPath, JSON.stringify(bindings, null, 2), 'utf-8')

    const report = await repairWorkspaceConfig(inkmindDir)

    expect(report.restoredSkills.sort()).toEqual(BUNDLED_SKILLS.map(s => s.id).sort())
    expect(report.failures).toEqual([])
    const restored = await readdir(skillsDir, { withFileTypes: true })
    expect(restored.filter(e => e.isDirectory()).map(e => e.name).sort()).toEqual(BUNDLED_SKILLS.map(s => s.id).sort())
    // 盘上不得残留临时/备份中转目录
    expect((await readdir(skillsDir)).filter(name => /\.(tmp|bak)-/.test(name))).toEqual([])
    const after = JSON.parse(await readFile(bindingsPath, 'utf-8')) as { bindings: Record<string, string[]> }
    expect(after.bindings[agentId]).toContain(BUNDLED_SKILLS[0].id)
  }, 120_000)

  it('目录缺失但在交付清单内：尊重用户删除语义不复活', async () => {
    await seedWorkspace()
    const removed = BUNDLED_SKILLS[0].id
    await rm(join(skillsDir, removed), { recursive: true, force: true })

    const report = await repairWorkspaceConfig(inkmindDir)

    expect(report.skippedSkills).toEqual([removed])
    expect(report.restoredSkills).toEqual([])
    expect(existsSync(join(skillsDir, removed))).toBe(false)
  }, 60_000)

  it('内容损坏（SKILL.md 为空）整包恢复', async () => {
    await seedWorkspace()
    const damaged = BUNDLED_SKILLS[0].id
    await writeFile(join(skillsDir, damaged, 'SKILL.md'), '   \n', 'utf-8')

    const report = await repairWorkspaceConfig(inkmindDir)

    expect(report.restoredSkills).toEqual([damaged])
    expect((await readFile(join(skillsDir, damaged, 'SKILL.md'), 'utf-8')).trim().length).toBeGreaterThan(0)
  }, 60_000)

  it('包内出厂文件缺失（脚本被删）整包恢复', async () => {
    await seedWorkspace()
    const withScript = BUNDLED_SKILLS.find(skill => existsSync(join(skill.dir, 'scripts')))
    expect(withScript).toBeDefined()
    const scriptName = (await readdir(join(withScript!.dir, 'scripts')))[0]
    await rm(join(skillsDir, withScript!.id, 'scripts', scriptName), { force: true })

    const report = await repairWorkspaceConfig(inkmindDir)

    expect(report.restoredSkills).toEqual([withScript!.id])
    expect(existsSync(join(skillsDir, withScript!.id, 'scripts', scriptName))).toBe(true)
  }, 60_000)

  it('技能包恢复失败：记录失败并保留现状（目标被同名文件占位）', async () => {
    await seedWorkspace()
    const blocked = BUNDLED_SKILLS[0].id
    await rm(join(skillsDir, blocked), { recursive: true, force: true })
    await writeFile(join(skillsDir, blocked), '不是目录', 'utf-8')

    const report = await repairWorkspaceConfig(inkmindDir)

    expect(report.failures.some(f => f.target === `${C().paths.skillsDir}/${blocked}`)).toBe(true)
    expect(report.restoredSkills).not.toContain(blocked)
  }, 60_000)

  it('出厂技能目录读取失败：记录失败并继续（其余配置已修复）', async () => {
    await seedWorkspace()
    const bundled = await import('../../../src/main/fs/builtin-defaults')
    vi.spyOn(bundled, 'listBundledSkills').mockRejectedValue(new Error('捆绑目录不可读'))
    await rm(target(C().paths.modelsFile), { force: true })

    const report = await repairWorkspaceConfig(inkmindDir)

    expect(report.failures.some(f => f.target === C().paths.skillsDir && f.reason.includes('捆绑目录不可读'))).toBe(true)
    expect(report.restoredFiles).toContain(C().paths.modelsFile)
  }, 60_000)
})

describe('repairWorkspaceConfig · 出厂已删常量键收敛', () => {
  it('覆盖层里出厂已删的键被剔除（dirNames.recap 等陈旧键不留痕）', async () => {
    await seedWorkspace()
    // 模拟旧版覆盖层：写进两个出厂已不存在的键（嵌套与顶层各一）
    const overlay = JSON.parse(await readFile(target(CONSTANTS_FILE), 'utf-8')) as Record<string, unknown>
    const dirNames = overlay.dirNames as Record<string, unknown>
    dirNames.recap = '摘要'
    overlay.retiredKey = { deep: 1 }
    await writeFile(target(CONSTANTS_FILE), JSON.stringify(overlay), 'utf-8')

    const report = await repairWorkspaceConfig(inkmindDir)

    expect(report.failures).toEqual([])
    const after = JSON.parse(await readFile(target(CONSTANTS_FILE), 'utf-8')) as Record<string, unknown>
    // 全量旧快照 = 出厂默认 + 两个陈旧键：默认键全部剔除后覆盖层回到空对象（升级拿新值）
    expect(after).toEqual({})
  }, 60_000)

  it('只保留用户真正改过的键（同段其余默认键剔除，段内不再固化旧版）', async () => {
    await seedWorkspace()
    const overlay = JSON.parse(await readFile(target(CONSTANTS_FILE), 'utf-8')) as Record<string, unknown>
    ;(overlay.dirNames as Record<string, unknown>).mainOutline = '自定义总纲'
    await writeFile(target(CONSTANTS_FILE), JSON.stringify(overlay), 'utf-8')

    await repairWorkspaceConfig(inkmindDir)

    const after = JSON.parse(await readFile(target(CONSTANTS_FILE), 'utf-8')) as Record<string, unknown>
    expect(after).toEqual({ dirNames: { mainOutline: '自定义总纲' } })
  }, 60_000)

  it('空对象段（无任何有效覆盖）整段剔除', async () => {
    await seedWorkspace()
    await writeFile(target(CONSTANTS_FILE), JSON.stringify({ app: {} }), 'utf-8')

    await repairWorkspaceConfig(inkmindDir)

    const after = JSON.parse(await readFile(target(CONSTANTS_FILE), 'utf-8')) as Record<string, unknown>
    expect(after).toEqual({})
  }, 60_000)

  it('覆盖层损坏不动本路径（交给配置修复备份恢复）', async () => {
    await seedWorkspace()
    await writeFile(target(CONSTANTS_FILE), '{{{ 损坏', 'utf-8')

    const report = await repairWorkspaceConfig(inkmindDir)

    // 损坏由配置修复路径备份恢复；恢复出的全量出厂副本随后被覆盖层归一为空（默认值直接走出厂）
    expect(report.restoredFiles).toContain(CONSTANTS_FILE)
    const after = JSON.parse(await readFile(target(CONSTANTS_FILE), 'utf-8')) as Record<string, unknown>
    expect(after).toEqual({})
  }, 60_000)
})
