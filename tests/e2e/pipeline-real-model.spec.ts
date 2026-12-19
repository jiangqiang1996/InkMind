/**
 * 真实模型 E2E：长篇流水线「从设计到成书」验收（环境注入的 provider 模型）。
 *
 * 覆盖用户点名的三条范围（同一条出厂「长篇」模板，只改运行数据不改代码）：
 *   T0 设计→章纲   —— limit=0：设计层与章纲批量任务真实产出（一章一个章纲文件，不生成章节清单）
 *   T1 黄金三章    —— limit=3：前三章逐章多步（章纲 → 正文 → 语言质感 → 台账回填 → 一致性巡查）全部产出
 *   T2 前五章      —— limit=5 + only=missing：只补 4、5 章，前三章逐字未动
 *   T3 整本书      —— 全范围不设 limit：整本样本书（章纲截为 ≤6 章）跑完，封面提示词与发版资料齐备
 *   S1 冒烟        —— 超短模板两单元（成篇 → 语言质感重写）
 *
 * 两阶段口径：编译在运行开始时冻结工作项集，章纲批量任务与正文循环同轮时正文循环看不到新章纲；
 *   故 T0 先产章纲（正文循环 limit=0），T1 起按已落盘章纲逐章展开。
 *
 * 判定口径（真实模型不是确定性装置）：
 *   - 单元失败继续：失败单元只记账、不阻断后续，运行终态最多 partial；因此整书验收要求失败单元为零
 *     （限流导致的失败按环境问题整组跳过并留因）。
 *   - 产物以盘上文件为准：正文逐章存在且非空、章纲配套、末尾阶段文件齐备。
 *   - 每次运行记录落 test-results；小说目录整份复制到 logs/ 供人工核对成稿。
 *
 * 车道：INKMIND_TEST_LLM_BASE_URL / _MODEL_ID 必填，_API_KEY 可留空；凭据只从环境变量读，仓内不留明文。
 */
