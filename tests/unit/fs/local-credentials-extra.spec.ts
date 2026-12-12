/**
 * 本地凭据（src/main/fs/local-credentials.ts）补充分支测试
 *
 * 覆盖既有 spec 未触达的自愈边界：
 * - parseAuthRecord：文件存在但 JSON 损坏（invalid）、合法 JSON 非记录形状（数组/标量）、
 *   读取器抛异常（catch → invalid）；
 * - loadAuthMap：local/auth.json 损坏时按 fail-closed 返回空凭据（原文件保留供手工恢复），
 *   留痕经 logger.writeLog 断言（不触碰真实日志文件）。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtemp, mkdir, writeFile, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import type * as LoggerModule from '../../../src/main/logger.js'
import { loadAuthMap, getAuthPath } from '../../../src/main/fs/local-credentials'
import { readJson } from '../../../src/main/fs/json-ops'
import { rmWithRetry } from '../../helpers/cleanup'

const { mockWriteLog } = vi.hoisted(() => ({ mockWriteLog: vi.fn() }))

// safeStorage 隔离（模块导入链含 electron；本文件不触达加解密路径）
vi.mock('../../../src/main/safe-storage.js', () => ({
  SafeStorageHelper: {
    isAvailable: () => true,
    encrypt: (value: string) => Buffer.from(value, 'utf-8').toString('base64'),
    decrypt: (value: string) => Buffer.from(value, 'base64').toString('utf-8'),
  },
}))

// json-ops 读取器可监听：默认委托真实实现，异常场景用 mockRejectedValueOnce 覆盖
vi.mock('../../../src/main/fs/json-ops', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/main/fs/json-ops')>()
  return { ...actual, readJson: vi.fn(actual.readJson) }
})

// importOriginal 展开保留真实导出，仅 writeLog 替换为 spy
vi.mock('../../../src/main/logger.js', async (importOriginal) => {
  const actual = await importOriginal<typeof LoggerModule>()
  return { ...actual, writeLog: mockWriteLog }
})

const mockReadJson = vi.mocked(readJson)

let dir: string

/** main 域 warn 留痕文案（损坏告警的唯一可观测面） */
function warnMessages(): string[] {
  return mockWriteLog.mock.calls
    .filter(call => call[0] === 'warn' && call[1] === 'main')
    .map(call => String(call[2]))
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'inkmind-local-credentials-extra-'))
  mockWriteLog.mockReset()
  // 损坏路径在 json-ops 层有 console.error 取证留痕；静音避免污染输出
  // （行为经返回值、文件状态与 writeLog 断言）
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

afterEach(async () => {
  vi.restoreAllMocks()
  mockReadJson.mockReset()
  await rmWithRetry(dir)
})

/** 写入 local/auth.json（raw 文本，可含非法 JSON） */
async function writeLocalAuth(content: string): Promise<string> {
  await mkdir(join(dir, 'local'), { recursive: true })
  const file = getAuthPath(dir)
  await writeFile(file, content, 'utf-8')
  return file
}

describe('loadAuthMap：local/auth.json 损坏与非法形状', () => {
  it('JSON 损坏（文件存在）时告警返回空凭据，原文件保留供手工恢复', async () => {
    const file = await writeLocalAuth('{ 损坏的 json')
    await expect(loadAuthMap(dir)).resolves.toEqual({})
    expect(warnMessages()).toEqual([
      'local/auth.json 损坏或形状非法，保留原文件供手工恢复，本次按空凭据处理',
    ])
    expect(await readFile(file, 'utf-8')).toBe('{ 损坏的 json')
  })

  it('合法 JSON 但非记录形状（数组/标量）同样按损坏处理', async () => {
    await writeLocalAuth('[1,2]')
    await expect(loadAuthMap(dir)).resolves.toEqual({})
    await writeLocalAuth('42')
    await expect(loadAuthMap(dir)).resolves.toEqual({})
    // 每次加载各留一条告警，条目数与调用数对齐
    expect(warnMessages()).toEqual([
      'local/auth.json 损坏或形状非法，保留原文件供手工恢复，本次按空凭据处理',
      'local/auth.json 损坏或形状非法，保留原文件供手工恢复，本次按空凭据处理',
    ])
  })

  it('读取器抛异常时归一为损坏口径（不向外抛英文错误）', async () => {
    mockReadJson.mockRejectedValueOnce(new Error('模拟读取器故障'))
    await expect(loadAuthMap(dir)).resolves.toEqual({})
    expect(warnMessages()).toEqual([
      'local/auth.json 损坏或形状非法，保留原文件供手工恢复，本次按空凭据处理',
    ])
  })
})
