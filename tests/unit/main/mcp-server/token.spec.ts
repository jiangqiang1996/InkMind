/**
 * 对外 MCP 服务端接入令牌单元测试
 *
 * 覆盖 mcpTokenPath / ensureMcpToken / rotateMcpToken 三个导出与内部 writeTokenFile：
 * 密文落盘与明文降级两条分支、首次生成、复用既有令牌、读失败与解密失败后的重新生成、
 * 原子替换（无 .tmp 残留）、轮换后旧令牌立即失效。
 * 外部边界：electron safeStorage（mock 为带前缀的假系统密钥存储，形状与 DPAPI 一致：
 * 字节进、base64 出）、node:fs/promises 的 readFile（mock —— 「文件在但读不出」「文件在但
 * 为空」两种形态在真实 fs 上无法稳定构造）、logger.writeLog（mock，断言留痕）；
 * writeFile / rename 走真实文件系统，断言的是真实落盘产物而非桩回执。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'

vi.mock('electron', () => ({
  safeStorage: {
    isEncryptionAvailable: vi.fn(),
    encryptString: vi.fn(),
    decryptString: vi.fn(),
  },
}))

// logger 是留痕出口：mock 后逐条断言中文留痕文案（明文降级 / 读失败重生成 / 生成 / 轮换）
const logMock = vi.hoisted(() => ({ writeLog: vi.fn() }))
vi.mock('../../../../src/main/logger', () => ({ writeLog: logMock.writeLog }))

// 只拦 readFile / unlink：writeFile / rename 必须保持真实实现，否则「原子替换」这条契约无从核验
const fsMock = vi.hoisted(() => ({
  readFile: vi.fn(),
  unlinkFails: false,
  real: null as null | ((path: string, encoding: 'utf-8') => Promise<string>),
}))
vi.mock('node:fs/promises', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  fsMock.real = actual.readFile as unknown as (path: string, encoding: 'utf-8') => Promise<string>
  return {
    ...actual,
    readFile: fsMock.readFile,
    unlink: async (path: string) => {
      if (fsMock.unlinkFails) {
        fsMock.unlinkFails = false
        throw new Error('unlink 故障注入')
      }
      return actual.unlink(path)
    },
  }
})

import { safeStorage } from 'electron'
import { C } from '../../../../src/shared/app-config'
import { mcpTokenPath, ensureMcpToken, rotateMcpToken } from '../../../../src/main/mcp-server/token'

/** 假系统密钥存储的密文前缀：encryptString 写入、decryptString 校验，两侧同口径 */
const CIPHER_PREFIX = 'enc:'

let dirs: string[] = []

async function newUserDataDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'inkmind-mcp-token-'))
  dirs.push(dir)
  return dir
}

/** 磁盘上落盘的密文（safeStorage 可用时）反解回明文，用于核验「盘上就是刚发的那个令牌」 */
function storedPlain(dir: string): string {
  const raw = readFileSync(mcpTokenPath(dir), 'utf-8')
  return Buffer.from(raw, 'base64').toString('utf-8')
}

beforeEach(() => {
  logMock.writeLog.mockClear()
  fsMock.readFile.mockReset()
  // 默认走真实 fs：只有显式声明的用例才替换读侧行为
  fsMock.readFile.mockImplementation(fsMock.real as (path: string, encoding: 'utf-8') => Promise<string>)
  // 默认 safeStorage 可用，假密钥存储按前缀往返（encrypt 与 decrypt 同一条编码）
  vi.mocked(safeStorage.isEncryptionAvailable).mockReturnValue(true)
  vi.mocked(safeStorage.encryptString).mockImplementation((plain: string) => Buffer.from(`${CIPHER_PREFIX}${plain}`, 'utf-8'))
  vi.mocked(safeStorage.decryptString).mockImplementation((cipher: Buffer) => {
    const raw = cipher.toString('utf-8')
    if (!raw.startsWith(CIPHER_PREFIX)) throw new Error('密文不属于本系统')
    return raw.slice(CIPHER_PREFIX.length)
  })
})

