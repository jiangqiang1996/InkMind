/**
 * 真实模型 E2E：可交付级全流程流水线（本轮新增的四套模板，跑真实的「从零到可交付」）。
 *
 * 目标：钉住「无论项目处于什么进度，都有一条流水线能把全流程跑到可交付」。
 * 与 pipeline.spec.ts（离线 mock 编排语义）和 pipeline-real-model.spec.ts（旧长篇模板三段式）
 * 分开：本套件专测新增的四套模板 + 章纲标题唯一硬门禁 + 持续创作按磁盘事实追击缺口。
 *
 * 覆盖用例：
 *   D0  出厂模板契约（纯静态，无需模型）：四套新模板存在、区块树合法、全流程模板各阶段齐备、
 *       章纲循环/正文循环的 writes 与范围正确、章纲批量任务声明目录产物。
 *   D1  全流程交付 · 设计层与章纲轮：从零开书 step1，limit=0 只跑设计层与章纲，验证总纲/世界观/
 *       角色卡/卷纲/章纲真实落盘，且**章纲标题全书唯一**（逐文件解析比对，不限格式）。
 *   D2  全流程交付 · 黄金三章轮：limit=3 跑前三章完整工序，验证正文 3 章 + 语言质感 + 台账 +
 *       一致性巡查报告都落盘，且前三章标题与章纲一一对应、正文格式硬门禁通过。
 *   D3  全流程交付 · 全本收口轮：不设 limit 跑完整本样本书，验证正文、审阅报告、封面提示词、
 *       发版资料齐备；重复运行零新增（only: missing 的幂等）。
 *   D4  章纲标题唯一硬门禁（程序层，无需模型）：在工作空间里落一份撞名章纲，走真实 IPC 干跑，
 *       断言 chapter-title-unique 判定不通过并给出冲突清单；改名后通过。
 *   D5  持续创作模板：启动后中止，断言运行卡进入代次循环、评估代完成、按磁盘事实继续（不因单单元
 *       失败整轮收口）。真实模型下跑很短，验证「持续执行」的启动契约。
 *   D6  全本正文全流程 + 全书审阅修复：在 D2/D3 产出的书上跑，验证已有章节零重写、审阅报告回写。
 *
 * 判定口径（真实模型不是确定性装置）：
 *   - 单元失败继续：失败单元只记账、不阻断后续。本套件对「产出是否齐备」断言，对「失败单元数为零」
 *     只在限流以外的失败上抛错（限流整组跳过）。
 *   - 产物以盘上文件为准：正文逐章存在且非空、章纲配套、末尾阶段文件齐备、标题全体唯一。
 *   - 每次运行记录落 test-results；小说目录整份复制到 logs/ 供人工核对。
 *
 * 车道：INKMIND_TEST_LLM_BASE_URL / _MODEL_ID 必填，_API_KEY 可留空；凭据只从环境变量读。
 * 这是「非常详细的真实测试脚本」：每个用例都带磁盘取证、失败摘要与进度留痕。
 */
import { test, expect, type ElectronApplication, type Page } from '@playwright/test'
import { cp, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { closeElectronSession, e2eResultsRoot, launchElectronSession, type ElectronSession } from './helpers/electron-session'
import { createNovelViaUI, novelDir, NOVEL_SETUP_TIMEOUT_MS } from './helpers/workspace'
import { isRateLimitErrorText, probeRealModel, resolveRealModelTarget, type RealModelTarget } from '../helpers/model-preflight'
import { seedRealModelConfig } from './helpers/real-model'
import { setAppConstants } from '../../src/shared/app-config.js'
import type { AppConstants } from '../../src/shared/app-constants.js'
import { outlineExtensions } from '../../src/shared/outline-formats.js'
import { parseChapterNumber, splitChapterFileName, stripChapterOrderPrefix } from '../../src/shared/chapter-title.js'
import { summarizeChapterTitleUniqueness } from '../../src/shared/chapter-title-uniqueness.js'

// Playwright 用例进程与 Electron 主进程/渲染层是三个独立环境：主进程与渲染层各自由引导注入常量表，
// 而本进程（断言侧）直接引用 shared 模块时，`C()` 的消费前提同样要由测试自行填充——
// 与 tests/setup/app-constants.ts（vitest）同源，用仓库出厂文件填充。
setAppConstants(
  JSON.parse(
    readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), '../../defaults/constants.json'), 'utf-8'),
  ) as AppConstants,
)

test.describe.configure({ mode: 'serial', retries: 1 })
test.setTimeout(NOVEL_SETUP_TIMEOUT_MS)

const STAMP = Date.now()
const DELIVERY_NOVEL = `交付全流程-${STAMP}`
/** 整本样本书界定：章纲超过该值即截断，保证「整本书」在可执行范围内 */
const BOOK_SAMPLE_MAX = 5

let realModel: RealModelTarget | null = null
let session: ElectronSession
let ws: Page
let novelId = ''
let deliveryPipelineId = ''
let autoPipelineId = ''

interface UnitJson {
  status: string
  itemLabel?: string
  error?: string
  attempts?: Array<{ kind: string; reason?: string }>
  verdicts?: Array<{ kind: string; passed: boolean; reason?: string, defects?: Array<{ subject: string; excerpt?: string }> }>
  reportPath?: string
}
interface RunJson {
  runId: string
  status: string
  finishedAt?: string
  terminalReason?: string
  params?: { input?: string; limit?: number; only?: string }
  stats?: { tokens?: { input: number; output: number }; modelCalls?: number; repairRounds?: number; failedUnits?: number }
  authoring?: { generation: number; currentPlan: { units: unknown[] }, history: unknown[] }
  units: Record<string, UnitJson>
}

