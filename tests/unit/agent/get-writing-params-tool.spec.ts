// get_writing_params 工具契约：直接读取主进程结构化 JSON 真源（项目覆盖 > 工作空间默认 > 出厂默认），
// 不读 00-剧本设定.md / 配置文件，不返回文本区间；只读、无路径参数、随保存即时生效。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'

const state = vi.hoisted(() => ({ root: '', failBuild: false }))
vi.mock('electron', () => ({
  app: { getPath: vi.fn(() => '/fake/userData'), getAppPath: () => process.cwd() },
  ipcMain: { handle: vi.fn() },
  safeStorage: { isEncryptionAvailable: () => false },
  utilityProcess: { fork: vi.fn() },
  webContents: { getAllWebContents: () => [] },
}))
vi.mock('../../../src/main/fs/workspace-init', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/main/fs/workspace-init')>()
  return { ...actual, getWorkspaceRoot: async () => state.root }
})
vi.mock('../../../src/main/settings/writing-params', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/main/settings/writing-params')>()
  const failIfNeeded = () => {
    if (state.failBuild) throw new Error('写作参数构建失败')
  }
  return {
    ...actual,
    buildProjectWritingParamsToolResult: async (...args: Parameters<typeof actual.buildProjectWritingParamsToolResult>) => {
      failIfNeeded()
      return actual.buildProjectWritingParamsToolResult(...args)
    },
    buildGlobalWritingParamsToolResult: async () => {
      failIfNeeded()
      return actual.buildGlobalWritingParamsToolResult()
    },
  }
})

import { createGetWritingParamsTool, setAgentIdentity } from '../../../src/main/agent/dsh-tools'
import { saveGlobalWritingParams, saveProjectWritingParams } from '../../../src/main/settings/writing-params'
import { C } from '../../../src/shared/app-config'
import { toolGroupOf, toolLabelOf } from '../../../src/shared/tool-catalog'
import { rmWithRetry } from '../../helpers/cleanup'

const tool = createGetWritingParamsTool()
let workspace = ''
let project = ''

function bindAgent(agentId: string, novelId: string, kind: 'novel' | 'screenplay'): Agent {
  const agent = {} as Agent
  setAgentIdentity(agent, {
    agentId,
    cwd: project,
    agentDir: join(workspace, '.inkmind'),
    scope: { novelId, sessionId: 's1', taskId: 't1', hostSurface: novelId === C().globalAssistant.sessionId ? 'list' : 'novel' },
    allowedTools: ['get_writing_params'],
    projectKind: kind,
  })
  return agent
}

async function call(agent: Agent): Promise<Record<string, unknown>> {
  const raw = await tool.execute({}, { agent, signal: new AbortController().signal } as unknown as ToolRunContext) as string
  return JSON.parse(raw) as Record<string, unknown>
}

beforeEach(async () => {
  workspace = await mkdtemp(join(tmpdir(), 'inkmind-writing-tool-'))
  project = join(workspace, 'nv-tool')
  await mkdir(join(project, '.inkmind'), { recursive: true })
  state.root = workspace
  state.failBuild = false
})

afterEach(async () => {
  await rmWithRetry(workspace)
})

