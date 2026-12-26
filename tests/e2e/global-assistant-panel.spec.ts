/**
 * 全局助手面板 e2e（列表窗）：
 * 1. 开合冒烟：入口按钮 → 面板挂载 → 代理选择器呈现白名单代理 → 空态 → 关闭回收。
 * 2. 抽屉宽度拖动 + 持久化：左缘手柄拖拽改宽且落盘 localStorage，下限钳制出厂最小值（工作空间 V4 同范式）。
 * 3. 确认卡闭环（mock 车道）：对话触发 create_novel 工具 → 确认卡入队 →
 *    用户确认执行 → 小说落盘且列表经 novels-changed 推送刷新 → 卡片落 executed 态。
 * 4. 弹窗导入闭环（mock 车道）：选稿 +「确定导入」= 往对话发一句等价指令 → 模型按技能走完
 *    import_novel → 写搬运计划 → import_place → import_finish → 正文与设计层落盘、收口后可进入。
 * 5. 历史会话浏览：当前会话带「当前」徽标、轮换沉淀旧会话、详情只读回看、单删收口。
 * 6. 挂载入口：外部文件/外部文件夹两枚按钮同款，文件夹一枚 chip 即整个目录（内层文件不进清单）。
 * 渲染进程 console.error / pageerror 全程审计（closeElectronSession 统一断言）。
 *
 * 模型来自**统一接缝**（tests/helpers/model-preflight 的 mock 车道 + tests/helpers/mock-model 的
 * 脚本化引擎）：换车道只改 INKMIND_TEST_MODEL_TARGET，本文件的用例代码不因换模型而改。
 */
import { test, expect } from '@playwright/test'
import { dirname, isAbsolute, join } from 'node:path'
import { closeElectronSession, e2eResultsRoot, launchElectronSession, type ElectronSession } from './helpers/electron-session'
import { mockAppDialogs, restoreAppDialogs } from './helpers/native-dialogs'
import { importViaHeader } from './helpers/workspace'
import { mockAuthMap } from './helpers/mock-credentials'
import { readFactoryJson } from './fixtures/factory-json'
import {
  createScriptedModelServer,
  mockContentText,
  mockModelTarget,
  mockToolResultJson,
  mockToolResults,
  seedTestModel,
  type MockModelRequest,
  type ScriptedModelServer,
} from '../helpers/model-preflight'
import { mkdir, writeFile, readFile, readdir, cp, rm, mkdtemp } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'

test.describe.configure({ mode: 'serial' })
test.setTimeout(90_000)

let session: ElectronSession
let mockServer: ScriptedModelServer

const novelName = '对话建书'

/** 内置全局助手代理的出厂快捷建议文案（beforeAll 从出厂 constants 读取） */
let globalAgentSuggestions: string[] = []

/** 思考标签字面量（出厂真源 limits.thinkOpenTags/thinkCloseTags，取末位尖括号 thinking 变体）：
 *  探针夹具必须用与宿主同一份标签——手抄一个字符之差（如短标签）切分器就永不命中，
 *  用例会以「渲染顺序不对」的面目失败，而真因是夹具与配置不一致。 */
const thinkTagConfig = await readFactoryJson<{ limits: { thinkOpenTags: string[]; thinkCloseTags: string[] } }>('constants.json')
  .then(constants => constants.limits)
const thinkTags = {
  open: thinkTagConfig.thinkOpenTags[thinkTagConfig.thinkOpenTags.length - 1],
  close: thinkTagConfig.thinkCloseTags[thinkTagConfig.thinkCloseTags.length - 1],
}

/** 抽屉标题/入口钮文案（constants globalAssistant.entryButtonLabel） */
let panelLabel = ''
/** 全局助手会话历史索引的 localStorage 键（base + ':history-index'，真源 utils/session-history） */
let historyIndexKey = ''

/**
 * 脚本标记 → 回复（用例用文本标记驱动 mock 模型）：
 * 【建书:<名>】或【建书:<名>|<作者>】标记 → create_novel 工具调用（author 参数链路）；
 * 【导入:<路径>】或含「导入 + 绝对路径」→ import_novel（多源按「、」拆回逐项路径）；
 * 【慢速】→ 长文本（服务侧逐块延时）；【顺序探针】→ 思考/正文/工具交错序。
 * 标记只扫最后一条 user 消息：历史消息里的旧标记不得在新一轮请求里复活旧工具调用。
 */
function decideReply(lastUserText: string, hasToolResult: boolean, probeTurn = false): { toolCall?: { name: string; args: Record<string, unknown> }; text?: string } {
  // 顺序探针：think 标签经 ThinkTagSplitter 归一为 reasoning 事件（全协议通用），
  // 构造「思考→正文→工具→思考→正文」执行序供渲染顺序断言
  if (probeTurn) {
    // 二轮：正文先于 think 标签到岸（迟到推理形态）→ 渲染须归一为思考前置
    if (hasToolResult) return { text: `正文一${thinkTags.open}思甲：迟到思考${thinkTags.close}正文二` }
    return { toolCall: { name: 'list_novels', args: {} } }
  }
  if (hasToolResult) {
    // 问答轮的收尾文本与建书确认卡不同：用例据此断言「工具回执后模型继续」
    return { text: lastUserText.includes('【问答】') ? '已收到作答，继续。' : '确认卡已创建，请在面板中确认执行。' }
  }
  // 【问答】：走官方 ask_user_question 工具（宿主桥全链路，含互斥与跳过语义）；
  // 两题均带选项，供用例验证：写输入清选项 / 点选项清输入 / 不选不填提交（官方 skipped）
  if (lastUserText.includes('【问答】')) {
    return {
      toolCall: {
        name: 'ask_user_question',
        args: {
          questions: [
            { id: 'q1', question: '选哪个方案？', header: '方案选择', options: [{ label: '方案甲' }, { label: '方案乙' }, { label: '方案丙' }] },
            { id: 'q2', question: '还有补充吗？', options: [{ label: '补充甲' }, { label: '补充乙' }] },
          ],
        },
      },
    }
  }
  // 【慢速】：长文本回复（慢速标记在 mock 服务侧逐块延时，此处仅保证文本足够长）
  if (lastUserText.includes('【慢速】')) return { text: '这是第一轮的慢速回复。'.repeat(8) }
  const match = [...lastUserText.matchAll(/【建书:([^\]】|]+)(?:\|([^\]】]+))?】/g)].at(-1)
  if (match) return { toolCall: { name: 'create_novel', args: { name: match[1], ...(match[2] ? { author: match[2] } : {}), drafts: [] } } }
  const importMatch = [...lastUserText.matchAll(/【导入:([^\]】]+)】/g)].at(-1)
  // 多源：弹窗的等价指令把来源用「、」连接，逐项拆回绝对路径清单（与 intent 逐项匹配同口径）。
  // 只取「原稿：」那一行：lastUserText 还拼着运行时上下文消息（含 cwd 等工作空间路径），
  // 全串抓盘符路径会把 cwd 也当成导入来源，授权按逐项精确命中即必然失败。
  const promptPaths = (/原稿：([^\n]*)/.exec(lastUserText)?.[1] ?? '')
    .split('、')
    .map(candidate => candidate.trim().replace(/[）)】\]]$/, ''))
    .filter(candidate => isAbsolute(candidate) && candidate.length > 3)
  const importSources = importMatch?.[1] ? [importMatch[1].trim()] : (/导入/.test(lastUserText) ? promptPaths : [])
  if (importSources.length > 0) return { toolCall: { name: 'import_novel', args: { sources: importSources } } }
  return { text: '这是全局助手的 mock 回复。' }
}