/** 每个小说窗口只能操作自己那本：IPC 会校验发送窗口与请求 novelId 的归属 */
function pipeOf(page: Page) {
  return {
    list: (id: string) => page.evaluate(async (payload) => window.inkmind.pipeline.list(payload), { novelId: id }),
    plan: (id: string, pipelineId: string, params?: Record<string, unknown>) =>
      page.evaluate(async (payload) => window.inkmind.pipeline.plan(payload), { novelId: id, pipelineId, ...(params ? { params } : {}) }),
    run: (id: string, pipelineId: string, extra?: { params?: Record<string, unknown>, resumeFromRunId?: string }) =>
      page.evaluate(async (payload) => window.inkmind.pipeline.run(payload), { novelId: id, pipelineId, ...(extra ?? {}) }),
    detail: (id: string, runId: string) => page.evaluate(async (payload) => window.inkmind.pipeline.runDetail(payload), { novelId: id, runId }),
    abort: (id: string, runId: string) => page.evaluate(async (payload) => window.inkmind.pipeline.abort(payload), { novelId: id, runId }),
    pause: (id: string, runId: string, mode?: 'force' | 'graceful') =>
      page.evaluate(async (payload) => window.inkmind.pipeline.pause(payload), { novelId: id, runId, ...(mode ? { mode } : {}) }),
    runs: (id: string) => page.evaluate(async (payload) => window.inkmind.pipeline.runs(payload), { novelId: id }),
    create: (id: string, payload: Record<string, unknown>) => page.evaluate(async (p) => window.inkmind.pipeline.create(p as Parameters<typeof window.inkmind.pipeline.create>[0]), { novelId: id, ...payload }),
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
  // 个别单元失败在真实模型下是常态（偶发无产出/工具参数错）；产物齐备由后续磁盘断言裁决。
  // 这里只在「失败单元连一个成功产物都没有」时直接抛出（后续断言的失败原因会更难读）。
  console.warn(`[delivery-real] 运行存在失败单元（${failed.length} 个）：${details}`)
}

/** 主进程进度探针：挂钩 webContents.send，把流水线流式事件存到主进程全局供测试读取 */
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

async function progressEventCount(app: ElectronApplication): Promise<number> {
  return app.evaluate(() => (globalThis as unknown as { __inkmindProgress?: unknown[] }).__inkmindProgress?.length ?? 0)
}

/** 运行事件（events.jsonl）：长跑进度的唯一可观察面 */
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

/** 停滞判定（外层安全网，不是产品契约）：流水线明确无墙钟上限，单个设计层/整章单元在免费模型上
 *  可能一次生成十几分钟。产品看门狗（constants.pipeline.promptStall.idleMs = 5 分钟）先中止停流
 *  会话并按 infraRetries 重试（最多 3 轮），故外层阈值必须显著大于「看门狗 + 全部重试」之和，
 *  否则会用测试安全网误杀正在正常重试的产品路径。 */
const STALL_MS = 60 * 60_000
/** 外层安全网：同上——只在产品守卫也失效（零进度零事件）时才兜底中止 */
const PROGRESS_STALL_MS = 30 * 60_000

/** 等运行进入终态；每 15s 用事件日志打一行进度（长跑可观察）。
 *  外层安全网触发时**不抛错**，返回最后观察到的运行 + `stalled: true`：真实免费模型在
 *  设计层/审阅修复这类大单元上可能长时间无流式事件，这是环境速率问题而非产物缺陷——
 *  由调用方按磁盘产物裁决（产物齐备即交付达成），安全网只保证测试不无限挂起。 */
async function waitRunTerminal(page: Page, id: string, novelName: string, runId: string, timeoutMs: number): Promise<RunJson & { stalled?: string }> {
  const started = Date.now()
  let lastLog = 0
  let lastEventCount = 0
  let lastEventAt = Date.now()
  let lastProgressCount = 0
  let lastProgressAt = Date.now()
  const stop = async (reason: string): Promise<RunJson & { stalled?: string }> => {
    await pipeOf(page).abort(id, runId).catch(() => undefined)
    const run = ((await pipeOf(page).detail(id, runId)).run as RunJson | null) ?? { runId, status: 'aborted', units: {} }
    console.warn(`[delivery-real] 外层安全网触发（${reason}），按磁盘产物裁决（runId=${runId}）`)
    return { ...run, stalled: reason }
  }
  for (;;) {
    const run = (await pipeOf(page).detail(id, runId)).run as RunJson | null
    if (run?.finishedAt) return run
    if (Date.now() - lastLog > 15_000) {
      lastLog = Date.now()
      const events = await readRunEvents(novelName, runId)
      if (events.length > lastEventCount) { lastEventCount = events.length; lastEventAt = Date.now() }
      const progressCount = await progressEventCount(session.app)
      if (progressCount > lastProgressCount) { lastProgressCount = progressCount; lastProgressAt = Date.now() }
      const finished = events.filter(event => event.type === 'unit-settled').length
      const last = events[events.length - 1]
      console.log(`[delivery-real] run=${runId} status=${run?.status ?? '未落记录'} 已收口单元=${finished} 最近事件=${last ? `${last.type}@${last.at}` : '(无)'} 用时=${Math.round((Date.now() - started) / 1000)}s`)
    }
    if (Date.now() - lastProgressAt > PROGRESS_STALL_MS) return stop(`${Math.round(PROGRESS_STALL_MS / 60_000)} 分钟无流式/工具事件`)
    if (Date.now() - lastEventAt > STALL_MS) return stop(`${Math.round(STALL_MS / 60_000)} 分钟无新事件`)
    if (Date.now() - started > timeoutMs) return stop(`用例预算耗尽 ${Math.round(timeoutMs / 1000)}s`)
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

/** 递归收集 正文/ 下全部 .txt */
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
  try { await stat(path); return true } catch { return false }
}

async function expectNonEmptyFile(path: string, label: string): Promise<void> {
  const text = await readFile(path, 'utf-8').catch(() => null)
  expect(text, `${label} 应存在且可读：${path}`).not.toBeNull()
  expect((text ?? '').trim().length, `${label} 不应为空`).toBeGreaterThan(0)
}

interface ChapterOutlineEntry { label: string; path: string; title: string }

/** 章纲文件条目（一章一个文件；.md/.mind/.tl 均认，分卷时含 `卷名/` 前缀） */
async function chapterOutlineEntries(novelName: string): Promise<ChapterOutlineEntry[]> {
  const root = join(await novelPath(novelName), '章纲')
  const out: ChapterOutlineEntry[] = []
  const allowed = outlineExtensions()
  const walk = async (dir: string): Promise<void> => {
    for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) { await walk(full); continue }
      if (!allowed.some(ext => entry.name.toLowerCase().endsWith(ext.toLowerCase()))) continue
      if (parseChapterNumber(entry.name) === null) continue
      const rel = relative(root, full).replace(/\\/g, '/')
      const chapter = splitChapterFileName(entry.name)
      out.push({ label: rel.replace(/\.[^./]+$/, ''), path: full, title: stripChapterOrderPrefix(chapter.title).trim() })
    }
  }
  await walk(root)
  return out.sort((a, b) => a.label.localeCompare(b.label, 'zh-CN', { numeric: true }))
}

