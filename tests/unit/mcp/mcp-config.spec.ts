/**
 * mcp-config 单测：official-direct 唯一模式下 MCP 配置的解析/序列化契约。
 *
 * 覆盖：
 * - parseMcpConfig 宽容口径：空串/坏 JSON/缺 servers 一律按空处理并留痕；
 *   条目级剔除（非对象、stdio 缺非空 command、streamable-http 缺 http(s) url）；
 *   disabled 仅布尔（true 透传/缺省 false，非布尔整条剔除）、env/headers 非字符串值剔除、
 *   args 过滤、cwd trim 保留；
 *   '__proto__' 键名条目不污染 Object.prototype（Object.create(null) 承载）。
 * - saveMcpConfigText 落盘：写临时工作空间 .inkmind/<paths.settingsFile>（yaml 读回验证
 *   namespace 段形状；文件名与 namespace 名均经 C() 注入/读取，证明常量单一真源）。
 * - readMcpConfigText 回显 JSON 文本（无配置返回空串）。
 * - currentMcpServers 归一（transport 缺省 stdio；坏条目剔除；用户配置与内置服务同名时内置优先并留痕）。
 *
 * 依赖边界：仅 mock workspace-init（工作空间根指向临时目录）；settings.yaml 读写为真实文件 IO。
 */
import { describe, it, expect, beforeEach, afterEach, vi, type Mock } from 'vitest'
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import YAML from 'yaml'

const mockGetWorkspaceRoot = vi.hoisted(() => vi.fn())
vi.mock('../../../src/main/fs/workspace-init.js', () => ({
  getWorkspaceRoot: mockGetWorkspaceRoot,
  getAppConfigDir: vi.fn(() => '/fake/config'),
}))

import { C, setAppConstants } from '../../../src/shared/app-config.js'
import {
  getMcpShutdownTimeoutMs,
  mcpConfigPath,
  readMcpConfigText,
  parseMcpConfig,
  saveMcpConfigText,
  currentMcpServers,
} from '../../../src/main/mcp/mcp-config.js'

const originalConstants = C()

let root: string
let warnSpy: Mock
let errorSpy: Mock

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'inkmind-mcp-config-'))
  await mkdir(join(root, '.inkmind'), { recursive: true })
  mockGetWorkspaceRoot.mockResolvedValue(root)
  // paths.settingsFile 显式注入（C() 消费证明）：与被测代码同一常量真源
  setAppConstants({ ...originalConstants, paths: { ...originalConstants.paths, settingsFile: 'settings.yaml' } })
  warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {}) as unknown as Mock
  errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {}) as unknown as Mock
})

afterEach(async () => {
  setAppConstants(originalConstants)
  vi.restoreAllMocks()
  await rm(root, { recursive: true, force: true })
})

/** settings.yaml 全文（不存在时抛错由用例自行处理） */
function settingsYamlPath(): string {
  return join(root, '.inkmind', C().paths.settingsFile)
}

/** yaml 读回 inkmind-mcp namespace 段 */
async function readMcpSection(): Promise<Record<string, unknown>> {
  const doc = YAML.parse(await readFile(settingsYamlPath(), 'utf8')) as Record<string, Record<string, unknown>>
  return doc[C().mcp.settingsNamespace]
}