/** mock 车道播种（模型接缝统一入口）：mock 供应商配置写入工作空间
 *  （须在首个 GLOBAL_CHAT 前：dsh 运行时按会话惰性构建 provider） */
async function seedProviderConfig(): Promise<void> {
  const agentDir = join(session.workspaceRoot, '.inkmind')
  await mkdir(join(agentDir, 'local'), { recursive: true })
  const target = mockModelTarget(mockServer!.url)
  await seedTestModel(agentDir, target, _plain => mockAuthMap(session.app, target.credential!.providerId).then(map => map[target.credential!.providerId]!))
}

/**
 * 导入链脚本（mock 引擎扮演模型，真宿主工具逐步执行）：
 * ① import_novel 置备 → ② write 搬运计划（书名 + 章节行区间 + 设计稿搬运项）→
 * ③ import_place 程序逐字搬运 → ④ import_finish 收口 → 文本收尾。
 * 后一步的入参全部从「前一步的真回执」里取（novelId 与文本投影路径都不是脚本写死的），
 * 这样链路上任何一环契约漂移都会当场暴露。
 */
function importChainReply(request: MockModelRequest): { toolCall?: { name: string; args: Record<string, unknown> }; text?: string } | null {
  const results = mockToolResults(request.messages)
  const last = results.at(-1)
  if (!last) return null
  const novelId = String(mockToolResultJson(results.find(item => item.name === 'import_novel')?.content ?? '')?.novelId ?? '')
  const failed = (detail: string): { text: string } => ({ text: `导入未完成：${detail}` })

  if (last.name === 'import_novel') {
    const payload = mockToolResultJson(last.content)
    const candidates = payload?.candidates as { files?: Array<{ text?: string; lines?: number; candidates?: Array<{ line?: number }> }> } | undefined
    const bodyFile = candidates?.files?.find(file => String(file.text ?? '').includes('原稿'))
    // 文本投影一律 .txt（设定的 .md 会被投影成 设定.txt）：按 stem 认文件，不认扩展名
    const designFile = candidates?.files?.find(file => String(file.text ?? '').includes('设定'))
    if (!novelId || !bodyFile?.text || !designFile?.text) {
      // 授权缺失（手打路径没有宿主登记）或夹具格式变了：回文本收口，绝不重复发同一个工具调用
      return failed(payload?.message ? String(payload.message) : '置备未完成（缺少来源授权）')
    }
    // 章节正文取「第一章」标题行起、到文件末（行数取自候选表真值；归一化比对会丢掉尾部空行）
    const chapterLine = bodyFile.candidates?.[0]?.line ?? 2
    const chapterEnd = typeof bodyFile.lines === 'number' && bodyFile.lines > chapterLine ? bodyFile.lines : chapterLine + 1
    const plan = {
      version: 1,
      title: '星海拾荒者',
      chapters: [{ index: 1, title: '起手', source: bodyFile.text, startLine: chapterLine, endLine: chapterEnd }],
      design: [{ target: '总纲/00-总纲.md', source: designFile.text, startLine: 1, endLine: 2 }],
    }
    return {
      toolCall: {
        name: 'write',
        args: { file_path: `${novelId}/资料库/导入原稿/搬运计划.json`, content: JSON.stringify(plan, null, 2) },
      },
    }
  }
  if (last.name === 'write') {
    // 官方 dsh-tool-fs 的 write 回执是 <path>…</path> 信封（绝对路径）；import_place 的
    // planPath 要求小说相对 posix 路径——按首段小说目录剥前缀
    const written = last.content.match(/<path>([^<]+)<\/path>/)
    if (!written?.[1]) return failed('搬运计划未写入')
    const normalized = written[1].replace(/\\/g, '/')
    const marker = `/${novelId}/`
    const index = normalized.indexOf(marker)
    if (index < 0) return failed(`搬运计划路径不含小说目录：${written[1]}`)
    return { toolCall: { name: 'import_place', args: { novelId, planPath: normalized.slice(index + marker.length) } } }
  }
  if (last.name === 'import_place') {
    const payload = mockToolResultJson(last.content)
    if (!payload || !Array.isArray(payload.chapters) || payload.chapters.length === 0) {
      return failed(`搬运未落地：${last.content.slice(0, 200)}`)
    }
    return { toolCall: { name: 'import_finish', args: { novelId, outcome: 'done' } } }
  }
  if (last.name === 'import_finish') {
    return { text: '导入已完成：书名星海拾荒者，正文 1 章，设计层由原稿搬运。' }
  }
  return null
}

