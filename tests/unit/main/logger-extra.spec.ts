/**
 * 主进程文件日志补充单元测试(src/main/logger.ts):既有 logger.spec.ts 未覆盖的失败上报、
 * 微批窗口与目录切换冲刷、初始化目录解析回退/代际守卫/失败重试、reinitFileLogging 全路径、
 * 消息安全字符串化的兜底分支与测试复位清理分支。
 * 失败注入方式:node:fs/promises 经 vi.mock 包装,appendFile/mkdir 由 hoisted 开关切换 reject/门控。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtemp, readFile, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { inspect } from 'node:util'
import { rmWithRetry } from '../../helpers/cleanup'

// fs 失败注入门控:appendFile 可切换 reject,mkdir 可切换门控(挂起)/ reject
const fsGate = vi.hoisted(() => ({
  failAppend: null as Error | null,
  failMkdir: null as Error | null,
  gateMkdir: null as (() => Promise<void>) | null
}))
vi.mock('node:fs/promises', async importOriginal => {
  const real = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...real,
    appendFile: async (...args: Parameters<typeof real.appendFile>) => {
      if (fsGate.failAppend) throw fsGate.failAppend
      return real.appendFile(...args)
    },
    mkdir: async (...args: Parameters<typeof real.mkdir>) => {
      if (fsGate.gateMkdir) await fsGate.gateMkdir()
      if (fsGate.failMkdir) throw fsGate.failMkdir
      return real.mkdir(...args)
    }
  }
})

// logger.ts 经 workspace-init.ts 间接依赖 electron;mock 掉避免拉起真实 Electron 模块
const mockApp = vi.hoisted(() => ({ getPath: vi.fn().mockReturnValue('C:/fake-userdata') }))
// workspace-init mock 持有者:getWorkspaceRoot 的返回值由用例切换(null -> 回退应用配置目录)
const mockWs = vi.hoisted(() => ({ root: null as string | null }))
// 在 logger 模块加载前劫持 console.*:模块加载时捕获的「原始 console」即这些 spy,
// 失败上报与钩子原始输出的调用次数可直接断言(hook 安装后 console.error 被包裹,spy 仍是原始引用)
const consoleSpies = vi.hoisted(() => ({
  log: vi.spyOn(console, 'log').mockImplementation(() => {}),
  error: vi.spyOn(console, 'error').mockImplementation(() => {}),
  warn: vi.spyOn(console, 'warn').mockImplementation(() => {})
}))
vi.mock('electron', () => ({ app: mockApp, ipcMain: { handle: vi.fn() } }))
vi.mock('../../../src/main/fs/workspace-init', () => ({
  getAppConfigDir: () => mockApp.getPath('userData'),
  getWorkspaceRoot: async () => mockWs.root
}))

import {
  writeLog,
  initFileLogging,
  reinitFileLogging,
  flushLogs,
  installConsoleHook,
  logRenderer,
  resetLoggerForTest,
  resolveLogsDir
} from '../../../src/main/logger.js'
import { C, setAppConstants } from '../../../src/shared/app-config.js'

let workDir: string
let workDir2: string

/** 今日每日文件名(与 logger 内部同一本地时区算法) */
function todayFileName(): string {
  const d = new Date()
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `inkmind-${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}.log`
}

async function readTodayLog(dir: string): Promise<string> {
  return readFile(join(dir, todayFileName()), 'utf-8')
}

beforeEach(async () => {
  workDir = await mkdtemp(join(tmpdir(), 'inkmind-logger-x-'))
  workDir2 = await mkdtemp(join(tmpdir(), 'inkmind-logger-y-'))
  fsGate.failAppend = null
  fsGate.failMkdir = null
  fsGate.gateMkdir = null
  resetLoggerForTest()
  consoleSpies.log.mockClear()
  consoleSpies.error.mockClear()
  consoleSpies.warn.mockClear()
})

afterEach(async () => {
  resetLoggerForTest()
  mockApp.getPath.mockReturnValue('C:/fake-userdata')
  await rmWithRetry(workDir)
  await rmWithRetry(workDir2)
})