import { test, expect, type ElectronApplication, type Page } from '@playwright/test'
import { cp, mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { dirname, join, relative } from 'node:path'
import { closeElectronSession, e2eResultsRoot, launchElectronSession, type ElectronSession } from './helpers/electron-session'
import { createNovelViaUI, novelDir, NOVEL_SETUP_TIMEOUT_MS } from './helpers/workspace'
import { isRateLimitErrorText, probeRealModel, resolveRealModelTarget, type RealModelTarget } from '../helpers/model-preflight'
import { seedRealModelConfig } from './helpers/real-model'
import { outlineExtensions } from '../../src/shared/outline-formats.js'
import { parseChapterNumber } from '../../src/shared/chapter-title.js'

test.describe.configure({ mode: 'serial', retries: 2 })
test.setTimeout(NOVEL_SETUP_TIMEOUT_MS)

const STAMP = Date.now()
const SMOKE_NOVEL = `真实冒烟-超短-${STAMP}`
const LONG_NOVEL = `真实长篇-${STAMP}`
/** 整书样本书界定：清单超过该值即截断，保证「整本书」在可执行范围内（全范围运行、不设 limit） */
const BOOK_SAMPLE_MAX = 6

let realModel: RealModelTarget | null = null
let session: ElectronSession
let ws: Page
let wsSmoke: Page
let longNovelId = ''
let smokeNovelId = ''
let longPipelineId = ''
let smokePipelineId = ''

interface UnitJson {
  status: string
  itemLabel?: string
  error?: string
  attempts?: Array<{ kind: string; reason?: string }>
  verdicts?: Array<{ kind: string; passed: boolean; reason?: string }>
}
interface RunJson {
  runId: string
  status: string
  finishedAt?: string
  terminalReason?: string
  params?: { input?: string; limit?: number; only?: string }
  stats?: { tokens?: { input: number; output: number }; modelCalls?: number; repairRounds?: number; failedUnits?: number }
  units: Record<string, UnitJson>
}

/** 每个小说窗口只能操作自己那本：IPC 会校验发送窗口与请求 novelId 的归属 */
function pipeOf(page: Page) {
  return {
    list: (novelId: string) => page.evaluate(async (payload) => window.inkmind.pipeline.list(payload), { novelId }),
    run: (novelId: string, pipelineId: string, extra?: { params?: Record<string, unknown>; resumeFromRunId?: string }) =>
      page.evaluate(async (payload) => window.inkmind.pipeline.run(payload), { novelId, pipelineId, ...(extra ?? {}) }),
    detail: (novelId: string, runId: string) => page.evaluate(async (payload) => window.inkmind.pipeline.runDetail(payload), { novelId, runId }),
    abort: (novelId: string, runId: string) => page.evaluate(async (payload) => window.inkmind.pipeline.abort(payload), { novelId, runId }),
  }
}

function unitsOf(run: RunJson): UnitJson[] {
  return Object.values(run.units)
}

/** 失败单元摘要（断言消息用：一眼看清哪一项、失败原因与前几次尝试） */
function failureSummary(run: RunJson): string {
  return unitsOf(run)
    .filter(unit => unit.status === 'failed')
    .map(unit => {
      const lastAttempt = unit.attempts?.[unit.attempts.length - 1]
      return `${unit.itemLabel ?? '单次单元'}→${unit.error ?? lastAttempt?.reason ?? '无原因'}`
    })
    .join('；')
}

/** 失败单元全是限流 → 按环境问题跳过（真实额度问题不是缺陷）；否则返回可抛的中文原因 */
function assertNoFailures(run: RunJson): void {
  const failed = unitsOf(run).filter(unit => unit.status === 'failed')
  if (failed.length === 0) return
  const details = failureSummary(run)
  if (failed.every(unit => isRateLimitErrorText(unit.error ?? ''))) {
    test.skip(true, `真实模型回合全程被限流，按环境问题跳过：${details}`)
  }
  throw new Error(`存在失败单元（${failed.length} 个）：${details}`)
}

/** 主进程进度探针：挂钩 webContents.send，把流水线流式事件存到主进程全局供测试读取
 *  （live run 的 units 只在单元收口后入表，运行中只能靠事件观察；卡住时这是唯一现场） */
async function installProgressTap(app: ElectronApplication): Promise<void> {
  await app.evaluate(({ BrowserWindow }) => {
    const store = globalThis as unknown as { __inkmindProgress?: Array<{ at: number; payload: unknown }> }
    store.__inkmindProgress = []
    for (const win of BrowserWindow.getAllWindows()) {
      const wc = win.webContents as unknown as { send: (channel: string, ...args: unknown[]) => void }
      const original = wc.send.bind(wc)
      wc.send = (channel: string, ...args: unknown[]) => {
        if (channel === 'pipeline:progress' && args.length > 0) {
          store.__inkmindProgress!.push({ at: Date.now(), payload: args[0] })
          if (store.__inkmindProgress!.length > 800) store.__inkmindProgress!.splice(0, 400)
        }
        return original(channel, ...args)
      }
    }
  })
}

/** 最近进度摘要（工具开始/结束、文本增量、回合指令；诊断挂起用，带工具命令摘要） */
async function readProgressSummary(app: ElectronApplication): Promise<string> {
  const events = await app.evaluate(() => (globalThis as unknown as { __inkmindProgress?: Array<{ at: number; payload: Record<string, unknown> }> }).__inkmindProgress ?? []) as Array<{ at: number; payload: Record<string, unknown> }>
  return events.slice(-12).map(event => {
    const payload = event.payload
    const tool = payload.toolEvent as { tool?: string; phase?: string; paramsSummary?: string; resultSummary?: string; success?: boolean } | undefined
    if (tool) {
      const params = typeof tool.paramsSummary === 'string' && tool.paramsSummary ? `(${tool.paramsSummary.slice(0, 140)})` : ''
      const result = tool.phase === 'end' && tool.resultSummary ? `[${String(tool.resultSummary).slice(0, 60)}]` : ''
      return `${tool.phase}:${tool.tool}${params}${result}`
    }
    if (typeof payload.textDelta === 'string' && payload.textDelta) return `text+${payload.textDelta.length}`
    if (typeof payload.reasoningDelta === 'string' && payload.reasoningDelta) return `think+${payload.reasoningDelta.length}`
    if (payload.turn) return `turn:${String((payload.turn as { instruction?: string }).instruction ?? '').slice(0, 30)}`
    if (payload.separator) return 'separator'
    return 'event'
  }).join(' | ')
}

/** 外层安全网阈值：产品侧看门狗（constants.pipeline.promptStall.idleMs=5 分钟）会先中止停流会话
 *  并按基础设施失败重试；这里的 12 分钟只在产品守卫也失效时才兜底中止整轮运行。 */
const PROGRESS_STALL_MS = 12 * 60_000

async function progressEventCount(app: ElectronApplication): Promise<number> {
  return app.evaluate(() => (globalThis as unknown as { __inkmindProgress?: unknown[] }).__inkmindProgress?.length ?? 0)
}

/** 运行事件（events.jsonl）：长跑进度的唯一可观察面（live run 的 units 只在单元收口后才入表） */
interface RunEvent { at: string; type: string; unitKey?: string }

async function readRunEvents(novelName: string, runId: string): Promise<RunEvent[]> {
  const file = join(await novelPath(novelName), '.inkmind', 'pipeline-runs', runId, 'events.jsonl')
  const raw = await readFile(file, 'utf-8').catch(() => '')
  const events: RunEvent[] = []
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue
    try { events.push(JSON.parse(line) as RunEvent) } catch { /* 尾部半行 */ }
  }
  return events
}

