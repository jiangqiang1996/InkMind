/**
 * 统一 MCP 服务端集成测试（官方协议 + 全工具执行 + 绝对路径纪律）：
 *   S1 官方 SDK 客户端经 Streamable HTTP 完成 initialize + tools/list
 *   S2 令牌门：缺 Bearer / 错令牌一律 401，且不进入协议层
 *   S3 统一工具面：含完整工作空间文件 CRUD / 记忆 / 代理 / 技能 / 插件 / 设置；
 *      绝不暴露内置模型、代理对话、版本历史或图像生成工具
 *   S4 工作空间任意文件与目录的完整 CRUD / 分段读取 / base64 / 搜索 / .inkmind 可读不可改 / 越界拒绝
 *   S6 外部客户端经官方 SDK 真实调用设置、记忆、代理、技能、插件并回读落盘事实
 *   S7 独立外部 Node 进程经官方 SDK 完成工具发现 → 读设置 → 建技能 → 安装/移除插件
 *   S8 免认证开关（requireAuth）热切换
 *   S9 全量工具协议可执行性巡检：tools/list 里的每一个工具都经真实 MCP 协议执行至少一次
 *   S5 令牌轮换后旧令牌立即失效（令牌变更放在最后，避免影响前面用例）
 *
 * 边界：electron / 工作空间根为外部边界（mock），协议层、传输层与工具实现走真实实现。
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { tmpdir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'

const electronState = vi.hoisted(() => ({ userDataDir: '' }))
// electron mock：safeStorage 明文不可用 → 令牌走明文落盘分支（加密分支由产品环境覆盖）
vi.mock('electron', () => ({
  safeStorage: { isEncryptionAvailable: vi.fn(() => false) },
  app: { getPath: () => electronState.userDataDir },
}))

// 工作空间根指向临时目录：工具真实落盘到该目录并回读校验，与主进程同一份状态。
const workspaceState = vi.hoisted(() => ({ root: '' }))
vi.mock('../../src/main/fs/workspace-init', () => ({
  getWorkspaceRoot: async () => (workspaceState.root ? workspaceState.root : null),
  getAppConfigPath: () => `${workspaceState.root}/.inkmind/app.json`,
}))

const { Client } = await import('@modelcontextprotocol/sdk/client/index.js')
const { StreamableHTTPClientTransport } = await import('@modelcontextprotocol/sdk/client/streamableHttp.js')
const { startMcpServer, stopMcpServer, rotateServerToken } = await import('../../src/main/mcp-server/index.js')
const { stopPluginWatch } = await import('../../src/main/agent/plugin-loader.js')
const { C, setAppConstants } = await import('../../src/shared/app-config.js')

let userDataDir: string
let status: Awaited<ReturnType<typeof startMcpServer>>
let baseUrl: string
let pluginHome: string
const previousDshHome = process.env.DSH_HOME

/** 取一个 OS 分配的空闲端口（固定端口可能已被本机运行中的软件占用） */
async function findFreePort(): Promise<number> {
  const { createServer } = await import('node:net')
  return new Promise<number>((resolve, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = typeof address === 'object' && address ? address.port : 0
      server.close(() => resolve(port))
    })
  })
}

/** 端口冲突时按上限重试若干次：每轮重新取空闲端口（同一端口重试没有意义） */
async function startOnFreePort(): Promise<Awaited<ReturnType<typeof startMcpServer>>> {
  for (let attempt = 0; attempt < 5; attempt++) {
    const port = await findFreePort()
    setAppConstants({ ...C(), mcpServer: { ...C().mcpServer, port } })
    const result = await startMcpServer(userDataDir)
    if (result.running) return result
    await stopMcpServer()
  }
  throw new Error('对外 MCP 服务端口始终不可用')
}

beforeAll(async () => {
  userDataDir = await mkdtemp(join(tmpdir(), 'inkmind-mcp-server-'))
  electronState.userDataDir = userDataDir
  // 插件目录隔离：install_plugin 会真实写入 <DSH_HOME>/plugins，绝不能落到真实用户主目录
  pluginHome = await mkdtemp(join(tmpdir(), 'inkmind-mcp-dshhome-'))
  process.env.DSH_HOME = pluginHome
  workspaceState.root = await mkdtemp(join(tmpdir(), 'inkmind-mcp-ws-'))
  await mkdir(join(workspaceState.root, '.inkmind', 'agents'), { recursive: true })
  await mkdir(join(workspaceState.root, '.inkmind', 'skills'), { recursive: true })
  await writeFile(join(workspaceState.root, '.inkmind', 'app.json'), '{"novels":[]}', 'utf-8')
  status = await startOnFreePort()
  baseUrl = status.endpoint
}, 120000)