describe('消息安全字符串化兜底', () => {
  it('Error 无 stack 时回退 name: message 形态', async () => {
    await initFileLogging({ dir: workDir })
    const err = new Error('堆栈被运行时削除')
    delete err.stack
    logRenderer({ level: 'error', message: err, source: 'console' })
    await flushLogs()

    const content = await readTodayLog(workDir)
    expect(content).toContain('Error: 堆栈被运行时削除')
  })

  it('非对象非 Error 值经 String 兜底(数字/布尔/null)', async () => {
    await initFileLogging({ dir: workDir })
    logRenderer({ level: 'info', message: 42, source: 'console' })
    logRenderer({ level: 'info', message: true, source: 'console' })
    logRenderer({ level: 'info', message: null, source: 'console' })
    await flushLogs()

    const content = await readTodayLog(workDir)
    expect(content).toContain('42')
    expect(content).toContain('true')
    expect(content).toContain('null')
  })

  it('util.inspect 抛错的值记录为「无法序列化的值」', async () => {
    await initFileLogging({ dir: workDir })
    // 自定义 inspect 钩子抛错:util.inspect 会向外抛,coerceToString 捕获后兜底
    const hostile: Record<string | symbol, unknown> = {}
    hostile[inspect.custom] = (): never => {
      throw new Error('inspect 拒绝序列化')
    }
    logRenderer({ level: 'warn', message: hostile, source: 'console' })
    await flushLogs()

    const content = await readTodayLog(workDir)
    expect(content).toContain('[无法序列化的值]')
  })
})

describe('落盘失败上报一次', () => {
  it('appendFile 失败经 console.error 上报一次,后续失败静默', async () => {
    await initFileLogging({ dir: workDir })
    fsGate.failAppend = new Error('ENOSPC: 磁盘已满')

    writeLog('info', 'main', '第一次失败')
    await flushLogs()
    writeLog('info', 'main', '第二次失败')
    await flushLogs()
    fsGate.failAppend = null

    expect(consoleSpies.error).toHaveBeenCalledTimes(1)
    const arg = consoleSpies.error.mock.calls[0].join(' ')
    expect(arg).toContain('[logger] 日志落盘失败，后续失败将静默跳过')
    expect(arg).toContain('ENOSPC')
  })

  it('console 钩子已安装时失败上报不递归落盘(再入守卫)', async () => {
    await initFileLogging({ dir: workDir })
    installConsoleHook()
    fsGate.failAppend = new Error('EACCES: 只读卷')

    console.log('触发失败的写入')
    await flushLogs()
    fsGate.failAppend = null
    writeLog('info', 'main', '上报后的行')
    await flushLogs()

    // 上报走原始 console.error 恰好一次;钩子包裹的 console.error 在 reportingFailure 期间跳过落盘,
    // 失败批次本身丢弃(仅上报),恢复后的写入正常落盘且文件中无「日志落盘失败」递归行
    expect(consoleSpies.error).toHaveBeenCalledTimes(1)
    const content = await readTodayLog(workDir)
    expect(content).toContain('上报后的行')
    expect(content).not.toContain('日志落盘失败')
  })
})

describe('微批窗口与目录切换冲刷', () => {
  it('flushLogs 在无暂存行时早退不产生额外落盘', async () => {
    await initFileLogging({ dir: workDir })
    await flushLogs()
    // 早退语义:init 自身行已随首次 init 的缓冲刷入;无暂存时连续 flush 内容不再增长
    const before = await readTodayLog(workDir)
    await flushLogs()
    expect(await readTodayLog(workDir)).toBe(before)
  })

  it('微批窗口到期自动落盘(无需显式 flush)', async () => {
    await initFileLogging({ dir: workDir })
    writeLog('info', 'main', '窗口到期自动落盘行')
    // 窗口时长读出厂常量(默认 100ms),轮询等待落盘完成
    await vi.waitFor(async () => {
      expect(await readTodayLog(workDir)).toContain('窗口到期自动落盘行')
    }, { timeout: C().log.batchWindowMs * 30 })
  })

  it('工作空间切换后旧目录暂存行先冲刷再重设窗口', async () => {
    await initFileLogging({ dir: workDir })
    writeLog('info', 'main', '旧目录暂存行')
    // 模拟工作空间迁移:把 logDir 切换到新目录(reinit 走 workspace-init 解析)
    mockWs.root = workDir2
    await reinitFileLogging()
    await flushLogs()
    // 旧目录的暂存行应在目录切换时被冲刷落盘(不等到窗口到期),且不与新目录混写
    const oldContent = await readTodayLog(workDir)
    expect(oldContent).toContain('旧目录暂存行')
    expect(oldContent).not.toContain('工作空间迁移完成')
    const newContent = await readTodayLog(join(workDir2, C().paths.logsDir))
    expect(newContent).toContain('工作空间迁移完成：日志目录已重定向至新工作空间 logs/')
    expect(newContent).not.toContain('旧目录暂存行')
  })
})