/** 停滞判定：单个单元长生成也可能十几分钟没有事件，阈值给足 40 分钟 */
const STALL_MS = 40 * 60_000

/** 等运行进入终态；每 15s 用事件日志打一行进度（长跑可观察），停滞或超时即抛并中止运行 */
async function waitRunTerminal(page: Page, novelId: string, novelName: string, runId: string, timeoutMs: number): Promise<RunJson> {
  const started = Date.now()
  let lastLog = 0
  let lastEventCount = 0
  let lastEventAt = Date.now()
  let lastProgressCount = 0
  let lastProgressAt = Date.now()
  for (;;) {
    const run = (await pipeOf(page).detail(novelId, runId)).run as RunJson | null
    if (run?.finishedAt) return run
    if (Date.now() - lastLog > 15_000) {
      lastLog = Date.now()
      const events = await readRunEvents(novelName, runId)
      if (events.length > lastEventCount) {
        lastEventCount = events.length
        lastEventAt = Date.now()
      }
      const progressCount = await progressEventCount(session.app)
      if (progressCount > lastProgressCount) {
        lastProgressCount = progressCount
        lastProgressAt = Date.now()
      }
      const finished = events.filter(event => event.type === 'unit-settled').length
      const last = events[events.length - 1]
      const progress = await readProgressSummary(session.app)
      console.log(`[real-pipeline] run=${runId} status=${run?.status ?? '未落记录'} 已收口单元=${finished} 最近事件=${last ? `${last.type}@${last.at}` : '(无)'} 用时=${Math.round((Date.now() - started) / 1000)}s`)
      console.log(`[real-pipeline]   最近进度：${progress || '(无)'}`)
    }
    if (Date.now() - lastProgressAt > PROGRESS_STALL_MS) {
      const progress = await readProgressSummary(session.app)
      await pipeOf(page).abort(novelId, runId).catch(() => undefined)
      throw new Error(`运行卡死：${Math.round(PROGRESS_STALL_MS / 60_000)} 分钟无任何流式/工具事件，已中止（runId=${runId}；最近进度：${progress || '无'}）`)
    }
    if (Date.now() - lastEventAt > STALL_MS) {
      const events = await readRunEvents(novelName, runId)
      const tail = events.slice(-8).map(event => `${event.type}${event.unitKey ? `(${event.unitKey})` : ''}`).join(' → ')
      const progress = await readProgressSummary(session.app)
      await pipeOf(page).abort(novelId, runId).catch(() => undefined)
      throw new Error(`运行停滞：${Math.round(STALL_MS / 60_000)} 分钟内无新事件，已中止（runId=${runId}；最近事件：${tail || '无'}；最近进度：${progress || '无'}）`)
    }
    if (Date.now() - started > timeoutMs) {
      const events = await readRunEvents(novelName, runId)
      const tail = events.slice(-8).map(event => `${event.type}${event.unitKey ? `(${event.unitKey})` : ''}`).join(' → ')
      const progress = await readProgressSummary(session.app)
      await pipeOf(page).abort(novelId, runId).catch(() => undefined)
      throw new Error(`等待运行收尾超时（${Math.round(timeoutMs / 1000)}s，runId=${runId}；最近事件：${tail || '无'}；最近进度：${progress || '无'}）`)
    }
    await new Promise(resolve => setTimeout(resolve, 2_000))
  }
}

