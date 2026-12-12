// usage-ledger 保留期清理回归（F7）：超 retentionDays 的月份台账在首次 append 时被删除，
// 保留期内文件与当期写入不受影响；清理后查询不再含超期记录。
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtemp, mkdir, readdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { rmWithRetry } from '../../helpers/cleanup'

const state = vi.hoisted(() => ({ userData: '' }))
vi.mock('electron', () => ({ app: { getPath: vi.fn(() => state.userData) } }))
import { appendUsage, queryUsage } from '../../../src/main/usage/usage-ledger'
import { C } from '../../../src/shared/app-config'

const DAY = 86_400_000

/** UTC 月份键（与台账文件命名同口径）：offset 为相对当前月的月偏移。
 *  先锚定 UTC 1 日再偏移——月末（如 10/31）直接 setUTCMonth(-1) 会回滚成 10/1，
 *  得到与当月相同的键（10/31 −1 月 → 10/1） */
function monthKey(offset: number): string {
  const date = new Date()
  date.setUTCDate(1)
  date.setUTCMonth(date.getUTCMonth() + offset)
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}`
}

/** 某月份键内安全时点：该月 UTC 第 6 天零点（查询按记录 at 归月，夹具时间必须落在键所属月内） */
function monthTime(key: string): number {
  return Date.UTC(Number(key.slice(0, 4)), Number(key.slice(5, 7)) - 1, 6)
}

function record(id: string, at: number) {
  return {
    id, at, feature: 'chat' as const, agentId: null, parentAgentId: null, delegatedByAgentId: null,
    novelId: null, workspaceId: null, sessionId: 's1', taskId: null, provider: 'p1', model: 'm1',
    usage: { input: 1, output: 2, cacheRead: 0 }, source: 'estimated' as const,
  }
}

describe('usage-ledger 保留期清理', () => {
  beforeEach(async () => {
    state.userData = await mkdtemp(join(tmpdir(), 'inkmind-usage-test-'))
  })

  afterEach(async () => {
    await rmWithRetry(state.userData)
  })

  it('首次 append 触发清理：超保留期月份文件删除、保留期内与当期文件留存', async () => {
    const dir = join(state.userData, C().usage.globalDir)
    await mkdir(dir, { recursive: true })
    const staleMonth = monthKey(-24)
    const freshMonth = monthKey(-1)
    await writeFile(join(dir, `usage-${staleMonth}.jsonl`), `${JSON.stringify(record('old', monthTime(staleMonth)))}\n`, 'utf8')
    await writeFile(join(dir, `usage-${freshMonth}.jsonl`), `${JSON.stringify(record('mid', monthTime(freshMonth)))}\n`, 'utf8')

    const now = Date.now()
    await appendUsage(record('new', now))

    const names = await readdir(dir)
    expect(names).not.toContain(`usage-${staleMonth}.jsonl`)
    expect(names).toContain(`usage-${freshMonth}.jsonl`)
    expect(names).toContain(`usage-${monthKey(0)}.jsonl`)

    // 超期记录随文件删除退出查询；保留期内与当期记录仍在
    const rows = await queryUsage({ startMs: 0, endMs: now + DAY, scope: 'all', groupBy: ['month'] })
    const counts = new Map(rows.map(row => [row.key, row.count]))
    expect(counts.get(staleMonth)).toBeUndefined()
    expect(counts.get(freshMonth)).toBe(1)
    expect(counts.get(monthKey(0))).toBe(1)
  })
})
