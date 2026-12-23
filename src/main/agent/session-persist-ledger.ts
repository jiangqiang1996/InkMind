// 会话持久键台账（工作空间级）：historyKey → 当前生效的 dsh 持久会话键。
//
// 为什么需要落盘：渲染层持久化的是 historyKey（sessionId），而「这个会话当前该 resume 哪一份
// dsh 日志」只存在主进程内存里。切代理会重铸 `::<agentId>`、回退/分支会铸造 `::fork-*`；
// 进程重启后内存清空，若回落稳定键就会 resume 回退前的完整日志（被丢弃的尾部上下文复活）
// 或上一身份的日志（工具面不匹配）。台账让「下一条消息用哪个持久键」跨进程成立。
//
// 安全边界：台账在用户工作空间内（用户可写），读取时只接受 `inkmind:` 前缀的键与非空代理 id；
// 非法条目逐条剔除（最坏退化回稳定键，不会指向任意文件）。
import { join } from 'node:path'
import { readFile } from 'node:fs/promises'
import { INKMIND_DIR } from '../../shared/protocol.js'
import { C } from '../../shared/app-config.js'
import { writeJson } from '../fs/json-ops.js'
import { writeLog } from '../logger.js'

import { describeError } from '../../shared/error-text.js'
interface PersistLedgerEntry {
  /** 当前生效的 dsh 持久会话键（`inkmind:<novelId>::<historyKey>[::fork-*]`） */
  persistKey: string
  /** 铸这把键时的代理身份（与内存 mintedFor 同义：身份变了要再铸一代） */
  agentId: string
}

export type PersistLedger = Map<string, PersistLedgerEntry>

function ledgerPath(cwd: string): string {
  return join(cwd, INKMIND_DIR, C().paths.sessionPersistLedgerFile)
}

/** 读取台账（缺失/损坏/非法条目一律降级为空/剔除，绝不阻断会话建立）。
 *  条目的书号必须与当前小说一致：把 A 书的 historyKey 指到 B 书会话日志上会让 A 书 resume B 书上下文。 */
export async function readSessionPersistLedger(cwd: string, novelId: string): Promise<PersistLedger> {
  const pending: PersistLedger = new Map()
  let parsed: unknown
  try {
    parsed = JSON.parse(await readFile(ledgerPath(cwd), 'utf-8'))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      writeLog('warn', 'agent', `session_persist_ledger_read_failed cwd=${cwd}: ${describeError(error)}`)
    }
    return pending
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return pending
  for (const [historyKey, raw] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) continue
    const { persistKey, agentId } = raw as { persistKey?: unknown; agentId?: unknown }
    if (typeof persistKey !== 'string' || !persistKey.startsWith('inkmind:') || !persistKey.includes('::')) continue
    // 书号必须属于本小说（键形态 inkmind:<novelId>::<historyKey>）
    const keyNovelId = persistKey.slice('inkmind:'.length, persistKey.indexOf('::'))
    if (keyNovelId !== novelId) continue
    if (typeof agentId !== 'string' || !agentId.trim()) continue
    pending.set(historyKey, { persistKey, agentId })
  }
  return pending
}

/** 同台账路径的写入串行链：磁盘原子替换与后续读取竞争、或两个 manager 实例交替写时，
 *  晚提交的旧快照绝不能覆盖新快照。 */
const writeChains = new Map<string, Promise<void>>()
/** 瞬时文件占用（Windows 杀软/索引/轮询读取）重试次数：在原子写自带 rename 重试之上的外层兜底 */
const WRITE_ATTEMPTS = 3
const WRITE_RETRY_DELAY_MS = 40

/** 落盘台账（best-effort：失败留痕不抛，下一次变更会整体重写）。按路径串行 + 瞬时占用重试。 */
export function writeSessionPersistLedger(cwd: string, entries: PersistLedger): Promise<void> {
  const path = ledgerPath(cwd)
  const record: Record<string, PersistLedgerEntry> = {}
  for (const [historyKey, entry] of entries) record[historyKey] = entry
  const run = async (): Promise<void> => {
    for (let attempt = 1; ; attempt += 1) {
      try {
        await writeJson(path, record)
        return
      } catch (error) {
        if (attempt >= WRITE_ATTEMPTS) {
          writeLog('warn', 'agent', `session_persist_ledger_write_failed cwd=${cwd}: ${describeError(error)}`)
          return
        }
        await new Promise(resolve => setTimeout(resolve, WRITE_RETRY_DELAY_MS * attempt))
      }
    }
  }
  const next = (writeChains.get(path) ?? Promise.resolve()).then(run, run)
  writeChains.set(path, next)
  // run 内部吞掉全部错误，next 永不 reject；结算后按「尾部仍是自己」回收，Map 不随书数增长
  void next.finally(() => { if (writeChains.get(path) === next) writeChains.delete(path) })
  return next
}
