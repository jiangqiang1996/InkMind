// 画布右键菜单定位（renderer/utils/context-menu-position）：三张画布共用。
// 契约：整张菜单必须留在容器内（容器 overflow:hidden，靠边时不钳制会裁掉末项）；
// 容器比菜单还小时贴左上边缘并保留最小边距。
import { describe, it, expect } from 'vitest'
import { clampMenuPosition } from '../../../../src/renderer/utils/context-menu-position'

describe('clampMenuPosition', () => {
  it('容器内坐标原样返回', () => {
    const position = clampMenuPosition(40, 60, 4, { width: 800, height: 600 })
    expect(position).toEqual({ x: 40, y: 60 })
  })

  it('贴近右/下缘时回退到整张菜单可见的位置', () => {
    // 4 项：高 = 4 × 34 + 6 × 2 = 148（常量真源 ui.contextMenu）
    const position = clampMenuPosition(790, 590, 4, { width: 800, height: 600 })
    expect(position.x).toBe(800 - 200 - 8)
    expect(position.y).toBe(600 - 148 - 8)
  })

  it('容器小于菜单时贴左上边缘（不出现负坐标）', () => {
    const position = clampMenuPosition(5, 5, 4, { width: 120, height: 100 })
    expect(position).toEqual({ x: 8, y: 8 })
  })

  it('零项菜单只保留边距', () => {
    const position = clampMenuPosition(0, 0, 0, { width: 800, height: 600 })
    expect(position).toEqual({ x: 8, y: 8 })
  })
})