describe('get_writing_params 工具', () => {
  it('项目会话：只返回当前作品类型适用字段，数值+单位+来源来自结构化 JSON，随保存即时更新', async () => {
    await saveGlobalWritingParams({
      params: {
        'novel.chapterWords': { min: 2000, max: 3000 },
        'screenplay.episodeSeconds': { min: 70, max: 130 },
      },
    })
    await saveProjectWritingParams(project, {
      overrides: { 'screenplay.episodeSeconds': { min: 90, max: 150 } },
    }, 'screenplay')

    const agent = bindAgent('screenplay-writer', 'nv-tool', 'screenplay')
    const first = await call(agent)
    expect(first).toMatchObject({
      schemaVersion: 1,
      scope: 'project',
      projectId: 'nv-tool',
      kind: 'screenplay',
      warnings: [],
    })
    expect(first.params).toEqual({
      'screenplay.episodeSeconds': { min: 90, max: 150, unit: 'second', source: 'project' },
    })
    expect(first.params).not.toHaveProperty('novel.chapterWords')
    expect(typeof first.revision).toBe('string')

    // 作者在面板保存后，下一次工具调用立刻读到新值（不缓存旧值）
    await saveProjectWritingParams(project, {
      overrides: { 'screenplay.episodeSeconds': { min: 100, max: 140 } },
    }, 'screenplay')
    const second = await call(agent)
    expect(second.params).toEqual({
      'screenplay.episodeSeconds': { min: 100, max: 140, unit: 'second', source: 'project' },
    })
    expect(second.revision).not.toBe(first.revision)

    // 清空项目值恢复继承工作空间默认
    await saveProjectWritingParams(project, { overrides: {} }, 'screenplay')
    const inherited = await call(agent)
    expect(inherited.params).toEqual({
      'screenplay.episodeSeconds': { min: 70, max: 130, unit: 'second', source: 'global' },
    })
  })

  it('小说项目返回 novel.chapterWords；工作空间级会话（无当前项目）返回全部默认字段', async () => {
    const novel = await call(bindAgent('novel-writer', 'nv-novel', 'novel'))
    expect(novel).toMatchObject({ scope: 'project', kind: 'novel' })
    expect(novel.params).toEqual({
      'novel.chapterWords': { min: 2100, max: 2500, unit: 'word', source: 'factory' },
    })
    expect(novel.params).not.toHaveProperty('screenplay.episodeSeconds')

    const global = await call(bindAgent('global', C().globalAssistant.sessionId, 'novel'))
    expect(global).toMatchObject({ scope: 'global', warnings: [] })
    expect(global.params).toEqual({
      'novel.chapterWords': { min: 2100, max: 2500, unit: 'word', source: 'factory' },
      'screenplay.episodeSeconds': { min: 60, max: 120, unit: 'second', source: 'factory' },
    })
    expect(global).not.toHaveProperty('projectId')
  })

  it('回执 render 与读取失败错误面', async () => {
    const rendered = (tool.output as { render: (args: unknown, value: unknown) => unknown }).render({}, '{"ok":true}')
    expect(rendered).toEqual([{ type: 'text', text: '{"ok":true}' }])
    state.failBuild = true
    const raw = await tool.execute({}, {
      agent: bindAgent('novel-writer', 'nv-tool', 'novel'),
      signal: new AbortController().signal,
    } as unknown as ToolRunContext) as string
    expect(raw).toContain('EAGENT_MODEL')
    expect(raw).toContain('读取写作参数失败')
  })

  it('模型不读取 00-剧本设定.md 或 .inkmind 配置：工具只需会话身份，无路径参数；默认绑定与工具目录齐备', async () => {
    expect(tool.name).toBe('get_writing_params')
    expect(tool.parameters).toEqual({ type: 'object', properties: {} })
    expect(tool.description).toContain('不要读取 00-剧本设定.md')
    expect(tool.description).toContain('结构化')
    expect(C().agents.auditDenyToolNames).not.toContain('get_writing_params')
    expect(C().agents.toolLabels.get_writing_params).toBeTruthy()
    expect(toolLabelOf('get_writing_params')).not.toBe('get_writing_params')
    expect(toolGroupOf('get_writing_params')).toBe(C().agents.groupOf.get_writing_params)

    // 出厂绑定：写作/审校/设定/大纲代理及全局助手默认可读（出厂绑定表即包含）
    const bundled = JSON.parse(await readFile(join(process.cwd(), 'defaults', 'agents', 'tool-bindings.json'), 'utf-8')) as {
      bindings: Record<string, string[]>
    }
    for (const agentId of ['novel-writer', 'novel-general', 'screenplay-writer', 'screenplay-setting', 'screenplay-outline', 'screenplay-general', 'global']) {
      expect(bundled.bindings[agentId], agentId).toContain('get_writing_params')
    }

    // 即使项目里放了旧设定时长数字，结果仍只取 JSON 真源（旧设定文件不参与参数解析）
    await mkdir(join(project, '设计', '剧本设定'), { recursive: true })
    await writeFile(join(project, '设计', '剧本设定', '00-剧本设定.md'), '- 单集时长：999-1000 秒\n', 'utf-8')
    await saveProjectWritingParams(project, {
      overrides: { 'screenplay.episodeSeconds': { min: 80, max: 100 } },
    }, 'screenplay')
    const result = await call(bindAgent('screenplay-writer', 'nv-tool', 'screenplay'))
    expect(result.params).toEqual({
      'screenplay.episodeSeconds': { min: 80, max: 100, unit: 'second', source: 'project' },
    })
  })
})
