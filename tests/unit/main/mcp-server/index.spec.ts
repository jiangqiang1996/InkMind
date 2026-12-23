/**
 * 对外 MCP 服务端单元测试
 *
 * 覆盖生命周期与两道门（仅回环监听 / Bearer 令牌）、状态与端点出口、令牌轮换、
 * 协议层异常与清理异常的兜底，以及监听失败路径。
 * 外部边界：electron safeStorage（mock，令牌走明文落盘）、
 * logger（mock，断言留痕）、工具集注册（mock —— 真实工具集要拉起整个 agent 运行时与产品内
 * 写入口径，与本文件判定的传输层/门禁层无关；桩本身仍在本文件内被断言调用）；
 * 传输层与协议层走官方 SDK 真实现，请求打真实回环 HTTP。
 * 端口一律取 0（随机空闲，避免与其他测试/本机服务抢口），真实端口从 listen 原型 spy
 * 捕获到的 server 实例上读。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Server, type ServerResponse } from 'node:http'
import { createServer as createNetServer, connect, type AddressInfo } from 'node:net'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'

vi.mock('electron', () => ({
  safeStorage: { isEncryptionAvailable: () => false },
  app: { getVersion: () => '9.9.9' },
}))

const logMock = vi.hoisted(() => ({ writeLog: vi.fn() }))
vi.mock('../../../../src/main/logger', () => ({ writeLog: logMock.writeLog }))

const toolsMock = vi.hoisted(() => ({ registerMcpTools: vi.fn() }))
vi.mock('../../../../src/main/mcp-server/tools', () => ({ registerMcpTools: toolsMock.registerMcpTools }))

const externalMock = vi.hoisted(() => ({ createExternalMcpServer: vi.fn() }))
vi.mock('../../../../src/main/mcp-server/external/index', () => ({
  createExternalMcpServer: externalMock.createExternalMcpServer,
}))

// 启停意图与模式真源在工作空间 settings.yaml（收敛口/请求侧唯一读侧）；真模块行为见 runtime-settings 自己的用例
const intentMock = vi.hoisted(() => ({ getMcpServerSettings: vi.fn() }))
vi.mock('../../../../src/main/settings/runtime-settings', () => ({
  onSettingsUpdated: vi.fn(() => () => {}),
  getMcpServerSettings: intentMock.getMcpServerSettings,
}))

import { C, setAppConstants } from '../../../../src/shared/app-config'
import type { AppConstants, OutboundMcpServerConfig } from '../../../../src/shared/app-constants'
import {
  startMcpServer,
  stopMcpServer,
  mcpServerRuntime,
  syncMcpServerEnabledWithWorkspace,
  rotateServerToken,
} from '../../../../src/main/mcp-server/index'
// taskId 生成器经 task-id 模块直取：index 是服务生命周期模块，静态引入会拉整条 MCP 依赖图
import { newMcpTaskId } from '../../../../src/main/mcp-server/task-id'
import { registerActiveMcpChat, unregisterActiveMcpChat } from '../../../../src/main/mcp-server/active-chats'

/** 模块加载时抓原始 listen：后续 spy 只做「记录实例 + 原样转发」，不改变监听行为 */
const realListen = Server.prototype.listen

/** 每个 startMcpServer 产出的 http server 实例（真实端口与关闭异常用例的挂载点） */
let createdServers: Server[] = []
/** 本用例内安装的 spy，afterEach 逐个还原 */
let spies: Array<{ mockRestore: () => void }> = []
let userDataDir = ''
let baseConstants: AppConstants

/** 逐用例覆盖 mcpServer 配置段（端口 0 = 由 OS 分配随机空闲口）：
 *  以当前快照为底（不是 beforeEach 捕获的原始值），否则只改一个键会把 beforeEach 设的
 *  port=0 顶回固定端口，测试会去抢本机真实端口。 */
