// 小说卡片封面占位：由书名派生一对分类色相，生成确定性的双色渐变 + 书名首字。
// 取舍：真实封面要读取「设计/封面设计」产物（新 IPC/新数据面），本函数只做纯装饰，
// 不引入任何新数据源；同一本书每次渲染同色（seed 恒定）、不同书颜色分散（哈希打散）。
// 色相取值来自 L4 分类色板（variables.scss --ink-cat-*），颜色即数据、单源可查。
import type { NovelItem } from '@shared/types'
import { fnv1a32 } from './stable-hash'

/** 渐变端点：CSS 变量名（值在 variables.scss 的 L4 分类色板，随亮暗主题解析） */
interface CoverTone {
  from: string
  to: string
}

/** 6 组双色相（色相相距远、明度接近，叠加后仍是清楚的双色渐变而非糊成一团）。
 *  导出供对账单测（theme-sync）使用：占位首字对比度按本色板逐端点核算 */
export const COVER_TONES: readonly CoverTone[] = [
  { from: '--ink-cat-teal', to: '--ink-cat-sky' },
  { from: '--ink-cat-violet', to: '--ink-cat-blue' },
  { from: '--ink-cat-orange', to: '--ink-cat-red' },
  { from: '--ink-cat-emerald', to: '--ink-cat-teal' },
  { from: '--ink-cat-fuchsia', to: '--ink-cat-violet' },
  { from: '--ink-cat-amber', to: '--ink-cat-orange' },
]

/** 取卡片封面色（seed 用书名：书名是展示身份，同名跨会话/跨机器恒同色——
 *  目录 id 是随机 hex（constants app.novelDirId），拿它做种会让同名书每次重建换色、
 *  视觉基线不可复现；书名为空时才退化为 id）。改名即换色：配色跟随展示身份。 */
export function coverToneOf(novel: Pick<NovelItem, 'id' | 'name'>): CoverTone {
  const seed = novel.name.trim() || novel.id
  return COVER_TONES[fnv1a32(seed) % COVER_TONES.length]
}

/** 封面上的首字：取书名首字符（去掉首尾空白后），空名回落占位字 */
export function coverGlyphOf(name: string): string {
  const trimmed = name.trim()
  return trimmed === '' ? '墨' : trimmed.charAt(0)
}
