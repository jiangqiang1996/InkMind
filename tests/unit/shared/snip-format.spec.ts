import { describe, expect, it } from 'vitest'
import { ensurePngFileName, formatAccelerator, formatPinFileName } from '../../../src/shared/snip-format.js'

describe('formatAccelerator', () => {
  it('按平台展开 CommandOrControl / CmdOrCtrl 与 Control', () => {
    expect(formatAccelerator('CommandOrControl+Alt+P', false)).toBe('Ctrl+Alt+P')
    expect(formatAccelerator('CommandOrControl+Alt+P', true)).toBe('Cmd+Alt+P')
    expect(formatAccelerator('CmdOrCtrl+Shift+S', true)).toBe('Cmd+Shift+S')
    expect(formatAccelerator('Control+Option+K', false)).toBe('Ctrl+Alt+K')
    expect(formatAccelerator('Command+K', true)).toBe('Cmd+K')
    expect(formatAccelerator('Cmd+K', true)).toBe('Cmd+K')
    expect(formatAccelerator('Super+Meta', true)).toBe('Cmd+Cmd')
    expect(formatAccelerator('Super+Meta', false)).toBe('Win+Win')
  })

  it('空串/多余加号/未知键原样保留', () => {
    expect(formatAccelerator('', false)).toBe('')
    expect(formatAccelerator('  ', false)).toBe('')
    expect(formatAccelerator('Ctrl++P', false)).toBe('Ctrl+P')
    expect(formatAccelerator('F1', false)).toBe('F1')
  })
})

describe('formatPinFileName', () => {
  it('前缀 + 本地时间戳 + .png，非法文件名字符替换', () => {
    const date = new Date(2026, 9, 27, 8, 5, 9)
    expect(formatPinFileName('贴图', date)).toBe('贴图-20261027-080509.png')
    expect(formatPinFileName('a/b:c*?"<>|', date)).toBe('a-b-c-------20261027-080509.png')
  })

  it('空前缀回退 pin；月日时分秒补零', () => {
    const date = new Date(2026, 0, 2, 3, 4, 5)
    expect(formatPinFileName('   ', date)).toBe('pin-20260102-030405.png')
  })
})

describe('ensurePngFileName', () => {
  it('已是 png（大小写不敏感）保持不变', () => {
    expect(ensurePngFileName('C:\\pic\\a.png')).toBe('C:\\pic\\a.png')
    expect(ensurePngFileName('/tmp/a.PNG')).toBe('/tmp/a.PNG')
  })

  it('无扩展名补 .png；其它扩展名改回 .png', () => {
    expect(ensurePngFileName('C:\\pic\\a')).toBe('C:\\pic\\a.png')
    expect(ensurePngFileName('/tmp/a.jpg')).toBe('/tmp/a.png')
    expect(ensurePngFileName('/tmp/a.tar.gz')).toBe('/tmp/a.tar.png')
    expect(ensurePngFileName('/tmp/.hidden')).toBe('/tmp/.hidden.png')
  })
})
