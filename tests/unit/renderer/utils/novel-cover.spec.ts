/**
 * 小说卡封面占位单测（src/renderer/utils/novel-cover.ts）
 * 覆盖：确定性（同 seed 恒同色）、分散性（不同 seed 命中多组色）、
 * 空名回落、首字取值（跳过空白/取首个可见字符）、书名优先于 id（同名跨会话恒同色）。
 * 该模块只做纯装饰：不读盘、不新增数据源（真实封面属另一条链路）。
 */
import { describe, it, expect } from 'vitest'
import { coverGlyphOf, coverToneOf } from '@/renderer/utils/novel-cover'

describe('coverToneOf', () => {
  it('同一 seed 恒同色（跨调用确定性）', () => {
    const novel = { id: 'abc-123', name: '长夜行' }
    expect(coverToneOf(novel)).toEqual(coverToneOf(novel))
  })

  it('色点取分类色板的 CSS 变量名（组件侧只放 var()，不写裸色值）', () => {
    const tone = coverToneOf({ id: 'n1', name: '长夜行' })
    expect(tone.from.startsWith('--ink-cat-')).toBe(true)
    expect(tone.to.startsWith('--ink-cat-')).toBe(true)
    expect(tone.from).not.toBe(tone.to)
  })

  it('书名优先于 id：同名书换实现 id（随机目录名）不换色，跨会话/跨机器可复现', () => {
    // 目录 id 是随机 hex（app.novelDirId）：拿它做种会让同名书每次重建换色、视觉基线不可复现
    expect(coverToneOf({ id: 'ink-a1b2c3', name: '归雁楼' })).toEqual(coverToneOf({ id: 'ink-9f8e7d', name: '归雁楼' }))
  })

  it('书名为空（纯空白）时退化为 id 派生，恒有一色', () => {
    const empty = { id: 'ink-ff00aa', name: '   ' }
    expect(coverToneOf(empty)).toEqual(coverToneOf(empty))
    expect(coverToneOf(empty).from.startsWith('--ink-cat-')).toBe(true)
  })

  it('不同书名分散到多组色（不是全落同一组）', () => {
    const names = ['长夜行', '归雁楼', '星屑馆杀人事件', '春山如笑', '雪落无声', '未命名小说', '山河故人', '铁马冰河']
    const seen = new Set(names.map(name => `${coverToneOf({ id: '', name }).from}→${coverToneOf({ id: '', name }).to}`))
    expect(seen.size).toBeGreaterThanOrEqual(3)
  })
})

describe('coverGlyphOf', () => {
  it('取书名首个可见字符', () => {
    expect(coverGlyphOf('长夜行')).toBe('长')
    expect(coverGlyphOf('  雪落无声')).toBe('雪')
  })

  it('空名/纯空白回落占位字', () => {
    expect(coverGlyphOf('')).toBe('墨')
    expect(coverGlyphOf('   ')).toBe('墨')
  })

  it('英文与数字书名同样取首字符', () => {
    expect(coverGlyphOf('InkMind')).toBe('I')
    expect(coverGlyphOf('2049 编年')).toBe('2')
  })
})