describe('parseMcpConfig 宽容口径', () => {
  it('空串/纯空白返回空对象（无配置语义，不留痕）', () => {
    expect(parseMcpConfig('')).toEqual({})
    expect(parseMcpConfig('   \n ')).toEqual({})
    expect(warnSpy).not.toHaveBeenCalled()
    expect(errorSpy).not.toHaveBeenCalled()
  })

  it('坏 JSON 按无服务器处理并 error 留痕', () => {
    expect(parseMcpConfig('{oops')).toEqual({})
    expect(errorSpy).toHaveBeenCalledWith('[mcp] 配置解析失败（按无服务器处理）:', expect.any(Error))
  })

  it('缺 servers / servers 非对象（数组、标量、null）按空处理并 warn 留痕', () => {
    for (const raw of ['{}', '{"servers":[]}', '{"servers":1}', '{"servers":null}', '[]', '"str"']) {
      expect(parseMcpConfig(raw), raw).toEqual({})
    }
    expect(warnSpy).toHaveBeenCalledWith('[mcp] 配置缺少有效的 servers 对象键（按无服务器处理），请检查配置结构')
  })

  it('非对象条目剔除（数字/null/数组），合法条目保留', () => {
    const result = parseMcpConfig(JSON.stringify({
      servers: { num: 1, nul: null, arr: [1], ok: { command: 'npx' } },
    }))
    expect(Object.keys(result)).toEqual(['ok'])
    expect(result.ok).toMatchObject({ transport: 'stdio', command: 'npx' })
  })

  it('stdio 条目：command 缺失/非字符串/纯空白剔除；合法 command trim 保留', () => {
    const result = parseMcpConfig(JSON.stringify({
      servers: {
        missing: { args: ['-y'] },
        notString: { command: 42 },
        blank: { command: '   ' },
        ok: { command: '  uvx  ' },
      },
    }))
    expect(Object.keys(result)).toEqual(['ok'])
    expect(result.ok.command).toBe('uvx')
  })

  it('stdio 归一形状：args 过滤非字符串（缺省空数组）、env 只留字符串值（非对象归空）、cwd 非空才保留', () => {
    const full = parseMcpConfig(JSON.stringify({
      servers: {
        a: { command: 'c', args: ['-y', 42, 'x'], env: { K: 'v', N: 1, B: true }, cwd: '  /dir  ' },
        b: { command: 'c', cwd: '   ' },
        c: { command: 'c', env: 'not-object', args: 'not-array' },
      },
    }))
    expect(full.a).toEqual({
      transport: 'stdio', command: 'c', args: ['-y', 'x'], env: { K: 'v' }, cwd: '/dir', disabled: false,
    })
    // cwd 纯空白不写入键
    expect('cwd' in full.b).toBe(false)
    // env/args 形状坏值归一为空容器
    expect(full.c).toEqual({ transport: 'stdio', command: 'c', args: [], env: {}, disabled: false })
  })

  it('transport 缺省 stdio；显式 stdio 同口径', () => {
    const result = parseMcpConfig(JSON.stringify({
      servers: { a: { command: 'c' }, b: { transport: 'stdio', command: 'c' } },
    }))
    expect(result.a.transport).toBe('stdio')
    expect(result.b.transport).toBe('stdio')
  })

  it('未知 transport 值剔除并 warn 留痕（不静默降级 stdio）', () => {
    const result = parseMcpConfig(JSON.stringify({
      servers: {
        typo: { transport: 'streamable_http', url: 'https://api.example.com/mcp' },
        upper: { transport: 'SSE', command: 'npx' },
        ok: { transport: 'stdio', command: 'npx' },
      },
    }))

    expect(Object.keys(result)).toEqual(['ok'])
    expect(warnSpy).toHaveBeenCalledWith('[mcp] 服务器 typo transport 值非法（streamable_http），已剔除')
    expect(warnSpy).toHaveBeenCalledWith('[mcp] 服务器 upper transport 值非法（SSE），已剔除')
  })

  it('streamable-http：url 缺失/非 http(s) 剔除并 warn 留痕；合法 url trim + headers 只留字符串值', () => {
    const result = parseMcpConfig(JSON.stringify({
      servers: {
        noUrl: { transport: 'streamable-http' },
        ftp: { transport: 'streamable-http', url: 'ftp://x/mcp' },
        blank: { transport: 'streamable-http', url: '  ' },
        ok: { transport: 'streamable-http', url: '  https://api.example.com/mcp ', headers: { Authorization: 'Bearer t', Bad: 42 } },
      },
    }))
    expect(Object.keys(result)).toEqual(['ok'])
    expect(result.ok).toEqual({
      transport: 'streamable-http',
      url: 'https://api.example.com/mcp',
      headers: { Authorization: 'Bearer t' },
      disabled: false,
    })
    expect(warnSpy).toHaveBeenCalledWith('[mcp] 服务器 noUrl 为 streamable-http 但 url 缺失/非法，已剔除')
  })

  it('streamable-http 大写 URL 方案同样接受（http/https 大小写不敏感）', () => {
    const result = parseMcpConfig(JSON.stringify({
      servers: { a: { transport: 'streamable-http', url: 'HTTP://x/mcp' } },
    }))
    expect(Object.keys(result)).toEqual(['a'])
  })

  it('disabled 仅接受布尔：非布尔值整条剔除（不静默改变启停语义），缺省归 false', () => {
    const result = parseMcpConfig(JSON.stringify({
      servers: {
        a: { command: 'c', disabled: true },
        b: { command: 'c', disabled: 1 },
        c: { command: 'c', disabled: 'true' },
        d: { command: 'c' },
      },
    }))
    // 非法 disabled 会让本应暂停的子进程/远程连接照常拉起 → 整条剔除，写入入口据此点名拒绝落盘
    expect(Object.keys(result).sort()).toEqual(['a', 'd'])
    expect(result.a.disabled).toBe(true)
    expect(result.d.disabled).toBe(false)
  })

  it('__proto__ 键名条目不污染 Object.prototype（null 原型承载，合法条目照常接受）', () => {
    // JSON.parse 对 '__proto__' 键走 DefineOwnProperty：条目本身合法即被接受为自有键，
    // 但结果对象为 Object.create(null)，写入不触发原型 setter，全局原型不受影响
    const raw = '{"servers":{"__proto__":{"command":"evil"},"ok":{"command":"x"}}}'
    const result = parseMcpConfig(raw)
    expect(Object.hasOwn(result, '__proto__')).toBe(true)
    expect(Object.keys(result)).toEqual(['__proto__', 'ok'])
    // 全局原型未被污染：任意新对象不携带注入属性，原型链完好
    expect(({} as Record<string, unknown>).command).toBeUndefined()
    expect(Object.getPrototypeOf({})).toBe(Object.prototype)
    expect(({}).toString()).toBe('[object Object]')
  })
})