test.beforeAll(async () => {
  // 组合顺序：导入链脚本优先（有工具回执时接手上一步），其余标记交给 decideReply 分支
  mockServer = await createScriptedModelServer(request => importChainReply(request) ?? decideReply(request.lastUserText, request.hasToolResult, request.messages.some(message => mockContentText(message.content).includes('【顺序探针】'))))
  const factory = await readFactoryJson<{
    defaultAgentSuggestions: { global: Array<{ id: string; text: string }> }
    globalAssistant: { sessionStorageKey: string; entryButtonLabel: string }
  }>('constants.json')
  panelLabel = factory.globalAssistant.entryButtonLabel
  // 空态快捷建议按当前代理取表（与小说窗口同源）：列表窗缺省代理为内置「全局助手」，
  // 期望集合读出厂默认表（真源 defaults/constants.json defaultAgentSuggestions.global），不复制字面量
  globalAgentSuggestions = factory.defaultAgentSuggestions.global.map(item => item.text)
  historyIndexKey = `${factory.globalAssistant.sessionStorageKey}:history-index`
  session = await launchElectronSession('global-assistant-panel')
  await seedProviderConfig()
})

test.afterAll(async () => {
  try {
    if (session) {
      const evidenceRoot = join(e2eResultsRoot, 'global-assistant-import-evidence')
      await rm(evidenceRoot, { recursive: true, force: true })
      await cp(session.workspaceRoot, evidenceRoot, { recursive: true })
    }
    await closeElectronSession(session)
  } finally {
    // 无论会话关闭成败（consoleErrors 兜底断言可抛错）都释放 mock 模型服务端口，避免泄漏占用殃及后续运行
    await mockServer?.close()
  }
})

test('列表页全局助手面板开合与代理选择器', async () => {
  const { page } = session
  const fab = page.locator('.ga-fab')
  await expect(fab).toBeVisible()

  await fab.click()
  const panel = page.locator('.ga-panel')
  await expect(panel).toBeVisible()
  // 抽屉标题与入口钮同一文案（constants globalAssistant.entryButtonLabel 为唯一真源）
  await expect(panel.locator('.chat-panel-title')).toHaveText(panelLabel)
  // 作用域裁决集（scope ∈ {list, both}，出厂仅全局助手）进入选择器并缺省选中
  await expect(panel.locator('.chat-panel-agent')).toContainText('全局助手')
  await expect(panel.locator('.chat-message-list[role="log"]')).toBeVisible()
  await expect(panel.locator('.chat-input .chat-textarea')).toBeVisible()
  await expect(panel.locator('.chat-input .send-btn')).toBeVisible()
  await expect(panel.locator('.ga-empty')).toBeVisible()
  // 空态快捷建议按当前代理（内置全局助手）取表，与小说窗口右侧对话同一 store
  await expect.poll(
    async () => (await panel.locator('.chat-empty-suggestions button').allTextContents()).map(text => text.trim()),
    { timeout: 15_000, intervals: [200] },
  ).toEqual(globalAgentSuggestions)
  const globalTextarea = panel.locator('.chat-textarea textarea')
  await globalTextarea.fill('/im')
  await expect(panel.locator('.slash-menu')).toBeVisible()
  await expect(panel.locator('.slash-cmd')).toContainText('/import-novel')
  await globalTextarea.press('Escape')
  await expect(panel.locator('.slash-menu')).toBeHidden()
  // 清空残留查询：面板收起再打开时草稿仍在，斜杠菜单会自动重开并遮住下方挂载按钮，
  // 后续用例点击「添加外部文件夹」会被 .slash-desc 拦截（跨用例污染，非产品缺陷）
  await globalTextarea.fill('')
  await expect(panel.locator('.slash-menu')).toBeHidden()
  // 挂载入口两枚（外部文件 / 外部文件夹）：定位走 class + aria-label，
  // 不用 getByRole(name)——「添加外部文件」是「添加外部文件夹」的前缀，子串匹配会同时命中两枚
  await expect(panel.locator('.ink-scope-action[aria-label="添加外部文件"]')).toBeVisible()
  await expect(panel.locator('.ink-scope-action[aria-label="添加外部文件夹"]')).toBeVisible()
  await page.screenshot({ path: join(e2eResultsRoot, 'global-assistant-panel.png') })

  await panel.getByRole('button', { name: '收起面板' }).click()
  await expect(panel).toBeHidden()
  await expect(fab).toBeVisible()
})

test('挂载入口两枚按钮：外部文件单份、外部文件夹整目录（chip 只展示目录本身）', async () => {
  const { page, app } = session
  const panel = page.locator('.ga-panel')
  if (!(await panel.isVisible().catch(() => false))) {
    await page.locator('.ga-fab').click()
    await expect(panel).toBeVisible()
  }
  // 与小说工作台右栏同一组按钮（列表窗无目录树，故没有「工作空间」那枚）
  const fileButton = panel.locator('.chat-composer-scope .ink-scope-action[aria-label="添加外部文件"]')
  const dirButton = panel.locator('.chat-composer-scope .ink-scope-action[aria-label="添加外部文件夹"]')
  await expect(fileButton).toContainText('外部文件')
  await expect(dirButton).toContainText('外部文件夹')
  await expect(panel.locator('.chat-composer-scope .ink-scope-action')).toHaveCount(2)

  // 挂载单位是工作空间之外的目录：放在临时目录里（避免与工作空间内部路径混装），
  // 目录名固定，chip 只展示末段名
  const referenceDir = join(await mkdtemp(join(tmpdir(), 'inkmind-ga-ref-')), '助手参考稿')
  await mkdir(referenceDir, { recursive: true })
  await writeFile(join(referenceDir, '设定.md'), '助手参考设定', 'utf-8')
  try {
    await mockAppDialogs(app, null, [referenceDir])
    await dirButton.click()
    const chip = panel.locator('.chat-composer-scope .n-tag').filter({ hasText: '助手参考稿' })
    await expect(chip).toBeVisible({ timeout: 10_000 })
    // 一枚 chip 就是整个目录：内层文件不进清单
    await expect(chip).toHaveCount(1)
    await expect(panel.locator('.chat-composer-scope .n-tag').filter({ hasText: '设定.md' })).toHaveCount(0)
  } finally {
    await restoreAppDialogs(app)
    await rm(dirname(referenceDir), { recursive: true, force: true }).catch(() => undefined)
  }
})

