// 会话持久键台账（main/agent/session-persist-ledger）单元契约：
// 读侧只接受 inkmind:<本书书号>:: 前缀 + 非空代理 id（台账在用户工作空间内，可被手改），
// 缺失/损坏/非法条目与跨书条目一律降级为空/逐条剔除，写侧失败只留痕不抛。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { C } from '../../../src/shared/app-config.js'
import { INKMIND_DIR } from '../../../src/shared/protocol.js'

vi.mock('../../../src/main/logger.js', () => ({ writeLog: vi.fn() }))

const { writeLog: mockWriteLog } = await import('../../../src/main/logger.js')
import {
  readSessionPersistLedger,
  writeSessionPersistLedger,
} from '../../../src/main/agent/session-persist-ledger.js'

let cwd = ''
let inkmindDir = ''

function ledgerPath(): string {
  return join(inkmindDir, C().paths.sessionPersistLedgerFile)
}

beforeEach(async () => {
  vi.clearAllMocks()
  cwd = await mkdtemp(join(tmpdir(), 'inkmind-persist-ledger-'))
  inkmindDir = join(cwd, INKMIND_DIR)
  await mkdir(inkmindDir, { recursive: true })
})

afterEach(async () => {
  await rm(cwd, { recursive: true, force: true })
})

describe('会话持久键台账', () => {
  it('缺失文件：空台账（首次运行/从未切过身份）', async () => {
    expect(await readSessionPersistLedger(cwd, 'n1')).toEqual(new Map())
  })

  it('只收合法条目：inkmind:<本书>:: 前缀、双冒号与代理 id 缺一即剔除', async () => {
    await writeFile(ledgerPath(), JSON.stringify({
      good: { persistKey: 'inkmind:n1::s1::general', agentId: 'novel-general' },
      'bad-prefix': { persistKey: '/etc/passwd', agentId: 'novel-writer' },
      'bad-shape': { persistKey: 'inkmind:n1', agentId: 'novel-writer' },
      'bad-agent': { persistKey: 'inkmind:n1::s1', agentId: '  ' },
      'other-book': { persistKey: 'inkmind:n2::s1::general', agentId: 'novel-general' },
      'not-object': 42,
    }), 'utf-8')
    const ledger = await readSessionPersistLedger(cwd, 'n1')
    expect([...ledger.keys()]).toEqual(['good'])
    expect(ledger.get('good')).toEqual({ persistKey: 'inkmind:n1::s1::general', agentId: 'novel-general' })
  })

  it('损坏 JSON：空台账并留痕（不阻断会话建立）', async () => {
    await writeFile(ledgerPath(), '{ 不是 JSON', 'utf-8')
    expect(await readSessionPersistLedger(cwd, 'n1')).toEqual(new Map())
    expect(mockWriteLog).toHaveBeenCalledWith('warn', 'agent', expect.stringContaining('session_persist_ledger_read_failed'))
  })

  it('写后读回：条目完整往返', async () => {
    const entries = new Map([
      ['s1', { persistKey: 'inkmind:n1::s1::general', agentId: 'novel-general' }],
      ['s2', { persistKey: 'inkmind:n1::s2::fork-abc', agentId: 'novel-writer' }],
    ])
    await writeSessionPersistLedger(cwd, entries)
    expect(await readSessionPersistLedger(cwd, 'n1')).toEqual(entries)
  })

  it('并发写入按调用序串行落盘：后一次快照覆盖前一次，不被早到旧写回滚', async () => {
    const first = new Map([['s1', { persistKey: 'inkmind:n1::s1', agentId: 'novel-writer' }]])
    const second = new Map([['s1', { persistKey: 'inkmind:n1::s1::novel-general', agentId: 'novel-general' }]])
    await Promise.all([writeSessionPersistLedger(cwd, first), writeSessionPersistLedger(cwd, second)])
    expect(await readSessionPersistLedger(cwd, 'n1')).toEqual(second)
  })

  it('写失败只留痕：目标路径被目录占位时 resolves 且不抛', async () => {
    await rm(ledgerPath(), { force: true })
    await mkdir(ledgerPath(), { recursive: true })
    await expect(writeSessionPersistLedger(cwd, new Map())).resolves.toBeUndefined()
    expect(mockWriteLog).toHaveBeenCalledWith('warn', 'agent', expect.stringContaining('session_persist_ledger_write_failed'))
  })
})
