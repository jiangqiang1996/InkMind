// 主进程文件日志：统一落盘到工作空间 logs/ 目录（按天分文件、串行队列写入）。
// 三条入口：writeLog 显式写入、installConsoleHook 接管 console.*、logRenderer 接收渲染层 IPC 转发。
// 初始化前的条目先进内存环形缓冲（上限 log.bufferCapacity 条，常量装载前走引导锚点
// BOOTSTRAP_LOG_BUFFER_CAPACITY），initFileLogging 成功后一次性刷入文件；
// 任何写盘失败都不会抛回调用方，仅通过原始 console.error 上报一次。
import { appendFile, mkdir, readdir, stat, unlink } from 'node:fs/promises'
import { join, basename } from 'node:path'
import { performance } from 'node:perf_hooks'
import { inspect } from 'node:util'
import { getAppConfigDir, getWorkspaceRoot } from './fs/workspace-init.js'
import { assertCanonicalPathWithinRoot } from './fs/workspace-path-guard.js'
import { C, isAppConstantsLoaded } from '../shared/app-config.js'
import { BOOTSTRAP_LOG_BUFFER_CAPACITY } from '../shared/protocol.js'

type LogLevel = 'debug' | 'info' | 'warn' | 'error'

/** 日志级别白名单（渲染层 IPC 校验共用；静态字符串键 → Record） */
const LOG_LEVELS: Record<string, true> = { debug: true, info: true, warn: true, error: true }

// 每日日志文件名前缀/后缀（inkmind-YYYY-MM-DD.log）：真源 log.filePrefix/fileSuffix
//（dailyFileName 生成与 pruneOldLogs 清理匹配同源），使用点直读 C()
/** 渲染层日志 scope 前缀 */
const RENDERER_SCOPE_PREFIX = 'renderer:'
/** 分阶段计时日志的 scope（渲染性能 e2e 按 `stage=` 抽取） */
const PERF_SCOPE = 'perf'
/** 被 console 钩子接管的方法 */
const CONSOLE_METHODS = ['log', 'info', 'warn', 'error', 'debug'] as const

// 模块加载时捕获的原始 console 引用：钩子安装后仍照常打印，且供失败上报使用
const originalConsole = {
  log: console.log.bind(console),
  info: console.info.bind(console),
  warn: console.warn.bind(console),
  error: console.error.bind(console),
  debug: console.debug.bind(console)
}

let logDir: string | null = null
let initPromise: Promise<void> | null = null
// 初始化代际计数：reinitFileLogging（工作空间迁移）开启新一代初始化后，仍在异步解析目录的
// 旧一代不得再落值 logDir——否则两代初始化乱序完成会让日志持续写回旧工作空间
let initGeneration = 0
let buffer: string[] = []
// 串行写链：所有落盘都挂在这条 promise 链上，绝不并发 append
let writeQueue: Promise<void> = Promise.resolve()
let hookInstalled = false
// 写失败只上报一次；reportingFailure 防止上报本身再次触发写盘造成递归
let failureReported = false
let reportingFailure = false

const pad = (n: number, len = 2): string => String(n).padStart(len, '0')