test('抽屉宽度拖动 + 持久化（左缘手柄，工作空间右栏同源）', async () => {
  const { page } = session
  const panel = page.locator('.ga-panel')
  if (!(await panel.isVisible().catch(() => false))) {
    await page.locator('.ga-fab').click()
    await expect(panel).toBeVisible()
  }
  // 滑入过渡（--ink-duration-base）期间 boundingBox 含位移变换：位移收敛后再量手柄坐标，
  // 否则按过渡中的过期坐标落点打偏到面板正文，拖拽静默失效（真机复现过 3/3 稳定失败）
  await expect.poll(() => page.locator('.ga-drawer').evaluate(el => getComputedStyle(el).transform)).toBe('none')
  const handle = page.locator('[data-testid="ga-resize-handle"]')
  await expect(handle).toBeVisible()
  // 真源 defaults/constants.json：键名与上下限不复制字面量（改值只动真源，V4 同口径）。
  // 面板不设自己的 maxWidth：上限由左侧小说列表的保底宽度反推（usePanelWidth），
  // 因此这里只断言「拖动确实改宽」与「下限钳制」，不复制上限推导。
  const { globalAssistant, storageKeys } = await readFactoryJson<{
    globalAssistant: { panelDefaultWidth: number; panelMinWidth: number }
    storageKeys: { globalAssistantWidth: string }
  }>('constants.json')
  const widthKey = storageKeys.globalAssistantWidth
  const width = async () => (await panel.boundingBox())!.width
  const drag = async (targetX: number): Promise<void> => {
    const box = (await handle.boundingBox())!
    await page.mouse.move(box.x + box.width / 2, box.y + 100)
    await page.mouse.down()
    // 慢速 VM 上鼠标事件可能合并：多步移动
    await page.mouse.move(targetX, box.y + 100, { steps: 12 })
    await page.mouse.up()
  }
  const before = await width()
  const hb = (await handle.boundingBox())!
  // 先收窄（恒有富余：默认 560 → 下限 360），再拉宽回默认之上：两个方向都覆盖到
  await drag(hb.x + hb.width / 2 + 120)
  await expect.poll(async () => before - await width()).toBeGreaterThanOrEqual(40)
  await drag(hb.x - 2000)
  await expect.poll(async () => await width()).toBeGreaterThan(before)
  await expect.poll(() => page.evaluate(key => localStorage.getItem(key), widthKey)).not.toBeNull()
  const saved = await page.evaluate(key => localStorage.getItem(key), widthKey)
  expect(saved).not.toBeNull()
  await expect.poll(async () => Math.abs(await width() - Number(saved))).toBeLessThanOrEqual(2)
  // 下限钳制：向右猛拖到视口右缘内，逻辑宽度钉在出厂最小值。
  // 目标点必须留在窗口内：鼠标越出宿主窗口后不再派发 move（无指针捕获），拖拽静默失效，
  // 表现为宽度停在拖动前的值。位移量按「当前宽 − 最小宽」再留 40px 余量，取与视口右缘的较大者。
  // 视口宽取渲染层 innerWidth（Electron 原生窗口的 page.viewportSize() 恒为 null）。
  const hb2 = (await handle.boundingBox())!
  const after = await width()
  const viewportWidth = await page.evaluate(() => window.innerWidth)
  const targetX = Math.max(
    hb2.x + hb2.width / 2 + (after - globalAssistant.panelMinWidth) + 40,
    viewportWidth - 2,
  )
  await drag(targetX)
  await expect.poll(() => page.evaluate(key => localStorage.getItem(key), widthKey)).toBe(String(globalAssistant.panelMinWidth))
})

test('确认卡闭环：工具建卡 → 确认执行 → 小说落盘且列表刷新', async () => {
  const { page } = session
  const panel = page.locator('.ga-panel')
  if (!(await panel.isVisible().catch(() => false))) {
    await page.locator('.ga-fab').click()
    await expect(panel).toBeVisible()
  }

  await panel.locator('textarea').fill(`请为我建一本新书：【建书:${novelName}】`)
  await panel.getByRole('button', { name: '发送' }).click()

  // 工具调用创建确认卡并经 GLOBAL_ACTION_CHANGED 推送进面板
  const card = panel.locator('.action-card').filter({ hasText: novelName })
  await expect(card).toBeVisible({ timeout: 30_000 })
  await expect(card.locator('.action-card-status')).toHaveText('待确认')

  // 确认执行：executor 建书 → 卡片落 executed → 列表经推送刷新出新书卡片
  await card.getByRole('button', { name: '确认执行' }).click()
  await expect(card.locator('.action-card-status')).toHaveText('已完成', { timeout: 30_000 })
  await expect(page.locator('.novel-card').filter({ hasText: novelName })).toBeVisible({ timeout: 15_000 })
  // 渲染顺序合同：工具调用行先于其后正文段（message.timeline 事件到达序交错，与工作台对话窗同口径）；
  // 确认卡工具的结果回灌不产生二轮正文（卡片异步确认在执行器侧收口），锚点取首轮正文
  const order = await panel.locator('.chat-message.assistant').last().evaluate(el => {
    const tool = el.querySelector('.tool-row')
    const body = [...el.querySelectorAll('.message-content')].find(node => node.textContent?.includes('确认卡已创建'))
    if (!tool || !body) return 'missing'
    return tool.compareDocumentPosition(body) & Node.DOCUMENT_POSITION_FOLLOWING ? 'tool-first' : 'body-first'
  })
  expect(order).toBe('tool-first')
  // 回合收口后再交给下一条用例：同会话互斥拒绝（AI 正在处理其他任务）在本用例之后
  // 表现为发送失败 + 渲染进程 console.error，直接把后序用例整体带崩
  await expect(panel.locator('.abort-btn')).toHaveCount(0, { timeout: 30_000 })
})

