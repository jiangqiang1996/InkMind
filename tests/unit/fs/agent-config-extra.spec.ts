/**
 * agent-config 补充覆盖（-extra，方案 §3.2/§五）
 *
 * 覆盖点：
 * - effectiveScopes：工作空间文件缺失/顶层形状无效回退出厂捆绑并 warn；
 *   条目级非法值回退该代理出厂值（出厂也无条目回退 defaultScopeFor）并 warn
 * - effectiveToolBindings：缺失/顶层形状无效回退出厂捆绑并 warn；条目级畸形逐条剔除
 * - persistScopes / persistToolBindings：全量落盘（与出厂同构的形状），重读一致
 *
 * 出厂捆绑 fixture 装配与 agent-config.spec.ts 同款（INKMIND_DEFAULTS_DIR 注入，
 * 须在首次出厂读取前设置；afterAll 还原进程环境）。能力台账（mcpTools 开关）已随
 * 权限矩阵退役整体删除，工具面现由 tool-bindings.json 逐项勾选。
 */
import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest'
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  effectiveScopes,
  persistScopes,
  defaultScopeFor,
  effectiveToolBindings,
  persistToolBindings,
  type ScopeMatrix,
  type ToolBindingMatrix,
} from '../../../src/main/fs/agent-config'
import { C } from '../../../src/shared/app-config'
import { rmWithRetry } from '../../helpers/cleanup'

// ── 出厂捆绑 fixture（INKMIND_DEFAULTS_DIR 注入；须在首次出厂读取前设置）────
const bundleDir = await mkdtemp(join(tmpdir(), 'inkmind-agent-config-extra-bundle-'))
process.env.INKMIND_DEFAULTS_DIR = bundleDir
await mkdir(join(bundleDir, C().paths.agentDir), { recursive: true })
// 常量锚点文件（resolveBundledDefaultsDir 的探测锚点；env 注入路径虽不校验仍按真源结构放置）
await writeFile(join(bundleDir, 'constants.json'), '{}', 'utf-8')

/** 出厂作用域矩阵（readBundledScopeMatrix 的 fixture 真源；内置代理出厂默认 global=list、其余=novel） */
const FACTORY_SCOPES: ScopeMatrix = { general: 'novel', writer: 'novel', global: 'list' }
await writeFile(join(bundleDir, C().paths.agentDir, C().paths.scopeMatrixFile), JSON.stringify(FACTORY_SCOPES), 'utf-8')

/** 出厂工具绑定（readBundledToolBindings 的 fixture 真源：含精确工具名与整台 MCP 通配两种绑定项） */
const FACTORY_TOOL_BINDINGS: ToolBindingMatrix = {
  writer: ['read', 'write'],
  research: ['read', 'mcp__files__*'],
}
await writeFile(
  join(bundleDir, C().paths.agentDir, C().paths.toolBindingsFile),
  JSON.stringify({ bindings: FACTORY_TOOL_BINDINGS }),
  'utf-8',
)

let dir: string

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'inkmind-agent-config-extra-'))
  // 回退路径均有 console.warn 留痕；静音避免污染输出（warn 行为经 spy 调用断言）
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.spyOn(console, 'info').mockImplementation(() => {})
})

afterEach(async () => {
  vi.restoreAllMocks()
  await rmWithRetry(dir)
})

afterAll(async () => {
  // 还原进程环境并清理 fixture：同一 worker 中后续文件仍需按 env 解析真实捆绑目录
  delete process.env.INKMIND_DEFAULTS_DIR
  await rm(bundleDir, { recursive: true, force: true })
})

/** 写入工作空间 <dir>/agents/scope-matrix.json；raw 给定原始文本（含非法 JSON）时原样落盘 */
async function writeScopeFile(content: unknown, raw?: string): Promise<void> {
  await mkdir(join(dir, C().paths.agentDir), { recursive: true })
  await writeFile(join(dir, C().paths.agentDir, C().paths.scopeMatrixFile), raw ?? JSON.stringify(content), 'utf-8')
}

