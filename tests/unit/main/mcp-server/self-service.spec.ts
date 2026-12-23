// 对外 MCP 自服务面单测（设置段 / 自定义代理 / 技能 / dsh 插件目录）。
//
// 覆盖手法沿用 tools.spec.ts：假 McpServer 只收集 handler，断言落在返回值与拒绝文案上。
// 边界策略：本文件用**真实**实现（runtime-settings 段读写 / custom-agent-store / skills-manager /
// plugin-loader），配临时工作空间与临时 DSH_HOME——自服务面本身没有外部依赖，桩了反而测不出真问题。
// 只 mock electron 与窗口管理器（渲染层广播无窗口时静默 no-op）。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { rmWithRetry } from '../../../helpers/cleanup.js'

const state = vi.hoisted(() => ({ workspace: '', dshHome: '', broadcasts: 0 }))

vi.mock('electron', () => ({ app: { getAppPath: () => process.cwd(), getPath: () => tmpdir() } }))
vi.mock('../../../../src/main/logger.js', () => ({
  writeLog: vi.fn(),
  describeError: (error: unknown) => (error instanceof Error ? error.message : String(error)),
}))
vi.mock('../../../../src/main/fs/workspace-init.js', () => ({
  getWorkspaceRoot: async () => state.workspace,
  getAppConfigPath: async () => join(state.workspace, '.inkmind', 'app.json'),
}))
vi.mock('../../../../src/main/window-manager.js', () => ({ WindowManager: class {} }))
// 生态路径：插件根目录落到临时 DSH_HOME（真实算法保留：DSH_HOME 优先于用户主目录）
vi.mock('@deepseek-ai/dsh-home-paths', () => ({
  resolveDshHome: () => state.dshHome,
}))

const { registerMcpTools } = await import('../../../../src/main/mcp-server/tools.js')
const { attachMcpServerWindowManager, detachMcpServerWindowManager } =
  await import('../../../../src/main/mcp-server/window-manager.js')
const { stopPluginWatch } = await import('../../../../src/main/agent/plugin-loader.js')
const { getGlobalWritingParams } = await import('../../../../src/main/settings/writing-params.js')

// 窗口管理器登记（与真实启动同序）：自服务面写盘后经它广播渲染层刷新
const fakeManager = { broadcastRendererConfigChanged: () => { state.broadcasts += 1 } } as never

interface ToolResult {
  content: Array<{ type: 'text'; text: string }>
  isError?: boolean
}
type ToolHandler = (args: Record<string, unknown>) => Promise<ToolResult>

const tools = new Map<string, ToolHandler>()
registerMcpTools({
  registerTool: (name: string, _config: unknown, handler: ToolHandler) => { tools.set(name, handler) },
} as unknown as McpServer)

async function call(name: string, args: Record<string, unknown> = {}): Promise<ToolResult> {
  const handler = tools.get(name)
  if (!handler) throw new Error(`工具未注册：${name}`)
  return handler(args)
}
function payload(result: ToolResult): Record<string, unknown> {
  return JSON.parse(result.content[0]?.text ?? '') as Record<string, unknown>
}
function rejection(result: ToolResult): string {
  expect(result.isError).toBe(true)
  return result.content[0]?.text ?? ''
}

let workspace = ''
let dshHome = ''

beforeEach(async () => {
  workspace = await mkdtemp(join(tmpdir(), 'inkmind-mcp-self-'))
  dshHome = await mkdtemp(join(tmpdir(), 'inkmind-mcp-dshhome-'))
  await mkdir(join(workspace, '.inkmind', 'agents'), { recursive: true })
  await mkdir(join(workspace, '.inkmind', 'skills'), { recursive: true })
  state.workspace = workspace
  state.dshHome = dshHome
  state.broadcasts = 0
  process.env.DSH_HOME = dshHome
  attachMcpServerWindowManager(fakeManager)
})

afterEach(async () => {
  stopPluginWatch()
  detachMcpServerWindowManager()
  delete process.env.DSH_HOME
  await rmWithRetry(workspace)
  await rmWithRetry(dshHome)
})

