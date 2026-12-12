/** 正整数守卫（严格语义）：仅接受 > 0 的整数，其余（0/负数/小数/NaN/字符串）一律 undefined = 「未配置」。
 *  容量与并发等配置字段的消毒单一真源；需要「有限正数取整」的宽松形态请另立命名，不得复用本守卫。 */
export function positiveInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : undefined
}