async function dumpRun(name: string, run: RunJson): Promise<void> {
  await mkdir(e2eResultsRoot, { recursive: true })
  await writeFile(join(e2eResultsRoot, `${name}.json`), JSON.stringify(run, null, 2), 'utf-8').catch(() => undefined)
}

async function novelPath(novelName: string): Promise<string> {
  return novelDir(session, novelName)
}

/** 递归收集 正文/ 下全部 .txt（章纲可带卷子目录） */
async function bodyFiles(novelName: string): Promise<string[]> {
  const root = join(await novelPath(novelName), '正文')
  const out: string[] = []
  const walk = async (dir: string): Promise<void> => {
    for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) await walk(full)
      else if (entry.name.endsWith('.txt')) out.push(relative(root, full).replace(/\\/g, '/'))
    }
  }
  await walk(root)
  return out.sort()
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path)
    return true
  } catch {
    return false
  }
}

async function expectNonEmptyFile(path: string, label: string): Promise<void> {
  const text = await readFile(path, 'utf-8').catch(() => null)
  expect(text, `${label} 应存在且可读：${path}`).not.toBeNull()
  expect((text ?? '').trim().length, `${label} 不应为空`).toBeGreaterThan(0)
}

interface ChapterOutlineEntry {
  label: string
  path: string
}

/** 章纲文件条目（一章一个文件；.md/.mind/.tl 均认，分卷时含 `卷名/` 前缀） */
async function chapterOutlineEntries(novelName: string): Promise<ChapterOutlineEntry[]> {
  const root = join(await novelPath(novelName), '章纲')
  const out: ChapterOutlineEntry[] = []
  const allowed = outlineExtensions()
  const walk = async (dir: string): Promise<void> => {
    for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) await walk(full)
      else if (allowed.some(ext => entry.name.toLowerCase().endsWith(ext.toLowerCase())) && parseChapterNumber(entry.name) !== null) {
        const rel = relative(root, full).replace(/\\/g, '/')
        out.push({ label: rel.replace(/\.[^./]+$/, ''), path: full })
      }
    }
  }
  await walk(root)
  return out.sort((a, b) => a.label.localeCompare(b.label, 'zh-CN', { numeric: true }))
}

async function chapterOutlineLabels(novelName: string): Promise<string[]> {
  return (await chapterOutlineEntries(novelName)).map(entry => entry.label)
}

async function chapterOutlinePath(novelName: string, label: string): Promise<string | undefined> {
  return (await chapterOutlineEntries(novelName)).find(entry => entry.label === label)?.path
}

/** 测试夹具：补足章纲（模型生成的章数由内容决定，样本集需要固定下限） */
async function ensureChapterOutlines(novelName: string, count: number): Promise<string[]> {
  const root = join(await novelPath(novelName), '章纲')
  let labels = await chapterOutlineLabels(novelName)
  for (let n = labels.length + 1; n <= count; n += 1) {
    const label = `${String(n).padStart(4, '0')}-续章${n}`
    const file = join(root, `${label}.md`)
    await mkdir(dirname(file), { recursive: true })
    await writeFile(file, `# 第${n}章 续章${n}\n\n（测试夹具补足的章纲）\n`, 'utf-8')
    labels.push(label)
  }
  labels = labels.sort()
  return labels
}

/** 测试夹具：把章纲裁到样本上限（整书范围按章纲数展开） */
async function capChapterOutlines(novelName: string, max: number): Promise<string[]> {
  const entries = await chapterOutlineEntries(novelName)
  for (const entry of entries.slice(max)) await rm(entry.path, { force: true })
  return entries.slice(0, max).map(entry => entry.label)
}

