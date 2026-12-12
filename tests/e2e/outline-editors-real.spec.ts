/**
 * 真实模型 E2E：三类大纲图的 AI 写入闭环验收（真实模型按新格式落盘 → 编辑器热刷新上画布）。
 *
 * 覆盖矩阵：
 * - RM-01 时间轴：让模型在 .tl 的 items 末尾追加一条锚定到既有「刻度」的事件（时间刻度视图模型）；
 * - RM-02 思维导图：让模型在指定节点下追加两个子节点（.mind 树结构）；
 * - RM-03 角色卡：让模型给角色卡补一条有向关系记录（章号锚点），关系图投影出新边；
 * - 三轮都以「磁盘文件解析 + 画布热刷新」双口径断言：模型产物既要合法，也要被编辑器正确消费。
 *
 * 车道：`npm run test:real -- test:e2e:real:outline` 使用环境注入的 provider 模型；
 * provider 不可达/限流时逐用例跳过，不把环境问题当缺陷（helpers/real-model.ts 的限流重试）。
 * 真实模型输出不确定：断言只钉结构与不变量（可解析、字段存在、画布可见），不钉全文。
 */
import { test, expect, type Locator, type Page } from '@playwright/test'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { closeElectronSession, launchElectronSession, type ElectronSession } from './helpers/electron-session'
import { createNovelViaUI, novelDir } from './helpers/workspace'
import { isRateLimitErrorText, probeRealModel, resolveRealModelTarget, type RealModelTarget } from '../helpers/model-preflight'
import { seedRealModelConfig } from './helpers/real-model'

// 三条场景各自独立（单条失败不阻断其余）；真实模型回合偶发限流由用例内重试与跳过兜底
test.describe.configure({ retries: 1 })
// 真实模型单轮可达数十秒、限流窗需分钟级重试：整组放宽到 15 分钟（大于 WAIT_OPTS 的 10 分钟窗口）
test.setTimeout(900_000)

/** 真实模型重试窗口：真实模型免费档有分钟级速率限制，20s 起步退避 + 6 次重试撑过限流窗；最多重发 3 次指令 */
const WAIT_OPTS = { timeoutMs: 240_000, attempts: 6, intervalMs: 20_000, sends: 3 }

const NOVEL = '大纲图真实模型验证'
const TL_REL = '资料库/主线.tl'
const MIND_REL = '资料库/结构.mind'
const DIR = '设计/角色设计'
const GRAPH_REL = `${DIR}/角色关系图.rel`
const LUCHEN_REL = `${DIR}/陆沉.md`
const SUWAN_REL = `${DIR}/苏晚.md`

const TL_CONTENT = JSON.stringify({
  version: 1,
  axis: 'time',
  marks: [
    { id: 'm1', label: '天启元年' },
    { id: 'm2', label: '天启三年' },
  ],
  items: [
    { id: 'e1', title: '旧事件', from: 'm1' },
  ],
}, null, 2) + '\n'

const MIND_CONTENT = JSON.stringify({
  version: 1,
  title: '根',
  children: [
    { title: '起', children: [] },
    { title: '承', children: [] },
  ],
}, null, 2) + '\n'

// 陆沉卡带空的 relations 列表：指令要求「在 relations: 列表末尾追加一项」——
// 夹具必须真有这个列表可追加，否则模型面对「向不存在的列表追加」只能自己新建键，
// 写法一漂移元数据块就不合法、关系图投影不出边（两个真实模型都在这里折过）。
const LUCHEN_CONTENT = ['---', 'id: lu-chen', 'name: 陆沉', 'role: 主角', 'relations: []', '---', '陆沉，主角。', ''].join('\n')
const SUWAN_CONTENT = ['---', 'id: su-wan', 'name: 苏晚', 'role: 女主', '---', '苏晚。', ''].join('\n')

let realModel: RealModelTarget | null = null
let session: ElectronSession
let page: Page
let cwd = ''

interface TimelineFile {
  axis: string
  marks: Array<{ id: string; label: string }>
  items: Array<{ id: string; title: string; from?: string; chapter?: number }>
}
interface MindFile {
  title: string
  children?: Array<{ title: string; children?: Array<{ title: string }> }>
}

async function readJson<T>(relPath: string): Promise<T> {
  return JSON.parse(await readFile(join(cwd, relPath), 'utf-8')) as T
}

