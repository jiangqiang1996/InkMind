/**
 * 对外 MCP 服务端集成测试（官方协议）：
 *   S1 官方 SDK 客户端经 Streamable HTTP 完成 initialize + tools/list（协议形状由官方 SDK 校验）
 *   S2 令牌门：缺 Bearer / 错令牌一律 401，且不进入协议层
 *   S3 工具清单覆盖小说与工作流能力面（每个工具都带中文 title 与说明）
 *   S6 自服务面：外部客户端经**官方 SDK** 真实调用读设置 / 建代理 / 建技能 / 列插件，
 *      并回读校验——这是「外部 AI 软件配置本软件」的协议级验收（非仅清单存在性）。
 * 边界：electron / 工作空间根为外部边界（mock），协议层、传输层与自服务工具实现走真实实现。
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// electron mock：safeStorage 明文不可用 → 令牌走明文落盘分支（加密分支由产品环境覆盖）
vi.mock('electron', () => ({
  safeStorage: { isEncryptionAvailable: vi.fn(() => false) },
}))

// 工作空间根指向临时目录：自服务面工具（S6）真实落盘到该目录并回读校验，
// 与主进程同一份状态——外部客户端的写是真写，不是内存替身。
const workspaceState = vi.hoisted(() => ({ root: '' }))
vi.mock('../../src/main/fs/workspace-init', () => ({
  getWorkspaceRoot: async () => (workspaceState.root ? workspaceState.root : null),
  // 同步函数（对齐真实签名 workspace-init.getAppConfigPath(): string）——
  // 写成 async 会让 tools.ts 把 Promise 当路径传下去，报「path 参数非法」而非产品真实行为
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

/** 工具回执文本（callTool 是联合类型：成功带 content / 失败带 toolResult；
 *  协议形状由本项目的 fail/respond 保证——要么 content 文本，要么 isError 文本） */
function toolText(result: { content?: unknown; toolResult?: unknown }): string {
  const blocks = (result.content ?? result.toolResult) as Array<{ type: string; text?: string }> | undefined
  return blocks?.[0]?.text ?? ''
}

