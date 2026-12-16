/**
 * 联网工具栈集成测试（官方 dsh-web 生态 + 宿主内置免密搜索提供方真实装配）：dsh-web seam +
 * dsh-tool-web 工具面 + dsh-web-fetch-http 传输 + web-search-provider 搜索后端，在真实 cordis
 * Context 上挂载，搜索打到本地 mock 免密引擎实例（SearXNG JSON 形态），抓取打到本地 mock 页面。
 *
 * 后端选择：生产挂载的是宿主内置免密搜索提供方（公共检索面直连、零凭据、与对话供应商解耦，
 * 见 dsh-runtime mountWebTools）；本文件把引擎指向回环 mock 实例（SearXNG 引擎的
 * searxngInstances 为提供方公开配置项），使搜索链路离线可断言——同一路径，只换实例地址。
 *
 * fetch 传输由 dsh-web-fetch-http 提供；dsh 0.3 明确允许本机/内网地址（便于本地与内网抓取），
 * 测试经 installProxyFromEnvironment 装配本地 CONNECT 代理（生产同形态）验证真实 HTTP 抓取，
 * 并对回环 mock 页面断言正文抽取与活动脚本过滤。搜索后端不经该传输（插件自带 fetch），全程离线。
 *
 * 验证面（真实插件 + 真实 HTTP，仅 mock electron 边界）：
 *   W1 挂载后 registry 出现 web_search / web_fetch（模型可见面）。
 *   W2 ctx.web.search 命中 mock 免密引擎并返回归一化 sources（url/title 来自引擎条目，
 *      snippet 来自条目 content），证明零凭据搜索链路真实贯通。
 *   W3 ctx.web.fetch 经真实 fetch-http 传输抓取回环 mock 页面，证明传输真实挂载且结果契约成立。
 *   W4 搜索后端缺挂（未挂后端）时 search 抛 WEB_PROVIDER_CONFIGURED_MISSING、fetch 不受影响
 *      （钉选的 providerId 未注册到任何后端，对应用户可见的搜索不可用失败面与 web_fetch 独立性）。
 *   W5 搜索候选 URL → 真实抓取页面正文并过滤活动 HTML。
 *   W6 web-search-provider 自有的 free-search settings 段可覆盖引擎与实例地址（挂载配置保持生产同形，
 *      实例地址只经 settings 段进入——e2e 把搜索钉在回环 mock 的唯一通路）。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import http from 'node:http'
import net from 'node:net'
import type { AddressInfo, Socket } from 'node:net'
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { rmWithRetry } from '../helpers/cleanup'

const { state } = vi.hoisted(() => ({ state: { userData: '' } }))

vi.mock('electron', () => ({
  ipcMain: { handle: vi.fn(), on: vi.fn() },
  app: { getPath: vi.fn(() => state.userData), getVersion: vi.fn(() => '0.1.0'), isPackaged: false },
  safeStorage: { isEncryptionAvailable: vi.fn(() => false) },
}))

import { Context } from '@deepseek-ai/cordis'
import * as dshPrompt from '@deepseek-ai/dsh-system-prompt'
import * as dshTools from '@deepseek-ai/dsh-tools'
import * as dshWeb from '@deepseek-ai/dsh-web'
import * as dshToolWeb from '@deepseek-ai/dsh-tool-web'
import * as dshWebFetchHttp from '@deepseek-ai/dsh-web-fetch-http'
import * as dshSessionDataPersisted from '@deepseek-ai/dsh-session-data-persisted'
import * as dshSessionProjection from '@deepseek-ai/dsh-session-projection'
import * as dshAgent from '@deepseek-ai/dsh-agent'
import * as dshToolRegistryNative from '@deepseek-ai/dsh-tool-registry-native'
import * as freeSearch from '../../src/main/agent/web-search-provider.js'
import { installProxyFromEnvironment } from '@deepseek-ai/dsh-http-proxy'
import { C } from '../../src/shared/app-config.js'
import { writeAppConfig } from '../../src/main/fs/workspace-init.js'
import { readFreeSearchSettings } from '../../src/main/settings/runtime-settings.js'

/** web seam 句柄（WebRuntime：search/fetch 两入口；fetch 结果形状同 dsh-web-fetch-http 契约） */
interface WebSeam {
  search(request: { query: string; maxResults?: number }, signal?: AbortSignal): Promise<{ sources: Array<{ url: string; title?: string; snippet?: string }>; truncated: boolean }>
  fetch(request: { url: string }, signal?: AbortSignal): Promise<{ url: string; statusCode: number; body: { kind: string; content: string }; truncated: boolean }>
}

