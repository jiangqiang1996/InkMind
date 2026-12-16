/**
 * 作品类型隔离与资产提取技能出厂契约：
 * - 21 个出厂技能均声明 projectKind，且与类型清单一致；
 * - 剧本专属技能 extract-visual-assets 具备中英文提示词交付口径与按需出图工具声明；
 * - 流水线模板全部声明 kind，剧本专属模板集合稳定；
 * - 出厂绑定表：screenwriter 获得生图/编辑/读图工具，且小说代理不绑定剧本专属技能。
 */
import { describe, it, expect } from 'vitest'
import { readFile, readdir, stat } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join, resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { skillScopeOf, templateScopeOf } from '../../../src/shared/work-kind'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')
const skillsDir = join(repoRoot, 'defaults', 'skills')
const agentsDir = join(repoRoot, 'defaults', 'agents')

const EXPECTED_SKILL_SCOPE: Record<string, 'novel' | 'screenplay' | 'shared'> = {
  'write-script': 'screenplay',
  'adapt-to-script': 'screenplay',
  'script-doctor': 'screenplay',
  'extract-visual-assets': 'screenplay',
  'write-body': 'novel',
  'webnovel-style': 'novel',
  'golden-three-chapters': 'novel',
  'de-ai-flavor': 'novel',
  'import-novel': 'novel',
  'plot-threads': 'novel',
  'novelize-script': 'novel',
  'build-worldview': 'novel',
  'build-character': 'novel',
  'build-outline': 'novel',
  'consistency-guard': 'novel',
  'build-cover': 'novel',
  'build-publish': 'novel',
  'brainstorm-ideas': 'shared',
  'research-notes': 'shared',
  'web-research': 'shared',
  'reference-analysis': 'shared',
}

async function factorySkillDirs(): Promise<string[]> {
  const entries = await readdir(skillsDir)
  const dirs: string[] = []
  for (const entry of entries) {
    if ((await stat(join(skillsDir, entry))).isDirectory()) dirs.push(entry)
  }
  return dirs.sort()
}

describe('出厂技能 projectKind 隔离契约', () => {
  it('21 个出厂技能齐全，每个 SKILL.md 声明与清单一致的 projectKind', async () => {
    const dirs = await factorySkillDirs()
    expect(dirs).toEqual(Object.keys(EXPECTED_SKILL_SCOPE).sort())
    for (const id of dirs) {
      const text = await readFile(join(skillsDir, id, 'SKILL.md'), 'utf-8')
      const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1] ?? ''
      const declared = /projectKind:\s*([a-z]+)/.exec(frontmatter)?.[1]
      expect(declared, `${id} 缺少 projectKind`).toBe(EXPECTED_SKILL_SCOPE[id])
      expect(skillScopeOf(id, declared), id).toBe(EXPECTED_SKILL_SCOPE[id])
    }
  })

  it('资产提取技能：中英文提示词双交付、默认只交付提示词、按需出图工具声明齐全', async () => {
    const dir = join(skillsDir, 'extract-visual-assets')
    const skill = await readFile(join(dir, 'SKILL.md'), 'utf-8')
    expect(skill).toContain('## 中文提示词')
    expect(skill).toContain('## English Prompt')
    expect(skill).toContain('默认只交付提示词')
    expect(skill).toContain('角色')
    expect(skill).toContain('场景')
    expect(skill).toContain('道具')
    expect(skill).toContain('剧本/视觉资产/')
    expect(skill).toContain('cover_text: false')
    expect(skill).toContain('用户没有明确')
    expect(skill).toContain('generate_image')
    expect(skill).toContain('edit_image')
    expect(existsSync(join(dir, 'references'))).toBe(true)
    const manifest = JSON.parse(await readFile(join(dir, 'skill.json'), 'utf-8')) as { tools?: string[] }
    expect(manifest.tools).toEqual(expect.arrayContaining(['read', 'write', 'generate_image', 'edit_image']))
  })

  it('代理技能绑定隔离：小说代理不绑定剧本专属技能，screenwriter 绑定 4 个剧本专属技能', async () => {
    const bindings = JSON.parse(await readFile(join(skillsDir, '..', 'agents', 'skill-bindings.json'), 'utf-8')) as {
      bindings: Record<string, string[]>
    }
    expect(bindings.bindings.screenwriter).toEqual(expect.arrayContaining([
      'write-script', 'adapt-to-script', 'script-doctor', 'extract-visual-assets',
    ]))
    for (const agentId of ['writer', 'worldview', 'character', 'outline', 'publish']) {
      for (const skillId of bindings.bindings[agentId] ?? []) {
        expect(EXPECTED_SKILL_SCOPE[skillId], `${agentId} 不应绑定 ${skillId}`).not.toBe('screenplay')
      }
    }
    // 剧本创作代理不绑定小说专属技能
    for (const skillId of bindings.bindings.screenwriter ?? []) {
      expect(EXPECTED_SKILL_SCOPE[skillId], `screenwriter 不应绑定 ${skillId}`).not.toBe('novel')
    }
  })

  it('工具绑定：screenwriter 获得完整图像工具（生图/编辑/读图）', async () => {
    const toolBindings = JSON.parse(await readFile(join(agentsDir, 'tool-bindings.json'), 'utf-8')) as {
      bindings: Record<string, string[]>
    }
    expect(toolBindings.bindings.screenwriter).toEqual(expect.arrayContaining([
      'generate_image', 'edit_image', 'read_image',
    ]))
    for (const entries of Object.values(toolBindings.bindings)) {
      expect(entries).not.toContain('writing_params')
    }
  })
})

describe('出厂流水线模板 kind 隔离契约', () => {
  it('31 套模板全部声明 kind；剧本专属 8 套、剧本小说化归小说项目', async () => {
    const raw = JSON.parse(await readFile(join(repoRoot, 'defaults', 'pipeline-templates.json'), 'utf-8')) as {
      templates: Array<{ id: string; kind?: string }>
    }
    expect(raw.templates).toHaveLength(31)
    for (const template of raw.templates) {
      expect(['novel', 'screenplay', 'shared'], template.id).toContain(template.kind)
      expect(templateScopeOf(template.id, template.kind), template.id).toBe(template.kind)
    }
    const screenplay = raw.templates.filter(template => template.kind === 'screenplay').map(template => template.id).sort()
    expect(screenplay).toEqual([
      'template-script-assets',
      'template-script-continuity',
      'template-script-outline',
      'template-script-polish',
      'template-script-review',
      'template-script-writing',
      'template-short-drama-adapt',
      'template-short-drama-original',
    ])
    expect(raw.templates.find(template => template.id === 'template-script-novelize')?.kind).toBe('novel')
  })
})
