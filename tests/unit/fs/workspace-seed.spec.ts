/**
 * 工作空间出厂数据种子单元测试（src/main/fs/workspace-seed.ts）
 *
 * 新契约：出厂捆绑 defaults/ = 安装真源，选择工作空间时一次性种子进 .inkmind/，
 * 此后工作空间副本即运行时真源（可自由修改/删除，与自装内容同权）。覆盖：
 * - seedWorkspaceDefaults 首次种子（全量配置文件 + AGENTS.md + 全部捆绑技能 + 种子标记）
 * - 种子标记（.seed-marker.json）存在时二次调用 no-op：用户删除的内容重启不复活
 * - 已存在文件不被覆盖（用户定制保留，缺失才复制）
 * - reseedAgentConfig 恢复默认：代理配置四文件 + agent-presets.yml 回出厂内容；
 *   models.json（用户供应商凭据）、工作流模板（独立恢复入口）与 .inkmind/skills 保持用户现状不动
 * 捆绑目录用仓库真实 defaults/（不设 INKMIND_DEFAULTS_DIR，resolveBundledDefaultsDir 向上查找定位）
 *
 * 超时口径：技能包交付已改为「同盘临时目录 cp → rename 提交」（replaceSkillPackage），
 * 每个出厂技能比旧实现多一次 cp + 两次 rename 与 canonical 复查，满载 worker 下整轮种子明显变慢，
 * 本文件用例统一按 60s 上限执行（断言口径不变）。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { rmWithRetry } from '../../helpers/cleanup'

// Mock electron's app.getPath（与 workspace-init.spec.ts 同写法：mock 工厂引用的变量必须提升）。
// workspace-seed 本身不用 electron，但依赖链 agent-config/builtin-defaults 顶层 import app；
// 桩为抛错让 resolveBundledDefaultsDir 走向上查找，定位仓库真实 defaults/
const { mockGetPath } = vi.hoisted(() => ({ mockGetPath: vi.fn() }))
vi.mock('electron', () => ({
  app: {
    getPath: (...args: unknown[]) => mockGetPath(...args)
  }
}))
mockGetPath.mockImplementation(() => { throw new Error('electron app 在单测中不可用') })

import {
  seedWorkspaceDefaults,
  reseedAgentConfig,
  seedMarkerPath,
} from '../../../src/main/fs/workspace-seed'
import {
  listBundledSkills,
  readBundledAgentPresets,
  readBundledToolBindings,
  readBundledSkillBindings,
  readBundledDirectoryMapping,
} from '../../../src/main/fs/builtin-defaults'
import { effectiveToolBindings } from '../../../src/main/fs/agent-config'
import { C } from '../../../src/shared/app-config'

// 期望值真源：仓库真实 defaults/ 捆绑内容（动态读取，不硬编码出厂数据）
const BUNDLED_AGENT_PRESETS = await readBundledAgentPresets()
const BUNDLED_SKILLS = await listBundledSkills()
// 出厂「产物内容边界」段首句探针：从捆绑 AGENTS.md 现取，出厂文案调整不再需要同步改测试

// 种子应落盘的 .inkmind/ 内全量出厂文件（workspace-seed COPY_FILES 契约）
const SEEDED_FILES = [
  C().paths.agentPresetsFile,
  C().paths.modelsFile,
  join(C().paths.agentDir, C().paths.toolBindingsFile),
  join(C().paths.agentDir, C().paths.skillBindingsFile),
  join(C().paths.agentDir, C().paths.directoryMappingFile),
  join(C().paths.agentDir, C().paths.scopeMatrixFile),
]

/** 工作空间工具绑定表路径（副本形状 = { bindings: { agentId: string[] } }） */
function toolBindingsPath(): string {
  return join(inkmindDir, C().paths.agentDir, C().paths.toolBindingsFile)
}

let wsRoot: string
let inkmindDir: string

beforeEach(async () => {
  wsRoot = await mkdtemp(join(tmpdir(), 'workspace-seed-test-'))
  inkmindDir = join(wsRoot, '.inkmind')
})