/** 本地时间戳，毫秒精度：2026-09-05 12:34:56.789 */
function formatTimestamp(date: Date): string {
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ` +
    `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${pad(date.getMilliseconds(), 3)}`
  )
}

/** 每日日志文件名（写入时刻计算，跨天运行自然切换到新文件） */
function dailyFileName(date: Date): string {
  const name = `${C().log.filePrefix}${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}${C().log.fileSuffix}`
  if (!name || name !== basename(name) || /[\\/\0]/.test(name)) throw new Error('日志文件名配置无效')
  return name
}

/** 安全字符串化任意值：Error 取堆栈，对象走 util.inspect（深度 4），其余 String 兜底 */
function coerceToString(value: unknown): string {
  if (typeof value === 'string') return value
  if (value instanceof Error) return value.stack ?? `${value.name}: ${value.message}`
  try {
    return typeof value === 'object' && value !== null ? inspect(value, { depth: 4 }) : String(value)
  } catch {
    return '[无法序列化的值]'
  }
}

/** 错误文本化单一实现：跨进程共用 shared/error-text（测试无需桩 logger 即可消费） */
export { describeError, describeErrorDetail } from '../shared/error-text.js'

/** 写失败通过 console.error 上报一次（钩子已装时由再入守卫跳过落盘，不会递归），绝不抛回调用方 */
function reportFailureOnce(err: unknown): void {
  if (failureReported || reportingFailure) return
  failureReported = true
  reportingFailure = true
  try {
    console.error('[logger] 日志落盘失败，后续失败将静默跳过:', err)
  } finally {
    reportingFailure = false
  }
}

// 微批暂存：窗口内的行合并为一次 appendFile（每行一次 open/append/close 在批量任务/流式对话
// 期间 IO 次数=行数）；flushLogs 与退出路径立即冲刷，落盘延迟上界 = 窗口时长
let pendingLines: string[] = []
// 微批窗口对应目录：reinitFileLogging（工作空间迁移）切换 logDir 后，
// 未到期定时器不得把新目录的暂存行冲刷进旧目录——入队时检测目录变化先冲刷再重设
let pendingDir: string | null = null
let batchTimer: NodeJS.Timeout | null = null

/** 把暂存行挂上串行写链（文件名在写入时刻计算，支持跨天轮转）。
 *  读取模块级 pendingDir 而非入参：三处调用点（入队目录切换冲刷、微批定时器回调、flushLogs）
 *  均无需重复判空。早退按双字段各自判空（不依赖跨字段不变量），空早退经 flushLogs（无待写时）可达 */
function flushPendingLines(): void {
  const dir = pendingDir
  // 早退双字段各自自洽：不依赖跨字段不变量（pendingDir!==null ⟺ pendingLines.length>0），
  // 未来任一调用点单独清一侧也只产生 no-op，不会出现「有目录无行」空写或「有行无目录」静默丢日志
  if (dir === null || pendingLines.length === 0) {
    pendingLines = []
    pendingDir = null
    return
  }
  const lines = pendingLines
  pendingLines = []
  pendingDir = null
  writeQueue = writeQueue.then(async () => {
    try {
      await appendFile(join(dir, dailyFileName(new Date())), lines.map(line => `${line}\n`).join(''), 'utf-8')
    } catch (err) {
      reportFailureOnce(err)
    }
  })
}

/** 把若干行并入微批窗口（窗口到期/显式冲刷时一次落盘） */
function enqueueLines(dir: string, lines: string[]): void {
  if (lines.length === 0) return
  // 目录切换（工作空间迁移 reinitFileLogging 后）：先把旧目录的暂存行冲刷落盘再重设定时器，
  // 否则旧定时器到期会把新目录的日志写进旧目录（闭包捕获的是入队时刻的 dir）
  if (batchTimer && pendingDir !== null && pendingDir !== dir) {
    clearTimeout(batchTimer)
    batchTimer = null
    flushPendingLines()
  }
  pendingLines.push(...lines)
  pendingDir = dir
  if (!batchTimer) {
    batchTimer = setTimeout(() => {
      batchTimer = null
      // 回调读取模块级当前目录（而非闭包捕获值），与入队时的冲刷判定同源；
      // 微批定时器存在即 pendingDir 非空（不变量），判空由 flushPendingLines 内部统一承担
      flushPendingLines()
    }, C().log.batchWindowMs)
  }
}

/** 写一条日志（主进程调用 scope 传 'main'；渲染层条目为 renderer:<source>） */
export function writeLog(level: LogLevel, scope: string, message: string): void {
  // 方括号同口径收敛：scope 拼进 `[...]` 结构位，渲染层 source 等外部输入含 `] [` 时可伪造行级别/来源（日志注入）
  const safeScope = scope.replace(/[\r\n[\]]/g, ' ')
  const safeMessage = message.replace(/\r/g, '').replace(/\n/g, '\n    ')
  const line = `${formatTimestamp(new Date())} [${level.toUpperCase()}] [${safeScope}] ${safeMessage}`
  if (logDir) {
    enqueueLines(logDir, [line])
    return
  }
  buffer.push(line)
  // 环形缓冲：超出容量丢弃最旧条目。常量装载前（引导最早期，如 loadAppConstants 的告警路径）
  // C() 不可读——截断上界走引导锚点，装载后一律配置真源
  const capacity = isAppConstantsLoaded() ? C().log.bufferCapacity : BOOTSTRAP_LOG_BUFFER_CAPACITY
  if (buffer.length > capacity) buffer.splice(0, buffer.length - capacity)
}

// 上一条计时标记的时刻（performance.now 基准 = 主进程启动）：首条的 delta 即「自进程启动到此阶段」
let perfPreviousAt = 0

/**
 * 记录一个阶段边界（启动链、窗口首帧等）：距上一条标记的耗时 + 自进程启动的累计，落一条 `[perf]` 日志。
 * 仅测量——取时走 perf_hooks，落盘走 writeLog 既有缓冲/微批链，不调度、不改变调用方行为。
 * 行形态 `stage=<id> delta=<ms> total=<ms>[ note=<文本>]` 供 `tests/e2e/render-performance.spec.ts` 的 P8 门禁抽取。
 */
export function perfMark(stage: string, note?: string): void {
  const at = performance.now()
  const delta = at - perfPreviousAt
  perfPreviousAt = at
  writeLog('info', PERF_SCOPE, `stage=${stage} delta=${delta.toFixed(1)} total=${at.toFixed(1)}${note ? ` note=${note}` : ''}`)
}

/** 按 mtime 清理超过 log.retentionDays 天的每日日志（尽力而为，失败静默） */
async function pruneOldLogs(dir: string): Promise<void> {
  try {
    const cutoff = Date.now() - C().log.retentionDays * 24 * 60 * 60 * 1000
    const names = await readdir(dir)
    await Promise.all(
      names
        .filter(name => name.startsWith(C().log.filePrefix) && name.endsWith(C().log.fileSuffix))
        .map(async name => {
          const path = join(dir, name)
          try {
            const info = await stat(path)
            if (info.mtimeMs < cutoff) await unlink(path)
          } catch {
            // 单文件 stat/删除失败不影响其余清理
          }
        })
    )
  } catch {
    // 目录读取失败不影响主流程
  }
}

/** 解析当前日志目录（工作空间根/logs，未配置工作空间时回退应用配置目录/logs）。
 *  initFileLogging 与设置页「打开日志目录」（SETTINGS_OPEN_LOGS_DIR）共用同一口径，
 *  避免两处独立拼接产生漂移（迁移后打开的目录与实际写入目录不一致） */
export async function resolveLogsDir(): Promise<string> {
  const root = (await getWorkspaceRoot()) ?? getAppConfigDir()
  const configured = C().paths.logsDir
  const posix = configured.replace(/\\/g, '/')
  if (!configured.trim() || posix.startsWith('/') || /^[A-Za-z]:/.test(posix) || posix.split('/').includes('..')) {
    throw new Error('日志目录配置必须位于工作空间内的相对路径')
  }
  return assertCanonicalPathWithinRoot(root, configured, { allowMissing: true, blockConfig: false }).absPath
}

/**
 * 初始化文件日志：解析日志目录（工作空间根/logs，未配置工作空间时回退应用配置目录/logs），
 * 建目录、清理过期文件后把初始化前的缓冲刷入文件。幂等；失败不抛出，仅上报一次。
 * 失败后无自动重试：生产中本函数只在 app 启动时调用一次，失败后日志降级为
 * log.bufferCapacity 条内存环形缓冲（writeLog 走 buffer 分支），不引入重试定时器。
 * @param options.dir 测试专用：直接指定日志目录，跳过工作空间解析
 */
export function initFileLogging(options?: { dir?: string }): Promise<void> {
  if (!initPromise) {
    // 代际快照：本次初始化异步解析目录期间 reinitFileLogging 开启更新代际时，本次结果作废
    const generation = initGeneration
    initPromise = (async () => {
      const dir = options?.dir ?? await resolveLogsDir()
      await mkdir(dir, { recursive: true })
      await pruneOldLogs(dir)
      // 代际守卫：已被更新代际取代则放弃落值 logDir；缓冲留给新一代刷入正确目录
      if (generation !== initGeneration) return
      // 先把已缓冲行挂上写链再切换 logDir，保证新旧行按时序落盘
      const pending = buffer
      buffer = []
      enqueueLines(dir, pending)
      logDir = dir
      writeLog('info', 'main', `文件日志已初始化: ${dir}`)
    })().catch(err => {
      // 初始化失败不影响应用启动：上报一次并清空 promise（后续显式调用可重试；生产中无重试触发点，见上方文档注释）。
      // 仅当前代际允许清 initPromise：被更新代际取代时它指向新一代的 promise，误清会破坏新一代的幂等守卫
      if (generation === initGeneration) initPromise = null
      reportFailureOnce(err)
    })
  }
  return initPromise
}

/**
 * 重新初始化文件日志（工作空间迁移成功后调用）：清空幂等缓存重新解析目录，
 * 否则日志持续写入旧工作空间 logs/，迁移后问题无从在新根定位。
 * 成功后补一条重定向留痕（写入新目录）；失败沿用 initFileLogging 的上报口径
 * （logDir 保持旧值继续可写，不抛出）
 */
export function reinitFileLogging(): Promise<void> {
  initPromise = null
  // 推进代际：任何在途的旧一代初始化不得再落值 logDir（见 initFileLogging 的代际守卫）
  initGeneration++
  // 成败以 logDir 是否实际切换判定：initFileLogging 失败时吞错并 resolve（logDir 保持旧值），
  // 若无条件补留痕会在迁移失败后误报「已重定向」，排障时被误导
  const previousDir = logDir
  return initFileLogging().then(() => {
    if (logDir !== previousDir) {
      writeLog('info', 'main', '工作空间迁移完成：日志目录已重定向至新工作空间 logs/')
    }
  })
}

/** 等待已排队的写盘全部完成（供测试断言与退出前尽力落盘使用）：
 *  先冲刷微批窗口内的暂存行，再等待写链收尾。冲刷期间迁移可能推代（reinitFileLogging 重置
 *  initPromise），循环追平新一代直到代际稳定——递归改循环，避免连续迁移叠加时层层递归 */
export async function flushLogs(): Promise<void> {
  for (;;) {
    const initialization = initPromise
    if (initialization) await initialization
    if (batchTimer) {
      clearTimeout(batchTimer)
      batchTimer = null
    }
    flushPendingLines()
    await writeQueue
    // 冲刷期间若迁移启动了新一代初始化，回到循环顶再追一代，避免遗漏暂存行
    if (!initPromise || initPromise === initialization) return
  }
}

// console 方法 → 日志级别映射（log/info 同级）
const CONSOLE_LEVELS: Record<(typeof CONSOLE_METHODS)[number], LogLevel> = {
  log: 'info',
  info: 'info',
  warn: 'warn',
  error: 'error',
  debug: 'debug'
}

/**
 * 接管主进程 console.*：原始 console 照常打印，每次调用同时落盘到日志文件。
 * 幂等；失败上报期间由再入守卫跳过落盘，避免递归。
 */
export function installConsoleHook(): void {
  if (hookInstalled) return
  hookInstalled = true
  for (const method of CONSOLE_METHODS) {
    const level = CONSOLE_LEVELS[method]
    const original = originalConsole[method]
    console[method] = (...args: unknown[]): void => {
      original(...args)
      if (!reportingFailure) writeLog(level, 'main', args.map(coerceToString).join(' '))
    }
  }
}

/** 渲染层 IPC 日志条目：级别白名单校验、消息安全转字符串；返回是否已记录 */
export function logRenderer(payload: unknown): boolean {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return false
  const { level, message, source } = payload as Record<string, unknown>
  // 白名单按自有键校验：in 会命中原型链属性（如 toString），旧存储读取键请用 Object.hasOwn。
  // REPEAT_MODES + Object.hasOwn 白名单校验同款
  if (typeof level !== 'string' || LOG_LEVELS[level] !== true) return false
  const scope = `${RENDERER_SCOPE_PREFIX}${typeof source === 'string' && source.trim() ? source.trim() : 'unknown'}`
  writeLog(level as LogLevel, scope, coerceToString(message))
  return true
}

/** 测试专用：重置内部状态并还原原始 console，保证用例间隔离 */
export function resetLoggerForTest(): void {
  if (hookInstalled) {
    for (const method of CONSOLE_METHODS) {
      console[method] = originalConsole[method]
    }
    hookInstalled = false
  }
  logDir = null
  initPromise = null
  buffer = []
  // 失败上报标志复位：不复位则某用例触发过 reportFailureOnce 后，后续用例的落盘失败被静默跳过
  failureReported = false
  reportingFailure = false
  if (batchTimer) {
    clearTimeout(batchTimer)
    batchTimer = null
  }
  pendingLines = []
  pendingDir = null
  writeQueue = Promise.resolve()
  // 计时基准复位：不复位则用例首条 [perf] 行的 delta 是「距上一用例的标记」，无法与 total 对齐
  perfPreviousAt = 0
}
