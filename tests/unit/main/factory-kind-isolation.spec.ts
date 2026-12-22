/**
 * 作品领域隔离与出厂资产契约：
 * - 35 个出厂技能均声明 novel / screenplay / global，且与清单一致，不再存在 shared 跨域技能；
 * - 15 个内置代理分属小说/剧本/全局三个领域，配置与提示词一一对应；
 * - 代理技能/工具绑定只绑定本领域能力（工具可保留全集，运行时再过滤）。
 */
import { describe, it, expect } from 'vitest'
import { readFile, readdir, stat } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join, resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { agentDomainOf, normalizeWorkDomain, type WorkDomain } from '../../../src/shared/work-kind'
import { parseAgentPresetsText } from '../../../src/main/fs/agent-presets-format'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')
const skillsDir = join(repoRoot, 'defaults', 'skills')
const agentsDir = join(repoRoot, 'defaults', 'agents')

const EXPECTED_SKILL_SCOPE: Record<string, WorkDomain> = {
  'adapt-to-script': 'screenplay',
  'brainstorm-ideas': 'novel',
  'build-character': 'novel',
  'build-cover': 'novel',
  'build-outline': 'novel',
  'build-publish': 'novel',
  'build-script-character': 'screenplay',
  'build-script-outline': 'screenplay',
  'build-script-setting': 'screenplay',
  'build-worldview': 'novel',
  'consistency-guard': 'novel',
  'de-ai-flavor': 'novel',
  'extract-visual-assets': 'screenplay',
  'fanqie-chapter-upload': 'novel',
  'global-project-setup': 'global',
  'global-workspace-admin': 'global',
  'golden-three-chapters': 'novel',
  'import-novel': 'global',
  'novelize-script': 'novel',
  'plot-threads': 'novel',
  'reference-analysis': 'novel',
  'research-notes': 'novel',
  'screenplay-brainstorm-ideas': 'screenplay',
  'screenplay-build-cover': 'screenplay',
  'screenplay-build-publish': 'screenplay',
  'screenplay-reference-analysis': 'screenplay',
  'screenplay-research-notes': 'screenplay',
  'screenplay-web-research': 'screenplay',
  'script-check': 'screenplay',
  'script-de-ai-flavor': 'screenplay',
  'script-doctor': 'screenplay',
  'web-research': 'novel',
  'webnovel-style': 'novel',
  'write-body': 'novel',
  'write-script': 'screenplay',
}

const EXPECTED_AGENTS: Record<string, WorkDomain> = {
  'novel-general': 'novel',
  'novel-worldview': 'novel',
  'novel-character': 'novel',
  'novel-outline': 'novel',
  'novel-writer': 'novel',
  'novel-research': 'novel',
  'novel-publish': 'novel',
  'screenplay-general': 'screenplay',
  'screenplay-setting': 'screenplay',
  'screenplay-character': 'screenplay',
  'screenplay-assets': 'screenplay',
  'screenplay-outline': 'screenplay',
  'screenplay-writer': 'screenplay',
  'screenplay-research': 'screenplay',
  'screenplay-publish': 'screenplay',
  global: 'global',
}

async function factorySkillDirs(): Promise<string[]> {
  const entries = await readdir(skillsDir)
  const dirs: string[] = []
  for (const entry of entries) {
    if ((await stat(join(skillsDir, entry))).isDirectory()) dirs.push(entry)
  }
  return dirs.sort()
}