afterEach(async () => {
  await rmWithRetry(wsRoot)
})

describe('seedWorkspaceDefaults（首次种子）', () => {
  it('种子全部出厂文件、AGENTS.md、全部捆绑技能并写入种子标记', async () => {
    await seedWorkspaceDefaults(wsRoot, inkmindDir)

    for (const rel of SEEDED_FILES) {
      expect(existsSync(join(inkmindDir, rel)), `种子文件缺失: ${rel}`).toBe(true)
    }
    // 工作空间级代理指令种子到工作空间根（AGENTS.md 指令插件的项目根基线）
    expect(existsSync(join(wsRoot, 'AGENTS.md'))).toBe(true)
    const instructions = await readFile(join(wsRoot, 'AGENTS.md'), 'utf-8')
    // 工作空间根指令保持领域中立；小说专属的设定/章号契约在项目级模板中交付
    expect(instructions).toContain('通用、全局、小说、剧本四类')
    expect(instructions).toContain('全局助手')
    const novelTemplate = C().paths.workspaceInstructionsSeedTemplates.novel
    expect(novelTemplate).toContain('设定够用即好')
    expect(novelTemplate).toContain('规划与章号契约')
    expect(novelTemplate).toContain('章号全书连续')
    expect(novelTemplate).toContain('缺省即缺省')
    expect(novelTemplate).not.toContain('篇幅与层级')
    // 种子标记落盘：后续启动据此跳过种子
    expect(existsSync(seedMarkerPath(inkmindDir))).toBe(true)

    // 出厂技能逐个种子进 .inkmind/skills/（与 listBundledSkills 捆绑同源断言，勿硬编码技能清单）
    expect(BUNDLED_SKILLS.length).toBeGreaterThan(0)
    const seededSkillDirs = (await readdir(join(inkmindDir, 'skills'), { withFileTypes: true }))
      .filter(entry => entry.isDirectory())
      .map(entry => entry.name)
      .sort()
    expect(seededSkillDirs).toEqual(BUNDLED_SKILLS.map(skill => skill.id).sort())
    // 技能包经「同盘临时目录 cp → rename 提交」交付：盘上不得残留 .tmp-*/.bak-* 中转目录
    expect((await readdir(join(inkmindDir, 'skills'))).filter(name => /\.(tmp|bak)-/.test(name))).toEqual([])

    // YAML 文本原样复制：注释不因序列化往返丢失
    expect(await readFile(join(inkmindDir, C().paths.agentPresetsFile), 'utf-8')).toBe(BUNDLED_AGENT_PRESETS)
  }, 60_000)

  it('种子标记存在时二次调用为 no-op：用户删除的内容不复活', async () => {
    await seedWorkspaceDefaults(wsRoot, inkmindDir)

    // 模拟用户删除：一个出厂技能目录 + 一个出厂配置文件
    const deletedSkill = BUNDLED_SKILLS[0].id
    await rm(join(inkmindDir, 'skills', deletedSkill), { recursive: true, force: true })

    // 重启等价路径：再次种子被标记拦截，已删内容不复活
    await seedWorkspaceDefaults(wsRoot, inkmindDir)

    expect(existsSync(join(inkmindDir, 'skills', deletedSkill))).toBe(false)
  }, 60_000)

  it('已存在文件不被覆盖：用户改过的 agent-presets.yml 与同名技能目录保留现状', async () => {
    // 种子前用户已有定制（旧工作空间升级/手动预置）：缺失才复制
    await mkdir(inkmindDir, { recursive: true })
    const customPresets = [
      '- id: inkmind-system-prompt',
      "  name: '@deepseek-ai/dsh-system-prompt'",
      '  config:',
      "    personaSuffix: '用户自定义基础提示词'",
    ].join('\n')
    await writeFile(join(inkmindDir, C().paths.agentPresetsFile), customPresets, 'utf-8')
    // 与出厂技能同名的目录已存在（用户自己的内容）：捆绑内容不覆盖复制进去
    const ownSkillId = BUNDLED_SKILLS[0].id
    await mkdir(join(inkmindDir, 'skills', ownSkillId), { recursive: true })
    await writeFile(join(inkmindDir, 'skills', ownSkillId, 'custom.txt'), '用户内容', 'utf-8')

    await seedWorkspaceDefaults(wsRoot, inkmindDir)

    expect(await readFile(join(inkmindDir, C().paths.agentPresetsFile), 'utf-8')).toBe(customPresets)
    expect(await readFile(join(inkmindDir, 'skills', ownSkillId, 'custom.txt'), 'utf-8')).toBe('用户内容')
    expect(existsSync(join(inkmindDir, 'skills', ownSkillId, 'skill.json'))).toBe(false)
    // 其余缺失的出厂文件与种子标记照常落盘
    expect(existsSync(seedMarkerPath(inkmindDir))).toBe(true)
    // 预置同名用户技能不得被登记为出厂交付，否则下次启动出厂同步会整包覆盖/回收
    const marker = JSON.parse(await readFile(seedMarkerPath(inkmindDir), 'utf-8')) as { seededSkills: string[] }
    expect(marker.seededSkills).not.toContain(ownSkillId)
    await seedWorkspaceDefaults(wsRoot, inkmindDir)
    expect(await readFile(join(inkmindDir, 'skills', ownSkillId, 'custom.txt'), 'utf-8')).toBe('用户内容')
    expect(existsSync(join(inkmindDir, 'skills', ownSkillId, 'skill.json'))).toBe(false)
  }, 60_000)

  it('出厂工具矩阵整表可读：general 行进种子副本与台账，通用代理生效绑定非空', async () => {
    // 回归钉：出厂表出现 general 行曾让 readBundledToolBindings 抛错（种子告警 + 台账留空），
    // 且工作空间副本的 general 行曾在读取时被剔除——通用代理当场零工具。
    // general 与其余内置代理同表维护后，首种子必须整表落盘、台账记录、生效读取原样返回。
    await seedWorkspaceDefaults(wsRoot, inkmindDir)

    const factory = await readBundledToolBindings()
    expect(factory[C().agents.novelGeneralId]).toBeDefined()
    // 种子副本 = 出厂整表（general 行在内）
    const seeded = JSON.parse(await readFile(toolBindingsPath(), 'utf-8')) as { bindings: Record<string, string[]> }
    expect(seeded.bindings).toEqual(factory)
    // 标记台账记出厂快照（含 general 行）
    const marker = JSON.parse(await readFile(seedMarkerPath(inkmindDir), 'utf-8')) as { seededTools?: Record<string, string[]> }
    expect(marker.seededTools).toEqual(factory)
    // 生效读取（运行时真源）保留 general 行：通用代理按绑定表 × 注册表拿工具，不再被削空
    const effective = await effectiveToolBindings(inkmindDir)
    expect(effective[C().agents.novelGeneralId]).toEqual(factory[C().agents.novelGeneralId])
  }, 60_000)
})

