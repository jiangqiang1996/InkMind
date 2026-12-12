/**
 * 主进程文件日志单元测试（src/main/logger.ts + src/main/ipc/logging.ts）
 * 覆盖：初始化前缓冲刷盘、行格式（时间戳/级别/scope）、console 钩子写穿且保留原始输出、
 * 渲染层 IPC 负载级别白名单、每日文件命名、过期日志清理（mtime 造假）、perfMark 分阶段计时行。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtemp, readFile, readdir, writeFile, utimes, access } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { rmWithRetry } from '../../helpers/cleanup'

// logger.ts 经 workspace-init.ts 间接依赖 electron；mock 掉避免拉起真实 Electron 模块
// （spec 全程使用 initFileLogging({ dir })，不会触达 getWorkspaceRoot）
const mockApp = vi.hoisted(() => ({ getPath: vi.fn().mockReturnValue('C:/fake-userdata') }))
const mockHandle = vi.hoisted(() => vi.fn())
vi.mock('electron', () => ({ app: mockApp, ipcMain: { handle: mockHandle } }))
vi.mock('../../../src/main/fs/workspace-init', () => ({
  getAppConfigDir: () => mockApp.getPath('userData'),
  getWorkspaceRoot: async () => null
}))

// 在 logger 模块加载前劫持 console.log：模块加载时会捕获「原始 console」，
// 这样 installConsoleHook 后原始输出走向此 spy，可直接断言「仍然调用原始 console」
const originalLogSpy = vi.hoisted(() => vi.spyOn(console, 'log').mockImplementation(() => {}))

import {
  writeLog,
  initFileLogging,
  flushLogs,
  installConsoleHook,
  logRenderer,
  resetLoggerForTest,
  describeError,
  perfMark,
} from '../../../src/main/logger.js'
import { registerLoggingIpc } from '../../../src/main/ipc/logging.js'
import { C, setAppConstants } from '../../../src/shared/app-config.js'
import type { AppConstants } from '../../../src/shared/app-constants.js'

// 出厂常量快照（describeError 文件名污染用例改完必须还原，避免泄漏到后续用例）
const factoryConstants = JSON.parse(JSON.stringify(C())) as AppConstants

// IPC 通道名（与被测主进程同源 defaults/constants.json ipcChannels 段；setup 已填充出厂常量）
const IPC_CHANNELS = C().ipcChannels

let workDir: string

/** 今日每日文件名（与 logger 内部同一本地时区算法） */
function todayFileName(): string {
  const d = new Date()
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `inkmind-${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}.log`
}

async function readTodayLog(): Promise<string> {
  return readFile(join(workDir, todayFileName()), 'utf-8')
}

beforeEach(async () => {
  workDir = await mkdtemp(join(tmpdir(), 'inkmind-logger-'))
  resetLoggerForTest()
  originalLogSpy.mockClear()
  mockHandle.mockClear()
})

afterEach(async () => {
  resetLoggerForTest()
  await rmWithRetry(workDir)
})

describe('缓冲与初始化', () => {
  it('初始化前的 writeLog 进入缓冲，init 后按序刷入每日文件', async () => {
    writeLog('info', 'main', '预初始化第一条')
    writeLog('warn', 'main', '预初始化第二条')
    await initFileLogging({ dir: workDir })
    await flushLogs()

    const content = await readTodayLog()
    expect(content).toContain('预初始化第一条')
    expect(content).toContain('预初始化第二条')
    // 时序：缓冲行在前，init 自身的「文件日志已初始化」行在后
    expect(content.indexOf('预初始化第一条')).toBeLessThan(content.indexOf('文件日志已初始化'))
    expect(content.indexOf('预初始化第二条')).toBeLessThan(content.indexOf('文件日志已初始化'))
  })

  it('行格式为 本地时间戳 [LEVEL] [scope] message（毫秒精度）', async () => {
    await initFileLogging({ dir: workDir })
    writeLog('error', 'renderer:console', '渲染层出错了')
    await flushLogs()

    const content = await readTodayLog()
    expect(content).toMatch(/\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3} \[ERROR\] \[renderer:console\] 渲染层出错了/)
  })

  it('initFileLogging 幂等：重复调用返回同一目录，不重复建缓冲', async () => {
    const first = initFileLogging({ dir: workDir })
    const second = initFileLogging({ dir: join(workDir, 'other') })
    expect(second).toBe(first)
    await first
    await flushLogs()
    expect(await readdir(workDir)).toContain(todayFileName())
    expect(await readdir(workDir)).not.toContain('other')
  })
})

/** 抽取 `[perf]` 行的 stage/delta/total/note（行形态真源 perfMark，e2e 基线用例同一口径） */
function parsePerfLines(content: string): Array<{ stage: string; delta: number; total: number; note?: string }> {
  return content.split('\n').flatMap(line => {
    const matched = /\[perf\] stage=(\S+) delta=([\d.]+) total=([\d.]+)(?: note=(.*))?$/.exec(line)
    if (!matched) return []
    return [{
      stage: matched[1],
      delta: Number(matched[2]),
      total: Number(matched[3]),
      ...(matched[4] === undefined ? {} : { note: matched[4] }),
    }]
  })
}

