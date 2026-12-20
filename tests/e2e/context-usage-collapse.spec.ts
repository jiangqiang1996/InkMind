/**
 * 上下文用量条折叠 e2e
 *
 * 契约：占用读数与压力进度条常驻头行（判定「要不要处置」不依赖明细），
 * 6 段 token 明细收进一次点击，为窄右栏的消息流腾出高度。
 *
 * 前置条件：用量条的数据源是 `displayedContextUsage = contextUsage ?? modelPreview`，
 * 会话前那一支来自 `agent:effective-model` 的预览——不播种模型绑定就没有任何
 * 数据源、组件按 `v-if="usage"` 整块不渲染。故本 spec 先播种一个 mock 供应商与
 * 全局默认模型绑定（不启服务器，用例只断言展示形态，不发请求）。
 */
import { test, expect } from '@playwright/test'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { closeElectronSession, launchElectronSession, type ElectronSession } from './helpers/electron-session'
import { createNovelViaUI, NOVEL_SETUP_TIMEOUT_MS } from './helpers/workspace'
import { mockAuthMap } from './helpers/mock-credentials'

test.setTimeout(NOVEL_SETUP_TIMEOUT_MS)

let session: ElectronSession
let workspace: ElectronSession['page']

/** 播种 mock 供应商 + 全局默认模型绑定：让会话前模型预览有数据源（模型条目自带上下文窗口，免去运行时目录解析） */
async function seedModelBinding(): Promise<void> {
  const inkmindDir = join(session.workspaceRoot, '.inkmind')
  await mkdir(join(inkmindDir, 'local'), { recursive: true })
  await writeFile(join(inkmindDir, 'models.json'), JSON.stringify({
    providers: [{
      id: 'mock',
      name: 'Mock',
      baseUrl: 'http://127.0.0.1:1/v1',
      api: 'openai-completions',
      models: [{ id: 'test', name: 'Mock Test', contextWindow: 128_000 }],
    }],
  }, null, 2), 'utf-8')
  await writeFile(join(inkmindDir, 'model-bindings.json'), JSON.stringify({ defaultModelId: 'mock:test', bindings: [] }, null, 2), 'utf-8')
  await writeFile(join(inkmindDir, 'local', 'auth.json'), JSON.stringify(await mockAuthMap(session.app, 'mock'), null, 2), 'utf-8')
}

test.beforeAll(async () => {
  session = await launchElectronSession('context-usage-collapse')
  await seedModelBinding()
  await createNovelViaUI(session.page, '上下文折叠验证')
  const card = session.page.locator('.novel-card').filter({ hasText: '上下文折叠验证' })
  const opened = session.app.waitForEvent('window')
  await card.getByRole('button', { name: '打开' }).click()
  workspace = await opened
  await expect(workspace.locator('.workspace-shell')).toBeVisible()
  await workspace.bringToFront()
  // 展开右栏（用例主体在 AI 面板输入区）。右栏开合态由上次会话落盘决定，
  // 直接点顶栏开关会把「本已展开」误点成收起，故先读状态再决定是否点
  const isOpen = await workspace.locator('.workspace-panel.open').count()
  if (!isOpen) await workspace.getByTestId('ai-assistant-btn').click()
  await expect(workspace.locator('.workspace-panel.open')).toHaveCount(1, { timeout: 20_000 })
  await expect(workspace.locator('.context-usage')).toBeVisible({ timeout: 20_000 })
})

test.afterAll(async () => {
  await closeElectronSession(session)
})

