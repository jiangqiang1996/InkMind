/**
 * local-credentials 损坏覆盖防线补充（-extra2）
 *
 * 覆盖点（覆盖写损坏 auth.json 前「先备份、备份成功也拒绝覆盖」的失败关闭契约）：
 * - 原文件读取失败：不得写 0 字节 .bak 冒充有效备份，error 留痕如实记录，拒绝覆盖；
 * - 备份写入失败：error 留痕如实记录失败原因，不谎称「已备份」，拒绝覆盖；
 * - 备份成功：.bak 内容与损坏原文逐字节一致，warn 留痕记录备份路径，随后仍拒绝覆盖
 *   （其它供应商密文不得被静默清空），原文件保持损坏形态；
 * - 合法档案的覆盖写留痕键集合变化（仅键名，绝不落密文/明文）。
 *
 * 真实临时文件系统 + node:fs/promises 部分 mock（默认委托真实实现，仅故障注入路径受控）；
 * 日志经 logger.js 的 writeLog spy 断言（不触碰真实日志文件）。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtemp, mkdir } from 'node:fs/promises'
import type * as Fsp from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { rmWithRetry } from '../../helpers/cleanup'
import type * as LoggerModule from '../../../src/main/logger.js'

const { mockReadFile, mockWriteFile, mockWriteLog } = vi.hoisted(() => ({
  mockReadFile: vi.fn(),
  mockWriteFile: vi.fn(),
  mockWriteLog: vi.fn(),
}))

// safeStorage 隔离（模块导入链含 electron；本文件不触达加解密路径）
vi.mock('../../../src/main/safe-storage.js', () => ({
  SafeStorageHelper: {
    isAvailable: () => true,
    encrypt: (value: string) => Buffer.from(value, 'utf-8').toString('base64'),
    decrypt: (value: string) => Buffer.from(value, 'base64').toString('utf-8'),
  },
}))

const realFsp = await vi.importActual<typeof Fsp>('node:fs/promises')

// node:fs/promises 部分 mock：readFile/writeFile 默认委托真实实现，仅按用例对特定路径注入故障
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof Fsp>()
  const readFile = (...args: unknown[]) => mockReadFile(...args)
  const writeFile = (...args: unknown[]) => mockWriteFile(...args)
  return { ...actual, default: { ...actual, readFile, writeFile }, readFile, writeFile }
})

// importOriginal 展开保留真实导出，仅 writeLog 替换为 spy
vi.mock('../../../src/main/logger.js', async (importOriginal) => {
  const actual = await importOriginal<typeof LoggerModule>()
  return { ...actual, writeLog: mockWriteLog }
})

import { saveAuthMap, getAuthPath, loadAuthMap } from '../../../src/main/fs/local-credentials.js'

const BROKEN_RAW = '{ 损坏的 json'
/** 密文占位：合法 safeStorage 形态（base64、不含冒号），与损坏防线断言同口径 */
function cipher(value: string): string {
  return Buffer.from(`enc:${value}`, 'utf-8').toString('base64')
}
let dir: string
let authFile: string

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'inkmind-local-credentials-extra2-'))
  await mkdir(join(dir, 'local'), { recursive: true })
  authFile = getAuthPath(dir)
  mockReadFile.mockReset()
  mockWriteFile.mockReset()
  mockWriteLog.mockReset()
  mockReadFile.mockImplementation(realFsp.readFile)
  mockWriteFile.mockImplementation(realFsp.writeFile)
  // 损坏档案在 json-ops 层的取证留痕：静音 console.error 避免污染输出
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

afterEach(async () => {
  vi.restoreAllMocks()
  await rmWithRetry(dir)
})

function logMessages(level: string): string[] {
  return mockWriteLog.mock.calls
    .filter(call => call[0] === level && call[1] === 'main')
    .map(call => String(call[2]))
}

function warnMessages(): string[] {
  return logMessages('warn')
}

function errorMessages(): string[] {
  return logMessages('error')
}

