/**
 * 供应商配置双文件事务单测（src/main/settings/provider-config-transaction.ts）
 *
 * 契约（models.json 与 local/auth.json 作为一个可恢复提交单元）：
 * - 进入事务先对两侧建原始字节快照；任一侧 JSON 损坏即先备份 .bak 再抛错，
 *   事务体零执行（损坏密文/端点不被半途覆盖）；
 * - 快照路径身份异常（符号链接/非普通文件）fail-closed 抛 transactionPathInvalid；
 * - tx.write 之外抛错（未开写）不上抛回滚、原文件零触碰；
 * - tx.write 之内任一写入失败即恢复两侧原始字节（原本不存在的文件恢复为不存在）；
 * - 回滚本身失败时抛 transactionRollbackFailed 并把逐路径原因与原始错误挂进 cause；
 * - writeProviderConfigPair 把 models + auth 收进同一次 transaction.write。
 *
 * 真实临时文件系统 + node:fs/promises 部分 mock（默认委托真实实现，仅回滚写入受控失败）；
 * 留痕经 logger.js 的 writeLog spy 断言（不触碰真实日志文件）。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import type * as Fsp from 'node:fs/promises'
import { rmWithRetry } from '../../helpers/cleanup'
import { C } from '../../../src/shared/app-config.js'
import type * as LoggerModule from '../../../src/main/logger.js'

const { mockWriteFile, mockWriteLog } = vi.hoisted(() => ({
  mockWriteFile: vi.fn(),
  mockWriteLog: vi.fn(),
}))

// safeStorage 隔离（local-credentials 的导入链含 electron；本文件走密文原样写入，不触达加解密）
vi.mock('../../../src/main/safe-storage.js', () => ({
  SafeStorageHelper: {
    isAvailable: () => true,
    encrypt: (value: string) => Buffer.from(value, 'utf-8').toString('base64'),
    decrypt: (value: string) => Buffer.from(value, 'base64').toString('utf-8'),
  },
}))

vi.mock('../../../src/main/logger.js', async (importOriginal) => {
  const actual = await importOriginal<typeof LoggerModule>()
  return { ...actual, writeLog: mockWriteLog }
})

const realFsp = await vi.importActual<typeof Fsp>('node:fs/promises')
/** 原子写临时文件判据：target 是 dir 直属（不含子目录）下的 atomicWriteTmpPrefix 临时文件 */
function isAtomicTmpUnder(target: unknown, dir: string): boolean {
  const text = String(target)
  return dirname(text) === dir && text.includes(C().paths.atomicWriteTmpPrefix)
}


// node:fs/promises 部分 mock：writeFile 默认委托真实实现，仅回滚/备份写入可受控失败
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof Fsp>()
  const writeFile = (...args: unknown[]) => mockWriteFile(...args)
  return { ...actual, default: { ...actual, writeFile }, writeFile }
})

import {
  withProviderConfigTransaction,
  writeProviderConfigPair,
} from '../../../src/main/settings/provider-config-transaction.js'

let inkmindDir: string
let modelsPath: string
let authPath: string

const VALID_MODELS = '{"providers":[]}'
const VALID_AUTH = '{"p1":"Y2lwaGVy"}'

