/**
 * 外部模式指令内联读取单测（src/main/mcp-server/external/instructions-inline.ts）：
 * - 缺失/非普通文件降级 exists=false；小文件原样内联；超字符上限截断；
 * - 超大文件按字符上限换算字节预算只读有界前缀（不整份读入内存）；
 * - 读取路径/句柄故障降级为结构化 error，绝不抛出。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtemp, writeFile, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { rmWithRetry } from '../../../helpers/cleanup'

const h = vi.hoisted(() => ({
  failOpenPaths: new Set<string>(),
  failReadHandlePaths: new Set<string>(),
  failCloseHandlePaths: new Set<string>(),
  failReadFilePaths: new Set<string>(),
  openedPrefixBytes: 0,
}))

vi.mock('node:fs/promises', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...actual,
    open: async (...args: Parameters<typeof actual.open>) => {
      const target = String(args[0])
      if (h.failOpenPaths.has(target)) throw new Error('open 失败')
      const handle = await actual.open(...args)
      return {
        read: async (buffer: Buffer, offset: number, length: number, position: number) => {
          h.openedPrefixBytes = Number(length)
          if (h.failReadHandlePaths.has(target)) throw new Error('read 失败')
          return handle.read(buffer, offset, length, position)
        },
        close: async () => {
          if (h.failCloseHandlePaths.has(target)) {
            await handle.close()
            throw new Error('close 失败')
          }
          return handle.close()
        },
      } as Awaited<ReturnType<typeof actual.open>>
    },
    readFile: async (...args: Parameters<typeof actual.readFile>) => {
      if (h.failReadFilePaths.has(String(args[0]))) throw new Error('readFile 失败')
      return actual.readFile(...args)
    },
  }
})

import { readInstructionPair } from '../../../../src/main/mcp-server/external/instructions-inline.js'

let dir = ''

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'inkmind-inline-'))
  h.failOpenPaths.clear()
  h.failReadHandlePaths.clear()
  h.failCloseHandlePaths.clear()
  h.failReadFilePaths.clear()
  h.openedPrefixBytes = 0
})

afterEach(async () => {
  await rmWithRetry(dir)
})

describe('instructions-inline / readInstructionPair', () => {
  it('缺失文件与非普通文件降级 exists=false；小文件原样内联；空文件内容为空串', async () => {
    const globalPath = join(dir, 'missing.md')
    const projectPath = join(dir, 'dir.md')
    await mkdir(projectPath)

    const pair = await readInstructionPair(globalPath, projectPath, 100)
    expect(pair.global).toEqual({ path: globalPath, exists: false })
    expect(pair.project).toEqual({ path: projectPath, exists: false })

    const small = join(dir, 'small.md')
    await writeFile(small, '短指令', 'utf-8')
    const empty = join(dir, 'empty.md')
    await writeFile(empty, '', 'utf-8')
    const smallPair = await readInstructionPair(small, empty, 100)
    expect(smallPair.global).toMatchObject({ exists: true, content: '短指令' })
    expect(smallPair.global.truncated).toBeUndefined()
    expect(smallPair.project).toMatchObject({ exists: true, content: '' })
  })

  it('小文件超字符上限截断并标记 truncated', async () => {
    const path = join(dir, 'long.md')
    await writeFile(path, 'abcdefghij', 'utf-8')
    const pair = await readInstructionPair(join(dir, 'none.md'), path, 4)
    // 文件 10 字节 ≤ 4*4=16 字节预算：走整读后按字符上限截断
    expect(pair.project).toMatchObject({ exists: true, content: 'abcd', truncated: true })
  })

  it('超大文件按字符上限换算字节预算只读前缀，tail 不进内存结果', async () => {
    const path = join(dir, 'huge.md')
    await writeFile(path, `${'甲'.repeat(30)}TAIL`, 'utf-8')
    const pair = await readInstructionPair(join(dir, 'none.md'), path, 5)
    // 5 字符上限 → 20 字节前缀预算（UTF-8 每字 3 字节）
    expect(h.openedPrefixBytes).toBe(20)
    expect(pair.project.exists).toBe(true)
    expect(pair.project.truncated).toBe(true)
    expect(pair.project.content).toBe('甲甲甲甲甲')
    expect(pair.project.content).not.toContain('TAIL')
  })

  it('前缀读取句柄 open/read/close 故障与小文件 readFile 故障均降级为 error 不抛出', async () => {
    const huge = join(dir, 'huge-fail.md')
    await writeFile(huge, 'x'.repeat(200), 'utf-8')

    h.failOpenPaths.add(huge)
    let pair = await readInstructionPair(join(dir, 'none.md'), huge, 5)
    expect(pair.project).toMatchObject({ exists: true })
    expect(pair.project.error).toContain('open 失败')

    h.failOpenPaths.clear()
    h.failReadHandlePaths.add(huge)
    pair = await readInstructionPair(join(dir, 'none.md'), huge, 5)
    expect(pair.project.error).toContain('read 失败')

    h.failReadHandlePaths.clear()
    h.failCloseHandlePaths.add(huge)
    pair = await readInstructionPair(join(dir, 'none.md'), huge, 5)
    expect(pair.project.error).toContain('close 失败')

    const small = join(dir, 'small-fail.md')
    await writeFile(small, 'ok', 'utf-8')
    h.failReadFilePaths.add(small)
    pair = await readInstructionPair(join(dir, 'none.md'), small, 100)
    expect(pair.project.error).toContain('readFile 失败')
  })
})