describe('设置段读写', () => {
  it('读不到某段时回空对象（不因缺段报错）', async () => {
    const result = await call('get_settings', { namespace: 'websearch' })
    expect(payload(result)).toEqual({})
  })

  it('writing 段读写结构化 JSON，写入后读回同值并广播一次配置变更', async () => {
    const saved = await call('set_setting', { namespace: 'writing', section: { chapterWords: { min: 2000, max: 3000 } } })
    expect(payload(saved).success).toBe(true)
    const read = await call('get_settings', { namespace: 'writing' })
    expect(payload(read)).toEqual({
      chapterWords: { min: 2000, max: 3000 },
      episodeSeconds: { min: 60, max: 120 },
    })
    // 写的是真实 JSON 落盘值：工具/设置页与自服务面读同一份数据
    expect((await getGlobalWritingParams()).params['novel.chapterWords']).toEqual({ min: 2000, max: 3000 })
    expect(existsSync(join(workspace, '.inkmind', 'writing-params.json'))).toBe(true)
    expect(state.broadcasts).toBe(1)
  })

  it('非法设置值整单拒绝，不落盘不广播', async () => {
    const before = state.broadcasts
    expect(rejection(await call('set_setting', { namespace: 'writing', section: { chapterWords: '3000' } }))).toContain('区间对象')
    expect(rejection(await call('set_setting', { namespace: 'writing', section: { chapterWords: { min: 3000, max: 2000 } } }))).toContain('上限')
    expect(rejection(await call('set_setting', { namespace: 'writing', section: { unknownKey: 'x' } }))).toContain('不支持键')
    expect(existsSync(join(workspace, '.inkmind', 'writing-params.json'))).toBe(false)
    expect(state.broadcasts).toBe(before)
  })

  it('整段读取：四个白名单段各自成键', async () => {
    const result = await call('get_settings', {})
    expect(Object.keys(payload(result)).sort()).toEqual(['builtin-tools', 'mcp', 'websearch', 'writing'])
  })
})

describe('自定义代理', () => {
  it('创建后可列出；更新走 originalId 不产生第二条', async () => {
    const created = await call('save_custom_agent', {
      id: 'narrator',
      name: '叙事顾问',
      instructions: '你是叙事顾问。',
      tools: ['read', 'write'],
      domain: 'novel',
    })
    expect(payload(created).id).toBe('narrator')
    const listed = await call('list_custom_agents', {})
    expect(payload(listed)).toEqual([
      expect.objectContaining({ id: 'narrator', name: '叙事顾问', tools: ['read', 'write'], domain: 'novel' }),
    ])

    await call('save_custom_agent', {
      id: 'narrator2',
      name: '叙事顾问（新名）',
      instructions: '你是叙事顾问。',
      domain: 'novel',
      originalId: 'narrator',
    })
    const after = await call('list_custom_agents', {})
    const ids = (payload(after) as unknown as Array<{ id: string }>).map(agent => agent.id)
    expect(ids).toEqual(['narrator2'])
  })

  it('删除后清单为空；重复删除给中文原因', async () => {
    await call('save_custom_agent', { id: 'temp', name: '临时', instructions: '临时代理', domain: 'novel' })
    const removed = await call('delete_custom_agent', { id: 'temp' })
    expect(payload(removed).success).toBe(true)
    expect(await call('list_custom_agents', {})).toEqual({ content: [expect.objectContaining({ type: 'text', text: '[]' })] })
    expect(rejection(await call('delete_custom_agent', { id: 'temp' }))).toContain('不存在')
  })
})

