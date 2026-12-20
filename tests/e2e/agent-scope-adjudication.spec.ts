/**
 * 代理作用域裁决与防绕过 e2e（书号解耦与代理作用域契约 §3.3/§3.4）：
 *   S1 作用域保存领域兼容性：小说/剧本代理不可设 list，全局助手不可设 novel（入口拒绝、矩阵不变）。
 *   S2 小说窗 AGENT_SWITCH 切 list 域代理被拒（「不可在小说工作台使用」中文文案）。
 *   S3 目录映射对照：拒绝非法保存后 novel 域目录映射保持正常（封面设计→publish、正文→writer）。
 *   S4 列表页 GLOBAL_SWITCH_AGENT 切 novel 域代理被拒（「不可在列表页使用」）；both 也不破坏领域隔离。
 *   S5 不兼容全 list 提交被拒且不落盘；恢复默认（agentDefaultsReset）→ 矩阵回出厂值、目录映射即时可用。
 */
import { test, expect } from '@playwright/test'
import { closeElectronSession, launchElectronSession, type ElectronSession } from './helpers/electron-session'
import { createNovelViaUI, NOVEL_SETUP_TIMEOUT_MS } from './helpers/workspace'

test.describe.configure({ mode: 'serial' })
test.setTimeout(NOVEL_SETUP_TIMEOUT_MS)

let session: ElectronSession
/** 小说窗句柄（S2/S3/S5 的 resolveByPath 要求小说窗口已打开；跨用例保活） */
let workspace: Awaited<ReturnType<typeof session.app.waitForEvent>> | null = null
let novelId = ''
const novelName = '作用域裁决验证'

test.beforeAll(async () => {
  session = await launchElectronSession('agent-scope-adjudication')
  await createNovelViaUI(session.page, novelName)
  const opened = session.app.waitForEvent('window')
  await session.page.locator('.novel-card').filter({ hasText: novelName }).getByRole('button', { name: '打开' }).click()
  workspace = await opened
  await expect(workspace.locator('.workspace-shell')).toBeVisible()
  novelId = await workspace.evaluate(() => window.location.hash.split('/')[2] ?? '')
  expect(novelId).toMatch(/^nv-[0-9a-f]{16}$/)
})

test.afterAll(async () => {
  await workspace?.close().catch(() => undefined)
  await closeElectronSession(session)
})

test('S1: 保存领域不兼容作用域被拒（小说代理 list / 全局助手 novel），矩阵不变', async () => {
  const results = await session.page.evaluate(async () => {
    const out: Array<{ ok: boolean; message?: string }> = []
    for (const row of [{ agentId: 'novel-publish' as const, agentName: '小说发版与封面', scope: 'list' as const }]) {
      try {
        await window.inkmind.settings.scopesSave({ rows: [row] })
        out.push({ ok: true })
      } catch (err) {
        out.push({ ok: false, message: err instanceof Error ? err.message : String(err) })
      }
    }
    try {
      await window.inkmind.settings.scopesSave({ rows: [{ agentId: 'global', agentName: '全局助手', scope: 'novel' as const }] })
      out.push({ ok: true })
    } catch (err) {
      out.push({ ok: false, message: err instanceof Error ? err.message : String(err) })
    }
    return out
  })
  expect(results).toHaveLength(2)
  expect(results[0]).toMatchObject({ ok: false })
  expect(results[0]?.message).toContain('作用域不能设为 list')
  expect(results[1]).toMatchObject({ ok: false })
  expect(results[1]?.message).toContain('作用域不能设为 novel')
  const matrix = await session.page.evaluate(async () => window.inkmind.settings.scopesGet())
  expect(matrix.rows.find(r => r.agentId === 'novel-publish')?.scope).toBe('novel')
  expect(matrix.rows.find(r => r.agentId === 'global')?.scope).toBe('list')
})