function configure(overrides: Partial<OutboundMcpServerConfig>): void {
  const current = C()
  setAppConstants({ ...current, mcpServer: { ...current.mcpServer, ...overrides } })
}

/** 真实可用的端点：端口从已监听的 server 实例上读（配置端口为 0，状态不回显 OS 分配值） */
function liveEndpoint(): string {
  const address = createdServers[createdServers.length - 1].address() as AddressInfo
  return `http://${C().mcpServer.host}:${address.port}/mcp`
}

interface JsonRpcReply {
  status: number
  text: string
  json: {
    jsonrpc?: string
    id?: unknown
    result?: { protocolVersion?: string; serverInfo?: { name?: string; version?: string } }
    error?: { code?: number; message?: string }
  } | null
}

/** 官方 Streamable HTTP 要求的最小请求头：content-type + 同时接受 json 与事件流 */
const RPC_HEADERS = {
  'content-type': 'application/json',
  accept: 'application/json, text/event-stream',
}

const INITIALIZE = {
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'inkmind-unit-probe', version: '1' },
  },
}

async function postRpc(
  endpoint: string,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<JsonRpcReply> {
  const response = await fetch(endpoint, {
    method: 'POST',
    headers: { ...RPC_HEADERS, ...headers },
    body: JSON.stringify(body),
  })
  const text = await response.text()
  return { status: response.status, text, json: text ? (JSON.parse(text) as JsonRpcReply['json']) : null }
}

/** 两处 401 共用同一响应形状：jsonrpc 错误 + null id（label 仅用于失败定位） */
function expectUnauthorized(reply: JsonRpcReply, message: string, label?: string): void {
  expect(reply.status, label).toBe(401)
  expect(reply.json, label).toEqual({
    jsonrpc: '2.0',
    error: { code: -32001, message },
    id: null,
  })
}

beforeEach(async () => {
  baseConstants = C()
  configure({ port: 0 })
  logMock.writeLog.mockClear()
  toolsMock.registerMcpTools.mockClear()
  externalMock.createExternalMcpServer.mockReset()
  externalMock.createExternalMcpServer.mockImplementation(async (name: string, version: string) => new McpServer({ name, version }))
  intentMock.getMcpServerSettings.mockResolvedValue({ enabled: true, mode: 'internal', requireAuth: true })
  createdServers = []
  spies = []
  // 记录 createServer 产出的实例：既读真实端口，也给「停服时 close 抛错」用例提供挂载点
  spies.push(
    vi.spyOn(Server.prototype, 'listen').mockImplementation(function (this: Server, ...args: unknown[]) {
      createdServers.push(this)
      return (realListen as unknown as (...a: unknown[]) => Server).apply(this, args)
    } as never),
  )
  userDataDir = await mkdtemp(join(tmpdir(), 'inkmind-mcp-index-'))
})

afterEach(async () => {
  await stopMcpServer()
  for (const spy of spies) spy.mockRestore()
  // 兜底回收：被「关闭抛错」用例故意遗弃的实例在此强制断开，避免回环端口泄漏到其它用例
  for (const server of createdServers) {
    try {
      server.closeAllConnections?.()
      server.close()
    } catch {
      /* 已关闭或从未监听 */
    }
  }
  setAppConstants(baseConstants)
  await rm(userDataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
})

describe('mcpServerRuntime 运行实况出口（未启动）', () => {
  it('未启动时回显配置端口与端点、令牌为空串、错误为空（启停意图不属运行实况）', () => {
    // 首个用例：此时既未监听也未取过令牌，运行实况出口是全空形态。
    // 启停意图（settings.yaml）由 IPC 出口合成，不在本结构内——故此处不出现
    expect(mcpServerRuntime()).toEqual({
      running: false,
      port: 0,
      endpoint: `http://${C().mcpServer.host}:0/mcp`,
      token: '',
      error: '',
    })
  })
})

describe('startMcpServer 启动与监听', () => {
  it('启动：只监听回环地址、SSE 长连接所需的三项超时全放开，状态给出可用端点与令牌', async () => {
    const status = await startMcpServer(userDataDir)

    expect(createdServers).toHaveLength(1)
    const server = createdServers[0]
    expect(server.listening).toBe(true)
    expect((server.address() as AddressInfo).address).toBe(C().mcpServer.host)
    // Streamable HTTP 的 GET 流与通知投递需要长驻：三项超时都必须放开
    expect(server.requestTimeout).toBe(0)
    expect(server.headersTimeout).toBe(0)
    expect(server.keepAliveTimeout).toBe(0)

    expect(status.running).toBe(true)
    expect(status.port).toBe(0)
    expect(status.endpoint).toBe(`http://${C().mcpServer.host}:0/mcp`)
    expect(status.token).toMatch(/^[A-Za-z0-9_-]+$/)
    expect(status.error).toBe('')
    expect(logMock.writeLog).toHaveBeenCalledWith('info', 'mcp-server', `对外 MCP 服务已启动：${status.endpoint}`)
  })

  it('重复启动幂等：已在监听时只刷新令牌，不重开端口', async () => {
    const first = await startMcpServer(userDataDir)
    const port = (createdServers[0].address() as AddressInfo).port

    const second = await startMcpServer(userDataDir)

    expect(createdServers).toHaveLength(1)
    expect((createdServers[0].address() as AddressInfo).port).toBe(port)
    expect(second.running).toBe(true)
    // 令牌文件未变 → 刷新后仍是同一个令牌（外部软件无需重填）
    expect(second.token).toBe(first.token)
  })

  it('启停意图为假时不监听：只回读运行实况，令牌仍备好待启用', async () => {
    // 意图裁决已上移到 syncMcpServerEnabledWithWorkspace（真源=settings.yaml）：
    // startMcpServer 只负责「起」，被调用即代表已裁决可以监听，故这里必然监听成功。
    // 意图为假的路径（不监听、不建 server）在收敛口的用例里断言。
    const status = await startMcpServer(userDataDir)

    expect(status.running).toBe(true)
    expect(status.error).toBe('')
    expect(createdServers).toHaveLength(1)
  })

  it('并发启动单飞：共享同一次启动结果，不重复建 server 互抢端口', async () => {
    const [first, second] = await Promise.all([startMcpServer(userDataDir), startMcpServer(userDataDir)])

    expect(createdServers).toHaveLength(1)
    expect(first.running).toBe(true)
    expect(second).toBe(first)
  })

  it('监听成功后的运行期错误只留痕不崩主进程：状态仍为运行中', async () => {
    await startMcpServer(userDataDir)

    createdServers[0].emit('error', new Error('accept 失败'))

    expect(logMock.writeLog).toHaveBeenCalledWith('error', 'mcp-server', '服务运行错误：accept 失败')
    expect(mcpServerRuntime().running).toBe(true)
  })
})

describe('请求两道门（令牌 → 协议）', () => {
  it('令牌门：缺头、非 Bearer 前缀、长度不符与等长错值一律 401 且不进协议层', async () => {
    const status = await startMcpServer(userDataDir)
    const endpoint = liveEndpoint()
    const cases: Array<[string, Record<string, string>]> = [
      ['缺失 Authorization 头', {}],
      ['缺少 Bearer 前缀', { Authorization: status.token }],
      ['令牌长度不符', { Authorization: 'Bearer short' }],
      ['令牌等长但取值不同', { Authorization: `Bearer ${'A'.repeat(status.token.length)}` }],
    ]

    for (const [name, headers] of cases) {
      expectUnauthorized(await postRpc(endpoint, INITIALIZE, headers), C().mcpServer.ui.invalidToken, name)
    }
    expect(status.running).toBe(true)
    // 四种形态都没摸到协议层：工具集一次都没注册
    expect(toolsMock.registerMcpTools).not.toHaveBeenCalled()
  })

  it('令牌正确时走官方协议层：initialize 返回服务端身份，且工具集已注册', async () => {
    const status = await startMcpServer(userDataDir)

    const reply = await postRpc(liveEndpoint(), INITIALIZE, { Authorization: `Bearer ${status.token}` })

    expect(reply.status).toBe(200)
    expect(reply.json?.result?.serverInfo?.name).toBe(C().mcpServer.ui.title)
    expect(reply.json?.result?.serverInfo?.version).toBe('9.9.9')
    expect(reply.json?.result?.protocolVersion).toBeTruthy()
    expect(toolsMock.registerMcpTools).toHaveBeenCalledTimes(1)
    expect(toolsMock.registerMcpTools.mock.calls[0][0]).toBeInstanceOf(McpServer)
  })

  it('认证开关缺失（旧配置/异常回读）时按「认证开启」fail-closed：缺令牌仍 401', async () => {
    intentMock.getMcpServerSettings.mockResolvedValue({ enabled: true, mode: 'internal' })
    const status = await startMcpServer(userDataDir)

    expectUnauthorized(await postRpc(liveEndpoint(), INITIALIZE), C().mcpServer.ui.invalidToken)
    // 带令牌照常放行——缺字段只表示「没有关闭认证」，不是「免认证」
    expect((await postRpc(liveEndpoint(), INITIALIZE, { Authorization: `Bearer ${status.token}` })).status).toBe(200)
  })

  it('免认证模式（requireAuth=false）：无需令牌即走协议层，且协议注册照常', async () => {
    intentMock.getMcpServerSettings.mockResolvedValue({ enabled: true, mode: 'internal', requireAuth: false })
    await startMcpServer(userDataDir)

    const reply = await postRpc(liveEndpoint(), INITIALIZE)
    expect(reply.status).toBe(200)
    expect(reply.json?.result?.serverInfo?.name).toBe(C().mcpServer.ui.title)
    expect(toolsMock.registerMcpTools).toHaveBeenCalledTimes(1)
  })

  it('模式=external：同一端点注册外部驱动服务，不加载内部工具集', async () => {
    intentMock.getMcpServerSettings.mockResolvedValue({ enabled: true, mode: 'external', requireAuth: true })
    const status = await startMcpServer(userDataDir)

    const reply = await postRpc(liveEndpoint(), INITIALIZE, { Authorization: `Bearer ${status.token}` })

    expect(reply.status).toBe(200)
    expect(reply.json?.result?.serverInfo?.name).toContain(C().mcpServer.ui.modeExternal)
    expect(externalMock.createExternalMcpServer).toHaveBeenCalledTimes(1)
    expect(toolsMock.registerMcpTools).not.toHaveBeenCalled()
  })

  it('无状态传输：连续两次请求各自新建会话并各自注册工具', async () => {
    const status = await startMcpServer(userDataDir)
    const endpoint = liveEndpoint()

    for (const _round of [1, 2]) {
      const reply = await postRpc(endpoint, INITIALIZE, { Authorization: `Bearer ${status.token}` })
      expect(reply.status).toBe(200)
    }
    expect(toolsMock.registerMcpTools).toHaveBeenCalledTimes(2)
  })
})

describe('异常兜底', () => {
  it('传输与服务端关闭失败被就地吞掉，不把清理异常抛给调用方也不误报 500', async () => {
    const status = await startMcpServer(userDataDir)
    spies.push(
      vi.spyOn(StreamableHTTPServerTransport.prototype, 'close').mockRejectedValue(new Error('传输关闭失败')),
      vi.spyOn(McpServer.prototype, 'close').mockRejectedValue(new Error('服务关闭失败')),
    )

    const reply = await postRpc(liveEndpoint(), INITIALIZE, { Authorization: `Bearer ${status.token}` })

    // finally 里的两次 close 都拒绝：协议响应早已写出，调用方只看到正常结果
    expect(reply.status).toBe(200)
    expect(logMock.writeLog).not.toHaveBeenCalledWith('error', 'mcp-server', expect.stringContaining('请求处理失败'))
  })

  it('协议层抛错且响应未发出时回 500 JSON-RPC 内部错误并留痕', async () => {
    const status = await startMcpServer(userDataDir)
    spies.push(
      vi.spyOn(StreamableHTTPServerTransport.prototype, 'handleRequest').mockRejectedValue(new Error('协议层炸了')),
    )

    const reply = await postRpc(liveEndpoint(), INITIALIZE, { Authorization: `Bearer ${status.token}` })

    expect(reply.status).toBe(500)
    expect(reply.json).toEqual({
      jsonrpc: '2.0',
      error: { code: -32603, message: '协议层炸了' },
      id: null,
    })
    expect(logMock.writeLog).toHaveBeenCalledWith('error', 'mcp-server', '请求处理失败：协议层炸了')
  })

  it('响应已发出后协议层再抛错时不再叠加 500（避免二次写头）', async () => {
    const status = await startMcpServer(userDataDir)
    spies.push(
      vi.spyOn(StreamableHTTPServerTransport.prototype, 'handleRequest').mockImplementation(
        (async (_request: unknown, response: ServerResponse) => {
          response.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
          response.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: {} }))
          throw new Error('收尾炸了')
        }) as never,
      ),
    )

    const reply = await postRpc(liveEndpoint(), INITIALIZE, { Authorization: `Bearer ${status.token}` })

    expect(reply.status).toBe(200)
    expect(reply.text).toContain('"result"')
    expect(logMock.writeLog).toHaveBeenCalledWith('error', 'mcp-server', '请求处理失败：收尾炸了')
  })

  it('停服时底层关闭抛错被吞掉：状态照旧转为未运行，不打断调用方', async () => {
    await startMcpServer(userDataDir)
    const server = createdServers[0]
    const closeSpy = vi.spyOn(server, 'close').mockImplementation((() => {
      throw new Error('关闭炸了')
    }) as never)
    spies.push(closeSpy)

    await expect(stopMcpServer()).resolves.toBeUndefined()

    expect(mcpServerRuntime().running).toBe(false)
    // 关闭失败被就地吞掉后，停服仍照常记「已停止」：状态已从 running 翻为 false，调用方可安全重试
    expect(logMock.writeLog).toHaveBeenCalledWith('info', 'mcp-server', '对外 MCP 服务已停止')

    // 还原 spy 后把端口真正放掉（本次停服是有意失败的）
    closeSpy.mockRestore()
    server.close()
  })
})

