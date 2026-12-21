/**
 * 真实 Electron + 真实模型 E2E：封面提示词 → 封面图生成全链路。
 *
 * 覆盖用户视角的完整封面工作流（一条会话内串行推进）：
 *   T1 封面提示词：切到封面提示词代理 → 真实模型按 build-cover 技能产出封面提示词文件
 *      （设计/封面设计/封面提示词.md，正文只有一个提示词：无标记块、无标题行、无分节小标题）
 *      —— 断言读磁盘，不依赖模型文案措辞
 *   T2 代理出图：同一代理按技能出图步骤调用 generate_image → 聊天内出现图片结果卡，
 *      封面 PNG 落 设计/封面设计/（工具路径 source='tool'）
 *   T3 面板出图：树打开封面提示词文件 → 该文件右上角「生成封面图」→ 提示词预填=文件全文
 *      → 生成 → 结果缩略图与模型行 → 「在编辑区打开」→ 图片标签渲染真图（naturalWidth>0）
 *      → 磁盘新增 PNG（面板路径 source='panel'）
 *   T4 入口可见性：封面提示词文件右上角有入口；封面目录外的 md、正文 txt、同目录封面图片
 *      与文件树右键菜单（任意文件）均无入口
 *   T5 全程无渲染进程报错
 *
 * 模型配置：文本与图像模型均走用户自备的真实服务，端点/凭据经环境变量注入（仓内不留明文）：
 *   INKMIND_COVER_TEST_BASE_URL / INKMIND_COVER_TEST_API_KEY / INKMIND_COVER_TEST_MODEL，
 *   INKMIND_COVER_TEST_TEXT_MODEL（缺省取同端点的对话模型）。缺任一必填项整组 skip。
 * 供应商与凭据一律经设置 IPC 落盘（真实主进程 safeStorage 加密），不走测试侧拼密文。
 */
import { readdirSync, readFileSync, existsSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test, expect, type Page, type Locator } from '@playwright/test'
import { launchElectronSession, closeElectronSession, type ElectronSession } from './helpers/electron-session'
import { createNovelViaUI, novelDir } from './helpers/workspace'
import { readFactoryJson } from './fixtures/factory-json'
import { dismissAgentSwitchConfirm } from './helpers/agent-switch-confirm'

/** 封面代理显示名取出厂真源（agents.labels['novel-publish']）：显示名随需求演进（曾叫「封面提示词代理」），
 *  手抄副本会在改名后假红——与 think 标签夹具同一纪律。 */
const COVER_AGENT_LABEL = (await readFactoryJson<{ agents: { labels: Record<string, string> } }>('constants.json')).agents.labels['novel-publish']

// ── 真实服务配置（环境变量注入，缺任一即整组 skip） ──
const BASE_URL = (process.env.INKMIND_COVER_TEST_BASE_URL ?? '').trim()
const API_KEY = (process.env.INKMIND_COVER_TEST_API_KEY ?? '').trim()
const IMAGE_MODEL = (process.env.INKMIND_COVER_TEST_MODEL ?? '').trim()
// 驱动封面代理的对话模型：同端点同凭据的 OpenAI 兼容对话模型（可经环境变量覆盖）
const TEXT_MODEL = (process.env.INKMIND_COVER_TEST_TEXT_MODEL ?? '').trim() || 'agnes-2.5-flash'
const configured = Boolean(BASE_URL && API_KEY && IMAGE_MODEL)

const NOVEL_NAME = '星海拾荒人'
const NOVEL_AUTHOR = '墨客'
const COVER_DIR = '设计/封面设计'
const FINAL_PROMPT_OPEN = '<FINAL_PROMPT>'
const FINAL_PROMPT_CLOSE = '</FINAL_PROMPT>'

let session: ElectronSession
let list: Page
let workspace: Page
let novelRoot = ''
/** 封面提示词文件相对路径（封面设计目录下的固定文件名，与 build-cover 技能产出一致） */
const designRelPath = `${COVER_DIR}/封面提示词.md`
/** T1 产出的提示词文件正文（T3 断言面板预填与文件全文一致） */
let designPromptText = ''