describe('saveAuthMap 损坏文件的备份与拒绝覆盖', () => {
  it('原文件读取失败：error 留痕如实记录，不留 0 字节 .bak，拒绝覆盖', async () => {
    await realFsp.writeFile(authFile, BROKEN_RAW, 'utf-8')
    // 故障注入：损坏文件本身可读失败（Windows 句柄占用），其余读取委托真实实现
    mockReadFile.mockImplementation(async (target: unknown, ...rest: unknown[]) => {
      if (String(target) === authFile) throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' })
      return (realFsp.readFile as (...a: unknown[]) => Promise<unknown>)(target, ...rest)
    })

    await expect(saveAuthMap(dir, { provider: cipher('key') }))
      .rejects.toThrow('auth.json 文件损坏，已保留原文件并拒绝覆盖')

    // 读失败不得谎称已备份：仅 error 留痕，且带失败原因
    expect(errorMessages().some(message => message.includes('auth.json 损坏且原文件读取失败，拒绝覆盖')))
      .toBe(true)
    expect(warnMessages().some(message => message.includes('已备份至'))).toBe(false)
    // 备份缺失（0 字节 .bak 冒充有效备份与「无备份」语义相反，必须不落盘）
    expect(existsSync(`${authFile}.bak`)).toBe(false)
    // 拒绝覆盖：原损坏档案逐字节保留
    expect(await realFsp.readFile(authFile, 'utf-8')).toBe(BROKEN_RAW)
  })

  it('备份写入失败：error 留痕如实记录失败原因，不谎称「已备份」，拒绝覆盖', async () => {
    await realFsp.writeFile(authFile, BROKEN_RAW, 'utf-8')
    // 故障注入：仅 .bak 备份写入失败（磁盘写满），其余写入委托真实实现
    mockWriteFile.mockImplementation(async (target: unknown, ...rest: unknown[]) => {
      if (String(target) === `${authFile}.bak`) throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' })
      return (realFsp.writeFile as (...a: unknown[]) => Promise<unknown>)(target, ...rest)
    })

    await expect(saveAuthMap(dir, { provider: cipher('key') }))
      .rejects.toThrow('auth.json 文件损坏且原文件备份失败，已拒绝覆盖')

    expect(errorMessages().some(message => message.includes('auth.json 损坏且备份失败，拒绝覆盖'))).toBe(true)
    expect(warnMessages().some(message => message.includes('已备份至'))).toBe(false)
    expect(existsSync(`${authFile}.bak`)).toBe(false)
    // 备份不可用即拒绝覆盖：原损坏档案保持不变
    expect(await realFsp.readFile(authFile, 'utf-8')).toBe(BROKEN_RAW)
  })

  it('备份成功：.bak 与损坏原文逐字节一致，留痕记录备份路径，仍拒绝覆盖原档', async () => {
    await realFsp.writeFile(authFile, BROKEN_RAW, 'utf-8')

    await expect(saveAuthMap(dir, { provider: cipher('key') }))
      .rejects.toThrow('auth.json 文件损坏，已保留原文件并拒绝覆盖')

    expect(warnMessages().some(message => message.includes(`已备份至 ${authFile}.bak，拒绝覆盖`))).toBe(true)
    expect(await realFsp.readFile(`${authFile}.bak`, 'utf-8')).toBe(BROKEN_RAW)
    // 拒绝覆盖是硬约束：备份成功也不落新值，密文条目不被静默清空
    expect(await realFsp.readFile(authFile, 'utf-8')).toBe(BROKEN_RAW)
    // 读侧同一失败关闭口径：按空凭据处理，损坏档保留供手工恢复
    await expect(loadAuthMap(dir)).resolves.toEqual({})
  })

  it('覆盖写留痕键集合变化（仅键名）：移除键被点名，条目数记录前后', async () => {
    const keepCipher = cipher('a')
    const dropCipher = cipher('b')
    await realFsp.writeFile(authFile, JSON.stringify({ keep: keepCipher, drop: dropCipher }), 'utf-8')

    await saveAuthMap(dir, { keep: keepCipher })

    const info = mockWriteLog.mock.calls.find(call => call[0] === 'info' && call[1] === 'main')?.[2] as string
    expect(info).toContain('条目数 2→1')
    expect(info).toContain('移除键=drop')
    // 仅键名入日志：密文不得出现在任何留痕中
    expect(mockWriteLog.mock.calls.some(call => String(call[2]).includes(dropCipher))).toBe(false)
  })
})