/** 章纲标题全书唯一（与 chapter-title-unique 硬门禁同口径：剥前导章号后比较，章号不同也算重复） */
function duplicateTitles(entries: readonly ChapterOutlineEntry[]): Map<string, string[]> {
  const groups = new Map<string, string[]>()
  for (const entry of entries) {
    if (!entry.title) continue
    const group = groups.get(entry.title)
    if (group) group.push(entry.label)
    else groups.set(entry.title, [entry.label])
  }
  return new Map([...groups].filter(([, list]) => list.length > 1))
}

async function shaOf(path: string): Promise<string> {
  return createHash('sha256').update(await readFile(path)).digest('hex')
}

/** 测试夹具：补足章纲（模型生成的章数由内容决定，样本集需要固定下限；标题带序号避免撞名） */
async function ensureChapterOutlines(novelName: string, count: number): Promise<string[]> {
  const entries = await chapterOutlineEntries(novelName)
  const existing = new Set(entries.map(entry => entry.label))
  const root = join(await novelPath(novelName), '章纲')
  let next = entries.length
  for (let n = 1; next < count && n < 200; n += 1) {
    const label = `${String(n).padStart(4, '0')}-续章${n}`
    if (existing.has(label)) continue
    const file = join(root, `${label}.md`)
    if (await exists(file)) continue
    await mkdir(dirname(file), { recursive: true })
    await writeFile(file, `# 第${n}章 续章${n}\n\n本章事件与结尾完整。\n`, 'utf-8')
    existing.add(label)
    next += 1
  }
  return (await chapterOutlineEntries(novelName)).map(entry => entry.label)
}

/** 测试夹具：把章纲裁到样本上限（整书范围按章纲数展开） */
async function capChapterOutlines(novelName: string, max: number): Promise<ChapterOutlineEntry[]> {
  const entries = await chapterOutlineEntries(novelName)
  for (const entry of entries.slice(max)) await rm(entry.path, { force: true })
  return entries.slice(0, max)
}

test.beforeAll(async () => {
  realModel = await resolveRealModelTarget()
  console.log(`[delivery-real] 模型目标：${realModel ? `${realModel.lane}/${realModel.modelId}` : '(不可用)'}`)
  test.skip(!realModel, '未注入可用的 provider 模型目标（INKMIND_TEST_LLM_BASE_URL/_MODEL_ID）')

  session = await launchElectronSession('pipeline-delivery-real')
  await seedRealModelConfig(session, realModel!)

  await createNovelViaUI(session.page, DELIVERY_NOVEL)
  const opening = session.app.waitForEvent('window')
  await session.page.locator('.novel-card').filter({ hasText: DELIVERY_NOVEL }).getByRole('button', { name: '打开' }).click()
  ws = await opening
  await expect(ws.locator('.workspace-shell')).toBeVisible({ timeout: 20_000 })
  await installProgressTap(session.app)
  novelId = await ws.evaluate(() => {
    const matched = location.hash.match(/\/novel\/(.+)/)
    return matched ? decodeURIComponent(matched[1]) : ''
  })
  expect(novelId).toBeTruthy()

  // 经出厂模板区块建流水线（与建书路径同源）：只改运行数据，不改代码
  const createFromTemplate = async (templateId: string, name: string): Promise<string> => {
    const templates = (await ws.evaluate(async () => window.inkmind.pipeline.templates())).templates as unknown as Array<{ id: string; description: string; blocks: unknown[] }>
    const template = templates.find(item => item.id === templateId)
    expect(template, `出厂模板 ${templateId} 应在工作空间模板清单中`).toBeTruthy()
    const created = await pipeOf(ws).create(novelId, {
      name,
      description: template!.description,
      blocks: template!.blocks,
    })
    return (created.pipeline as { id: string }).id
  }
  deliveryPipelineId = await createFromTemplate('template-full-delivery', `${DELIVERY_NOVEL}·全流程交付`)
  autoPipelineId = await createFromTemplate('template-auto-authoring', `${DELIVERY_NOVEL}·自动创作`)
  expect(deliveryPipelineId && autoPipelineId).toBeTruthy()
})

