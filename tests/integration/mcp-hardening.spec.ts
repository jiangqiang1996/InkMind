/**
 * 统一 MCP 服务 hardening 测试（协议错误面 / HTTP 边界 / 路径安全矩阵 /
 * 文本与二进制保真 / 行切片边界 / 并发隔离 / 认证位级比对）。
 *
 * 与 mcp-server.spec.ts 的分工：
 *   mcp-server.spec.ts 验「63 个工具都能按 MCP 真执行」与绝对路径纪律；
 *   本文件专攻异常输入、护栏、字节保真与并发下的稳定性——外部 AI 工具没有任何本地文件权限时，
 *   这些边界决定它能否安全、可预期地完全操作工作空间。
 *
 * 边界：electron / 工作空间根为外部边界（mock），协议层、传输层与工具实现全部真实。
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import { mkdtemp, mkdir, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'

const electronState = vi.hoisted(() => ({ userDataDir: '' }))
vi.mock('electron', () => ({
  safeStorage: { isEncryptionAvailable: vi.fn(() => false) },
  app: { getPath: () => electronState.userDataDir },
}))

const workspaceState = vi.hoisted(() => ({ root: '' }))
vi.mock('../../src/main/fs/workspace-init', () => ({
  getWorkspaceRoot: async () => (workspaceState.root ? workspaceState.root : null),
  getAppConfigPath: () => `${workspaceState.root}/.inkmind/app.json`,
}))

const { Client } = await import('@modelcontextprotocol/sdk/client/index.js')
const { StreamableHTTPClientTransport } = await import('@modelcontextprotocol/sdk/client/streamableHttp.js')
const { startMcpServer, stopMcpServer } = await import('../../src/main/mcp-server/index.js')
const { stopPluginWatch } = await import('../../src/main/agent/plugin-loader.js')
const { C, setAppConstants } = await import('../../src/shared/app-config.js')

let userDataDir: string
let root: string
let baseUrl: string
let token: string
const previousDshHome = process.env.DSH_HOME

async function findFreePort(): Promise<number> {
  return new Promise<number>((resolvePort, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = typeof address === 'object' && address ? address.port : 0
      server.close(() => resolvePort(port))
    })
  })
}

interface ToolReply {
  content?: Array<{ type: string; text?: string }>
  toolResult?: Array<{ type: string; text?: string }>
  isError?: boolean
}

function toolText(result: ToolReply): string {
  return (result.content ?? result.toolResult)?.[0]?.text ?? ''
}

function toolJson<T>(result: ToolReply): T {
  return JSON.parse(toolText(result)) as T
}

async function connect(): Promise<InstanceType<typeof Client>> {
  const client = new Client({ name: 'inkmind-hardening-client', version: '1.0.0' })
  const transport = new StreamableHTTPClientTransport(new URL(baseUrl), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  })
  await client.connect(transport)
  return client
}

async function call(client: InstanceType<typeof Client>, name: string, args: Record<string, unknown> = {}): Promise<ToolReply> {
  return await client.callTool({ name, arguments: args }) as ToolReply
}

/** 原始 JSON-RPC POST（用于绕开 SDK 校验，直击协议错误面） */
async function rawRpc(body: string | object, headers: Record<string, string> = {}): Promise<Response> {
  return fetch(baseUrl, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      Authorization: `Bearer ${token}`,
      ...headers,
    },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  })
}

/** 路径是否位于工作空间内（含工作空间根本身） */
function insideWorkspace(abs: string): boolean {
  const rel = relative(resolve(root), resolve(abs))
  return rel === '' || (!rel.startsWith('..' + sep) && rel !== '..' && !isAbsolute(rel))
}