describe('技能自服务', () => {
  it('创建技能并同时绑定给代理：清单可见、绑定落盘', async () => {
    const created = await call('create_skill', {
      id: 'plot-doctor',
      projectKind: 'novel',
      name: '情节体检',
      description: '检查情节漏洞',
      content: '# 情节体检\n\n逐章检查因果链。',
      bindAgentIds: ['novel-writer'],
    })
    expect(payload(created)).toMatchObject({ id: 'plot-doctor', boundAgents: ['novel-writer'] })

    const listed = await call('list_skills', {})
    expect(payload(listed)).toEqual([
      expect.objectContaining({ id: 'plot-doctor', name: '情节体检' }),
    ])

    const bindings = JSON.parse(await readFileOrFail(join(workspace, '.inkmind', 'agents', 'skill-bindings.json'))) as {
      bindings: Record<string, string[]>
    }
    expect(bindings.bindings['novel-writer']).toContain('plot-doctor')
  })

  it('同 id 重复创建即拒绝（不覆盖既有技能包）', async () => {
    await call('create_skill', { id: 'dup-skill', projectKind: 'novel', description: '重复创建', content: '正文一' })
    expect(rejection(await call('create_skill', { id: 'dup-skill', projectKind: 'novel', description: '重复创建', content: '正文二' }))).toContain('dup-skill')
  })

  it('文件树列出技能包内部文件；只读读取拿回正文', async () => {
    await call('create_skill', { id: 'readable', projectKind: 'novel', description: '文件树读取', content: '正文内容' })
    const tree = await call('list_skills', { withTree: true })
    const snapshot = payload(tree) as unknown as { skills: Array<{ key: string; children?: Array<{ path: string }> }> }
    const paths = (snapshot.skills[0]?.children ?? []).map(child => child.path)
    expect(paths).toContain('readable/SKILL.md')

    const read = await call('read_skill_file', { skillId: 'readable', path: 'readable/SKILL.md' })
    expect(String((payload(read) as unknown as { content: string }).content)).toContain('正文内容')
  })

  it('越界路径与不存在的技能都拒绝（中文原因）', async () => {
    await call('create_skill', { id: 'guarded', projectKind: 'novel', description: '越界路径', content: '正文' })
    expect(rejection(await call('read_skill_file', { skillId: 'guarded', path: '../../settings.yaml' }))).toBeTruthy()
    expect(rejection(await call('read_skill_file', { skillId: 'missing', path: 'missing/SKILL.md' }))).toContain('不存在')
  })
})