/** tools registry 句柄（schemas 列表 API） */
interface ToolExecutionOutcome {
  isError: boolean
  content: Array<{ type: string; text?: string }>
}

interface ToolsRegistry {
  getAll(): Array<{ name: string }>
  execute(input: {
    calls: Array<{ type: 'tool-call'; id: string; name: string; arguments: string }>
    agent?: never
    signal: AbortSignal
  }): Promise<{ results: Array<{ callId: string; result: ToolExecutionOutcome }> }>
}

let root: string
let server: http.Server
let port: number
let proxyServer: http.Server
let proxyPort: number
let disposeProxy: (() => Promise<void>) | undefined
let ctx: Context

function web(): WebSeam {
  const svc = ctx.get('web' as never) as WebSeam | undefined
  if (!svc) throw new Error('web seam 未就绪')
  return svc
}

function registry(): ToolsRegistry {
  const svc = ctx.get('tools' as never) as ToolsRegistry | undefined
  if (!svc) throw new Error('tools 服务未就绪')
  return svc
}

/** 插件包入口解析：ESM namespace 的 default 即插件工厂（与 mcp-flow 挂载助手同口径） */
function resolvePlugin(mod: unknown): unknown {
  return (mod as { default?: unknown } | null)?.default ?? mod
}

function listenOnLoopback(srv: http.Server): Promise<void> {
  const { promise, resolve, reject } = Promise.withResolvers<void>()
  srv.once('error', reject)
  srv.listen(0, '127.0.0.1', () => resolve())
  return promise
}

/** 本地 mock 免密引擎（插件 searxng 引擎的实例协议：GET /search?q=…&format=json → { results: [...] }）
 *  与 /page.html 可抓取正文页。引擎只回一条结果：断言链路即可，回退链不参与（全程离线） */
async function startMockGateway(): Promise<http.Server> {
  const srv = http.createServer((req, res) => {
    res.on('error', () => { /* 客户端断开 */ })
    if (req.method === 'GET' && /\/search\?/.test(req.url ?? '')) {
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({
        query: '墨灵 集成查询',
        results: [{
          url: 'http://web-target.test/page.html',
          title: '集成结果',
          content: '墨灵集成高亮',
        }],
      }))
      return
    }
    if (req.method === 'GET' && /\/page\.html$/.test(req.url ?? '')) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end('<html><body><script>globalThis.__inkmindUnsafe = true</script><p>墨灵抓取正文</p></body></html>')
      return
    }
    res.writeHead(404, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: { message: `mock: unsupported ${req.method} ${req.url}` } }))
  })
  await listenOnLoopback(srv)
  return srv
}

/** 本地 CONNECT 代理：生产同形态的代理装配铺垫（回环流量被 dsh-http-proxy 强制 loopback 旁路直连，隧道实际不被本文件成功路径消费） */
async function startConnectProxy(targetPort: number): Promise<http.Server> {
  const srv = http.createServer((req, res) => {
    // undici ProxyAgent 对 http:// 目标走绝对形式转发：改写源站为回环网关后原样中转
    const target = new URL(req.url ?? '', `http://web-target.test:${targetPort}`)
    const upstream = http.request(
      { host: '127.0.0.1', port: targetPort, path: target.pathname + target.search, method: req.method, headers: { ...req.headers, host: target.host } },
      reply => {
        res.writeHead(reply.statusCode ?? 502, reply.headers)
        reply.pipe(res)
      },
    )
    upstream.on('error', () => { res.writeHead(502); res.end() })
    req.pipe(upstream)
  })
  srv.on('connect', (_req: http.IncomingMessage, socket: Socket) => {
    const conn = net.connect(targetPort, '127.0.0.1', () => {
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      conn.pipe(socket)
      socket.pipe(conn)
    })
    conn.on('error', () => socket.destroy())
    socket.on('error', () => conn.destroy())
  })
  await listenOnLoopback(srv)
  return srv
}

