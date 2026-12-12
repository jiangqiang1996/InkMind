// 打包链路 tar 解析（scripts/pack/tar-executable.mjs）：Windows 下必须优先 System32 bsdtar，
// PATH 上的 GNU tar（Git Bash/MSYS）会把 `C:\...` 当远程主机（Cannot connect to C: resolve failed）。
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { resolveTarExecutable } from '../../../scripts/pack/tar-executable.mjs'

describe('resolveTarExecutable', () => {
  it('win32 且 System32/tar.exe 存在时返回其绝对路径（不受 PATH 上 GNU tar 影响）', () => {
    const systemTar = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe')
    if (process.platform !== 'win32' || !existsSync(systemTar)) return
    expect(resolveTarExecutable()).toBe(systemTar)
  })
})
