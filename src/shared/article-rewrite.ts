// 文章重写选项 → 中文提示词的单一来源（跨进程契约层，Electron-free）
// main/ipc/agent.ts 拼装实际发给模型的指令、renderer 的 ArticleRewriteDialog 展示预览摘要，
// 两侧共用本模块，杜绝标签映射与首行文案双写漂移（审查发现渲染层预览首行与主进程实际指令曾不一致）
// 取值真源 defaults/constants.json articleRewrite 段（惰性读取，禁止模块顶层 C()；快照替换后派生集合自动失效）
//
// 重写选项类型单一来源为 types/writing.ts（IPC 契约 ArticleRewriteRequest 同用）；此处 re-export 保持本模块消费方路径不变
import type { ArticleRewriteOptions } from './types/writing.js'
import { C } from './app-config.js'
export type { ArticleRewriteOptions }

/** 模板插值：'长度调整为 {percent}%' + { percent: 100 } → '长度调整为 100%'；未知占位符原样保留 */
function interpolate(template: string, vars: Record<string, string | number>): string {
  return template.replace(/\{(\w+)\}/g, (match, name: string) =>
    Object.prototype.hasOwnProperty.call(vars, name) ? String(vars[name]) : match)
}

/** 文章重写选项 → 中文标签映射（键应穷尽各自联合；配置侧为宽松 Record，as 断言不做编译期穷尽校验，
 *  工作空间覆盖缺键时由 labelOf 的运行时兜底回退枚举值本身，杜绝「undefined」注入指令）。
 *  lengthControl 的 'custom' 分支按百分比插值，不在 lengthLabels() 中（见 buildArticleRewriteInstruction）。
 *  与 ArticleRewriteDialog.vue 的选择卡片选项数组（styleOptions 等）是有意双轨文案：卡片 label 求短
 *  （如「华丽」），本映射用于指令摘要求完整（如「华丽优美」）——修改任一侧文案时注意展示与指令摘要
 *  的语义对应；扩展枚举值须同步两侧 Record 与 constants articleRewrite 段 */
export function styleLabels(): Readonly<Record<ArticleRewriteOptions['style'], string>> {
  return C().articleRewrite.style as Readonly<Record<ArticleRewriteOptions['style'], string>>
}
export function perspectiveLabels(): Readonly<Record<ArticleRewriteOptions['perspective'], string>> {
  return C().articleRewrite.perspective as Readonly<Record<ArticleRewriteOptions['perspective'], string>>
}
export function tenseLabels(): Readonly<Record<ArticleRewriteOptions['tense'], string>> {
  return C().articleRewrite.tense as Readonly<Record<ArticleRewriteOptions['tense'], string>>
}
export function lengthLabels(): Readonly<Record<Exclude<ArticleRewriteOptions['lengthControl'], 'custom'>, string>> {
  return C().articleRewrite.length as Readonly<Record<Exclude<ArticleRewriteOptions['lengthControl'], 'custom'>, string>>
}

/** 标签映射键 → 合法值集合（按配置快照缓存：快照替换即失效重建，与 types/agent.ts agentIds 同款）；
 *  extra 为附加合法值（lengthValues 的 'custom' 等，不在标签映射内） */
const valuesCache = new WeakMap<object, ReadonlySet<string>>()

function valuesOf(labels: object, extra?: readonly string[]): ReadonlySet<string> {
  let cache = valuesCache.get(labels)
  if (!cache) {
    cache = new Set(extra ? [...Object.keys(labels), ...extra] : Object.keys(labels))
    valuesCache.set(labels, cache)
  }
  return cache
}

/** 文章重写选项合法值集合（由标签映射键派生，避免与标签映射键硬编码漂移）；lengthControl 额外含 'custom'（自定义百分比，不在 lengthLabels() 中） */
export function styleValues(): ReadonlySet<string> {
  return valuesOf(styleLabels())
}
export function perspectiveValues(): ReadonlySet<string> {
  return valuesOf(perspectiveLabels())
}
export function tenseValues(): ReadonlySet<string> {
  return valuesOf(tenseLabels())
}
export function lengthValues(): ReadonlySet<string> {
  return valuesOf(lengthLabels(), ['custom'])
}

/** customLengthPercent 生效域：滑块约束域 [50, 200]，main 校验区间外拒绝，展示侧钳制保证摘要恒落在生效域内。
 *  ArticleRewriteDialog.vue 的滑块 :min/:max 直接消费本组值（单一来源，改域值两侧自动同步） */
export function customLengthMin(): number {
  return C().articleRewrite.customLengthMin
}
export function customLengthMax(): number {
  return C().articleRewrite.customLengthMax
}
/** customLengthPercent 缺省值：main 侧 IPC 校验缺省与本模块钳制共用（禁止双写 100） */
export function customLengthDefault(): number {
  return C().articleRewrite.customLengthDefault
}

/**
 * 拼装文章重写指令（main 实际发送与 renderer 预览共用，保证逐字一致）。
 * 骨架与自定义长度标签真源 defaults/constants.json articleRewrite.instruction / customLengthLabel
 * （与 fileOutputInstructions 同口径：文案随工作空间覆盖调整，代码不复写）；
 * custom 长度按 [50, 200] 钳制后插值。
 */
export function buildArticleRewriteInstruction(options: ArticleRewriteOptions): string {
  // 非有限值（NaN/Infinity）兜底缺省：customLengthPercent 为可选 number，编译期不防 NaN，
  // 不兜底会产出「长度调整为NaN%」注入模型指令
  const rawPercent = options.customLengthPercent
  const finitePercent = typeof rawPercent === 'number' && Number.isFinite(rawPercent) ? rawPercent : customLengthDefault()
  const customPercent = Math.min(customLengthMax(), Math.max(customLengthMin(), finitePercent))
  const lengthLabel = options.lengthControl === 'custom'
    ? interpolate(C().articleRewrite.customLengthLabel, { percent: customPercent })
    : labelOf(lengthLabels(), options.lengthControl)
  return interpolate(C().articleRewrite.instruction, {
    style: labelOf(styleLabels(), options.style),
    perspective: labelOf(perspectiveLabels(), options.perspective),
    tense: labelOf(tenseLabels(), options.tense),
    length: lengthLabel,
  })
}

/** 标签读取单点：配置缺键（工作空间覆盖层漂移）时回退枚举值本身，杜绝「undefined」注入指令/预览 */
function labelOf(labels: Readonly<Record<string, string>>, value: string): string {
  return labels[value] ?? value
}