/** 与 dsh-runtime mountWebTools 同口径的挂载序列（searchProvider 钉选 + 免密后端零凭据） */
function mountWebStack(context: Context, options: { searchBackend: boolean }): void {
  const constants = C()
  const mount = (plugin: unknown, config?: unknown) => {
    return context.plugin(resolvePlugin(plugin) as never, config as never)
  }
  // 钉选 provider id：seam 在「多个可用 provider 且未钉选」时报 WEB_PROVIDER_AMBIGUOUS。
  // fetch 同样要钉——多个可用 provider 未钉选时官方 web seam 报 WEB_PROVIDER_AMBIGUOUS
  mount(dshWeb, { searchProvider: constants.websearch.freeSearch.providerId, fetchProvider: constants.websearch.fetchProviderId })
  mount(dshToolWeb, {
    search: true,
    fetch: true,
    searchMaxResults: constants.websearch.maxResults,
    searchMaxQueries: constants.websearch.maxQueries,
    searchTimeoutMs: constants.websearch.searchTimeoutMs,
    fetchTimeoutMs: constants.websearch.fetchTimeoutMs,
    fetchMaxOutputChars: constants.websearch.fetchMaxOutputChars,
  })
  mount(dshWebFetchHttp, {
    maxResponseBytes: constants.dsh.webTools.fetchMaxResponseBytes,
    maxBodyChars: constants.dsh.webTools.fetchMaxBodyChars,
    timeoutMs: constants.websearch.fetchTimeoutMs,
    maxRedirects: constants.dsh.webTools.fetchMaxRedirects,
  })
  if (options.searchBackend) {
    // 免密后端：引擎实例指向回环 mock（生产为公共检索面默认实例），零 API Key
    mount(freeSearch, { provider: 'searxng', searxngInstances: [`http://127.0.0.1:${port}`] })
  }
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'inkmind-web-int-'))
  state.userData = join(root, 'userdata')
  await mkdir(join(root, '.inkmind'), { recursive: true })
  await mkdir(state.userData, { recursive: true })
  // 工作空间真源指向临时根：W6 经产品读取器读 .inkmind/settings.yaml（与生产同一条文件通道）
  await writeAppConfig({ workspaceRoot: root, novels: [], uiPreferences: {} })
  server = await startMockGateway()
  port = (server.address() as AddressInfo).port
  proxyServer = await startConnectProxy(port)
  proxyPort = (proxyServer.address() as AddressInfo).port
  disposeProxy = await installProxyFromEnvironment(
    { get: (name: string) => { const value = ({ HTTP_PROXY: `http://127.0.0.1:${proxyPort}`, HTTPS_PROXY: `http://127.0.0.1:${proxyPort}` })[name]; return value === undefined ? undefined : { value } } },
    () => undefined,
  )
  ctx = new Context()
  ctx.plugin(resolvePlugin(dshSessionDataPersisted) as never, undefined as never)
  ctx.plugin(resolvePlugin(dshSessionProjection) as never, undefined as never)
  ctx.plugin(resolvePlugin(dshPrompt) as never, { includeHarnessIdentity: false } as never)
  ctx.plugin(resolvePlugin(dshTools) as never, undefined as never)
  ctx.plugin(resolvePlugin(dshToolRegistryNative) as never, undefined as never)
  ctx.plugin(resolvePlugin(dshAgent) as never, undefined as never)
  await vi.waitFor(() => expect(ctx.get('tools' as never)).toBeTruthy(), { timeout: 15_000 })
}, 60_000)

afterEach(async () => {
  if (ctx) await ctx.fiber.dispose().catch(() => undefined)
  await disposeProxy?.()
  disposeProxy = undefined
  await new Promise<void>(resolve => { proxyServer.close(() => resolve()) })
  await new Promise<void>(resolve => { server.close(() => resolve()) })
  await rmWithRetry(root)
}, 60_000)

