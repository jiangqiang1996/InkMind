// 外部驱动 / 内部工具对外面补充：list_skills 包路径与停用门控、AGENTS.md 资源有界读取。
import { describe, it, expect, afterEach, vi } from 'vitest'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const state = vi.hoisted(() => ({ root: '' }))

vi.mock('../../../src/main/fs/workspace-init', () => ({
  getWorkspaceRoot: async () => (state.root ? state.root : null),
  getAppConfigPath: () => `${state.root}/.inkmind/app.json`,
}))

const { externalCapabilities } = await import('../../../src/main/mcp-server/external/capabilities.js')
const { registerExternalResources } = await import('../../../src/main/mcp-server/external/resources.js')
const { C } = await import('../../../src/shared/app-config.js')
const { createNovel } = await import('../../../src/main/fs/novel-ops.js')

const tool = (name: string) => {
  const found = externalCapabilities.find(item => item.name === name)
  if (!found) throw new Error(`缺少工具 ${name}`)
  return found
}

let root = ''
async function makeWorkspace(): Promise<void> {
  root = await mkdtemp(join(tmpdir(), 'inkmind-external-tools-'))
  state.root = root
  await mkdir(join(root, '.inkmind', 'agents'), { recursive: true })
  await mkdir(join(root, '.inkmind', C().paths.skillsDir), { recursive: true })
}

afterEach(async () => {
  if (root) await rm(root, { recursive: true, force: true })
  root = ''
  state.root = ''
})

describe('外部模式 list_skills', () => {
  it('清单 id 与目录名不同的目录技能按实际目录给路径；单文件技能路径正确；停用单文件不出列', async () => {
    await makeWorkspace()
    const skillsDir = join(root, '.inkmind', C().paths.skillsDir)
    const manifestDir = join(skillsDir, 'actual-dir')
    await mkdir(manifestDir, { recursive: true })
    await writeFile(join(manifestDir, 'skill.json'), JSON.stringify({
      id: 'manifest-skill', name: '清单技能', description: '清单描述', version: '1.0.0',
    }), 'utf-8')
    await writeFile(join(manifestDir, 'SKILL.md'), '---\nname: 清单技能\ndescription: 清单描述\n---\n正文', 'utf-8')
    await writeFile(join(skillsDir, 'single-skill.md'), '---\nname: 单文件\ndescription: 单文件描述\n---\n正文', 'utf-8')
    await writeFile(join(skillsDir, 'offline-skill.md'), '---\nname: 停用单文件\ndescription: 停用\n---\n正文', 'utf-8')
    await writeFile(join(root, '.inkmind', 'agents', C().paths.skillBindingsFile), JSON.stringify({
      bindings: {}, disabled: ['offline-skill'],
    }), 'utf-8')

    const listed = await tool('list_skills').run({}) as {
      skills: Array<{ id: string; form: string; packagePath: string }>
    }
    expect(listed.skills.map(skill => skill.id)).toEqual(['manifest-skill', 'single-skill'])
    expect(listed.skills.find(skill => skill.id === 'manifest-skill')).toMatchObject({
      form: 'dir', packagePath: manifestDir,
    })
    expect(listed.skills.find(skill => skill.id === 'single-skill')).toMatchObject({
      form: 'single-file', packagePath: join(skillsDir, 'single-skill.md'),
    })
  })

  it('提供 novelId 时按项目类型过滤技能，读写/执行也拒绝跨类型技能', async () => {
    await makeWorkspace()
    const skillsDir = join(root, '.inkmind', C().paths.skillsDir)
    await writeFile(join(skillsDir, 'novel-skill.md'), '---\nname: 小说技能\ndescription: 仅小说\nprojectKind: novel\n---\n正文', 'utf-8')
    await writeFile(join(skillsDir, 'screenplay-skill.md'), '---\nname: 剧本技能\ndescription: 仅剧本\nprojectKind: screenplay\n---\n正文', 'utf-8')
    await writeFile(join(skillsDir, 'shared-skill.md'), '---\nname: 共用技能\ndescription: 共用\n---\n正文', 'utf-8')
    const recordsPath = join(root, '.inkmind', 'app.json')
    await writeFile(recordsPath, '{"novels":[]}', 'utf-8')
    const novel = await createNovel(root, { name: '小说项目', kind: 'novel' }, recordsPath)
    const screenplay = await createNovel(root, { name: '剧本项目', kind: 'screenplay' }, recordsPath)
    const novelIds = (await tool('list_skills').run({ novelId: novel.id }) as { skills: Array<{ id: string; projectKind: string }> }).skills
    expect(novelIds.map(item => item.id).sort()).toEqual(['novel-skill', 'shared-skill'])
    expect(novelIds.find(item => item.id === 'novel-skill')?.projectKind).toBe('novel')
    const screenplayIds = (await tool('list_skills').run({ novelId: screenplay.id }) as { skills: Array<{ id: string }> }).skills.map(item => item.id)
    expect(screenplayIds.sort()).toEqual(['screenplay-skill', 'shared-skill'])
    await expect(tool('read_skill_file').run({ skillId: 'novel-skill', path: 'SKILL.md', novelId: screenplay.id })).rejects.toThrow('不适用于当前作品类型')
    await expect(tool('run_skill_script').run({ skillId: 'novel-skill', script: 'scripts/x.mjs', novelId: screenplay.id })).rejects.toThrow('不适用于当前作品类型')
  })
})

describe('外部模式 AGENTS.md 资源', () => {
  it('超大 AGENTS.md 资源只读取有界前缀并标注截断', async () => {
    await makeWorkspace()
    const maxChars = C().mcpServer.external.instructionsInlineMaxChars
    const huge = 'x'.repeat(maxChars * 5 + 100)
    await writeFile(join(root, 'AGENTS.md'), huge, 'utf-8')
    const registrations: Array<{
      name: string
      read: (uri: URL) => Promise<{ contents: Array<{ text: string; mimeType: string }> }>
    }> = []
    const server = {
      registerResource: (name: string, _uri: unknown, _config: unknown, read: (uri: URL) => Promise<{ contents: Array<{ text: string; mimeType: string }> }>) => {
        registrations.push({ name, read })
      },
    }
    registerExternalResources(server as never)
    const workspaceResource = registrations.find(item => item.name === 'workspace-instructions')!
    const result = await workspaceResource.read(new URL('inkmind://instructions/workspace'))
    expect(result.contents[0]!.mimeType).toBe('text/markdown')
    expect(result.contents[0]!.text).toContain('内容已截断')
    expect(result.contents[0]!.text.length).toBeLessThan(huge.length)
    expect(result.contents[0]!.text).toContain('x'.repeat(Math.min(100, maxChars)))
  })
})
