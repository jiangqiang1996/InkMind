/**
 * 大纲文件读写单源（main/fs/outline-store）：内容哈希、读入版本戳与回写 CAS 陈旧检查。
 *
 * 覆盖：
 * - hashOutlineContent：确定性、内容变则哈希变、sha256 十六进制口径。
 * - readOutline：内容 + 有限 mtimeMs + 与 hashOutlineContent 同源哈希；文件缺失时拒绝。
 * - assertOutlineFresh：hash 与 mtime 一致放行；任一不一致抛 code='STALE_OUTLINE'。
 *
 * readOutline 经 file-ops 真实读盘，故用真实临时工作空间目录（与 file-ops/status-store 同款夹具）。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  hashOutlineContent,
  readOutline,
  assertOutlineFresh,
} from '../../../src/main/fs/outline-store'
import { rmWithRetry } from '../../helpers/cleanup'

let cwd: string

beforeEach(async () => {
  cwd = await mkdtemp(join(tmpdir(), 'outline-store-test-'))
})

afterEach(async () => {
  await rmWithRetry(cwd)
})

describe('hashOutlineContent', () => {
  it('同内容哈希确定，不同内容哈希不同', () => {
    expect(hashOutlineContent('大纲内容')).toBe(hashOutlineContent('大纲内容'))
    expect(hashOutlineContent('大纲内容')).not.toBe(hashOutlineContent('大纲内容改'))
  })

  it('为空串输出 sha256 十六进制定值（钉住算法口径）', () => {
    // sha256("") 的公开定值；换算法/编码会立即在版本戳比对处集体失配
    expect(hashOutlineContent('')).toBe(
      'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    )
  })
})

describe('readOutline', () => {
  it('返回内容、有限 mtimeMs 与同源哈希', async () => {
    await mkdir(join(cwd, '总纲'), { recursive: true })
    await writeFile(join(cwd, '总纲', '00-总纲.md'), '# 全书总纲\n', 'utf-8')

    const result = await readOutline(cwd, '总纲/00-总纲.md')

    expect(result.content).toBe('# 全书总纲\n')
    expect(Number.isFinite(result.mtimeMs)).toBe(true)
    expect(result.mtimeMs).toBeGreaterThan(0)
    expect(result.hash).toBe(hashOutlineContent(result.content))
  })

  it('读出内容变化时哈希随内容变化', async () => {
    await writeFile(join(cwd, '大纲.md'), '第一版', 'utf-8')
    const first = await readOutline(cwd, '大纲.md')
    await writeFile(join(cwd, '大纲.md'), '第二版', 'utf-8')
    const second = await readOutline(cwd, '大纲.md')

    expect(second.content).toBe('第二版')
    expect(second.hash).not.toBe(first.hash)
  })

  it('文件缺失时拒绝（透传 file-ops 错误，保留 ENOENT code）', async () => {
    await expect(readOutline(cwd, '不存在.md')).rejects.toThrow()
    await expect(readOutline(cwd, '不存在.md')).rejects.toMatchObject({ code: 'ENOENT' })
  })
})

describe('assertOutlineFresh', () => {
  it('hash 与 mtime 完全一致时放行', () => {
    const stamp = { mtimeMs: 1700000000000, hash: 'abc123' }
    expect(() => assertOutlineFresh(stamp, { ...stamp })).not.toThrow()
  })

  it('hash 不同即判定陈旧（即使 mtime 相同）', () => {
    expect(() =>
      assertOutlineFresh(
        { mtimeMs: 1700000000000, hash: 'changed' },
        { mtimeMs: 1700000000000, hash: 'original' },
      ),
    ).toThrow()
    try {
      assertOutlineFresh(
        { mtimeMs: 1700000000000, hash: 'changed' },
        { mtimeMs: 1700000000000, hash: 'original' },
      )
    } catch (error) {
      expect((error as { code?: string }).code).toBe('STALE_OUTLINE')
      expect((error as Error).message).toContain('文件已被其他位置修改')
    }
  })

  it('mtime 不同即判定陈旧（即使 hash 相同）', () => {
    try {
      assertOutlineFresh(
        { mtimeMs: 1700000000001, hash: 'same' },
        { mtimeMs: 1700000000000, hash: 'same' },
      )
      throw new Error('应抛出 STALE_OUTLINE 但未抛')
    } catch (error) {
      expect((error as { code?: string }).code).toBe('STALE_OUTLINE')
    }
  })
})
