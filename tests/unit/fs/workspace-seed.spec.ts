/**
 * 工作空间出厂数据种子单元测试（src/main/fs/workspace-seed.ts）。
 *
 * 契约：出厂捆绑 defaults/ = 安装真源，选择工作空间时一次性种子进 .inkmind/；
 * 此后工作空间副本即运行时真源（可自由修改/删除，与自装内容同权）。覆盖：
 * - seedWorkspaceDefaults 首次种子（全量配置文件 + AGENTS.md + 全部捆绑技能 + 种子标记）
 * - 种子标记（.seed-marker.json）存在时二次调用 no-op：用户删除的内容重启不复活
 * - 已存在文件不被覆盖（用户定制保留，缺失才复制）
 * - reseedAgentConfig 恢复默认：代理配置四文件 + agent-presets.yml 回出厂内容；
 *   models.json（用户供应商凭据）与 .inkmind/skills 保持用户现状不动
 * 捆绑目录用仓库真实 defaults/（不设 INKMIND_DEFAULTS_DIR，resolveBundledDefaultsDir 向上查找定位）。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { rmWithRetry } from '../../helpers/cleanup'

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

const BUNDLED_AGENT_PRESETS = await readBundledAgentPresets()
const BUNDLED_SKILLS = await listBundledSkills()

const SEEDED_FILES = [
  C().paths.agentPresetsFile,
  C().paths.modelsFile,
  join(C().paths.agentDir, C().paths.toolBindingsFile),
  join(C().paths.agentDir, C().paths.skillBindingsFile),
  join(C().paths.agentDir, C().paths.directoryMappingFile),
  join(C().paths.agentDir, C().paths.scopeMatrixFile),
]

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
    expect(existsSync(join(wsRoot, 'AGENTS.md'))).toBe(true)
    const instructions = await readFile(join(wsRoot, 'AGENTS.md'), 'utf-8')
    expect(instructions).toContain('通用、全局、小说、剧本四类')
    expect(instructions).toContain('全局助手')
    const novelTemplate = C().paths.workspaceInstructionsSeedTemplates.novel
    expect(novelTemplate).toContain('设定够用即好')
    expect(novelTemplate).toContain('规划与章号契约')
    expect(novelTemplate).toContain('章号全书连续')
    expect(novelTemplate).toContain('缺省即缺省')
    expect(novelTemplate).not.toContain('篇幅与层级')
    expect(existsSync(seedMarkerPath(inkmindDir))).toBe(true)
    const marker = JSON.parse(await readFile(seedMarkerPath(inkmindDir), 'utf-8')) as { seededAt: string; seededSkills: string[] }
    expect(typeof marker.seededAt).toBe('string')
    expect(marker.seededSkills.sort()).toEqual(BUNDLED_SKILLS.map(skill => skill.id).sort())

    expect(BUNDLED_SKILLS.length).toBeGreaterThan(0)
    const seededSkillDirs = (await readdir(join(inkmindDir, 'skills'), { withFileTypes: true }))
      .filter(entry => entry.isDirectory())
      .map(entry => entry.name)
      .sort()
    expect(seededSkillDirs).toEqual(BUNDLED_SKILLS.map(skill => skill.id).sort())
    expect((await readdir(join(inkmindDir, 'skills'))).filter(name => /\.(tmp|bak)-/.test(name))).toEqual([])
    expect(await readFile(join(inkmindDir, C().paths.agentPresetsFile), 'utf-8')).toBe(BUNDLED_AGENT_PRESETS)
  }, 60_000)

  it('种子标记存在时二次调用为 no-op：用户删除的内容不复活', async () => {
    await seedWorkspaceDefaults(wsRoot, inkmindDir)
    const deletedSkill = BUNDLED_SKILLS[0].id
    await rm(join(inkmindDir, 'skills', deletedSkill), { recursive: true, force: true })

    await seedWorkspaceDefaults(wsRoot, inkmindDir)

    expect(existsSync(join(inkmindDir, 'skills', deletedSkill))).toBe(false)
  }, 60_000)

  it('已存在文件不被覆盖：用户改过的 agent-presets.yml 与同名技能目录保留现状', async () => {
    await mkdir(inkmindDir, { recursive: true })
    const customPresets = [
      '- id: inkmind-system-prompt',
      "  name: '@deepseek-ai/dsh-system-prompt'",
      '  config:',
      "    personaSuffix: '用户自定义基础提示词'",
    ].join('\n')
    await writeFile(join(inkmindDir, C().paths.agentPresetsFile), customPresets, 'utf-8')
    const ownSkillId = BUNDLED_SKILLS[0].id
    await mkdir(join(inkmindDir, 'skills', ownSkillId), { recursive: true })
    await writeFile(join(inkmindDir, 'skills', ownSkillId, 'custom.txt'), '用户内容', 'utf-8')

    await seedWorkspaceDefaults(wsRoot, inkmindDir)

    expect(await readFile(join(inkmindDir, C().paths.agentPresetsFile), 'utf-8')).toBe(customPresets)
    expect(await readFile(join(inkmindDir, 'skills', ownSkillId, 'custom.txt'), 'utf-8')).toBe('用户内容')
    expect(existsSync(join(inkmindDir, 'skills', ownSkillId, 'skill.json'))).toBe(false)
    expect(existsSync(seedMarkerPath(inkmindDir))).toBe(true)
    const marker = JSON.parse(await readFile(seedMarkerPath(inkmindDir), 'utf-8')) as { seededSkills: string[] }
    expect(marker.seededSkills).not.toContain(ownSkillId)
    await seedWorkspaceDefaults(wsRoot, inkmindDir)
    expect(await readFile(join(inkmindDir, 'skills', ownSkillId, 'custom.txt'), 'utf-8')).toBe('用户内容')
    expect(existsSync(join(inkmindDir, 'skills', ownSkillId, 'skill.json'))).toBe(false)
  }, 60_000)

  it('出厂工具矩阵整表落盘且生效读取保留 general 行', async () => {
    await seedWorkspaceDefaults(wsRoot, inkmindDir)

    const factory = await readBundledToolBindings()
    expect(factory[C().agents.novelGeneralId]).toBeDefined()
    const seeded = JSON.parse(await readFile(toolBindingsPath(), 'utf-8')) as { bindings: Record<string, string[]> }
    expect(seeded.bindings).toEqual(factory)
    const effective = await effectiveToolBindings(inkmindDir)
    expect(effective[C().agents.novelGeneralId]).toEqual(factory[C().agents.novelGeneralId])
  }, 60_000)
})

describe('reseedAgentConfig（恢复默认）', () => {
  it('改坏/删除的代理配置恢复出厂；模型配置与技能保持用户现状', async () => {
    await seedWorkspaceDefaults(wsRoot, inkmindDir)
    const toolBindingsRel = join(C().paths.agentDir, C().paths.toolBindingsFile)
    const skillBindingsRel = join(C().paths.agentDir, C().paths.skillBindingsFile)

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

    const toolBindings = JSON.parse(await readFile(join(inkmindDir, toolBindingsRel), 'utf-8')) as { bindings: Record<string, string[]> }
    expect(toolBindings.bindings).toEqual(await readBundledToolBindings())
    const skillBindings = JSON.parse(await readFile(join(inkmindDir, skillBindingsRel), 'utf-8')) as { bindings: Record<string, string[]> }
    expect(skillBindings.bindings).toEqual(await readBundledSkillBindings())
    expect(JSON.parse(await readFile(join(inkmindDir, C().paths.agentDir, C().paths.directoryMappingFile), 'utf-8'))).toEqual(await readBundledDirectoryMapping())
    expect(await readFile(join(inkmindDir, C().paths.agentPresetsFile), 'utf-8')).toBe(BUNDLED_AGENT_PRESETS)
    expect(await readFile(join(inkmindDir, C().paths.modelsFile), 'utf-8')).toBe(userModels)
    expect(existsSync(join(inkmindDir, 'skills', deletedSkill))).toBe(false)
    expect(existsSync(join(inkmindDir, 'skills', 'user-own-skill', 'SKILL.md'))).toBe(true)
    expect(existsSync(seedMarkerPath(inkmindDir))).toBe(true)
  }, 60_000)
})
