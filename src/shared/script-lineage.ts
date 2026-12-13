// 剧本血缘状态（纯逻辑）：〔改编自〕/〔已小说化〕的关系判定与展示文案。
// 指纹由宿主计算（hashString 前 8 位即可满足变更检测）；本模块只回答「记录值与当前值是否一致」。
import type { ScriptLinkRef } from './script-format.js'

export type ScriptLineageState = 'in-sync' | 'stale' | 'missing' | 'unknown'

export interface ScriptLineageRefStatus {
  path: string
  recordedHash: string
  currentHash: string | null
  state: ScriptLineageState
}

export interface ScriptLineageStatus {
  sources: ScriptLineageRefStatus[]
  novelized: ScriptLineageRefStatus[]
}

/** 指纹归一（大小写不敏感、只取前缀；记录常见 8 位，当前值可能更长） */
function hashMatches(recorded: string, current: string): boolean {
  const left = recorded.toLowerCase()
  const right = current.toLowerCase()
  return right === left || right.startsWith(left) || left.startsWith(right)
}

/** 单条血缘判定 */
export function scriptLineageRefStatus(
  ref: ScriptLinkRef,
  currentHash: string | null,
): ScriptLineageRefStatus {
  if (!ref.hash) return { path: ref.path, recordedHash: ref.hash, currentHash, state: 'unknown' }
  if (currentHash === null) return { path: ref.path, recordedHash: ref.hash, currentHash, state: 'missing' }
  return {
    path: ref.path,
    recordedHash: ref.hash,
    currentHash,
    state: hashMatches(ref.hash, currentHash) ? 'in-sync' : 'stale',
  }
}

/** 状态展示文案（场次导航与导出面板共用） */
export function scriptLineageLabel(state: ScriptLineageState): string {
  if (state === 'in-sync') return '已同步'
  if (state === 'stale') return '源已更新'
  if (state === 'missing') return '文件缺失'
  return '未记录版本'
}