/** 章纲配套文件路径（stem 为清单标签，可能带卷子目录） */
function stemOf(bodyRel: string): string {
  return bodyRel.replace(/\.txt$/, '')
}

async function shaOf(path: string): Promise<string> {
  return createHash('sha256').update(await readFile(path)).digest('hex')
}

test.beforeAll(async () => {
  realModel = await resolveRealModelTarget()
  console.log(`[real-model] 目标：${realModel ? `${realModel.lane}/${realModel.modelId}` : '(不可用)'}`)
  test.skip(!realModel, '未注入可用的 provider 模型目标（INKMIND_TEST_LLM_BASE_URL/_MODEL_ID）')

  session = await launchElectronSession('pipeline-real')
  // 先播种真实模型（工作空间尚无任何会话，供应商条目与绑定一次到位）
  await seedRealModelConfig(session, realModel!)

  // 建书走默认（空白骨架）：避开建书对话框模板下拉的动画抖动；随后经 IPC 用出厂模板区块建流水线，
  // 与建书路径的 createPipelineFromTemplate 同源（同一份 defaults 模板区块，只改运行数据）
  await createNovelViaUI(session.page, SMOKE_NOVEL)
  await createNovelViaUI(session.page, LONG_NOVEL)

  const openNovel = async (name: string): Promise<Page> => {
    const opening = session.app.waitForEvent('window')
    await session.page.locator('.novel-card').filter({ hasText: name }).getByRole('button', { name: '打开' }).click()
    const page = await opening
    await expect(page.locator('.workspace-shell')).toBeVisible({ timeout: 20_000 })
    return page
  }
  wsSmoke = await openNovel(SMOKE_NOVEL)
  ws = await openNovel(LONG_NOVEL)
  // 主进程进度探针：运行中事件只经 webContents.send 推渲染层，挂起诊断需要主进程侧留痕
  await installProgressTap(session.app)
  smokeNovelId = await wsSmoke.evaluate(() => {
    const matched = location.hash.match(/\/novel\/(.+)/)
    return matched ? decodeURIComponent(matched[1]) : ''
  })
  longNovelId = await ws.evaluate(() => {
    const matched = location.hash.match(/\/novel\/(.+)/)
    return matched ? decodeURIComponent(matched[1]) : ''
  })
  expect(smokeNovelId && longNovelId).toBeTruthy()

  // 经出厂模板区块建流水线（与建书路径同源）：只改运行数据，不改代码
  const createFromTemplate = async (page: Page, novelId: string, templateId: string, name: string): Promise<string> => {
    const templates = (await page.evaluate(async () => window.inkmind.pipeline.templates())).templates as unknown as Array<{ id: string; description: string; blocks: unknown[] }>
    const template = templates.find(item => item.id === templateId)
    expect(template, `出厂模板 ${templateId} 应在工作空间模板清单中`).toBeTruthy()
    const created = await page.evaluate(async (payload) => window.inkmind.pipeline.create(payload as Parameters<typeof window.inkmind.pipeline.create>[0]), {
      novelId,
      name,
      description: template!.description,
      blocks: template!.blocks,
    })
    return created.pipeline.id
  }
  smokePipelineId = await createFromTemplate(wsSmoke, smokeNovelId, 'template-ultra-short', `${SMOKE_NOVEL}·超短`)
  longPipelineId = await createFromTemplate(ws, longNovelId, 'template-long-form', `${LONG_NOVEL}·长篇`)
  expect(smokePipelineId && longPipelineId).toBeTruthy()
})

