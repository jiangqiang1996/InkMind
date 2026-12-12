/**
 * global-mount-registry 补充单测：会话集合复用、目录授权根形态与全量释放。
 * - 同会话二次登记合并进同一集合（两批路径的授权根都在）
 * - isMountedDir 只认授权根本身与其子项（尾分隔符形态同样命中），祖先目录不授权
 * - isMountedDir 的 realpath 复核：词法在授权根之下但真实路径逃逸的 junction 不获授权、
 *   候选目录不存在时无法证明不给授权
 * - clearAllMountedPaths 跨会话整体释放（关窗防无界增长）
 */
import { describe, it, expect, beforeEach } from 'vitest'
import { sep, join } from 'node:path'
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises'
import { symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { rmWithRetry } from '../../helpers/cleanup'
import {
  registerMountedPaths,
  isMountedDir,
  clearAllMountedPaths,
} from '../../../src/main/agent/global-mount-registry.js'

const SESSION = 'session-extra'

function pathOf(...segments: string[]): string {
  return ['C:', sep, ...segments].join(sep)
}

beforeEach(() => {
  clearAllMountedPaths()
})

describe('全局助手挂载登记补充', () => {
  it('同会话二次登记合并进同一集合：两批路径的授权根都在', () => {
    registerMountedPaths(SESSION, [pathOf('ext', '第一章.txt')])
    registerMountedPaths(SESSION, [pathOf('other', '第二章.txt')])
    expect(isMountedDir(SESSION, pathOf('ext'))).toBe(true)
    expect(isMountedDir(SESSION, pathOf('other'))).toBe(true)
  })

  it('isMountedDir：只认授权根本身与授权根的子项，祖先目录与兄弟目录不命中', async () => {
    const root = await mkdtemp(join(tmpdir(), 'inkmind-mount-extra-'))
    const ext = join(root, 'ext')
    const books = join(ext, 'books')
    const books2 = join(ext, 'books2')
    await mkdir(books, { recursive: true })
    await mkdir(books2, { recursive: true })
    const file = join(books, '第一章.txt')
    await writeFile(file, '正文', 'utf-8')
    registerMountedPaths(SESSION, [file])
    expect(isMountedDir(SESSION, books)).toBe(true)
    expect(isMountedDir(SESSION, books + sep)).toBe(true)
    // 祖先目录不授权（授权只向下覆盖）
    expect(isMountedDir(SESSION, ext + sep)).toBe(false)
    // 兄弟目录不命中
    expect(isMountedDir(SESSION, books2 + sep)).toBe(false)
    await rmWithRetry(root)
  })

  it('clearAllMountedPaths：全部会话的挂载集合整体释放', () => {
    registerMountedPaths(SESSION, [pathOf('ext', '第一章.txt')])
    registerMountedPaths('另一个会话', [pathOf('other', '第二章.txt')])
    clearAllMountedPaths()
    expect(isMountedDir(SESSION, pathOf('ext'))).toBe(false)
    expect(isMountedDir('另一个会话', pathOf('other'))).toBe(false)
  })

  it('isMountedDir：词法落在授权根之下但真实路径逃逸的 junction 不获授权', async () => {
    const root = await mkdtemp(join(tmpdir(), 'inkmind-mount-junction-'))
    const ext = join(root, 'ext')
    const books = join(ext, 'books')
    const outside = join(root, 'outside')
    await mkdir(books, { recursive: true })
    await mkdir(outside, { recursive: true })
    await writeFile(join(outside, '机密.txt'), '不该被读到', 'utf-8')
    const file = join(books, '第一章.txt')
    await writeFile(file, '正文', 'utf-8')
    registerMountedPaths(SESSION, [file])

    // junction 词法位置在授权根之下，真实位置指向根外：realpath 复核必须拒绝
    symlinkSync(outside, join(books, 'escape'), 'junction')
    expect(isMountedDir(SESSION, join(books, 'escape'))).toBe(false)
    expect(isMountedDir(SESSION, join(books, 'escape', '机密.txt'))).toBe(false)
    // 授权根本身与真实子目录仍命中
    expect(isMountedDir(SESSION, books)).toBe(true)
    await rmWithRetry(root)
  })

  it('isMountedDir：候选目录不存在时无法证明，不给授权', async () => {
    const root = await mkdtemp(join(tmpdir(), 'inkmind-mount-missing-'))
    const books = join(root, 'books')
    await mkdir(books, { recursive: true })
    const file = join(books, '第一章.txt')
    await writeFile(file, '正文', 'utf-8')
    registerMountedPaths(SESSION, [file])

    expect(isMountedDir(SESSION, join(books, '尚未创建'))).toBe(false)
    await rmWithRetry(root)
  })
})

describe('目录授权根落点', () => {
  it('登记文件时根落在文件所在目录（祖先目录不授权）', async () => {
    const root = await mkdtemp(join(tmpdir(), 'inkmind-mount-roots-'))
    const books = join(root, 'books')
    await mkdir(books, { recursive: true })
    const file = join(books, '第一章.txt')
    await writeFile(file, '正文', 'utf-8')
    registerMountedPaths(SESSION, [file])
    expect(isMountedDir(SESSION, books)).toBe(true)
    expect(isMountedDir(SESSION, root)).toBe(false)
    await rmWithRetry(root)
  })
})