describe('saveMcpConfigText 落盘 settings.yaml', () => {
  it('合法配置写入 inkmind-mcp namespace（yaml 读回验证归一形状），返回接受口径解析结果', async () => {
    const accepted = await saveMcpConfigText(JSON.stringify({
      servers: {
        fs: { command: 'npx', args: ['-y', '@modelcontextprotocol/server-filesystem', '/tmp'] },
        web: { transport: 'streamable-http', url: 'https://api.example.com/mcp', headers: { Authorization: 'Bearer t' } },
      },
    }))
    expect(Object.keys(accepted)).toEqual(['fs', 'web'])
    const section = await readMcpSection()
    expect(section.servers).toEqual({
      fs: {
        transport: 'stdio', command: 'npx', args: ['-y', '@modelcontextprotocol/server-filesystem', '/tmp'],
        env: {}, disabled: false,
      },
      web: {
        transport: 'streamable-http', url: 'https://api.example.com/mcp',
        headers: { Authorization: 'Bearer t' }, disabled: false,
      },
    })
  })

  it('非法条目拒绝落盘（fail-closed），已有配置原样保留', async () => {
    await saveMcpConfigText(JSON.stringify({ servers: { ok: { command: 'c' } } }))
    await expect(saveMcpConfigText(JSON.stringify({
      servers: { ok: { command: 'c' }, bad: { args: [] } },
    }))).rejects.toThrow('MCP 服务器 bad 配置无效')
    const section = await readMcpSection()
    expect(Object.keys(section.servers as Record<string, unknown>)).toEqual(['ok'])
  })

  it('非法 JSON 拒绝落盘，不把全部服务器清空', async () => {
    await saveMcpConfigText(JSON.stringify({ servers: { ok: { command: 'c' } } }))
    await expect(saveMcpConfigText('{ broken')).rejects.toThrow('MCP 配置不是合法 JSON')
    const section = await readMcpSection()
    expect(Object.keys(section.servers as Record<string, unknown>)).toEqual(['ok'])
  })

  it('空串/空 servers 落盘 servers 空对象（清除语义）', async () => {
    await saveMcpConfigText(JSON.stringify({ servers: { a: { command: 'c' } } }))
    const accepted = await saveMcpConfigText('')
    expect(accepted).toEqual({})
    const section = await readMcpSection()
    expect(section.servers).toEqual({})
  })

  it('写盘保留其他 namespace 段（settings.yaml 为共享文档）', async () => {
    await writeFile(settingsYamlPath(), YAML.stringify({ 'inkmind-other': { keep: true } }), 'utf8')
    await saveMcpConfigText(JSON.stringify({ servers: { a: { command: 'c' } } }))
    const doc = YAML.parse(await readFile(settingsYamlPath(), 'utf8')) as Record<string, unknown>
    expect(doc['inkmind-other']).toEqual({ keep: true })
    expect(doc[C().mcp.settingsNamespace]).toBeTruthy()
  })

  it('文件名与 namespace 名经 C() 注入生效（常量单一真源）', async () => {
    setAppConstants({ ...C(), paths: { ...C().paths, settingsFile: 'custom.yaml' }, mcp: { ...C().mcp, settingsNamespace: 'custom-mcp' } })
    await saveMcpConfigText(JSON.stringify({ servers: { a: { command: 'c' } } }))
    const doc = YAML.parse(await readFile(join(root, '.inkmind', 'custom.yaml'), 'utf8')) as Record<string, Record<string, unknown>>
    expect(Object.keys(doc)).toEqual(['custom-mcp'])
    expect(Object.keys(doc['custom-mcp'].servers as Record<string, unknown>)).toEqual(['a'])
  })
})