test.describe('上下文用量条折叠', () => {
  test('默认折叠明细，常驻读数与进度条', async () => {
    const toggle = workspace.getByTestId('context-usage-toggle')
    await expect(toggle).toHaveAttribute('aria-expanded', 'false')
    await expect(workspace.getByTestId('context-usage-details')).toBeHidden()
    // 判定依据不随折叠消失
    await expect(workspace.locator('.context-usage-value')).toBeVisible()
    await expect(workspace.locator('.context-usage-track')).toBeVisible()
    await expect(workspace.locator('[role="progressbar"]')).toBeVisible()
  })

  test('点击展开明细，再点收起', async () => {
    const toggle = workspace.getByTestId('context-usage-toggle')
    const details = workspace.getByTestId('context-usage-details')
    await toggle.click()
    await expect(toggle).toHaveAttribute('aria-expanded', 'true')
    await expect(details).toBeVisible()
    await toggle.click()
    await expect(toggle).toHaveAttribute('aria-expanded', 'false')
    await expect(details).toBeHidden()
  })

  test('折叠不改变进度条的语义读数', async () => {
    const readValue = async () => workspace.evaluate(() => {
      const bar = document.querySelector('.context-usage-track[role="progressbar"]')
      return bar?.getAttribute('aria-valuetext') ?? null
    })
    const collapsed = await readValue()
    await workspace.getByTestId('context-usage-toggle').click()
    const expanded = await readValue()
    expect(collapsed).toBeTruthy()
    expect(expanded).toBe(collapsed)
    await workspace.getByTestId('context-usage-toggle').click()
  })

  test('折叠钮点击面 ≥ 24px（窄栏密集排布下仍可点）', async () => {
    const box = await workspace.getByTestId('context-usage-toggle').boundingBox()
    expect(box).toBeTruthy()
    expect(box!.width).toBeGreaterThanOrEqual(24)
    expect(box!.height).toBeGreaterThanOrEqual(24)
  })
})

test.describe('上下文挂载入口落位（输入区最底一排）', () => {
  test('四个挂载入口同簇收在输入区最底一排，不占面板头部', async () => {
    const actions = workspace.locator('.chat-composer-scope-actions')
    // 引用当前文件 / 工作空间 / 外部文件 / 外部文件夹四枚挂载入口
    await expect(actions.locator('.ink-scope-action')).toHaveCount(4)
    // 面板头部只剩折叠钮 + 标题 + 代理选择器 + 两个面板钮
    await expect(workspace.locator('.chat-panel-header .ink-scope-action')).toHaveCount(0)
  })

  test('「外部文件」与「外部文件夹」同一行同一簇（垂直中心对齐）', async () => {
    const row = await workspace.evaluate(() => {
      const scope = document.querySelector('.chat-composer-scope-actions') as HTMLElement | null
      const buttons = Array.from(scope?.querySelectorAll('.ink-scope-action') ?? []) as HTMLElement[]
      const external = buttons.find(el => el.getAttribute('aria-label') === '添加外部文件')
      const directory = buttons.find(el => el.getAttribute('aria-label') === '添加外部文件夹')
      if (!external || !directory) return null
      const a = external.getBoundingClientRect()
      const b = directory.getBoundingClientRect()
      return { aMid: (a.top + a.bottom) / 2, bMid: (b.top + b.bottom) / 2 }
    })
    expect(row).toBeTruthy()
    expect(Math.abs(row!.aMid - row!.bMid)).toBeLessThanOrEqual(4)
  })

  test('代理选择器在缺省右栏宽度下有可读宽度（不被压成两三字）', async () => {
    // 断言下拉框实际宽度：中文代理名（「写作」「总纲」「资料库研究」）至少要放得下几个字
    const width = await workspace.locator('.chat-panel-header .agent-selector').evaluate(el => {
      const input = el.querySelector('input') as HTMLInputElement | null
      return (input ?? el).getBoundingClientRect().width
    })
    expect(width, '代理下拉不应被挤到不可读').toBeGreaterThanOrEqual(90)
  })

  test('外部文件入口是单文件挂载、外部文件夹入口挂整个目录，两者标签与提示同口径', async () => {
    // 「外部文件」挂的是「一份参考稿」：单文件口径，不在背后递归收编整棵子树
    const fileButton = workspace.locator('.ink-scope-action[aria-label="添加外部文件"]')
    await expect(fileButton).toContainText('外部文件')
    // 「外部文件夹」是独立入口：一枚 chip 就是整个目录
    const dirButton = workspace.locator('.ink-scope-action[aria-label="添加外部文件夹"]')
    await expect(dirButton).toContainText('外部文件夹')
  })
})