describe('出厂技能增量交付（升级路径）', () => {
  /** 读种子标记（新版含 seededSkills 清单） */
  async function readMarker(): Promise<{ seededAt: string; seededSkills?: string[] }> {
    return JSON.parse(await readFile(seedMarkerPath(inkmindDir), 'utf-8')) as { seededAt: string; seededSkills?: string[] }
  }

  it('新版标记：清单外的捆绑技能在下次启动补交付并合并出厂绑定', async () => {
    await seedWorkspaceDefaults(wsRoot, inkmindDir)
    const marker = await readMarker()
    expect(Array.isArray(marker.seededSkills)).toBe(true)
    expect(marker.seededSkills!.sort()).toEqual(BUNDLED_SKILLS.map(s => s.id).sort())

    // 模拟升级：捆绑侧新增了 write-body（清单与盘上都不存在 = 未交付过）
    await rm(join(inkmindDir, 'skills', 'write-body'), { recursive: true, force: true })
    await writeFile(seedMarkerPath(inkmindDir), JSON.stringify({
      ...marker,
      seededSkills: marker.seededSkills!.filter(id => id !== 'write-body'),
    }), 'utf-8')
    // 工作空间绑定里也去掉 write-body：验证交付后出厂绑定被合并回来
    const bindingsPath = join(inkmindDir, 'agents', 'skill-bindings.json')
    const bindingsFile = JSON.parse(await readFile(bindingsPath, 'utf-8')) as { bindings: Record<string, string[]> }
    bindingsFile.bindings['novel-writer'] = bindingsFile.bindings['novel-writer'].filter(id => id !== 'write-body')
    await writeFile(bindingsPath, JSON.stringify(bindingsFile, null, 2), 'utf-8')

    await seedWorkspaceDefaults(wsRoot, inkmindDir)

    expect(existsSync(join(inkmindDir, 'skills', 'write-body', 'SKILL.md'))).toBe(true)
    const after = JSON.parse(await readFile(bindingsPath, 'utf-8')) as { bindings: Record<string, string[]> }
    expect(after.bindings['novel-writer']).toContain('write-body')
    const markerAfter = await readMarker()
    expect(markerAfter.seededSkills!.sort()).toEqual(BUNDLED_SKILLS.map(s => s.id).sort())
  }, 60_000)

  it('清单内被用户删除的技能不复活（增量交付只补清单外）', async () => {
    await seedWorkspaceDefaults(wsRoot, inkmindDir)
    // 用户卸载 write-body：盘上删除，标记清单保留
    await rm(join(inkmindDir, 'skills', 'write-body'), { recursive: true, force: true })
    await seedWorkspaceDefaults(wsRoot, inkmindDir)
    expect(existsSync(join(inkmindDir, 'skills', 'write-body'))).toBe(false)
  }, 60_000)
})