describe('出厂领域隔离契约', () => {
  it('35 个出厂技能齐全，每个 SKILL.md 声明与期望一致的领域且无跨域共享', async () => {
    const dirs = await factorySkillDirs()
    expect(dirs).toEqual(Object.keys(EXPECTED_SKILL_SCOPE).sort())
    for (const id of dirs) {
      const text = await readFile(join(skillsDir, id, 'SKILL.md'), 'utf-8')
      const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1] ?? ''
      const declared = /projectKind:\s*([a-z]+)/.exec(frontmatter)?.[1]
      expect(declared, `${id} 缺少 projectKind`).toBe(EXPECTED_SKILL_SCOPE[id])
      expect(normalizeWorkDomain(declared), id).toBe(EXPECTED_SKILL_SCOPE[id])
      expect(text, `${id} 不得残留编码损坏`).not.toMatch(/displayName:.*\?/)
    }
  })

  it('16 个内置代理人设齐全，代理 ID 与领域归属一致', async () => {
    const yaml = await readFile(join(repoRoot, 'defaults', 'agent-presets.yml'), 'utf-8')
    const parsed = parseAgentPresetsText(yaml)
    const ids = Object.keys(parsed.agents).sort()
    expect(ids).toEqual(Object.keys(EXPECTED_AGENTS).sort())
    for (const id of ids) expect(agentDomainOf(id)).toBe(EXPECTED_AGENTS[id])
  })

  it('技能绑定与工具绑定覆盖全部 16 个代理，技能绑定不跨领域', async () => {
    const skillBindings = JSON.parse(await readFile(join(agentsDir, 'skill-bindings.json'), 'utf-8')) as {
      bindings: Record<string, string[]>
    }
    const toolBindings = JSON.parse(await readFile(join(agentsDir, 'tool-bindings.json'), 'utf-8')) as {
      bindings: Record<string, string[]>
    }
    expect(Object.keys(skillBindings.bindings).sort()).toEqual(Object.keys(EXPECTED_AGENTS).filter(id => !['novel-general', 'screenplay-general', 'global'].includes(id)).sort())
    expect(Object.keys(toolBindings.bindings).sort()).toEqual(Object.keys(EXPECTED_AGENTS).sort())
    for (const [agentId, skillIds] of Object.entries(skillBindings.bindings)) {
      for (const skillId of skillIds) {
        expect(EXPECTED_SKILL_SCOPE[skillId], `${agentId} 绑定了未知技能 ${skillId}`).toBeDefined()
        expect(EXPECTED_SKILL_SCOPE[skillId], `${agentId} 不应绑定跨领域技能 ${skillId}`).toBe(agentDomainOf(agentId))
      }
    }
    // 领域专属工具只授予对应领域代理
    for (const [agentId, entries] of Object.entries(toolBindings.bindings)) {
      const domain = agentDomainOf(agentId)
      if (domain !== 'novel') expect(entries, `${agentId} 不应绑定小说专属工具`).not.toContain('chapter_write')
      if (domain !== 'screenplay') expect(entries, `${agentId} 不应绑定剧本专属工具`).not.toContain('script')
    }
  })

  it('视觉资产独立代理：预设、目录归属与工具面均与角色设计代理分离', async () => {
    const yaml = await readFile(join(repoRoot, 'defaults', 'agent-presets.yml'), 'utf-8')
    const presets = parseAgentPresetsText(yaml)
    expect(presets.agents['screenplay-assets']?.prefix).toContain('只负责为 AI 漫剧制作提取与维护可复用资产')
    expect(presets.agents['screenplay-assets']?.prefix).toContain('绝不写情绪、性格')
    expect(presets.agents['screenplay-character']?.prefix).not.toContain('视觉资产设计师')
    expect(presets.agents['screenplay-character']?.prefix).toContain('不为造型服务')
    const mapping = JSON.parse(await readFile(join(agentsDir, 'directory-mapping.json'), 'utf-8')) as {
      screenplay: Record<string, string>
    }
    expect(mapping.screenplay['设计/角色设计/']).toBe('screenplay-character')
    expect(mapping.screenplay['设计/视觉资产/']).toBe('screenplay-assets')
    const tools = JSON.parse(await readFile(join(agentsDir, 'tool-bindings.json'), 'utf-8')) as {
      bindings: Record<string, string[]>
    }
    expect(tools.bindings['screenplay-assets']).toEqual(expect.arrayContaining(['read', 'write', 'edit', 'skill', 'ask_user_question']))
    expect(tools.bindings['screenplay-assets']).not.toContain('generate_image')
    expect(tools.bindings['screenplay-assets']).not.toContain('script')
    const scopes = JSON.parse(await readFile(join(agentsDir, 'scope-matrix.json'), 'utf-8')) as Record<string, string>
    expect(scopes['screenplay-assets']).toBe('novel')
  })

  it('视觉资产提取技能归属视觉资产代理且只交付文字描述', async () => {
    const dir = join(skillsDir, 'extract-visual-assets')
    const skill = await readFile(join(dir, 'SKILL.md'), 'utf-8')
    expect(skill).toContain('只写镜头拍得到、麦克风录得到的客观事实')
    expect(skill).toContain('同一个具体元素')
    expect(skill).toContain('不要求') // 场景可见视角按需，不要求完整四周
    expect(skill).toContain('禁止写')
    expect(skill).not.toContain('generate_image')
    expect(existsSync(join(dir, 'references'))).toBe(true)
    const skillBindings = JSON.parse(await readFile(join(agentsDir, 'skill-bindings.json'), 'utf-8')) as {
      bindings: Record<string, string[]>
    }
    expect(skillBindings.bindings['screenplay-assets']).toEqual(['extract-visual-assets'])
    expect(skillBindings.bindings['screenplay-character']).not.toContain('extract-visual-assets')
    const manifest = JSON.parse(await readFile(join(dir, 'skill.json'), 'utf-8')) as { tools?: string[] }
    expect(manifest.tools).toEqual(['read', 'write'])
  })
})