describe('perfMark 分阶段计时', () => {
  it('首条行的 delta 与 total 同值（基准=进程启动），note 为可选尾字段', async () => {
    await initFileLogging({ dir: workDir })
    perfMark('阶段甲')
    perfMark('阶段乙', 'label=列表窗口 via=renderer-ready')
    await flushLogs()

    const lines = parsePerfLines(await readTodayLog())
    expect(lines).toHaveLength(2)
    expect(lines[0].stage).toBe('阶段甲')
    expect(lines[0].note).toBeUndefined()
    // beforeEach 的 resetLoggerForTest 归零基准 → 首条的 delta 与 total 取到同一个数
    expect(lines[0].delta).toBe(lines[0].total)
    expect(lines[0].total).toBeGreaterThan(0)
    expect(lines[1].stage).toBe('阶段乙')
    expect(lines[1].note).toBe('label=列表窗口 via=renderer-ready')
  })

  it('续条 delta 只计距上一条，total 持续累计；resetLoggerForTest 归零基准', async () => {
    await initFileLogging({ dir: workDir })
    perfMark('第一段')
    await new Promise(resolve => setTimeout(resolve, 50))
    perfMark('第二段')
    await flushLogs()

    const [first, second] = parsePerfLines(await readTodayLog())
    expect(second.delta).toBeGreaterThanOrEqual(40)
    // total = 自进程启动的累计：与上一条的 total 相加口径一致（两位小数取整误差内）
    expect(Math.abs(second.total - second.delta - first.total)).toBeLessThan(0.11)

    // 基准复位后首条再次 delta===total：不复位则本用例的间隔泄漏进下一用例
    resetLoggerForTest()
    perfMark('复位后第一段')
    await initFileLogging({ dir: workDir })
    await flushLogs()
    const after = parsePerfLines(await readTodayLog()).at(-1)
    expect(after?.stage).toBe('复位后第一段')
    expect(after?.delta).toBe(after?.total)
  })
})

describe('console 钩子', () => {
  it('installConsoleHook 后 console.log 写穿到文件且仍调用原始 console', async () => {
    await initFileLogging({ dir: workDir })
    installConsoleHook()

    console.log('钩子测试', { a: 1 })
    await flushLogs()

    expect(originalLogSpy).toHaveBeenCalledWith('钩子测试', { a: 1 })
    const content = await readTodayLog()
    expect(content).toMatch(/\[INFO\] \[main\] 钩子测试 \{ a: 1 \}/)
  })

  it('console.error 记录 Error 堆栈、级别为 ERROR', async () => {
    await initFileLogging({ dir: workDir })
    installConsoleHook()

    const err = new Error('模拟故障')
    console.error('[test] 失败:', err)
    await flushLogs()

    const content = await readTodayLog()
    expect(content).toMatch(/\[ERROR\] \[main\] \[test\] 失败: Error: 模拟故障/)
    expect(content).toContain('logger.spec.ts') // 堆栈包含抛出位置
  })

  it('重复 installConsoleHook 不会导致同一条日志写两次', async () => {
    await initFileLogging({ dir: workDir })
    installConsoleHook()
    installConsoleHook()

    console.info('仅一次')
    await flushLogs()

    const lines = (await readTodayLog()).split('\n').filter(l => l.includes('仅一次'))
    expect(lines).toHaveLength(1)
  })
})

describe('logRenderer 负载校验', () => {
  it('非法级别被拒绝且不落盘', async () => {
    await initFileLogging({ dir: workDir })
    expect(logRenderer({ level: 'trace', message: 'x' })).toBe(false)
    expect(logRenderer({ level: 42, message: 'x' })).toBe(false)
    expect(logRenderer(null)).toBe(false)
    expect(logRenderer('info: x')).toBe(false)
    await flushLogs()

    const content = await readTodayLog()
    expect(content).not.toContain('trace')
    expect(content).not.toContain('[renderer:')
  })

  it('合法负载以 renderer:<source> scope 落盘，缺省 source 为 unknown', async () => {
    await initFileLogging({ dir: workDir })
    expect(logRenderer({ level: 'warn', message: '来自渲染层', source: 'console' })).toBe(true)
    expect(logRenderer({ level: 'debug', message: { nested: true } })).toBe(true)
    await flushLogs()

    const content = await readTodayLog()
    expect(content).toMatch(/\[WARN\] \[renderer:console\] 来自渲染层/)
    expect(content).toMatch(/\[DEBUG\] \[renderer:unknown\] \{ nested: true \}/)
  })
})