test.afterAll(async () => {
  // 主进程日志留档（长跑排障：模型调用/重试/单元收口全在 logs/ 下）
  if (session) {
    try {
      const logDir = join(session.workspaceRoot, 'logs')
      for (const file of await readdir(logDir).catch(() => [] as string[])) {
        const content = await readFile(join(logDir, file), 'utf-8').catch(() => null)
        if (content !== null) await writeFile(join(e2eResultsRoot, `real-pipeline-main-${file}`), content, 'utf-8').catch(() => undefined)
      }
    } catch { /* 留档失败不影响结论 */ }
  }
  // 成稿留档：整份小说目录复制到 logs/ 供人工核对（含设计、章纲、正文、台账、发版资料）
  if (session) {
    for (const [novelName, label] of [[LONG_NOVEL, `real-pipeline-${STAMP}`], [SMOKE_NOVEL, `real-pipeline-smoke-${STAMP}`]] as const) {
      try {
        const source = await novelPath(novelName).catch(() => '')
        if (source && await exists(join(source, '正文'))) {
          const target = join('logs', label)
          await cp(source, target, { recursive: true }).catch(error => console.warn('[real-pipeline] 成稿复制失败：', error))
          console.log(`[real-pipeline] 成稿已复制到 ${target}`)
        }
      } catch { /* 留档失败不影响结论 */ }
    }
  }
  await closeElectronSession(session)
})

test('T0 设计→章纲：从零开书直接启动，设计层与章纲由真实模型产出', async () => {
  test.setTimeout(90 * 60_000)
  const probe = await probeRealModel()
  test.skip(!probe.ready, probe.reason)

  // limit=0：正文循环零单元；章纲批量任务照常运行，由模板把一章一个文件写进 章纲/，
  // T1 才能在编译期按章纲枚举正文单元（编译发生在运行开始，故章纲必须先于正文一轮落盘）。
  const { runId } = await pipeOf(ws).run(longNovelId, longPipelineId, { params: { limit: 0 } })
  const run = await waitRunTerminal(ws, longNovelId, LONG_NOVEL, runId, 80 * 60_000)
  await dumpRun('real-T0-run', run)
  console.log(`[real-pipeline] T0 终态=${run.status} 失败=${run.stats?.failedUnits ?? '?'} 模型会话=${run.stats?.modelCalls ?? '?'}`)
  assertNoFailures(run)
  expect(['completed', 'partial', 'completed_with_warnings'], `运行终态（${run.terminalReason ?? ''}）`).toContain(run.status)

  const dir = await novelPath(LONG_NOVEL)
  await expectNonEmptyFile(join(dir, '总纲', '00-总纲.md'), '总纲')
  const worldviewDir = join(dir, '设计', '世界观')
  const worldviewFiles = (await readdir(worldviewDir).catch(() => [])).filter(name => name.endsWith('.md'))
  expect(worldviewFiles.length, '世界观应至少产出一份 .md').toBeGreaterThan(0)
  const characterDir = join(dir, '设计', '角色设计')
  // 角色设计文档 = 人的 .md：一篇一个人物，索引前缀（00-）文件是目录说明不算角色
  const characterDocs = (await readdir(characterDir).catch(() => [])).filter(name => name.endsWith('.md') && !name.startsWith('00-'))
  expect(characterDocs.length, '角色设计应至少产出一份角色设计文档').toBeGreaterThan(0)
  await expectNonEmptyFile(join(characterDir, '00-角色索引.md'), '角色索引')
  const labels = await chapterOutlineLabels(LONG_NOVEL)
  expect(labels.length, `章纲应至少 3 章（实际 ${labels.length}）：${labels.join('、')}`).toBeGreaterThanOrEqual(3)
  expect(await exists(join(dir, '总纲', '章节清单.md')), '新模型不再生成章节清单').toBe(false)
  console.log(`[real-pipeline] T0 章纲 ${labels.length} 章：${labels.join('、')}`)
})