afterAll(async () => {
  await stopMcpServer()
  stopPluginWatch()
  if (previousDshHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = previousDshHome
})

interface ToolReply {
  content?: Array<{ type: string; text?: string }>
  toolResult?: Array<{ type: string; text?: string }>
  isError?: boolean
}

/** 工具回执文本（callTool 是联合类型：成功带 content / 失败带 toolResult） */
function toolText(result: ToolReply): string {
  return (result.content ?? result.toolResult)?.[0]?.text ?? ''
}

/** 工具回执的 JSON 载荷 */
function toolJson<T>(result: ToolReply): T {
  return JSON.parse(toolText(result)) as T
}

/** 递归断言对象内所有「路径字段」都是完整绝对路径（技能包内脚本声明除外） */
function assertAbsolutePaths(value: unknown, parentKey = '', trail = '$'): void {
  if (Array.isArray(value)) {
    value.forEach((item, index) => assertAbsolutePaths(item, parentKey, `${trail}[${index}]`))
    return
  }
  if (!value || typeof value !== 'object') return
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    const path = `${trail}.${key}`
    if (typeof item === 'string' && /(?:[Aa]bsPath|workspaceRoot|settingsAbsPath|appConfigAbsPath|pluginDir|skillsDir|tempDir|^path$|^filePath$|^dir$|^cwd$|^sourceArchiveDir$|^candidateFile$|^planFile$|^outputPath$)/.test(key)) {
      // 技能脚本声明的 path 是技能包内相对路径（如 scripts/echo.mjs），不是工作空间路径
      const isSkillScriptDeclaration = key === 'path' && parentKey === 'scripts'
      if (!isSkillScriptDeclaration && item.trim() && !item.includes('\n')) {
        expect(isAbsolute(item), `${path} 必须是完整绝对路径，实际=${item}`).toBe(true)
      }
    }
    assertAbsolutePaths(item, key, path)
  }
}

// Client 来自顶层 await 的动态 import，是值绑定而非类型：实例类型经 InstanceType 取
async function connect(token: string): Promise<InstanceType<typeof Client>> {
  const client = new Client({ name: 'inkmind-test-client', version: '1.0.0' })
  const transport = new StreamableHTTPClientTransport(new URL(baseUrl), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  })
  await client.connect(transport)
  return client
}

async function call(client: InstanceType<typeof Client>, name: string, args: Record<string, unknown> = {}): Promise<ToolReply> {
  return await client.callTool({ name, arguments: args }) as ToolReply
}

const SCRIPT_SAMPLE = `〔集〕第1集 夜雨

场1 内景 老宅书房 夜
人物：沈砚

△ 雨点砸在窗棂上。

沈砚：把灯点上。
`

