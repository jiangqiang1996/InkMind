// 对外 MCP 服务端：让外部 AI 软件按官方 MCP 协议调用墨灵能力（小说清单、文件读写、
// 与项目内任意代理对话、章节与导入、版本历史与治理能力）。
//
// 实现纪律：
// - 协议与传输全部走官方 @modelcontextprotocol/sdk（Streamable HTTP + McpServer 工具注册），
//   不自造 JSON-RPC 形态，也不自研会话管理。
// - 接入面三道门：仅回环监听（host 出厂 127.0.0.1）、Bearer 令牌比对（可在设置面板显式关闭，
//   出厂开启）、授权校验；任一不过即拒绝，绝不静默降级为匿名可用。
// - 能力一律转调既有模块（workspace-tools/capabilities 单一清单及其底层 novel-ops / agent-write /
//   version-repository / import / governance 实现），本文件不另立一套写入或版本口径。
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { C } from '../../shared/app-config.js'
import { writeLog } from '../logger.js'
import { describeError } from '../../shared/error-text.js'
import { resolveAppVersion } from '../app-version.js'
import { getMcpServerSettings } from '../settings/runtime-settings.js'
import { ensureMcpToken, rotateMcpToken } from './token.js'
import { abortAllActiveMcpChats } from './active-chats.js'

let httpServer: ReturnType<typeof createServer> | null = null
let currentToken: string | null = null
let listenError = ''
/** 启动单飞：并发调用共享同一次启动（缓存 in-flight Promise，与 waitForEcosystemCatalogReady 同款做法），
 *  杜绝两份调用都在 await 让出后通过 httpServer 检查、各建一台 server 互抢端口。 */
let startInFlight: Promise<McpServerRuntime> | null = null
/** 启停收敛串行链：重叠收敛按调用序逐次落定，后一次读意图必然在先一次完成之后（最后一次调用为最终态）。 */
let convergeChain: Promise<unknown> = Promise.resolve()

/** 服务运行实况（纯运行态）。用户启停意图来自 settings.yaml、授权阻断原因来自授权守卫，
 *  两者都由 IPC 出口合成进共享契约 McpServerStatus——本结构不携带它们的占位值。 */
interface McpServerRuntime {
  /** 是否正在监听 */
  running: boolean
  /** 生效端口（未监听时为配置端口） */
  port: number
  /** 服务地址（MCP 客户端填入的 URL） */
  endpoint: string
  /** 接入令牌明文（仅设置面板读取，展示给用户填入外部软件） */
  token: string
  /** 监听失败原因（空 = 无失败） */
  error: string
}

function endpointOf(port: number): string {
  const { host } = C().mcpServer
  return `http://${host}:${port}/mcp`
}

/** 单会话传输 + 无状态模式：每次请求建会话、用完即关（外部客户端自行管理会话 ID） */
function buildTransport(): StreamableHTTPServerTransport {
  return new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  })
}

function unauthorized(response: ServerResponse, reason: string): void {
  response.writeHead(401, { 'content-type': 'application/json; charset=utf-8' })
  response.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32001, message: reason }, id: null }))
}

/** Bearer 令牌比对（定长比较避免时序侧信道；缺失/不匹配一律 401） */
function tokenMatches(header: string | undefined): boolean {
  if (!currentToken) return false
  const raw = header?.startsWith('Bearer ') ? header.slice(7).trim() : ''
  if (raw.length !== currentToken.length) return false
  let diff = 0
  for (let i = 0; i < raw.length; i++) diff |= raw.charCodeAt(i) ^ currentToken.charCodeAt(i)
  return diff === 0
}