async function readWorkspace(relPath: string): Promise<string> {
  return readFile(join(cwd, relPath), 'utf-8')
}

/** 等待范围（限流重试辅助要求 Locator，不接受 Page） */
function scope(): Locator {
  return page.locator('.workspace-shell')
}

/**
 * 驱动一次真实模型回合：等目标上画布（限流自动点重试），回合收口即返回；
 * 返回 'produced'（目标达成）/ 'settled'（回合结束但无产物）/ 'limited'（全程限流）。
 */
async function runTurn(target: Locator, label: string): Promise<'produced' | 'settled' | 'limited'> {
  const deadline = Date.now() + WAIT_OPTS.timeoutMs
  const failureTexts: string[] = []
  let retried = 0
  let sawRunning = false
  let lastAssistant = ''
  while (Date.now() < deadline) {
    if (await target.count() > 0) return 'produced'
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
    await page.waitForTimeout(2_000)
  }
  if (failureTexts.length > 0 && failureTexts.every(isRateLimitErrorText)) return 'limited'
  const probe = await probeRealModel()
  if (!probe.ready) return 'limited'
  console.log(`[real-model] ${label} 回合收口但未产出目标；助理回复：${lastAssistant.slice(0, 220)}`)
  return 'settled'
}

/**
 * 发指令并等待产物：真实模型回合偶发空产出/限流，
 * 回合收口未达成时重发同一指令（有界次数）——产品语义上等价于用户再催一次；
 * 全程限流按环境问题跳过。
 */
async function sendAndWait(prompt: string, target: Locator, label: string): Promise<void> {
  for (let attempt = 1; attempt <= WAIT_OPTS.sends; attempt += 1) {
    if (await target.count() > 0) return
    await sendChat(prompt)
    const outcome = await runTurn(target, `${label}#${attempt}`)
    if (outcome === 'produced') return
    if (outcome === 'limited') test.skip(true, `${label} 回合被限流/通道不可用，按环境问题跳过（第 ${attempt} 次）`)
  }
  throw new Error(`${label} 未达成：连续 ${WAIT_OPTS.sends} 次回合均未把产物写进画布（目标 ${await target.count()} 个匹配）`)
}

/** 在右侧对话面板发送指令（面板默认打开；工作空间窗口的通用代理持有 read/write） */
async function sendChat(prompt: string): Promise<void> {
  const panel = page.locator('.workspace-panel')
  const textarea = panel.locator('.chat-textarea textarea')
  await expect(textarea).toBeEnabled()
  await textarea.fill(prompt)
  await panel.locator('.send-btn').click()
}

/** 经目录树打开文件（树懒加载：目标不可见时逐级展开） */
async function openFromTree(relPath: string): Promise<void> {
  const section = relPath.startsWith('资料') ? '资料' : '设计'
  await page.locator('.section-btn').filter({ hasText: section }).click()
  const node = page.locator(`.file-tree-node[data-tree-path="${relPath}"]`)
  let current = relPath
  while (!(await node.isVisible().catch(() => false))) {
    const slash = current.lastIndexOf('/')
    if (slash < 0) break
    current = current.slice(0, slash)
    await page.locator(`.file-tree-node[data-tree-path="${current}"]`).click()
  }
  await node.click()
  // 底栏版本抽屉自动展开会挤压画布，统一收起
  const collapse = page.locator('.timeline-collapse')
  if ((await collapse.getAttribute('aria-expanded')) === 'true') await collapse.click()
}

