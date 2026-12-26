/**
 * 真实模型 E2E：悬浮写作助手三大链路闭环验证（含停止按钮与界面渲染）。
 *
 * 模型走环境注入的 provider 目标，provider 不可达时整组跳过。
 *
 *  R1 悬浮窗：打开/绑定目录映射代理 → 普通对话流式回复正常渲染。
 *  R2 停止按钮：流式进行中点击停止 → 任务中止、状态复位、输入恢复。
 *  R3 选区改写闭环：选中段落 → 浮窗快捷「润色」→ 待确认提案 → 分屏审阅采用 →
 *     仅选区被替换、其余段落原样保留（验证选区拼接，禁止整篇被片段覆盖）。
 *  R4 右键文章重写闭环：文件树正文右键 → 设置对话框 → 提交 → 浮窗登记流式 →
 *     待确认提案 → 分屏审阅采用 → 整篇内容被重写。
 *
 * 真实模型输出不确定：断言聚焦结构与不变量（保留段落/变更事实/状态机/界面元素），
 * 渲染进程 console.error/pageerror 全程审计（closeElectronSession 统一断言）。
 */
import { test, expect, type Page, type Locator } from '@playwright/test'
import { closeElectronSession, launchElectronSession, setViewport, type ElectronSession } from './helpers/electron-session'
import { novelDir } from './helpers/workspace'
import { factoryToolBindingsWith } from './fixtures/factory-json'
import { readFactoryAgentLabels, type FactoryAgentLabels } from './fixtures/factory-json'
import { readFile, writeFile, mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { probeRealModel, resolveRealModelTarget, type RealModelTarget } from '../helpers/model-preflight'
import { seedRealModelConfig, waitForWithRateLimitRetry } from './helpers/real-model'
import { writeAgentPresetsFixture } from './helpers/agent-presets'

/** 环境注入的 provider 目标；未配置时整组跳过。 */
let realModel: RealModelTarget | null = null

test.describe.configure({ mode: 'serial', retries: 2 })
test.setTimeout(240_000)

let AGENT: FactoryAgentLabels
let session: ElectronSession
let workspace: Page
const novelName = '悬浮助手真实模型验证'
const CHAPTER = '第一章'
const chapterPath = () => join(novelDir(session, novelName), '正文', `${CHAPTER}.txt`)
// 正文夹具用合法正文形态（标题行 + 唯一空行 + 全角缩进自然段，无「第N段：」标注）：
// 真实模型改写时会按工作空间正文字段规则核对格式，非法夹具或标注行会造成长时间空转
const ORIGINAL_CONTENT = '第一章 开端\n\n　　夜色像墨汁一样浸透了整条街道。\n　　他独自走在回家的路上，心里想着白天发生的事情。\n　　风轻轻吹过，带来了远处桂花的香气。\n'

async function seedRealProviderConfig() {
  const agentDir = join(session.workspaceRoot, '.inkmind')
  await mkdir(join(agentDir, 'agents'), { recursive: true })
  // 真实模型夹具：绑定 + （provider 车道）models.json 供应商条目与 auth.json 真密文凭据
  await seedRealModelConfig(session, realModel!)
  // 新架构：工作空间 .inkmind/ 全量文件即运行时真源（应用启动已完成出厂种子，夹具写入 = 直接覆盖种子副本）。
  // 真实模型用例保守保留出厂代理人设：agent-presets.yml = 定制 base + 出厂全部代理 persona；
  // 工具绑定夹具以仓库 defaults/ 全量绑定表为基底仅覆盖被测条目（全量文件不再与出厂合并，未覆盖条目保留出厂值）；
  // 目录映射沿用种子副本（defaults/agents/directory-mapping.json 已含 正文/→writer），无需夹具。
  await writeAgentPresetsFixture(agentDir, { base: '测试基座提示词', factoryAgents: true })
  await writeFile(join(agentDir, 'agents', 'tool-bindings.json'), JSON.stringify(
    await factoryToolBindingsWith({ 'novel-writer': ['read', 'write', 'get_selection'] }),
    null, 2), 'utf-8')
}

async function openWorkspace() {
  const card = session.page.locator('.novel-card').filter({ hasText: novelName })
  if (!(await card.isVisible().catch(() => false))) {
    // 满载套件下列表窗口 Vue 挂载 + 列表加载可能超默认 30s 点击窗口：先显式等顶栏按钮可见再点击
    const createBtn = session.page.locator('.app-header').getByRole('button', { name: '新建小说' })
    await expect(createBtn).toBeVisible({ timeout: 60_000 })
    await createBtn.click()
    const dialog = session.page.getByRole('dialog', { name: '创建新作品' })
    await dialog.getByPlaceholder('可选，留空稍后在工作台命名').fill(novelName)
    await dialog.getByRole('button', { name: '创建' }).click()
    await expect(card).toBeVisible()
  }
  const opened = session.app.waitForEvent('window').catch(() => null)
  await card.getByRole('button', { name: '打开' }).click()
  workspace = (await opened) ?? session.app.windows()[session.app.windows().length - 1]
  await expect(workspace.locator('.workspace-shell')).toBeVisible({ timeout: 15_000 })
  await setViewport(session.app, workspace, { width: 2560, height: 1440 })
  // console/pageerror 审计由 helper 的 app.on('window') 覆盖后续窗口，此处重复挂载会让同一错误双份入账
  // 右侧 AI 面板默认打开；浮窗待确认面板在面板打开时被抑制（单队列设计），
  // 本套测试聚焦悬浮窗闭环，先关闭右侧面板让浮窗承接待确认队列。
  if (await workspace.locator('.workspace-panel.open').count() > 0) {
    await workspace.locator('.workspace-panel').getByTitle('收起面板').click()
    await expect(workspace.locator('.workspace-panel.open')).toHaveCount(0)
  }
}

async function openChapter(content: string) {
  await mkdir(join(novelDir(session, novelName), '正文'), { recursive: true })
  await writeFile(chapterPath(), content, 'utf-8')
  const sidebar = workspace.locator('.workspace-sidebar')
  // 外部写入与监听器存在竞态：显式刷新文件树，确保新文件出现在树中
  await sidebar.getByTitle('刷新').click()
  const bodyDir = sidebar.locator('.file-tree-node.is-directory').filter({ hasText: '正文' }).first()
  if (!((await bodyDir.getAttribute('class')) ?? '').includes('is-expanded')) await bodyDir.click()
  await sidebar.locator('.file-tree-name', { hasText: CHAPTER }).first().click()
  await expect(workspace.locator('.canvas-codemirror .cm-content')).toBeVisible({ timeout: 10_000 })
  // 路径横幅已移除：以活动标签名（基文件名）锚定打开的文件
  await expect(workspace.locator('.file-tab.active')).toContainText(`${CHAPTER}.txt`, { timeout: 5_000 })
  // 等待编辑器内容就绪（可观察状态，替代固定延时）
  await expect(workspace.locator('.canvas-codemirror .cm-content')).toContainText(content.slice(0, 8), { timeout: 10_000 })
}

async function selectParagraph(text: string) {
  const line = workspace.locator('.canvas-codemirror .cm-content .cm-line').filter({ hasText: text }).first()
  const box = await line.boundingBox()
  if (!box) throw new Error(`无法定位段落：${text}`)
  await workspace.mouse.click(box.x + 4, box.y + box.height / 2)
  await workspace.keyboard.down('Shift')
  await workspace.keyboard.press('End')
  await workspace.keyboard.up('Shift')
}

/** 等待悬浮窗流式任务结束：发送按钮恢复或错误提示出现。
 *  写入一律直写，不再有审阅面让位分支，settle 判定只看发送钮与错误提示 */
async function waitFloatingSettled(dock: Locator) {
  const states: string[] = []
  try {
    await expect(async () => {
      const sendVisible = await dock.locator('.dock-input .n-button--primary-type').isVisible().catch(() => false)
      const errorVisible = await dock.locator('.error-hint').isVisible().catch(() => false)
      const dockVisible = await dock.isVisible().catch(() => false)
      states.push(`dock=${dockVisible ? 1 : 0} send=${sendVisible ? 1 : 0} err=${errorVisible ? 1 : 0}`)
      expect(sendVisible || errorVisible).toBe(true)
    }).toPass({ timeout: 180_000, intervals: [2_000] })
  } catch (e) {
    throw new Error(`${e instanceof Error ? e.message : String(e)}\n状态序列：${states.slice(-24).join(' | ')}`)
  }
}

// 文件级预检：解析环境注入的 provider 目标；未配置时整组跳过。
test.beforeAll(async () => {
  AGENT = await readFactoryAgentLabels()

  realModel = await resolveRealModelTarget()
  console.log(`[real-model] 目标：${realModel ? `${realModel.lane}/${realModel.modelId}` : '(不可用)'}`)
  test.skip(!realModel, '未注入可用的 provider 模型目标（INKMIND_TEST_LLM_BASE_URL/_MODEL_ID）')
})
// 逐用例预检：e2e 全量跨数十分钟，通道可能中途限流/下线（文件级预检覆盖不到）；
// 不可用窗内逐用例 skip，流式劣化交由用例级超时与既有重试模式兜底
test.beforeEach(async () => {
  const probe = await probeRealModel()
  test.skip(!probe.ready, probe.reason)
})

test.beforeAll(async () => {
  session = await launchElectronSession('floating-real')
  await seedRealProviderConfig()
  await openWorkspace()
})

test.afterAll(async () => {
  // beforeAll 若在 launchElectronSession 阶段失败，session 为 undefined，跳过关闭避免二次抛错
  if (session) await closeElectronSession(session)
})

test('R1: 悬浮窗打开绑定，真实模型对话流式渲染', async () => {
  await openChapter(ORIGINAL_CONTENT)
  await workspace.getByTitle('写作助手（绑定当前文件）').click()
  const dock = workspace.locator('.floating-assistant')
  await expect(dock).toBeVisible()
  // 绑定状态渲染：正文目录映射为写作代理
  await expect(dock.locator('.bound-file')).toContainText(`${CHAPTER}.txt`)
  await expect(dock.locator('.bound-agent')).toContainText(AGENT['novel-writer'])

  // 普通对话：真实模型流式回复，消息气泡渲染且内容非空
  await dock.locator('.dock-input textarea').fill('用一句话概括写作助手的用途。')
  await dock.locator('.dock-input .n-button--primary-type').click()
  await waitFloatingSettled(dock)
  await expect(dock.locator('.error-hint')).toHaveCount(0)
  const messages = dock.locator('.message-item')
  await expect(messages).toHaveCount(2)
  const assistantText = await messages.nth(1).innerText()
  expect(assistantText.trim().length).toBeGreaterThan(0)
})

test('R2: 流式进行中点击停止按钮，任务中止且状态复位', async () => {
  await openChapter(ORIGINAL_CONTENT)
  const dock = workspace.locator('.floating-assistant')
  if (!(await dock.isVisible().catch(() => false))) {
    await workspace.getByTitle('写作助手（绑定当前文件）').click()
  }
  await expect(dock).toBeVisible()
  await dock.locator('.dock-input textarea').fill('请写一篇不少于600字的武侠故事开头，要求有环境描写与人物出场。')
  await dock.locator('.dock-input .n-button--primary-type').click()
  // 停止按钮出现（hasActiveTask）后立即点击
  await expect(dock.locator('.dock-input .n-button--info-type')).toBeVisible({ timeout: 60_000 })
  await dock.locator('.dock-input .n-button--info-type').click()
  // 状态复位：发送按钮恢复、输入可用；中止消息无「请求失败」错误卡片
  await expect(dock.locator('.dock-input .n-button--primary-type')).toBeVisible({ timeout: 30_000 })
  await expect(dock.locator('.dock-input textarea')).toBeEnabled()
  await expect(dock.locator('.error-hint')).toHaveCount(0)
  // 中止收口要等「运行中」按钮（hasActiveTask 的可视信号）消失：R3 紧随其后提交选区改写，
  // 中止尚未收口时 floating.hasActiveTask 仍为真，改写提交会撞 AI 互斥门而被拒（R3 曾因此假红）
  await expect(dock.locator('.dock-input .n-button--info-type')).toHaveCount(0, { timeout: 30_000 })
})

test('R3: 选区改写闭环——仅选区被替换，其余段落保留', async () => {
  // 各环节等待上限收敛进用例级 720s 预算：推理模型单次改写多步思考可达分钟级，
  // 预算随实际推理耗时放宽（断言语义不变）；失败时仍得到可读的定位断言错误
  test.setTimeout(720_000)
  await openChapter(ORIGINAL_CONTENT)
  const dock = workspace.locator('.floating-assistant')
  if (!(await dock.isVisible().catch(() => false))) {
    await workspace.getByTitle('写作助手（绑定当前文件）').click()
  }

  // 会话洁净前置：R1/R2 的对话（含被中止的一轮）留在浮窗会话里时，真实模型更倾向「只回文本不调 write」
  // （改写指令已明确要求调用 write；单跑 R3 恒通过、串跑必挂）。清空当前文件对话 = 用户视角的干净重试。
  const clearBtn = dock.locator('.dock-btn[title="清空当前文件对话"]')
  if (await clearBtn.isEnabled().catch(() => false)) {
    await clearBtn.click()
    const confirmDialog = workspace.locator('.n-dialog').filter({ hasText: '清空对话' })
    if (await confirmDialog.isVisible().catch(() => false)) {
      await confirmDialog.getByRole('button', { name: '清空', exact: true }).click()
      await confirmDialog.waitFor({ state: 'hidden', timeout: 10_000 }).catch(() => undefined)
    }
  }

  // 前序用例可能残留选区：先经「清除」按钮清掉（同时覆盖清除交互）
  if (await dock.locator('.dock-selection').isVisible().catch(() => false)) {
    await dock.locator('.selection-btn', { hasText: '清除' }).click()
  }
  // 提交前置：确认无在途任务（互斥门只认 floating.hasActiveTask，不看面板消息状态）
  await expect(dock.locator('.dock-input .n-button--info-type')).toHaveCount(0, { timeout: 30_000 })
  await selectParagraph('他独自走在回家的路上')
  await expect(dock.locator('.dock-selection')).toBeVisible({ timeout: 5_000 })
  await expect(dock.locator('.selection-text')).toContainText('他独自走在回家的路上')

  // 提交选区改写并等落盘：指令已明确要求「调用 write 一次」，但真实模型偶发只回文本不调工具
  // （回执文本正确、就是没走写车道）——用户视角的重试就是重新选中段落后再点一次「润色」。
  // 发送被受理后宿主会清空当前选区，故每轮重试前必须重新选中第二段（不能直接复用上一轮选区）。
  const changeItem = dock.locator('.file-change-item').first()
  let written = false
  for (let round = 0; round < 3 && !written; round += 1) {
    // 互斥门只认 floating.hasActiveTask：上一轮未收口时提交会被拒，先等运行中按钮消失
    await expect(dock.locator('.dock-input .n-button--info-type')).toHaveCount(0, { timeout: 120_000 })
    if (!(await dock.locator('.dock-selection').isVisible().catch(() => false))) {
      await selectParagraph('他独自走在回家的路上')
      await expect(dock.locator('.dock-selection')).toBeVisible({ timeout: 5_000 })
      await expect(dock.locator('.selection-text')).toContainText('他独自走在回家的路上')
    }
    const polish = dock.locator('.selection-btn', { hasText: '润色' }).first()
    await expect(polish).toBeVisible({ timeout: 10_000 })
    await polish.click()
    written = await changeItem.waitFor({ state: 'visible', timeout: 240_000 }).then(() => true).catch(() => false)
  }
  // 写入一律直写：等文件变更卡出现即写入完成（浮窗不再让位给审阅面）
  await expect(changeItem).toBeVisible({ timeout: 30_000 })
  await expect(changeItem.locator('.file-change-path')).toHaveAttribute('title', `正文/${CHAPTER}.txt`)

  // 落盘核心不变量：文件不再等于原文，且首尾段原样保留（真实模型输出不确定，
  // 不强断言第二段的具体替换文案——模型可能仅微调措辞甚至近似原样返回）
  await expect.poll(async () => readFile(chapterPath(), 'utf-8'), { timeout: 15_000 }).not.toBe(ORIGINAL_CONTENT)
  const disk = await readFile(chapterPath(), 'utf-8')
  expect(disk).toContain('夜色像墨汁一样浸透了整条街道。')
  expect(disk).toContain('风轻轻吹过，带来了远处桂花的香气。')
  // 禁止整篇被替换文本片段覆盖（文件仍包含三段正文结构）
  expect(disk.split('\n').filter(line => line.trim()).length).toBeGreaterThanOrEqual(4)
  await expect(dock.locator('.error-hint')).toHaveCount(0)
  await expect(workspace.locator('.canvas-codemirror .cm-content')).toContainText('夜色像墨汁')
  await expect(dock.locator('.file-change-item').first()).toBeVisible({ timeout: 10_000 })
  await expect(dock.locator('.file-change-item').first().locator('.file-change-path')).toHaveAttribute('title', `正文/${CHAPTER}.txt`)
  // 收口：文件变更卡出现 ≠ 回合结束——不等任务真正收口，R4 的重写提交会撞 AI 互斥门
  // （floating.hasActiveTask 仍为真 → 对话框弹「AI 互斥」警告并留在原地，R4 曾因此假红）
  await waitFloatingSettled(dock)
})

test('R4: 文件树右键文章重写闭环——整篇重写落盘', async () => {
  // waitForWithRateLimitRetry 的 timeoutMs 是「总窗口」（含全部重试轮次），整篇重写在免费额度
  // 上常需 2–4 轮才拿到一次完整产出，200s 实测不够；推理模型整篇重写可达数分钟，用例级预算
  // 随之放宽到 900s，保证失败时得到可读的定位断言错误而非全局超时先触发
  test.setTimeout(900_000)
  await openChapter(ORIGINAL_CONTENT)
  const sidebar = workspace.locator('.workspace-sidebar')
  const chapterNode = sidebar.locator('.file-tree-node').filter({ hasText: CHAPTER }).first()
  await chapterNode.click({ button: 'right' })
  const menu = workspace.locator('.tree-context-menu')
  await expect(menu).toBeVisible()
  await menu.getByRole('menuitem', { name: '文章重写…' }).click()

  const dialog = workspace.getByRole('dialog', { name: '文章重写设置' })
  await expect(dialog).toBeVisible()
  await dialog.locator('.rewrite-card', { hasText: '简洁' }).click()
  await expect(dialog.locator('.rewrite-card', { hasText: '简洁' })).toHaveClass(/active/)
  await dialog.getByRole('button', { name: '开始重写' }).click()
  await expect(dialog).toBeHidden()
  // 浮窗登记任务（提交即打开）；指令摘要断言等写入完成后再做
  const dock = workspace.locator('.floating-assistant')
  await expect(dock).toBeVisible({ timeout: 5_000 })

  // 直写链路：等文件变更卡出现即写入完成（真实模型重写整篇耗时放宽；总窗口须小于 R4 用例级 900s 预算）
  // 限流兜底：整篇重写是长链路，跑到中途命中免费额度速率上限属常态，对失败回合有界重试；
  // 全程只撞限流则按环境问题跳过（waitForWithRateLimitRetry 终态裁决）
  await waitForWithRateLimitRetry(dock.locator('.file-change-item').first(), dock, { timeoutMs: 480_000, attempts: 6, intervalMs: 2_000 })
  await expect(dock).toBeVisible({ timeout: 5_000 })
  await expect(dock.locator('.dock-messages')).toContainText('请重写以下文章', { timeout: 10_000 })
  await expect(dock.locator('.dock-messages')).toContainText('风格：简洁有力')

  // 整篇重写：磁盘内容变化且不再等于原文（真实模型重写并无义务丢弃原首段句式，
  // 不再对编辑器文本做「不含原首段」的强断言，以磁盘变化事实为准）
  await expect.poll(async () => readFile(chapterPath(), 'utf-8'), { timeout: 15_000 }).not.toBe(ORIGINAL_CONTENT)
  const disk = await readFile(chapterPath(), 'utf-8')
  expect(disk.trim().length).toBeGreaterThan(0)
  await expect(workspace.locator('.canvas-codemirror .cm-content')).toContainText(disk.slice(0, 8), { timeout: 10_000 })
})