/** 写入工作空间 <dir>/agents/tool-bindings.json；raw 给定原始文本（含非法 JSON）时原样落盘 */
async function writeToolBindingsFile(content: unknown, raw?: string): Promise<void> {
  await mkdir(join(dir, C().paths.agentDir), { recursive: true })
  await writeFile(join(dir, C().paths.agentDir, C().paths.toolBindingsFile), raw ?? JSON.stringify(content), 'utf-8')
}

describe('effectiveScopes', () => {
  it('工作空间文件缺失时回退出厂捆绑并 warn 留痕', async () => {
    await expect(effectiveScopes(dir)).resolves.toEqual(FACTORY_SCOPES)
    expect(console.warn).toHaveBeenCalled()
  })

  it('顶层形状无效（合法 JSON 但为数组）与缺失同口径：回退出厂捆绑', async () => {
    await writeScopeFile(null, '[1,2]')
    await expect(effectiveScopes(dir)).resolves.toEqual(FACTORY_SCOPES)
    expect(console.warn).toHaveBeenCalled()
  })

  it('条目级非法值回退该代理的出厂值，合法条目原样生效（单条改坏不整体失效）', async () => {
    await writeScopeFile({ 'novel-writer': 'everywhere', 'novel-general': 'both' })
    await expect(effectiveScopes(dir)).resolves.toEqual({ 'novel-writer': 'novel', 'novel-general': 'both' })
    // warn 留痕带上非法条目定位信息
    expect(vi.mocked(console.warn).mock.calls.some(call => call.includes('novel-writer') && call.includes('everywhere'))).toBe(true)
  })

  it('非法值且出厂无该条目时回退 defaultScopeFor（global=list、其余=novel）', async () => {
    await writeScopeFile({ global: 'everywhere', 'custom-agent': 42 })
    const scopes = await effectiveScopes(dir)
    expect(scopes.global).toBe(defaultScopeFor(C().globalAssistant.agentId))
    expect(scopes['custom-agent']).toBe('novel')
  })

  it('工作空间文件为真源：合法条目覆盖出厂值', async () => {
    await writeScopeFile({ writer: 'both', global: 'novel' })
    await expect(effectiveScopes(dir)).resolves.toEqual({ writer: 'both', global: 'novel' })
    expect(console.warn).not.toHaveBeenCalled()
  })
})

describe('effectiveToolBindings', () => {
  it('工作空间文件缺失时回退出厂捆绑并 warn 留痕（含 MCP 整台通配条目）', async () => {
    await expect(effectiveToolBindings(dir)).resolves.toEqual(FACTORY_TOOL_BINDINGS)
    expect(console.warn).toHaveBeenCalled()
  })

  it('顶层形状无效（合法 JSON 但为数组）与缺失同口径：回退出厂捆绑', async () => {
    await writeToolBindingsFile(null, '[1,2]')
    await expect(effectiveToolBindings(dir)).resolves.toEqual(FACTORY_TOOL_BINDINGS)
    expect(console.warn).toHaveBeenCalled()
  })

  it('条目级畸形逐条剔除，合法条目原样生效（单条改坏不整体失效）', async () => {
    await writeToolBindingsFile({
      bindings: {
        writer: ['read', 7, '  ', 'write'],
        坏条目: '不是数组',
        空数组条目: [],
      },
    })
    await expect(effectiveToolBindings(dir)).resolves.toEqual({
      writer: ['read', '  ', 'write'],
      空数组条目: [],
    })
    expect(console.warn).not.toHaveBeenCalled()
  })

  it('工作空间文件为真源：合法条目整体覆盖出厂值', async () => {
    await writeToolBindingsFile({ bindings: { writer: ['count_words'], research: [] } })
    await expect(effectiveToolBindings(dir)).resolves.toEqual({ writer: ['count_words'], research: [] })
  })
})