describe('readMcpConfigText 回显', () => {
  it('无配置返回空串（设置页空态）', async () => {
    await expect(readMcpConfigText()).resolves.toBe('')
  })

  it('有配置返回 { servers } JSON 文本（尾随换行，与设置页编辑口径一致）', async () => {
    await saveMcpConfigText(JSON.stringify({ servers: { a: { command: 'cmd-a' } } }))
    const text = await readMcpConfigText()
    expect(text.endsWith('\n')).toBe(true)
    expect(JSON.parse(text)).toEqual({
      servers: { a: { transport: 'stdio', command: 'cmd-a', args: [], env: {}, disabled: false } },
    })
  })

  it('servers 空对象同样按无配置返回空串', async () => {
    await saveMcpConfigText('')
    await expect(readMcpConfigText()).resolves.toBe('')
  })
})

describe('currentMcpServers 归一', () => {
  it('transport 缺省按 stdio 归一；字段消毒与 parseMcpConfig 同口径', async () => {
    await saveMcpConfigText(JSON.stringify({
      servers: { a: { command: ' c ', args: ['x', 1], env: { K: 'v', N: null } } },
    }))
    const servers = await currentMcpServers()
    expect(servers.a).toEqual({ transport: 'stdio', command: 'c', args: ['x'], env: { K: 'v' }, disabled: false })
  })

  it('yaml 中手工写入的非法条目读取时剔除（不抛错）', async () => {
    await mkdir(join(root, '.inkmind'), { recursive: true })
    await writeFile(settingsYamlPath(), YAML.stringify({
      [C().mcp.settingsNamespace]: { servers: { broken: { args: [] }, ok: { command: 'c' } } },
    }), 'utf8')
    const servers = await currentMcpServers()
    expect(Object.keys(servers)).toEqual(['ok'])
  })

  it('settings.yaml 缺失按无服务器处理', async () => {
    await expect(currentMcpServers()).resolves.toEqual({})
  })

  it('内置工具不再经本通道合成：用户配置即唯一真源（同名也是用户配置胜出）', async () => {
    await saveMcpConfigText(JSON.stringify({
      servers: { jiang_de_kuai: { command: 'user-cmd' }, other: { command: 'keep' } },
    }))

    const servers = await currentMcpServers()

    expect(servers.jiang_de_kuai).toMatchObject({ command: 'user-cmd' })
    expect(servers.other).toMatchObject({ command: 'keep' })
  })
})

describe('mcpConfigPath / getMcpShutdownTimeoutMs', () => {
  it('mcpConfigPath 指向工作空间 .inkmind/<paths.settingsFile>（official-direct 下即 settings.yaml）', async () => {
    await expect(mcpConfigPath()).resolves.toBe(join(root, '.inkmind', 'settings.yaml'))
  })

  it('工作空间未初始化时抛中文错误', async () => {
    mockGetWorkspaceRoot.mockResolvedValue(null)
    await expect(mcpConfigPath()).rejects.toThrow('工作空间未初始化')
  })

  it('getMcpShutdownTimeoutMs 读取 constants mcp 段', () => {
    setAppConstants({ ...C(), mcp: { ...C().mcp, shutdownTimeoutMs: 1234 } })
    expect(getMcpShutdownTimeoutMs()).toBe(1234)
    expect(getMcpShutdownTimeoutMs()).toBe(C().mcp.shutdownTimeoutMs)
  })
})
