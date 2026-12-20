/**
 * 真实模型 E2E：正文创作代理写第一章并落盘的全链验收。
 *
 * 链路：切换「正文创作代理」→ 一轮指令写第一章（整章一次写成）→ 磁盘格式契约断言
 * （文件名 0001-文本.txt、第 1 行「第N章 标题」、第 2 行唯一空行、段落两个全角空格缩进、
 * 尾随换行、篇幅阈值）→ 目录树节点可见（写入触发树刷新）→ 版本历史含一次 AI 落盘快照。
 *
 * 车道：provider 注入（`npm run test:real -- test:e2e -- writer-chapter-real.spec.ts`）。
 * provider 不可达/限流时按环境问题跳过（helpers/real-model.ts
 * 的限流重试；真实模型输出不确定，断言只钉宿主装配契约与结构不变量，不钉全文）。
 */
import { test, expect, type Locator, type Page } from '@playwright/test'
import { readFile, readdir } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { closeElectronSession, launchElectronSession, type ElectronSession } from './helpers/electron-session'
import { createNovelViaUI, novelDir } from './helpers/workspace'
import { isRateLimitErrorText, probeRealModel, resolveRealModelTarget, type RealModelTarget } from '../helpers/model-preflight'
import { seedRealModelConfig } from './helpers/real-model'
import { dismissAgentSwitchConfirm } from './helpers/agent-switch-confirm'
import { readFactoryAgentLabels, type FactoryAgentLabels } from './fixtures/factory-json'

// 真实模型回合偶发限流/空产出：单条用例内自带重发与跳过兜底，重试一次兜住会话级抖动
test.describe.configure({ retries: 1 })
test.setTimeout(900_000)

/** 回合等待：单轮可达数十秒、限流窗需分钟级重试（与 outline-editors-real 同款预算） */
const WAIT_OPTS = { timeoutMs: 240_000, attempts: 6, intervalMs: 20_000, sends: 2 }

const NOVEL = '正文代理真实模型验证'
const CHAPTER_DIR = '正文'
/** 指令里钉死的章节文件名（宿主装配后的磁盘验收面） */
const CHAPTER_FILE = '0001-开端.txt'

let realModel: RealModelTarget | null = null
let session: ElectronSession
let page: Page
let cwd = ''
let AGENT: FactoryAgentLabels

/** 章节文件绝对路径（不存在返回 null） */
async function chapterPath(): Promise<string | null> {
  const dir = join(cwd, CHAPTER_DIR)
  const entries = await readdir(dir).catch(() => [] as string[])
  const hit = entries.find(name => /^0001-.*\.txt$/.test(name))
  return hit ? join(dir, hit) : null
}

/** 读已落盘且像完整一章的内容（写入是整章一次过闸；太短视为未完成态继续等） */
async function readCompleteChapter(): Promise<string | null> {
  const file = await chapterPath()
  if (!file) return null
  const content = await readFile(file, 'utf-8').catch(() => '')
  return content.length >= 100 ? content : null
}

/** 在右侧对话面板发送指令 */
async function sendChat(prompt: string): Promise<void> {
  const panel = page.locator('.workspace-panel')
  const textarea = panel.locator('.chat-textarea textarea')
  await expect(textarea).toBeEnabled()
  await textarea.fill(prompt)
  await panel.locator('.send-btn').click()
}

/** 问答卡择首选作答（与 real-chat-panel 同款；模型可随时经卡片征询，作答后本轮继续） */
async function answerQuestionCard(card: Locator): Promise<void> {
  for (let round = 0; round < 12; round += 1) {
    if (await card.count() === 0) return
    const item = card.locator('.qcard-item').first()
    const option = item.locator('.qcard-option').first()
    if (await option.count()) {
      const input = option.locator('input')
      for (let attempt = 0; attempt < 3; attempt++) {
        if (await input.isChecked().catch(() => false)) break
        const clicked = await option.click({ timeout: 3_000 }).then(() => true).catch(() => false)
        if (clicked && await input.isChecked().catch(() => false)) break
      }
    } else {
      await item.locator('.qcard-field-input').fill('按推荐方案执行')
    }
    const submit = card.locator('[data-testid="question-submit"]')
    if (await submit.isEnabled().catch(() => false)) {
      await submit.click({ timeout: 10_000 }).catch(() => undefined)
      await expect(card).toHaveCount(0, { timeout: 30_000 }).catch(() => undefined)
    }
  }
}

/**
 * 驱动一轮写正文：等章节落盘（限流自动点重试、问答卡自动作答），
 * 返回 'produced'（磁盘出现完整章节）/ 'settled'（回合收口但无产物）/ 'limited'（全程限流）。
 */
