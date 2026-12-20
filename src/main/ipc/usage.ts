import { ipcMain } from 'electron'
import { join } from 'node:path'
import { C } from '../../shared/app-config.js'
import { queryUsage, splitUsageKey, USAGE_KEY_SEPARATOR } from '../usage/usage-ledger.js'
import type { UsageQuery, UsageSummary } from '../../shared/types/usage.js'
import { readModelsFile } from '../fs/models-config.js'
import { listNovelRecords } from '../fs/novel-ops.js'
import { getWorkspaceRoot, getAppConfigPath } from '../fs/workspace-init.js'
import { INKMIND_DIR } from '../../shared/protocol.js'
import type { WindowManager } from '../window-manager.js'

const GROUP_DIMENSIONS = ['day', 'month', 'feature', 'model', 'provider', 'novel', 'agent'] as const

function parseQuery(value: unknown): UsageQuery {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('用量查询参数无效')
  const q = value as Partial<UsageQuery>
  if (!Number.isFinite(q.startMs) || !Number.isFinite(q.endMs) || q.startMs! > q.endMs! || !Array.isArray(q.groupBy) || q.groupBy.some(g => !GROUP_DIMENSIONS.includes(g as typeof GROUP_DIMENSIONS[number]))) throw new Error('用量查询参数无效')
  const scopes = ['all', 'workspace', 'novel', 'agent'] as const
  if (!scopes.includes((q.scope ?? 'all') as typeof scopes[number])) throw new Error('用量查询范围无效')
  if (q.scope !== undefined && q.scope !== 'all' && (typeof q.scopeId !== 'string' || !q.scopeId.trim())) throw new Error('用量查询范围无效')
  return { startMs: q.startMs!, endMs: q.endMs!, scope: q.scope ?? 'all', scopeId: q.scopeId, groupBy: q.groupBy as UsageQuery['groupBy'] }
}

interface UsageLabels {
  providers: Record<string, string>
  models: Record<string, string>
  novels: Record<string, string>
}

/** 维度展示名解析：供应商/模型名取 models.json、小说名取 novels.json；
 *  feature 走常量 ui.features、agent 走常量 agents.labels。名称源缺失/损坏时回退原始键，查询不失败。
 *  只解析 groupBy 命中的维度：day/month/feature 无需名称源，此前无条件读取会让
 *  「按日/按月」查询白跑一轮 models.json + listNovels（后者逐本小说统计正文字数 = 全量目录扫描） */
async function resolveLabels(groupBy: UsageQuery['groupBy']): Promise<UsageLabels> {
  const labels: UsageLabels = { providers: {}, models: {}, novels: {} }
  const needModelNames = groupBy.includes('provider') || groupBy.includes('model')
  const needNovelNames = groupBy.includes('novel')
  if (!needModelNames && !needNovelNames) return labels
  try {
    const root = await getWorkspaceRoot()
    if (!root) return labels
    if (needModelNames) {
      const file = await readModelsFile(join(root, INKMIND_DIR, C().paths.modelsFile))
      for (const provider of file.providers) {
        if (typeof provider.name === 'string' && provider.name) labels.providers[provider.id] = provider.name
        for (const model of provider.models ?? []) {
          const name = typeof model.name === 'string' && model.name ? model.name : model.id
          // 同名模型 id 跨供应商冲突时回退 id：宁可显示 id 也不错标他供应商的名字
          if (labels.models[model.id] === undefined) labels.models[model.id] = name
          else if (labels.models[model.id] !== name) labels.models[model.id] = model.id
        }
      }
    }
    if (needNovelNames) {
      // 记录真源 = 应用配置 config.json 的 novels 段（与 workspace IPC 同口径）；工作空间内不落记录副本
      for (const novel of await listNovelRecords(root, getAppConfigPath())) labels.novels[novel.id] = novel.name
    }
  } catch (err) {
    console.warn('[usage] 维度名称解析失败（回退原始键）:', err)
  }
  return labels
}

/** 组合键逐段翻译为展示名（段序与 groupBy 一致；切段解码与 usage-ledger 的 joinUsageKey 同源
 *  splitUsageKey，段值含分隔符/百分号也已转义还原）。
 *  回退口径统一为 `标签 || 原始键`（空串标签视同缺失）；novel/agent 另有空键文案兜底（ui.fallbacks），
 *  此前 ??/||/三级混用在「标签为空串」时行为分裂 */
function ownLabel(map: Record<string, string>, key: string): string | undefined {
  return Object.hasOwn(map, key) ? map[key] : undefined
}

function labelKey(key: string, groupBy: UsageQuery['groupBy'], labels: UsageLabels): string {
  if (key === 'all' || groupBy.length === 0) return key
  const ui = C().usage.ui
  const parts = splitUsageKey(key)
  return groupBy.map((dim, index) => {
    const raw = parts[index] ?? ''
    if (dim === 'provider') return ownLabel(labels.providers, raw) || raw
    if (dim === 'model') return ownLabel(labels.models, raw) || raw
    if (dim === 'novel') return ownLabel(labels.novels, raw) || raw || ui.fallbacks.novel
    if (dim === 'agent') return (ownLabel(C().agents.labels as Record<string, string>, raw) || raw) || ui.fallbacks.agent
    if (dim === 'feature') return ownLabel(ui.features, raw) || raw
    return raw
  }).join(USAGE_KEY_SEPARATOR)
}

export function registerUsageIpc(windowManager: WindowManager): void {
  const channels = C().ipcChannels
  const authorize = (event: Electron.IpcMainInvokeEvent): void => {
    if (!windowManager.isKnownRenderer(event.sender)) throw new Error('窗口未授权访问用量')
  }
  ipcMain.handle(channels.USAGE_QUERY, async (event, data: unknown) => {
    authorize(event)
    const query = parseQuery(data)
    const [labels, rows] = await Promise.all([resolveLabels(query.groupBy), queryUsage(query)])
    const labeled: Array<UsageSummary & { label: string }> = rows.map(row => ({ ...row, label: labelKey(row.key, query.groupBy, labels) }))
    return { success: true, rows: labeled }
  })
}