describe('出厂工具绑定增量交付（升级路径）', () => {
  /** 工作空间工具绑定表的 bindings 键（出厂副本形状 = { bindings }） */
  async function readBindings(): Promise<Record<string, string[]>> {
    return (JSON.parse(await readFile(toolBindingsPath(), 'utf-8')) as { bindings: Record<string, string[]> }).bindings
  }
  async function writeBindings(bindings: Record<string, string[]>): Promise<void> {
    await writeFile(toolBindingsPath(), JSON.stringify({ bindings }, null, 2), 'utf-8')
  }
  async function readMarker(): Promise<{ seededAt: string; seededSkills: string[]; seededTools?: Record<string, string[]> }> {
    return JSON.parse(await readFile(seedMarkerPath(inkmindDir), 'utf-8')) as { seededAt: string; seededSkills: string[]; seededTools?: Record<string, string[]> }
  }

  it('旧标记（无工具台账）：重启补齐工作空间缺失的出厂工具绑定并写台账', async () => {
    await seedWorkspaceDefaults(wsRoot, inkmindDir)
    const factory = await readBundledToolBindings()
    // 取一条当前出厂确实授予 worldview 的非 read 绑定项作样本
    const sample = factory['novel-worldview']!.find(tool => tool !== 'read')!
    expect(sample).toBeTruthy()
    // 模拟旧形状工作空间：worldview 条目缺该出厂绑定项
    const bindings = await readBindings()
    bindings['novel-worldview'] = bindings['novel-worldview']!.filter(tool => tool !== sample)
    await writeBindings(bindings)
    // 模拟旧版标记：剥离 seededTools 台账
    const marker = await readMarker()
    await writeFile(seedMarkerPath(inkmindDir), JSON.stringify({ seededAt: marker.seededAt, seededSkills: marker.seededSkills }), 'utf-8')

    await seedWorkspaceDefaults(wsRoot, inkmindDir)

    const after = await readBindings()
    expect(after['novel-worldview']).toContain(sample)
    const markerAfter = await readMarker()
    expect(markerAfter.seededTools).toEqual(factory)
  }, 60_000)

  it('台账内的绑定项被用户显式移除后不复活（增量只补台账外新增）', async () => {
    await seedWorkspaceDefaults(wsRoot, inkmindDir)
    const factory = await readBundledToolBindings()
    const sample = factory['novel-worldview']!.find(tool => tool !== 'read')!
    const bindings = await readBindings()
    bindings['novel-worldview'] = bindings['novel-worldview']!.filter(tool => tool !== sample)
    await writeBindings(bindings)

    await seedWorkspaceDefaults(wsRoot, inkmindDir)

    const after = await readBindings()
    expect(after['novel-worldview']).not.toContain(sample)
  }, 60_000)
})