describe('dsh 插件目录', () => {
  it('空目录列出空清单并回目录路径', async () => {
    const result = await call('list_plugins', {})
    expect(payload(result)).toEqual({ pluginDir: join(dshHome, 'plugins'), plugins: [] })
  })

  it('放进去的插件即被发现（目录形态自动生效的枚举面）', async () => {
    const dir = join(dshHome, 'plugins', 'dsh-demo-plugin')
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'dsh-demo-plugin', version: '0.1.0', main: 'index.js' }), 'utf-8')
    await writeFile(join(dir, 'index.js'), 'export const name = "dsh-demo-plugin"\nexport const apply = () => {}\n', 'utf-8')

    const result = await call('list_plugins', {})
    expect(payload(result)).toMatchObject({
      plugins: [expect.objectContaining({ name: 'dsh-demo-plugin', version: '0.1.0' })],
    })
  })

  it('install_plugin 写入标准包并回读；同名再装拒绝；remove_plugin 下线', { timeout: 120_000 }, async () => {
    const installed = await call('install_plugin', {
      name: 'mcp-demo',
      files: [
        { path: 'package.json', content: JSON.stringify({ name: 'mcp-demo', version: '1.2.3', main: 'index.js' }) },
        { path: 'index.js', content: 'export const apply = () => {}\n' },
      ],
    })
    expect(payload(installed)).toMatchObject({ name: 'mcp-demo', version: '1.2.3' })
    expect(existsSync(join(dshHome, 'plugins', 'mcp-demo', 'index.js'))).toBe(true)
    expect(rejection(await call('install_plugin', {
      name: 'mcp-demo',
      files: [{ path: 'package.json', content: '{}' }],
    }))).toContain('已存在')
    const removed = await call('remove_plugin', { name: 'mcp-demo' })
    expect(payload(removed).success).toBe(true)
    expect(existsSync(join(dshHome, 'plugins', 'mcp-demo'))).toBe(false)
    expect(rejection(await call('remove_plugin', { name: 'mcp-demo' }))).toContain('不存在')
  })

  it('settings.yaml 损坏：其它 YAML 段读写以中文原因失败，独立 JSON 的 writing 段照常可读', async () => {
    const settingsPath = join(workspace, '.inkmind', 'settings.yaml')
    await writeFile(settingsPath, ':: 坏 YAML ::', 'utf-8')
    const read = await call('get_settings', { namespace: 'mcp' })
    expect(rejection(read)).toContain('settings.yaml')
    const write = await call('set_setting', { namespace: 'websearch', section: { lang: 'zh' } })
    expect(rejection(write)).toBeTruthy()
    const writing = payload(await call('get_settings', { namespace: 'writing' }))
    expect(writing).toEqual({ chapterWords: { min: 2100, max: 2500 }, episodeSeconds: { min: 60, max: 120 } })
    // 整段读取：单段失败按空段处理（坏一份配置不该让整页设置不可读），失败段在 errors 里点名
    const all = payload(await call('get_settings', {}))
    expect(all.writing).toEqual({ chapterWords: { min: 2100, max: 2500 }, episodeSeconds: { min: 60, max: 120 } })
    expect(all.websearch).toEqual({})
    expect(all['builtin-tools']).toEqual({})
    expect(all.mcp).toEqual({})
    expect(Object.keys(all.errors as Record<string, string>).sort()).toEqual(['builtin-tools', 'mcp', 'websearch'])
  })

  it('工作空间根缺失：依赖工作空间的工具全部中文拒绝（fail-closed）', async () => {
    state.workspace = ''
    const cases: Array<[string, Record<string, unknown>]> = [
      ['list_custom_agents', {}],
      ['save_custom_agent', { id: 'a', name: 'a', instructions: 'x', domain: 'novel' }],
      ['delete_custom_agent', { id: 'a' }],
      ['list_skills', {}],
      ['read_skill_file', { skillId: 'a', path: 'a/SKILL.md' }],
      ['create_skill', { id: 'a', projectKind: 'novel', description: 'd', content: 'x' }],
    ]
    for (const [name, args] of cases) {
      expect(rejection(await call(name, args)), name).toContain('工作空间')
    }
    // 插件目录工具不依赖工作空间（DSH_HOME 下的目录枚举）：照常可用
    expect(payload(await call('list_plugins', {})).plugins).toEqual([])
    state.workspace = workspace
  })

  it('create_skill 绑定未知代理即拒绝（注册表口径复核）', async () => {
    const result = await call('create_skill', {
      id: 'ghost-bound',
      description: '未知代理',
      content: '正文',
      bindAgentIds: ['ghost-agent'],
    })
    expect(rejection(result)).toContain('代理 ID 无效: ghost-agent')
    // 拒绝即不落盘（不留半个技能包）
    expect(existsSync(join(workspace, '.inkmind', 'skills', 'ghost-bound'))).toBe(false)
  })

  it('create_skill 拒绝绑定自定义代理：技能集在自定义代理记录内维护，写绑定矩阵会静默无效', async () => {
    await call('save_custom_agent', {
      id: 'bound-editor',
      name: '外接绑定代理',
      instructions: '你是外接代理。',
      domain: 'novel',
    })
    const created = await call('create_skill', {
      id: 'custom-bound-skill',
      projectKind: 'novel',
      description: '自定义代理绑定',
      content: '正文',
      bindAgentIds: ['bound-editor'],
    })
    expect(rejection(created)).toContain('自定义代理')
    expect(existsSync(join(workspace, '.inkmind', 'skills', 'custom-bound-skill'))).toBe(false)
  })

  it('get_settings 缺省整段读取：四段各自成键（单段读取失败按空段处理）', async () => {
    await call('set_setting', { namespace: 'writing', section: { chapterWords: { min: 2000, max: 2600 } } })
    const all = await call('get_settings', {})
    expect(Object.keys(payload(all)).sort()).toEqual(['builtin-tools', 'mcp', 'websearch', 'writing'])
    expect((payload(all).writing as Record<string, unknown>).chapterWords).toEqual({ min: 2000, max: 2600 })
  })

  it('install_plugin 拒绝路径（缺入口 / 非法名）回执为中文 isError', async () => {
    const noFiles = await call('install_plugin', { name: 'x' })
    expect(rejection(noFiles)).toContain('files 必须是文件数组')
    const missingEntry = await call('install_plugin', {
      name: 'no-entry',
      files: [{ path: 'package.json', content: JSON.stringify({ main: 'missing.js' }) }],
    })
    expect(rejection(missingEntry)).toContain('入口文件缺失')
    const badName = await call('install_plugin', {
      name: '../evil',
      files: [{ path: 'package.json', content: '{}' }],
    })
    expect(rejection(badName)).toContain('插件名无效')
  })

  it('入口缺失的目录不算插件（不进入清单）', async () => {
    const dir = join(dshHome, 'plugins', 'no-entry')
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'no-entry', main: 'missing.js' }), 'utf-8')
    const result = await call('list_plugins', {})
    expect(payload(result).plugins).toEqual([])
    expect(existsSync(join(dshHome, 'plugins'))).toBe(true)
  })
})

/** 读盘小工具（JSON 台账） */
async function readFileOrFail(path: string): Promise<string> {
  const { readFile } = await import('node:fs/promises')
  return await readFile(path, 'utf-8')
}

// 兜底：工作空间目录在某些平台下 mkdir 已存在；显式清理避免跨用例残留
void rm