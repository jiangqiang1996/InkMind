// 性别色点取色：性别取值 → 分类色相。目录树（以及任何需要按性别着色的界面）共用本入口。
// 映射真源 constants.characterGraph.genderTones（出厂 男=sky / 女=pink / 其他=violet）；
// 自定义取值（作者/模型写的其它词）按文本稳定哈希取色——同一取值恒同色，跨会话稳定。
// 组件侧只经本模块取 CSS 变量引用，不写裸色值（「颜色即数据」）。
import { C } from '@shared/app-config'
import { CATEGORICAL_HUES, categoricalHueOf, categoricalVar, type CategoricalHue } from './categorical-color'

/** 性别 → 分类色相；空值返回 null（不渲染色点） */
export function genderTone(gender: string | null | undefined): CategoricalHue | null {
  const value = (gender ?? '').trim()
  if (value === '') return null
  const mapped = C().characterGraph.genderTones[value]
  // 常量可被工作空间覆盖：未知色相名不直接进 CSS（会得到无效颜色），回退到稳定哈希取色
  if (mapped !== undefined && (CATEGORICAL_HUES as readonly string[]).includes(mapped)) {
    return mapped as CategoricalHue
  }
  return categoricalHueOf(value)
}

/** 性别色点的 CSS 颜色引用；空值返回 null（不渲染） */
export function genderColorVar(gender: string | null | undefined): string | null {
  const tone = genderTone(gender)
  return tone === null ? null : categoricalVar(tone)
}