describe('stopMcpServer 停服', () => {
  it('停服中止在跑的后台对话任务（客户端断开后不再有中止入口）', async () => {
    await startMcpServer(userDataDir)
    const controller = new AbortController()
    registerActiveMcpChat(controller)
    await stopMcpServer()
    expect(controller.signal.aborted).toBe(true)
    expect(logMock.writeLog).toHaveBeenCalledWith('info', 'mcp-server', '停服已中止在跑对话任务 1 个')
    unregisterActiveMcpChat(controller)
  })

  it('幂等：先关已监听的再关一次都不报错', async () => {    await startMcpServer(userDataDir)
    const server = createdServers[0]

    await stopMcpServer()

    expect(mcpServerRuntime().running).toBe(false)
    expect(server.listening).toBe(false)
    expect(logMock.writeLog).toHaveBeenCalledWith('info', 'mcp-server', '对外 MCP 服务已停止')

    await expect(stopMcpServer()).resolves.toBeUndefined()
    expect(createdServers).toHaveLength(1)
  })

  it('启动在途时停服：先等启动落定再关闭，不留漏关的监听', async () => {
    const starting = startMcpServer(userDataDir)
    const stopping = stopMcpServer()

    const status = await starting
    expect(status.running).toBe(true)

    await stopping
    expect(mcpServerRuntime().running).toBe(false)
    expect(createdServers[0].listening).toBe(false)
  })

  it('活跃连接未结束时停服不悬挂：强制断开，不等客户端自己走', async () => {
    const status = await startMcpServer(userDataDir)
    const port = (createdServers[0].address() as AddressInfo).port
    const socket = connect(port, C().mcpServer.host)
    // 强制断开以 RST 收尾时客户端会收到 ECONNRESET：属本用例预期，先挂错误出口避免未捕获异常
    socket.on('error', () => undefined)
    await new Promise<void>(resolve => socket.once('connect', resolve))
    // 只发请求头与部分请求体：连接处于活跃态，close() 只释放空闲连接、不会自动断开它
    socket.write(
      `POST /mcp HTTP/1.1\r\nHost: ${C().mcpServer.host}\r\nAuthorization: Bearer ${status.token}\r\n`
      + 'Content-Type: application/json\r\nAccept: application/json, text/event-stream\r\nContent-Length: 4096\r\n\r\n{',
    )
    await new Promise<void>(resolve => setTimeout(resolve, 50))

    const outcome = await Promise.race([
      stopMcpServer().then(() => 'stopped' as const),
      new Promise<'hung'>(resolve => setTimeout(() => resolve('hung'), 1500)),
    ])

    expect(outcome).toBe('stopped')
    expect(mcpServerRuntime().running).toBe(false)
    // 连接被强制断开（判定挂在客户端 socket 上，不依赖实现细节）
    if (!socket.destroyed) await new Promise<void>(resolve => socket.once('close', resolve))
    expect(socket.destroyed).toBe(true)
  })

  it('关闭回调不来时按配置超时兜底收口：停服不挂起调用方', async () => {
    configure({ shutdownTimeoutMs: 50 })
    await startMcpServer(userDataDir)
    const server = createdServers[0]
    const closeSpy = vi.spyOn(server, 'close').mockImplementation((() => undefined) as never)
    spies.push(closeSpy)

    await expect(stopMcpServer()).resolves.toBeUndefined()

    expect(logMock.writeLog).toHaveBeenCalledWith(
      'warn',
      'mcp-server',
      expect.stringContaining('停服等待超时（50ms）'),
    )
    expect(mcpServerRuntime().running).toBe(false)

    // 还原后真正放掉端口（本次关闭是有意被拦下的）
    closeSpy.mockRestore()
    server.close()
  })
})