describe('统一 MCP 服务（官方协议 + 全工具执行 + 绝对路径）', () => {
  it('S1 官方客户端完成 initialize + tools/list', async () => {
    const client = await connect(status.token)
    const tools = await client.listTools()
    expect(tools.tools.length).toBeGreaterThan(60)
    expect(tools.tools.every(tool => typeof tool.description === 'string' && tool.description.length > 0)).toBe(true)
    await client.close()
  }, 60000)

  it('S2 缺令牌与错令牌一律 401', async () => {
    // HTTP 头只接受 ByteString：错令牌用例用 ASCII 值（中文令牌会被 undici 在发请求前拒掉）
    for (const headers of [{}, { Authorization: 'Bearer wrong-token-value' }]) {
      const response = await fetch(baseUrl, {
        method: 'POST',
        headers: headers.Authorization === undefined
          ? { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }
          : { ...headers, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'probe', version: '1' } } }),
      })
      expect(response.status).toBe(401)
    }
  })

  it('S3 工具面统一且完整：含工作空间 CRUD/记忆/代理/设置，不含内置模型/对话/版本/图像工具', async () => {
    const client = await connect(status.token)
    const { tools } = await client.listTools()
    const names = tools.map(tool => tool.name)
    expect(new Set(names).size, '工具名不得重复').toBe(names.length)
    for (const expected of [
      // 作品与布局
      'list_novels', 'resolve_novel', 'create_novel', 'create_screenplay', 'get_workspace_layout',
      'get_novel_layout', 'get_writing_params', 'list_novel_files', 'plan_chapter', 'get_format_spec',
      'read_character_graph', 'validate_file', 'inspect_body', 'count_words', 'book_stats',
      'check_body_text', 'get_instructions', 'get_workflow', 'list_skills', 'read_skill_file',
      'run_skill_script', 'export_script',
      // 工作空间任意文件/目录能力
      'stat_path', 'list_directory', 'read_file', 'write_file', 'create_directory',
      'delete_path', 'move_path', 'copy_path', 'search_files',
      // 记忆、软件目录与设置
      'get_memory', 'set_memory', 'list_agents', 'get_agent', 'list_tools', 'save_custom_agent',
      'delete_custom_agent', 'update_tool_bindings', 'list_all_skills', 'create_skill',
      'list_plugins', 'install_plugin', 'remove_plugin', 'manage_skills', 'get_settings',
      'set_setting', 'update_app_settings', 'update_mcp_config', 'get_mcp_server_status',
      'set_mcp_server_enabled',
      // 导入与创作事务（不含图像生成）
      'import_novel', 'import_place', 'import_finish', 'script', 'chapter_write', 'chapter_patch',
      'chapter_begin', 'chapter_append', 'chapter_commit', 'chapter_abort',
      'check_chapter_titles', 'rename_scan',
    ]) {
      expect(names, expected).toContain(expected)
    }
    for (const forbidden of [
      'chat', 'chat_status', 'chat_abort', 'generate_image',
      'list_versions', 'read_version_diff', 'rollback_version',
      'save_draft', 'list_custom_agents',
    ]) {
      expect(names, `统一 MCP 不得暴露 ${forbidden}`).not.toContain(forbidden)
    }
    for (const tool of tools) expect(tool.description ?? '', tool.name).not.toBe('')
    await client.close()
  }, 60000)

  it('S3b 关键工具的协议 schema 可被外部客户端读出（含读/写/记忆/布局）', async () => {
    const client = await connect(status.token)
    const { tools } = await client.listTools()
    const schemaOf = (name: string) => tools.find(tool => tool.name === name)?.inputSchema.properties ?? {}
    expect(Object.keys(schemaOf('write_file')).sort()).toEqual(['append', 'content', 'encoding', 'path'])
    expect(Object.keys(schemaOf('read_file')).sort()).toEqual(['encoding', 'lineCount', 'maxBytes', 'path', 'startLine'])
    expect(Object.keys(schemaOf('get_memory')).sort()).toEqual(['includeContent', 'maxChars', 'novelId', 'scope'])
    expect(Object.keys(schemaOf('set_memory')).sort()).toEqual(['content', 'novelId', 'scope'])
    expect(Object.keys(schemaOf('create_skill')).sort())
      .toEqual(['bindAgentIds', 'content', 'description', 'files', 'id', 'name', 'projectKind'])
    await client.close()
  }, 60000)

  it('S4 工作空间任意文件/目录 CRUD、分段/base64、搜索、绝对路径与护栏（全程仅经 MCP）', async () => {
    const client = await connect(status.token)
    const root = toolJson<{ workspaceRoot: string }>(await call(client, 'get_workspace_layout')).workspaceRoot
    expect(isAbsolute(root)).toBe(true)
    const dir = join(root, 'mcp-crud')
    const file = join(dir, 'a.txt')
    const moved = join(dir, 'nested', 'b.txt')
    const copied = join(dir, 'copy', 'c.txt')

    // 创建目录 + 写入文件（返回完整绝对路径）
    expect(toolJson<{ absPath: string }>(await call(client, 'create_directory', { path: dir })).absPath).toBe(dir)
    const written = toolJson<{ absPath: string; created: boolean; bytes: number }>(
      await call(client, 'write_file', { path: file, content: '第一行\n第二行\n第三行\n' }),
    )
    expect(written).toMatchObject({ absPath: file, created: true })
    const appended = toolJson<{ appended: boolean }>(await call(client, 'write_file', { path: file, content: '第四行\n', append: true }))
    expect(appended.appended).toBe(true)

    // stat / read（UTF-8、按行分段、base64）
    const info = toolJson<{ absPath: string; isFile: boolean; bytes: number }>(await call(client, 'stat_path', { path: file }))
    expect(info.absPath).toBe(file)
    expect(info.isFile).toBe(true)
    expect(info.bytes).toBeGreaterThan(0)
    const full = toolJson<{ absPath: string; content: string; totalLines: number }>(await call(client, 'read_file', { path: file }))
    expect(full.absPath).toBe(file)
    expect(full.content).toContain('第四行')
    const part = toolJson<{ absPath: string; content: string; startLine: number; endLine: number }>(
      await call(client, 'read_file', { path: file, startLine: 2, lineCount: 2 }),
    )
    expect(part).toMatchObject({ absPath: file, startLine: 2, endLine: 3, content: '第二行\n第三行' })
    const bin = toolJson<{ absPath: string; encoding: string; content: string }>(
      await call(client, 'write_file', { path: join(dir, 'bin.dat'), content: Buffer.from([0, 1, 2, 255]).toString('base64'), encoding: 'base64' }),
    )
    expect(bin.absPath).toBe(join(dir, 'bin.dat'))
    const binRead = toolJson<{ absPath: string; encoding: string; content: string }>(
      await call(client, 'read_file', { path: bin.absPath, encoding: 'base64' }),
    )
    expect(Buffer.from(binRead.content, 'base64').equals(Buffer.from([0, 1, 2, 255]))).toBe(true)

    // 列举、搜索、移动、复制、删除（全部绝对路径回执）
    const listed = toolJson<{ absPath: string; entries: Array<{ absPath: string }> }>(
      await call(client, 'list_directory', { path: dir, recursive: true }),
    )
    expect(listed.absPath).toBe(dir)
    expect(listed.entries.map(item => item.absPath)).toContain(file)
    const found = toolJson<{ absPath: string; hits: Array<{ absPath: string; line?: number }> }>(
      await call(client, 'search_files', { path: dir, query: '第二行', includeContent: true }),
    )
    expect(found.absPath).toBe(dir)
    expect(found.hits.some(hit => hit.absPath === file && hit.line === 2)).toBe(true)
    const mv = toolJson<{ fromAbsPath: string; toAbsPath: string }>(await call(client, 'move_path', { from: file, to: moved }))
    expect(mv).toEqual({ ok: true, fromAbsPath: file, toAbsPath: moved })
    expect(existsSync(file)).toBe(false)
    expect(existsSync(moved)).toBe(true)
    const cp = toolJson<{ fromAbsPath: string; toAbsPath: string; copiedFiles: number }>(
      await call(client, 'copy_path', { from: moved, to: copied }),
    )
    expect(cp).toMatchObject({ fromAbsPath: moved, toAbsPath: copied, copiedFiles: 1 })
    expect(toolJson<{ absPath: string }>(await call(client, 'delete_path', { path: copied })).absPath).toBe(copied)
    expect(existsSync(copied)).toBe(false)

    // .inkmind 可读可检索，但禁止经通用文件工具改写
    const settingsAbs = join(root, '.inkmind', 'app.json')
    expect(toolJson<{ absPath: string; content: string }>(await call(client, 'read_file', { path: settingsAbs })).content).toContain('novels')
    expect(toolJson<{ absPath: string; hits: unknown[] }>(await call(client, 'search_files', { query: 'novels', includeConfig: true })).absPath).toBe(root)
    const blocked = await call(client, 'write_file', { path: settingsAbs, content: '{}' })
    expect(blocked.isError).toBe(true)
    expect(toolText(blocked)).toContain('.inkmind')
    // 工作空间外路径拒绝
    const escaped = await call(client, 'read_file', { path: join(tmpdir(), 'outside-inkmind.txt') })
    expect(escaped.isError).toBe(true)
    await client.close()
  }, 120000)

  it('S6 外部客户端可读设置、记忆、建自定义代理、建技能并列插件（协议级往返）', async () => {
    const client = await connect(status.token)
    try {
      // 1) 写入设置段 → 读回同值 + 绝对路径
      await call(client, 'set_setting', { namespace: 'writing', section: { chapterWords: { min: 2000, max: 2600 } } })
      const settings = toolJson<Record<string, unknown>>(await call(client, 'get_settings', { namespace: 'writing' }))
      expect(settings.writing).toEqual({ chapterWords: { min: 2000, max: 2600 }, episodeSeconds: { min: 60, max: 120 } })
      expect(isAbsolute(String(settings.settingsAbsPath))).toBe(true)
      // 消费方必须读到同一份 JSON 落盘值：公开标签 writing 走真实 store，不是影子段
      const { getGlobalWritingParams } = await import('../../src/main/settings/writing-params.js')
      expect((await getGlobalWritingParams()).params['novel.chapterWords']).toEqual({ min: 2000, max: 2600 })

      // 2) 全局与项目记忆读写
      const mem = toolJson<{ absPath: string; content?: string }>(await call(client, 'set_memory', { scope: 'global', content: '全局记忆内容' }))
      expect(isAbsolute(mem.absPath)).toBe(true)
      const memRead = toolJson<{ global: { absPath: string; content: string } }>(await call(client, 'get_memory', { scope: 'global' }))
      expect(memRead.global.absPath).toBe(mem.absPath)
      expect(memRead.global.content).toContain('全局记忆内容')

      // 3) 建自定义代理 → 列出可见 + 读取定义 + 维护工具绑定
      const agent = toolJson<{ id: string; configAbsPath: string }>(await call(client, 'save_custom_agent', {
        id: 'mcp-editor', name: '外接编剧', instructions: '你是外接 AI 软件派来的编剧。', tools: ['read', 'write'], domain: 'novel',
      }))
      expect(agent.id).toBe('mcp-editor')
      expect(isAbsolute(agent.configAbsPath)).toBe(true)
      const agentList = toolJson<{ custom: Array<{ id: string }>; builtins: Array<{ id: string }> }>(await call(client, 'list_agents'))
      expect(agentList.custom.map(item => item.id)).toContain('mcp-editor')
      expect(agentList.builtins.length).toBeGreaterThan(0)
      const agentOne = toolJson<{ id: string; configAbsPath: string }>(await call(client, 'get_agent', { agentId: 'mcp-editor' }))
      expect(agentOne.id).toBe('mcp-editor')
      const bindings = toolJson<{ toolNames: string[]; configAbsPath: string }>(
        await call(client, 'update_tool_bindings', { agentId: 'mcp-editor', toolNames: [] }),
      )
      expect(bindings.toolNames).toEqual([])
      expect(isAbsolute(bindings.configAbsPath)).toBe(true)

      // 4) 建技能并绑定给代理 → 列出技能 + 读回正文
      const skill = toolJson<{ id: string; absPath: string; boundAgents: string[] }>(await call(client, 'create_skill', {
        id: 'mcp-skill', projectKind: 'novel', name: '外接技能', description: '外部 MCP 客户端创建的示例技能',
        content: '# 外接技能\n\n由外部 AI 软件创建。', bindAgentIds: ['novel-writer'],
      }))
      expect(skill).toMatchObject({ id: 'mcp-skill', boundAgents: ['novel-writer'] })
      expect(isAbsolute(skill.absPath)).toBe(true)
      const skillList = toolJson<{ skills: Array<{ id: string }> }>(await call(client, 'list_skills'))
      expect(skillList.skills.map(item => item.id)).toContain('mcp-skill')
      const allSkills = toolJson<{ skills: Array<{ id: string; absPath: string }> }>(await call(client, 'list_all_skills'))
      expect(allSkills.skills.some(item => item.id === 'mcp-skill' && isAbsolute(item.absPath))).toBe(true)
      const skillFile = toolJson<{ content: string; absPath: string }>(
        await call(client, 'read_skill_file', { skillId: 'mcp-skill', path: 'SKILL.md' }),
      )
      expect(skillFile.content).toContain('由外部 AI 软件创建')
      expect(isAbsolute(skillFile.absPath)).toBe(true)

      // 5) 插件目录自检 + 工具/服务状态
      const plugins = toolJson<{ pluginDir: string; plugins: unknown[] }>(await call(client, 'list_plugins'))
      expect(isAbsolute(plugins.pluginDir)).toBe(true)
      expect(Array.isArray(plugins.plugins)).toBe(true)
      const catalog = toolJson<{ mcpTools: unknown[]; configFiles: Record<string, string> }>(await call(client, 'list_tools'))
      expect(catalog.mcpTools.length).toBeGreaterThan(60)
      assertAbsolutePaths(catalog.configFiles)
      const statusOut = toolJson<Record<string, unknown>>(await call(client, 'get_mcp_server_status'))
      expect(statusOut).not.toHaveProperty('token')
      expect(statusOut).not.toHaveProperty('mode')
      expect(isAbsolute(String(statusOut.settingsAbsPath))).toBe(true)

      // 6) 非法参数按中文原因拒绝（isError 面）
      const rejected = await call(client, 'delete_custom_agent', { id: 'not-exist' })
      expect(rejected.isError).toBe(true)
      expect(toolText(rejected)).toContain('不存在')
    } finally {
      await client.close()
    }
  }, 120_000)

  it('S6b 统一工具目录与实际工具清单一致，且所有路径回执为绝对路径', async () => {
    const client = await connect(status.token)
    const { tools } = await client.listTools()
    const names = new Set(tools.map(tool => tool.name))
    const catalog = toolJson<{ mcpTools: Array<{ name: string; title: string; description: string }> }>(
      await call(client, 'list_tools'),
    )
    expect(catalog.mcpTools.map(item => item.name).sort()).toEqual([...names].sort())
    expect(catalog.mcpTools.every(item => item.title && item.description)).toBe(true)
    for (const [name, args] of [
      ['get_workspace_layout', {}],
      ['get_memory', { scope: 'global' }],
      ['list_agents', {}],
      ['get_settings', {}],
      ['get_mcp_server_status', {}],
      ['list_plugins', {}],
      ['list_all_skills', {}],
      ['list_tools', {}],
    ] as Array<[string, Record<string, unknown>]>) {
      assertAbsolutePaths(toolJson(await call(client, name, args)), name)
    }
    await client.close()
  }, 120_000)

  it('S6c 统一服务不提供内置模型/代理对话/图像生成/版本历史能力', async () => {
    const client = await connect(status.token)
    const { tools } = await client.listTools()
    const names = tools.map(tool => tool.name)
    for (const forbidden of ['chat', 'chat_status', 'chat_abort', 'generate_image', 'list_versions', 'read_version_diff', 'rollback_version']) {
      expect(names, forbidden).not.toContain(forbidden)
    }
    const agents = toolJson<{ note: string }>(await call(client, 'list_agents'))
    expect(agents.note).toContain('不调用这些代理或内置模型')
    await client.close()
  }, 60_000)

  // S7 真实外部软件验收：另起一个 Node 进程（官方 SDK 客户端，独立地址空间）经真实 HTTP
  it('S7 真实外部进程经官方 SDK 完成：列工具 → 读设置 → 建技能 → 安装/移除插件', async () => {
    const source = `
(async () => {
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js')
  const { StreamableHTTPClientTransport } = await import('@modelcontextprotocol/sdk/client/streamableHttp.js')
  const [url, token] = process.argv.slice(1)
  const text = r => ((r.content ?? r.toolResult)?.[0]?.text ?? '')
  const client = new Client({ name: 'inkmind-external-process', version: '1.0.0' })
  const transport = new StreamableHTTPClientTransport(new URL(url), {
    requestInit: { headers: { Authorization: 'Bearer ' + token } },
  })
  await client.connect(transport)
  const { tools } = await client.listTools()
  const names = tools.map(tool => tool.name)
  const settings = JSON.parse(text(await client.callTool({ name: 'get_settings', arguments: { namespace: 'writing' } })))
  const skill = JSON.parse(text(await client.callTool({
    name: 'create_skill',
    arguments: { id: 'external-skill', projectKind: 'novel', name: '外接技能', description: '外部进程创建的示例技能', content: '# 外接技能\\n\\n由外部进程创建。', bindAgentIds: ['novel-writer'] },
  })))
  const installed = JSON.parse(text(await client.callTool({
    name: 'install_plugin',
    arguments: {
      name: 'external-demo',
      files: [
        { path: 'package.json', content: JSON.stringify({ name: 'external-demo', version: '1.0.0', main: 'index.js' }) },
        { path: 'index.js', content: 'export const apply = () => {}\\n' },
      ],
    },
  })))
  const plugins = JSON.parse(text(await client.callTool({ name: 'list_plugins', arguments: {} })))
  const removed = JSON.parse(text(await client.callTool({ name: 'remove_plugin', arguments: { name: 'external-demo' } })))
  await client.close()
  console.log(JSON.stringify({ names, settings, skill, installed, plugins, removed }))
})().catch(error => { console.error(error); process.exit(1) })
`
    const result = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
      const child = spawn(process.execPath, ['-e', source, baseUrl, status.token], {
        cwd: process.cwd(),
        env: { ...process.env },
        windowsHide: true,
      })
      let stdout = ''
      let stderr = ''
      const timer = setTimeout(() => {
        child.kill()
        reject(new Error('外部 MCP 客户端进程超时'))
      }, 90_000)
      child.stdout.on('data', chunk => { stdout += String(chunk) })
      child.stderr.on('data', chunk => { stderr += String(chunk) })
      child.on('error', reject)
      child.on('close', code => {
        clearTimeout(timer)
        resolve({ code, stdout, stderr })
      })
    })
    expect(result.code, result.stderr).toBe(0)
    const report = JSON.parse(result.stdout.trim().split('\n').at(-1) ?? '{}') as {
      names: string[]
      settings: { writing: Record<string, unknown>; settingsAbsPath: string }
      skill: { id: string; absPath: string; boundAgents: string[] }
      installed: { name: string; pluginDir: string }
      plugins: { pluginDir: string; plugins: Array<{ name: string }> }
      removed: { ok: boolean; name: string; pluginDir: string }
    }
    expect(report.names).toContain('install_plugin')
    expect(report.settings.writing.chapterWords).toEqual({ min: 2000, max: 2600 })
    expect(isAbsolute(report.settings.settingsAbsPath)).toBe(true)
    expect(report.skill).toMatchObject({ id: 'external-skill', boundAgents: ['novel-writer'] })
    expect(isAbsolute(report.skill.absPath)).toBe(true)
    expect(report.installed.name).toBe('external-demo')
    expect(isAbsolute(report.installed.pluginDir)).toBe(true)
    expect(report.plugins.plugins.map(plugin => plugin.name)).toContain('external-demo')
    expect(report.removed).toMatchObject({ ok: true, name: 'external-demo' })
    expect(isAbsolute(report.removed.pluginDir)).toBe(true)
    // 落盘事实：插件目录真实在 DSH_HOME 下，移除后目录消失
    expect(existsSync(join(pluginHome, 'plugins', 'external-demo'))).toBe(false)
  }, 120_000)

  it('S8 免认证模式：关闭 requireAuth 后无令牌可调用，重新开启立即恢复令牌门', async () => {
    const { saveMcpServerSettings } = await import('../../src/main/settings/runtime-settings.js')
    const rpc = () => fetch(baseUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'probe', version: '1' } } }),
    })
    await saveMcpServerSettings({ requireAuth: false })
    try {
      expect((await rpc()).status).toBe(200)
    } finally {
      await saveMcpServerSettings({ requireAuth: true })
    }
    expect((await rpc()).status).toBe(401)
    const client = await connect(status.token)
    expect((await client.listTools()).tools.length).toBeGreaterThan(0)
    await client.close()
  }, 60000)

  // S9 全量工具执行巡检：tools/list 中的每一个工具都经真实 MCP 协议调用，且路径回执全为绝对路径
  it('S9 tools/list 中的全部工具均可经 MCP 协议执行（绝对路径回执）', async () => {
    const client = await connect(status.token)
    const { tools } = await client.listTools()
    const declared = tools.map(tool => tool.name)
    const executed: string[] = []
    const run = async (name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> => {
      const reply = await call(client, name, args)
      expect(reply.isError, `${name} 执行失败：${toolText(reply)}`).not.toBe(true)
      const json = toolJson<Record<string, unknown>>(reply)
      expect(json && typeof json === 'object', `${name} 必须返回结构化 JSON`).toBe(true)
      assertAbsolutePaths(json, '', `${name}$`)
      executed.push(name)
      return json
    }

    // 1) 创作与导入类：先取工作空间根、建作品、规划路径与导入置备
    const root = String((await run('get_workspace_layout', {})).workspaceRoot)
    const novel = await run('create_novel', { name: '全工具小说' })
    const novelId = String(novel.novelId)
    const screenplay = await run('create_screenplay', { name: '全工具剧本' })
    const screenplayId = String(screenplay.novelId)
    await run('list_novels', {})
    await run('resolve_novel', { query: novelId })
    await run('get_novel_layout', { novelId })
    await run('get_writing_params', { novelId })
    await run('list_novel_files', { novelId })
    const plan = await run('plan_chapter', { novelId, title: '开端', chapterNumber: 1 })
    const chapterAbs = String((plan.chapter as Record<string, unknown>).absPath)
    const format = await run('get_format_spec', { kind: 'mindmap', novelId, purpose: 'worldview', name: '力量体系' })
    const formatTarget = format.target as Record<string, unknown>
    await run('read_character_graph', { novelId })
    await run('get_instructions', { novelId })
    await run('get_workflow', { workflow: 'inkmind_select_novel' })
    await run('check_chapter_titles', { novelId })
    await run('rename_scan', { novelId, oldName: '不存在的人物' })

    // 2) 工作空间任意文件/目录操作（与作品目录互通）
    const workDir = join(root, 'all-tools-fs')
    const workFile = join(workDir, 'note.txt')
    await run('create_directory', { path: workDir })
    await run('write_file', { path: workFile, content: '外部 AI 写入的内容\n' })
    await run('stat_path', { path: workFile })
    await run('read_file', { path: workFile })
    await run('list_directory', { path: workDir })
    await run('search_files', { path: workDir, query: '外部 AI', includeContent: true })
    const copied = join(workDir, 'copy.txt')
    await run('copy_path', { from: workFile, to: copied })
    const moved = join(workDir, 'moved.txt')
    await run('move_path', { from: copied, to: moved })
    await run('delete_path', { path: moved })

    // 3) 校验/统计/体检（路径均来自 MCP 回执）
    const examplePath = String(formatTarget.examplePathAbs)
    await run('write_file', { path: examplePath, content: `${JSON.stringify(format.example, null, 2)}\n` })
    await run('validate_file', { path: examplePath })
    await run('inspect_body', { path: workFile, mode: 'format' })
    await run('count_words', { path: workFile })
    await run('book_stats', { novelId })
    await run('check_body_text', { path: chapterAbs, content: '开端\n第一段正文。\n' })

    // 4) 章节事务（整章写 → 定向修补 → 草稿追加提交 → 草稿放弃）
    const chapterRel = '正文/0002-第二.txt'
    await run('chapter_write', { novelId, file_path: chapterRel, content: '第二\n第一段正文。\n' })
    await run('chapter_patch', { novelId, file_path: chapterRel, patches: [{ start_line: 3, end_line: 3, text: '修补后的正文。' }] })
    const draft = await run('chapter_begin', { novelId, file_path: '正文/0003-第三.txt' })
    const draftId = String(draft.draftId)
    await run('chapter_append', { draftId, blocks: ['第三', '草稿正文。'] })
    await run('chapter_commit', { draftId })
    const abortDraft = await run('chapter_begin', { novelId, file_path: '正文/0004-放弃.txt' })
    await run('chapter_abort', { draftId: String(abortDraft.draftId) })

    // 5) 剧本事务与导出
    await run('script', { action: 'limits', novelId: screenplayId })
    await run('script', { action: 'write', novelId: screenplayId, file_path: '剧本/0001-夜雨.script', content: SCRIPT_SAMPLE })
    await run('script', { action: 'inspect', novelId: screenplayId, paths: '剧本/0001-夜雨.script' })
    await run('export_script', { novelId: screenplayId, format: 'txt', all: true, outputPath: join(root, 'all-tools-fs', 'export.txt') })

    // 6) 记忆、代理、技能、插件与设置
    await run('get_memory', { scope: 'global' })
    await run('set_memory', { scope: 'global', content: '全工具巡检记忆' })
    await run('list_agents', {})
    await run('get_agent', { agentId: 'novel-writer' })
    await run('list_tools', {})
    await run('save_custom_agent', { id: 'all-tools-agent', name: '巡检代理', instructions: '按工具回执工作。', domain: 'novel' })
    await run('delete_custom_agent', { id: 'all-tools-agent' })
    await run('update_tool_bindings', { agentId: 'novel-writer', toolNames: [] })
    await run('list_all_skills', {})
    const createdSkill = await run('create_skill', {
      id: 'all-tools-skill', projectKind: 'common', name: '巡检技能', description: '全工具巡检创建的技能',
      content: '# 巡检技能', files: [{ path: 'scripts/echo.mjs', content: 'console.log("mcp-ok")\n' }],
    })
    const skillAbs = String(createdSkill.absPath)
    await run('run_skill_script', { skillId: 'all-tools-skill', script: 'scripts/echo.mjs' })
    await run('manage_skills', { operation: 'bind', agentId: 'novel-writer', skillIds: ['all-tools-skill'] })
    await run('manage_skills', { operation: 'uninstall', skillId: 'all-tools-skill' })
    expect(existsSync(skillAbs)).toBe(false)
    await run('list_plugins', {})
    await run('install_plugin', {
      name: 'all-tools-plugin',
      files: [
        { path: 'package.json', content: JSON.stringify({ name: 'all-tools-plugin', version: '1.0.0', main: 'index.js' }) },
        { path: 'index.js', content: 'export const apply = () => {}\n' },
      ],
    })
    await run('remove_plugin', { name: 'all-tools-plugin' })
    await run('get_settings', {})
    await run('set_setting', { namespace: 'writing', section: { chapterWords: { min: 2000, max: 2600 } } })
    await run('update_app_settings', { patch: { 'theme.darkBackground': '#101014' } })
    await run('update_mcp_config', { content: JSON.stringify({ servers: {} }) })
    await run('get_mcp_server_status', {})
    await run('set_mcp_server_enabled', { enabled: true, requireAuth: true })

    // 7) 技能文件读取与导入编排三步
    await run('list_skills', {})
    await run('read_skill_file', { skillId: 'mcp-skill', path: 'SKILL.md' })
    const sourcePath = join(tmpdir(), `inkmind-import-src-${Date.now()}.txt`)
    await writeFile(sourcePath, '全工具导入书\n第一章 开端\n第一段正文。\n第二章 继续\n第二段正文。\n', 'utf-8')
    const staged = await run('import_novel', { sources: [sourcePath] })
    const candidateFile = String(staged.candidateFile)
    const planFile = String(staged.planFile)
    const candidates = JSON.parse(await (await import('node:fs/promises')).readFile(candidateFile, 'utf-8')) as {
      files: Array<{ lines: number; candidates: Array<{ id: string; line: number }> }>
    }
    const firstFile = candidates.files[0]
    const [first, second] = firstFile.candidates
    const importPlan = {
      version: 1, title: '全工具导入书',
      chapters: [
        { index: 1, title: '开端', startCandidate: first.id, endLine: second.line - 1 },
        { index: 2, title: '继续', startCandidate: second.id, endLine: firstFile.lines },
      ],
      design: [],
    }
    await run('write_file', { path: planFile, content: `${JSON.stringify(importPlan, null, 2)}\n` })
    await run('import_place', { novelId: String(staged.novelId), planPath: planFile })
    await run('import_finish', { novelId: String(staged.novelId), outcome: 'done' })

    // 巡检覆盖 tools/list 中的每一个工具，且工具名一一对应
    expect([...new Set(executed)].sort()).toEqual([...declared].sort())
    expect(new Set(executed).size).toBe(declared.length)
    await client.close()
  }, 180_000)

  // S10 真实外部验收脚本：独立 Node 进程经官方 SDK 逐个调用统一工具全族并校验绝对路径
  it('S10 全工具验收脚本 mcp-opencode-acceptance.mjs 经真实协议跑通全部工具', async () => {
    const script = resolve(process.cwd(), 'scripts', 'test', 'mcp-opencode-acceptance.mjs')
    const reportFile = join(workspaceState.root, '.inkmind', 'acceptance-report.json')
    const result = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
      const child = spawn(process.execPath, [
        script, '--allow-side-effects', '--json', reportFile,
      ], {
        cwd: process.cwd(),
        env: {
          ...process.env,
          DSH_HOME: pluginHome,
          INKMIND_MCP_URL: baseUrl,
          INKMIND_MCP_TOKEN: status.token,
          INKMIND_MCP_SKIP_OPENCODE_PROBE: '1',
        },
        windowsHide: true,
      })
      let stdout = ''
      let stderr = ''
      const timer = setTimeout(() => {
        child.kill()
        reject(new Error('全工具验收脚本超时'))
      }, 180_000)
      child.stdout.on('data', chunk => { stdout += String(chunk) })
      child.stderr.on('data', chunk => { stderr += String(chunk) })
      child.on('error', reject)
      child.on('close', code => {
        clearTimeout(timer)
        resolve({ code, stdout, stderr })
      })
    })
    expect(result.code, `${result.stderr}\n${result.stdout}`).toBe(0)
    const report = JSON.parse(await (await import('node:fs/promises')).readFile(reportFile, 'utf-8')) as {
      toolCount: number
      failedCount: number
      missingTools: string[]
      forbiddenTools: string[]
      missingExpectedTools: string[]
      unexpectedTools: string[]
      cleanupFailures: string[]
      failure: string | null
    }
    expect(report.toolCount).toBe(63)
    expect(report.failedCount).toBe(0)
    expect(report.missingTools).toEqual([])
    expect(report.forbiddenTools).toEqual([])
    expect(report.missingExpectedTools).toEqual([])
    expect(report.unexpectedTools).toEqual([])
    expect(report.cleanupFailures).toEqual([])
    expect(report.failure).toBeNull()
  }, 200_000)

  // S11 真实模型驱动：无本地文件工具的外部模型仅经 MCP 完成工作空间读写、搜索与记忆闭环
  it('S11 真实模型仅凭 MCP 工具完成工作空间操作闭环（本地真实模型 API）', async () => {
    const script = resolve(process.cwd(), 'scripts', 'test', 'mcp-real-model-agent.mjs')
    const reportFile = join(workspaceState.root, '.inkmind', 'real-model-agent-report.json')
    const result = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
      const child = spawn(process.execPath, [script, '--json', reportFile], {
        cwd: process.cwd(),
        env: {
          ...process.env,
          INKMIND_MCP_URL: baseUrl,
          INKMIND_MCP_TOKEN: status.token,
          INKMIND_MODEL_URL: process.env.INKMIND_MODEL_URL || 'http://127.0.0.1:3425/v1',
          INKMIND_MODEL_ID: process.env.INKMIND_MODEL_ID || 'commandcode/stealth/crux-alpha:free',
        },
        windowsHide: true,
      })
      let stdout = ''
      let stderr = ''
      const timer = setTimeout(() => {
        child.kill()
        reject(new Error('真实模型 MCP 验收超时'))
      }, 240_000)
      child.stdout.on('data', chunk => { stdout += String(chunk) })
      child.stderr.on('data', chunk => { stderr += String(chunk) })
      child.on('error', reject)
      child.on('close', code => {
        clearTimeout(timer)
        resolve({ code, stdout, stderr })
      })
    })
    expect(result.code, `${result.stderr}\n${result.stdout}`).toBe(0)
    const report = JSON.parse(await (await import('node:fs/promises')).readFile(reportFile, 'utf-8')) as {
      ok: boolean
      toolCount: number
      rounds: number
      toolCalls: number
      distinctTools: string[]
      missingRequiredTools: string[]
      diskBytes: number
      model: string
    }
    expect(report.ok).toBe(true)
    expect(report.toolCount).toBe(63)
    expect(report.toolCalls).toBeGreaterThanOrEqual(7)
    expect(report.missingRequiredTools).toEqual([])
    expect(report.diskBytes).toBeGreaterThan(0)
    expect(report.model).toContain('commandcode/stealth/crux-alpha:free')
  }, 260_000)

  it('S5 令牌轮换后旧令牌立即失效', async () => {
    const oldToken = status.token
    const rotated = await rotateServerToken(userDataDir)
    expect(rotated.token).not.toBe(oldToken)
    const response = await fetch(baseUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        Authorization: `Bearer ${oldToken}`,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    })
    expect(response.status).toBe(401)
    const client = await connect(rotated.token)
    expect((await client.listTools()).tools.length).toBeGreaterThan(0)
    await client.close()
  }, 60000)
})
