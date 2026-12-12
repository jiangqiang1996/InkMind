/**
 * global-mount-registry 单测：全局助手外部文件挂载登记的会话隔离与目录授权契约。
 * 目录授权根 = 宿主显式选择的目录，或挂载文件所在的那一层目录；授权只向下覆盖子项，
 * 祖先目录不授权（按前缀向上推导会让单个深层文件授权其全部祖先目录）。
 * 前缀匹配必须按路径分段，兄弟前缀目录（/a/b 与 /a/bc）不得互相命中。
 */
import { describe, it, expect, beforeEach } from 'vitest'
import { resolve, sep, join } from 'node:path'
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import {
  registerMountedPaths,
  registerImportIntent,
  resolveImportIntent,
  isMountedDir,
  clearMountedPaths,
} from '../../../src/main/agent/global-mount-registry.js'
import { rmWithRetry } from '../../helpers/cleanup'

const SESSION = 'session-a'
const OTHER = 'session-b'

function pathOf(...segments: string[]): string {
  return ['C:', sep, ...segments].join(sep)
}

beforeEach(() => {
  clearMountedPaths(SESSION)
  clearMountedPaths(OTHER)
})

describe('全局助手挂载登记', () => {
  it('登记后按会话命中授权根，跨会话隔离', () => {
    registerMountedPaths(SESSION, [pathOf('ext', '第一章.txt')])
    // 挂载文件所在目录成为授权根（登记键已归一，判定按目录键命中）
    expect(isMountedDir(SESSION, pathOf('ext'))).toBe(true)
    expect(isMountedDir(OTHER, pathOf('ext'))).toBe(false)
    expect(isMountedDir(SESSION, pathOf('ext2'))).toBe(false)
  })

  it('空清单登记不创建任何授权根', () => {
    registerMountedPaths(SESSION, [])
    expect(isMountedDir(SESSION, pathOf('ext'))).toBe(false)
  })

  it('目录授权只向下覆盖：挂载文件所在目录及其子项命中，祖先目录不授权', async () => {
    // 真实临时目录：lstat 判定授权根需要目标真实存在
    const root = await mkdtemp(join(tmpdir(), 'inkmind-mount-'))
    const books = join(root, 'ext', 'books')
    const sub = join(books, 'sub')
    const other = join(root, 'ext', 'books2')
    await mkdir(sub, { recursive: true })
    await mkdir(other, { recursive: true })
    const file = join(books, '第一章.txt')
    await writeFile(file, '正文', 'utf-8')
    registerMountedPaths(SESSION, [file])
    // 挂载文件所在的那一层目录是授权根（目录内文件清单形态的等价语义）
    expect(isMountedDir(SESSION, books)).toBe(true)
    expect(isMountedDir(SESSION, sub)).toBe(true)
    // 祖先目录不授权：按前缀向上推导会把任意上层目录变成技能安装源
    expect(isMountedDir(SESSION, join(root, 'ext'))).toBe(false)
    expect(isMountedDir(SESSION, root)).toBe(false)
    // 兄弟前缀：books2 与 books 共享字符串前缀但路径分段不同，不得命中
    expect(isMountedDir(SESSION, other)).toBe(false)
    expect(isMountedDir(SESSION, join(root, 'other'))).toBe(false)
    await rmWithRetry(root)
  })

  it('目录本身被登记时直接命中（无后代文件）', async () => {
    const root = await mkdtemp(join(tmpdir(), 'inkmind-mount-dir-'))
    const skillsSrc = join(root, 'skills-src')
    await mkdir(skillsSrc, { recursive: true })
    registerMountedPaths(SESSION, [skillsSrc])
    expect(isMountedDir(SESSION, skillsSrc)).toBe(true)
    // 目录授权向下覆盖子项
    const nested = join(skillsSrc, 'my-skill')
    await mkdir(nested, { recursive: true })
    expect(isMountedDir(SESSION, nested)).toBe(true)
    await rmWithRetry(root)
  })

  it('清空会话登记后授权根不再命中', () => {
    registerMountedPaths(SESSION, [pathOf('ext', '第一章.txt')])
    expect(isMountedDir(SESSION, pathOf('ext'))).toBe(true)
    clearMountedPaths(SESSION)
    expect(isMountedDir(SESSION, pathOf('ext'))).toBe(false)
  })

  it('导入 intent 与普通挂载隔离：路径逐项匹配、目录祖先不扩大授权', () => {
    const file = pathOf('ext', '原稿.txt')
    const directory = pathOf('ext', '卷一')
    registerMountedPaths(SESSION, [file])
    registerImportIntent(SESSION, [file, directory])
    // import intent 只登记来源路径，不进入通用目录授权集合
    expect(isMountedDir(SESSION, pathOf('ext'))).toBe(true)
    expect(resolveImportIntent(SESSION, [pathOf('ext', '其它.txt')])).toBeNull()
    expect(resolveImportIntent(SESSION, [pathOf('ext')])).toBeNull()
    expect(resolveImportIntent(SESSION, [file])).toEqual({ paths: [resolve(file)] })
  })

  it('不同批次不可被模型拼接；清空后一律 fail-closed', () => {
    const file = pathOf('ext', '原稿.txt')
    const other = pathOf('ext', '另一批.txt')
    registerImportIntent(SESSION, [file])
    registerImportIntent(SESSION, [other])
    expect(resolveImportIntent(SESSION, [file, other])).toBeNull()
    expect(resolveImportIntent(SESSION, [file])).toEqual({ paths: [resolve(file)] })
    expect(resolveImportIntent(SESSION, [other])).toEqual({ paths: [resolve(other)] })
    clearMountedPaths(SESSION)
    expect(resolveImportIntent(SESSION, [file])).toBeNull()
  })

  it('不同批次各自独立，重复登记同一批次仍按原批次解析', () => {
    const first = pathOf('ext', '第一批.txt')
    const second = pathOf('ext', '第二批.txt')
    registerImportIntent(SESSION, [first])
    registerImportIntent(SESSION, [second])
    expect(resolveImportIntent(SESSION, [first])).toEqual({ paths: [resolve(first)] })
    expect(resolveImportIntent(SESSION, [second])).toEqual({ paths: [resolve(second)] })
    // 重复登记同一批次不得制造歧义：解析仍精确命中该批次
    registerImportIntent(SESSION, [first])
    expect(resolveImportIntent(SESSION, [first])).toEqual({ paths: [resolve(first)] })
  })

  it('登记与解析的畸形输入均 fail-closed，导入授权只走显式 intent 入口', () => {
    const file = pathOf('ext', '原稿.txt')
    registerImportIntent(SESSION, [file])
    expect(resolveImportIntent(SESSION, [file])).toEqual({ paths: [resolve(file)] })
    registerMountedPaths(SESSION, [42 as never, '  ', 'x\0y' as never])
    registerImportIntent(null as never, [file])
    registerImportIntent(SESSION, [42 as never, 'relative.txt'])
    // 畸形登记不改变已登记批次的可解析性，也不凭空创建条目
    expect(resolveImportIntent(SESSION, [file])).toEqual({ paths: [resolve(file)] })
    expect(resolveImportIntent(null as never, [file])).toBeNull()
    expect(resolveImportIntent(SESSION, [42 as never])).toBeNull()
    expect(resolveImportIntent(SESSION, ['relative.txt'])).toBeNull()
    expect(resolveImportIntent(OTHER, [file])).toBeNull()
  })
})
