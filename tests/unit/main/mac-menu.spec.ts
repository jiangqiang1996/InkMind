import { describe, it, expect, vi } from 'vitest'
import { macCommandScopes, type MacCommand } from '../../../src/shared/mac-commands'
import { allowsMacCommand, macMenu } from '../../../src/main/mac-menu'
import { shortcut } from '../../../src/renderer/utils/shortcut'

describe('macOS 菜单与键位', () => {
  it('系统编辑命令可用，关闭窗口不抢编辑器的关标签键位', () => {
    const settings = vi.fn()
    const library = vi.fn()
    const items = macMenu('墨灵', settings, library, vi.fn()).flatMap(item => Array.isArray(item.submenu) ? item.submenu : [])
    expect(items.map(item => item.role)).toEqual(expect.arrayContaining(['copy', 'paste', 'undo', 'redo', 'quit']))
    expect(items.find(item => item.role === 'close')?.accelerator).toBe('Cmd+Alt+W')
    expect(items.find(item => item.accelerator === 'Cmd+,')?.click).toBe(settings)
    expect(items.find(item => item.accelerator === 'Cmd+1')?.click).toBe(library)
  })
  it('菜单命令不重用键位，且只发往指定窗口', () => {
    const dispatch = vi.fn()
    const items = macMenu('墨灵', vi.fn(), vi.fn(), dispatch).flatMap(item => Array.isArray(item.submenu) ? item.submenu : [])
    const keys = items.flatMap(item => item.accelerator ? [item.accelerator] : [])
    expect(new Set(keys).size).toBe(keys.length)
    for (const id of Object.keys(macCommandScopes) as MacCommand[]) {
      const item = items.find(entry => entry.id === id)
      expect(item?.enabled).toBe(false)
      expect(allowsMacCommand(id, null)).toBe(false)
      expect(item?.click).toBeTypeOf('function')
    }
    expect(allowsMacCommand('save', 'library')).toBe(false)
    expect(allowsMacCommand('save', 'editor')).toBe(true)
    expect(allowsMacCommand('new-work', 'editor')).toBe(false)
    expect(allowsMacCommand('toggle-panel', 'library')).toBe(true)
    expect(allowsMacCommand('toggle-panel', 'settings')).toBe(false)
  })
  it('非 Mac 保留原键位，Mac 展示 Command、Shift 和 Option', () => {
    expect(shortcut('保存（Ctrl+S）', false)).toBe('保存（Ctrl+S）')
    expect(shortcut('Ctrl+Shift+F', true)).toBe('⌘+⇧+F')
    expect(shortcut('Ctrl+Alt+V', true)).toBe('⌘+⌥+V')
  })
})