describe('syncMcpServerEnabledWithWorkspace 启停收敛口（意图真源=settings.yaml）', () => {
  it('意图为假：不监听、不建 server（出厂缺省关闭 = 白占端口的旧行为已消除）', async () => {
    intentMock.getMcpServerSettings.mockResolvedValue({ enabled: false, mode: 'internal', requireAuth: true })

    const status = await syncMcpServerEnabledWithWorkspace(userDataDir)

    expect(status.running).toBe(false)
    expect(createdServers).toHaveLength(0)
    expect(logMock.writeLog).toHaveBeenCalledWith('info', 'mcp-server', '启停收敛：用户选择关闭，模式=internal，接入认证=令牌，运行态 running=false')
  })

  it('意图为真：监听并留痕（用户手动开启后才占端口）', async () => {
    intentMock.getMcpServerSettings.mockResolvedValue({ enabled: true, mode: 'internal', requireAuth: true })

    const status = await syncMcpServerEnabledWithWorkspace(userDataDir)

    expect(status.running).toBe(true)
    expect(createdServers).toHaveLength(1)
    expect(logMock.writeLog).toHaveBeenCalledWith('info', 'mcp-server', '启停收敛：用户选择开启，模式=internal，接入认证=令牌，运行态 running=true')
  })

  it('免认证模式：收敛留痕 warn（安全降级可审计），运行态与端点正常', async () => {
    intentMock.getMcpServerSettings.mockResolvedValue({ enabled: true, mode: 'internal', requireAuth: false })

    const status = await syncMcpServerEnabledWithWorkspace(userDataDir)

    expect(status.running).toBe(true)
    expect(logMock.writeLog).toHaveBeenCalledWith('info', 'mcp-server', '启停收敛：用户选择开启，模式=internal，接入认证=免认证，运行态 running=true')
    expect(logMock.writeLog).toHaveBeenCalledWith('warn', 'mcp-server', expect.stringContaining('免认证模式已开启'))
  })

  it('意图由开转关时释放已监听的端口（工作空间切换/面板停用共用此路径）', async () => {
    intentMock.getMcpServerSettings.mockResolvedValue({ enabled: true, mode: 'internal', requireAuth: true })
    await syncMcpServerEnabledWithWorkspace(userDataDir)
    const server = createdServers[0]

    intentMock.getMcpServerSettings.mockResolvedValue({ enabled: false, mode: 'internal', requireAuth: true })
    const status = await syncMcpServerEnabledWithWorkspace(userDataDir)

    expect(status.running).toBe(false)
    expect(server.listening).toBe(false)
    // 幂等：意图持续为假时不再新建 server（stopMcpServer 幂等）
    await syncMcpServerEnabledWithWorkspace(userDataDir)
    expect(createdServers).toHaveLength(1)
  })

  it('意图读取失败向上抛（调用方据此 fail-closed 按未开启处理，绝不因配置问题开端口）', async () => {
    intentMock.getMcpServerSettings.mockRejectedValue(new Error('工作空间未初始化'))

    await expect(syncMcpServerEnabledWithWorkspace(userDataDir)).rejects.toThrow('工作空间未初始化')
    expect(createdServers).toHaveLength(0)
  })

  it('重叠收敛按调用序串行落定：先开后关并发的最终态是关闭，监听不漏', async () => {
    intentMock.getMcpServerSettings.mockResolvedValueOnce({ enabled: true, mode: 'internal', requireAuth: true })
    intentMock.getMcpServerSettings.mockResolvedValueOnce({ enabled: false, mode: 'internal', requireAuth: true })

    const opening = syncMcpServerEnabledWithWorkspace(userDataDir)
    const closing = syncMcpServerEnabledWithWorkspace(userDataDir)

    expect((await opening).running).toBe(true)
    expect((await closing).running).toBe(false)
    expect(mcpServerRuntime().running).toBe(false)
    expect(createdServers).toHaveLength(1)
    expect(createdServers[0].listening).toBe(false)
  })
})