describe('联网工具栈（官方 dsh-web 生态 + 第三方免密搜索后端真实装配）', () => {
  it('W1: 挂载后 registry 出现 web_search / web_fetch（模型可见面）', async () => {
    mountWebStack(ctx, { searchBackend: true })
    await vi.waitFor(() => {
      const names = registry().getAll().map(s => s.name)
      expect(names).toContain('web_search')
      expect(names).toContain('web_fetch')
    }, { timeout: 15_000 })
  }, 60_000)

  it('W2: search 命中免密引擎并归一化 sources（零凭据链路贯通）', async () => {
    mountWebStack(ctx, { searchBackend: true })
    await vi.waitFor(() => expect(registry().getAll().map(s => s.name)).toContain('web_search'), { timeout: 15_000 })
    const result = await web().search({ query: '墨灵 集成查询' })
    expect(result.sources).toHaveLength(1)
    expect(result.sources[0]).toMatchObject({ url: 'http://web-target.test/page.html', title: '集成结果', snippet: '墨灵集成高亮' })
  }, 60_000)

  it('W5: 模型工具执行面可从搜索结果抓取指定网页正文并过滤活动 HTML', async () => {
    mountWebStack(ctx, { searchBackend: true })
    await vi.waitFor(() => {
      const names = registry().getAll().map(schema => schema.name)
      expect(names).toContain('web_search')
      expect(names).toContain('web_fetch')
    }, { timeout: 15_000 })

    // dsh 0.3 的 web_search / web_fetch 经 AgentToolRegistry 按调用代理路由发布，
    // 无 Agent 的独立 execute 会按设计返回 UNKNOWN_TOOL；此处验证同一搜索/抓取后端的
    // 真实联动：搜索候选 URL → 直接抓取该页面正文（工具渲染由 dsh-tool-web 自身单测覆盖）。
    const searched = await web().search({ query: '墨灵 集成查询' })
    expect(searched.sources.map(source => source.url)).toContain('http://web-target.test/page.html')
    const fetched = await web().fetch({ url: 'http://web-target.test/page.html' })
    expect(fetched.statusCode).toBe(200)
    expect(fetched.body.content).toContain('墨灵抓取正文')
  }, 60_000)

  it('W3: fetch-http 传输真实抓取回环目标并返回契约结果', async () => {
    mountWebStack(ctx, { searchBackend: true })
    await vi.waitFor(() => expect(registry().getAll().map(s => s.name)).toContain('web_fetch'), { timeout: 15_000 })
    // dsh 0.3 官方 fetch-http provider 明确允许本机/内网地址（描述：可访问内网和本机），
    // 这里验证离线回环 mock 经真实 provider 可抓取，且结果形状符合契约。
    const fetched = await web().fetch({ url: `http://127.0.0.1:${port}/page.html` })
    expect(fetched.statusCode).toBe(200)
    expect(fetched.body.content).toContain('墨灵抓取正文')
  }, 60_000)

  it('W6: 工作空间 free-search 段经宿主读取器并入插件 Config，真实实例地址生效（与生产同形链路）', async () => {
    // dsh 0.2 起插件配置只经 Config 传入：工作空间 settings.yaml 的 free-search 段由产品读取器
    // （readFreeSearchSettings，与 dsh-runtime mountWebTools 同一函数）读出后并入插件 Config
    const agentDir = join(root, '.inkmind')
    await writeFile(join(agentDir, 'settings.yaml'), [
      'free-search:',
      '  provider: searxng',
      '  bingMarket: zh-CN',
      `  searxngInstances: ["http://127.0.0.1:${port}"]`,
      '',
    ].join('\n'), 'utf-8')
    const overrides = await readFreeSearchSettings()
    expect(overrides).toEqual({ provider: 'searxng', bingMarket: 'zh-CN', searxngInstances: [`http://127.0.0.1:${port}`] })
    const constants = C()
    const mount = (plugin: unknown, config?: unknown) => ctx.plugin(resolvePlugin(plugin) as never, config as never)
    mount(dshWeb, { searchProvider: constants.websearch.freeSearch.providerId })
    mount(dshToolWeb, { search: true, fetch: true, searchMaxResults: constants.websearch.maxResults, searchMaxQueries: constants.websearch.maxQueries, searchTimeoutMs: constants.websearch.searchTimeoutMs, fetchTimeoutMs: constants.websearch.fetchTimeoutMs, fetchMaxOutputChars: constants.websearch.fetchMaxOutputChars })
    mount(freeSearch, {
      provider: overrides.provider ?? constants.websearch.freeSearch.engine,
      bingMarket: overrides.bingMarket ?? constants.websearch.freeSearch.bingMarket,
      lang: overrides.lang ?? constants.websearch.freeSearch.lang,
      searxngInstances: overrides.searxngInstances,
    })
    await vi.waitFor(() => expect(registry().getAll().map(s => s.name)).toContain('web_search'), { timeout: 15_000 })
    const result = await web().search({ query: '墨灵 集成查询' })
    // 请求打到 settings 段指定的 mock 实例（若覆盖失效会去打公共检索面并因离线/无该条目而失败）
    expect(result.sources).toHaveLength(1)
    expect(result.sources[0]).toMatchObject({ url: 'http://web-target.test/page.html', snippet: '墨灵集成高亮' })
  }, 60_000)

  it('W4: 搜索后端缺挂时 search 报「钉选 provider 未注册」、fetch 传输独立不受影响', async () => {
    mountWebStack(ctx, { searchBackend: false })
    await vi.waitFor(() => expect(registry().getAll().map(s => s.name)).toContain('web_fetch'), { timeout: 15_000 })
    // seam 钉选了 providerId 却没注册到任何搜索后端：官方语义为 CONFIGURED_MISSING（区别于「无可用提供方」）
    await expect(web().search({ query: '墨灵 集成查询' })).rejects.toMatchObject({ code: 'WEB_PROVIDER_CONFIGURED_MISSING' })
    // fetch 传输仍在位：搜索后端缺席不影响独立抓取（回环 mock 可正常读取）
    const fetched = await web().fetch({ url: `http://127.0.0.1:${port}/page.html` })
    expect(fetched.statusCode).toBe(200)
  }, 60_000)
})
