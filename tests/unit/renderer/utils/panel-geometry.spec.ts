/**
 * panel-geometry 单测（src/renderer/utils/panel-geometry.ts）
 *
 * 覆盖：几何常量真源（C().ui.workspaceLayout 单一取值入口）、minWidthFor 左右栏下限映射、
 * localStorage 宽度/折叠读写契约——缺省、低于下限、非数字、存储不可用（隐私模式/配额）
 * 一律回退缺省且不抛错（载入只钳下限，上限收敛由视口 clamp 承担）。
 */
import { describe, it, expect, afterEach } from 'vitest'
import { C } from '@shared/app-config'
import {
  centerMinWidth,
  handleWidth,
  panelDefaultWidth,
  panelMinWidth,
  resizeKeyboardStepPx,
  sidebarDefaultWidth,
  sidebarMinWidth,
  timelineDefaultHeight,
  timelineMinHeight,
  loadCollapsed,
  loadPanelWidth,
  minWidthFor,
  saveCollapsed,
  savePanelWidth,
} from '@renderer/utils/panel-geometry'

/** localStorage 桩：Map 承载，getItem/setItem 可注入抛错以模拟存储不可用 */
function installStorage(
  unavailable: { get?: boolean; set?: boolean } = {},
): Map<string, string> {
  const data = new Map<string, string>()
  const api = {
    getItem: (key: string) => {
      if (unavailable.get) throw new Error('SecurityError: storage 不可用')
      return data.get(key) ?? null
    },
    setItem: (key: string, value: string) => {
      if (unavailable.set) throw new Error('QuotaExceededError')
      data.set(key, value)
    },
    removeItem: (key: string) => { data.delete(key) },
    clear: () => data.clear(),
  }
  ;(globalThis as Record<string, unknown>).localStorage = api
  return data
}

afterEach(() => {
  delete (globalThis as Record<string, unknown>).localStorage
})

describe('panel-geometry 几何真源', () => {
  it('常量逐项取自 C().ui.workspaceLayout，且缺省尺寸不低于下限', () => {
    const layout = C().ui.workspaceLayout
    expect([
      sidebarMinWidth(), panelMinWidth(), centerMinWidth(), handleWidth(), sidebarDefaultWidth(), panelDefaultWidth(),
      timelineMinHeight(), timelineDefaultHeight(), resizeKeyboardStepPx(),
    ]).toEqual([
      layout.sidebarMinWidth, layout.panelMinWidth, layout.centerMinWidth, layout.handleWidth,
      layout.sidebarDefaultWidth, layout.panelDefaultWidth, layout.timelineMinHeight,
      layout.timelineDefaultHeight, layout.resizeKeyboardStepPx,
    ])
    expect(sidebarDefaultWidth()).toBeGreaterThanOrEqual(sidebarMinWidth())
    expect(panelDefaultWidth()).toBeGreaterThanOrEqual(panelMinWidth())
    expect(timelineDefaultHeight()).toBeGreaterThanOrEqual(timelineMinHeight())
  })

  it('minWidthFor：sidebar 取侧栏下限、panel 取右侧面板下限（拖拽钳制与键盘步进共用同一映射）', () => {
    expect(minWidthFor('sidebar')).toBe(sidebarMinWidth())
    expect(minWidthFor('panel')).toBe(panelMinWidth())
  })
})

describe('panel-geometry 宽度持久化', () => {
  it('loadPanelWidth：存储值不低于下限时原样返回（savePanelWidth 往返）', () => {
    installStorage()
    savePanelWidth('inkmind.layout.panel', panelMinWidth() + 120)
    expect(loadPanelWidth('inkmind.layout.panel', panelDefaultWidth(), panelMinWidth())).toBe(panelMinWidth() + 120)
  })

  it('loadPanelWidth：低于下限 / 非数字 / 空串 / 无记录一律回退缺省', () => {
    const data = installStorage()
    data.set('tooSmall', String(panelMinWidth() - 1))
    data.set('junk', 'not-a-number')
    data.set('empty', '')
    expect(loadPanelWidth('tooSmall', panelDefaultWidth(), panelMinWidth())).toBe(panelDefaultWidth())
    expect(loadPanelWidth('junk', panelDefaultWidth(), panelMinWidth())).toBe(panelDefaultWidth())
    expect(loadPanelWidth('empty', panelDefaultWidth(), panelMinWidth())).toBe(panelDefaultWidth())
    expect(loadPanelWidth('missing', panelDefaultWidth(), panelMinWidth())).toBe(panelDefaultWidth())
  })

  it('loadPanelWidth：存储读取抛错（隐私模式）静默回退缺省', () => {
    installStorage({ get: true })
    expect(loadPanelWidth('k', panelDefaultWidth(), panelMinWidth())).toBe(panelDefaultWidth())
  })

  it('savePanelWidth：存储写入抛错（配额超限）不向外抛', () => {
    installStorage({ set: true })
    expect(() => savePanelWidth('k', panelDefaultWidth())).not.toThrow()
  })
})

describe('panel-geometry 折叠态持久化', () => {
  it('loadCollapsed：字面 true/false 往返', () => {
    installStorage()
    saveCollapsed('inkmind.layout.collapsed', true)
    expect(loadCollapsed('inkmind.layout.collapsed', false)).toBe(true)
    saveCollapsed('inkmind.layout.collapsed', false)
    expect(loadCollapsed('inkmind.layout.collapsed', true)).toBe(false)
  })

  it('loadCollapsed：无记录回退缺省；非 true/false 字面量按未折叠处理', () => {
    const data = installStorage()
    expect(loadCollapsed('missing', true)).toBe(true)
    data.set('truthy', '1')
    expect(loadCollapsed('truthy', true)).toBe(false)
  })

  it('loadCollapsed：存储读取抛错静默回退缺省', () => {
    installStorage({ get: true })
    expect(loadCollapsed('k', true)).toBe(true)
  })

  it('saveCollapsed：存储写入抛错不向外抛', () => {
    installStorage({ set: true })
    expect(() => saveCollapsed('k', true)).not.toThrow()
  })
})
