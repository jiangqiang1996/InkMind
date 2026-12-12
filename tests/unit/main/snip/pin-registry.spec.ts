import { describe, expect, it } from 'vitest'
import { PinRegistry, type PinWindowLike } from '../../../../src/main/snip/pin-registry.js'

class FakePinWindow implements PinWindowLike {
  private destroyed = false
  private visible = true
  webContents = { id: 0 }
  calls: string[] = []
  position = { x: 0, y: 0 }
  bounds = { x: 0, y: 0, width: 100, height: 80 }

  constructor(id: number) {
    this.webContents.id = id
  }

  isDestroyed(): boolean { return this.destroyed }
  isVisible(): boolean { return !this.destroyed && this.visible }
  hide(): void { this.calls.push('hide'); this.visible = false }
  showInactive(): void { this.calls.push('showInactive'); this.visible = true }
  moveTop(): void { this.calls.push('moveTop') }
  focus(): void { this.calls.push('focus') }
  destroy(): void { this.calls.push('destroy'); this.destroyed = true; this.visible = false }
  getBounds(): { x: number; y: number; width: number; height: number } { return { ...this.bounds } }
  setPosition(x: number, y: number): void { this.calls.push(`setPosition:${x}:${y}`); this.position = { x, y } }
}

describe('PinRegistry', () => {
  it('新增/读取/按 webContents 反查/列表', () => {
    const registry = new PinRegistry()
    const a = new FakePinWindow(1)
    const b = new FakePinWindow(2)
    const entryA = registry.add(a, Buffer.from('a'))
    const entryB = registry.add(b, Buffer.from('b'))
    expect(entryA.id).toBe('pin-1')
    expect(entryB.id).toBe('pin-2')
    expect(registry.get(entryA.id)).toBe(entryA)
    expect(registry.get('missing')).toBeNull()
    expect(registry.getByWebContents(a.webContents)).toBe(entryA)
    expect(registry.getByWebContents({ id: 99 })).toBeNull()
    expect(registry.list()).toEqual([entryA, entryB])
  })

  it('已销毁窗口从反查与列表排除', () => {
    const registry = new PinRegistry()
    const a = new FakePinWindow(1)
    const entry = registry.add(a, Buffer.from('a'))
    a.destroy()
    expect(registry.getByWebContents(a.webContents)).toBeNull()
    expect(registry.list()).toEqual([])
    expect(registry.get(entry.id)).toBe(entry)
  })

  it('hideAll 只隐藏可见窗口；restoreAll 恢复并置前，按原顺序', () => {
    const registry = new PinRegistry()
    const a = new FakePinWindow(1)
    const b = new FakePinWindow(2)
    registry.add(a, Buffer.from('a'))
    registry.add(b, Buffer.from('b'))
    b.hide()
    b.calls = []
    expect(registry.hideAll()).toBe(1)
    expect(a.calls).toContain('hide')
    expect(b.calls).not.toContain('hide')
    registry.restoreAll()
    expect(a.calls.slice(-2)).toEqual(['showInactive', 'moveTop'])
    // 第二次恢复没有隐藏项，不重复显示
    a.calls = []
    registry.restoreAll()
    expect(a.calls).toEqual([])
  })

  it('隐藏期间被销毁/移除的贴图恢复时跳过', () => {
    const registry = new PinRegistry()
    const a = new FakePinWindow(1)
    const b = new FakePinWindow(2)
    const entryA = registry.add(a, Buffer.from('a'))
    registry.add(b, Buffer.from('b'))
    registry.hideAll()
    a.destroy()
    registry.remove(entryA.id)
    registry.restoreAll()
    expect(b.calls).toContain('showInactive')
    expect(a.calls).not.toContain('showInactive')
  })

  it('remove 清掉隐藏登记；closeAll 销毁全部并清空', () => {
    const registry = new PinRegistry()
    const a = new FakePinWindow(1)
    const b = new FakePinWindow(2)
    const entryA = registry.add(a, Buffer.from('a'))
    registry.add(b, Buffer.from('b'))
    registry.hideAll()
    registry.remove(entryA.id)
    registry.restoreAll()
    expect(a.calls).not.toContain('showInactive')
    registry.closeAll()
    expect(b.calls).toContain('destroy')
    expect(registry.list()).toEqual([])
    // 已销毁窗口不会重复 destroy
    const c = new FakePinWindow(3)
    c.destroy()
    registry.add(c, Buffer.from('c'))
    registry.closeAll()
    expect(c.calls).toEqual(['destroy'])
  })
})
