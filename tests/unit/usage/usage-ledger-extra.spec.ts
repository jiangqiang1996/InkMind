/**
 * usage-ledger 补充单测：用量目录缺失/文件不可读/无效与损坏行的读取回退、保留期清理失败留痕、
 * id 去重、groupBy 全维度组合键、非法查询范围拒绝、查询失败不毒化写队列。
 *
 * 模块级状态（写队列 / id 去重集 / 行缓存 / 保留期清理标记）是进程级单例，
 * 每用例经 resetModules 取全新实例；C() 持有者随模块实例重建，故装载前重新填充出厂常量。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtemp, mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { rmWithRetry } from '../../helpers/cleanup'
import { C } from '../../../src/shared/app-config'
import type { UsageFeature, UsageGroupBy, UsageQuery, UsageRecord } from '../../../src/shared/types/usage'
import type * as UsageLedger from '../../../src/main/usage/usage-ledger'

const state = vi.hoisted(() => ({ userData: '' }))
vi.mock('electron', () => ({ app: { getPath: vi.fn(() => state.userData) } }))

const DAY = 86_400_000
/** 出厂 feature 白名单首键（常量取值，不硬编码业务字面量） */
const FEATURE = Object.keys(C().usage.ui.features)[0] as UsageFeature

/** 取全新模块实例（模块级队列/去重集/缓存单例，跨用例必须隔离） */
async function loadModule(): Promise<typeof UsageLedger> {
  vi.resetModules()
  const shared = await import('../../../src/shared/app-config.js')
  shared.setAppConstants(C())
  return await import('../../../src/main/usage/usage-ledger.js')
}

function usageDir(): string {
  return join(state.userData, C().usage.globalDir)
}