describe('registerLoggingIpc', () => {
  /** 取出注册的 IPC 处理器并直接调用（不依赖真实 ipcMain） */
  function callHandler(payload: unknown): { success: boolean; reason?: string } {
    registerLoggingIpc()
    expect(mockHandle).toHaveBeenCalledWith(IPC_CHANNELS.LOG_RENDERER_WRITE, expect.any(Function))
    const handler = mockHandle.mock.calls[0][1] as (event: unknown, data: unknown) => { success: boolean; reason?: string }
    mockHandle.mockClear()
    return handler({}, payload)
  }

  it('非法负载返回 { success:false, reason }，绝不抛出', () => {
    expect(callHandler(null)).toEqual({ success: false, reason: '日志参数无效' })
    expect(callHandler('info: hi')).toEqual({ success: false, reason: '日志参数无效' })
    expect(callHandler({ level: 'fatal', message: 'x' })).toEqual({ success: false, reason: '日志级别无效' })
    expect(callHandler({ level: 'info' })).toEqual({ success: false, reason: '日志内容无效' })
    expect(callHandler({ level: 'info', message: 'x'.repeat(10001) })).toEqual({ success: false, reason: '日志消息超长' })
    expect(callHandler({ level: 'info', message: 'x', source: 'a'.repeat(101) })).toEqual({ success: false, reason: '日志来源无效' })
  })

  it('合法负载返回 { success:true } 且消息落盘', async () => {
    await initFileLogging({ dir: workDir })
    expect(callHandler({ level: 'info', message: 'IPC 转发', source: 'console' })).toEqual({ success: true })
    await flushLogs()
    expect(await readTodayLog()).toMatch(/\[INFO\] \[renderer:console\] IPC 转发/)
  })
})

describe('每日文件与过期清理', () => {
  it('日志写入今日命名文件 inkmind-YYYY-MM-DD.log', async () => {
    await initFileLogging({ dir: workDir })
    writeLog('info', 'main', '命名检查')
    await flushLogs()

    const files = await readdir(workDir)
    expect(files).toContain(todayFileName())
    expect(files.filter(f => f.endsWith('.log'))).toHaveLength(1)
  })

  it('init 时按 mtime 清理超过 14 天的每日日志，保留近期文件', async () => {
    // 伪造旧文件：文件名合法 + mtime 拨回 20 天前
    const oldName = 'inkmind-2020-01-01.log'
    const recentName = 'inkmind-2099-12-31.log' // 名称在未来也应保留（按 mtime 判定）
    const keepName = 'not-a-log.txt'
    await writeFile(join(workDir, oldName), 'old\n')
    await writeFile(join(workDir, recentName), 'recent\n')
    await writeFile(join(workDir, keepName), 'other\n')
    const old = new Date(Date.now() - 20 * 24 * 60 * 60 * 1000)
    await utimes(join(workDir, oldName), old, old)
    const fresh = new Date()
    await utimes(join(workDir, recentName), fresh, fresh)

    await initFileLogging({ dir: workDir })
    await flushLogs()

    const files = await readdir(workDir)
    expect(files).not.toContain(oldName)
    expect(files).toContain(recentName)
    expect(files).toContain(keepName) // 非日志文件不受清理影响
    expect(files).toContain(todayFileName())
    // 边界：恰好 13 天前的文件保留
    const edgeName = 'inkmind-2000-06-01.log'
    await writeFile(join(workDir, edgeName), 'edge\n')
    const edge = new Date(Date.now() - 13 * 24 * 60 * 60 * 1000)
    await utimes(join(workDir, edgeName), edge, edge)
    resetLoggerForTest()
    await initFileLogging({ dir: workDir })
    await flushLogs()
    await expect(access(join(workDir, edgeName))).resolves.toBeUndefined()
  })

  it('缓冲超过 500 条时丢弃最旧条目（环形缓冲）', async () => {
    for (let i = 0; i < 600; i++) writeLog('debug', 'main', `条目-${i}`)
    await initFileLogging({ dir: workDir })
    await flushLogs()

    const content = await readTodayLog()
    expect(content).not.toContain('条目-99\n') // 最旧 100 条被丢弃
    expect(content).toContain('条目-100\n')
    expect(content).toContain('条目-599\n')
  })
})

describe('describeError 与日志文件名防注入', () => {
  it('describeError：Error 取 message（无 message 取 name），非 Error 走安全字符串化', () => {
    expect(describeError(new Error('boom'))).toBe('boom')
    expect(describeError(new Error())).toBe('Error')
    expect(describeError('纯文本')).toBe('纯文本')
    expect(describeError(42)).toBe('42')
  })

  it('日志文件名配置被污染成含路径分隔符：写盘失败只上报一次且不抛给调用方', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const polluted = JSON.parse(JSON.stringify(C())) as AppConstants
    polluted.log.filePrefix = 'bad/prefix-'
    setAppConstants(polluted)
    try {
      await initFileLogging({ dir: workDir })
      writeLog('info', 'main', '不应写入非法文件名')
      await flushLogs()
      expect(errorSpy).toHaveBeenCalledWith('[logger] 日志落盘失败，后续失败将静默跳过:', expect.any(Error))
      expect((await readdir(workDir)).filter(name => name.endsWith('.log'))).toHaveLength(0)
    } finally {
      setAppConstants(factoryConstants)
      errorSpy.mockRestore()
    }
  })
})
