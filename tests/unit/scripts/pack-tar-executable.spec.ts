// 打包链路 tar 解析（scripts/pack/tar-executable.mjs）：Windows 下必须优先 System32 bsdtar——
// PATH 上的 GNU tar（Git Bash/MSYS）会把 `C:\...` 当远程主机（Cannot connect to C: resolve failed）。
import { describe, expect, it } from 'vitest'
import { resolveTarExecutable } from '../../../scripts/pack/tar-executable.mjs'

describe('resolveTarExecutable', () => {
  it('win32 且 System32/tar.exe 存在：返回该绝对路径（不受 PATH 上 GNU tar 影响）', () => {
    const checked: string[] = []
    const result = resolveTarExecutable({
      platform: 'win32',
      env: { SystemRoot: 'D:\\Windows' },
      exists: path => { checked.push(path); return true },
    })
    expect(result).toBe('D:\\Windows\\System32\\tar.exe')
    expect(checked).toEqual(['D:\\Windows\\System32\\tar.exe'])
  })

  it('win32 缺少 System32/tar.exe 或未设 SystemRoot：回落 PATH 的 tar', () => {
    expect(resolveTarExecutable({ platform: 'win32', env: { SystemRoot: 'D:\\Windows' }, exists: () => false })).toBe('tar')
    let checked = ''
    expect(resolveTarExecutable({
      platform: 'win32',
      env: {},
      exists: path => { checked = path; return false },
    })).toBe('tar')
    expect(checked).toBe('C:\\Windows\\System32\\tar.exe')
  })

  it('非 Windows 平台：不探测 System32，始终返回 PATH 的 tar', () => {
    let called = false
    for (const platform of ['linux', 'darwin'] as const) {
      expect(resolveTarExecutable({ platform, env: {}, exists: () => { called = true; return true } })).toBe('tar')
    }
    expect(called).toBe(false)
  })
})
