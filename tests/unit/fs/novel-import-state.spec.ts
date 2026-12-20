/**
 * 单元测试：小说导入态（记录字段 + 置位/收口/启动自愈）。
 * 真源 src/main/fs/novel-ops.ts（updateNovelImportState / healStalledImportStates / isValidImportState），
 * 规则全文见仓库根 AGENTS.md §3「外部小说导入」段。
 *
 * 三条契约：
 * ① 导入态只在主进程裁决：列表投影透传、开窗入口按它拒绝（本文件只测记录层）；
 * ② 收口清除字段（done）或标记未完成（unfinished），两者都让书可进入；
 * ③ 启动自愈把上一进程遗留的 importing 归一为 unfinished——在途只存在于内存登记，重启后没人还在跑。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { rmWithRetry } from '../../helpers/cleanup'
import {
  healStalledImportStates,
  isValidImportState,
  listNovels,
  updateNovelImportState,
} from '../../../src/main/fs/novel-ops.js'
import { C } from '../../../src/shared/app-config.js'

let workspaceRoot: string
let recordsPath: string
let novelDir: string

async function seedRecords(novels: Array<Record<string, unknown>>): Promise<void> {
  await writeFile(recordsPath, JSON.stringify({ workspaceRoot, novels, uiPreferences: {} }, null, 2), 'utf-8')
}

async function readRecords(): Promise<{ novels: Array<Record<string, unknown>> }> {
  return JSON.parse(await readFile(recordsPath, 'utf-8')) as { novels: Array<Record<string, unknown>> }
}

beforeEach(async () => {
  workspaceRoot = await mkdtemp(join(tmpdir(), 'inkmind-import-state-'))
  recordsPath = join(workspaceRoot, 'config.json')
  novelDir = join(workspaceRoot, 'nv-a')
  await mkdir(novelDir, { recursive: true })
  await seedRecords([
    { id: 'nv-a', name: '匿名小说', path: novelDir, createdAt: '2026-01-01T00:00:00.000Z', lastOpenedAt: null, chapterCount: 0 },
  ])
})

afterEach(async () => {
  await rmWithRetry(workspaceRoot)
})

describe('novel-ops / 导入态校验', () => {
  it('只认两个取值（其余一律按缺省处理，坏记录不进开窗裁决）', () => {
    expect(isValidImportState('importing')).toBe(true)
    expect(isValidImportState('unfinished')).toBe(true)
    expect(isValidImportState('done')).toBe(false)
    expect(isValidImportState(undefined)).toBe(false)
    expect(isValidImportState(1)).toBe(false)
  })
})

describe('novel-ops / 导入态置位与收口', () => {
  it('置 importing 后落盘，列表投影透传该字段', async () => {
    await updateNovelImportState(workspaceRoot, 'nv-a', 'importing', recordsPath)
    expect((await readRecords()).novels[0]!.importState).toBe('importing')
    const listed = await listNovels(workspaceRoot, recordsPath)
    expect(listed[0]!.importState).toBe('importing')
  })

  it('done 即清除字段（书可正常进入）；unfinished 标记未完成', async () => {
    await updateNovelImportState(workspaceRoot, 'nv-a', 'importing', recordsPath)
    await updateNovelImportState(workspaceRoot, 'nv-a', undefined, recordsPath)
    expect('importState' in (await readRecords()).novels[0]!).toBe(false)
    await updateNovelImportState(workspaceRoot, 'nv-a', 'unfinished', recordsPath)
    expect((await readRecords()).novels[0]!.importState).toBe('unfinished')
  })

  it('记录不存在 / 记录路径损坏时抛中文错误（不静默写坏文件）', async () => {
    await expect(updateNovelImportState(workspaceRoot, 'nv-missing', 'importing', recordsPath))
      .rejects.toThrow('小说记录不存在')
    await seedRecords([
      { id: 'nv-a', name: '坏路径', path: join(workspaceRoot, '..', '跑到外面'), createdAt: '', lastOpenedAt: null, chapterCount: 0 },
    ])
    await expect(updateNovelImportState(workspaceRoot, 'nv-a', 'importing', recordsPath)).rejects.toThrow()
  })
})

describe('novel-ops / 启动自愈', () => {
  it('把遗留的 importing 归一为 unfinished 并落盘；无遗留时零写盘', async () => {
    await seedRecords([
      { id: 'nv-a', name: '甲', path: novelDir, createdAt: '', lastOpenedAt: null, chapterCount: 0, importState: 'importing' },
      { id: 'nv-b', name: '乙', path: join(workspaceRoot, 'nv-b'), createdAt: '', lastOpenedAt: null, chapterCount: 0, importState: 'unfinished' },
      { id: 'nv-c', name: '丙', path: join(workspaceRoot, 'nv-c'), createdAt: '', lastOpenedAt: null, chapterCount: 0 },
    ])
    expect(await healStalledImportStates(recordsPath)).toBe(1)
    const records = await readRecords()
    expect(records.novels.map(item => item.importState)).toEqual(['unfinished', 'unfinished', undefined])
    // 幂等：第二次没有可自愈项
    expect(await healStalledImportStates(recordsPath)).toBe(0)
  })

  it('他进程仍持有存活后台租约的 importing 记录不被启动自愈清掉（CLI 导入与 GUI 启动并发）', async () => {
    await seedRecords([
      { id: 'nv-a', name: '甲', path: novelDir, createdAt: '', lastOpenedAt: null, chapterCount: 0, importState: 'importing' },
    ])
    const leaseDir = join(novelDir, '.inkmind', C().paths.backgroundTasksDir)
    await mkdir(leaseDir, { recursive: true })
    await writeFile(join(leaseDir, 'foreign-import.json'), JSON.stringify({
      pid: process.ppid,
      at: new Date().toISOString(),
    }), 'utf-8')
    expect(await healStalledImportStates(recordsPath)).toBe(0)
    expect((await readRecords()).novels[0]!.importState).toBe('importing')
  })
})
