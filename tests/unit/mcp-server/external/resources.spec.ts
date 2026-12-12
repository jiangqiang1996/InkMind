/**
 * 外部模式只读资源：全局/项目 AGENTS.md、格式总览、单格式规范、小说布局。
 * 资源不写文件；本用例直接驱动注册回调，验证 URI/内容与错误面。
 */
import { describe, it, expect, beforeAll, vi } from 'vitest'
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const paths = vi.hoisted(() => ({ root: '', project: '' }))
vi.mock('../../../../src/main/mcp-server/external/context', () => ({
  workspaceRoot: async () => paths.root,
  resolveNovelContext: async (novelId: string) => {
    if (novelId !== 'n1') throw new Error('小说不存在')
    return {
      novel: { id: 'n1', name: '测试书', path: paths.root },
      novelId: 'n1',
      novelPath: paths.root,
      workspaceRoot: paths.root,
      globalInstructionsPath: join(paths.root, 'AGENTS.md'),
      projectInstructionsPath: paths.project,
    }
  },
  novelLayout: async () => ({ novelId: 'n1', name: '测试书', nextChapterNumber: 3, directories: [] }),
}))

const { registerExternalResources } = await import('../../../../src/main/mcp-server/external/resources.js')
const { formatSpecKinds } = await import('../../../../src/main/mcp-server/external/format-specs.js')

interface Registration {
  name: string
  uriOrTemplate: unknown
  config: { mimeType?: string }
  read: (...args: unknown[]) => Promise<{ contents: Array<{ uri: string; mimeType: string; text: string }> }>
}

function fakeServer(): { server: never; registrations: Registration[] } {
  const registrations: Registration[] = []
  const server = {
    registerResource: (name: string, uriOrTemplate: unknown, config: { mimeType?: string }, read: Registration['read']) => {
      registrations.push({ name, uriOrTemplate, config, read })
    },
  }
  return { server: server as never, registrations }
}

beforeAll(async () => {
  paths.root = await mkdtemp(join(tmpdir(), 'inkmind-external-resources-'))
  paths.project = join(paths.root, 'novel', 'AGENTS.md')
  await mkdir(join(paths.root, 'novel'), { recursive: true })
  await writeFile(join(paths.root, 'AGENTS.md'), '# 全局指令\n', 'utf-8')
  await writeFile(paths.project, '# 项目指令\n', 'utf-8')
})

describe('外部模式 MCP Resources', () => {
  it('注册全局指令、格式总览、格式模板、小说指令与布局，并返回真实内容', async () => {
    const { server, registrations } = fakeServer()
    registerExternalResources(server)
    expect(registrations.map(item => item.name)).toEqual([
      'workspace-instructions',
      'format-overview',
      'format-spec',
      'novel-instructions',
      'novel-layout',
    ])

    const workspace = registrations[0]
    const workspaceRead = await workspace.read(new URL('inkmind://instructions/workspace'))
    expect(workspaceRead.contents[0].text).toContain('全局指令')

    const overview = await registrations[1].read(new URL('inkmind://formats'))
    const overviewJson = JSON.parse(overview.contents[0].text) as { kinds: string[]; specs: unknown[] }
    expect(overviewJson.kinds).toEqual([...formatSpecKinds])
    expect(overviewJson.specs.length).toBe(formatSpecKinds.length)

    const template = registrations[2].uriOrTemplate as { listCallback: (extra: unknown) => Promise<{ resources: Array<{ uri: string }> }> }
    const listed = await template.listCallback({})
    expect(listed.resources.map(item => item.uri)).toContain('inkmind://formats/mindmap')
    const mind = await registrations[2].read(new URL('inkmind://formats/mindmap'), { kind: 'mindmap' })
    expect(JSON.parse(mind.contents[0].text).kind).toBe('mindmap')
    await expect(registrations[2].read(new URL('inkmind://formats/nope'), { kind: 'nope' })).rejects.toThrow('未知格式')

    const novelInstructionsTemplate = registrations[3].uriOrTemplate as { listCallback: (extra: unknown) => Promise<{ resources: unknown[] }> }
    expect((await novelInstructionsTemplate.listCallback({})).resources).toEqual([])
    const novelLayoutTemplate = registrations[4].uriOrTemplate as { listCallback: (extra: unknown) => Promise<{ resources: unknown[] }> }
    expect((await novelLayoutTemplate.listCallback({})).resources).toEqual([])

    const novelInstructions = await registrations[3].read(new URL('inkmind://novels/n1/instructions'), { novelId: 'n1' })
    expect(novelInstructions.contents[0].text).toContain('项目指令')
    await expect(registrations[3].read(new URL('inkmind://novels/nope/instructions'), { novelId: 'nope' })).rejects.toThrow('小说不存在')

    const layout = await registrations[4].read(new URL('inkmind://novels/n1/layout'), { novelId: 'n1' })
    expect(JSON.parse(layout.contents[0].text).nextChapterNumber).toBe(3)
  })

  it('文件缺失时资源读取给出可读错误', async () => {
    const original = paths.project
    paths.project = join(paths.root, 'missing.md')
    const { server, registrations } = fakeServer()
    registerExternalResources(server)
    await expect(registrations[3].read(new URL('inkmind://novels/n1/instructions'), { novelId: 'n1' })).rejects.toThrow('文件不存在或不可读')
    paths.project = original
  })
})
