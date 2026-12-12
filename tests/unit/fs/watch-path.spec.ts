// longWatchPath 单元测试：fs.watch 监听根长路径归一（Windows 8.3 短名防崩）
//
// 回归背景：监听根含 8.3 短名分量（如 TMP=ADMINI~1 形态）时，libuv 首个事件批次在
// uv__relative_path 断言上 fail-fast 崩进程（0xC0000409，无任何 JS 回调）——曾以
// tests/unit/main/mcp-server/self-service.spec.ts 的插件目录监听形态稳定复现。
// 本文件的「短名根上 watch 收到事件」用例在该缺陷回归时会以 worker 崩溃的形式变红。
import { describe, expect, it } from 'vitest'
import { mkdtempSync, mkdirSync, rmSync, watch, realpathSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { longWatchPath } from '../../../src/main/fs/watch-path.js'

describe('longWatchPath（fs.watch 监听根长路径归一）', () => {
  it('存在的目录返回真实路径（与 realpathSync.native 同形）', () => {
    const dir = mkdtempSync(join(tmpdir(), 'inkmind-watchpath-'))
    try {
      expect(longWatchPath(dir)).toBe(realpathSync.native(dir))
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('目录不存在时原样返回（watch 自身的错误降级不受影响）', () => {
    const missing = join(tmpdir(), 'inkmind-watchpath-missing-sub', 'deeper')
    expect(existsSync(missing)).toBe(false)
    expect(longWatchPath(missing)).toBe(missing)
  })

  it('Windows 短名根（TMP 含 ~ 形态）归一后不再含短名分量', (ctx) => {
    if (process.platform !== 'win32') ctx.skip()
    const base = tmpdir()
    if (!base.includes('~')) return // 本机无短名形态时无可断言，按直通处理
    const dir = mkdtempSync(join(base, 'inkmind-watchpath-'))
    try {
      expect(longWatchPath(dir)).not.toContain('~')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('短名根上 watch 能收到事件且进程不崩（崩溃回归用例）', async (ctx) => {
    if (process.platform !== 'win32') ctx.skip()
    const home = mkdtempSync(join(tmpdir(), 'inkmind-watchpath-ev-'))
    try {
      const root = join(home, 'plugins')
      mkdirSync(root, { recursive: true })
      const events: Array<string | null> = []
      const watcher = watch(longWatchPath(root), { recursive: true }, (_event, filename) => {
        events.push(filename)
      })
      // 触发一轮真实事件并等它送达：缺陷形态下（监听短名根）此处尚未回调进程即被
      // libuv 断言 fail-fast 杀掉，用例以 worker 崩溃变红
      const { writeFile } = await import('node:fs/promises')
      const probe = join(root, 'probe.txt')
      await writeFile(probe, 'x', 'utf-8')
      const deadline = Date.now() + 5_000
      while (events.length === 0 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 25))
      }
      watcher.close()
      expect(events.length).toBeGreaterThan(0)
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })
})
