// WAI-ARIA radiogroup 键盘导航的目标下标（roving tabindex 单一实现）。
// 组内只保留一个 Tab 停点：方向键换选并带走焦点（←/↑ 上一项、→/↓ 下一项、取模环绕、
// Home/End 首/尾）。四个消费点（排序分段/思考档位标签/主题选择/模板卡片网格）共用同一契约。

/** radiogroup 导航键集合（命中才接管，其余按键让位浏览器默认行为）；仅本模块消费 */
const RADIOGROUP_NAV_KEYS: readonly string[] = ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End']

/**
 * 计算导航目标下标。
 * @param key 事件键名
 * @param count 选项总数（0 = 空组，返回 null）
 * @param current 当前选中下标（未选中 = -1，方向键从第 0 项起算）
 * @returns 目标下标；非导航键或空组返回 null（调用方不消费、不 preventDefault）
 */
export function radiogroupNextIndex(key: string, count: number, current: number): number | null {
  if (!RADIOGROUP_NAV_KEYS.includes(key)) return null
  if (count === 0) return null
  if (key === 'Home') return 0
  if (key === 'End') return count - 1
  const step = key === 'ArrowLeft' || key === 'ArrowUp' ? -1 : 1
  return ((current < 0 ? 0 : current) + step + count) % count
}
