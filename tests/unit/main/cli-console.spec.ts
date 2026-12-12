/**
 * CLI 控制台接驳单测（main/cli-console.ts）：
 * - 早退路径：非 win32、stdout fd 可写（走原路径不接管）；
 * - koffi 接管：AttachConsole 失败、CONOUT$ 双开失败还原、接管成功后的 out/err 写入与 restore；
 * - 降级面：attach 抛错、writeSync 抛错（控制台已断开）都不得上抛；
 * - stdin 行读取（fd 0 直读）：整行/CRLF 去尾/跨读分片多字节安全/EAGAIN 重试/EOF 残行只返回一次/
 *   非法错误按 EOF 收口/一次读多行缓冲/提示符在 EOF 后不再写。
 * 依赖边界：koffi / node:fs mock；行读取经 deps 注入 read/sleep/writePrompt，不触真实控制台。
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const h = vi.hoisted(() => ({
  attach: vi.fn(),
  free: vi.fn(),
  openSync: vi.fn(),
  writeSync: vi.fn(),
  closeSync: vi.fn(),
  fstatSync: vi.fn(),
  readSync: vi.fn(),
  load: vi.fn(),
}))

vi.mock('koffi', () => ({ default: { load: h.load } }))
vi.mock('node:fs', () => ({
  openSync: h.openSync,
  writeSync: h.writeSync,
  closeSync: h.closeSync,
  fstatSync: h.fstatSync,
  readSync: h.readSync,
}))

import { openCliConsole, createStdinLineReader } from '../../../src/main/cli-console.js'

beforeEach(() => {
  vi.clearAllMocks()
  h.load.mockImplementation(() => ({
    func: (prototype: string) => (prototype.includes('AttachConsole') ? h.attach : h.free),
  }))
  h.openSync.mockReturnValue(7)
})

describe('openCliConsole 早退与降级', () => {
  it('非 win32 不接管；stdout 可写不接管（先探测后接管）', async () => {
    expect(await openCliConsole({ platform: 'linux', canWriteFd: () => false })).toBeNull()
    expect(h.load).not.toHaveBeenCalled()

    expect(await openCliConsole({ platform: 'win32', canWriteFd: () => true })).toBeNull()
    expect(h.load).not.toHaveBeenCalled()
  })

  it('attach 返回 null 或抛错：降级为 null 不影响调用方', async () => {
    expect(await openCliConsole({ platform: 'win32', canWriteFd: () => false, attach: () => null })).toBeNull()
    expect(await openCliConsole({ platform: 'win32', canWriteFd: () => false, attach: () => { throw new Error('koffi 不可用') } })).toBeNull()
  })

  it('默认探测面：注入 stdoutFd 驱动 fstatSync 失败分支（GUI 子系统 fd 1 无效形态）', async () => {
    h.fstatSync.mockImplementation(() => { throw new Error('EBADF') })
    expect(await openCliConsole({ platform: 'win32', stdoutFd: 3, attach: () => null })).toBeNull()
    expect(h.fstatSync).toHaveBeenCalledWith(3)

    // fd 可写：直接走原路径（不触碰 attach）
    h.fstatSync.mockReset()
    const attach = vi.fn(() => null)
    expect(await openCliConsole({ platform: 'win32', stdoutFd: 1, attach })).toBeNull()
    expect(attach).not.toHaveBeenCalled()
  })
})

describe('koffi 接管路径（AttachConsole + CONOUT$）', () => {
  const openBrokenStdout = (): ReturnType<typeof openCliConsole> =>
    openCliConsole({ platform: 'win32', canWriteFd: () => false })

  it('AttachConsole 失败（无父控制台）：返回 null，不还原', async () => {
    h.attach.mockReturnValue(false)
    expect(await openBrokenStdout()).toBeNull()
    expect(h.attach).toHaveBeenCalledWith(0xffffffff)
    expect(h.free).not.toHaveBeenCalled()
    expect(h.openSync).not.toHaveBeenCalled()
  })

  it('CONOUT$ 双开失败：还原 FreeConsole 并返回 null', async () => {
    h.attach.mockReturnValue(true)
    h.openSync.mockImplementation(() => { throw new Error('无输出设备') })
    expect(await openBrokenStdout()).toBeNull()
    expect(h.free).toHaveBeenCalledTimes(1)
  })

  it('接管成功：out/err 写入 CONOUT$ 句柄，restore 关闭句柄并释放控制台', async () => {
    h.attach.mockReturnValue(true)
    const sink = await openBrokenStdout()
    expect(sink).not.toBeNull()
    sink!.out('out-片段')
    sink!.err('err-片段')
    expect(h.writeSync).toHaveBeenCalledTimes(2)
    expect(h.writeSync.mock.calls[0][0]).toBe(7)
    expect(String(h.writeSync.mock.calls[0][1])).toContain('out-片段')
    expect(String(h.writeSync.mock.calls[1][1])).toContain('err-片段')

    // 控制台已断开时写入抛错被吞（不得掀翻 CLI 收尾）
    h.writeSync.mockImplementation(() => { throw new Error('控制台已关闭') })
    expect(() => { sink!.out('x') }).not.toThrow()

    sink!.restore()
    expect(h.closeSync).toHaveBeenCalledTimes(2)
    expect(h.free).toHaveBeenCalledTimes(1)
  })

  it('仅 stderr 句柄可用时回退到它；restore 只关已开句柄', async () => {
    h.attach.mockReturnValue(true)
    let call = 0
    h.openSync.mockImplementation(() => {
      call += 1
      if (call === 1) throw new Error('out 失败')
      return 9
    })
    const sink = await openBrokenStdout()
    expect(sink).not.toBeNull()
    sink!.out('走回退句柄')
    expect(h.writeSync).toHaveBeenCalledWith(9, expect.any(Buffer))
    sink!.restore()
    expect(h.closeSync).toHaveBeenCalledTimes(1)
    expect(h.closeSync).toHaveBeenCalledWith(9)
    expect(h.free).toHaveBeenCalledTimes(1)
  })
})

describe('createStdinLineReader（fd 0 直读）', () => {
  /** 脚本化读源：依次消费给定块（字符串按 UTF-8 字节、Buffer 原样），耗尽后返回 0（EOF） */
  function scripted(blocks: Array<string | Buffer | Error>): { read: (buffer: Buffer) => number; reads: number } {
    const state = { reads: 0 }
    return {
      get reads() { return state.reads },
      read: (buffer: Buffer): number => {
        state.reads += 1
        const block = blocks.shift()
        if (block === undefined) return 0
        if (block instanceof Error) throw block
        const bytes = typeof block === 'string' ? Buffer.from(block, 'utf8') : block
        bytes.copy(buffer, 0)
        return bytes.length
      },
    }
  }

  it('整行返回、CRLF 去尾、多行缓冲顺序取行（行取完不再读；EOF 后不再写提示符）', async () => {
    const source = scripted(['第一行\r\n第二行\n'])
    const prompts: string[] = []
    const reader = createStdinLineReader({ read: source.read, writePrompt: chunk => { prompts.push(chunk) } })
    await expect(reader('p> ')).resolves.toBe('第一行')
    await expect(reader('p> ')).resolves.toBe('第二行')
    await expect(reader('p> ')).resolves.toBeNull() // 本次才发现 EOF（提示符已写）
    await expect(reader('p> ')).resolves.toBeNull() // EOF 后：不写提示符、不再读
    expect(source.reads).toBe(2) // 一次拿到两行 + 一次 EOF
    expect(prompts).toEqual(['p> ', 'p> ', 'p> '])
  })

  it('跨读分片：多字节字符被拆到两次读里也不截断', async () => {
    const bytes = Buffer.from('你好世界\n', 'utf8')
    const source = scripted([bytes.subarray(0, 4), bytes.subarray(4)])
    const reader = createStdinLineReader({ read: source.read, writePrompt: () => {} })
    await expect(reader('p> ')).resolves.toBe('你好世界')
  })

  it('EAGAIN/EWOULDBLOCK 短暂等待后重试，不吞行', async () => {
    const eagain = Object.assign(new Error('resource temporarily unavailable'), { code: 'EAGAIN' })
    const source = scripted([eagain, '回来\n'])
    const sleep = vi.fn(async () => {})
    const reader = createStdinLineReader({ read: source.read, sleep, writePrompt: () => {} })
    await expect(reader('p> ')).resolves.toBe('回来')
    expect(sleep).toHaveBeenCalledWith(30)
  })

  it('EOF 残行只返回一次，之后 null；非 EAGAIN 错误按 EOF 收口', async () => {
    const source = scripted(['没有换行的尾巴'])
    const reader = createStdinLineReader({ read: source.read, writePrompt: () => {} })
    await expect(reader('p> ')).resolves.toBe('没有换行的尾巴')
    await expect(reader('p> ')).resolves.toBeNull()

    const broken = scripted([Object.assign(new Error('bad fd'), { code: 'EBADF' })])
    const reader2 = createStdinLineReader({ read: broken.read, writePrompt: () => {} })
    await expect(reader2('p> ')).resolves.toBeNull()
  })

  it('缺省依赖面：fd 0 readSync 直读 + fd 1 提示符（EAGAIN 真等待、写失败不外抛）', async () => {
    let call = 0
    h.readSync.mockImplementation((_fd: number, buffer: Buffer) => {
      call += 1
      if (call === 1) {
        const bytes = Buffer.from('行\r\n', 'utf8')
        bytes.copy(buffer)
        return bytes.length
      }
      if (call === 2) throw Object.assign(new Error('again'), { code: 'EAGAIN' })
      if (call === 3) {
        const bytes = Buffer.from('尾巴', 'utf8')
        bytes.copy(buffer)
        return bytes.length
      }
      return 0
    })
    // 全缺省：读走 fd 0 readSync、提示符走 fd 1 writeSync、EAGAIN 走真实 30ms 等待
    const reader = createStdinLineReader()
    await expect(reader('p> ')).resolves.toBe('行')
    expect(h.readSync).toHaveBeenCalledWith(0, expect.any(Buffer), 0, expect.any(Number), null)
    expect(h.writeSync).toHaveBeenCalledWith(1, 'p> ')
    await expect(reader('p> ')).resolves.toBe('尾巴')
    await expect(reader('p> ')).resolves.toBeNull()

    // 提示符写入失败（控制台已断开形态）被吞：读取照常按 EOF 收口
    h.writeSync.mockImplementation(() => { throw new Error('closed') })
    h.readSync.mockReturnValue(0)
    const reader2 = createStdinLineReader()
    await expect(reader2('p> ')).resolves.toBeNull()
  })
})