beforeEach(async () => {
  inkmindDir = await mkdtemp(join(tmpdir(), 'inkmind-provider-tx-'))
  modelsPath = join(inkmindDir, C().paths.modelsFile)
  authPath = join(inkmindDir, C().paths.localDir, C().paths.authFile)
  await mkdir(join(inkmindDir, C().paths.localDir), { recursive: true })
  mockWriteFile.mockReset()
  mockWriteFile.mockImplementation(realFsp.writeFile)
  mockWriteLog.mockReset()
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

afterEach(async () => {
  vi.restoreAllMocks()
  await rmWithRetry(inkmindDir)
})

async function seedPair(): Promise<void> {
  await writeFile(modelsPath, VALID_MODELS, 'utf-8')
  await writeFile(authPath, VALID_AUTH, 'utf-8')
}

/** 期望的中文错误文案（模板真源 constants settings.form，经 {kind} 插值） */
function corruptMessage(kind: string): string {
  return `${C().settings.form.transactionCorrupt.replace('{kind}', kind)}`
}
function backupFailedMessage(kind: string): string {
  return `${C().settings.form.transactionBackupFailed.replace('{kind}', kind)}`
}

function logMessages(level: string): string[] {
  return mockWriteLog.mock.calls
    .filter(call => call[0] === level && call[1] === 'settings')
    .map(call => String(call[2]))
}

describe('withProviderConfigTransaction 快照与损坏闸门', () => {
  it('两侧文件均缺失：快照记为不存在，事务正常执行', async () => {
    const result = await withProviderConfigTransaction(inkmindDir, async () => 'ok')
    expect(result).toBe('ok')
    // 缺失不是损坏：零留痕
    expect(mockWriteLog.mock.calls).toEqual([])
  })

  it('models.json JSON 损坏：先备份再抛错，事务体零执行且两侧原档零触碰', async () => {
    const broken = '{oops'
    await writeFile(modelsPath, broken, 'utf-8')
    await writeFile(authPath, VALID_AUTH, 'utf-8')
    let entered = false

    await expect(withProviderConfigTransaction(inkmindDir, async () => { entered = true }))
      .rejects.toThrow(corruptMessage('models.json'))

    expect(entered).toBe(false)
    expect(await readFile(`${modelsPath}.bak`, 'utf-8')).toBe(broken)
    expect(logMessages('warn').some(message => message.includes('供应商配置事务发现 models.json 损坏，已保留备份'))).toBe(true)
    expect(await readFile(modelsPath, 'utf-8')).toBe(broken)
    expect(await readFile(authPath, 'utf-8')).toBe(VALID_AUTH)
  })

  it('auth.json 为数组（非对象形状）：同样先备份再抛错', async () => {
    const broken = '[1,2]'
    await writeFile(modelsPath, VALID_MODELS, 'utf-8')
    await writeFile(authPath, broken, 'utf-8')

    await expect(withProviderConfigTransaction(inkmindDir, async () => undefined))
      .rejects.toThrow(`${corruptMessage('auth.json')}：${authPath}`)
    expect(await readFile(`${authPath}.bak`, 'utf-8')).toBe(broken)
    expect(await readFile(authPath, 'utf-8')).toBe(broken)
  })

  it('损坏档备份写入失败：抛 transactionBackupFailed，error 留痕如实记录', async () => {
    await writeFile(modelsPath, '{oops', 'utf-8')
    // 备份经 writeTextAtomically 落盘（tmp 写 + rename）：注入「models 目录下的原子写临时文件」失败，
    // 等价于旧口径的「.bak 直写失败」（tmp 即 .bak 的前身）
    mockWriteFile.mockImplementation(async (target: unknown, ...rest: unknown[]) => {
      if (isAtomicTmpUnder(target, inkmindDir)) throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' })
      return (realFsp.writeFile as (...a: unknown[]) => Promise<unknown>)(target, ...rest)
    })

    await expect(withProviderConfigTransaction(inkmindDir, async () => undefined))
      .rejects.toThrow(backupFailedMessage('models.json'))
    expect(existsSync(`${modelsPath}.bak`)).toBe(false)
    expect(logMessages('error').some(message => message.includes('供应商配置事务发现 models.json 损坏且备份失败'))).toBe(true)
  })

  it('备份失败抛出非 Error 值：留痕归一为字符串，错误仍按备份失败口径上抛', async () => {
    await writeFile(modelsPath, '{oops', 'utf-8')
    mockWriteFile.mockImplementation(async (target: unknown, ...rest: unknown[]) => {
      // 抛非 Error：留痕侧的 String(err) 归一不得让留痕本身崩溃
      if (isAtomicTmpUnder(target, inkmindDir)) throw '磁盘掉了'
      return (realFsp.writeFile as (...a: unknown[]) => Promise<unknown>)(target, ...rest)
    })

    await expect(withProviderConfigTransaction(inkmindDir, async () => undefined))
      .rejects.toThrow(backupFailedMessage('models.json'))
    expect(logMessages('error').some(message => message.includes('磁盘掉了'))).toBe(true)
  })

  it('快照路径是非普通文件（目录占用）：fail-closed 抛 transactionPathInvalid', async () => {
    await mkdir(modelsPath, { recursive: true })
    await expect(withProviderConfigTransaction(inkmindDir, async () => undefined))
      .rejects.toThrow(C().settings.form.transactionPathInvalid.replace('{kind}', 'models.json'))
    // 身份异常不是损坏：不产 .bak
    expect(existsSync(`${modelsPath}.bak`)).toBe(false)
  })
})

describe('withProviderConfigTransaction 回滚', () => {
  it('事务体在 tx.write 之外抛错：不上抛回滚，原文件零触碰', async () => {
    await seedPair()

    await expect(withProviderConfigTransaction(inkmindDir, async () => { throw new Error('业务失败') }))
      .rejects.toThrow('业务失败')

    // 未开写 → 无回滚留痕，磁盘真值原样
    expect(logMessages('error')).toEqual([])
    expect(await readFile(modelsPath, 'utf-8')).toBe(VALID_MODELS)
    expect(await readFile(authPath, 'utf-8')).toBe(VALID_AUTH)
  })

  it('tx.write 内写入后失败：两侧恢复原始字节，原始错误上抛', async () => {
    await seedPair()

    await expect(withProviderConfigTransaction(inkmindDir, async transaction => {
      await transaction.write(async () => {
        await writeFile(modelsPath, '{"providers":[{"id":"x"}]}', 'utf-8')
        await writeFile(authPath, '{"p1":"bmV3"}', 'utf-8')
        throw new Error('第二步失败')
      })
    })).rejects.toThrow('第二步失败')

    expect(logMessages('error').some(message => message.includes('供应商配置事务失败，已执行双侧恢复 rollbackErrors=0'))).toBe(true)
    expect(await readFile(modelsPath, 'utf-8')).toBe(VALID_MODELS)
    expect(await readFile(authPath, 'utf-8')).toBe(VALID_AUTH)
  })

  it('原本不存在的侧在回滚后恢复为不存在（不凭空造出空档）', async () => {
    await writeFile(modelsPath, VALID_MODELS, 'utf-8')
    // auth.json 从未存在

    await expect(withProviderConfigTransaction(inkmindDir, async transaction => {
      await transaction.write(async () => {
        await writeFile(authPath, '{"p1":"bmV3"}', 'utf-8')
        throw new Error('提交中断')
      })
    })).rejects.toThrow('提交中断')

    expect(existsSync(authPath)).toBe(false)
    expect(await readFile(modelsPath, 'utf-8')).toBe(VALID_MODELS)
  })

  it('回滚本身失败：抛 transactionRollbackFailed，逐路径原因入消息，原始错误挂进 cause', async () => {
    await seedPair()
    const original = new Error('业务失败')
    // 只让 models.json 的回滚写失败（auth 侧回滚照常成功）：恢复经 writeTextAtomically
    // 落盘（tmp 即在 models 所在目录），注入「inkmindDir 直属目录下的原子写临时文件」失败；
    // auth.json 在 local/ 子目录，临时文件不同目录，不受影响
    mockWriteFile.mockImplementation(async (target: unknown) => {
      if (isAtomicTmpUnder(target, inkmindDir)) {
        throw Object.assign(new Error('EPERM: 拒绝访问'), { code: 'EPERM' })
      }
      return (realFsp.writeFile as (...a: unknown[]) => Promise<unknown>)(target)
    })

    let caught: unknown
    try {
      await withProviderConfigTransaction(inkmindDir, async transaction => {
        await transaction.write(async () => { throw original })
      })
    } catch (error) {
      caught = error
    }

    expect(caught).toBeInstanceOf(Error)
    expect((caught as Error).message).toContain(C().settings.form.transactionRollbackFailed)
    expect((caught as Error).message).toContain(modelsPath)
    expect((caught as Error).message).toContain('EPERM: 拒绝访问')
    expect((caught as Error).cause).toBe(original)
    expect(logMessages('error').some(message => message.includes('供应商配置事务回滚失败'))).toBe(true)
    // auth 侧回滚成功：数据未停留在半提交态
    expect(await readFile(authPath, 'utf-8')).toBe(VALID_AUTH)
  })

  it('回滚失败抛出非 Error 值：原因归一为字符串入消息与留痕', async () => {
    await seedPair()
    mockWriteFile.mockImplementation(async (target: unknown) => {
      if (isAtomicTmpUnder(target, inkmindDir)) throw '回滚被占用'
      return (realFsp.writeFile as (...a: unknown[]) => Promise<unknown>)(target)
    })

    await expect(withProviderConfigTransaction(inkmindDir, async transaction => {
      await transaction.write(async () => { throw new Error('业务失败') })
    })).rejects.toThrow('回滚被占用')

    expect(logMessages('error').some(message => message.includes('reason=回滚被占用'))).toBe(true)
  })
})

describe('writeProviderConfigPair', () => {
  it('models 与 auth 收进同一次 transaction.write：成功时两侧同时落盘', async () => {
    await seedPair()

    await withProviderConfigTransaction(inkmindDir, async transaction => {
      await writeProviderConfigPair(transaction, inkmindDir, modelsPath, { providers: [{ id: 'n1' }] }, { p1: 'Y2lwaGVyMg==' })
    })

    expect(JSON.parse(await readFile(modelsPath, 'utf-8'))).toEqual({ providers: [{ id: 'n1' }] })
    expect(JSON.parse(await readFile(authPath, 'utf-8'))).toEqual({ p1: 'Y2lwaGVyMg==' })
  })

  it('auth 覆盖写失败：models 一并回滚到事务前字节', async () => {
    await seedPair()
    // auth 侧的原子写落在 local/ 下的 .tmp-* 中转文件：让该写入失败即模拟 auth 提交中断
    const localTmp = `/${C().paths.localDir}/`
    mockWriteFile.mockImplementation(async (target: unknown, ...rest: unknown[]) => {
      const key = String(target).replace(/\\/g, '/')
      if (key.includes(localTmp) && key.includes(C().paths.atomicWriteTmpPrefix)) {
        throw Object.assign(new Error('ENOSPC: 空间不足'), { code: 'ENOSPC' })
      }
      return (realFsp.writeFile as (...a: unknown[]) => Promise<unknown>)(target, ...rest)
    })

    await expect(withProviderConfigTransaction(inkmindDir, async transaction => {
      await writeProviderConfigPair(transaction, inkmindDir, modelsPath, { providers: [{ id: 'n2' }] }, { p1: 'bmV3' })
    })).rejects.toThrow('ENOSPC')

    // models 已先写成功但被回滚：两侧回到事务前字节，数据不停留在半提交态
    expect(await readFile(modelsPath, 'utf-8')).toBe(VALID_MODELS)
    expect(await readFile(authPath, 'utf-8')).toBe(VALID_AUTH)
  })
})