describe('reseedAgentConfig（恢复默认）', () => {
  it('改坏/删除的代理配置恢复出厂；模型配置、工作流模板与技能保持用户现状', async () => {
    await seedWorkspaceDefaults(wsRoot, inkmindDir)
    const toolBindingsRel = join(C().paths.agentDir, C().paths.toolBindingsFile)
    const skillBindingsRel = join(C().paths.agentDir, C().paths.skillBindingsFile)

    // 用户现状：改坏/删除恢复范围内的文件
    await writeFile(join(inkmindDir, toolBindingsRel), '{{{ 手工改坏', 'utf-8')
    await rm(join(inkmindDir, C().paths.agentDir, C().paths.scopeMatrixFile), { force: true })
    await rm(join(inkmindDir, skillBindingsRel), { force: true })
    await writeFile(join(inkmindDir, C().paths.agentPresetsFile), '# 用户改过', 'utf-8')
    const userModels = JSON.stringify({ providers: [{ id: 'user-provider', name: '用户供应商' }] })
    await writeFile(join(inkmindDir, C().paths.modelsFile), userModels, 'utf-8')
    const deletedSkill = BUNDLED_SKILLS[0].id
    await rm(join(inkmindDir, 'skills', deletedSkill), { recursive: true, force: true })
    await mkdir(join(inkmindDir, 'skills', 'user-own-skill'), { recursive: true })
    await writeFile(join(inkmindDir, 'skills', 'user-own-skill', 'SKILL.md'), '# 用户自装技能', 'utf-8')

    await reseedAgentConfig(inkmindDir)

    // 恢复范围：代理配置四文件全部回到出厂内容
    const toolBindings = JSON.parse(await readFile(join(inkmindDir, toolBindingsRel), 'utf-8')) as { bindings: Record<string, string[]> }
    expect(toolBindings.bindings).toEqual(await readBundledToolBindings())
    const skillBindings = JSON.parse(await readFile(join(inkmindDir, skillBindingsRel), 'utf-8')) as { bindings: Record<string, string[]> }
    expect(skillBindings.bindings).toEqual(await readBundledSkillBindings())
    expect(JSON.parse(await readFile(join(inkmindDir, C().paths.agentDir, C().paths.directoryMappingFile), 'utf-8'))).toEqual(await readBundledDirectoryMapping())
    // 代理配置文本原样复制（agent-presets.yml 的 YAML 注释保留）
    expect(await readFile(join(inkmindDir, C().paths.agentPresetsFile), 'utf-8')).toBe(BUNDLED_AGENT_PRESETS)
    // 模型供应商配置不在恢复范围：用户内容原样保留（防「恢复默认」静默清空供应商资产）
    expect(await readFile(join(inkmindDir, C().paths.modelsFile), 'utf-8')).toBe(userModels)
    // 范围之外的用户数据不动：已删出厂技能不复活、自装技能保留
    expect(existsSync(join(inkmindDir, 'skills', deletedSkill))).toBe(false)
    expect(existsSync(join(inkmindDir, 'skills', 'user-own-skill', 'SKILL.md'))).toBe(true)
    // 种子标记不参与恢复默认（不触发整空间重新种子）
    expect(existsSync(seedMarkerPath(inkmindDir))).toBe(true)
  }, 60_000)
})