function panel(): Locator {
  return workspace.locator('.workspace-panel.open')
}

/** 轮询等待一轮对话收敛：发送按钮恢复（含错误态即视为结束）
 *  answerQuestions=false 时不代答问答卡（调用方要断言/作答选型卡时用） */
async function waitForTurnSettled(timeoutMs: number, answerQuestions = true): Promise<boolean> {
  await expect(workspace.locator('.abort-btn')).toBeVisible({ timeout: 15_000 }).catch(() => undefined)
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const card = workspace.locator('[data-testid="question-card"]')
    if (await card.count() > 0) {
      if (!answerQuestions) {
        await workspace.waitForTimeout(500)
        continue
      }
      // 真实模型可能就风格取向提问：择首选作答推进回合（等价用户点选）
      await answerQuestionCard(card)
      continue
    }
    if (await panel().locator('.abort-btn').count() === 0) return true
    if (Date.now() > deadline) return false
    await workspace.waitForTimeout(1_000)
  }
}

/** 作答问答卡：逐题（.qcard-item）挑首个选项点选（题内已有默认选中则不再改），提交后出队即受理。
 *  选项是 .qcard-option（.qcard-item 是「问题」粒度，两者不可混用） */
async function answerQuestionCard(card: Locator) {
  for (let round = 0; round < 12; round += 1) {
    if (await card.count() === 0) return
    const item = card.locator('.qcard-item').first()
    const option = item.locator('.qcard-option').first()
    if (await option.count()) {
      const input = option.locator('input')
      if (!(await input.isChecked().catch(() => false))) await option.click()
    } else {
      await item.locator('.qcard-field-input').fill('按推荐方案执行')
    }
    const submit = card.locator('[data-testid="question-submit"]')
    if (await submit.isEnabled().catch(() => false)) {
      await submit.click()
      await expect(card).toHaveCount(0, { timeout: 30_000 }).catch(() => undefined)
    }
  }
}

/**
 * 发一轮对话并等收敛。真实模型在产物落盘后可能继续空转（重复探查空目录），
 * 收敛超时按用户中止处理：中止后由各用例的产物断言裁决成败，回合是否自然收口不作门禁。
 */
async function sendChat(text: string, settleTimeoutMs = 150_000) {
  await panel().locator('.chat-textarea textarea').fill(text)
  await panel().locator('.send-btn').click()
  if (await waitForTurnSettled(settleTimeoutMs)) return
  const tail = ((await workspace.locator('.chat-message').last().textContent()) ?? '').trim()
  console.log(`[cover-e2e] 回合未在 ${settleTimeoutMs}ms 内自然收场，按用户中止处理：${tail.slice(-200)}`)
  const abort = panel().locator('.abort-btn')
  if (await abort.count() === 0) throw new Error(`回合未收场且无中止按钮：${tail.slice(-200)}`)
  await abort.click()
  await expect(panel().locator('.abort-btn')).toHaveCount(0, { timeout: 60_000 })
  const last = workspace.locator('.chat-message').last()
  if (await last.locator('.error-hint').count()) {
    throw new Error(`对话回合以错误收场：${(await last.locator('.error-hint').first().textContent()) ?? ''}`)
  }
}

/** 打开代理下拉并选择指定代理（虚拟滚动 + 焦点残留坑处理同 real-chat-panel.spec.ts） */
async function selectAgent(agentLabel: string) {
  const select = panel().locator('.agent-select')
  const option = workspace.locator('.n-base-select-option').filter({ hasText: agentLabel }).first()
  for (let attempt = 0; attempt < 3; attempt++) {
    await select.click()
    await workspace.waitForTimeout(300)
    for (let step = 0; step < 16; step++) {
      if (await option.isVisible().catch(() => false)) break
      const scrolled = await workspace.evaluate(() => {
        const menu = document.querySelector('.n-base-select-menu')
        if (!menu) return false
        const el = (menu.querySelector('.v-vl') ?? menu) as HTMLElement
        if (el.scrollHeight <= el.clientHeight) return false
        const before = el.scrollTop
        el.scrollBy(0, 100)
        return el.scrollTop !== before
      })
      if (!scrolled) break
      await workspace.waitForTimeout(120)
    }
    if (await option.isVisible().catch(() => false)) {
      if (await option.click({ timeout: 5_000 }).then(() => true).catch(() => false)) {
        await dismissAgentSwitchConfirm(workspace)
        return
      }
    }
    await workspace.keyboard.press('Escape')
    await workspace.waitForTimeout(200)
  }
  throw new Error(`代理下拉中未找到选项「${agentLabel}」`)
}