test('确认卡携带 author 参数：落记录并显示在卡片副标题', async () => {
  // 方案 §2.7/§3.5：create_novel author 可选参数经确认卡执行器透传落记录
  const { page } = session
  const panel = page.locator('.ga-panel')
  if (!(await panel.isVisible().catch(() => false))) {
    await page.locator('.ga-fab').click()
    await expect(panel).toBeVisible()
  }
  await panel.locator('textarea').fill('请建书并带上作者：【建书:作者参数书| mock作者 】')
  await panel.getByRole('button', { name: '发送' }).click()
  const card = panel.locator('.action-card').filter({ hasText: '作者参数书' })
  await expect(card).toBeVisible({ timeout: 30_000 })
  await card.getByRole('button', { name: '确认执行' }).click()
  await expect(card.locator('.action-card-status')).toHaveText('已完成', { timeout: 30_000 })
  const listCard = page.locator('.novel-card').filter({ hasText: '作者参数书' })
  await expect(listCard).toBeVisible({ timeout: 15_000 })
  await expect(listCard.locator('[data-testid^="novel-card-subtitle-"]')).toContainText('mock作者')
  // 同上：本用例的回合收口后才允许后序用例发消息
  await expect(panel.locator('.abort-btn')).toHaveCount(0, { timeout: 30_000 })
})

/**
 * 取「某个用户标记那一轮」的 ask_user_question 工具回执答案。
 * 必须按标记锚定轮次：mock 请求的 messages 是**整段会话历史**，历史里旧轮次的工具回执
 * 会先于当轮出现（按到达序取首个会把上一轮的答案当成当轮结果）；且各轮同名工具调用
 * 只能靠「标记消息之后的最后一次调用 id → 其对应回执」精确定位。
 */
function askAnswersFor(marker: string): Array<{ id: string; selected: string[]; custom?: string }> | null {
  for (const request of [...mockServer.requests].reverse()) {
    const messages = request.messages as Array<Record<string, unknown>>
    let markerIdx = -1
    messages.forEach((message, index) => {
      if (message.role === 'user' && mockContentText(message.content).includes(marker)) markerIdx = index
    })
    if (markerIdx < 0) continue
    let callId: string | null = null
    for (let index = markerIdx + 1; index < messages.length; index++) {
      const message = messages[index]
      if (message.role === 'assistant' && Array.isArray(message.tool_calls)) {
        for (const call of message.tool_calls as Array<{ id?: unknown; function?: { name?: unknown } }>) {
          if (call.function?.name === 'ask_user_question' && typeof call.id === 'string') callId = call.id
        }
      }
    }
    if (!callId) continue
    const result = messages.find(message => message.role === 'tool' && message.tool_call_id === callId)
    if (!result) continue
    const answers = mockToolResultJson(mockContentText(result.content))?.answers
    if (Array.isArray(answers)) return answers as Array<{ id: string; selected: string[]; custom?: string }>
  }
  return null
}

test('问答卡交互（官方 composer 接管）：单题 pager、单选自动前进、互斥、最小化与跳过语义', async () => {
  const { page } = session
  const panel = page.locator('.ga-panel')
  if (!(await panel.isVisible().catch(() => false))) {
    await page.locator('.ga-fab').click()
    await expect(panel).toBeVisible()
  }

  // ① 互斥 + 单题跳过：q1 单选点选自动前进到 q2，pager 可返回；q2 跳过并随整组提交
  await panel.locator('textarea').fill('【问答】验证选项与自由输入互斥')
  await panel.getByRole('button', { name: '发送' }).click()
  const card = page.locator('[data-testid="question-card"]')
  await expect(card).toBeVisible({ timeout: 30_000 })
  // 输入区被交互卡接管（普通输入区隐藏，不再堆叠坞体）
  await expect(panel.locator('.chat-textarea')).toHaveCount(0)
  const item = card.locator('.qcard-item')
  const q1Custom = item.locator('[data-testid="question-custom-0"]')
  const optionA = item.locator('.qcard-option').filter({ hasText: '方案甲' })
  const optionB = item.locator('.qcard-option').filter({ hasText: '方案乙' })

  // 最小化/展开：卡体收起为表头条，消息区继续可读
  await card.locator('[data-testid="question-minimize"]').click()
  await expect(card.locator('.qcard-body')).toHaveCount(0)
  await card.locator('[data-testid="question-minimize"]').click()
  await expect(card.locator('.qcard-body')).toBeVisible()

  // 方向一：点选单选选项后自动前进到 q2
  await optionA.click()
  await expect(item.locator('.qcard-question')).toContainText('还有补充吗？')
  await expect(card.locator('.qcard-progress')).toHaveText('2 / 2')
  // 返回 q1：选项保持已选
  await card.locator('[data-testid="question-prev"]').click()
  await expect(optionA.locator('input')).toBeChecked()

  // 方向二：写入自由输入即清掉已选选项（不允许并存）
  await q1Custom.fill('自定义答案')
  await expect(optionA.locator('input'), '写入自由输入后已选选项应被清掉').not.toBeChecked()

  // 方向三：点选选项即清掉自由输入并自动前进；返回 q1 确认输入已清空且选项选中
  await optionB.click()
  await expect(card.locator('.qcard-progress')).toHaveText('2 / 2')
  await card.locator('[data-testid="question-prev"]').click()
  await expect(q1Custom, '点选选项后自由输入应被清空').toHaveValue('')
  await expect(optionB.locator('input')).toBeChecked()

  // q2 不选不填 = 跳过该题，最后一题跳过即提交整组
  await card.locator('[data-testid="question-next"]').click()
  await expect(card.locator('.qcard-progress')).toHaveText('2 / 2')
  await card.locator('[data-testid="question-skip"]').click()
  await expect(card).toHaveCount(0, { timeout: 30_000 })
  await expect(panel.locator('.chat-textarea')).toBeVisible({ timeout: 10_000 })
  await expect(panel.locator('.abort-btn')).toHaveCount(0, { timeout: 30_000 })

  // 模型侧回执：q1 = 方案乙；q2 = 空 selected 且无 custom（官方 skipped 语义）
  let firstAnswers: Array<{ id: string; selected: string[]; custom?: string }> | null = null
  await expect.poll(() => {
    firstAnswers = askAnswersFor('验证选项与自由输入互斥')
    return firstAnswers
  }, { timeout: 30_000 }).not.toBeNull()
  expect(firstAnswers!.find(item => item.id === 'q1')?.selected).toEqual(['方案乙'])
  const skipped = firstAnswers!.find(item => item.id === 'q2')
  expect(skipped?.selected).toEqual([])
  expect(skipped?.custom, '跳过的题不应携带自由输入').toBeUndefined()

  // ② 全部不选不填，逐题点击「跳过」直接提交：卡同样出队，两题都是空答案
  await panel.locator('textarea').fill('【问答】验证全空提交')
  await panel.getByRole('button', { name: '发送' }).click()
  await expect(card).toBeVisible({ timeout: 30_000 })
  await card.locator('[data-testid="question-skip"]').click()
  await expect(card.locator('.qcard-progress')).toHaveText('2 / 2')
  await card.locator('[data-testid="question-skip"]').click()
  await expect(card).toHaveCount(0, { timeout: 30_000 })
  await expect(panel.locator('.abort-btn')).toHaveCount(0, { timeout: 30_000 })
  let secondAnswers: Array<{ id: string; selected: string[]; custom?: string }> | null = null
  await expect.poll(() => {
    secondAnswers = askAnswersFor('验证全空提交')
    return secondAnswers
  }, { timeout: 30_000 }).not.toBeNull()
  expect(secondAnswers!.every(item => item.selected.length === 0 && item.custom === undefined), '全空提交应作为一组 skipped 答案送达模型').toBe(true)
})