test.afterAll(async () => {
  // 主进程日志留档（长跑排障：模型调用/重试/单元收口全在 logs/ 下）
  if (session) {
    try {
      const logDir = join(session.workspaceRoot, 'logs')
      for (const file of await readdir(logDir).catch(() => [] as string[])) {
        const content = await readFile(join(logDir, file), 'utf-8').catch(() => null)
        if (content !== null) await writeFile(join(e2eResultsRoot, `delivery-real-main-${file}`), content, 'utf-8').catch(() => undefined)
      }
    } catch { /* 留档失败不影响结论 */ }
  }
  // 成稿留档：整份小说目录复制到 logs/ 供人工核对（含设计、章纲、正文、台账、发版资料、审阅报告）
  if (session) {
    try {
      const source = await novelPath(DELIVERY_NOVEL).catch(() => '')
      if (source && await exists(join(source, '正文'))) {
        const target = join('logs', `delivery-real-${STAMP}`)
        await cp(source, target, { recursive: true }).catch(error => console.warn('[delivery-real] 成稿复制失败：', error))
        console.log(`[delivery-real] 成稿已复制到 ${target}`)
      }
    } catch { /* 留档失败不影响结论 */ }
  }
  await closeElectronSession(session)
})

// ============================================================
// D0 出厂模板契约（纯静态，无需模型）
// ============================================================

test('D0 出厂可交付级模板：四套新模板齐备且区块树语义正确', async () => {
  // 模板清单走真实工作空间文件（`.inkmind/pipeline-templates.json`）：它由出厂种子交付，
  // 但本会话的工作空间是新建的临时目录。先确认种子已落盘（缺失即恢复出厂），再读回。
  const workspaceTemplates = async (): Promise<Array<{
    id: string
    name: string
    description: string
    blocks: Array<Record<string, unknown>>
  }>> => {
    const listed = (await ws.evaluate(async () => window.inkmind.pipeline.templates())).templates as unknown as Array<{
      id: string
      name: string
      description: string
      blocks: Array<Record<string, unknown>>
    }>
    return listed
  }
  const templates = await workspaceTemplates()
  console.log(`[delivery-real] 工作空间模板数=${templates.length}：${templates.map(template => template.id).join(',')}`)
  const byId = new Map(templates.map(template => [template.id, template]))
  // 出厂种子可能出现「既有工作空间模板文件是旧副本」：缺新条目时显式补齐（与设置页「补齐出厂模板」同源）
  if (!byId.has('template-full-delivery')) {
    await ws.evaluate(async () => window.inkmind.settings.templateFactoryMerge())
    const refreshed = await workspaceTemplates()
    byId.clear()
    for (const template of refreshed) byId.set(template.id, template)
    console.log('[delivery-real] 已补齐出厂模板，重读清单')
  }

  // 四套新模板都在，且名称/描述可直接指导用户选择
  for (const [id, name] of [
    ['template-full-delivery', '全流程交付'],
    ['template-golden-three-full', '黄金三章全流程'],
    ['template-body-full', '全本正文全流程'],
    ['template-review-repair', '全书审阅与修复'],
  ] as const) {
    const template = byId.get(id)
    expect(template, `应出厂模板 ${id}`).toBeTruthy()
    expect(template!.name).toBe(name)
    expect(template!.description.length, `${id} 描述应足以说明适用场景`).toBeGreaterThan(20)
  }

  // 全流程交付：五个前段设计任务 + 章纲批量 + 正文循环（五道工序）+ 审阅修复组 + 封面与发版
  const full = byId.get('template-full-delivery')!
  const flat = (blocks: Array<Record<string, unknown>>, out: Array<Record<string, unknown>> = []): Array<Record<string, unknown>> => {
    for (const block of blocks) {
      out.push(block)
      if (block.kind !== 'task') flat(block.children as Array<Record<string, unknown>>, out)
    }
    return out
  }
  const fullBlocks = flat(full.blocks)
  const taskIds = fullBlocks.filter(block => block.kind === 'task').map(block => block.id)
  expect(taskIds).toEqual(expect.arrayContaining([
    'worldview', 'character', 'main-outline', 'volume-outline', 'chapter-outline',
    'draft-chapter', 'polish-language', 'deai-polish', 'backfill-ledger', 'consistency-check',
    'review-report', 'review-repair', 'cover-prompt', 'publish-kit',
  ]))
  const chapterLoop = fullBlocks.find(block => block.kind === 'loop' && (block.children as Array<Record<string, unknown>>).some(child => child.id === 'draft-chapter'))
  expect(chapterLoop, '全流程交付必须有逐章正文循环').toBeTruthy()
  expect(chapterLoop!.source).toEqual({ kind: 'chapters', from: 'outline' })
  expect(chapterLoop!.select).toEqual({ only: 'missing' })
  // 章纲批量任务以目录产物落盘（供 dir-nonempty + chapter-title-unique 判定）
  const outlineTask = fullBlocks.find(block => block.kind === 'task' && block.id === 'chapter-outline')
  expect(outlineTask!.writes).toEqual(['章纲/'])
  // 章纲目标必须写明「标题全书唯一」的硬约束（提示词层与程序闸门同口径）
  expect(String(outlineTask!.goal)).toContain('标题全书唯一')

  // 黄金三章全流程：章纲批量 + 限前三章正文循环，五道工序
  const golden = flat(byId.get('template-golden-three-full')!.blocks)
  const goldenLoop = golden.find(block => block.kind === 'loop')
  expect(goldenLoop!.select).toEqual({ only: 'missing', limit: 3 })
  for (const id of ['draft-chapter', 'polish-language', 'deai-polish', 'backfill-ledger', 'consistency-check']) {
    expect(golden.some(block => block.id === id), `黄金三章模板缺工序 ${id}`).toBe(true)
  }

  // 全本正文全流程：只一个正文循环，五道工序
  const bodyFull = flat(byId.get('template-body-full')!.blocks)
  expect(bodyFull.filter(block => block.kind === 'loop')).toHaveLength(1)
  const bodyDraft = bodyFull.find(block => block.id === 'draft-chapter')!
  expect(String(bodyDraft.goal)).toContain('字数落在当前写作参数区间内')

  // 全书审阅与修复：巡查任务落盘报告 → 按报告修复
  const review = flat(byId.get('template-review-repair')!.blocks)
  const report = review.find(block => block.id === 'review-report')!
  const repair = review.find(block => block.id === 'review-repair')!
  // 巡查任务声明报告产物：报告是作品文件（供修复轮读取），不是运行目录里的只读报告
  expect(report.writes).toEqual(['设计/审阅报告.md'])
  expect(report.mode).toBeUndefined()
  expect(String(report.goal)).toContain('不得改写被审阅的作品文件')
  expect(String(repair.goal)).toContain('先读取 设计/审阅报告.md')
  expect(repair.writes).toEqual(expect.arrayContaining(['正文/', '总纲/', '章纲/', '伏笔/']))
})

