/**
 * 引导序回归单测（src/main/logger.ts × src/shared/app-config.ts）：
 * 引导最早期（常量装载完成前）loadAppConstants 的告警路径会调 writeLog（如工作空间常量覆盖
 * 文件损坏回退内置），预初始化缓冲的截断若读 C() 即抛「应用常量未初始化」令应用启动即崩。
 * vi.resetModules 取全新模块注册表（app-config 持有者未填充）复现引导前状态：
 * 写超锚点容量不抛；装载后 initFileLogging 一次性刷盘且环形截断生效（首段被丢弃）。
 */
import { describe, it, expect, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { mkdtemp, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { rmWithRetry } from '../../helpers/cleanup'
import { BOOTSTRAP_LOG_BUFFER_CAPACITY } from '../../../src/shared/protocol.js'
import type { AppConstants } from '../../../src/shared/app-constants.js'

// logger.ts 经 workspace-init.ts 间接依赖 electron；mock 掉避免拉起真实 Electron 模块
const mockApp = vi.hoisted(() => ({ getPath: vi.fn().mockReturnValue('C:/fake-userdata') }))
vi.mock('electron', () => ({ app: mockApp, ipcMain: { handle: vi.fn() } }))
vi.mock('../../../src/main/fs/workspace-init', () => ({
  getAppConfigDir: () => mockApp.getPath('userData'),
  getWorkspaceRoot: async () => null,
}))

const TOTAL = BOOTSTRAP_LOG_BUFFER_CAPACITY + 100

describe('常量装载前的 writeLog（引导序回归）', () => {
  it('预初始化写入不抛且按引导锚点环形截断，装载后刷盘', async () => {
    vi.resetModules()
    const logger = await import('../../../src/main/logger.js')
    const appConfig = await import('../../../src/shared/app-config.js')
    expect(appConfig.isAppConstantsLoaded()).toBe(false)

    // 修复前该循环在截断分支读 C() 抛「应用常量未初始化」（启动崩溃现场路径）
    expect(() => {
      for (let index = 0; index < TOTAL; index++) logger.writeLog('warn', 'main', `引导期行 ${index}`)
    }).not.toThrow()

    const here = dirname(fileURLToPath(import.meta.url))
    const constants = JSON.parse(readFileSync(resolve(here, '../../../defaults/constants.json'), 'utf-8')) as AppConstants
    appConfig.setAppConstants(constants)
    const dir = await mkdtemp(join(tmpdir(), 'inkmind-logger-boot-'))
    try {
      await logger.initFileLogging({ dir })
      const now = new Date()
      // 刷盘走微批窗口：显式冲刷后再读，避免等定时器
      await logger.flushLogs()
      const pad = (value: number): string => String(value).padStart(2, '0')
      const name = `inkmind-${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}.log`
      // 环形截断：仅最近锚点容量条存活，首段 100 条被丢弃（初始化留痕行不在计数内）
      const bootLines = (await readFile(join(dir, name), 'utf-8')).trim().split('\n').filter(line => line.includes('引导期行'))
      expect(bootLines).toHaveLength(BOOTSTRAP_LOG_BUFFER_CAPACITY)
      expect(bootLines[0]).toContain(`引导期行 ${TOTAL - BOOTSTRAP_LOG_BUFFER_CAPACITY}`)
      expect(bootLines[bootLines.length - 1]).toContain(`引导期行 ${TOTAL - 1}`)
    } finally {
      await rmWithRetry(dir)
    }
  })
})