async function handleRequest(request: IncomingMessage, response: ServerResponse): Promise<void> {
  // 门顺序：令牌 → 会话
  // 模式与认证开关同段（settings.yaml）。requireAuth 只有显式 false 才跳过令牌比对（缺字段/
  // 形状异常一律按「认证开启」fail-closed）；免认证仍只监听回环，且授权门禁照旧。
  const settings = await getMcpServerSettings()
  const requireAuth = settings.requireAuth !== false
  if (requireAuth && !tokenMatches(request.headers.authorization)) {
    unauthorized(response, C().mcpServer.ui.invalidToken)
    return
  }
  // 模式是用户设置（settings.yaml）；同一端点按模式注册不同工具面。
  // 内部模式保留现有工具集；外部模式不加载 capabilities.ts（避免把模型相关模块拉进外部请求）。
  const { mode } = settings
  let server: McpServer
  if (mode === 'external') {
    const { createExternalMcpServer } = await import('./external/index.js')
    server = await createExternalMcpServer(`${C().mcpServer.ui.title}（${C().mcpServer.ui.modeExternal}）`, resolveAppVersion())
  } else {
    server = new McpServer({ name: C().mcpServer.ui.title, version: resolveAppVersion() })
    // 动态 import：注册层与能力清单同源，二者互相引用（注册层 → 清单 → 本模块的 taskId 生成器），
    // 静态引入会绕成环；动态 import 把环限制在首次请求时刻。
    const { registerMcpTools } = await import('./tools.js')
    registerMcpTools(server)
  }
  const transport = buildTransport()
  try {
    // connect 也进 try：握手失败同样要关掉 transport/server，否则每次失败泄漏一套会话对象
    await server.connect(transport)
    // 第三参为「预解析请求体」，本服务无 express 中间件 → 传 undefined，由官方 transport 自行读流
    await transport.handleRequest(request, response)
  } finally {
    await transport.close().catch(() => undefined)
    await server.close().catch(() => undefined)
  }
}

/** 启动（幂等：已在运行则只刷新令牌）。返回运行状态。
 *  「能不能起」不由本模块裁决：启停意图的唯一真源是用户在设置面板的开关
 *  （落工作空间 settings.yaml，见 runtime-settings 的 getMcpServerEnabled），
 *  启动路径与 SET_ENABLED 入口各自读它再决定是否调用本函数。 */
export async function startMcpServer(userDataDir: string): Promise<McpServerRuntime> {
  if (httpServer) {
    // 已在监听：只刷新令牌（令牌文件未变时外部软件无需重填）
    currentToken = await ensureMcpToken(userDataDir)
    return mcpServerRuntime()
  }
  if (!startInFlight) {
    startInFlight = startMcpServerOnce(userDataDir).finally(() => { startInFlight = null })
  }
  return startInFlight
}

/** 单次启动体：等令牌 → 建监听 → 折叠成败。'listening' 与 'error' 双结算：
 *  端口被占用（EADDRINUSE）等异步失败经 error 事件进失败分支，绝不悬挂。 */
async function startMcpServerOnce(userDataDir: string): Promise<McpServerRuntime> {
  const config = C().mcpServer
  currentToken = await ensureMcpToken(userDataDir)
  listenError = ''
  const server = createServer((request, response) => {
    void handleRequest(request, response).catch(error => {
      const reason = describeError(error)
      writeLog('error', 'mcp-server', `请求处理失败：${reason}`)
      if (!response.headersSent) {
        response.writeHead(500, { 'content-type': 'application/json; charset=utf-8' })
        response.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32603, message: reason }, id: null }))
      }
    })
  })
  // SSE 长连接：Streamable HTTP 的 GET 流与通知投递需要长驻，超时取配置项再放宽
  server.requestTimeout = 0
  server.headersTimeout = 0
  server.keepAliveTimeout = 0
  try {
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error): void => reject(error)
      server.once('error', onError)
      server.listen(config.port, config.host, () => {
        server.off('error', onError)
        resolve()
      })
    })
    // 监听成功后保留错误出口：运行期错误只留痕，不再演变为主进程未捕获异常
    server.on('error', error => writeLog('error', 'mcp-server', `服务运行错误：${describeError(error)}`))
  } catch (error) {
    listenError = describeError(error)
    writeLog('error', 'mcp-server', `监听 ${config.host}:${config.port} 失败：${listenError}`)
    server.close()
  }
  httpServer = listenError ? null : server
  writeLog('info', 'mcp-server', `对外 MCP 服务已${httpServer ? '启动' : '未启动'}：${endpointOf(config.port)}`)
  return mcpServerRuntime()
}

/** 停服（幂等）。启动在途时先等它落定（成败都不把启动异常抛给停服调用方）：
 *  否则「读到空句柄直接返回、启动稍后完成」会把监听漏在外面。 */
export async function stopMcpServer(): Promise<void> {
  const pending = startInFlight
  if (pending) await Promise.allSettled([pending])
  // 服务关闭后客户端已无法 chat_abort：先中止在跑对话，避免后台任务继续烧 token 并写文件
  const abortedChats = abortAllActiveMcpChats()
  if (abortedChats > 0) writeLog('info', 'mcp-server', `停服已中止在跑对话任务 ${abortedChats} 个`)
  const server = httpServer
  httpServer = null
  if (!server) return
  await closeServer(server)
  writeLog('info', 'mcp-server', '对外 MCP 服务已停止')
}