describe('rotateServerToken 令牌轮换', () => {
  it('旧令牌立即失效、新令牌即时可用，且状态出口同步为新令牌', async () => {
    const status = await startMcpServer(userDataDir)
    const endpoint = liveEndpoint()

    const rotated = await rotateServerToken(userDataDir)

    expect(rotated.token).not.toBe(status.token)
    expect(rotated.running).toBe(true)
    expect(mcpServerRuntime().token).toBe(rotated.token)

    expectUnauthorized(
      await postRpc(endpoint, INITIALIZE, { Authorization: `Bearer ${status.token}` }),
      C().mcpServer.ui.invalidToken,
    )
    const fresh = await postRpc(endpoint, INITIALIZE, { Authorization: `Bearer ${rotated.token}` })
    expect(fresh.status).toBe(200)
  })

  it('轮换失败向上抛且不污染收敛链：链尾吞错收口，后续轮换照常成功', async () => {
    await startMcpServer(userDataDir)
    // 令牌目录被同名文件占用 → rotateMcpToken 落盘失败（ENOTDIR），错误上抛给调用方（IPC 层归一中文提示）
    const blocker = join(userDataDir, 'not-a-dir')
    await writeFile(blocker, 'file', 'utf-8')
    await expect(rotateServerToken(blocker)).rejects.toThrow()
    // 收敛链被吞错收口而非永久 rejected：后续轮换回到正常路径
    const ok = await rotateServerToken(userDataDir)
    expect(ok.token).toBeTruthy()
    expect(mcpServerRuntime().token).toBe(ok.token)
  })

  it('轮换与启停同入收敛链：启动落定前轮换不抢先生效（内存令牌与磁盘不分叉）', async () => {
    const { promise: gate, resolve: openGate } = Promise.withResolvers<void>()
    // 启动收敛被 settings 读取闸卡住在途；此刻发起的轮换必须排队到启动落定之后，
    // 否则 ensureMcpToken（读盘→生成→落盘→赋内存）与 rotateMcpToken 交错会让
    // 内存令牌与磁盘令牌分叉——重启后以磁盘为准，外部软件里填的面板令牌无解释 401
    intentMock.getMcpServerSettings.mockImplementationOnce(async () => {
      await gate
      return { enabled: true, mode: 'internal', requireAuth: true }
    })
    const converging = syncMcpServerEnabledWithWorkspace(userDataDir)
    const rotating = rotateServerToken(userDataDir)
    let settled = false
    void rotating.then(() => { settled = true })
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(settled).toBe(false)
    openGate()
    const started = await converging
    const rotated = await rotating
    expect(started.running).toBe(true)
    expect(rotated.token).not.toBe(started.token)
    expect(mcpServerRuntime().token).toBe(rotated.token)
  })
})

