/**
 * 小说包导入异常面 E2E（transfer 防线）：非墨灵包 / 异类包 / 版本过新 / 路径遍历条目。
 *
 * 覆盖 src/main/fs/transfer.ts:244（缺清单）/:85（app 不符）/:87（kind 不符）
 * /:90（formatVersion 过新）/:166-168（.. 遍历条目拒绝）与导入失败零副作用
 * （工作空间不新增 nv- 目录、列表不新增卡片）。
 * zip 以 fflate 直接构造（与 main 构建同依赖），不经导出链路。
 */
import { test, expect } from '@playwright/test'
import { zipSync, strToU8 } from 'fflate'
import { readdirSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  closeElectronSession,
  launchElectronSession,
  type ElectronSession,
} from './helpers/electron-session'
import { mockAppDialogs, restoreAppDialogs } from './helpers/native-dialogs'
import { importViaHeader } from './helpers/workspace'

test.describe.configure({ mode: 'serial' })
test.setTimeout(120_000)

let session: ElectronSession

/** 构造导入包并返回落盘路径 */
async function writeZip(name: string, entries: Record<string, string>): Promise<string> {
  const data = zipSync(Object.fromEntries(Object.entries(entries).map(([k, v]) => [k, strToU8(v)])))
  const zipPath = join(session.workspaceRoot, '..', `${name}.zip`)
  await writeFile(zipPath, Buffer.from(data))
  return zipPath
}

const validManifest = (over: Record<string, unknown> = {}): string => JSON.stringify({
  app: 'InkMind',
  kind: 'novel',
  formatVersion: 1,
  novel: { name: '非法包探针书', createdAt: '2026-01-01T00:00:00.000Z' },
  ...over,
})

/** 触发一次导入并返回列表页错误 toast 定位器 */
async function importOnce(zipPath: string) {
  await mockAppDialogs(session.app, null, [zipPath])
  await importViaHeader(session.page, 'package')
  return session.page.locator('.n-message')
}

function workspaceNovelDirs(): string[] {
  return readdirSync(session.workspaceRoot, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && entry.name.startsWith('nv-'))
    .map(entry => entry.name)
}

test.beforeAll(async () => {
  session = await launchElectronSession('transfer-invalid')
})

test.afterAll(async () => {
  await restoreAppDialogs(session.app).catch(() => undefined)
  await closeElectronSession(session)
})

test.describe('小说包导入异常面', () => {
  test('TI-01: 缺清单文件 → 中文拒绝且零副作用', async () => {
    const before = workspaceNovelDirs()
    const zipPath = await writeZip('ti-no-manifest', { 'novel/正文/甲.txt': '甲' })
    const toast = await importOnce(zipPath)
    await expect(toast.filter({ hasText: '导出包缺少清单文件' })).toBeVisible({ timeout: 15_000 })
    expect(workspaceNovelDirs()).toEqual(before)
    await expect(session.page.locator('.novel-card')).toHaveCount(0)
  })

  test('TI-02: app 不符 → 该文件不是墨灵导出包', async () => {
    const before = workspaceNovelDirs()
    const zipPath = await writeZip('ti-other-app', {
      'inkmind-manifest.json': validManifest({ app: 'OtherApp' }),
      'novel/正文/甲.txt': '甲',
    })
    const toast = await importOnce(zipPath)
    await expect(toast.filter({ hasText: '该文件不是墨灵导出包' })).toBeVisible({ timeout: 15_000 })
    expect(workspaceNovelDirs()).toEqual(before)
  })

  test('TI-03: kind 不符 → 提示非小说导出包', async () => {
    const before = workspaceNovelDirs()
    const zipPath = await writeZip('ti-wrong-kind', {
      'inkmind-manifest.json': validManifest({ kind: 'workspace' }),
      'workspace/.inkmind/constants.json': '{}',
    })
    const toast = await importOnce(zipPath)
    await expect(toast.filter({ hasText: '该文件不是小说导出包' })).toBeVisible({ timeout: 15_000 })
    expect(workspaceNovelDirs()).toEqual(before)
  })

  test('TI-04: formatVersion 过新 → 升级提示', async () => {
    const before = workspaceNovelDirs()
    const zipPath = await writeZip('ti-future-version', {
      'inkmind-manifest.json': validManifest({ formatVersion: 999 }),
      'novel/正文/甲.txt': '甲',
    })
    const toast = await importOnce(zipPath)
    await expect(toast.filter({ hasText: '导出包版本过新' })).toBeVisible({ timeout: 15_000 })
    expect(workspaceNovelDirs()).toEqual(before)
  })

  test('TI-05: 路径遍历条目 → 拒绝导入且不落盘越界文件', async () => {
    const before = workspaceNovelDirs()
    const zipPath = await writeZip('ti-zip-slip', {
      'inkmind-manifest.json': validManifest(),
      'novel/正文/甲.txt': '甲',
      '../evil.txt': '越界写入',
    })
    const toast = await importOnce(zipPath)
    await expect(toast.filter({ hasText: '导出包含路径遍历条目' })).toBeVisible({ timeout: 15_000 })
    expect(workspaceNovelDirs()).toEqual(before)
    // 越界目标（工作空间父目录）无残留文件
    expect(readdirSync(join(session.workspaceRoot, '..')).includes('evil.txt')).toBe(false)
  })
})