/** 关闭监听句柄：close 只自动释放空闲连接，SSE/keep-alive 活跃连接会让 close 回调永不触发，
 *  故立即强制断开全部连接，并以配置超时兜底保证设置面板与退出流程都不被挂起。 */
async function closeServer(server: ReturnType<typeof createServer>): Promise<void> {
  const timeoutMs = C().mcpServer.shutdownTimeoutMs
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await new Promise<void>(resolve => {
      timer = setTimeout(() => {
        writeLog('warn', 'mcp-server', `停服等待超时（${timeoutMs}ms）：强制断开剩余连接`)
        server.closeAllConnections()
        resolve()
      }, timeoutMs)
      server.once('close', () => resolve())
      server.close()
      // close() 只自动释放空闲连接：立即强制断开活跃连接（SSE 流、未完成的请求），不等客户端自己走
      server.closeAllConnections()
    })
  } catch (error) {
    writeLog('warn', 'mcp-server', `停服关闭异常：${describeError(error)}`)
  } finally {
    if (timer) clearTimeout(timer)
  }
}

/** 运行实况（设置面板经 IPC 出口读取；令牌明文仅此出口） */
export function mcpServerRuntime(): McpServerRuntime {
  const config = C().mcpServer
  return {
    running: httpServer !== null,
    port: config.port,
    endpoint: endpointOf(config.port),
    token: currentToken ?? '',
    error: listenError,
  }
}

/**
 * 按用户启停意图收敛服务运行态（单一收敛口，幂等）：意图为真则启动，为假则停服释放端口。
 *
 * 启停意图的真源是工作空间 settings.yaml（用户在设置面板的开关，出厂缺省关闭），
 * 读侧见 runtime-settings.getMcpServerSettings。三个调用方共用本函数，不再各写一份判断：
 * ①应用启动（未开启过就不监听端口）；②工作空间迁移完成（新根的意图说了算）；
 * ③设置面板开关（先落盘意图再收敛，意图为真但端口没起来时也记住选择，下次启动重试）。
 * 模式不参与启停：监听中切换模式只影响下一次请求注册哪套工具，不需要重启端口。
 */
export function syncMcpServerEnabledWithWorkspace(userDataDir: string): Promise<McpServerRuntime> {
  const run = async (): Promise<McpServerRuntime> => {
    const { enabled, mode, requireAuth } = await getMcpServerSettings()
    const status = enabled ? await startMcpServer(userDataDir) : await stopMcpServerAndStatus()
    writeLog('info', 'mcp-server', `启停收敛：用户选择${enabled ? '开启' : '关闭'}，模式=${mode}，接入认证=${requireAuth !== false ? '令牌' : '免认证'}，运行态 running=${status.running}`)
    // 免认证是可审计的安全降级：每次收敛到该状态都留一条 warn（仍只监听回环 + 授权门禁）
    if (enabled && requireAuth === false) {
      writeLog('warn', 'mcp-server', `免认证模式已开启：本机任意程序无需令牌即可调用 ${endpointOf(C().mcpServer.port)}`)
    }
    return status
  }
  // 串行化：重叠收敛绝不交错，后一次读意图必然发生在先一次落定之后（最后一次调用为最终态）
  const next = convergeChain.then(run, run)
  convergeChain = next.catch(() => undefined)
  return next
}

/** 停服并回读状态（收敛口的关闭分支；stopMcpServer 本身幂等且只在确有监听时留痕） */
async function stopMcpServerAndStatus(): Promise<McpServerRuntime> {
  await stopMcpServer()
  return mcpServerRuntime()
}

/** 令牌轮换（旧令牌立即失效；运行中即时生效，下一次请求即用新令牌比对）。
 *  轮换与启停同入收敛链：ensureMcpToken（读盘→缺失即生成落盘）与 rotateMcpToken（生成→落盘）
 *  无共享串行化时，并发「启用服务」与「轮换」会让内存令牌与磁盘令牌分叉——运行期比对内存值
 *  相安无事，重启后 ensureMcpToken 以磁盘为准，外部软件里填的面板令牌无解释地 401。 */
export function rotateServerToken(userDataDir: string): Promise<McpServerRuntime> {
  const next = convergeChain.then(async () => {
    currentToken = await rotateMcpToken(userDataDir)
    return mcpServerRuntime()
  })
  convergeChain = next.catch(() => undefined)
  return next
}