/** 树导航并点击文件节点（data-tree-path 契约）。
 *  走目录树过滤框而非逐级点开：过滤命中会自动展开沿途目录（useTreeSearch 展开回写），
 *  且不与工作空间监听触发的整树刷新赛跑（刷新会把手动展开态重置为折叠）。 */
async function openFromTree(relPath: string) {
  const name = relPath.split('/').pop()!
  const search = workspace.locator('.sidebar-search input')
  await search.fill(name)
  const leaf = workspace.locator(`.file-tree-node[data-tree-path="${relPath}"]`)
  await expect(leaf).toBeVisible({ timeout: 20_000 })
  await leaf.click()
  await search.fill('')
}

/** 小说工作空间内封面目录的 PNG 清单（按文件名排序，供前后对比与产物断言） */
function coverFiles(): string[] {
  const dir = join(novelRoot, ...COVER_DIR.split('/'))
  if (!existsSync(dir)) return []
  return readdirSync(dir).filter(name => name.toLowerCase().endsWith('.png')).sort()
}

function coverAbsPath(name: string): string {
  return join(novelRoot, ...COVER_DIR.split('/'), name)
}

/** PNG 头解析：签名 + IHDR 宽高（真实产物断言，UI 已能渲染仍需钉住字节真实身份） */
function readPngHeader(bytes: Buffer): { width: number; height: number } {
  expect([...bytes.subarray(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) }
}

test.describe.configure({ mode: 'serial', timeout: 300_000 })

test.beforeAll(async () => {
  test.skip(!configured, '未配置真实图像/文本服务（INKMIND_COVER_TEST_BASE_URL / _API_KEY / _MODEL）')
  session = await launchElectronSession('cover-image')
  list = session.page
  await createNovelViaUI(list, NOVEL_NAME, { author: NOVEL_AUTHOR })
  const opened = session.app.waitForEvent('window')
  await list.locator('.novel-card').filter({ hasText: NOVEL_NAME }).first().click()
  workspace = await opened
  await expect(workspace.locator('.workspace-shell')).toBeVisible({ timeout: 20_000 })
  novelRoot = novelDir({ workspaceRoot: session.workspaceRoot, configFile: session.configFile }, NOVEL_NAME)

  // 供应商与凭据经设置 IPC 落盘：真实主进程 safeStorage 加密（测试侧不拼密文）
  const provider = await workspace.evaluate(async ({ baseUrl, apiKey, textModel, imageModel }) => {
    const saved = await window.inkmind.settings.providerSave({ name: '真实测试对话服务', apiKey, baseUrl, api: 'openai-completions' })
    if (!saved.success) throw new Error(`对话供应商保存失败：${saved.id}`)
    const models = await window.inkmind.settings.modelSave({
      providerId: saved.id,
      models: [{ id: textModel, providerId: saved.id, label: textModel }]
    })
    if (!models.success) throw new Error('对话模型条目保存失败')
    const binding = await window.inkmind.settings.bindingSave({
      defaultModelId: `${saved.id}:${textModel}`,
      bindings: [{ agentId: 'novel-publish', agentName: '发版与封面代理', modelId: `${saved.id}:${textModel}` }]
    })
    if (!binding.success) throw new Error('封面代理模型绑定保存失败')
    const image = await window.inkmind.image.providerSave({
      name: '真实测试图像服务',
      api: 'openai-images',
      baseUrl,
      apiKey,
      models: [{ id: imageModel, label: imageModel }]
    })
    if (!image.success) throw new Error(`图像供应商保存失败：${image.reason}`)
    const test = await window.inkmind.image.test({ id: image.id })
    if (!test.success) throw new Error(`图像服务连接测试失败：${test.reason}`)
    const def = await window.inkmind.image.saveDefault({ modelId: `${image.id}:${imageModel}` })
    if (!def.success) throw new Error('默认图像模型保存失败')
    return { textProviderId: saved.id, imageProviderId: image.id, discovered: test.models.length }
  }, { baseUrl: BASE_URL, apiKey: API_KEY, textModel: TEXT_MODEL, imageModel: IMAGE_MODEL })
  console.log(`[cover-e2e] 供应商就绪：对话 ${provider.textProviderId} / 图像 ${provider.imageProviderId}（目录发现 ${provider.discovered} 个模型）`)

  if (await workspace.locator('.workspace-panel.open').count() === 0) {
    await workspace.getByRole('button', { name: 'AI 助手' }).click()
  }
  await expect(workspace.locator('.workspace-panel.open')).toBeVisible({ timeout: 10_000 })
  await selectAgent(COVER_AGENT_LABEL)
  await expect(panel().locator('.agent-select')).toContainText(COVER_AGENT_LABEL)
})

test.afterAll(async () => {
  await closeElectronSession(session)
})

test('T1 封面方案与定稿：代理给 3 个方案 → 问答卡选型 → 产出只含一个提示词的封面提示词文件', async () => {
  // 第一轮：只出方案并用问答卡让用户选（不落文件、不出图）——与技能流程第 2/3 步一致
  await panel().locator('.chat-textarea textarea').fill([
    '请为本书设计封面，按流程先给 3 个封面设计方案供我挑选。设定：星际废土少年拾荒者携带发光星图。',
    '本轮只出方案并让我选，不要写文件、不要调用出图工具、不要读取任何目录。'
  ].join('\n'))
  await panel().locator('.send-btn').click()

  // 问答卡出现 = 方案选型机制生效；选项（.qcard-option）即 3 个方案，选一项推进
  const card = workspace.locator('[data-testid="question-card"]')
  await expect(card).toBeVisible({ timeout: 180_000 })
  await expect(card.locator('.qcard-option')).toHaveCount(3, { timeout: 30_000 })
  await answerQuestionCard(card)
  expect(await waitForTurnSettled(120_000), '选定方案后回合未收口').toBe(true)

  // 第二轮：把选定方案扩写成完整提示词落文件（正文只有这一个提示词）
  await sendChat([
    '就按我选定的方案继续：把该方案扩写成完整提示词，写入封面提示词文件。',
    `文件路径 ${COVER_DIR}/封面提示词.md，文件正文只有一个提示词：不要写标题行、不要分节、不要加说明或备选变体。`,
    '我没说过比例，用 3:4 竖版，提示词里写明「3:4 竖版构图」。',
    '文字排布要写明：书名落在焦点区域，作者行「作者名著」落在书名正下方、字号明显更小。',
    '本轮到写文件为止，写完即停：不要调用出图工具。'
  ].join('\n'), 180_000)

  // 产物断言读磁盘（模型文案措辞不参与判定）：正文即提示词——无标记块、无 Markdown 标题行、无分节小标题
  const absPath = join(novelRoot, ...designRelPath.split('/'))
  await expect.poll(() => existsSync(absPath), { timeout: 30_000, intervals: [1_000] }).toBe(true)
  const promptText = readFileSync(absPath, 'utf-8').trim()
  expect(promptText.length).toBeGreaterThan(20)
  expect(promptText).not.toContain(FINAL_PROMPT_OPEN)
  expect(promptText).not.toContain(FINAL_PROMPT_CLOSE)
  // 标题行（# 开头）与分节小标题（主体：/构图：独占行）即「额外描述」的形态
  expect(promptText.split(/\r?\n/).some(line => /^#{1,6}\s/.test(line))).toBe(false)
  expect(promptText.split(/\r?\n/).some(line => /^(主体|构图|氛围|风格|文字渲染|负面约束)\s*[:：]\s*$/.test(line))).toBe(false)
  designPromptText = promptText

  // 文件树同步出现该文件（工作空间监听推送；过滤框命中自动展开沿途目录）
  await openFromTree(designRelPath)
})

test('T2 代理出图：封面代理调用 generate_image，聊天内出现图片卡且封面落盘', async () => {
  const before = coverFiles()
  await sendChat([
    '现在按封面提示词文件出图：调用 generate_image 工具，',
    'prompt 用该文件的全文（文件正文就是提示词）；',
    '不要传 title 与 author（服务端会按小说记录补齐书名与作者名）；只生成 1 张。',
    '调用完成后直接回复「已生成」，不要读写其它文件。'
  ].join('\n'), 240_000)

  // 工具结果卡：缩略图渲染出真图（base64 通道读的是刚落盘的 PNG）
  const card = workspace.locator('.image-result-card').last()
  await expect(card).toBeVisible({ timeout: 30_000 })
  await expect(card.locator('img')).toBeVisible({ timeout: 30_000 })
  await expect.poll(async () => card.locator('img').first().evaluate(img => (img as HTMLImageElement).naturalWidth), { timeout: 30_000 }).toBeGreaterThan(0)

  // 磁盘产物：新增一张 PNG，签名可读、竖版、比例命中配置白名单某一档
  // （代理路径的 size 由模型在白名单内自选，比例不锁死到某一档；面板路径的默认 2:3 由 T3 钉住）
  await expect.poll(() => coverFiles().length, { timeout: 60_000, intervals: [1_000] }).toBe(before.length + 1)
  const produced = coverFiles().find(name => !before.includes(name))!
  const bytes = readFileSync(coverAbsPath(produced))
  const { width, height } = readPngHeader(bytes)
  expect(bytes.byteLength).toBeGreaterThan(64 * 1024)
  expect(height).toBeGreaterThan(width)
  const presets = (await readFactoryJson<{ imageGeneration: { sizePresets: string[] } }>('constants.json')).imageGeneration.sizePresets
  const matched = presets.some(preset => {
    const [w, h] = preset.split('x').map(Number)
    return width * h === height * w
  })
  expect(matched, `画面比例 ${width}x${height} 未命中尺寸白名单 ${presets.join('、')}`).toBe(true)
  console.log(`[cover-e2e] 代理出图：${produced}（${width}x${height}）`)
})

test('T3 面板出图：封面提示词文件右上角入口 → 提示词预填=全文 → 生成 → 编辑区图片标签渲染', async () => {
  const before = coverFiles()
  // 文件树打开封面提示词文件（入口按钮只在此类文件上出现）
  await openFromTree(designRelPath)
  await expect(workspace.locator('.file-tab.active')).toContainText('封面提示词.md')
  await workspace.locator('button[aria-label="生成封面图"]').click()
  const dialog = workspace.locator('[role="dialog"]').filter({ hasText: '生成封面图' }).first()
  await expect(dialog).toBeVisible({ timeout: 15_000 })

  // 预填口径：提示词文件全文（正文即提示词）
  const promptValue = (await dialog.locator('.cover-body textarea').first().inputValue()).trim()
  expect(promptValue.length).toBeGreaterThan(20)
  expect(promptValue).toBe(designPromptText)
  // 书名/作者名按小说记录预填（封面文字渲染约束的输入）；定位按字段标签，避开张数输入框
  await expect(dialog.locator('.cover-field').filter({ hasText: '书名' }).locator('input')).toHaveValue(NOVEL_NAME)
  await expect(dialog.locator('.cover-field').filter({ hasText: '作者名' }).locator('input')).toHaveValue(NOVEL_AUTHOR)

  await dialog.getByRole('button', { name: '生成', exact: true }).click()
  // 结果视图：缩略图 + 模型回显（模型行证明真实调用了配置的图像模型）
  await expect(dialog.locator('.cover-result-grid img')).toBeVisible({ timeout: 180_000 })
  await expect(dialog.locator('.cover-result-model')).toContainText(IMAGE_MODEL)

  const fileName = (await dialog.locator('.cover-result-name').first().textContent())?.trim() ?? ''
  expect(fileName.endsWith('.png')).toBe(true)
  await expect.poll(() => coverFiles().includes(fileName), { timeout: 30_000, intervals: [500] }).toBe(true)
  const bytes = readFileSync(coverAbsPath(fileName))
  const { width, height } = readPngHeader(bytes)
  // 面板路径尺寸恒为出厂默认（比例默认值），比例从常量读、断言不写死数值
  const [defaultW, defaultH] = (await readFactoryJson<{ imageGeneration: { defaultSize: string } }>('constants.json')).imageGeneration.defaultSize.split('x').map(Number)
  expect(width * defaultH).toBe(height * defaultW)
  expect(coverFiles().length).toBe(before.length + 1)

  // 「在编辑区打开」：图片标签渲染真图（不是占位/错误态）
  await dialog.getByRole('button', { name: '在编辑区打开' }).first().click()
  const preview = workspace.locator('.image-preview')
  await expect(preview).toBeVisible({ timeout: 15_000 })
  await expect(preview.locator('.image-error')).toHaveCount(0)
  await expect.poll(async () => preview.locator('img.image-content').evaluate(img => (img as HTMLImageElement).naturalWidth), { timeout: 30_000 }).toBe(width)
  console.log(`[cover-e2e] 面板出图：${fileName}（${width}x${height}）`)
})

test('T4 入口可见性：封面提示词文件右上角有入口，其余文件与文件树右键均无', async () => {
  const coverBtn = workspace.locator('button[aria-label="生成封面图"]')

  // 正向：封面提示词文件为激活标签时入口在工具栏右上角
  await openFromTree(designRelPath)
  await expect(coverBtn).toBeVisible({ timeout: 15_000 })
  await expect(workspace.locator('.editor-toolbar-right')).toContainText('生成封面图')

  // 反向 1：封面目录之外的 Markdown（设定文档）不出现入口
  const otherRel = '设计/世界观/核心设定.md'
  await mkdir(join(novelRoot, '设计', '世界观'), { recursive: true })
  await writeFile(join(novelRoot, ...otherRel.split('/')), '# 核心设定\n拾荒者来自第七殖民带。\n', 'utf-8')
  await openFromTree(otherRel)
  await expect(workspace.locator('.file-tab.active')).toContainText('核心设定.md')
  await expect(coverBtn).toHaveCount(0)

  // 反向 2：正文章节（txt）不出现入口
  const bodyRel = '正文/第一章.txt'
  await mkdir(join(novelRoot, '正文'), { recursive: true })
  await writeFile(join(novelRoot, ...bodyRel.split('/')), '夜色沉沉，剑客勒住了马。\n', 'utf-8')
  await openFromTree(bodyRel)
  await expect(workspace.locator('.file-tab.active')).toContainText('第一章.txt')
  await expect(coverBtn).toHaveCount(0)

  // 反向 3：同目录的封面图片产物走图片画布，工具栏无该入口
  await expect.poll(() => coverFiles().length, { timeout: 30_000, intervals: [500] }).toBeGreaterThan(0)
  await openFromTree(`${COVER_DIR}/${coverFiles()[0]}`)
  await expect(workspace.locator('.image-preview')).toBeVisible({ timeout: 15_000 })
  await expect(coverBtn).toHaveCount(0)

  // 反向 4：文件树右键菜单不再提供封面入口（无论封面提示词文件还是其它文件）
  for (const relPath of [designRelPath, otherRel]) {
    await openFromTree(relPath)
    await workspace.locator(`.file-tree-node[data-tree-path="${relPath}"]`).click({ button: 'right' })
    const menu = workspace.locator('.tree-context-menu')
    await expect(menu).toBeVisible({ timeout: 10_000 })
    await expect(menu).not.toContainText('生成封面图')
    await workspace.keyboard.press('Escape')
    await expect(menu).toHaveCount(0, { timeout: 5_000 })
  }
})

test('T5 全程无渲染进程报错', () => {
  const meaningful = session.consoleErrors.filter(e => !/source map|Sourcemap|DevTools|favicon/i.test(e))
  if (meaningful.length) console.log('[UI-ERRORS]', JSON.stringify(meaningful, null, 1))
  expect(meaningful).toEqual([])
})