test('弹窗导入即一句等价指令：选稿确定 → 对话轮 → 三工具链搬运正文与设计层 → 收口后可进入', async () => {
  test.setTimeout(240_000)
  const { page } = session
  const panel = page.locator('.ga-panel')
  if (!(await panel.isVisible().catch(() => false))) {
    await page.locator('.ga-fab').click()
    await expect(panel).toBeVisible()
  }

  // 外部原稿：一份正文（含章标题行）+ 一份设定稿（走设计层搬运车道）
  const sourceDir = join(session.workspaceRoot, '面板导入原稿')
  await mkdir(sourceDir, { recursive: true })
  const sourceFile = join(sourceDir, '原稿.txt')
  await writeFile(sourceFile, '书名：面板兜底名\n第一章 起手\n星海之上，拾荒者启程。', 'utf-8')
  const designFile = join(sourceDir, '设定.md')
  await writeFile(designFile, '# 设定\n拾荒船是旧时代的残骸。\n', 'utf-8')

  // 头部按钮唤起导入弹窗（选稿 + 确定）：弹窗登记来源授权后再发送导入指令（手打路径不会登记授权）
  await importViaHeader(page, 'external')
  const dialog = page.locator('[data-testid="import-dialog"]')
  await expect(dialog).toBeVisible()
  await mockAppDialogs(session.app, null, [sourceFile, designFile])
  try {
    await dialog.locator('[data-testid="import-dialog-pick-files-btn"]').click()
    const sourceList = dialog.locator('[data-testid="import-dialog-source-list"]')
    await expect(sourceList.locator('.n-tag')).toHaveCount(2, { timeout: 15_000 })
    await page.screenshot({ path: join(e2eResultsRoot, 'import-external-dialog.png') })
    const cardsBefore = await page.locator('.novel-card').count()
    await dialog.locator('[data-testid="import-dialog-submit-btn"]').click()
    await expect(dialog).toBeHidden({ timeout: 15_000 })

    // 等价性：确定导入就是往对话里发一句带路径的导入指令（弹窗不再直连工作流）
    const userBubble = panel.locator('.chat-message.user').last()
    await expect(userBubble).toContainText('导入', { timeout: 15_000 })
    await expect(userBubble).toContainText('原稿.txt')
    expect(await panel.locator('.action-card').filter({ hasText: '导入' }).count()).toBe(0)

    // 三工具链真跑：置备台账 + 候选表 + 搬运计划（模型产出）+ 搬运校验（程序产出）
    let novelRoot: string
    try {
      novelRoot = await pollImportedNovelRoot(
        session.workspaceRoot,
        root => existsSync(join(root, '资料库', '导入原稿', '清单.json'))
          && existsSync(join(root, '资料库', '导入原稿', '章节候选.json'))
          && existsSync(join(root, '资料库', '导入原稿', '搬运计划.json'))
          && existsSync(join(root, '资料库', '导入原稿', '搬运校验.json')),
      )
    } catch (error) {
      // 失败取证：面板最近消息 + 最近模型请求（导入链断在哪一步一眼可见，不靠二次复跑猜）
      const recent = await panel.locator('.chat-message').allTextContents().catch(() => [] as string[])
      const requests = (mockServer?.requests ?? []).slice(-8).map(request => ({
        lastUserText: request.lastUserText.slice(0, 240),
        hasToolResult: request.hasToolResult,
        tools: request.toolNames.slice(0, 40),
      }))
      throw new Error(`${String(error)}\n最近消息：${JSON.stringify(recent.slice(-6), null, 2)}\n最近模型请求：${JSON.stringify(requests, null, 2)}`)
    }
    const importDir = join(novelRoot, '资料库', '导入原稿')
    // 原件全量镜像保留来源目录结构（目录源以目录名为首段）：此处是文件直选，故不套壳
    expect(existsSync(join(importDir, '原件', '原稿.txt'))).toBe(true)
    expect(existsSync(join(importDir, '原件', '设定.md'))).toBe(true)
    expect((await readFile(join(importDir, '原件', '原稿.txt'), 'utf-8')).startsWith('书名：面板兜底名')).toBe(true)

    // 正文由程序按计划行区间逐字搬运 + 按本软件格式装配（第 1 行是「第N章 标题」）
    const body = await readFile(join(novelRoot, '正文', '0001-起手.txt'), 'utf-8')
    expect(body.split('\n')[0]).toBe('第1章 起手')
    expect(body).toContain('星海之上，拾荒者启程。')
    // 设计稿搬运逐字落盘到规划目录
    expect(await readFile(join(novelRoot, '总纲', '00-总纲.md'), 'utf-8')).toContain('拾荒船是旧时代的残骸。')

    // 书名由搬运计划回写（不再有启发式书名车道），列表卡片按终名呈现
    await expect(page.locator('.novel-card').filter({ hasText: '星海拾荒者' })).toBeVisible({ timeout: 60_000 })
    expect(await page.locator('.novel-card').count()).toBe(cardsBefore + 1)
    // 收口后导入态清除：卡片不带「导入中」徽标，且可点进工作空间
    const listCard = page.locator('.novel-card').filter({ hasText: '星海拾荒者' })
    await expect(listCard.locator('[data-testid^="novel-card-import-state-"]')).toHaveCount(0)
    await expect(panel.locator('.abort-btn')).toHaveCount(0, { timeout: 30_000 })
  } finally {
    await restoreAppDialogs(session.app)
  }
})