async function runTurn(label: string): Promise<'produced' | 'settled' | 'limited'> {
  const deadline = Date.now() + WAIT_OPTS.timeoutMs
  const failureTexts: string[] = []
  let retried = 0
  let sawRunning = false
  let lastAssistant = ''
  while (Date.now() < deadline) {
    if (await readCompleteChapter()) return 'produced'
    const card = page.locator('[data-testid="question-card"]')
    if (await card.count() > 0) {
      await answerQuestionCard(card)
      continue
    }
    const hint = page.locator('.error-hint').last()
    if (await hint.count() > 0) {
      const text = (await hint.textContent().catch(() => '')) ?? ''
      failureTexts.push(text)
      if (retried >= WAIT_OPTS.attempts) break
      retried += 1
      console.log(`[real-model] ${label} 回合失败提示，第 ${retried} 次重试：${text.slice(0, 160)}`)
      await hint.locator('.retry-btn').first().click({ timeout: 10_000 }).catch(() => undefined)
      await hint.waitFor({ state: 'detached', timeout: 60_000 }).catch(() => undefined)
      continue
    }
    const running = (await page.locator('.abort-btn').count()) > 0
    if (running) {
      sawRunning = true
    } else if (sawRunning) {
      lastAssistant = await page.locator('.chat-message.assistant').last().innerText().catch(() => '')
      break
    }
    await page.waitForTimeout(WAIT_OPTS.intervalMs)
  }
  if (failureTexts.length > 0 && failureTexts.every(isRateLimitErrorText)) return 'limited'
  const probe = await probeRealModel()
  if (!probe.ready) return 'limited'
  console.log(`[real-model] ${label} 回合收口但未产出正文；助理回复：${lastAssistant.slice(0, 220)}`)
  return 'settled'
}

/** 发指令并等章节落盘：回合空产出时重发同一指令（有界次数）；全程限流按环境问题跳过 */
async function sendAndWait(prompt: string): Promise<void> {
  for (let attempt = 1; attempt <= WAIT_OPTS.sends; attempt += 1) {
    if (await readCompleteChapter()) return
    await sendChat(prompt)
    const outcome = await runTurn(`写正文#${attempt}`)
    if (outcome === 'produced') return
    if (outcome === 'limited') test.skip(true, `写正文回合被限流/通道不可用，按环境问题跳过（第 ${attempt} 次）`)
  }
  throw new Error(`正文未落盘：连续 ${WAIT_OPTS.sends} 次回合均未产出 ${CHAPTER_FILE}（磁盘上没有完整章节）`)
}

/** 产物已出现后等待本轮收口（有界、尽力而为）：后续断言读稳定态而非流式中途 */
async function waitForTurnSettleBestEffort(timeoutMs = 90_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if ((await page.locator('.abort-btn').count()) === 0) return
    const card = page.locator('[data-testid="question-card"]')
    if (await card.count() > 0) {
      await answerQuestionCard(card)
      continue
    }
    await page.waitForTimeout(1_000)
  }
}

/** 打开代理下拉并选择指定代理（虚拟滚动步进 + 切换二次确认；与 real-chat-panel 同款） */
async function selectAgent(agentLabel: string): Promise<void> {
  const select = page.locator('.workspace-panel.open .agent-select')
  const option = page.locator('.n-base-select-option').filter({ hasText: agentLabel }).first()
  for (let attempt = 0; attempt < 3; attempt++) {
    await select.click()
    await page.waitForTimeout(300)
    await page.evaluate(() => {
      const el = document.querySelector('.n-base-select-menu .v-vl') as HTMLElement | null
      if (el) el.scrollTop = 0
    })
    await page.waitForTimeout(120)
    for (let step = 0; step < 16; step++) {
      if (await option.isVisible().catch(() => false)) break
      const scrolled = await page.evaluate(() => {
        const menu = document.querySelector('.n-base-select-menu')
        if (!menu) return false
        const el = (menu.querySelector('.v-vl') ?? menu) as HTMLElement
        if (el.scrollHeight <= el.clientHeight) return false
        const before = el.scrollTop
        el.scrollBy(0, 100)
        return el.scrollTop !== before
      })
      if (!scrolled) break
      await page.waitForTimeout(120)
    }
    if (await option.isVisible().catch(() => false)) {
      if (await option.click({ timeout: 5_000 }).then(() => true).catch(() => false)) {
        await dismissAgentSwitchConfirm(page, 4_000)
        if (await page.locator('.n-dialog').filter({ hasText: '切换代理' }).isVisible().catch(() => false)) {
          await dismissAgentSwitchConfirm(page, 4_000)
        }
        return
      }
    }
    await page.keyboard.press('Escape')
    await page.waitForTimeout(200)
  }
  throw new Error(`代理下拉中未找到选项「${agentLabel}」（虚拟滚动 16 步 × 3 轮未命中）`)
}