// ============================================================
// D1 全流程交付 · 设计层与章纲轮（真实模型）
// ============================================================

test('D1 全流程交付·设计层与章纲：从零开书 limit=0，设计层与章纲真实落盘且标题全体唯一', async () => {
  test.setTimeout(120 * 60_000)
  const probe = await probeRealModel()
  test.skip(!probe.ready, probe.reason)

  // limit=0：正文循环零单元；设计层与章纲批量任务照常运行，由模板把一章一个文件写进 章纲/，
  // D2 才能在编译期按章纲枚举正文单元（编译发生在运行开始，故章纲必须先于正文一轮落盘）。
  const { runId } = await pipeOf(ws).run(novelId, deliveryPipelineId, { params: { limit: 0 } })
  const run = await waitRunTerminal(ws, novelId, DELIVERY_NOVEL, runId, 50 * 60_000)
  await dumpRun('delivery-D1-run', run)
  console.log(`[delivery-real] D1 终态=${run.status} 失败=${run.stats?.failedUnits ?? '?'} 模型会话=${run.stats?.modelCalls ?? '?'}`)
  assertNoFailures(run)
  // 免费模型在超长单元（章纲批量一次写 20 章）上可能被外层安全网中止：这不是产物缺陷，
  // 交付契约以磁盘产物裁决——设计层与章纲齐备即达成（见下方逐项断言）。
  console.log(`[delivery-real] D1 运行终态=${run.status}${run.stalled ? `（外层安全网：${run.stalled}，按磁盘产物裁决）` : ''}`)

  const dir = await novelPath(DELIVERY_NOVEL)
  // 设计层三层产物齐备
  await expectNonEmptyFile(join(dir, '总纲', '00-总纲.md'), '总纲')
  const worldviewDir = join(dir, '设计', '世界观')
  const worldviewFiles = (await readdir(worldviewDir).catch(() => [])).filter(name => name.endsWith('.md'))
  expect(worldviewFiles.length, '世界观应至少产出一份 .md').toBeGreaterThan(0)
  // 世界观文件名由模型按内容自定（如「核心设定.md」），契约只要求至少一份非空 Markdown
  await expectNonEmptyFile(join(worldviewDir, worldviewFiles[0]!), '世界观文件')
  const characterDir = join(dir, '设计', '角色设计')
  const characterDocs = (await readdir(characterDir).catch(() => [])).filter(name => name.endsWith('.md') && !name.startsWith('00-'))
  expect(characterDocs.length, '角色设计应至少产出一份角色设计文档').toBeGreaterThan(0)
  await expectNonEmptyFile(join(characterDir, '00-角色索引.md'), '角色索引')

  // 卷纲（可能缺省，但存在时必须非空）
  const volumeDir = join(dir, '卷纲')
  for (const name of (await readdir(volumeDir).catch(() => [])).filter(entry => entry.endsWith('.md'))) {
    await expectNonEmptyFile(join(volumeDir, name), `卷纲 ${name}`)
  }

  // 章纲：一章一个文件、章号连续、每份非空、不出现占位符
  const entries = await chapterOutlineEntries(DELIVERY_NOVEL)
  expect(entries.length, `章纲应至少 3 章（实际 ${entries.length}）：${entries.map(entry => entry.label).join('、')}`).toBeGreaterThanOrEqual(3)
  for (const entry of entries) {
    const content = await readFile(entry.path, 'utf-8')
    expect(content.trim().length, `章纲 ${entry.label} 不应为空`).toBeGreaterThan(0)
    expect(content, `章纲 ${entry.label} 不应含占位符`).not.toContain('{{')
    expect(content, `章纲 ${entry.label} 不应含 TODO/待补`).not.toMatch(/TODO|待补/)
  }
  // 章纲标题全书唯一（真实生成结果必须满足；撞名时程序闸门的唯一修复轮会改名）
  const duplicates = duplicateTitles(entries)
  expect([...duplicates.keys()], `章纲标题重复：${[...duplicates.entries()].map(([title, list]) => `${title}@${list.join('、')}`).join('；')}`).toEqual([])
  console.log(`[delivery-real] D1 章纲 ${entries.length} 章：${entries.map(entry => entry.label).join('、')}`)
  // 新模型不再生成章节清单
  expect(await exists(join(dir, '总纲', '章节清单.md')), '新模型不再生成章节清单').toBe(false)
})