beforeAll(async () => {
  userDataDir = await mkdtemp(join(tmpdir(), 'inkmind-mcp-hard-userdata-'))
  electronState.userDataDir = userDataDir
  process.env.DSH_HOME = await mkdtemp(join(tmpdir(), 'inkmind-mcp-hard-dsh-'))
  root = await mkdtemp(join(tmpdir(), 'inkmind-mcp-hard-ws-'))
  await mkdir(join(root, '.inkmind', 'agents'), { recursive: true })
  await mkdir(join(root, '.inkmind', 'skills'), { recursive: true })
  await writeFile(join(root, '.inkmind', 'app.json'), '{"novels":[]}', 'utf-8')
  workspaceState.root = root
  for (let attempt = 0; attempt < 5; attempt++) {
    const port = await findFreePort()
    setAppConstants({ ...C(), mcpServer: { ...C().mcpServer, port } })
    const result = await startMcpServer(userDataDir)
    if (result.running) {
      baseUrl = result.endpoint
      token = result.token
      return
    }
    await stopMcpServer()
  }
  throw new Error('无法启动 MCP 测试服务')
}, 120000)

afterAll(async () => {
  await stopMcpServer()
  stopPluginWatch()
  if (previousDshHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = previousDshHome
})

describe('统一 MCP 服务边界与稳定性', () => {
  it('H1 协议错误面：非法 JSON / 未知 method / 未知工具 / 缺必填参数均返回结构化错误且服务不中毒', async () => {
    const badJson = await rawRpc('{not-json')
    expect(badJson.status).toBeGreaterThanOrEqual(400)

    const unknownMethod = await rawRpc({
      jsonrpc: '2.0', id: 7, method: 'nonexistent/method', params: {},
    })
    expect(unknownMethod.status).toBe(200)
    const methodBody = await unknownMethod.json() as { error?: { code: number } }
    expect(methodBody.error?.code).toBe(-32601)

    const client = await connect()
    // 内置模型/对话工具不存在：调用必须返回 isError，且不能静默成功
    const forbidden = await call(client, 'chat', { message: 'hi' })
    expect(forbidden.isError).toBe(true)
    // 缺必填参数：工具层明确报错，不抛未捕获异常
    const missing = await call(client, 'write_file', {})
    expect(missing.isError).toBe(true)
    expect(toolText(missing)).toContain('path')
    const badType = await call(client, 'write_file', { path: 123, content: 'x' })
    expect(badType.isError).toBe(true)
    // 服务仍健康
    expect((await client.listTools()).tools.length).toBeGreaterThan(60)
    await client.close()
  }, 60000)

  it('H2 HTTP 方法 / 内容类型边界：GET/PUT 与错误 content-type 被拒绝，不影响后续 POST', async () => {
    const get = await fetch(baseUrl, { headers: { Authorization: `Bearer ${token}` } })
    expect([400, 405, 406]).toContain(get.status)
    const put = await fetch(baseUrl, { method: 'PUT', headers: { Authorization: `Bearer ${token}` }, body: '{}' })
    expect([400, 405]).toContain(put.status)
    const wrongType = await rawRpc({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, { 'content-type': 'text/plain' })
    expect([400, 415]).toContain(wrongType.status)
    const ok = await rawRpc({ jsonrpc: '2.0', id: 2, method: 'tools/list' })
    expect(ok.status).toBe(200)
  }, 30000)

  it('H3 路径安全矩阵：穿越 / 越界 / 根目录 / .inkmind 写入 / NUL 字符 / junction 越界全部拒绝', async () => {
    const client = await connect()
    const outside = join(tmpdir(), `inkmind-hard-outside-${Date.now()}.txt`)
    const dangerous: Array<{ name: string; args: Record<string, unknown>; expect: string }> = [
      { name: 'read_file', args: { path: '../../outside.txt' }, expect: '' },
      { name: 'read_file', args: { path: outside }, expect: '' },
      { name: 'write_file', args: { path: outside, content: 'escape' }, expect: '' },
      { name: 'write_file', args: { path: root, content: 'root' }, expect: '路径越界' },
      { name: 'delete_path', args: { path: root, recursive: true }, expect: '路径越界' },
      { name: 'create_directory', args: { path: join(root, '.inkmind', 'evil') }, expect: '.inkmind' },
      { name: 'write_file', args: { path: join(root, '.inkmind', 'app.json'), content: '{}' }, expect: '.inkmind' },
      { name: 'delete_path', args: { path: join(root, '.inkmind', 'app.json') }, expect: '.inkmind' },
      { name: 'move_path', args: { from: join(root, '.inkmind', 'app.json'), to: join(root, 'moved.json') }, expect: '.inkmind' },
      { name: 'move_path', args: { from: join(root, '.inkmind', 'app.json'), to: join(root, '.inkmind', 'moved.json') }, expect: '.inkmind' },
      { name: 'copy_path', args: { from: join(root, '.inkmind', 'app.json'), to: join(root, '.inkmind', 'copy.json') }, expect: '.inkmind' },
      { name: 'read_file', args: { path: join(root, 'bad\0name.txt') }, expect: '非法字符' },
      { name: 'stat_path', args: { path: '' }, expect: '不能为空' },
      { name: 'list_directory', args: { path: outside }, expect: '' },
    ]
    for (const item of dangerous) {
      const reply = await call(client, item.name, item.args)
      expect(reply.isError, `${item.name} ${JSON.stringify(item.args)} 必须被拒绝`).toBe(true)
      if (item.expect) expect(toolText(reply)).toContain(item.expect)
    }
    // .inkmind 允许读出到工作空间（「任何文件可读」），但不能改动配置树 itself
    const readOut = await call(client, 'copy_path', { from: join(root, '.inkmind', 'app.json'), to: join(root, 'config-copy.json') })
    expect(readOut.isError).not.toBe(true)
    expect(toolJson<{ fromAbsPath: string; toAbsPath: string }>(readOut).fromAbsPath).toBe(join(root, '.inkmind', 'app.json'))

    // junction 越界：工作空间内的链接指向外部目录，逐段规范化检查必须拦下
    const linkPath = join(root, 'escape-link')
    const outsideDir = await mkdtemp(join(tmpdir(), 'inkmind-hard-outside-dir-'))
    await writeFile(join(outsideDir, 'secret.txt'), 'TOP_SECRET', 'utf-8')
    try {
      await symlink(outsideDir, linkPath, 'junction')
    } catch {
      // 个别宿主禁用链接创建：不把环境限制当产品缺陷
      await client.close()
      return
    }
    const viaLink = await call(client, 'list_directory', { path: linkPath })
    expect(viaLink.isError).toBe(true)
    const viaNested = await call(client, 'read_file', { path: join(linkPath, 'secret.txt') })
    expect(viaNested.isError).toBe(true)
    await client.close()
  }, 90000)

  it('H3b 工作空间根完整绝对路径显式传入：stat_path / list_directory / search_files 与缺省等价', async () => {
    const client = await connect()
    const dir = join(root, 'hard-root')
    await call(client, 'write_file', { path: join(dir, 'needle.txt'), content: 'ROOT_SEARCH_NEEDLE\n' })
    const stat = toolJson<{ absPath: string; isDirectory: boolean }>(await call(client, 'stat_path', { path: root }))
    expect(stat).toMatchObject({ absPath: root, isDirectory: true })
    const list = toolJson<{ absPath: string; entries: Array<{ absPath: string }> }>(
      await call(client, 'list_directory', { path: root, recursive: true }),
    )
    expect(list.absPath).toBe(root)
    expect(list.entries.some(entry => entry.absPath === join(dir, 'needle.txt'))).toBe(true)
    const explicit = toolJson<{ absPath: string; hits: Array<{ absPath: string }> }>(
      await call(client, 'search_files', { path: root, query: 'ROOT_SEARCH_NEEDLE', includeContent: true }),
    )
    const implicit = toolJson<{ absPath: string; hits: Array<{ absPath: string }> }>(
      await call(client, 'search_files', { query: 'ROOT_SEARCH_NEEDLE', includeContent: true }),
    )
    expect(explicit.absPath).toBe(root)
    expect(explicit.hits.map(hit => hit.absPath)).toEqual(implicit.hits.map(hit => hit.absPath))
    expect(explicit.hits.some(hit => hit.absPath === join(dir, 'needle.txt'))).toBe(true)
    await client.close()
  }, 60000)

  it('H4 文本与二进制保真：中文/emoji、CRLF、尾随空白、append 与 24KB base64 往返字节一致', async () => {
    const client = await connect()
    const dir = join(root, 'hard-encoding')
    await call(client, 'create_directory', { path: dir })

    const text = '墨灵 MCP\r\n  缩进与尾随空格   \r\n中文·emoji 🖋️📚\n\n'
    const textPath = join(dir, 'utf8.txt')
    const w1 = toolJson<{ absPath: string; bytes: number }>(await call(client, 'write_file', { path: textPath, content: text }))
    expect(w1.absPath).toBe(textPath)
    expect(w1.bytes).toBe(Buffer.byteLength(text, 'utf-8'))
    // UTF-8 行读会规范化 CRLF，但内容、缩进、尾随空白与 emoji 必须完整保留
    const r1 = toolJson<{ content: string; totalLines: number }>(await call(client, 'read_file', { path: textPath }))
    expect(r1.content).toBe(text.replace(/\r\n/g, '\n'))
    expect(r1.totalLines).toBe(5)

    // base64 原样保留 CRLF 与所有字节
    const base64Text = Buffer.from(text, 'utf-8').toString('base64')
    const b64Path = join(dir, 'exact.dat')
    await call(client, 'write_file', { path: b64Path, content: base64Text, encoding: 'base64' })
    const b64Read = toolJson<{ content: string }>(await call(client, 'read_file', { path: b64Path, encoding: 'base64' }))
    expect(Buffer.from(b64Read.content, 'base64').toString('utf-8')).toBe(text)

    // append 不清空原内容，不吞尾随换行
    await call(client, 'write_file', { path: textPath, content: '追加行\n', append: true })
    const appended = toolJson<{ content: string }>(await call(client, 'read_file', { path: textPath }))
    expect(appended.content).toBe(text.replace(/\r\n/g, '\n') + '追加行\n')

    // 24KB 二进制（含 0x00 与 0xFF）在输出字符预算内完整往返
    const buffer = Buffer.alloc(24 * 1024)
    for (let i = 0; i < buffer.length; i++) buffer[i] = (i * 31 + 7) & 0xff
    const binPath = join(dir, 'large.bin')
    const binWrite = toolJson<{ bytes: number }>(await call(client, 'write_file', {
      path: binPath, content: buffer.toString('base64'), encoding: 'base64',
    }))
    expect(binWrite.bytes).toBe(buffer.length)
    const binRead = toolJson<{ content: string; bytes: number; truncated: boolean }>(
      await call(client, 'read_file', { path: binPath, encoding: 'base64' }),
    )
    expect(binRead.truncated).toBe(false)
    expect(Buffer.from(binRead.content, 'base64').equals(buffer)).toBe(true)

    // maxBytes 小于文件体积时给出明确错误，且提示分段读取
    const tooSmall = await call(client, 'read_file', { path: binPath, maxBytes: 1024 })
    expect(tooSmall.isError).toBe(true)
    expect(toolText(tooSmall)).toContain('分段读取')
    await client.close()
  }, 90000)

  it('H4b 超输出预算回执仍为合法 JSON：绝不硬切字符串，绝对路径字段保持完整', async () => {
    const client = await connect()
    const dir = join(root, 'hard-budget')
    const file = join(dir, 'huge.bin')
    const buffer = Buffer.alloc(100 * 1024)
    for (let i = 0; i < buffer.length; i++) buffer[i] = (i * 17 + 3) & 0xff
    await call(client, 'write_file', { path: file, content: buffer.toString('base64'), encoding: 'base64' })
    const reply = await call(client, 'read_file', { path: file, encoding: 'base64' })
    expect(reply.isError).not.toBe(true)
    // 关键回归：超大回执必须是可 JSON.parse 的完整结构，不能是半截 JSON
    const parsed = toolJson<{ absPath: string; truncated: boolean; bytes: number }>(reply)
    expect(parsed.absPath).toBe(file)
    expect(parsed.truncated).toBe(true)
    expect(parsed.bytes).toBe(buffer.length)
    expect(toolText(reply).length).toBeLessThanOrEqual(C().mcpServer.external.maxOutputChars)
    await client.close()
  }, 90000)

  it('H5 行切片边界：空文件、startLine 越界、lineCount 越界与 truncated 标志', async () => {
    const client = await connect()
    const dir = join(root, 'hard-lines')
    const empty = join(dir, 'empty.txt')
    await call(client, 'write_file', { path: empty, content: '' })
    const emptyRead = toolJson<{ totalLines: number; content: string; truncated: boolean }>(
      await call(client, 'read_file', { path: empty }),
    )
    expect(emptyRead).toMatchObject({ totalLines: 0, content: '', truncated: false })

    const file = join(dir, 'five.txt')
    await call(client, 'write_file', { path: file, content: '1\n2\n3\n4\n5' })
    const beyond = toolJson<{ content: string; truncated: boolean; endLine: number }>(
      await call(client, 'read_file', { path: file, startLine: 99, lineCount: 5 }),
    )
    expect(beyond).toMatchObject({ content: '', truncated: false, endLine: 5 })
    const partial = toolJson<{ content: string; truncated: boolean; startLine: number; endLine: number }>(
      await call(client, 'read_file', { path: file, startLine: 3, lineCount: 50 }),
    )
    expect(partial).toMatchObject({ content: '3\n4\n5', startLine: 3, endLine: 5, truncated: false })
    const cut = toolJson<{ content: string; truncated: boolean }>(
      await call(client, 'read_file', { path: file, startLine: 1, lineCount: 2 }),
    )
    expect(cut).toMatchObject({ content: '1\n2', truncated: true })
    const badRange = await call(client, 'read_file', { path: file, startLine: 0 })
    expect(badRange.isError).toBe(true)
    await client.close()
  }, 60000)

  it('H6 并发隔离：10 个并发客户端交错读写与列表，回执路径与内容零串扰', async () => {
    const clients = await Promise.all(Array.from({ length: 10 }, () => connect()))
    const dir = join(root, 'hard-concurrent')
    try {
      const results = await Promise.all(clients.map(async (client, index) => {
        const file = join(dir, `worker-${index}.txt`)
        const content = `worker:${index}:${'x'.repeat(20 + index)}\n`
        const written = toolJson<{ absPath: string; ok: boolean }>(await call(client, 'write_file', { path: file, content }))
        const read = toolJson<{ absPath: string; content: string }>(await call(client, 'read_file', { path: file }))
        const list = await client.listTools()
        return { index, file, content, written, read, toolCount: list.tools.length }
      }))
      for (const item of results) {
        expect(item.written).toMatchObject({ ok: true, absPath: item.file })
        expect(item.read.absPath).toBe(item.file)
        expect(item.read.content).toBe(item.content)
        expect(insideWorkspace(item.file)).toBe(true)
        expect(item.toolCount).toBeGreaterThan(60)
      }
      const listing = toolJson<{ entries: Array<{ absPath: string }> }>(
        await call(clients[0], 'list_directory', { path: dir }),
      )
      expect(listing.entries.map(entry => entry.absPath).sort()).toEqual(results.map(item => item.file).sort())
    } finally {
      await Promise.all(clients.map(client => client.close()))
    }
  }, 120000)

  it('H7 认证比对：Bearer 前缀与令牌内容严格匹配，首尾空白容忍；错误前缀/大小写/长度一律 401', async () => {
    const rejected = [
      '',
      'Bearer ',
      `bearer ${token}`,
      `BEARER ${token}`,
      `Token ${token}`,
      token,
      `Bearer ${token.slice(0, -1)}`,
      `Bearer ${token}A`,
      `Bearer ${token.slice(1)}`,
    ]
    for (const authorization of rejected) {
      const response = await rawRpc({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, { Authorization: authorization })
      expect(response.status, `认证变体应被拒绝：${JSON.stringify(authorization)}`).toBe(401)
    }
    for (const accepted of [`Bearer ${token}`, `Bearer  ${token}`, `Bearer ${token} `]) {
      expect((await rawRpc({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, { Authorization: accepted })).status).toBe(200)
    }
  }, 30000)
})