test.beforeAll(async () => {
  realModel = await resolveRealModelTarget()
  console.log(`[real-model] 目标：${realModel ? `${realModel.lane}/${realModel.modelId}` : '(不可用)'}`)
  test.skip(!realModel, '未注入可用的 provider 模型目标（INKMIND_TEST_LLM_BASE_URL/_MODEL_ID）')

  session = await launchElectronSession('outline-editors-real')
  await createNovelViaUI(session.page, NOVEL)
  cwd = novelDir(session, NOVEL)
  await mkdir(join(cwd, '资料库'), { recursive: true })
  await mkdir(join(cwd, DIR), { recursive: true })
  await writeFile(join(cwd, TL_REL), TL_CONTENT, 'utf-8')
  await writeFile(join(cwd, MIND_REL), MIND_CONTENT, 'utf-8')
  await writeFile(join(cwd, GRAPH_REL), '{\n  "version": 1\n}\n', 'utf-8')
  // 铺 3 章正文：关系阶段的游标取「最后已用章号」，空书时游标恒 0，任何 since≥1 的关系
  // 都不会进入生效段（标签只会是「未定位」）。铺章让游标落在第 3 章，阶段语义才可测。
  await mkdir(join(cwd, '正文'), { recursive: true })
  for (const n of [1, 2, 3]) {
    await writeFile(join(cwd, '正文', `000${n}-第${n}章.txt`), `第${n}章\n\n　　正文。\n`, 'utf-8')
  }
  await writeFile(join(cwd, LUCHEN_REL), LUCHEN_CONTENT, 'utf-8')
  await writeFile(join(cwd, SUWAN_REL), SUWAN_CONTENT, 'utf-8')
  await seedRealModelConfig(session, realModel!)

  const opening = session.app.waitForEvent('window')
  await session.page.locator('.novel-card').filter({ hasText: NOVEL }).getByRole('button', { name: '打开' }).click()
  page = await opening
  await expect(page.locator('.workspace-shell')).toBeVisible()
  // 让文件树收编外部写入的种子文件（写入发生在窗口打开之前，watcher 未必补发）
  await page.locator('.workspace-sidebar').getByTitle('刷新').click().catch(() => undefined)
  const collapse = page.locator('.timeline-collapse')
  if ((await collapse.getAttribute('aria-expanded')) === 'true') await collapse.click()
})

test.afterAll(async () => {
  await closeElectronSession(session)
})

test.beforeEach(async () => {
  const probe = await probeRealModel()
  test.skip(!probe.ready, probe.reason)
})

test('RM-01 时间轴：模型追加锚定事件，画布热刷新出条目', async () => {
  await openFromTree(TL_REL)
  await expect(page.locator('.timeline-editor')).toBeVisible()
  await expect(page.locator('.tl-item').filter({ hasText: '旧事件' })).toBeVisible()
  const prompt = [
    '读取文件 资料库/主线.tl（时间轴 JSON），只在 items 数组末尾追加一条事件：',
    'id 用 "e9"、title 用 "探子回报"、from 用刻度「天启三年」对应的 id。',
    '其余内容（version、axis、marks、其它 items）与键名保持原样，整体仍是合法 JSON；写完直接保存。',
    '每次写入前重新读一遍文件再写；不要执行其它命令。',
  ].join('\n')
  // 画布热刷新出现新条目（限流自动重试；回合空产出时重发指令）
  await sendAndWait(prompt, page.locator('.tl-item').filter({ hasText: '探子回报' }), 'RM-01')
  // 磁盘口径：仍是合法时间轴 JSON、原条目保留、新事件锚定到「天启三年」
  const timeline = await readJson<TimelineFile>(TL_REL)
  expect(timeline.axis).toBe('time')
  expect(timeline.marks.map(mark => mark.label)).toEqual(expect.arrayContaining(['天启元年', '天启三年']))
  const appended = timeline.items.find(item => item.title === '探子回报')
  expect(appended, '模型产物缺少「探子回报」事件').toBeTruthy()
  const markId = timeline.marks.find(mark => mark.label === '天启三年')?.id
  expect(appended!.from).toBe(markId)
  expect(timeline.items.some(item => item.title === '旧事件')).toBe(true)
  // 画布上该事件落到「天启三年」那一格（横轴编年视图单格条目不挂锚点徽标，锚点看刻度尺）
  const targetSlot = timeline.marks.findIndex(mark => mark.label === '天启三年')
  await expect(page.locator('.tl-item').filter({ hasText: '探子回报' })).toHaveAttribute('data-start', String(targetSlot))
})

