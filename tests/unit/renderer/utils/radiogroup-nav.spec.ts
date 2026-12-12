/**
 * radiogroup 键盘导航单测（src/renderer/utils/radiogroup-nav.ts）
 * 契约：非导航键与空组返回 null（调用方让位浏览器默认行为）；Home/End 首/尾；
 * ←/↑ 上一项、→/↓ 下一项；未选中（-1）方向键从第 0 项起算；取模环绕。
 */
import { describe, it, expect } from 'vitest'
import { radiogroupNextIndex } from '@/renderer/utils/radiogroup-nav'

describe('radiogroupNextIndex', () => {
  it('非导航键返回 null（不接管、不 preventDefault）', () => {
    expect(radiogroupNextIndex('Enter', 3, 0)).toBeNull()
    expect(radiogroupNextIndex('Tab', 3, 0)).toBeNull()
    expect(radiogroupNextIndex('a', 3, 0)).toBeNull()
  })

  it('空组返回 null', () => {
    expect(radiogroupNextIndex('ArrowRight', 0, -1)).toBeNull()
    expect(radiogroupNextIndex('Home', 0, -1)).toBeNull()
  })

  it('Home/End 直达首尾', () => {
    expect(radiogroupNextIndex('Home', 4, 2)).toBe(0)
    expect(radiogroupNextIndex('End', 4, 2)).toBe(3)
  })

  it('→/↓ 下一项，←/↑ 上一项', () => {
    expect(radiogroupNextIndex('ArrowRight', 4, 1)).toBe(2)
    expect(radiogroupNextIndex('ArrowDown', 4, 1)).toBe(2)
    expect(radiogroupNextIndex('ArrowLeft', 4, 2)).toBe(1)
    expect(radiogroupNextIndex('ArrowUp', 4, 2)).toBe(1)
  })

  it('未选中（-1）：以第 0 项为基准按方向步进（→ 下一项、← 环绕到末项）', () => {
    expect(radiogroupNextIndex('ArrowRight', 3, -1)).toBe(1)
    expect(radiogroupNextIndex('ArrowLeft', 3, -1)).toBe(2)
  })

  it('取模环绕（尾→首、首→尾）', () => {
    expect(radiogroupNextIndex('ArrowRight', 3, 2)).toBe(0)
    expect(radiogroupNextIndex('ArrowLeft', 3, 0)).toBe(2)
  })
})