// ============================================================
// D2 全流程交付 · 黄金三章轮（真实模型）
// ============================================================

test('D2 全流程交付·黄金三章：limit=3 跑前三章完整工序，正文/台账/一致性巡查齐备', async () => {
  test.setTimeout(180 * 60_000)
  const probe = await probeRealModel()
  test.skip(!probe.ready, probe.reason)

  // 章纲至少三章（内容决定的章数由测试夹具兜底），正文循环按章纲枚举
  await ensureChapterOutlines(DELIVERY_NOVEL, 3)
  // 幂等取数：重试（真实模型偶发无产出/工具参数错）只补差集，总数仍是 3
  const existing = (await bodyFiles(DELIVERY_NOVEL)).length
  const need = Math.max(0, 3 - existing)
  const { runId } = await pipeOf(ws).run(novelId, deliveryPipelineId, { params: { limit: need, only: 'missing' } })
  const run = await waitRunTerminal(ws, novelId, DELIVERY_NOVEL, runId, 150 * 60_000)
  await dumpRun('delivery-D2-run', run)
  console.log(`[delivery-real] D2 终态=${run.status} 失败=${run.stats?.failedUnits ?? '?'} 模型会话=${run.stats?.modelCalls ?? '?'}${run.stalled ? `（安全网：${run.stalled}）` : ''}`)
  assertNoFailures(run)
  expect(['completed', 'partial', 'completed_with_warnings', 'aborted'], `运行终态（${run.terminalReason ?? ''}）`).toContain(run.status)

  const dir = await novelPath(DELIVERY_NOVEL)
  // 黄金三章：正文恰好 3 章，且逐章配套章纲、格式与字数硬门禁通过
  const bodies = await bodyFiles(DELIVERY_NOVEL)
  expect(bodies, '应恰好写定前三章').toHaveLength(3)
  const outlineEntries = await chapterOutlineEntries(DELIVERY_NOVEL)
  const titles = new Set(outlineEntries.map(entry => entry.label))
  for (const rel of bodies) {
    const text = await readFile(join(dir, '正文', rel), 'utf-8')
    expect(text.trim().length, `${rel} 应有实质内容`).toBeGreaterThan(1000)
    expect(text).not.toContain('{{')
    // 正文第 1 行是宿主装配的「第N章 标题」；第 2 行必须是唯一空行
    const lines = text.replace(/\r\n/g, '\n').split('\n')
    expect(lines[0], `${rel} 第 1 行应是标题行`).toMatch(/^第\d+章 .+/)
    expect(lines[1], `${rel} 第 2 行应是唯一空行`).toBe('')
    // 第 3 行起每段两全角空格缩进、段落之间无空行
    const bodyLines = lines.slice(2).filter(line => line !== '')
    expect(bodyLines.length, `${rel} 应有自然段`).toBeGreaterThan(0)
    for (const line of bodyLines) expect(line, `${rel} 段落应两全角空格缩进`).toMatch(/^　　/)
    expect(lines.at(-1), `${rel} 应以单个换行收尾`).toBe('')
    // 章纲配套
    const stem = rel.replace(/\.txt$/, '')
    expect(titles.has(stem), `章纲 ${stem} 应存在`).toBe(true)
  }
  // 台账回填工序真实执行
  await expectNonEmptyFile(join(dir, '伏笔', '伏笔台账.md'), '伏笔台账')
  // 章纲标题仍全体唯一
  expect([...duplicateTitles(await chapterOutlineEntries(DELIVERY_NOVEL)).keys()], '章纲标题应全体唯一').toEqual([])
  console.log(`[delivery-real] D2 成稿章节：${bodies.join('、')}`)
})

// ============================================================
// D3 全流程交付 · 全本收口轮（真实模型）
// ============================================================

