/**
 * 用量查询 IPC（usage:query）单元测试。
 *
 * 台账查询（usage-ledger.queryUsage）桩化：本文件断言面是 IPC 边界的入参校验、
 * 发送方授权与「组合键 → 展示名」翻译契约（供应商/模型/小说名解析、空键兜底、
 * 名称源缺失回退原始键），以及「按日/按月不读名称源」的惰性解析口径。
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'
import type { WindowManager } from '../../../src/main/window-manager.js'
import { C } from '../../../src/shared/app-config.js'
import { USAGE_KEY_SEPARATOR, joinUsageKey } from '../../../src/main/usage/usage-ledger.js'

const handlers = vi.hoisted(() => new Map<string, (...args: unknown[]) => unknown>())

vi.mock('electron', () => ({
  ipcMain: {
    handle: vi.fn((channel: string, handler: (...args: unknown[]) => unknown) => {
      handlers.set(channel, handler)
    })
  }
}))

/** 台账查询桩：保留 USAGE_KEY_SEPARATOR 真实导出（组合键分隔符与被测模块同源） */
const { mockQueryUsage } = vi.hoisted(() => ({ mockQueryUsage: vi.fn() }))
vi.mock('../../../src/main/usage/usage-ledger.js', async importOriginal => {
  const mod = await importOriginal<typeof import('../../../src/main/usage/usage-ledger.js')>()
  return { ...mod, queryUsage: mockQueryUsage }
})

const { mockGetWorkspaceRoot, mockGetAppConfigPath } = vi.hoisted(() => ({
  mockGetWorkspaceRoot: vi.fn(),
  mockGetAppConfigPath: vi.fn(() => '/cfg/config.json')
}))
vi.mock('../../../src/main/fs/workspace-init.js', () => ({
  getWorkspaceRoot: mockGetWorkspaceRoot,
  getAppConfigPath: mockGetAppConfigPath
}))

const { mockReadModelsFile } = vi.hoisted(() => ({ mockReadModelsFile: vi.fn() }))
vi.mock('../../../src/main/fs/models-config.js', () => ({ readModelsFile: mockReadModelsFile }))

const { mockListNovelRecords } = vi.hoisted(() => ({ mockListNovelRecords: vi.fn() }))
vi.mock('../../../src/main/fs/novel-ops.js', () => ({ listNovelRecords: mockListNovelRecords }))

import { registerUsageIpc } from '../../../src/main/ipc/usage.js'

const isKnownRenderer = vi.fn<(sender: unknown) => boolean>()
const mockWindowManager = { isKnownRenderer } as unknown as WindowManager

const SENDER = { id: 'list-window' }

function query(data: unknown) {
  const handler = handlers.get(C().ipcChannels.USAGE_QUERY)
  if (!handler) throw new Error('Handler not found for channel: usage:query')
  return handler({ sender: SENDER }, data) as Promise<{ success: boolean; rows: Array<{ key: string; label: string }> }>
}

/** 台账行（key 为 groupBy 维度的组合键，分隔符真源 USAGE_KEY_SEPARATOR） */
function summary(key: string) {
  return { key, count: 1, usage: { input: 10, output: 20, cacheRead: 0 } }
}

function keyOf(...parts: string[]): string {
  return parts.join(USAGE_KEY_SEPARATOR)
}

/** 合法查询参数（默认按日分组：不触发名称源解析） */
function queryParams(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { startMs: 0, endMs: 1_000, groupBy: ['day'], ...overrides }
}

beforeEach(() => {
  handlers.clear()
  vi.clearAllMocks()
  vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  isKnownRenderer.mockReturnValue(true)
  mockGetWorkspaceRoot.mockResolvedValue('/workspace')
  mockQueryUsage.mockResolvedValue([])
  mockReadModelsFile.mockResolvedValue({
    providers: [
      { id: 'p1', name: '供应商一', models: [{ id: 'm1', name: '模型一' }, { id: 'm2' }] },
      // 同名模型 id 跨供应商冲突（名称不同）→ 回退 id
      { id: 'p2', name: '', models: [{ id: 'm1', name: '他名模型' }, { id: 'm3', name: '同名' }] },
      { id: 'p3', models: [{ id: 'm3', name: '同名' }] },
      // 无 models 字段（手工改坏/极简条目）：归一为空清单，不影响其余供应商解析
      { id: 'p4', name: '供应商四' }
    ]
  })
  mockListNovelRecords.mockResolvedValue([{ id: 'n1', name: '小说一' }])
  registerUsageIpc(mockWindowManager)
})

