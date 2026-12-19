import { app } from 'electron'
import { appendFile, mkdir, readdir, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { C } from '../../shared/app-config.js'
import type { UsageRecord, UsageQuery, UsageSummary, UsageGroupBy } from '../../shared/types/usage.js'
function usageDir(): string { return join(app.getPath('userData'), C().usage.globalDir) }
function validNumber(value: unknown): value is number { return typeof value === 'number' && Number.isFinite(value) && value >= 0 }

/** groupBy 组合键分段分隔符。分隔符常量由 joinUsageKey/splitUsageKey 单一实现消费：
 *  段值先 encodeURIComponent 转义再拼接，值含 '|' 或 '%' 时两侧分段仍不错位 */
export const USAGE_KEY_SEPARATOR = '|'

/** 组合键组装（queryUsage 组装与 ipc/usage.ts 拆解共用单一实现）：
 *  段值转义后拼接，空键（单维度空值）回落 'all' 聚合键 */
export function joinUsageKey(parts: readonly string[]): string {
  return parts.map(part => encodeURIComponent(part)).join(USAGE_KEY_SEPARATOR) || 'all'
}

/** joinUsageKey 的逆运算：分隔符切段后逐段解码；非转义残段（手工键、异常字符）回退原文不抛错 */
export function splitUsageKey(key: string): string[] {
  return key.split(USAGE_KEY_SEPARATOR).map(part => {
    try {
      return decodeURIComponent(part)
    } catch {
      return part
    }
  })
}

let queue: Promise<void> = Promise.resolve()
const seenIds = new Set<string>()
let loadedIds = false
/** 解析后全量行缓存（队列内串行访问天然安全）：用量面板轮询/多次分组查询不再
 *  每次 O(全部记录) 重读重解析数月台账；append 增量推入、prune 删文件即整体失效 */
let rowCache: UsageRecord[] | null = null
let pruned = false
function ensureQueueRecovery(): void { queue = queue.catch(() => {}) }
async function ensureUsageDir(): Promise<void> { await mkdir(usageDir(), { recursive: true }) }
/** 保留期清理（usage.retentionDays 真源）：按月文件粒度删除超期台账（记录级重写文件得不偿失），
 *  删除后重置 id 去重集（下次 readAll 按剩余文件重建）；每进程首次 append 触发一次，失败留痕不阻断记账 */
async function pruneExpired(): Promise<void> {
  const cutoffMs = Date.now() - C().usage.retentionDays * C().usage.millisecondsPerDay
  const cutoff = new Date(cutoffMs)
  const cutoffMonth = `${cutoff.getUTCFullYear()}-${String(cutoff.getUTCMonth() + 1).padStart(2, '0')}`
  for (const file of (await files()).list) {
    const month = file.slice(file.lastIndexOf('usage-') + 6, file.lastIndexOf('.'))
    if (month >= cutoffMonth) continue
    await rm(file, { force: true })
    seenIds.clear()
    loadedIds = false
    rowCache = null
    console.log(`[usage-ledger] 超保留期用量台账已清理: ${month}（retentionDays=${C().usage.retentionDays}）`)
  }
}
/** feature 白名单由 C().usage.ui.features 键集派生（UsageFeature 类型/展示标签/校验三处
 *  不再平行维护——constants 新增 feature 后校验自动放行）；source 联合校验同款防负值 at
 *  按 1969 月份落盘异常文件 */
function validRecord(value: unknown): value is UsageRecord {
  if (!value || typeof value !== 'object') return false
  const r = value as UsageRecord
  return typeof r.id === 'string' && r.id.length > 0
    && typeof r.at === 'number' && Number.isFinite(r.at) && r.at >= 0
    && typeof r.sessionId === 'string' && typeof r.provider === 'string' && typeof r.model === 'string'
    && Object.hasOwn(C().usage.ui.features, r.feature)
    && (r.source === 'provider' || r.source === 'estimated')
    && r.usage !== undefined && ['input','output','cacheRead'].every(key => validNumber((r.usage as Record<string, unknown>)[key]))
}
async function files(): Promise<{ list: string[]; complete: boolean }> {
  try {
    const list = (await readdir(usageDir())).filter(name => /^usage-\d{4}-\d{2}\.jsonl$/.test(name)).map(name => join(usageDir(), name))
    return { list, complete: true }
  } catch (error) {
    // 首启目录不存在（ENOENT）属正常；其余 I/O 失败（权限/占用/磁盘错误）不得静默丢整月台账，也不得钉死空缓存
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      console.warn('[usage-ledger] 用量目录读取失败，本次台账按空处理:', error)
      return { list: [], complete: false }
    }
    return { list: [], complete: true }
  }
}
async function readAll(): Promise<UsageRecord[]> {
  if (rowCache) return rowCache
  const out: UsageRecord[] = []
  let complete = true
  const listing = await files()
  if (!listing.complete) complete = false
  for (const file of listing.list) {
    let text = ''
    try {
      text = await readFile(file, 'utf8')
    } catch (error) {
      // 文件已列入清单却读不到：除日志留痕外不落缓存，后续查询重读补齐（读失败不得钉死缺口）
      complete = false
      console.warn(`[usage-ledger] 台账文件读取失败，跳过该文件: ${file}`, error)
      continue
    }
    for (const line of text.split(/\r?\n/)) {
      if (!line.trim()) continue
      try {
        const value: unknown = JSON.parse(line)
        if (validRecord(value)) { out.push(value); seenIds.add(value.id) }
        else console.warn('[usage-ledger] 跳过无效用量记录')
      } catch { console.warn('[usage-ledger] 跳过损坏用量记录') }
    }
  }
  // 仅完整扫描后记账并落缓存：目录/文件读取失败时本次结果可能少算，后续查询与 append 均须重读补齐
  if (complete) {
    loadedIds = true
    rowCache = out
  }
  return out
}
export function appendUsage(record: UsageRecord): Promise<void> {
  if (!validRecord(record)) return Promise.reject(new Error('用量记录参数无效'))
  ensureQueueRecovery()
  queue = queue.then(async () => {
    if (!pruned) {
      pruned = true
      await pruneExpired().catch(error => console.warn('[usage-ledger] 保留期清理失败:', error))
    }
    if (!loadedIds) await readAll()
    if (seenIds.has(record.id)) return
    await ensureUsageDir()
    const date = new Date(record.at); const month = `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}`
    await appendFile(join(usageDir(), `usage-${month}.jsonl`), `${JSON.stringify(record)}\n`, 'utf8')
    seenIds.add(record.id)
    // 缓存增量推入：查询侧不再为刚追加的单条记录整库重读
    if (rowCache) rowCache.push(record)
  })
  return queue
}
/** groupBy 维度 → 记录段值（switch 查表，替代六层嵌套三元） */
function groupPart(dimension: UsageGroupBy, row: UsageRecord, date: Date): string {
  switch (dimension) {
    case 'day': return date.toISOString().slice(0, 10)
    case 'month': return date.toISOString().slice(0, 7)
    case 'feature': return row.feature
    case 'model': return row.model
    case 'provider': return row.provider
    case 'novel': return row.novelId ?? ''
    case 'agent': return row.agentId ?? ''
  }
}