/** 工具回执的 JSON 载荷 */
function toolJson<T>(result: { content?: unknown; toolResult?: unknown }): T {
  return JSON.parse(toolText(result)) as T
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

describe('对外 MCP 服务（官方协议 + 令牌门）', () => {
  it('S1 官方客户端完成 initialize + tools/list', async () => {
    const client = await connect(status.token)
    const tools = await client.listTools()
    expect(tools.tools.length).toBeGreaterThan(0)
    await client.close()
  }, 60000)

  it('S2 缺令牌与错令牌一律 401', async () => {
    // HTTP 头只接受 ByteString：错令牌用例用 ASCII 值（中文令牌会被 undici 在发请求前拒掉）
    for (const headers of [{}, { Authorization: 'Bearer wrong-token-value' }]) {
      // 展开空对象会让 Authorization 呈现为 optional-undefined 属性，HeadersInit 不收：
      // 按「有则加头、无则不加」构造，保持两形态类型各自精确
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

  it('S3 工具清单覆盖小说与工作流能力面且每项带说明', async () => {
    const client = await connect(status.token)
    const { tools } = await client.listTools()
    const names = tools.map((tool: { name: string }) => tool.name)
    for (const expected of ['list_novels', 'read_file', 'write_file', 'list_agents', 'chat', 'chat_status', 'list_versions']) {
      expect(names).toContain(expected)
    }
    for (const tool of tools) {
      expect(tool.description ?? '').not.toBe('')
    }
    await client.close()
  }, 60000)

  it('S3b chat 的入参 schema 声明 novelId/agentId/text（协议形状可被客户端读出）', async () => {
    const client = await connect(status.token)
    const { tools } = await client.listTools()
    const chat = tools.find((tool: { name: string }) => tool.name === 'chat')
    expect(chat).toBeDefined()
    expect(Object.keys(chat?.inputSchema.properties ?? {}).sort()).toEqual(['agentId', 'novelId', 'sessionId', 'text'])
    await client.close()
  }, 60000)

  // S6 自服务面：真实客户端调用 → 真实落盘 → 回读校验。
  // 工作空间根被 mock 到临时目录（与主进程同一份），因此回读走的是落盘后的真实状态。
  it('S6 外部客户端可读设置、建自定义代理、建技能并列插件（协议级往返）', async () => {
    const client = await connect(status.token)
    try {
      // 1) 写入设置段 → 读回同值
      await client.callTool({
        name: 'set_setting',
        arguments: { namespace: 'writing', section: { chapterWords: { min: 2000, max: 2600 } } },
      })
      const settings = await client.callTool({ name: 'get_settings', arguments: { namespace: 'writing' } })
      const written = toolJson<Record<string, unknown>>(settings)
      expect(written).toEqual({ chapterWords: { min: 2000, max: 2600 }, episodeSeconds: { min: 60, max: 120 } })
      // 消费方必须读到同一份 JSON 落盘值：公开标签 writing 走真实 store，不是影子段
      const { getGlobalWritingParams } = await import('../../src/main/settings/writing-params.js')
      expect((await getGlobalWritingParams()).params['novel.chapterWords']).toEqual({ min: 2000, max: 2600 })

      // 2) 建自定义代理 → 列出可见
      const agent = await client.callTool({
        name: 'save_custom_agent',
        arguments: {
          id: 'mcp-editor',
          name: '外接编剧',
          instructions: '你是外接 AI 软件派来的编剧。',
          tools: ['read', 'write'],
          domain: 'novel',
        },
      })
      const agentOut = toolJson<{ id: string }>(agent)
      expect(agentOut.id).toBe('mcp-editor')
      const agentList = await client.callTool({ name: 'list_custom_agents', arguments: {} })
      const agents = toolJson<Array<{ id: string }>>(agentList)
      expect(agents.map(item => item.id)).toContain('mcp-editor')

      // 3) 建技能并绑定给代理 → 列出技能 + 读回正文
      const skill = await client.callTool({
        name: 'create_skill',
        arguments: {
          id: 'mcp-skill',
          projectKind: 'novel',
          name: '外接技能',
          description: '外部 MCP 客户端创建的示例技能',
          content: '# 外接技能\n\n由外部 AI 软件创建。',
          bindAgentIds: ['novel-writer'],
        },
      })
      const skillOut = toolJson<{ id: string; boundAgents: string[] }>(skill)
      expect(skillOut).toMatchObject({ id: 'mcp-skill', boundAgents: ['novel-writer'] })
      const skillList = await client.callTool({ name: 'list_skills', arguments: {} })
      const skills = toolJson<Array<{ id: string }>>(skillList)
      expect(skills.map(item => item.id)).toContain('mcp-skill')
      const skillFile = await client.callTool({
        name: 'read_skill_file',
        arguments: { skillId: 'mcp-skill', path: 'mcp-skill/SKILL.md' },
      })
      const fileOut = toolJson<{ content: string }>(skillFile)
      expect(fileOut.content).toContain('由外部 AI 软件创建')

      // 4) 插件目录自检：回目录路径（空目录 = 无插件，不得报错）
      const plugins = await client.callTool({ name: 'list_plugins', arguments: {} })
      const pluginOut = toolJson<{ pluginDir: string; plugins: unknown[] }>(plugins)
      expect(typeof pluginOut.pluginDir).toBe('string')
      expect(Array.isArray(pluginOut.plugins)).toBe(true)

      // 5) 非法参数按中文原因拒绝（isError 面）
      const rejected = await client.callTool({ name: 'delete_custom_agent', arguments: { id: 'not-exist' } })
      expect(rejected.isError).toBe(true)
      expect(toolText(rejected)).toContain('不存在')
    } finally {
      await client.close()
    }
  }, 120_000)

  // S6c 代理驱动面：外部 AI 软件「控制本软件代理写小说」的能力面必须在协议层可见且形状正确。
  // 这里只验能力面（工具存在 + 参数契约 + 非法载荷的中文拒绝）——真跑一轮写作需真实模型与
  // 已建小说，由 tests/e2e 与产品内对话链路覆盖，不在无模型的协议测试里伪造。
  it('S6c 代理驱动写作面在协议层完整可见（chat / chat_status / chat_abort + 代理清单）', async () => {
    const client = await connect(status.token)
    try {
      const { tools } = await client.listTools()
      const names = tools.map((tool: { name: string }) => tool.name)
      // 驱动代理的三件套 + 代理清单（外部侧据此知道能派活给谁）
      for (const expected of ['chat', 'chat_status', 'chat_abort', 'list_agents']) {
        expect(names, expected).toContain(expected)
      }
      // chat 的参数契约：代理驱动必须能指定小说 + 代理 + 文本，会话 id 可选（续聊）
      const chat = tools.find((tool: { name: string }) => tool.name === 'chat')
      expect(Object.keys(chat?.inputSchema.properties ?? {}).sort())
        .toEqual(['agentId', 'novelId', 'sessionId', 'text'])
      // 三件套都必须带中文说明（外部 AI 软件据此发现能力，不需要读源码）
      for (const name of ['chat', 'chat_status', 'chat_abort']) {
        const tool = tools.find((item: { name: string }) => item.name === name)
        expect(String(tool?.description ?? ''), name).not.toBe('')
      }
      // 非法载荷按中文原因拒绝（不是协议层 500，也不是静默成功）
      const badNovel = await client.callTool({
        name: 'chat',
        arguments: { novelId: 'not-exist', agentId: 'novel-writer', text: '写第一章' },
      })
      expect(toolText(badNovel)).toContain('不存在')
      // 未知 taskId 同样中文拒绝
      const badTask = await client.callTool({ name: 'chat_status', arguments: { taskId: 'no-such-task' } })
      expect(toolText(badTask)).toContain('不存在')
    } finally {
      await client.close()
    }
  }, 60_000)

  it('S6b 自服务工具在 tools/list 里带中文说明（外部客户端据此发现能力）', async () => {
    const client = await connect(status.token)
    const { tools } = await client.listTools()
    const names = tools.map((tool: { name: string }) => tool.name)
    for (const expected of ['get_settings', 'set_setting', 'list_custom_agents', 'save_custom_agent',
      'delete_custom_agent', 'list_skills', 'read_skill_file', 'create_skill', 'list_plugins',
      'install_plugin', 'remove_plugin', 'chat', 'chat_status', 'chat_abort', 'list_agents']) {
      expect(names).toContain(expected)
    }
    const createSkill = tools.find((tool: { name: string }) => tool.name === 'create_skill')
    expect(Object.keys(createSkill?.inputSchema.properties ?? {}).sort())
      .toEqual(['bindAgentIds', 'content', 'description', 'files', 'id', 'name', 'projectKind'])
    await client.close()
  }, 60000)

  // S7 真实外部软件验收：另起一个 Node 进程（官方 SDK 客户端，独立地址空间）经真实 HTTP
  // 调自服务面——这不是进程内 mock，而是外部程序视角的完整协议往返。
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
      settings: Record<string, unknown>
      skill: { id: string; boundAgents: string[] }
      installed: { name: string }
      plugins: { pluginDir: string; plugins: Array<{ name: string }> }
      removed: { success: boolean }
    }
    expect(report.names).toContain('install_plugin')
    expect(report.skill).toMatchObject({ id: 'external-skill', boundAgents: ['novel-writer'] })
    expect(report.installed.name).toBe('external-demo')
    expect(report.plugins.plugins.map(plugin => plugin.name)).toContain('external-demo')
    expect(report.removed).toEqual({ success: true, name: 'external-demo' })
    // 落盘事实：插件目录真实在 DSH_HOME 下，移除后目录消失
    expect(existsSync(join(pluginHome, 'plugins', 'external-demo'))).toBe(false)
  }, 120_000)

  // S8 免认证模式：认证开关是用户设置（settings.yaml），默认开启；显式关闭后
  // 无 Authorization 头也能握手，重新开启立即恢复 401（下一次请求即按新口径裁决）。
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
    // 令牌门恢复后旧令牌照常可用（切换认证不轮换令牌）
    const client = await connect(status.token)
    expect((await client.listTools()).tools.length).toBeGreaterThan(0)
    await client.close()
  }, 60000)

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

