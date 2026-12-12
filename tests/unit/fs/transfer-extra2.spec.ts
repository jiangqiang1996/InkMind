/**
 * transfer 补充覆盖分片二（-extra2，方案 §2.8/§五：manifest author 透传与 sessions 排除）
 *
 * 覆盖点：
 * - exportNovelArchive：记录带 author 时 manifest.novel.author 透传；记录无 author 时
 *   manifest.novel 不含 author 键（旧口径导出包与消费方判据一致）
 * - importNovelArchive：manifest 携带 author 的新包原样返回（IPC 层据此落记录）；
 *   旧包（无 author 字段）导入后 manifest.novel 仍无 author 键 → 落记录不设 author（走全局默认回退）
 * - 导出包条目排除 .inkmind/sessions/**（novelExcludeRelative 出厂即排除持久会话产物，
 *   书号解耦后包内不存在含旧 id 的会话文件，无需迁移）
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtemp, mkdir, writeFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { zipSync, strToU8 } from 'fflate'
import { rmWithRetry } from '../../helpers/cleanup'
import { C } from '../../../src/shared/app-config'
import { INKMIND_DIR } from '../../../src/shared/protocol'
import { exportNovelArchive, importNovelArchive, readArchive } from '../../../src/main/fs/transfer'

let root: string

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'inkmind-transfer-x2-'))
})

afterEach(async () => {
  await rmWithRetry(root)
})

/** 最小小说目录（正文 + .inkmind 私有状态） */
async function seedNovelDir(dir: string): Promise<void> {
  await mkdir(join(dir, '正文'), { recursive: true })
  await writeFile(join(dir, '正文', '第一章.txt'), '第一章正文内容', 'utf-8')
  await mkdir(join(dir, INKMIND_DIR), { recursive: true })
  await writeFile(join(dir, INKMIND_DIR, C().paths.novelStatusFile), JSON.stringify({ schemaVersion: 3, files: {}, directories: {} }), 'utf-8')
}

describe('manifest novel.author 透传', () => {
  it('记录带 author 时导出 manifest.novel.author 原样写入', async () => {
    const srcDir = join(root, '带作者书')
    await seedNovelDir(srcDir)
    const zipPath = join(root, 'with-author.zip')
    await exportNovelArchive(srcDir, zipPath, { name: '带作者书', createdAt: null, author: '张三' }, '0.1.0')

    const { manifest } = await readArchive(zipPath, 'novel')
    expect(manifest.novel?.author).toBe('张三')
    expect(manifest.novel?.name).toBe('带作者书')
  })

  it('记录无 author 时 manifest.novel 不含 author 键（不写空串占位）', async () => {
    const srcDir = join(root, '无作者书')
    await seedNovelDir(srcDir)
    const zipPath = join(root, 'no-author.zip')
    await exportNovelArchive(srcDir, zipPath, { name: '无作者书', createdAt: null }, '0.1.0')

    const { manifest } = await readArchive(zipPath, 'novel')
    expect(manifest.novel).toBeDefined()
    expect('author' in (manifest.novel as object)).toBe(false)
  })

  it('导入 manifest 携带 author 的新包：author 原样返回供 IPC 层落记录', async () => {
    const srcDir = join(root, '往返书')
    await seedNovelDir(srcDir)
    const zipPath = join(root, 'roundtrip.zip')
    await exportNovelArchive(srcDir, zipPath, { name: '往返书', createdAt: null, author: '李四' }, '0.1.0')

    const importRoot = join(root, 'imp')
    await mkdir(importRoot, { recursive: true })
    const result = await importNovelArchive(zipPath, importRoot)
    expect(result.manifest.novel?.author).toBe('李四')
    expect(result.name).toBe('往返书')
  })

  it('导入旧包（manifest.novel 无 author 字段）：返回的 manifest 仍无 author 键 → 落记录不设 author', async () => {
    // 手工构造旧口径包（导出侧防线之外模拟历史版本产物）
    const manifest = {
      app: C().transfer.manifestApp, kind: 'novel', formatVersion: C().transfer.formatVersion,
      exportedAt: '', appVersion: '0.1.0', novel: { name: '旧包书', createdAt: null },
    }
    const zipPath = join(root, 'legacy.zip')
    await writeFile(zipPath, zipSync({
      [C().transfer.manifestFile]: strToU8(JSON.stringify(manifest)),
      'novel/正文/旧章.txt': strToU8('旧内容'),
    }))

    const importRoot = join(root, 'imp-legacy')
    await mkdir(importRoot, { recursive: true })
    const result = await importNovelArchive(zipPath, importRoot)
    expect(result.name).toBe('旧包书')
    expect(result.manifest.novel).toBeDefined()
    // IPC 注册判据「manifest 携带 author 才透传」：旧包无键 → 记录不设 author，走全局默认回退
    expect('author' in (result.manifest.novel as object)).toBe(false)
  })
})

describe('导出包排除持久会话产物（.inkmind/sessions/**）', () => {
  it('种子 sessions 文件后导出：包内无任何 sessions 条目，导入侧同样不存在', async () => {
    const srcDir = join(root, '会话书')
    await seedNovelDir(srcDir)
    // 持久会话产物（会话键含 novelId，书号解耦后绝不得入包）
    await mkdir(join(srcDir, INKMIND_DIR, 'sessions'), { recursive: true })
    await writeFile(join(srcDir, INKMIND_DIR, 'sessions', 'inkmind_nv-abc__history.jsonl'), '{"会话":"产物"}', 'utf-8')
    const zipPath = join(root, 'sessions-excluded.zip')

    // 清单 + 种子两文件 = manifest + 第一章.txt + status.json = 3（sessions 被 novelExcludeRelative 排除）
    const exported = await exportNovelArchive(srcDir, zipPath, { name: '会话书', createdAt: null }, '0.1.0')
    expect(exported.fileCount).toBe(3)

    const { entries } = await readArchive(zipPath, 'novel')
    const sessionEntries = [...entries.keys()].filter(name => name.includes(`${INKMIND_DIR}/sessions`))
    expect(sessionEntries).toEqual([])

    const importRoot = join(root, 'imp-sessions')
    await mkdir(importRoot, { recursive: true })
    const result = await importNovelArchive(zipPath, importRoot)
    const inkmindEntries = await readdir(join(result.novelDir, INKMIND_DIR))
    expect(inkmindEntries).not.toContain('sessions')
  })
})