test('S2: 小说窗 AGENT_SWITCH 切 list 域代理被拒（中文裁决文案）', async () => {
  expect(workspace).not.toBeNull()
  if (!workspace) return
  const error = await workspace.evaluate(async () => {
    try {
      await window.inkmind.agent.switch({ agentId: 'global' })
      return null
    } catch (err) {
      return err instanceof Error ? err.message : String(err)
    }
  })
  expect(error).not.toBeNull()
  expect(error).toContain('全局助手')
  expect(error).toContain('不可在小说工作台使用')
})

test('S3: 目录映射对照——小说域 publish/writer 路径仍命中各自代理', async () => {
  expect(workspace).not.toBeNull()
  if (!workspace) return
  const publishResolved = await workspace.evaluate(async () => window.inkmind.agent.resolveByPath({ path: '设计/封面设计/草案.md' }))
  expect(publishResolved.agentId).toBe('novel-publish')
  const writerResolved = await workspace.evaluate(async () => window.inkmind.agent.resolveByPath({ path: '正文/第一章.md' }))
  expect(writerResolved.agentId).toBe('novel-writer')
})

test('S4: 列表页 GLOBAL_SWITCH_AGENT 切 novel 域代理被拒', async () => {
  const error = await session.page.evaluate(async () => {
    try {
      await window.inkmind.globalAssistant.switchAgent({ agentId: 'novel-writer' })
      return null
    } catch (err) {
      return err instanceof Error ? err.message : String(err)
    }
  })
  expect(error).not.toBeNull()
  expect(error).toContain('小说正文')
  expect(error).toContain('不可在列表页使用')
  // 领域隔离优先于作用域矩阵：novel-publish 改为 both 也不能进入列表页
  await session.page.evaluate(async () => window.inkmind.settings.scopesSave({
    rows: [{ agentId: 'novel-publish', agentName: '小说发版与封面', scope: 'both' }],
  }))
  const publishError = await session.page.evaluate(async () => {
    try {
      await window.inkmind.globalAssistant.switchAgent({ agentId: 'novel-publish' })
      return null
    } catch (err) {
      return err instanceof Error ? err.message : String(err)
    }
  })
  expect(publishError).toContain('小说发版与封面')
  expect(publishError).toContain('不可在列表页使用')
  // 还原列表页会话代理，避免影响后续断言
  await session.page.evaluate(async () => window.inkmind.globalAssistant.switchAgent({ agentId: 'global' }))
})

test('S5: 全 list 提交入口即拒且不落盘；恢复默认后矩阵与目录映射回出厂', async () => {
  const allRows = await session.page.evaluate(async () => (await window.inkmind.settings.scopesGet()).rows)
  const rejected = await session.page.evaluate(async (rows) => {
    try {
      await window.inkmind.settings.scopesSave({ rows: rows.map(row => ({ ...row, scope: 'list' as const })) })
      return null
    } catch (err) {
      return err instanceof Error ? err.message : String(err)
    }
  }, allRows)
  expect(rejected).toContain('作用域不能设为 list')
  const beforeReset = await session.page.evaluate(async () => window.inkmind.settings.scopesGet())
  // S4 保存的 novel-publish=both 原样保留，全 list 提交未产生任何部分落盘
  expect(beforeReset.rows.find(r => r.agentId === 'novel-publish')?.scope).toBe('both')

  // 恢复默认（SETTINGS_AGENT_DEFAULTS_RESET 重种子代理矩阵）
  const reset = await session.page.evaluate(async () => window.inkmind.settings.agentDefaultsReset())
  expect(reset.success).toBe(true)
  const matrix = await session.page.evaluate(async () => window.inkmind.settings.scopesGet())
  expect(matrix.rows.find(r => r.agentId === 'novel-publish')?.scope).toBe('novel')
  expect(matrix.rows.find(r => r.agentId === 'global')?.scope).toBe('list')

  // 目录映射绑定即时恢复：设计/封面设计/ 重新命中 publish（矩阵读取无缓存残留）
  expect(workspace).not.toBeNull()
  if (!workspace) return
  const resolved = await workspace.evaluate(async () => window.inkmind.agent.resolveByPath({ path: '设计/封面设计/草案.md' }))
  expect(resolved.agentId).toBe('novel-publish')
})