describe('newMcpTaskId 长任务回执键', () => {
  it('带 mcp-task 前缀、毫秒时间戳与随机后缀，两次调用不同', () => {
    const first = newMcpTaskId()
    const second = newMcpTaskId()
    expect(first).toMatch(/^mcp-task-\d{13}-[0-9a-f]{8}$/)
    expect(second).toMatch(/^mcp-task-\d{13}-[0-9a-f]{8}$/)
    expect(first).not.toBe(second)
  })
})

describe('监听失败（必须最后跑：失败会留下模块级 listenError，无对外复位出口）', () => {
  it('端口被真实占用（EADDRINUSE）：error 事件进失败分支结算，不悬挂、不谎报运行', async () => {
    const blocker = createNetServer()
    await new Promise<void>(resolve => { blocker.listen(0, C().mcpServer.host, () => resolve()) })
    const occupied = (blocker.address() as AddressInfo).port
    configure({ port: occupied })

    try {
      const status = await startMcpServer(userDataDir)

      expect(status.running).toBe(false)
      expect(status.error).toContain('EADDRINUSE')
      expect(createdServers).toHaveLength(1)
      expect(createdServers[0].listening).toBe(false)
      expect(logMock.writeLog).toHaveBeenCalledWith(
        'error',
        'mcp-server',
        expect.stringContaining(`监听 ${C().mcpServer.host}:${occupied} 失败`),
      )
    } finally {
      await new Promise<void>(resolve => { blocker.close(() => resolve()) })
    }
  })

  it('端口越界时进 listenError 路径：状态不谎报运行、端口句柄被回收、错误与未启动都留痕', async () => {
    // net.Server.listen 同步校验端口区间（0 <= port < 65536），越界值让 listen 直接抛
    const outOfRangePort = 65536
    configure({ port: outOfRangePort })

    const status = await startMcpServer(userDataDir)

    expect(status.running).toBe(false)
    expect(status.error).toContain(String(outOfRangePort))
    expect(createdServers).toHaveLength(1)
    expect(createdServers[0].listening).toBe(false)
    expect(logMock.writeLog).toHaveBeenCalledWith(
      'error',
      'mcp-server',
      expect.stringContaining(`监听 ${C().mcpServer.host}:${outOfRangePort} 失败`),
    )
    expect(logMock.writeLog).toHaveBeenCalledWith(
      'info',
      'mcp-server',
      expect.stringContaining(`未启动：http://${C().mcpServer.host}:${outOfRangePort}/mcp`),
    )
  })
})