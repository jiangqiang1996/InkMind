/**
 * 分类色板取色单测（src/renderer/utils/categorical-color.ts）
 * 覆盖：色相清单与色板 token 一一对应、有序取色的相邻色相相距 ≥100°（色盲友好）、
 * 序号取色的负数/超界回卷、稳定取色对同一文本恒同色且大小写/空白归一、
 * CSS 变量名拼接（fg / soft）。
 * 该模块是「颜色即数据」的取色单点：图谱阵营、导图分支、流水线区块、文档类型共用。
 */
import { describe, it, expect } from 'vitest'
import {
  CATEGORICAL_HUES,
  CATEGORICAL_ORDER,
  categoricalHueAt,
  categoricalHueOf,
  categoricalVar,
} from '@/renderer/utils/categorical-color'

/** 色相近似角度表（与 variables.scss 的色值同源；仅用于验证「相邻序号相距够远」这一性质） */
const HUE_DEGREE: Record<string, number> = {
  red: 0, orange: 28, amber: 38, lime: 84, green: 142, emerald: 160,
  teal: 175, sky: 200, blue: 221, violet: 263, fuchsia: 293, pink: 330,
}

/** 环上最短角距 */
function circularDistance(a: number, b: number): number {
  const diff = Math.abs(a - b) % 360
  return diff > 180 ? 360 - diff : diff
}

describe('色相清单', () => {
  it('12 色相且与色板 token 名一一对应', () => {
    expect(CATEGORICAL_HUES).toHaveLength(12)
    expect(new Set(CATEGORICAL_HUES).size).toBe(12)
  })

  it('有序序列覆盖全部色相（无遗漏、无重复）', () => {
    expect([...CATEGORICAL_ORDER].sort()).toEqual([...CATEGORICAL_HUES].sort())
  })

  it('有序序列相邻色相在环上相距 ≥100°（连续条目不会糊成一片）', () => {
    for (let i = 0; i < CATEGORICAL_ORDER.length; i++) {
      const current = HUE_DEGREE[CATEGORICAL_ORDER[i]]
      const next = HUE_DEGREE[CATEGORICAL_ORDER[(i + 1) % CATEGORICAL_ORDER.length]]
      const distance = circularDistance(current, next)
      expect(distance, `${CATEGORICAL_ORDER[i]} → ${CATEGORICAL_ORDER[(i + 1) % CATEGORICAL_ORDER.length]} 仅 ${distance}°`)
        .toBeGreaterThanOrEqual(100)
    }
  })
})

describe('categoricalHueAt', () => {
  it('按序号取色且可回卷（负数/超界/小数/非有限值都安全）', () => {
    expect(categoricalHueAt(0)).toBe(CATEGORICAL_ORDER[0])
    expect(categoricalHueAt(12)).toBe(CATEGORICAL_ORDER[0])
    expect(categoricalHueAt(-1)).toBe(CATEGORICAL_ORDER[11])
    expect(categoricalHueAt(-13)).toBe(CATEGORICAL_ORDER[11])
    expect(categoricalHueAt(2.9)).toBe(CATEGORICAL_ORDER[2])
    expect(categoricalHueAt(Number.NaN)).toBe(CATEGORICAL_ORDER[0])
    expect(categoricalHueAt(Number.POSITIVE_INFINITY)).toBe(CATEGORICAL_ORDER[0])
  })

  it('前 12 个序号两两不同（同屏条目可区分）', () => {
    const first = Array.from({ length: 12 }, (_, i) => categoricalHueAt(i))
    expect(new Set(first).size).toBe(12)
  })
})

describe('categoricalHueOf', () => {
  it('同一文本恒同色，跨调用稳定', () => {
    expect(categoricalHueOf('正道')).toBe(categoricalHueOf('正道'))
    expect(categoricalHueOf('魔道')).toBe(categoricalHueOf('魔道'))
  })

  it('大小写与首尾空白归一（同一阵营写法不同也同色）', () => {
    expect(categoricalHueOf('  Immortal  ')).toBe(categoricalHueOf('immortal'))
  })

  it('空串与纯空白取序列首色（未登记角色的中性落点）', () => {
    expect(categoricalHueOf('')).toBe(CATEGORICAL_ORDER[0])
    expect(categoricalHueOf('   ')).toBe(CATEGORICAL_ORDER[0])
  })

  it('不同阵营分散到多个色相（不是全落同一色）', () => {
    const factions = ['正道', '魔道', '散修', '妖族', '水族', '宗门', '皇族', '佛门']
    const seen = new Set(factions.map(categoricalHueOf))
    expect(seen.size).toBeGreaterThanOrEqual(4)
  })
})

describe('categoricalVar', () => {
  it('fg 与 soft 两种档位的变量名拼接', () => {
    expect(categoricalVar('teal')).toBe('var(--ink-cat-teal)')
    expect(categoricalVar('teal', 'soft')).toBe('var(--ink-cat-teal-soft)')
    expect(categoricalVar('sky', 'fg')).toBe('var(--ink-cat-sky)')
  })

  it('全部色相都能拼出 fg/soft（与 variables.scss 的定义集一致）', () => {
    for (const hue of CATEGORICAL_HUES) {
      expect(categoricalVar(hue)).toBe(`var(--ink-cat-${hue})`)
      expect(categoricalVar(hue, 'soft')).toBe(`var(--ink-cat-${hue}-soft)`)
    }
  })
})
