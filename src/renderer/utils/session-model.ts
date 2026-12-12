// 会话临时模型数据源（右侧三处对话共用）：可用模型清单 + 下拉选项合成。
// 清单口径与设置页绑定数据源同源（settings.modelList 全量，含目录合成只读模型；
// provider 名经 providerList 映射，目录供应商名由主进程合成下发，无需渲染层硬编码）。
import type { Model } from '@shared/types'

export interface SessionModelOption {
  label: string
  value: string
}

export interface SessionModelEntry {
  providerId: string
  providerName: string
  /** 模型短 id（完整引用首个冒号之后，与主进程 parseModelRef 同口径） */
  modelId: string
  label: string
  contextWindow?: number
  /** 该模型的思考档位能力表（目录派生/用户声明）：档位选择器选项的唯一数据源，零 model_id 写死 */
  reasoningEfforts?: Record<string, string | null>
}

/** 完整引用按首个冒号切分（主进程 parseModelRef 同口径）；形态非法返回 null */
export function splitSessionModelRef(ref: string): { provider: string; model: string } | null {
  const trimmed = ref.trim()
  const separator = trimmed.indexOf(':')
  if (separator <= 0 || separator === trimmed.length - 1) return null
  return { provider: trimmed.slice(0, separator), model: trimmed.slice(separator + 1) }
}

/** 下拉选项标签（与设置页默认模型下拉同口径：`${providerName} / ${label}`） */
export function sessionModelOptionLabel(providerName: string, label: string): string {
  return providerName ? `${providerName} / ${label}` : label
}

/** 加载会话模型选项：modelList 原序保留（与设置页一致），失败抛错由调用方转中文提示 */
export async function loadSessionModelOptions(): Promise<{ options: SessionModelOption[]; byId: Map<string, SessionModelEntry> }> {
  const [modelsResult, providers] = await Promise.all([
    window.inkmind.settings.modelList(),
    window.inkmind.settings.providerList(),
  ])
  const providerNames = new Map(providers.map(provider => [provider.id, provider.name]))
  // 非法条目（null/缺 id/空 id）先剔除
  const models: Model[] = (Array.isArray(modelsResult?.models) ? modelsResult.models : [])
    .filter(model => model && typeof model.id === 'string' && model.id)
  const options: SessionModelOption[] = []
  const byId = new Map<string, SessionModelEntry>()
  for (const model of models) {
    if (!model || typeof model.id !== 'string' || !model.id) continue
    const providerName = providerNames.get(model.providerId) ?? model.providerName ?? model.providerId
    const split = splitSessionModelRef(model.id)
    const entry: SessionModelEntry = {
      providerId: model.providerId,
      providerName,
      modelId: split ? split.model : model.id,
      label: model.label || model.name || model.id,
      ...(typeof model.contextWindow === 'number' && Number.isFinite(model.contextWindow) && model.contextWindow > 0
        ? { contextWindow: model.contextWindow }
        : {}),
      ...(model.reasoningEfforts === undefined ? {} : { reasoningEfforts: model.reasoningEfforts }),
    }
    options.push({ label: sessionModelOptionLabel(providerName, entry.label), value: model.id })
    byId.set(model.id, entry)
  }
  return { options, byId }
}