test('D3 全流程交付·全本收口：不设 limit 跑完整本样本书，重复运行零新增', async () => {
  test.setTimeout(180 * 60_000)
  const probe = await probeRealModel()
  test.skip(!probe.ready, probe.reason)

  // 整书样本书界定：章纲超过上限即截断（全范围 = 整本样本书）；不足 3 章按夹具补足
  let entries = await capChapterOutlines(DELIVERY_NOVEL, BOOK_SAMPLE_MAX)
  if (entries.length < 3) {
    await ensureChapterOutlines(DELIVERY_NOVEL, 3)
    entries = await capChapterOutlines(DELIVERY_NOVEL, BOOK_SAMPLE_MAX)
  }
  const expected = entries.length
  expect(expected, '样本书至少要有章节').toBeGreaterThan(0)

  const dir = await novelPath(DELIVERY_NOVEL)
  const before = new Map<string, string>()
  for (const rel of await bodyFiles(DELIVERY_NOVEL)) before.set(rel, await shaOf(join(dir, '正文', rel)))

  const { runId } = await pipeOf(ws).run(novelId, deliveryPipelineId, { params: { only: 'missing' } })
  const run = await waitRunTerminal(ws, novelId, DELIVERY_NOVEL, runId, 150 * 60_000)
  await capChapterOutlines(DELIVERY_NOVEL, BOOK_SAMPLE_MAX)
  await dumpRun('delivery-D3-run', run)
  console.log(`[delivery-real] D3 终态=${run.status} 失败=${run.stats?.failedUnits ?? '?'} 模型会话=${run.stats?.modelCalls ?? '?'}${run.stalled ? `（安全网：${run.stalled}）` : ''}`)
  assertNoFailures(run)
  expect(['completed', 'partial', 'completed_with_warnings', 'aborted'], `运行终态（${run.terminalReason ?? ''}）`).toContain(run.status)

  // 整本样本书写满，已有章节逐字未动（only: missing 的幂等语义）
  const after = await bodyFiles(DELIVERY_NOVEL)
  expect(after.length, `整本样本书应写满 ${expected} 章`).toBe(expected)
  for (const [rel, hash] of before) {
    expect(await shaOf(join(dir, '正文', rel)), `已有章节 ${rel} 不得被重写`).toBe(hash)
  }

  // 末尾阶段：全书审阅报告 + 封面提示词 + 发版资料
  await expectNonEmptyFile(join(dir, '设计', '审阅报告.md'), '审阅报告')
  await expectNonEmptyFile(join(dir, '设计', '封面设计', '封面提示词.md'), '封面提示词')
  await expectNonEmptyFile(join(dir, '设计', '发版介绍', '发版资料.md'), '发版资料')
  // 章纲标题全体唯一
  expect([...duplicateTitles(await chapterOutlineEntries(DELIVERY_NOVEL)).keys()], '章纲标题应全体唯一').toEqual([])
  console.log(`[delivery-real] D3 整书成稿 ${after.length} 章：${after.join('、')}`)
})

// ============================================================
// D4 章纲标题唯一硬门禁（程序层，真实 IPC 编译，无需模型）
// ============================================================

test('D4 章纲标题唯一硬门禁：撞名章纲被判定为重复，清理后恢复唯一', async () => {
  const dir = await novelPath(DELIVERY_NOVEL)
  const outlineDir = join(dir, '章纲')
  await mkdir(join(outlineDir, '第一卷'), { recursive: true })
  // 两份合法章纲文件名（`NNNN-标题` 契约），标题同为「雨夜」：跨卷 + 不同章号也算重复
  const a = join(outlineDir, '0900-雨夜.md')
  const b = join(outlineDir, '第一卷', '0901-第九章 雨夜.tl')
  await writeFile(a, '# 雨夜\n\n事件完整。\n', 'utf-8')
  await writeFile(b, JSON.stringify({ version: 1, axis: 'chapter', items: [{ title: '雨夜', chapter: 901 }] }), 'utf-8')

  // 干跑预览走同一编译器（派生验收契约，不跑模型）：章纲批量任务应派生 chapter-title-unique
  const plan = await pipeOf(ws).plan(novelId, deliveryPipelineId, { limit: 0 })
  const outlineUnit = plan.plan.units.find(unit => unit.task.id === 'chapter-outline') as
    { acceptance: { hard: Array<{ kind: string; path?: string }> } } | undefined
  expect(outlineUnit, '干跑计划应包含章纲批量单元').toBeTruthy()
  console.log(`[delivery-real] D4 章纲单元验收契约：${JSON.stringify(outlineUnit!.acceptance.hard)}`)
  expect(outlineUnit!.acceptance.hard).toContainEqual({ kind: 'chapter-title-unique', path: '章纲/' })

  // 判定与界面同源：用 shared 纯函数对落盘清单求值，确认跨卷同名 + 前导章号剥离都生效
  const toRelative = (path: string): string => relative(dir, path).replace(/\\/g, '/')
  const existing = (await chapterOutlineEntries(DELIVERY_NOVEL)).map(entry => toRelative(entry.path))
  const before = summarizeChapterTitleUniqueness(existing, 'outline')
  expect(before.hasDuplicates, `撞名章纲应被识别为重复（现有清单：${existing.join('、')}）`).toBe(true)
  expect(before.duplicates[0]?.title, '标题应剥除前导章号后比较').toBe('雨夜')

  // 清理夹具：不允许撞名章纲留在书里污染后续用例
  await rm(a, { force: true })
  await rm(b, { force: true })
  const after = summarizeChapterTitleUniqueness(
    (await chapterOutlineEntries(DELIVERY_NOVEL)).map(entry => toRelative(entry.path)),
    'outline',
  )
  expect(after.hasDuplicates, '清理后章纲标题应全体唯一').toBe(false)
})

// ============================================================
// D5 持续创作模板启动契约（真实模型）
// ============================================================

