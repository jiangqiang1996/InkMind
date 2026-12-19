/**
 * 小说封面取片单测（src/main/fs/novel-cover.ts）
 * 覆盖：取最新一张（mtime 降序）、同刻按文件名降序、非图片文件忽略、目录缺失/空目录返回 null、
 * 只认普通文件（目录跳过）、读取异常逐条容错不整体失败。
 * 真源：封面目录 = constants.imageGeneration.outputDir；图片扩展名白名单 = mediaTypes 值集。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtemp, mkdir, writeFile, utimes } from 'node:fs/promises'
import { join, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readFileSync } from 'node:fs'
import type { AppConstants } from '../../../src/shared/app-constants'
import { rmWithRetry } from '../../helpers/cleanup'

/** stat 失败注入：模拟「readdir 列出后、stat 前文件消失/无权限」的真实窗口（其余调用原样透传） */
const h = vi.hoisted(() => ({ statFailFragment: '', readdirFail: false }))
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...actual,
    stat: (...args: Parameters<typeof actual.stat>) =>
      h.statFailFragment && String(args[0]).includes(h.statFailFragment)
        ? Promise.reject(new Error('ENOENT: 模拟读取失败'))
        : actual.stat(...args),
    readdir: (...args: Parameters<typeof actual.readdir>) =>
      h.readdirFail ? Promise.reject(new Error('EACCES: 模拟目录读取失败')) : actual.readdir(...args),
  }
})

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')
const FACTORY = JSON.parse(readFileSync(join(REPO_ROOT, 'defaults', 'constants.json'), 'utf-8')) as AppConstants

type CoverModule = typeof import('../../../src/main/fs/novel-cover.js')

async function loadModule(): Promise<CoverModule> {
  vi.resetModules()
  const shared = await import('../../../src/shared/app-config.js')
  shared.setAppConstants(FACTORY)
  return await import('../../../src/main/fs/novel-cover.js')
}

let root: string
let cover: CoverModule
const COVER_DIR = FACTORY.imageGeneration.outputDir

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'inkmind-cover-'))
  cover = await loadModule()
})

afterEach(async () => {
  h.statFailFragment = ''
  h.readdirFail = false
  vi.restoreAllMocks()
  await rmWithRetry(root)
})

/** 在封面目录写一张图片并设置 mtime（mtime 决定谁「最新」） */
async function putCover(name: string, mtimeSeconds: number, bytes = 'x'): Promise<string> {
  const dir = join(root, COVER_DIR)
  await mkdir(dir, { recursive: true })
  const file = join(dir, name)
  await writeFile(file, bytes, 'utf-8')
  await utimes(file, mtimeSeconds, mtimeSeconds)
  return file
}

describe('findNovelCover', () => {
  it('无封面目录时返回 null（调用方回落占位图）', async () => {
    expect(await cover.findNovelCover(root)).toBeNull()
  })

  it('目录存在但无图片时返回 null', async () => {
    const dir = join(root, COVER_DIR)
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, '说明.txt'), '不是图片', 'utf-8')
    await writeFile(join(dir, '清单.json'), '{}', 'utf-8')
    expect(await cover.findNovelCover(root)).toBeNull()
  })

  it('多张图片取 mtime 最新的一张（与产物命名 封面-<时间戳> 语义一致）', async () => {
    await putCover('封面-100.png', 1_600_000_100)
    const newest = await putCover('封面-300.png', 1_600_000_300)
    await putCover('封面-200.webp', 1_600_000_200)

    const found = await cover.findNovelCover(root)
    expect(found?.fileName).toBe('封面-300.png')
    expect(found?.absPath.replace(/\\/g, '/')).toBe(newest.replace(/\\/g, '/'))
    expect(found?.sizeBytes).toBe(1)
    // 媒体类型由取片模块按扩展名白名单一次性给出（调用方不二次查表）
    expect(found?.mediaType).toBe('image/png')
  })

  it('mtime 相同时按文件名降序（同刻产物取较新时间戳命名的那张）', async () => {
    await putCover('封面-100.png', 1_700_000_000)
    await putCover('封面-900.png', 1_700_000_000)
    expect((await cover.findNovelCover(root))?.fileName).toBe('封面-900.png')
  })

  it('非图片扩展名忽略（psd/文本不进候选）', async () => {
    await putCover('封面草稿.psd', 1_600_000_500)
    await putCover('封面-1.png', 1_600_000_400)
    await putCover('说明.txt', 1_600_000_300)
    expect((await cover.findNovelCover(root))?.fileName).toBe('封面-1.png')
  })

  it('.jpeg 归一为 image/jpeg（同一媒体类型的两种写法在白名单与查表口径一致）', async () => {
    await putCover('封面-old.png', 1_600_000_100)
    await putCover('封面-new.jpeg', 1_600_000_900)
    const found = await cover.findNovelCover(root)
    expect(found?.fileName).toBe('封面-new.jpeg')
    expect(found?.mediaType).toBe('image/jpeg')
  })

  it('读取窗口内单条 stat 失败只跳过该条，其余候选照常排序（不整体失败）', async () => {
    await putCover('封面-keep.png', 1_600_000_100)
    await putCover('封面-vanish.png', 1_600_000_900)
    h.statFailFragment = '封面-vanish.png'
    expect((await cover.findNovelCover(root))?.fileName).toBe('封面-keep.png')
  })

  it('同名目录不算封面（只认普通文件）', async () => {
    await mkdir(join(root, COVER_DIR, '封面-9.png'), { recursive: true })
    expect(await cover.findNovelCover(root)).toBeNull()
  })

  it('封面目录在围栏通过后读取失败：返回 null 不炸（调用方回落占位图）', async () => {
    await putCover('封面-1.png', 1_600_000_100)
    h.readdirFail = true
    expect(await cover.findNovelCover(root)).toBeNull()
  })
})