describe('初始化目录解析与失败重试', () => {
  it('未指定 dir 时解析工作空间根/logs', async () => {
    mockWs.root = workDir
    await initFileLogging()
    writeLog('info', 'main', '工作空间根日志')
    await flushLogs()
    expect(await readTodayLog(join(workDir, C().paths.logsDir))).toContain('工作空间根日志')
  })

  it('工作空间未配置时回退应用配置目录/logs', async () => {
    const appDir = await mkdtemp(join(tmpdir(), 'inkmind-appdir-'))
    mockApp.getPath.mockReturnValue(appDir)
    mockWs.root = null
    await initFileLogging()
    writeLog('info', 'main', '应用配置目录日志')
    await flushLogs()
    expect(await readTodayLog(join(appDir, C().paths.logsDir))).toContain('应用配置目录日志')
    await rmWithRetry(appDir)
  })

  it('初始化失败(mkdir 抛错)上报一次且后续调用可重试成功', async () => {
    fsGate.failMkdir = new Error('EPERM: 目录不可创建')
    await initFileLogging({ dir: workDir })
    expect(consoleSpies.error).toHaveBeenCalledTimes(1)
    fsGate.failMkdir = null
    // initPromise 已清零:再次调用重新初始化并成功
    await initFileLogging({ dir: workDir })
    writeLog('info', 'main', '重试成功行')
    await flushLogs()
    expect(await readTodayLog(workDir)).toContain('重试成功行')
  })

  it('旧代初始化失败不清新一代 initPromise(代际守卫 catch 分支)', async () => {
    // 旧代 init 挂起在 mkdir 门控;reinit 开启新一代(同样挂起);
    // 先让旧代 mkdir 失败:其 catch 因代际不符不得清 initPromise(否则破坏新一代幂等守卫)
    const releases: Array<() => void> = []
    fsGate.gateMkdir = () =>
      new Promise<void>(resolve => {
        releases.push(resolve)
      })
    const oldInit = initFileLogging({ dir: workDir })
    mockWs.root = workDir2
    const reinit = reinitFileLogging()
    await vi.waitFor(() => expect(releases).toHaveLength(2))

    fsGate.failMkdir = new Error('EIO: 旧代目录 IO 错误')
    releases[0]()
    await vi.waitFor(() => expect(consoleSpies.error).toHaveBeenCalledTimes(1))
    await oldInit

    // 旧代 catch 未清 initPromise:此时取 promise 仍复用被门控的新一代(不会新增第三次 mkdir)
    const staleGuarded = initFileLogging({ dir: workDir2 })
    expect(releases).toHaveLength(2)

    // 新一代 mkdir 失败:代际相符,catch 清 initPromise 并静默(已上报过)
    releases[1]()
    await reinit
    await staleGuarded
    expect(consoleSpies.error).toHaveBeenCalledTimes(1)

    fsGate.failMkdir = null
    const retry = initFileLogging({ dir: workDir2 })
    expect(retry).not.toBe(staleGuarded)
    await vi.waitFor(() => expect(releases).toHaveLength(3))
    releases[2]()
    await retry
    writeLog('info', 'main', '代际 catch 守卫后的行')
    await flushLogs()
    expect(await readTodayLog(workDir2)).toContain('代际 catch 守卫后的行')
  })

  it('在途初始化被 reinit 取代时旧代不落 logDir 且不清新一代 promise', async () => {
    // 旧代 init 在 mkdir 处挂起;期间 reinit 开启新一代并成功落值新目录
    const releases: Array<() => void> = []
    fsGate.gateMkdir = () =>
      new Promise<void>(resolve => {
        releases.push(resolve)
      })
    const oldInit = initFileLogging({ dir: workDir })
    mockWs.root = workDir2
    const reinit = reinitFileLogging()
    // 两代 init 的 mkdir 均挂起在门控上后逐一放行(新一代先经 getWorkspaceRoot 微任务)
    await vi.waitFor(() => expect(releases).toHaveLength(2))
    releases[0]()
    releases[1]()
    fsGate.gateMkdir = null
    await Promise.all([oldInit, reinit])

    // 新一代(工作空间解析)胜出:logDir 指向新目录,旧目录无日志文件
    writeLog('info', 'main', '代际守卫后的行')
    await flushLogs()
    expect(await readTodayLog(join(workDir2, C().paths.logsDir))).toContain('代际守卫后的行')
    await expect(readTodayLog(workDir)).rejects.toThrow()
  })
})