test('T1 从设计到黄金三章：长篇模板 limit=3 全流程', async () => {
  test.setTimeout(150 * 60_000)
  const probe = await probeRealModel()
  test.skip(!probe.ready, probe.reason)

  // 章纲至少三章（内容决定的章数由测试夹具兜底），正文循环按章纲枚举
  await ensureChapterOutlines(LONG_NOVEL, 3)
  // 幂等取数：重试（真实模型偶发无产出/工具参数错）只补差集，总数仍是 3
  const existing = (await bodyFiles(LONG_NOVEL)).length
  const need = Math.max(0, 3 - existing)
  const { runId } = await pipeOf(ws).run(longNovelId, longPipelineId, { params: { limit: need, only: 'missing' } })
  const run = await waitRunTerminal(ws, longNovelId, LONG_NOVEL, runId, 140 * 60_000)
  await dumpRun('real-T1-run', run)
  console.log(`[real-pipeline] T1 终态=${run.status} 失败=${run.stats?.failedUnits ?? '?'} 模型会话=${run.stats?.modelCalls ?? '?'}`)
  assertNoFailures(run)
  expect(['completed', 'partial', 'completed_with_warnings'], `运行终态（${run.terminalReason ?? ''}）`).toContain(run.status)

  // 设计层产物
  const dir = await novelPath(LONG_NOVEL)
  await expectNonEmptyFile(join(dir, '总纲', '00-总纲.md'), '总纲')
  expect((await chapterOutlineLabels(LONG_NOVEL)).length, '章纲至少三章').toBeGreaterThanOrEqual(3)
  const worldviewDir = join(dir, '设计', '世界观')
  const worldviewFiles = (await readdir(worldviewDir).catch(() => [])).filter(name => name.endsWith('.md'))
  expect(worldviewFiles.length, '世界观应至少产出一份 .md').toBeGreaterThan(0)
  await expectNonEmptyFile(join(worldviewDir, worldviewFiles[0]), '世界观文件')
  const characterDir = join(dir, '设计', '角色设计')
  const characterDocs = (await readdir(characterDir).catch(() => [])).filter(name => name.endsWith('.md') && !name.startsWith('00-'))
  expect(characterDocs.length, '角色设计应至少产出一份角色设计文档').toBeGreaterThan(0)
  await expectNonEmptyFile(join(characterDir, '00-角色索引.md'), '角色索引')

  // 黄金三章：正文恰好 3 章，且逐章配套章纲；台账由逐章回填产出
  const bodies = await bodyFiles(LONG_NOVEL)
  expect(bodies, '应恰好写定前三章').toHaveLength(3)
  for (const rel of bodies) {
    const text = await readFile(join(dir, '正文', rel), 'utf-8')
    expect(text.trim().length, `${rel} 不应为空`).toBeGreaterThan(1000)
    expect(text).not.toContain('{{')
    const outlinePath = await chapterOutlinePath(LONG_NOVEL, stemOf(rel))
    expect(outlinePath, `章纲 ${stemOf(rel)} 应存在且格式可为 .md/.mind/.tl`).toBeTruthy()
    await expectNonEmptyFile(outlinePath!, `章纲 ${stemOf(rel)}`)
  }
  await expectNonEmptyFile(join(dir, '伏笔', '伏笔台账.md'), '伏笔台账')
  console.log(`[real-pipeline] T1 成稿章节：${bodies.join('、')}`)
})

test('T2 续写到前五章：only=missing 只补 4、5 章，前三章逐字未动', async () => {
  test.setTimeout(120 * 60_000)
  const probe = await probeRealModel()
  test.skip(!probe.ready, probe.reason)

  // 整书样本书界定：章纲超过上限即截断（后续 T3 全范围 = 整本样本书）；不足 5 章按测试夹具补足
  let labels = await capChapterOutlines(LONG_NOVEL, BOOK_SAMPLE_MAX)
  if (labels.length > BOOK_SAMPLE_MAX) labels = labels.slice(0, BOOK_SAMPLE_MAX)
  if (labels.length < 5) labels = await ensureChapterOutlines(LONG_NOVEL, 5)
  expect((await chapterOutlineLabels(LONG_NOVEL)).length).toBeGreaterThanOrEqual(5)

  const dir = await novelPath(LONG_NOVEL)
  const before = new Map<string, string>()
  for (const rel of await bodyFiles(LONG_NOVEL)) before.set(rel, await shaOf(join(dir, '正文', rel)))
  // 「前五章」= 总数到 5：运行 limit 在「仅缺失」筛选之后生效，故续写数 = 5 - 已有章节数
  const need = Math.max(0, 5 - before.size)

  const { runId } = await pipeOf(ws).run(longNovelId, longPipelineId, { params: { limit: need, only: 'missing' } })
  const run = await waitRunTerminal(ws, longNovelId, LONG_NOVEL, runId, 110 * 60_000)
  await capChapterOutlines(LONG_NOVEL, BOOK_SAMPLE_MAX)
  await dumpRun('real-T2-run', run)
  console.log(`[real-pipeline] T2 终态=${run.status} 失败=${run.stats?.failedUnits ?? '?'} 模型会话=${run.stats?.modelCalls ?? '?'}`)
  assertNoFailures(run)
  expect(['completed', 'partial', 'completed_with_warnings'], `运行终态（${run.terminalReason ?? ''}）`).toContain(run.status)

  const after = await bodyFiles(LONG_NOVEL)
  expect(after, '前五章应全部落盘').toHaveLength(5)
  for (const [rel, hash] of before) {
    expect(await shaOf(join(dir, '正文', rel)), `已有章节 ${rel} 不得被重写`).toBe(hash)
  }
  console.log(`[real-pipeline] T2 成稿章节：${after.join('、')}`)
})

