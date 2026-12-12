/**
 * 集成测试：旧工作空间（书号解耦前的存量书）升级后的改名与记录锚定行为
 *（真实模块 + 真实临时文件系统）。
 *
 * 场景：旧工作空间（id = 目录名 = name，中文目录直挂根下）→ seedWorkspaceDefaults
 *（既有启动序种子入口）→ 断言：记录与目录原样、updateNovelMeta 只动记录 name、
 * listNovels/getNovelRecord 仍锚定原目录。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtemp, mkdir, writeFile, readFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { rmWithRetry } from '../helpers/cleanup'

const { mockGetPath } = vi.hoisted(() => ({ mockGetPath: vi.fn() }))
vi.mock('electron', () => ({
  app: { getPath: (...args: unknown[]) => mockGetPath(...args) }
}))
mockGetPath.mockImplementation(() => { throw new Error('electron app 在集成测试中不可用') })

import { seedWorkspaceDefaults, seedMarkerPath } from '../../src/main/fs/workspace-seed'
import { listBundledSkills } from '../../src/main/fs/builtin-defaults'
import { listNovels, getNovelRecord, updateNovelMeta } from '../../src/main/fs/novel-ops'

const BUNDLED_SKILLS = await listBundledSkills()
const FACTORY_SKILL = BUNDLED_SKILLS[0]!.id

let wsRoot: string
let inkmindDir: string
let recordsPath: string

beforeEach(async () => {
  wsRoot = await mkdtemp(join(tmpdir(), 'inkmind-int-upgrade-ws-'))
  inkmindDir = join(wsRoot, '.inkmind')
  recordsPath = join(inkmindDir, 'novels.json')
})

afterEach(async () => {
  await rmWithRetry(wsRoot)
})

describe('旧工作空间中文目录名书升级后改名（书号解耦存量兼容）', () => {
  it('升级后 updateNovelMeta 只动记录 name：目录保持中文名，listNovels/getNovelRecord 仍锚定原目录', async () => {
    // ── 构造旧工作空间：书号解耦前存量书（id = 目录名 = name，中文目录直挂根下）──
    const legacyName = '旧中文书名'
    const legacyDir = join(wsRoot, legacyName)
    await mkdir(join(legacyDir, '正文'), { recursive: true })
    await writeFile(join(legacyDir, '正文', '第一章.txt'), '旧书内容', 'utf-8')
    // 旧记录落工作空间默认路径 .inkmind/novels.json（listNovels/updateNovelMeta 的缺省 recordsPath）
    await mkdir(inkmindDir, { recursive: true })
    await writeFile(recordsPath, JSON.stringify({
      novels: [{ id: legacyName, name: legacyName, path: legacyDir, createdAt: '2025-01-01T00:00:00.000Z', lastOpenedAt: null, chapterCount: 0 }]
    }), 'utf-8')
    // 存量工作空间已有一份非出厂的代理配置：升级种子的增量交付不得触碰它
    await writeFile(join(inkmindDir, 'agent-presets.yml'), '# 存量代理配置（用户所有）\n', 'utf-8')
    await writeFile(seedMarkerPath(inkmindDir),
      JSON.stringify({ seededAt: '2025-01-01T00:00:00.000Z', seededSkills: [FACTORY_SKILL] }), 'utf-8')

    // ── 启动序：既有种子入口对已种子工作空间只做增量交付 ──
    await seedWorkspaceDefaults(wsRoot, inkmindDir)

    // 种子零触碰：记录与目录原样（id = 目录名 = name 三字段已齐）
    const before = await getNovelRecord(wsRoot, legacyName, recordsPath)
    expect(before?.name).toBe(legacyName)
    expect(before?.path).toBe(legacyDir)

    // ── 升级后改名：只动记录展示字段 ──
    const updated = await updateNovelMeta(wsRoot, legacyName, { name: '升级后新名' }, recordsPath)
    expect(updated.name).toBe('升级后新名')
    expect(updated.id).toBe(legacyName)

    // 目录保持中文名：原目录仍在，未按新名派生任何目录
    expect(existsSync(legacyDir)).toBe(true)
    expect(existsSync(join(wsRoot, '升级后新名'))).toBe(false)
    expect(await readFile(join(legacyDir, '正文', '第一章.txt'), 'utf-8')).toBe('旧书内容')

    // listNovels 展示新名，id/path 锚定旧值
    const novels = await listNovels(wsRoot, recordsPath)
    expect(novels).toHaveLength(1)
    expect(novels[0]!.id).toBe(legacyName)
    expect(novels[0]!.name).toBe('升级后新名')
    expect(novels[0]!.path).toBe(legacyDir)

    // openNovel 前置反查：getNovelRecord 的 path 仍指向中文目录
    const after = await getNovelRecord(wsRoot, legacyName, recordsPath)
    expect(after?.name).toBe('升级后新名')
    expect(after?.path).toBe(legacyDir)
  }, 30_000)
})
