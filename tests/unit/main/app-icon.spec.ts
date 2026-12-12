/**
 * 应用图标路径解析（src/main/app-icon.ts）单测：
 * resolveAppIconPath 的平台优先序（Windows 先 ico / 其余先 png）与逐基目录命中、全落空回落。
 * APP_ICON_PATH 常量随模块加载求值（真实 fs），此处只钉纯函数口径。
 */
import { describe, it, expect } from 'vitest'
import { resolveAppIconPath } from '../../../src/main/app-icon.js'

describe('resolveAppIconPath', () => {
  it('Windows：同目录下 ico 优先于 png', () => {
    const picked: string[] = []
    const exists = (p: string): boolean => {
      picked.push(p)
      return p.endsWith('icon.ico') || p.endsWith('icon.png')
    }
    const result = resolveAppIconPath('win32', ['/base1', '/base2'], exists)
    expect(result?.replace(/\\/g, '/')).toBe('/base1/icon.ico')
    // 命中后不再探测后续候选
    expect(picked.map(p => p.replace(/\\/g, '/'))).toEqual(['/base1/icon.ico'])
  })

  it('Windows：ico 缺失回落 png', () => {
    const exists = (p: string): boolean => p.endsWith('icon.png')
    const result = resolveAppIconPath('win32', ['/base'], exists)
    expect(result?.replace(/\\/g, '/')).toBe('/base/icon.png')
  })

  it('非 Windows 平台：png 优先于 ico（顺序翻转）', () => {
    const exists = (p: string): boolean => p.endsWith('icon.png') || p.endsWith('icon.ico')
    const result = resolveAppIconPath('darwin', ['/base'], exists)
    expect(result?.replace(/\\/g, '/')).toBe('/base/icon.png')
  })

  it('首基目录缺资源时继续探测下一基目录', () => {
    // Windows 的 join 产出反斜杠路径，存在性判定按平台无关的段匹配
    const exists = (p: string): boolean => p.replace(/\\/g, '/').startsWith('/base2')
    const result = resolveAppIconPath('win32', ['/base1', '/base2'], exists)
    expect(result?.replace(/\\/g, '/')).toBe('/base2/icon.ico')
  })

  it('全部候选缺失返回 undefined（调用方回落默认图标）', () => {
    const result = resolveAppIconPath('win32', ['/base1', '/base2'], () => false)
    expect(result).toBeUndefined()
  })
})