afterEach(async () => {
  vi.clearAllMocks()
  for (const dir of dirs.splice(0)) {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})

describe('mcpTokenPath 令牌文件路径', () => {
  it('路径落在传入的 userData 目录下，文件名取自常量真源', () => {
    const dir = join(tmpdir(), 'inkmind-mcp-token-path')
    const path = mcpTokenPath(dir)
    expect(path).toBe(join(dir, C().mcpServer.tokenFileName))
    expect(basename(path)).toBe(C().mcpServer.tokenFileName)
    // 文件名是安全单段名（不得含分隔符，否则令牌会落到 userData 之外）
    expect(C().mcpServer.tokenFileName).toMatch(/^[\w.-]+$/)
  })
})

describe('ensureMcpToken 读取与生成', () => {
  it('首次生成：safeStorage 可用时密文落盘，盘上不含明文且无 .tmp 残留', async () => {
    const dir = await newUserDataDir()
    const token = await ensureMcpToken(dir)

    // 令牌形态：tokenBytes 字节的 base64url（header 安全字符集，可直接进 Bearer 头）
    expect(token).toMatch(/^[A-Za-z0-9_-]+$/)
    expect(Buffer.from(token, 'base64url')).toHaveLength(C().mcpServer.tokenBytes)
    expect(safeStorage.encryptString).toHaveBeenCalledWith(token)

    // 盘上是密文而非明文；原子替换不留下中间文件
    const raw = readFileSync(mcpTokenPath(dir), 'utf-8')
    expect(raw).toBe(Buffer.from(`${CIPHER_PREFIX}${token}`, 'utf-8').toString('base64'))
    expect(raw).not.toBe(token)
    expect(await readdir(dir)).toEqual([C().mcpServer.tokenFileName])

    expect(logMock.writeLog).toHaveBeenCalledWith('info', 'mcp-server', `已生成新的接入令牌：${mcpTokenPath(dir)}`)
    // 可用时不写明文降级告警
    expect(logMock.writeLog).not.toHaveBeenCalledWith('warn', 'mcp-server', expect.stringContaining('safeStorage 不可用'))
  })

  it('令牌文件已存在时复用解密结果，不重新生成（外部软件重启后仍是同一令牌）', async () => {
    const dir = await newUserDataDir()
    const first = await ensureMcpToken(dir)
    logMock.writeLog.mockClear()
    vi.mocked(safeStorage.encryptString).mockClear()

    const second = await ensureMcpToken(dir)

    expect(second).toBe(first)
    expect(safeStorage.decryptString).toHaveBeenCalledTimes(1)
    expect(safeStorage.encryptString).not.toHaveBeenCalled()
    expect(logMock.writeLog).not.toHaveBeenCalledWith('info', 'mcp-server', expect.stringContaining('已生成新的接入令牌'))
  })

  it('safeStorage 不可用时明文落盘并留痕降级警告，下次直接读回同一令牌', async () => {
    vi.mocked(safeStorage.isEncryptionAvailable).mockReturnValue(false)
    const dir = await newUserDataDir()

    const token = await ensureMcpToken(dir)

    expect(readFileSync(mcpTokenPath(dir), 'utf-8')).toBe(token)
    expect(safeStorage.encryptString).not.toHaveBeenCalled()
    expect(logMock.writeLog).toHaveBeenCalledWith('warn', 'mcp-server', `safeStorage 不可用，令牌以明文落盘：${mcpTokenPath(dir)}`)

    // 明文形态读侧不触碰系统解密（否则会撞上密文格式守卫被误判为损坏）
    const again = await ensureMcpToken(dir)
    expect(again).toBe(token)
    expect(safeStorage.decryptString).not.toHaveBeenCalled()
  })

  it('令牌文件缺失（ENOENT）属首次生成的正常路径：不写「不可读」告警', async () => {
    const dir = await newUserDataDir()

    const token = await ensureMcpToken(dir)

    expect(token).toMatch(/^[A-Za-z0-9_-]+$/)
    expect(logMock.writeLog).not.toHaveBeenCalledWith('warn', 'mcp-server', expect.stringContaining('令牌文件不可读'))
    expect(logMock.writeLog).toHaveBeenCalledWith('info', 'mcp-server', `已生成新的接入令牌：${mcpTokenPath(dir)}`)
  })

  it('令牌文件读失败（非 ENOENT）时留痕并重新生成，绝不静默沿用坏令牌', async () => {
    const dir = await newUserDataDir()
    const first = await ensureMcpToken(dir)
    const denied = Object.assign(new Error('EPERM: operation not permitted'), { code: 'EACCES' })
    fsMock.readFile.mockRejectedValue(denied)

    const fresh = await ensureMcpToken(dir)

    expect(fresh).not.toBe(first)
    expect(logMock.writeLog).toHaveBeenCalledWith('warn', 'mcp-server', '令牌文件不可读，已重新生成：EACCES')
    // 重新生成后盘上就是新令牌的密文（旧密文被原子替换掉）
    expect(storedPlain(dir)).toBe(`${CIPHER_PREFIX}${fresh}`)
    expect(await readdir(dir)).toEqual([C().mcpServer.tokenFileName])
  })

  it('密文被其他系统加密或损坏时按「无有效令牌」重新生成（错误码缺失记 unknown）', async () => {
    const dir = await newUserDataDir()
    await ensureMcpToken(dir)
    // 覆盖 base64 合法但系统解密失败的形态（格式合法 ≠ 本系统密文）
    await writeFile(mcpTokenPath(dir), Buffer.from('other-system-cipher').toString('base64'), 'utf-8')
    logMock.writeLog.mockClear()

    const fresh = await ensureMcpToken(dir)

    // 解密失败抛的是中文业务错误（无 errno code），留痕按 unknown 记
    expect(logMock.writeLog).toHaveBeenCalledWith('warn', 'mcp-server', '令牌文件不可读，已重新生成：unknown')
    expect(storedPlain(dir)).toBe(`${CIPHER_PREFIX}${fresh}`)
  })

  it('令牌文件只有空白字符时按无有效令牌处理（截断落盘形态），不触碰系统解密', async () => {
    const dir = await newUserDataDir()
    await ensureMcpToken(dir)
    await writeFile(mcpTokenPath(dir), '   \r\n', 'utf-8')
    logMock.writeLog.mockClear()

    const fresh = await ensureMcpToken(dir)

    expect(safeStorage.decryptString).not.toHaveBeenCalled()
    expect(logMock.writeLog).not.toHaveBeenCalledWith('warn', 'mcp-server', expect.stringContaining('令牌文件不可读'))
    expect(storedPlain(dir)).toBe(`${CIPHER_PREFIX}${fresh}`)
  })
})

describe('rotateMcpToken 轮换', () => {
  it('轮换后旧令牌立即失效：盘上换成新令牌，ensureMcpToken 读回的是新值', async () => {
    const dir = await newUserDataDir()
    const before = await ensureMcpToken(dir)

    const after = await rotateMcpToken(dir)

    expect(after).not.toBe(before)
    expect(Buffer.from(after, 'base64url')).toHaveLength(C().mcpServer.tokenBytes)
    expect(storedPlain(dir)).toBe(`${CIPHER_PREFIX}${after}`)
    expect(logMock.writeLog).toHaveBeenCalledWith('info', 'mcp-server', '接入令牌已轮换')
    expect(await readdir(dir)).toEqual([C().mcpServer.tokenFileName])
    // 新令牌才是当前有效令牌
    expect(await ensureMcpToken(dir)).toBe(after)
  })

  it('轮换在 safeStorage 不可用时同样原子替换明文文件（降级路径不留 .tmp）', async () => {
    vi.mocked(safeStorage.isEncryptionAvailable).mockReturnValue(false)
    const dir = await newUserDataDir()
    await ensureMcpToken(dir)
    const before = await ensureMcpToken(dir)

    const after = await rotateMcpToken(dir)

    expect(after).not.toBe(before)
    expect(readFileSync(mcpTokenPath(dir), 'utf-8')).toBe(after)
    expect(await readdir(dir)).toEqual([C().mcpServer.tokenFileName])
  })

  it('原子替换失败：清理本次临时文件后上抛（清理自身失败也保留原错误）', async () => {
    const dir = await newUserDataDir()
    await ensureMcpToken(dir)
    // 正式路径被同名目录占用：rename 必然失败；临时文件清理也故障（catch 只吞清理错误）
    await rm(mcpTokenPath(dir))
    await mkdir(mcpTokenPath(dir), { recursive: true })
    fsMock.unlinkFails = true
    await expect(rotateMcpToken(dir)).rejects.toThrow()
  })
})
