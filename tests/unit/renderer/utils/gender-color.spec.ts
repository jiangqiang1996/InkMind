/**
 * 性别色点取色（renderer/utils/gender-color）：出厂映射、未知取值哈希回退与空值让位。
 * 纯函数级用例；常量经 setAppConstants 覆盖后必须还原，避免污染其它用例。
 */
import { describe, it, expect, afterEach } from 'vitest'
import { C, setAppConstants } from '@shared/app-config'
import type { AppConstants } from '@shared/app-constants'
import { genderColorVar, genderTone } from '@/renderer/utils/gender-color'
import { categoricalHueOf } from '@/renderer/utils/categorical-color'

const FACTORY = C()

afterEach(() => {
  setAppConstants(FACTORY)
})

describe('genderTone', () => {
  it('出厂映射：男=sky、女=pink、其他=violet；首尾空白归一', () => {
    expect(genderTone('男')).toBe('sky')
    expect(genderTone('女')).toBe('pink')
    expect(genderTone(' 其他 ')).toBe('violet')
  })

  it('空值返回 null（不渲染色点）', () => {
    expect(genderTone('')).toBeNull()
    expect(genderTone('   ')).toBeNull()
    expect(genderTone(null)).toBeNull()
    expect(genderTone(undefined)).toBeNull()
  })

  it('自定义取值按文本稳定哈希取色；映射表里的非法色相名同样回退', () => {
    expect(genderTone('双性')).toBe(categoricalHueOf('双性'))
    setAppConstants({
      ...FACTORY,
      characterGraph: { ...FACTORY.characterGraph, genderTones: { 男: '不存在的色相' } },
    } as AppConstants)
    expect(genderTone('男')).toBe(categoricalHueOf('男'))
  })
})

describe('genderColorVar', () => {
  it('命中映射返回分类色板 CSS 变量；空值返回 null', () => {
    expect(genderColorVar('男')).toBe('var(--ink-cat-sky)')
    expect(genderColorVar('')).toBeNull()
  })
})