describe('usage:query 入口约束', () => {
  it('发送方非已知渲染窗口时拒绝且不触达台账', async () => {
    isKnownRenderer.mockReturnValue(false)
    await expect(query(queryParams())).rejects.toThrow('窗口未授权访问用量')
    expect(mockQueryUsage).not.toHaveBeenCalled()
  })

  it('参数非对象（null/数组/原始值）时拒绝', async () => {
    for (const payload of [null, [], 'q', 1]) {
      await expect(query(payload)).rejects.toThrow('用量查询参数无效')
    }
    expect(mockQueryUsage).not.toHaveBeenCalled()
  })

  it('时间范围非法（缺失/非有限数/起止倒置）时拒绝', async () => {
    for (const payload of [
      { startMs: undefined, endMs: 1_000 },
      { startMs: 0, endMs: undefined },
      { startMs: Number.NaN, endMs: 1_000 },
      { startMs: 5, endMs: 1 }
    ]) {
      await expect(query(queryParams(payload))).rejects.toThrow('用量查询参数无效')
    }
  })

  it('groupBy 非数组或含未知维度时拒绝', async () => {
    await expect(query(queryParams({ groupBy: 'day' }))).rejects.toThrow('用量查询参数无效')
    await expect(query(queryParams({ groupBy: ['day', '小说'] }))).rejects.toThrow('用量查询参数无效')
  })

  it('scope 非白名单取值时拒绝', async () => {
    await expect(query(queryParams({ scope: 'global' }))).rejects.toThrow('用量查询范围无效')
  })

  it('scope 非 all 但 scopeId 缺失或纯空白时拒绝', async () => {
    await expect(query(queryParams({ scope: 'novel' }))).rejects.toThrow('用量查询范围无效')
    await expect(query(queryParams({ scope: 'agent', scopeId: '   ' }))).rejects.toThrow('用量查询范围无效')
  })

  it('缺省 scope 归一为 all 并把校验后的查询透传台账', async () => {
    await query(queryParams({ groupBy: ['feature'] }))
    expect(mockQueryUsage).toHaveBeenCalledWith({ startMs: 0, endMs: 1_000, scope: 'all', scopeId: undefined, groupBy: ['feature'] })
  })
})