test.beforeAll(async () => {
  AGENT = await readFactoryAgentLabels()
  realModel = await resolveRealModelTarget()
  console.log(`[real-model] 目标：${realModel ? `${realModel.lane}/${realModel.modelId}` : '(不可用)'}`)
  test.skip(!realModel, '未注入可用的 provider 模型目标（INKMIND_TEST_LLM_BASE_URL/_MODEL_ID）')

  session = await launchElectronSession('writer-chapter-real')
  await createNovelViaUI(session.page, NOVEL)
  cwd = novelDir(session, NOVEL)
  // 非 general 代理缺绑定会直接报「未绑定模型」：正文代理必须显式绑定
  await seedRealModelConfig(session, realModel!, { agentIds: ['novel-general', 'novel-writer'] })

  const opening = session.app.waitForEvent('window')
  await session.page.locator('.novel-card').filter({ hasText: NOVEL }).getByRole('button', { name: '打开' }).click()
  page = await opening
  await expect(page.locator('.workspace-shell')).toBeVisible()
})

test.afterAll(async () => {
  await closeElectronSession(session)
})

test.beforeEach(async () => {
  const probe = await probeRealModel()
  test.skip(!probe.ready, probe.reason)
})

test('WR-01 正文创作代理一次写成第一章：格式契约 + 树节点 + 版本快照', async () => {
  // 1) 切到正文创作代理（清空对话后新建会话从零开始）
  await selectAgent(AGENT['novel-writer'])
  await expect.poll(async () => ((await page.locator('.workspace-panel.open .agent-select').textContent()) ?? '').includes(AGENT['novel-writer']), { timeout: 30_000, intervals: [1_000] }).toBe(true)

  // 2) 一轮指令写整章（宿主装配标题行与缩进，模型只写标题本身与正文段落）
  const prompt = [
    `请为本书写第一章正文，整章一次写成、用章节写入工具直接落盘（不要分段追加、不要问我确认）：`,
    `- 章节文件：${CHAPTER_DIR}/${CHAPTER_FILE}；标题「开端」，正文第 1 行只写标题本身。`,
    `- 正文写 600 到 900 字：都市悬疑开场——主角林默在旧书店收到一封没有寄件人的信。`,
    `- 以对白与动作推进，分 6 段以上；不要输出任何说明文字，不要执行其它命令。`,
  ].join('\n')
  await sendAndWait(prompt)
  await waitForTurnSettleBestEffort()

  // 3) 磁盘格式契约：宿主装配口径（标题行 / 第 2 行唯一空行 / 段落两个全角空格缩进 / 尾随换行）
  const file = await chapterPath()
  expect(file, `${CHAPTER_DIR}/ 下应出现 0001-*.txt`).toBeTruthy()
  const content = await readFile(file!, 'utf-8')
  const lines = content.split('\n')
  expect(lines[0]).toBe('第1章 开端')
  expect(lines[1]).toBe('')
  expect(content.endsWith('\n')).toBe(true)
  const paragraphs = lines.slice(2).filter(line => line.trim() !== '')
  expect(paragraphs.length, '正文应分成多段').toBeGreaterThanOrEqual(3)
  for (const paragraph of paragraphs) {
    expect(paragraph.startsWith('　　'), `段落应以两个全角空格缩进：${paragraph.slice(0, 20)}`).toBe(true)
  }
  const visibleChars = content.replace(/\s/g, '').length
  expect(visibleChars, '本章篇幅过短（模型可能没写完整）').toBeGreaterThanOrEqual(400)

  // 4) 目录树：写入触发树刷新，新章节点可见（节点已可见时不动分组，避免点成收起）
  const node = page.locator(`.file-tree-node[data-tree-path="${CHAPTER_DIR}/${basename(file!)}"]`)
  if (!(await node.isVisible().catch(() => false))) {
    await page.locator('.section-btn').filter({ hasText: CHAPTER_DIR }).click()
  }
  await expect(node).toBeVisible({ timeout: 30_000 })

  // 5) 版本历史：章节事务落盘带一次来源为 ai 的快照（撤销安全网的取证面）。
  //    版本索引存工作区相对 posix 路径（version-repository 的 requireVersionPath 归一化），不是绝对路径
  const relPath = `${CHAPTER_DIR}/${basename(file!)}`
  const versions = await page.evaluate(async () => {
    const bridge = window as unknown as { inkmind: { agent: { listVersions: (data?: { filePath?: string }) => Promise<{ items: Array<{ filePath: string; source: string }> }> } } }
    return bridge.inkmind.agent.listVersions()
  })
  expect(versions.items.some(item => item.filePath === relPath && item.source === 'ai'), '缺少该章节的 AI 落盘版本快照').toBe(true)
})