test('T3 整本书（样本书 ≤6 章）：全范围不设 limit，封面与发版资料齐备', async () => {
  test.setTimeout(150 * 60_000)
  const probe = await probeRealModel()
  test.skip(!probe.ready, probe.reason)

  const labels = await capChapterOutlines(LONG_NOVEL, BOOK_SAMPLE_MAX)
  const expected = labels.length
  expect(expected, '样本书至少要有章节').toBeGreaterThan(0)

  const { runId } = await pipeOf(ws).run(longNovelId, longPipelineId, { params: { only: 'missing' } })
  const run = await waitRunTerminal(ws, longNovelId, LONG_NOVEL, runId, 140 * 60_000)
  await capChapterOutlines(LONG_NOVEL, BOOK_SAMPLE_MAX)
  await dumpRun('real-T3-run', run)
  console.log(`[real-pipeline] T3 终态=${run.status} 失败=${run.stats?.failedUnits ?? '?'} 模型会话=${run.stats?.modelCalls ?? '?'}`)
  assertNoFailures(run)
  expect(['completed', 'partial', 'completed_with_warnings'], `运行终态（${run.terminalReason ?? ''}）`).toContain(run.status)

  const dir = await novelPath(LONG_NOVEL)
  const bodies = await bodyFiles(LONG_NOVEL)
  expect(bodies.length, `整本样本书应写满 ${expected} 章`).toBe(expected)

  // 末尾阶段：封面提示词与发版资料（模板最后两个任务）
  await expectNonEmptyFile(join(dir, '设计', '封面设计', '封面提示词.md'), '封面提示词')
  await expectNonEmptyFile(join(dir, '设计', '发版介绍', '发版资料.md'), '发版资料')
  console.log(`[real-pipeline] T3 整书成稿 ${bodies.length} 章：${bodies.join('、')}`)
})

test('S1 真实模型冒烟：超短模板（成篇 → 语言质感重写）', async () => {
  test.setTimeout(30 * 60_000)
  const probe = await probeRealModel()
  test.skip(!probe.ready, probe.reason)

  const { runId } = await pipeOf(wsSmoke).run(smokeNovelId, smokePipelineId, {
    params: { input: '一个雨夜，修表匠在旧钟里发现一封写给三十年后的信。' },
  })
  const run = await waitRunTerminal(wsSmoke, smokeNovelId, SMOKE_NOVEL, runId, 20 * 60_000)
  await dumpRun('real-smoke-run', run)
  console.log(`[real-pipeline] S1 终态=${run.status} 失败=${run.stats?.failedUnits ?? '?'} 模型会话=${run.stats?.modelCalls ?? '?'}`)
  assertNoFailures(run)
  expect(['completed', 'partial', 'completed_with_warnings'], `运行终态（${run.terminalReason ?? ''}）`).toContain(run.status)

  const body = join(await novelPath(SMOKE_NOVEL), '正文', '正文.txt')
  await expectNonEmptyFile(body, '成篇稿')
  const text = await readFile(body, 'utf-8')
  expect(text.length, '成篇稿应有实质内容（超短篇不套单章字数区间）').toBeGreaterThan(1200)
  expect(text).not.toContain('{{')
})
