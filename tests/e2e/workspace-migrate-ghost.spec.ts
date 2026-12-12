/**
 * 专项 E2E：工作空间迁移的孤儿小说记录闭环（迁移报错修复回归）。
 *
 * 背景：迁移循环对「源目录缺失」的记录此前仅跳过搬迁并保留旧根绝对路径——新根下
 * assertNovelPath 判定其非新根直接子目录，listNovels 每次查询跳过并刷
 * 「小说记录无效」warn，删除/打开入口均不可达，记录永久断链。
 *
 * 覆盖：
 *   G1 迁移前植入孤儿记录（真实建书后删除其目录）→ 设置窗迁移到新根成功；
 *      新根 config.json 仅保留存活记录且 path 指向新根；孤儿记录被清除；
 *      列表窗口刷新后仅展示存活小说卡片；存活小说目录整体搬到新根。
 *
 * 口径：迁移经设置窗「小说存放目录」面板真实 UI 链路（选择目录→保存并迁移→确认），
 * 系统目录选择器以 app.evaluate 桩替换（finally 恢复防桩泄漏，同 cross-window-broadcast B4）。
 */
import { test, expect } from '@playwright/test'
import { mkdtemp, rm } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { launchElectronSession, closeElectronSession, type ElectronSession } from './helpers/electron-session'
import { createNovelViaUI, readJson } from './helpers/workspace'
import { rmWithRetry } from '../helpers/cleanup'

test.setTimeout(180_000)

let session: ElectronSession
/** 迁移目标根（mkdtemp 产物）：closeElectronSession 只清理启动时的旧根，新根需自行回收 */
let migratedRoot: string | null = null

const ALIVE = '迁移存活书'
const GHOST = '迁移孤儿书'

interface AppConfig { novels: Array<{ id: string; name: string; path: string }>; workspaceRoot?: string }

test.beforeAll(async () => {
  session = await launchElectronSession('migrate-ghost')
})

test.afterAll(async () => {
  try {
    if (session) await closeElectronSession(session)
  } finally {
    if (migratedRoot) {
      await rmWithRetry(migratedRoot).catch(err => console.warn('[e2e] 迁移目标目录清理失败，路径泄漏待人工清理:', migratedRoot, err))
    }
  }
})

test.describe('工作空间迁移孤儿记录闭环', () => {
  test.describe.configure({ mode: 'serial' })

  test('G1: 源目录缺失的记录迁移即清除，存活记录随迁且列表无断链条目', async () => {
    // 两本真实建书：一本保留目录（存活），一本删目录（孤儿，复现用户现场）
    await createNovelViaUI(session.page, ALIVE)
    await createNovelViaUI(session.page, GHOST)
    const before = await readJson<AppConfig>(session.configFile)
    const ghostRecord = before.novels.find(item => item.name === GHOST)
    const aliveRecord = before.novels.find(item => item.name === ALIVE)
    expect(ghostRecord, '孤儿书记录应存在于迁移前配置').toBeTruthy()
    expect(aliveRecord, '存活书记录应存在于迁移前配置').toBeTruthy()
    await rm(ghostRecord!.path, { recursive: true, force: true })
    expect(existsSync(ghostRecord!.path)).toBe(false)

    // 迁移目标：全新空目录
    migratedRoot = await mkdtemp(join(tmpdir(), 'inkmind-migrate-ghost-'))
    const target = migratedRoot
    await session.app.evaluate(({ dialog }, migrateTarget) => {
      ;(dialog as unknown as Record<string, unknown>).__originalShowOpenDialog = dialog.showOpenDialog
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [migrateTarget] })
    }, target)
    try {
      const opened = session.app.waitForEvent('window')
      await session.page.locator('.app-header').getByRole('button', { name: '设置' }).click()
      const settingsWin = await opened
      await expect(settingsWin.locator('.settings-layout')).toBeVisible({ timeout: 20_000 })
      await settingsWin.locator('.settings-nav-item').filter({ hasText: '小说存放目录' }).click()
      const panel = settingsWin.locator('.workspace-panel')
      await expect(panel).toBeVisible({ timeout: 10_000 })
      await panel.getByRole('button', { name: '选择目录' }).click()
      await expect(panel.locator('.n-alert')).toBeVisible({ timeout: 10_000 })
      await panel.getByRole('button', { name: '保存并迁移' }).click()
      await settingsWin.getByRole('button', { name: '确认迁移' }).click()
      await expect(panel.locator('.workspace-message.success')).toHaveText('工作空间迁移完成。', { timeout: 30_000 })
    } finally {
      await session.app.evaluate(({ dialog }) => {
        const d = dialog as unknown as Record<string, unknown>
        const original = d.__originalShowOpenDialog
        if (original) {
          dialog.showOpenDialog = original as typeof dialog.showOpenDialog
          delete d.__originalShowOpenDialog
        }
      })
    }

    // 配置闭环：孤儿记录清除、存活记录 path 指向新根
    const after = await readJson<AppConfig>(session.configFile)
    expect(after.workspaceRoot).toBe(target)
    expect(after.novels.map(item => item.name)).toEqual([ALIVE])
    expect(after.novels[0].path).toBe(join(target, aliveRecord!.id))
    expect(existsSync(join(target, aliveRecord!.id))).toBe(true)

    // 列表窗口经广播刷新：仅存活书可见，孤儿书不残留不可点卡片
    await expect(session.page.locator('.novel-card')).toHaveCount(1, { timeout: 15_000 })
    await expect(session.page.locator('.novel-card').filter({ hasText: ALIVE })).toBeVisible()
    await expect(session.page.locator('.novel-card').filter({ hasText: GHOST })).toHaveCount(0)
  })
})