/** UTC 月份键（与台账文件命名同口径） */
function monthKey(at: number): string {
  const date = new Date(at)
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}`
}

function record(id: string, at: number, overrides: Partial<UsageRecord> = {}): UsageRecord {
  return {
    id, at, feature: FEATURE, agentId: null, parentAgentId: null, delegatedByAgentId: null,
    novelId: null, workspaceId: null, sessionId: 's1', taskId: null, provider: 'p1', model: 'm1',
    usage: { input: 1, output: 2, cacheRead: 0 }, source: 'estimated',
    ...overrides,
  }
}

function allScope(groupBy: UsageGroupBy[], now: number): UsageQuery {
  return { startMs: 0, endMs: now + DAY, scope: 'all', groupBy }
}

let warnSpy: ReturnType<typeof vi.spyOn>

beforeEach(async () => {
  state.userData = await mkdtemp(join(tmpdir(), 'inkmind-usage-extra-'))
  warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
})

afterEach(async () => {
  warnSpy.mockRestore()
  await rmWithRetry(state.userData)
})

describe('读取回退与留痕', () => {
  it('用量目录缺失：首次 append 自建目录并落盘，查询可读回', async () => {
    const { appendUsage, queryUsage } = await loadModule()
    const now = Date.now()

    await appendUsage(record('r1', now))

    expect(await readdir(usageDir())).toEqual([`usage-${monthKey(now)}.jsonl`])
    expect(await queryUsage(allScope(['month'], now))).toEqual([
      { key: monthKey(now), count: 1, usage: { input: 1, output: 2, cacheRead: 0 } },
    ])
  })

  it('非对象/非法/损坏行逐行跳过并留痕，合法行照常计入', async () => {
    const { queryUsage } = await loadModule()
    const now = Date.now()
    await mkdir(usageDir(), { recursive: true })
    await writeFile(
      join(usageDir(), `usage-${monthKey(now)}.jsonl`),
      ['null', '"scalar"', '{"id":""}', '{oops', JSON.stringify(record('good', now))].join('\n') + '\n',
      'utf-8',
    )

    const rows = await queryUsage(allScope(['month'], now))

    expect(rows.map(row => [row.key, row.count])).toEqual([[monthKey(now), 1]])
    const messages: string[] = warnSpy.mock.calls.map((call: unknown[]) => String(call[0]))
    expect(messages.filter(message => message.includes('跳过无效用量记录'))).toHaveLength(3)
    expect(messages.filter(message => message.includes('跳过损坏用量记录'))).toHaveLength(1)
  })

  it('台账文件不可读（同名为目录）时跳过该文件并留痕，其余文件照常读入', async () => {
    const { queryUsage } = await loadModule()
    const now = Date.now()
    await mkdir(join(usageDir(), `usage-${monthKey(now)}.jsonl`), { recursive: true })
    const priorMonth = monthKey(now - 40 * DAY)
    await writeFile(join(usageDir(), `usage-${priorMonth}.jsonl`), `${JSON.stringify(record('prior', now - 40 * DAY))}\n`, 'utf-8')

    const rows = await queryUsage(allScope(['month'], now))

    expect(rows.map(row => [row.key, row.count])).toEqual([[priorMonth, 1]])
    const messages: string[] = warnSpy.mock.calls.map((call: unknown[]) => String(call[0]))
    expect(messages.some(message => message.includes('台账文件读取失败'))).toBe(true)
  })

  it('用量目录读取失败（路径被普通文件占位，非 ENOENT）留痕并按空台账处理', async () => {
    const { queryUsage } = await loadModule()
    const now = Date.now()
    // usageDir 路径被文件占位：readdir 抛 ENOTDIR，不得静默当作「首次启动目录不存在」
    await writeFile(usageDir(), '占位', 'utf-8')

    expect(await queryUsage(allScope(['month'], now))).toEqual([])
    const messages: string[] = warnSpy.mock.calls.map((call: unknown[]) => String(call[0]))
    expect(messages.some(message => message.includes('用量目录读取失败'))).toBe(true)
  })

  it('保留期清理失败（超期台账为不可删目录）留痕且不阻断记账', async () => {
    const { appendUsage } = await loadModule()
    const now = Date.now()
    await mkdir(join(usageDir(), `usage-${monthKey(now - 400 * DAY)}.jsonl`), { recursive: true })

    await appendUsage(record('r1', now))

    const cleanupMessages: string[] = warnSpy.mock.calls.map((call: unknown[]) => String(call[0]))
    expect(cleanupMessages.some(message => message.includes('保留期清理失败'))).toBe(true)
    expect(await readFile(join(usageDir(), `usage-${monthKey(now)}.jsonl`), 'utf-8')).toContain('"id":"r1"')
  })

  it('同 id 二次 append 不重复落盘', async () => {
    const { appendUsage } = await loadModule()
    const now = Date.now()

    await appendUsage(record('dup', now))
    await appendUsage(record('dup', now))

    const lines = (await readFile(join(usageDir(), `usage-${monthKey(now)}.jsonl`), 'utf-8')).trim().split('\n')
    expect(lines).toHaveLength(1)
  })

  it('非法记录（缺 id / 非白名单 feature）被拒绝且不落盘', async () => {
    const { appendUsage } = await loadModule()
    const now = Date.now()

    await expect(appendUsage(record('', now))).rejects.toThrow('用量记录参数无效')
    await expect(appendUsage(record('r1', now, { feature: 'unknown' as never }))).rejects.toThrow('用量记录参数无效')
    await expect(appendUsage(record('r2', now, { source: 'bogus' as never }))).rejects.toThrow('用量记录参数无效')

    expect(await readdir(usageDir()).catch(() => [])).toEqual([])
  })

  it('单次写入失败后队列自愈：下次 append 正常落盘', async () => {
    const { appendUsage, queryUsage } = await loadModule()
    const now = Date.now()
    // 当期台账路径被目录占用：appendFile 必然失败（EISDIR）
    const blocked = join(usageDir(), `usage-${monthKey(now)}.jsonl`)
    await mkdir(blocked, { recursive: true })

    await expect(appendUsage(record('r1', now))).rejects.toThrow()

    await rmWithRetry(blocked)
    await appendUsage(record('r2', now))

    expect(await readFile(blocked, 'utf-8')).toContain('"id":"r2"')
    expect((await queryUsage(allScope(['month'], now)))[0].count).toBe(1)
  })
})

describe('分组维度与查询校验', () => {
  it('六类维度各自成键，多维组合按分隔符拼接', async () => {
    const { appendUsage, queryUsage, USAGE_KEY_SEPARATOR } = await loadModule()
    const now = Date.now()
    await appendUsage(record('a', now, { novelId: 'novel-9', agentId: 'agent-7', provider: 'prov', model: 'model-x' }))
    await appendUsage(record('b', now, { novelId: 'novel-9', agentId: null, provider: 'prov', model: 'model-x' }))

    const keysOf = async (groupBy: UsageGroupBy[]): Promise<string[]> =>
      (await queryUsage(allScope(groupBy, now))).map(row => row.key)

    expect(await keysOf(['day'])).toEqual([new Date(now).toISOString().slice(0, 10)])
    expect(await keysOf(['feature'])).toEqual([FEATURE])
    expect(await keysOf(['model'])).toEqual(['model-x'])
    expect(await keysOf(['provider'])).toEqual(['prov'])
    // novel 维度聚合为一条；agent 维度未归属记录的空键经 || 'all' 兜底（单维度空值 = 聚合键 all）
    expect(await keysOf(['novel'])).toEqual(['novel-9'])
    expect((await keysOf(['agent'])).sort()).toEqual(['agent-7', 'all'])
    expect(await keysOf(['feature', 'model'])).toEqual([`${FEATURE}${USAGE_KEY_SEPARATOR}model-x`])
  })

  it('段值含分隔符/百分号经转义：组合键往返拆解逐段还原（不再分段错位）', async () => {
    const { appendUsage, queryUsage, splitUsageKey } = await loadModule()
    const now = Date.now()
    await appendUsage(record('esc', now, { provider: 'pro|vider%', model: 'm|1' }))

    const rows = await queryUsage(allScope(['provider', 'model'], now))

    expect(rows).toHaveLength(1)
    expect(splitUsageKey(rows[0].key)).toEqual(['pro|vider%', 'm|1'])
  })

  it('非转义残段（手工构造键）解码失败回退原文，不抛错', async () => {
    const { splitUsageKey, USAGE_KEY_SEPARATOR } = await loadModule()
    // '100%' 不是合法百分号转义：decodeURIComponent 抛 URIError，须回退原文而非让查询崩溃
    expect(splitUsageKey(`100%${USAGE_KEY_SEPARATOR}x`)).toEqual(['100%', 'x'])
  })

  it('时间范围非法（非有限数 / 起点晚于终点）直接拒绝', async () => {
    const { queryUsage } = await loadModule()
    await expect(queryUsage({ startMs: Number.NaN, endMs: 1, scope: 'all', groupBy: ['day'] })).rejects.toThrow('用量查询时间范围无效')
    await expect(queryUsage({ startMs: 2, endMs: 1, scope: 'all', groupBy: ['day'] })).rejects.toThrow('用量查询时间范围无效')
  })

  it('查询自身失败（分组维度缺失）以拒绝收尾，且写队列未被毒化', async () => {
    const { appendUsage, queryUsage } = await loadModule()
    const now = Date.now()
    await appendUsage(record('r1', now))

    await expect(queryUsage({ startMs: 0, endMs: now + DAY, scope: 'all', groupBy: undefined as unknown as UsageGroupBy[] }))
      .rejects.toThrow(TypeError)

    // 队列恢复：后续记账与查询照常
    await appendUsage(record('r2', now))
    expect((await queryUsage(allScope(['month'], now)))[0].count).toBe(2)
  })
})

describe('流水线熔断的 token 口径（sessionId 前缀求和）', () => {
  it('同前缀的会话全部计入（三项用量逐行累加），异前缀与更短前缀均不计入', async () => {
    const { appendUsage, reduceUsageBySessionPrefix } = await loadModule()
    const now = Date.now()
    await appendUsage(record('a', now, { sessionId: 'pipeline:r1:单元A', usage: { input: 10, output: 3, cacheRead: 1 } }))
    await appendUsage(record('b', now, { sessionId: 'pipeline:r1:单元B', usage: { input: 5, output: 2, cacheRead: 7 } }))
    await appendUsage(record('c', now, { sessionId: 'pipeline:r2:单元A', usage: { input: 100, output: 100, cacheRead: 100 } }))
    await appendUsage(record('d', now, { sessionId: 'pipeline:r1', usage: { input: 1000, output: 1000, cacheRead: 1000 } }))

    // 前缀 `pipeline:r1:` 精确圈定本轮全部会话（语义核验会话同前缀一并计入）
    expect(await reduceUsageBySessionPrefix('pipeline:r1:')).toEqual({ input: 15, output: 5, cacheRead: 8 })
  })

  it('台账为空或无匹配行时给零值（熔断读零不当异常）', async () => {
    const { appendUsage, reduceUsageBySessionPrefix } = await loadModule()
    expect(await reduceUsageBySessionPrefix('pipeline:r1:')).toEqual({ input: 0, output: 0, cacheRead: 0 })
    await appendUsage(record('a', Date.now(), { sessionId: 'other:1' }))
    expect(await reduceUsageBySessionPrefix('pipeline:r1:')).toEqual({ input: 0, output: 0, cacheRead: 0 })
    // 队列尾部的收尾回调（写队列恢复钩子）在本轮之后落定，不影响本次求和结果
    await Promise.resolve()
  })

  it('损坏行与无效记录被跳过：求和只累加合法行，不因单行坏点整份失真', async () => {
    const { reduceUsageBySessionPrefix } = await loadModule()
    const now = Date.now()
    await mkdir(usageDir(), { recursive: true })
    await writeFile(join(usageDir(), `usage-${monthKey(now)}.jsonl`), [
      '{ 坏行',
      JSON.stringify({ ...record('x', now, { sessionId: 'pipeline:r1:单元A' }), id: '' }),
      JSON.stringify(record('ok', now, { sessionId: 'pipeline:r1:单元A', usage: { input: 7, output: 4, cacheRead: 2 } })),
      '',
    ].join('\n'), 'utf-8')

    expect(await reduceUsageBySessionPrefix('pipeline:')).toEqual({ input: 7, output: 4, cacheRead: 2 })
  })

  it('求和以拒绝收尾时不毒化写队列（后续记账与求和照常）', async () => {
    const { appendUsage, reduceUsageBySessionPrefix } = await loadModule()
    const now = Date.now()
    await mkdir(usageDir(), { recursive: true })
    await writeFile(join(usageDir(), `usage-${monthKey(now)}.jsonl`), '{ 坏行\n', 'utf-8')
    // 损坏行会走 console.warn 留痕；让该留痕钩子抛错即等价于「求和途中抛错」
    warnSpy.mockImplementation(() => { throw new Error('留痕钩子抛错') })
    await expect(reduceUsageBySessionPrefix('pipeline:')).rejects.toThrow('留痕钩子抛错')

    warnSpy.mockImplementation(() => {})
    await appendUsage(record('y', now, { sessionId: 'pipeline:r2:单元A', usage: { input: 3, output: 1, cacheRead: 0 } }))
    expect(await reduceUsageBySessionPrefix('pipeline:')).toEqual({ input: 3, output: 1, cacheRead: 0 })
    await Promise.resolve()
  })
})
