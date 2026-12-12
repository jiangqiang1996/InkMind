import type { SaveState } from '../stores/editor'

/** 保存状态 → 展示文案：头部徽章与底部状态栏共用的单一事实来源 */
export const SAVE_STATE_LABELS: Record<SaveState, string> = {
  clean: '无变更',
  dirty: '待保存',
  saving: '保存中',
  saved: '已保存',
}