/** 轮询工作空间下的新小说目录（导入建书目录名随机），返回首个满足 done 的小说根绝对路径 */
async function pollImportedNovelRoot(workspaceRoot: string, done: (novelRoot: string) => boolean): Promise<string> {
  for (let attempt = 0; attempt < 240; attempt += 1) {
    for (const entry of await readdir(workspaceRoot)) {
      if (!entry.startsWith('nv-')) continue
      const novelRoot = join(workspaceRoot, entry)
      if (done(novelRoot)) return novelRoot
    }
    await new Promise(resolve => setTimeout(resolve, 500))
  }
  throw new Error('导入置备目录未在预期时间内出现')
}

test('历史会话：当前徽标 → 轮换沉淀 → 切回接管实时视图 → 单删收口', async () => {
  const { page } = session
  const panel = page.locator('.ga-panel')
  if (!(await panel.isVisible().catch(() => false))) {
    await page.locator('.ga-fab').click()
    await expect(panel).toBeVisible()
  }
  // 对话进行中转录已防抖落盘（前序用例消息 + 800ms 防抖早已到期）
  await expect(panel.locator('.chat-message').first()).toBeVisible()
  await page.waitForTimeout(1_200)

  // ① 当前会话在历史列表带「当前」徽标；点击当前条目直接回实时视图
  await panel.locator('[data-testid="ga-history-btn"]').click()
  const list = panel.locator('[data-testid="ga-history-list"]')
  await expect(list).toBeVisible()
  await expect(list.locator('.sh-current')).toHaveCount(1)
  await expect(list.locator('.sh-item').first()).toBeVisible()
  const currentId = await list.locator('.sh-item').first().getAttribute('data-testid')
  await panel.locator('[data-testid="ga-history-close"]').click()
  await expect(list).toBeHidden()
  await expect(panel.locator('.chat-message').first()).toBeVisible()

  // ② 新会话轮换：旧会话沉淀为历史（转录不清空），新会话从零开始
  await panel.getByRole('button', { name: '新会话' }).click()
  const newSessionDialog = page.locator('.n-dialog').filter({ hasText: '新建会话' })
  await expect(newSessionDialog).toBeVisible()
  await newSessionDialog.getByRole('button', { name: '新会话' }).click()
  await expect(panel.locator('.chat-message')).toHaveCount(0, { timeout: 15_000 })
  await panel.locator('[data-testid="ga-history-btn"]').click()
  await expect(list).toBeVisible()
  const items = list.locator('.sh-item')
  // 刚轮换的当前会话沉淀为列表首条（轮换只换标识，不重复沉淀）
  await expect(items.first()).toBeVisible()
  expect(await items.first().getAttribute('data-testid')).toBe(currentId)
  const title = (await items.first().locator('.sh-title').textContent()) ?? ''
  expect(title.trim().length).toBeGreaterThan(0)
  // 新会话无消息不进历史：列表无「当前」徽标
  await expect(list.locator('.sh-current')).toHaveCount(0)

  // ③ 切回历史会话：接管实时视图并回填转录，输入区恢复（可继续对话）
  await items.first().getByRole('button', { name: '切回' }).click()
  await expect(list).toBeHidden()
  await expect(panel.locator('.chat-message').first()).toBeVisible()
  await expect(panel.locator('.chat-message.user').first()).toBeVisible()
  await expect(panel.locator('.chat-composer')).toBeVisible()
  // 切回后条目带「当前」徽标（开历史核对后关回实时视图，避开下一步的开合按钮反布展开）
  await panel.locator('[data-testid="ga-history-btn"]').click()
  await expect(list.locator('.sh-current')).toHaveCount(1)
  await panel.locator('[data-testid="ga-history-close"]').click()
  await expect(list).toBeHidden()

  // ④ 单删收口：当前会话不提供删除入口，先再轮换一个会话并留消息造出第二条非当前历史，
  // 再删除它（popconfirm 二次确认）后列表只剩当前会话
  await panel.getByRole('button', { name: '新会话' }).click()
  const secondNewSession = page.locator('.n-dialog').filter({ hasText: '新建会话' })
  await expect(secondNewSession).toBeVisible()
  await secondNewSession.getByRole('button', { name: '新会话' }).click()
  await expect(panel.locator('.chat-message')).toHaveCount(0, { timeout: 15_000 })
  await panel.locator('.chat-textarea textarea').fill('历史删除收口验证')
  await panel.getByRole('button', { name: '发送' }).click()
  await expect(panel.locator('.chat-message.user').first()).toBeVisible({ timeout: 15_000 })
  await expect(panel.locator('.abort-btn')).toHaveCount(0, { timeout: 30_000 })
  // 转录落盘是防抖 800ms 后的异步写，历史列表又是 openHistory 的一次性快照：
  // 先等索引真到两条再开列表，否则会读到只有旧会话的半份台账
  await expect.poll(
    async () => page.evaluate(key => {
      try {
        const raw = localStorage.getItem(key)
        const parsed = raw ? JSON.parse(raw) : null
        return Array.isArray(parsed) ? parsed.length : 0
      } catch {
        return 0
      }
    }, historyIndexKey),
    { timeout: 15_000, intervals: [300] },
  ).toBe(2)
  await page.locator('[data-testid="ga-history-btn"]').click()
  await expect(items).toHaveCount(2)
  await list.locator('[data-testid^="ga-history-remove-"]').first().click()
  const popconfirm = page.locator('.n-popconfirm').filter({ hasText: '删除' })
  await expect(popconfirm).toBeVisible({ timeout: 5_000 })
  await popconfirm.getByRole('button', { name: '确认' }).click()
  // 删除后只剩当前会话（当前会话不可删）：无可清空目标，页脚隐藏
  await expect(list.locator('.sh-item')).toHaveCount(1, { timeout: 10_000 })
  await expect(list.locator('.sh-current')).toHaveCount(1)
  await expect(list.locator('[data-testid="ga-history-clear"]')).toHaveCount(0)
  await panel.locator('[data-testid="ga-history-close"]').click()
  await expect(list).toBeHidden()
})
test('运行中追问：插话在下一步送达并清徽标，排队在本轮结束后独立成气泡', async () => {
  const { page } = session
  const panel = page.locator('.ga-panel')
  if (!(await panel.isVisible().catch(() => false))) {
    await page.locator('.ga-fab').click()
    await expect(panel).toBeVisible()
  }
  // 本用例可能跑在其他用例之后（会话里已有历史气泡）：全部断言用相对增量 
  const userBefore = await panel.locator('.chat-message.user').count()
  const assistantBefore = await panel.locator('.chat-message.assistant').count()

  // 第一轮：慢速回复占住流式窗口
  const input = panel.locator('textarea')
  const sendButton = panel.getByRole('button', { name: '发送' })
  await input.fill('【慢速】第一轮')
  // 等输入值进入受控状态且发送钮解除禁用后再点击，避免输入事件与按钮动作竞争导致空发送
  await expect(input).toHaveValue('【慢速】第一轮')
  await expect(sendButton).toBeEnabled()
  await sendButton.click()
  await expect(panel.locator('.chat-message.user')).toHaveCount(userBefore + 1, { timeout: 10_000 })
  await expect(panel.locator('.chat-message.user').last()).toContainText('【慢速】第一轮')
  const streamingBubble = panel.locator('.chat-message.assistant').last()
  await expect(streamingBubble).toContainText('这是第一轮', { timeout: 30_000 })
  // 流式期间发送钮与中止钮并存（插话与叫停互不抢）
  await expect(panel.getByRole('button', { name: '插话发送' })).toBeVisible()
  await expect(panel.getByRole('button', { name: '中止生成' })).toBeVisible()

  // 插话：默认发送 → 用户气泡标「待插入」（不新起气泡），送达后徽标消失、输出并入当前轮
  await panel.locator('textarea').fill('插话纠偏')
  await panel.getByRole('button', { name: '插话发送' }).click()
  await expect(panel.locator('.pending-hint')).toBeVisible({ timeout: 15_000 })
  await expect(panel.locator('.chat-message.user')).toHaveCount(userBefore + 2)
  await expect(panel.locator('.chat-composer')).toBeVisible()

  // 排队：Ctrl+Enter → 排队区汇总条（不进消息流），本轮结束后独立成轮
  await panel.locator('textarea').fill('排队追问')
  await panel.locator('textarea').press('Control+Enter')
  await expect(panel.locator('.pending-dock')).toBeVisible({ timeout: 15_000 })

  // 两条都送达：插话徽标与排队区清空，排队轮作为独立 assistant 气泡（轮次任务 id 不同，宿主状态不动）
  await expect(panel.locator('.pending-hint')).toHaveCount(0, { timeout: 60_000 })
  await expect(panel.locator('.pending-dock')).toHaveCount(0, { timeout: 60_000 })
  // 第一轮因插话分段贡献 2 条 assistant（送达前定格为完成段 + 送达后新开的续段），排队轮再 1 条
  await expect(panel.locator('.chat-message.assistant')).toHaveCount(assistantBefore + 3, { timeout: 60_000 })
  await expect(panel.locator('.chat-message.user').last()).toContainText('排队追问')
  // 各轮都有回复：模型确实看到了用户消息
  await expect(panel.locator('.chat-message.assistant').nth(assistantBefore)).toContainText('第一轮')
  await expect(panel.locator('.chat-message.assistant').last()).toContainText('mock 回复')
})