describe('usage:query 展示名翻译', () => {
  it('组合键逐段翻译：供应商/模型/小说走名称源，代理/功能走常量，日期维度原样', async () => {
    const generalId = C().agents.novelGeneralId
    const key = keyOf('p1', 'm2', 'n1', generalId, 'chat', '2026-09-24', '2026-09')
    mockQueryUsage.mockResolvedValue([summary(key)])

    const result = await query(queryParams({ groupBy: ['provider', 'model', 'novel', 'agent', 'feature', 'day', 'month'] }))

    expect(result.success).toBe(true)
    expect(result.rows).toEqual([
      {
        key,
        count: 1,
        usage: { input: 10, output: 20, cacheRead: 0 },
        label: keyOf('供应商一', 'm2', '小说一', C().agents.labels[generalId], C().usage.ui.features.chat, '2026-09-24', '2026-09')
      }
    ])
  })

  it('同名模型 id 跨供应商冲突时回退 id，同名同名则保留名称', async () => {
    const conflictKey = keyOf('p1', 'm1')
    const sameNameKey = keyOf('p3', 'm3')
    mockQueryUsage.mockResolvedValue([summary(conflictKey), summary(sameNameKey)])

    const result = await query(queryParams({ groupBy: ['provider', 'model'] }))

    // p2 供应商名为空串（视同缺失）→ 供应商段回落原始键；m3 两条同名 → 保留名称
    expect(result.rows.map(row => row.label)).toEqual([keyOf('供应商一', 'm1'), keyOf('p3', '同名')])
  })

  it('空串标签视同缺失：novel/agent 空键回落 ui.fallbacks 文案，缺段原样为空', async () => {
    const emptyKey = keyOf('', '')
    mockQueryUsage.mockResolvedValue([summary(emptyKey), summary('p1')])

    const result = await query(queryParams({ groupBy: ['novel', 'agent'] }))
    const [empty, missingSegment] = result.rows
    expect(empty.label).toBe(keyOf(C().usage.ui.fallbacks.novel, C().usage.ui.fallbacks.agent))
    // 组合键段数少于 groupBy：缺失段按空串处理
    expect(missingSegment.label).toBe(keyOf('p1', C().usage.ui.fallbacks.agent))
  })

  it('all 键与空 groupBy 原样返回（不做分段翻译）', async () => {
    mockQueryUsage.mockResolvedValue([summary('all'), summary('2026-09-24')])

    const allKey = await query(queryParams({ groupBy: ['day'] }))
    expect(allKey.rows[0].label).toBe('all')

    const noDimension = await query(queryParams({ groupBy: [] }))
    expect(noDimension.rows[1].label).toBe('2026-09-24')
  })

  it('转义组合键拆解解码后按段翻译（段值含分隔符不再错位）', async () => {
    // joinUsageKey 是台账侧组装键的单一实现：值含 '|' 时先转义，labelKey 解码后逐段翻译
    mockQueryUsage.mockResolvedValue([summary(joinUsageKey(['pro|vider', 'm1']))])

    const result = await query(queryParams({ groupBy: ['provider', 'model'] }))

    expect(result.rows[0].label).toBe(keyOf('pro|vider', 'm1'))
  })

  it('按日/按月查询不解析名称源（不读 models.json、不枚举小说）', async () => {
    await query(queryParams({ groupBy: ['day', 'month'] }))
    expect(mockGetWorkspaceRoot).not.toHaveBeenCalled()
    expect(mockReadModelsFile).not.toHaveBeenCalled()
    expect(mockListNovelRecords).not.toHaveBeenCalled()
  })

  it('工作空间未初始化时回退原始键（查询不失败）', async () => {
    mockGetWorkspaceRoot.mockResolvedValue(null)
    mockQueryUsage.mockResolvedValue([summary(keyOf('p1', 'm1'))])

    const result = await query(queryParams({ groupBy: ['provider', 'model'] }))

    expect(result.rows[0].label).toBe(keyOf('p1', 'm1'))
    expect(mockReadModelsFile).not.toHaveBeenCalled()
  })

  it('名称源损坏（models.json 读取抛错）时留痕并回退原始键', async () => {
    mockReadModelsFile.mockRejectedValue(new Error('models.json 损坏'))
    mockQueryUsage.mockResolvedValue([summary(keyOf('p1', 'm1'))])

    const result = await query(queryParams({ groupBy: ['provider', 'model'] }))

    expect(result.rows[0].label).toBe(keyOf('p1', 'm1'))
    expect(console.warn).toHaveBeenCalledWith('[usage] 维度名称解析失败（回退原始键）:', expect.any(Error))
  })

  it('小说记录读取失败时同样回退原始键，模型名解析不受影响', async () => {
    mockListNovelRecords.mockRejectedValue(new Error('config.json 损坏'))
    mockQueryUsage.mockResolvedValue([summary(keyOf('p1', 'n1'))])

    const result = await query(queryParams({ groupBy: ['provider', 'novel'] }))

    // 模型名源已解析成功（读取顺序在前），小说段回落原始键
    expect(result.rows[0].label).toBe(keyOf('供应商一', 'n1'))
    expect(console.warn).toHaveBeenCalled()
  })

  it('未知功能键与无模型供应商不阻断翻译（缺失段回落原始键）', async () => {
    mockQueryUsage.mockResolvedValue([summary(keyOf('p4', 'unknown-feature'))])

    const result = await query(queryParams({ groupBy: ['provider', 'feature'] }))

    expect(result.rows[0].label).toBe(keyOf('供应商四', 'unknown-feature'))
  })

  it('只按 novel 分组时不读 models.json（维度按需解析）', async () => {
    mockQueryUsage.mockResolvedValue([summary('n1')])
    await query(queryParams({ groupBy: ['novel'] }))
    expect(mockReadModelsFile).not.toHaveBeenCalled()
    expect(mockListNovelRecords).toHaveBeenCalledWith('/workspace', '/cfg/config.json')
  })
})