export function queryUsage(query: UsageQuery): Promise<UsageSummary[]> {
  if (!Number.isFinite(query.startMs) || !Number.isFinite(query.endMs) || query.startMs > query.endMs) return Promise.reject(new Error('用量查询时间范围无效'))
  ensureQueueRecovery()
  // readAll 纳入队列：队列外读取与并发 append 交叠可能读到半截行误报损坏
  const task = queue.then(async () => {
    const rows = (await readAll()).filter(r => r.at >= query.startMs && r.at < query.endMs && (query.scope === 'all' || (query.scope === 'workspace' && r.workspaceId === query.scopeId) || (query.scope === 'novel' && r.novelId === query.scopeId) || (query.scope === 'agent' && r.agentId === query.scopeId)))
    const map = new Map<string, UsageSummary>()
    for (const row of rows) {
      const date = new Date(row.at)
      const key = joinUsageKey(query.groupBy.map(g => groupPart(g, row, date)))
      const item = map.get(key) ?? { key, count: 0, usage: { input: 0, output: 0, cacheRead: 0 } }
      item.count++
      item.usage.input += row.usage.input
      item.usage.output += row.usage.output
      item.usage.cacheRead += row.usage.cacheRead
      map.set(key, item)
    }
    return [...map.values()]
  })
  queue = task.then(() => undefined, () => undefined)
  return task
}

/**
 * sessionId 前缀求和（流水线熔断的 token 口径）。
 * 会话 id 恒为 `pipeline:<runId>:<unitKey>`，前缀 `pipeline:<runId>:` 精确圈定本轮全部会话
 * （语义核验会话同前缀故一并计入）；分组维度里没有 sessionId，故此处直接逐行归约。
 */
export function reduceUsageBySessionPrefix(prefix: string): Promise<{ input: number; output: number; cacheRead: number }> {
  ensureQueueRecovery()
  const task = queue.then(async () => {
    const totals = { input: 0, output: 0, cacheRead: 0 }
    for (const row of await readAll()) {
      if (!row.sessionId.startsWith(prefix)) continue
      totals.input += row.usage.input
      totals.output += row.usage.output
      totals.cacheRead += row.usage.cacheRead
    }
    return totals
  })
  queue = task.then(() => undefined, () => undefined)
  return task
}

