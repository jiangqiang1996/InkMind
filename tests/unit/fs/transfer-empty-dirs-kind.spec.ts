// 归档传输：空目录与作品类型保留（transfer.ts 补充）
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtemp, mkdir, writeFile, readFile, readdir } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { zipSync, strToU8 } from 'fflate'
import { rmWithRetry } from '../../helpers/cleanup'
import { C } from '../../../src/shared/app-config'
import { exportNovelArchive, importNovelArchive, readArchive, createArchive, buildManifest } from '../../../src/main/fs/transfer'

let root: string

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'inkmind-transfer-extra-dirs-'))
})

afterEach(async () => {
  await rmWithRetry(root)
})

function manifestWith(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    app: C().transfer.manifestApp,
    kind: 'novel',
    formatVersion: C().transfer.formatVersion,
    exportedAt: '',
    appVersion: '0.1.0',
    novel: { name: '空目录书', createdAt: null },
    ...extra,
  }
}

describe('小说包空目录与作品类型', () => {
  it('导出保留叶子空目录与作品类型，导入还原空目录结构与 manifest.kind', async () => {
    const src = join(root, 'src')
    await mkdir(join(src, '正文'), { recursive: true })
    await writeFile(join(src, '正文', '0001.txt'), '正文', 'utf-8')
    await mkdir(join(src, '空卷', '空章'), { recursive: true })
    await mkdir(join(src, '另一空目录'), { recursive: true })
    const zipPath = join(root, 'out.zip')

    const exported = await exportNovelArchive(
      src, zipPath,
      { name: '空目录书', createdAt: null, author: '作者', kind: 'screenplay' },
      '0.1.0',
    )
    // 清单 + 正文/0001.txt + 两个叶子空目录条目
    expect(exported.fileCount).toBe(4)

    const readBack = await readArchive(zipPath, 'novel')
    expect(readBack.manifest.novel?.kind).toBe('screenplay')
    expect(readBack.directories.sort()).toEqual(['novel/另一空目录', 'novel/空卷/空章'].sort())
    expect([...readBack.entries.keys()]).toEqual(['novel/正文/0001.txt'])

    const importRoot = join(root, 'imp')
    await mkdir(importRoot, { recursive: true })
    const imported = await importNovelArchive(zipPath, importRoot)
    expect(imported.manifest.novel?.kind).toBe('screenplay')
    expect(await readFile(join(imported.novelDir, '正文', '0001.txt'), 'utf-8')).toBe('正文')
    expect(existsSync(join(imported.novelDir, '空卷', '空章'))).toBe(true)
    expect(existsSync(join(imported.novelDir, '另一空目录'))).toBe(true)
    expect(await readdir(join(imported.novelDir, '空卷'))).toEqual(['空章'])
  })

  it('未提供 kind 时 manifest 不写 kind 键（无多余字段）', async () => {
    const src = join(root, 'src-no-kind')
    await mkdir(join(src, '正文'), { recursive: true })
    await writeFile(join(src, '正文', 'a.txt'), 'x', 'utf-8')
    const zipPath = join(root, 'no-kind.zip')
    await exportNovelArchive(src, zipPath, { name: '无类型', createdAt: null }, '0.1.0')
    const { manifest } = await readArchive(zipPath, 'novel')
    expect('kind' in (manifest.novel as object)).toBe(false)
  })

  it('导入兼容显式根目录条目 novel/ 与文件条目并存（root 目录条目跳过）', async () => {
    const zipPath = join(root, 'root-dir.zip')
    await writeFile(zipPath, zipSync({
      [C().transfer.manifestFile]: strToU8(JSON.stringify(manifestWith())),
      'novel/': new Uint8Array(0),
      'novel/正文/': new Uint8Array(0),
      'novel/正文/a.txt': strToU8('内容'),
    }))
    const importRoot = join(root, 'imp-root')
    await mkdir(importRoot, { recursive: true })
    const imported = await importNovelArchive(zipPath, importRoot)
    expect(await readFile(join(imported.novelDir, '正文', 'a.txt'), 'utf-8')).toBe('内容')
  })

  it('小说范围之外的目录条目拒绝导入并清理半截目录', async () => {
    const zipPath = join(root, 'stray-dir.zip')
    await writeFile(zipPath, zipSync({
      [C().transfer.manifestFile]: strToU8(JSON.stringify(manifestWith())),
      '杂项/': new Uint8Array(0),
    }))
    const importRoot = join(root, 'imp-stray')
    await mkdir(importRoot, { recursive: true })
    await expect(importNovelArchive(zipPath, importRoot)).rejects.toThrow('存在小说目录之外的条目')
    expect((await readdir(importRoot)).filter(name => name.startsWith('nv-'))).toEqual([])
  })

  it('目录条目与文件同名/重复目录名在解压前拒绝', async () => {
    const importRoot = join(root, 'imp-conflict')
    await mkdir(importRoot, { recursive: true })

    const fileThenDir = join(root, 'file-then-dir.zip')
    await writeFile(fileThenDir, zipSync({
      [C().transfer.manifestFile]: strToU8(JSON.stringify(manifestWith())),
      'novel/A': strToU8('file'),
      'novel/A/': new Uint8Array(0),
    }))
    await expect(importNovelArchive(fileThenDir, importRoot)).rejects.toThrow('文件与目录同名冲突')

    const dirThenFile = join(root, 'dir-then-file.zip')
    await writeFile(dirThenFile, zipSync({
      [C().transfer.manifestFile]: strToU8(JSON.stringify(manifestWith())),
      'novel/A/': new Uint8Array(0),
      'novel/A': strToU8('file'),
    }))
    await expect(importNovelArchive(dirThenFile, importRoot)).rejects.toThrow('文件与目录同名冲突')

    const dupDir = join(root, 'dup-dir.zip')
    await writeFile(dupDir, zipSync({
      [C().transfer.manifestFile]: strToU8(JSON.stringify(manifestWith())),
      'novel/Empty/': new Uint8Array(0),
      'novel/empty/': new Uint8Array(0),
    }))
    await expect(importNovelArchive(dupDir, importRoot)).rejects.toThrow('重复条目')

    const fileAncestor = join(root, 'file-ancestor-dir.zip')
    await writeFile(fileAncestor, zipSync({
      [C().transfer.manifestFile]: strToU8(JSON.stringify(manifestWith())),
      'novel/A': strToU8('file'),
      'novel/A/B/': new Uint8Array(0),
    }))
    await expect(importNovelArchive(fileAncestor, importRoot)).rejects.toThrow('文件与目录同名冲突')

    // 纯斜杠目录条目：剥尾斜杠后为空，按路径遍历拒绝
    const rootSlash = join(root, 'root-slash.zip')
    await writeFile(rootSlash, zipSync({
      [C().transfer.manifestFile]: strToU8(JSON.stringify(manifestWith())),
      '/': new Uint8Array(0),
    }))
    await expect(importNovelArchive(rootSlash, importRoot)).rejects.toThrow('路径遍历')
    expect((await readdir(importRoot)).filter(name => name.startsWith('nv-'))).toEqual([])
  })
})