describe('reinitFileLogging', () => {
  it('目录未变化时不补重定向留痕', async () => {
    await initFileLogging({ dir: workDir })
    await flushLogs()
    await reinitFileLogging()
    await flushLogs()
    const content = await readTodayLog(workDir)
    expect(content).not.toContain('工作空间迁移完成：日志目录已重定向至新工作空间 logs/')
  })

  it('reinit 失败时沿用旧目录继续可写', async () => {
    await initFileLogging({ dir: workDir })
    fsGate.failMkdir = new Error('EPERM: 新目录不可创建')
    await reinitFileLogging()
    fsGate.failMkdir = null
    writeLog('info', 'main', '迁移失败后仍可写')
    await flushLogs()
    const content = await readTodayLog(workDir)
    expect(content).toContain('迁移失败后仍可写')
    expect(content).not.toContain('工作空间迁移完成：日志目录已重定向至新工作空间 logs/')
  })
})

describe('resolveLogsDir 配置守卫与冲刷期新一代初始化', () => {
  const original = C()

  afterEach(() => {
    setAppConstants(original)
  })

  it('日志目录配置越界（绝对路径/盘符/.. 段/空白）：拒绝解析并给中文错误，不落盘', async () => {
    const invalid = ['/绝对/logs', 'C:\\logs', '../逃逸/logs', '   ']
    for (const logsDir of invalid) {
      setAppConstants({ ...original, paths: { ...original.paths, logsDir } })
      await expect(resolveLogsDir()).rejects.toThrow('日志目录配置必须位于工作空间内的相对路径')
    }
    // 配置守卫拒绝时不得留下任何日志目录产物
    await expect(readdir(workDir)).resolves.toEqual([])
  })

  it('冲刷期间迁移开启新一代初始化：flushLogs 递归等待并落盘新目录的重定向留痕', async () => {
    mockWs.root = workDir
    await initFileLogging()
    writeLog('info', 'main', '迁移前行')
    await flushLogs()

    // 第一次冲刷挂在 await 初始化处：期间 reinit 开启新一代 initPromise，
    // 冲刷收尾必须识别 initPromise 已换代并递归等待新一代（否则新目录暂存行滞留到微批窗口到期）
    const flushing = flushLogs()
    mockWs.root = workDir2
    const reinit = reinitFileLogging()
    await flushing
    await reinit

    // 递归冲刷把新一代的重定向留痕写进新工作空间日志目录
    expect(await readTodayLog(join(workDir2, C().paths.logsDir))).toContain('工作空间迁移完成：日志目录已重定向至新工作空间 logs/')
  })
})

describe('测试复位清理', () => {
  it('writeLog 后立即 reset 清理未到期微批定时器', async () => {
    await initFileLogging({ dir: workDir })
    writeLog('info', 'main', '将被复位丢弃的行')
    // 复位时 batchTimer 非空:清理定时器并丢弃暂存,窗口到期后不得落盘
    resetLoggerForTest()
    await new Promise(resolve => setTimeout(resolve, C().log.batchWindowMs * 5))
    await expect(readTodayLog(workDir)).rejects.toThrow()
  })
})