describe('persistScopes', () => {
  it('全量落盘为扁平 agentId → scope 形状，重读一致', async () => {
    const next: ScopeMatrix = { writer: 'both', global: 'novel', 'custom-agent': 'list' }
    await persistScopes(dir, next)
    // 落盘形状与出厂同构（无包裹键），收到什么写什么
    const raw = JSON.parse(await readFile(join(dir, C().paths.agentDir, C().paths.scopeMatrixFile), 'utf-8'))
    expect(raw).toEqual(next)
    await expect(effectiveScopes(dir)).resolves.toEqual(next)
  })
})

describe('persistToolBindings', () => {
  it('全量落盘为与出厂同构的 { bindings } 形状，重读一致', async () => {
    const next: ToolBindingMatrix = { writer: ['read', 'write'], research: ['read', 'mcp__files__*'] }
    await persistToolBindings(dir, next)
    const raw = JSON.parse(await readFile(join(dir, C().paths.agentDir, C().paths.toolBindingsFile), 'utf-8'))
    expect(raw).toEqual({ bindings: next })
    await expect(effectiveToolBindings(dir)).resolves.toEqual(next)
  }, 30_000)
})

describe('写路径严格读取（strict）', () => {
  it('strict 工具绑定：缺失回退出厂默认，合法工作空间副本（含 general 行）原样生效', async () => {
    await expect(effectiveToolBindings(dir, { strict: true })).resolves.toEqual(FACTORY_TOOL_BINDINGS)
    await writeToolBindingsFile({ bindings: { writer: ['read'], general: ['write'] } })
    await expect(effectiveToolBindings(dir, { strict: true })).resolves.toEqual({ writer: ['read'], general: ['write'] })
  })

  it('strict 工具绑定：损坏 JSON 保留 .bak 并拒绝覆盖；形态无效/无效条目逐项拒绝', async () => {
    await writeToolBindingsFile(null, '{坏')
    await expect(effectiveToolBindings(dir, { strict: true })).rejects.toThrow(/文件损坏，已保留备份并拒绝覆盖/)
    expect(await readFile(join(dir, C().paths.agentDir, `${C().paths.toolBindingsFile}.bak`), 'utf-8')).toBe('{坏')

    await writeToolBindingsFile(null, '[1]')
    await expect(effectiveToolBindings(dir, { strict: true })).rejects.toThrow(/形态无效（须含 bindings 对象）/)
    await writeToolBindingsFile({ bindings: { writer: 'not-array' } })
    await expect(effectiveToolBindings(dir, { strict: true })).rejects.toThrow(/无效条目（writer）/)
  })

  it('strict 工具绑定：备份写入失败仍拒绝覆盖；非缺失读故障拒绝覆盖', async () => {
    await mkdir(join(dir, C().paths.agentDir, `${C().paths.toolBindingsFile}.bak`), { recursive: true })
    await writeToolBindingsFile(null, '{坏')
    await expect(effectiveToolBindings(dir, { strict: true })).rejects.toThrow(/文件损坏/)

    const dirReadError = join(dir, 'read-error')
    await mkdir(join(dirReadError, C().paths.agentDir, C().paths.toolBindingsFile), { recursive: true })
    await expect(effectiveToolBindings(dirReadError, { strict: true })).rejects.toThrow(/读取失败，拒绝覆盖/)
  }, 30_000)

  it('strict 作用域矩阵：缺失回退出厂、合法原样生效；损坏/非对象/非法条目拒绝覆盖', async () => {
    await expect(effectiveScopes(dir, { strict: true })).resolves.toEqual(FACTORY_SCOPES)
    await writeScopeFile({ writer: 'both', global: 'list' })
    await expect(effectiveScopes(dir, { strict: true })).resolves.toEqual({ writer: 'both', global: 'list' })

    await writeScopeFile(null, '[]')
    await expect(effectiveScopes(dir, { strict: true })).rejects.toThrow(/形态无效（须为 JSON 对象）/)
    await writeScopeFile({ writer: 'forbidden' })
    await expect(effectiveScopes(dir, { strict: true })).rejects.toThrow(/含无效条目（writer）/)
    await writeScopeFile(null, '{坏')
    await expect(effectiveScopes(dir, { strict: true })).rejects.toThrow(/文件损坏，已保留备份并拒绝覆盖/)
  }, 30_000)
})