describe('createArchive 目录条目源', () => {
  it('directory 源自动补尾斜杠并写零字节目录条目', async () => {
    const zipPath = join(root, 'dir-source.zip')
    const result = await createArchive(zipPath, buildManifest('novel', '0.1.0', { novel: { name: '目录条目', createdAt: null } }), [
      { name: 'novel/空目录', directory: true },
      { name: 'novel/空目录二/', directory: true },
      { name: 'novel/正文/a.txt', data: strToU8('内容') },
    ])
    expect(result.fileCount).toBe(4)
    const { entries, directories } = await readArchive(zipPath, 'novel')
    expect(directories.sort()).toEqual(['novel/空目录', 'novel/空目录二'].sort())
    expect([...entries.keys()]).toEqual(['novel/正文/a.txt'])
  })

  it('设置包导出不含空目录条目（仅白名单文件）', async () => {
    const ws = join(root, 'ws')
    await mkdir(join(ws, '.inkmind', '空目录'), { recursive: true })
    const zipPath = join(root, 'settings-empty-dir.zip')
    const result = await (await import('../../../src/main/fs/transfer')).exportSettingsArchive(ws, zipPath, {}, '0.1.0')
    expect(result.fileCount).toBe(1)
    const { directories } = await readArchive(zipPath, 'settings')
    expect(directories).toEqual([])
  })
})
