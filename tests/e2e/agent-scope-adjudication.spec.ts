/**
 * 代理作用域裁决与防绕过 e2e（书号解耦与代理作用域契约 §3.3/§3.4/§六风险表）：
 * 既有 agent-scope-ui.spec.ts 钉两侧选择器可见集，本文件补裁决点与配置面缺口：
 *   S1 设置页保存 scope=list 触发目录映射警示（directoryMapped，含代理展示名）。
 *   S2 小说窗 AGENT_SWITCH 切 list 域代理被拒（「不可在小说工作台使用」中文文案）。
 *   S3 目录映射防绕过：cover 改 list 后 resolveByPath 对 设计/封面设计/ 返回 null（回落 manual），
 *      novel 域代理（writer/正文）不受影响（对照组）。
 *   S4 列表页 GLOBAL_SWITCH_AGENT 切 novel 域代理被拒（「不可在列表页使用」）。
 *   S5 全部代理设 list → noNovelAgent 警示；恢复默认（agentDefaultsReset）→ 矩阵回出厂值、
 *      目录映射绑定即时恢复（resolveByPath 重新命中 cover）。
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

test('S1: 保存 publish=list 触发目录映射警示（代理展示名入文案）', async () => {
  const saved = await session.page.evaluate(async () => window.inkmind.settings.scopesSave({
    rows: [{ agentId: 'novel-publish', agentName: '小说发版与封面', scope: 'list' }],
  }))
  expect(saved.success).toBe(true)
  // 警示文案 = constants agents.scopeWarnings.directoryMapped 占位替换（publish 仍被 设计/封面设计/ 引用）
  expect(saved.warnings?.some(w => w.includes('小说发版与封面') && w.includes('目录映射'))).toBe(true)
  // 矩阵已生效
  const matrix = await session.page.evaluate(async () => window.inkmind.settings.scopesGet())
  expect(matrix.rows.find(r => r.agentId === 'novel-publish')?.scope).toBe('list')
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

test('S3: 目录映射防绕过——list 域 publish 不再自动绑定，novel 域 writer 对照保留', async () => {
  expect(workspace).not.toBeNull()
  if (!workspace) return
  // publish 已改 list：设计/封面设计/ 前缀条目被消费点过滤 → 回落 manual（agentId null）
  const publishResolved = await workspace.evaluate(async () => window.inkmind.agent.resolveByPath({ path: '设计/封面设计/草案.md' }))
  expect(publishResolved.agentId).toBeNull()
  expect(publishResolved.matchedPrefix).toBeNull()
  // 对照组：novel 域 writer 的映射不受影响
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

test('S5: 全 list 触发 noNovelAgent 警示；恢复默认后矩阵与目录映射绑定回出厂', async () => {
  // 全量出厂代理（9 个）：漏掉任何一个（如剧本创作）都会让它保持 novel 域，
  // noNovelAgent 警示便不会触发，用例失去意义
  const allRows = await session.page.evaluate(async () => (await window.inkmind.settings.scopesGet()).rows)
  const saved = await session.page.evaluate(async (rows) => window.inkmind.settings.scopesSave({
    rows: rows.map(row => ({ ...row, scope: 'list' as const })),
  }), allRows)
  expect(saved.success).toBe(true)
  // 风险表「小说窗将无可用代理」警示（保存不阻断）
  expect(saved.warnings?.some(w => w.includes('小说工作台将无可用代理'))).toBe(true)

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
