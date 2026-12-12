/**
 * 目录树递归复制单元测试（src/main/fs/tree-copy.ts）
 *
 * 该实现的存在理由是 asar 安全：Node 24 的 fs.cp 内部以 opendir 遍历目录，
 * 而 Electron 的 asar 支持未覆盖 fs.promises.opendir，打包态从 app.asar 内复制恒失败。
 * 覆盖：多级目录与文件、目标已存在时覆盖/合并、空目录、符号链接与非常规文件 fail-closed、源不存在。
 * 「非常规文件」在 Windows 上不可真实构造（无具名管道），经 readdir 桩注入目录项形态覆盖该分支。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtemp, mkdir, writeFile, readFile, readdir, symlink } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import type * as FsPromises from 'node:fs/promises'

const { mockReaddir, fsActual } = vi.hoisted(() => ({
  mockReaddir: { readdir: vi.fn() },
  fsActual: { readdir: null as unknown as typeof FsPromises.readdir },
}))

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof FsPromises>()
  fsActual.readdir = actual.readdir
  mockReaddir.readdir.mockImplementation(actual.readdir as never)
  return { ...actual, default: actual, readdir: mockReaddir.readdir }
})

import { copyTree } from '../../../src/main/fs/tree-copy'
import { rmWithRetry } from '../../helpers/cleanup'

let root: string
let src: string
let dest: string

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'tree-copy-test-'))
  src = join(root, 'src')
  dest = join(root, 'dest')
  mockReaddir.readdir.mockImplementation(fsActual.readdir as never)
})

afterEach(async () => {
  await rmWithRetry(root)
})

describe('copyTree', () => {
  it('递归复制多级目录树（文件内容逐字节一致）', async () => {
    await mkdir(join(src, 'scripts'), { recursive: true })
    await mkdir(join(src, 'references', 'nested'), { recursive: true })
    await writeFile(join(src, 'SKILL.md'), '# 技能\n正文', 'utf-8')
    await writeFile(join(src, 'scripts', 'run.mjs'), 'console.log(1)\n', 'utf-8')
    await writeFile(join(src, 'references', 'nested', 'deep.md'), '深层引用', 'utf-8')

    await copyTree(src, dest)

    expect(await readFile(join(dest, 'SKILL.md'), 'utf-8')).toBe('# 技能\n正文')
    expect(await readFile(join(dest, 'scripts', 'run.mjs'), 'utf-8')).toBe('console.log(1)\n')
    expect(await readFile(join(dest, 'references', 'nested', 'deep.md'), 'utf-8')).toBe('深层引用')
  })

  it('目标已存在时同名文件被覆盖、目录被合并（调用方的整包替换语义）', async () => {
    await mkdir(join(src, 'scripts'), { recursive: true })
    await writeFile(join(src, 'SKILL.md'), '出厂内容', 'utf-8')
    await writeFile(join(src, 'scripts', 'run.mjs'), '出厂脚本', 'utf-8')
    await mkdir(join(dest, 'scripts'), { recursive: true })
    await writeFile(join(dest, 'SKILL.md'), '旧内容', 'utf-8')
    await writeFile(join(dest, 'scripts', 'stale.mjs'), '用户残留', 'utf-8')

    await copyTree(src, dest)

    expect(await readFile(join(dest, 'SKILL.md'), 'utf-8')).toBe('出厂内容')
    expect(await readFile(join(dest, 'scripts', 'run.mjs'), 'utf-8')).toBe('出厂脚本')
    // 合并语义：目标多出的文件保留（技能包内的用户附加文件不被清除）
    expect(await readFile(join(dest, 'scripts', 'stale.mjs'), 'utf-8')).toBe('用户残留')
  })

  it('空目录树：目标目录被创建且不含条目', async () => {
    await mkdir(src, { recursive: true })

    await copyTree(src, dest)

    expect(existsSync(dest)).toBe(true)
    expect(await readdir(dest)).toEqual([])
  })

  it('源树含符号链接时 fail-closed（捆绑目录被篡改的信号）', async () => {
    await mkdir(src, { recursive: true })
    await writeFile(join(src, 'real.md'), '真实文件', 'utf-8')
    try {
      await symlink(join(src, 'real.md'), join(src, 'link.md'), 'file')
    } catch {
      // 无符号链接权限的平台（Windows 未开启开发者模式）跳过该断言分支
      return
    }

    await expect(copyTree(src, dest)).rejects.toThrow(/符号链接/)
  })

  it('源树含非常规文件时 fail-closed', async () => {
    await mkdir(src, { recursive: true })
    mockReaddir.readdir.mockImplementationOnce((async () => [
      { name: 'fifo', isSymbolicLink: () => false, isDirectory: () => false, isFile: () => false },
    ]) as never)

    await expect(copyTree(src, dest)).rejects.toThrow(/非常规文件/)
  })

  it('源目录不存在时向上抛错（捆绑目录缺失属安装完整性故障）', async () => {
    await expect(copyTree(join(root, 'missing'), dest)).rejects.toThrow(/ENOENT/)
  })
})