test('RM-02 思维导图：模型给指定节点加两个子节点，画布热刷新出节点', async () => {
  await openFromTree(MIND_REL)
  await expect(page.locator('.mindmap-editor')).toBeVisible()
  await expect(page.locator('g.markmap-node').filter({ has: page.locator('span.ink-mm-title', { hasText: /^起$/ }) })).toHaveCount(1)
  const prompt = [
    '读取文件 资料库/结构.mind（思维导图 JSON），在标题为「起」的节点下面追加两个子节点：「承一」和「承二」',
    '（放进该节点的 children 数组，每个子节点只需 title）。其余节点与字段保持原样，整体仍是合法 JSON；写完直接保存。',
    '每次写入前重新读一遍文件再写；不要执行其它命令。',
  ].join('\n')
  const titleOf = (title: string) => page.locator('g.markmap-node').filter({ has: page.locator('span.ink-mm-title', { hasText: new RegExp(`^${title}$`) }) })
  await sendAndWait(prompt, titleOf('承一'), 'RM-02')
  await expect(titleOf('承二')).toHaveCount(1)
  // 磁盘口径：结构合法、「起」节点下恰好两个新子节点、原节点保留
  const mind = await readJson<MindFile>(MIND_REL)
  expect(mind.title).toBe('根')
  const qi = mind.children?.find(node => node.title === '起')
  expect(qi, '模型产物缺少「起」节点').toBeTruthy()
  expect((qi?.children ?? []).map(child => child.title).sort()).toEqual(['承一', '承二'].sort())
  expect(mind.children?.some(node => node.title === '承')).toBe(true)
})

test('RM-03 角色卡：模型登记有向关系，关系图投影出新边', async () => {
  await openFromTree(GRAPH_REL)
  await expect(page.locator('.cgraph-editor')).toBeVisible()
  await expect.poll(() => page.locator('.cgraph-card').count(), { timeout: 10_000 }).toBe(2)
  await expect(page.locator('.vue-flow__edge')).toHaveCount(0)
  // 指令给的是**逐字的最终文件内容**（不要求模型自己推理 YAML 结构与缩进）：
  // 小模型在「向 relations 列表追加一项」这种增量指令上写法极易漂移（缩进/键序一错，
  // 元数据块就不合法、关系图投影不出边），测的就成了模型的 YAML 运气而非产品的登记与投影链路。
  const prompt = [
    '把文件 设计/角色设计/陆沉.md 的内容整体替换为下面这段（逐字照抄，含 --- 与缩进；只改这一个文件）：',
    '---',
    'id: lu-chen',
    'name: 陆沉',
    'role: 主角',
    'relations:',
    '  - to: su-wan',
    '    stages:',
    '      - since: 3',
    '        type: 师徒',
    '---',
    '陆沉，主角。',
    '写完直接保存；不要执行其它命令。',
  ].join('\n')
  // 画布热刷新出边（投影本身与阶段标签是两件事）：
  // ① 边出现 = 关系登记与投影链路通（等边元素，不等标签——标签按章节游标取阶段，
  //    游标默认落在「最后已用章号」，本书无正文即 0，since=3 的段此刻还没生效）；
  // ② 游标推到 3 之后，阶段生效，标签才显示关系类型「师徒」。
  await sendAndWait(prompt, page.locator('.vue-flow__edge'), 'RM-03')
  await expect(page.locator('.vue-flow__edge')).toHaveCount(1)
  // 关系阶段按章节游标取（游标 = 最后已用章号）：本书铺到第 3 章，since=3 的段此刻生效 → 标签「师徒」
  await expect(page.locator('.vue-flow__edge-text').filter({ hasText: '师徒' })).toHaveCount(1)
  // 磁盘口径：卡片元数据块可解析、关系记录含 to/type/since、原字段保留
  const content = await readWorkspace(LUCHEN_REL)
  expect(content).toContain('id: lu-chen')
  expect(content).toContain('name: 陆沉')
  expect(content).toContain('to: su-wan')
  expect(content).toContain('type: 师徒')
  expect(content).toMatch(/since:\s*3\b/)
  expect(content).toContain('陆沉，主角。')
  // 有向类型只写 from 侧：苏晚卡不被改写
  const suwan = await readWorkspace(SUWAN_REL)
  expect(suwan).not.toContain('师徒')
  // 边的来源卡面板：点边聚焦到该关系（结构化消费模型产物）
  await page.locator('.vue-flow__edge-textwrapper').first().click()
  await expect(page.locator('.cgraph-panel')).toBeVisible()
  await expect(page.locator('.cgraph-panel-title')).toHaveText('陆沉')
  await expect(page.locator('.cgraph-relation-target').first()).toContainText('苏晚')
})