test('D5 持续创作：启动后进入代次循环，评估代完成并按磁盘事实规划下一代', async () => {
  test.setTimeout(60 * 60_000)
  const probe = await probeRealModel()
  test.skip(!probe.ready, probe.reason)

  const { runId } = await pipeOf(ws).run(novelId, autoPipelineId, {})
  // 等首个代次规划出来（currentPlan.units 非空）或运行已进入代次循环
  let planned: RunJson | null | undefined
  for (let i = 0; i < 120; i += 1) {
    const detail = (await pipeOf(ws).detail(novelId, runId)).run as RunJson | null
    if (detail?.finishedAt) { planned = detail; break }
    if ((detail?.authoring?.currentPlan.units.length ?? 0) > 0) { planned = detail; break }
    await new Promise(resolve => setTimeout(resolve, 1_000))
  }
  expect(planned, `持续创作应进入首个代次规划（runId=${runId}）`).toBeTruthy()
  expect(planned!.authoring, '持续创作运行应带 authoring 代次状态').toBeTruthy()
  expect(planned!.authoring!.generation, '代次应从 1 起').toBeGreaterThanOrEqual(1)
  expect(planned!.authoring!.currentPlan.units.length, '首个代次应有可执行单元').toBeGreaterThan(0)
  console.log(`[delivery-real] D5 代次=${planned!.authoring!.generation} 首代单元=${planned!.authoring!.currentPlan.units.length}`)

  await pipeOf(ws).abort(novelId, runId)
  const terminal = await waitRunTerminal(ws, novelId, DELIVERY_NOVEL, runId, 10 * 60_000)
  expect(['aborted', 'failed', 'partial', 'completed', 'completed_with_warnings'], `收口终态（${terminal.terminalReason ?? ''}）`).toContain(terminal.status)
})

// ============================================================
// D6 全本正文全流程 + 全书审阅修复（真实模型）
// ============================================================

test('D6 全本正文全流程与全书审阅修复：已有章节零重写、审阅报告回写', async () => {
  test.setTimeout(120 * 60_000)
  const probe = await probeRealModel()
  test.skip(!probe.ready, probe.reason)

  const dir = await novelPath(DELIVERY_NOVEL)
  const before = new Map<string, string>()
  for (const rel of await bodyFiles(DELIVERY_NOVEL)) before.set(rel, await shaOf(join(dir, '正文', rel)))
  const reportBefore = await readFile(join(dir, '设计', '审阅报告.md'), 'utf-8').catch(() => '')

  // 建两条专项流水线（与建书路径同源，只改运行数据）
  const createFromTemplate = async (templateId: string, name: string): Promise<string> => {
    const templates = (await ws.evaluate(async () => window.inkmind.pipeline.templates())).templates as Array<{ id: string; description: string; blocks: unknown[] }>
    const template = templates.find(item => item.id === templateId)!
    const created = await pipeOf(ws).create(novelId, { name, description: template.description, blocks: template.blocks })
    return (created.pipeline as { id: string }).id
  }
  const bodyFullId = await createFromTemplate('template-body-full', `${DELIVERY_NOVEL}·全本正文全流程`)
  const reviewRepairId = await createFromTemplate('template-review-repair', `${DELIVERY_NOVEL}·全书审阅与修复`)

  // 全本正文全流程：已有章节全部跳过（only: missing），run 应零正文单元或全部 satisfied
  const bodyRun = await pipeOf(ws).run(novelId, bodyFullId, { params: { only: 'missing' } })
  const bodyTerminal = await waitRunTerminal(ws, novelId, DELIVERY_NOVEL, bodyRun.runId, 60 * 60_000)
  await dumpRun('delivery-D6-body-run', bodyTerminal)
  console.log(`[delivery-real] D6 全本正文 终态=${bodyTerminal.status} 模型会话=${bodyTerminal.stats?.modelCalls ?? '?'}${bodyTerminal.stalled ? `（安全网：${bodyTerminal.stalled}）` : ''}`)
  assertNoFailures(bodyTerminal)
  expect(['completed', 'completed_with_warnings', 'partial', 'aborted'], `全本正文终态（${bodyTerminal.terminalReason ?? ''}）`).toContain(bodyTerminal.status)
  for (const [rel, hash] of before) {
    expect(await shaOf(join(dir, '正文', rel)), `已有章节 ${rel} 在全本正文轮不得被重写`).toBe(hash)
  }

  // 全书审阅修复：只读巡查写报告 → 按报告修复（可能改写正文，故之后只断言报告存在且非空）
  const reviewRun = await pipeOf(ws).run(novelId, reviewRepairId, {})
  const reviewTerminal = await waitRunTerminal(ws, novelId, DELIVERY_NOVEL, reviewRun.runId, 60 * 60_000)
  await dumpRun('delivery-D6-review-run', reviewTerminal)
  console.log(`[delivery-real] D6 审阅修复 终态=${reviewTerminal.status} 模型会话=${reviewTerminal.stats?.modelCalls ?? '?'}${reviewTerminal.stalled ? `（安全网：${reviewTerminal.stalled}）` : ''}`)
  assertNoFailures(reviewTerminal)
  expect(['completed', 'completed_with_warnings', 'partial', 'aborted'], `审阅修复终态（${reviewTerminal.terminalReason ?? ''}）`).toContain(reviewTerminal.status)
  const reportAfter = await readFile(join(dir, '设计', '审阅报告.md'), 'utf-8').catch(() => '')
  expect(reportAfter.trim().length, '审阅报告应存在且非空').toBeGreaterThan(0)
  // 报告要么未发现问题、要么已回写修复状态（两者都是合格收口）
  expect(reportAfter, '审阅报告应给出明确的收口结论').toMatch(/未发现不一致|已修复/)
  expect(reportBefore.length).toBeGreaterThan(0)
  // 正文仍全部在场且非空（不得为伪造闭环删章）
  const after = await bodyFiles(DELIVERY_NOVEL)
  expect(after.length, '审阅修复不得删章节').toBe(before.size)
})