test('渲染顺序合同：思考/正文/工具按执行序交错（mock 顺序探针）', async () => {
  const { page } = session
  const panel = page.locator('.ga-panel')
  if (!(await panel.isVisible().catch(() => false))) {
    await page.locator('.ga-fab').click()
    await expect(panel).toBeVisible()
  }
  await panel.locator('textarea').fill('【顺序探针】开始')
  await panel.getByRole('button', { name: '发送' }).click()
  // 二轮收口（正文二到达即全序到岸）
  await expect(panel.locator('.chat-message.assistant').last()).toContainText('正文二', { timeout: 30_000 })
  // Harness 过程分组：工具/思考聚在同一过程组内，回复独立于组之后；整轮完成后过程默认折叠
  const snapshot = await panel.locator('.chat-message.assistant').last().evaluate(el => {
    const bubble = el.querySelector('.message-bubble')
    const flow = bubble?.querySelector('.assistant-flow')
    if (!bubble || !flow) return { order: 'missing-flow', html: el.innerHTML.slice(0, 1200) }
    const order = [...flow.children].flatMap(child => {
      if (child.classList.contains('process-group')) {
        const members = [...child.querySelectorAll('.process-group-member')].map(member => {
          if (member.querySelector('.tool-row')) return 'tool'
          if (member.querySelector('.reasoning-row')) return 'think'
          return 'member'
        })
        return [`process(${members.join('+')})`]
      }
      if (child.classList.contains('message-content')) return [`text:${(child.textContent ?? '').slice(0, 3)}`]
      return []
    }).join(',')
    // 失败诊断：流程层「class|文本前 40 字」摘要（HTML 过长，摘要足够定位结构差异）
    const structure = [...flow.children]
      .map(child => `${child.className.split(' ')[0]}|${(child.textContent ?? '').replace(/\s+/g, ' ').slice(0, 40)}`)
      .join('\n')
    return { order, html: structure }
  })
  expect(snapshot.order, `助手流程结构：\n${snapshot.html}`).toBe('process(tool+think),text:正文一,text:正文二')
})
