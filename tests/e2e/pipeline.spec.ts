/**
 * 流水线端到端门禁（新模型：目标 + 执行者 + 产出，判定与输入由编译期派生）。
 *
 * 七个场景：
 *  1. 基本链            —— 三个任务顺序执行：依赖边保序、逐单元落盘、逐单元硬门禁验收
 *  2. 逐章续写          —— 清单源 + select.only='missing'：已有章节零调用，只补缺的两章
 *  3. 分组并发          —— parallel 分组两个单元同时开跑（运行记录的起止区间重叠）
 *  4. 失败继续          —— 判定不过的单元记 failed、后续单元照常执行，运行终态 partial；
 *                          「只重跑失败单元」续跑：成功单元指纹复用（satisfied、零调用），只跑失败项
 *  5. 指纹复用（续跑）  —— 中断的运行续跑：已完成单元按指纹直接结转 satisfied，只重跑中断项
 *  6. 模板应用 + 编排往返 —— 从出厂模板创建流水线（区块逐字一致）；编排视图新卡片字段
 *                          （目标 / 代理 / 产出文件、重复对象 + 范围、执行方式）与自动落盘往返
 *  7. 无人值守          —— 单元工具面不含问答与确认类工具；全部节点自动跑完，无任何人工闸
 *  8. 清单缺失的拒绝理由 —— 干跑预览遇清单文件缺失时给中文可执行原因（点名文件 + 出路），
 *                          跨进程传输噪声（IPC 通道前缀 / 错误类名）不得漏到界面上
 *
 * 全程离线：回环 mock 对话供应商按「会话内已出现的工具回执」出脚本化回复，真实发出
 * chapter_write / write 的 tool_call，由宿主装配器落盘、由派生判定与引擎裁决终态——
 * 模型行为之外没有一环是桩。硬门禁与一致性检查由同一脚本识别并回结构化通过。
 * 编排入口走工作台窗口的 window.inkmind.pipeline.* IPC（即面板自身的同一条通道），
 * 这样钉的是宿主契约而不是抽屉里层层弹窗的选择器（场景 6 例外，它专测面板本身）。
 */
import { test, expect, type Locator, type Page } from '@playwright/test'
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { closeElectronSession, e2eResultsRoot, launchElectronSession, type ElectronSession } from './helpers/electron-session'
import { createNovelViaUI, novelDir, NOVEL_SETUP_TIMEOUT_MS } from './helpers/workspace'
import { encryptTestSecret } from './helpers/mock-credentials'
import { readFactoryJson } from './fixtures/factory-json'
import {
  createScriptedModelServer,
  type MockModelRequest,
  type ScriptedModelServer,
} from '../helpers/mock-model'
import { mockModelTarget, seedTestModel } from '../helpers/model-preflight'

test.describe.configure({ mode: 'serial' })
test.setTimeout(NOVEL_SETUP_TIMEOUT_MS)

const NOVEL = `流水线门禁-${Date.now()}`

/** 失败继续场景的专属产物路径：mock 默认不落盘它，续跑前由测试放行 */
const FAILED_UNIT_PATH = '资料库/失败即停.md'

/** 指纹复用场景第二步的产物路径：首次运行只出慢速文本等待中止，续跑前由测试放行写盘 */
const REUSE_UNIT_PATH = '资料库/复用B.md'

/** 慢速任务的填充文本（让中断场景有可观察的流式窗口） */
const SLOW_PADDING = '他把门带上，沿着走廊往里走，脚步声在地砖上一下一下地散开。'

/** 章节清单（续写场景：前两章已落盘，后两章缺失） */
const CHAPTER_STEMS = ['0001-开端', '0002-转折', '0003-低谷', '0004-收束']

/** 一段合规正文（装配器形态：标题行 / 唯一空行 / 每段两全角空格 / LF / 尾随换行） */
function assembleBody(chapterNo: number, title: string, paragraphs: string[]): string {
  return [`第${chapterNo}章 ${title}`, '', ...paragraphs.map(text => `　　${text}`), ''].join('\n')
}

/** mock 写出的章节正文（平台口径字数落在出厂区间 2100-2500 内，且不含词库命中词） */
function mockChapterContent(stem: string): string {
  const title = stem.replace(/^\d+-/, '')
  const paragraph = '他推开门，屋里的灯还亮着，桌上的茶已经凉了。窗外的风挤进来，纸页翻了两下。'
  return [title, ...Array.from({ length: 58 }, () => paragraph)].join('\n')
}

/** 失败即停放行开关：续跑前由测试置真，mock 才为失败单元落盘 */
let allowFailedUnit = false

/** 指纹复用第二步的放行开关：首次运行只慢速输出等待中止，续跑前置真才落盘 */
let allowReuseUnit = false

/**
 * 脚本化回复：核验会话回通过；正文任务走 chapter_write；其余声明产出走 write。
 *
 * 任务路由只认「目标里的显式标记」——`【章节 <条目名>】` / `【落盘 <路径>】`。
 * 工作空间指令（AGENTS.md 示例路径）会被 dsh 作为 user 帧注入同一请求，
 * 用裸路径正则会在注入文本里误命中示例 `正文/0004-二十六.txt` 而写错文件。
 */
function scriptedReply(request: MockModelRequest): { text?: string, toolCall?: { name: string, args: Record<string, unknown> } } | null {
  const text = request.lastUserText
  if (text.includes('先读取 设计/世界观/')) return { text: SLOW_PADDING.repeat(20) }
  const slow = text.includes('【慢速】')
  const chapterItem = /【章节 ([^】]+)】/.exec(text)?.[1]
  if (chapterItem) {
    const bodyPath = `正文/${chapterItem}.txt`
    return { toolCall: { name: 'chapter_write', args: { file_path: bodyPath, content: mockChapterContent(chapterItem) } } }
  }
  const mdPath = /【落盘 ([^】]+)】/.exec(text)?.[1]
  if (mdPath) {
    if (mdPath === FAILED_UNIT_PATH && !allowFailedUnit) {
      return { text: '本轮没有落盘（测试夹具：验证失败即停）。' }
    }
    if (mdPath === REUSE_UNIT_PATH && !allowReuseUnit) {
      // 只出慢速文本不落盘：给「运行中中止」留出可观察窗口，中断项的续跑走本函数
      return { text: SLOW_PADDING.repeat(20) }
    }
    return {
      toolCall: {
        name: 'write',
        args: { file_path: mdPath, content: `# 已产出\n\n本单元已完成，内容已写入 ${mdPath}。\n` },
      },
    }
  }
  return { text: slow ? `本单元已完成。${SLOW_PADDING.repeat(14)}` : '本单元已完成。' }
}

// ── 会话与工作空间 ────────────────────────────────────────────────────────

let mockServer: ScriptedModelServer
let session: ElectronSession
let ws: Page
let novelId = ''

interface UnitJson {
  key: string
  status: string
  itemLabel?: string
  startedAt?: string
  finishedAt?: string
  error?: string
  reusedReason?: string
  verdicts?: Array<{ kind: string, passed: boolean, reason?: string }>
}

interface RunJson {
  runId: string
  pipelineId: string
  status: string
  finishedAt?: string
  terminalReason?: string
  params?: { input?: string, limit?: number, only?: string }
  stats?: { failedUnits?: number, modelCalls?: number }
  authoring?: { currentPlan: { units: unknown[] } }
  units: Record<string, UnitJson>
}

const pipe = {
  create: (name: string, blocks: Array<Record<string, unknown>>) =>
    ws.evaluate(async (payload) => window.inkmind.pipeline.create(payload as unknown as Parameters<typeof window.inkmind.pipeline.create>[0]), { novelId, name, blocks }),
  plan: (pipelineId: string, params?: Record<string, unknown>) =>
    ws.evaluate(async (payload) => window.inkmind.pipeline.plan(payload), { novelId, pipelineId, ...(params ? { params } : {}) }),
  run: (pipelineId: string, extra?: { params?: Record<string, unknown>, resumeFromRunId?: string }) =>
    ws.evaluate(async (payload) => window.inkmind.pipeline.run(payload), { novelId, pipelineId, ...(extra ?? {}) }),
  runs: () => ws.evaluate(async (payload) => window.inkmind.pipeline.runs(payload), { novelId }),
  detail: (runId: string) => ws.evaluate(async (payload) => window.inkmind.pipeline.runDetail(payload), { novelId, runId }),
  abort: (runId: string) => ws.evaluate(async (payload) => window.inkmind.pipeline.abort(payload), { novelId, runId }),
  list: () => ws.evaluate(async (payload) => window.inkmind.pipeline.list(payload), { novelId }),
  delete: (pipelineId: string) => ws.evaluate(async (payload) => window.inkmind.pipeline.delete(payload), { novelId, pipelineId }),
}

/** 等运行进入终态（runDetail：运行中读内存态，终态读落盘快照） */
async function waitRunTerminal(runId: string, timeoutMs = 180_000): Promise<RunJson> {
  const started = Date.now()
  for (;;) {
    const run = (await pipe.detail(runId)).run as RunJson | null
    if (run?.finishedAt) return run
    if (Date.now() - started > timeoutMs) {
      throw new Error(`等待运行收尾超时（runId=${runId}，当前状态=${String(run?.status ?? '未落记录')}）`)
    }
    await new Promise(resolve => setTimeout(resolve, 200))
  }
}

/** mock 收到的请求总数（「零调用」与「只跑缺失项」的反证） */
function requestCount(): number {
  return mockServer.requests.length
}

function resetRequests(): void {
  mockServer.requests.length = 0
}

/** 单元终态摘要（断言消息用：失败时一眼看清哪一项、什么状态、失败原因） */
function unitSummary(run: RunJson): string {
  return Object.values(run.units)
    .map(unit => {
      const verdicts = (unit.verdicts ?? []).map(verdict => `${verdict.kind}=${verdict.passed ? '过' : `不过(${verdict.reason ?? ''})`}`).join(',')
      return [
        `${unit.itemLabel ?? unit.key}→${unit.status}`,
        verdicts ? `判定{${verdicts}}` : '',
        unit.error ? `原因{${unit.error.slice(0, 200)}}` : '',
      ].filter(Boolean).join(' ')
    })
    .join('；')
}

async function dumpRun(name: string, run: RunJson): Promise<void> {
  await mkdir(e2eResultsRoot, { recursive: true }).catch(() => undefined)
  await writeFile(join(e2eResultsRoot, `${name}.json`), JSON.stringify(run, null, 2), 'utf-8').catch(() => undefined)
}

async function seedChapterScenario(): Promise<void> {
  const dir = novelDir(session, NOVEL)
  await mkdir(join(dir, '总纲'), { recursive: true })
  await mkdir(join(dir, '正文'), { recursive: true })
  await writeFile(join(dir, '总纲', '章节清单.md'), `${CHAPTER_STEMS.join('\n')}\n`, 'utf-8')
  await writeFile(join(dir, '正文', '0001-开端.txt'), assembleBody(1, '开端', ['屋里只有一盏灯。']), 'utf-8')
  await writeFile(join(dir, '正文', '0002-转折.txt'), assembleBody(2, '转折', ['他把信折好，收进衣袋。']), 'utf-8')
}

async function bodyFiles(): Promise<string[]> {
  const entries = await readdir(join(novelDir(session, NOVEL), '正文')).catch(() => [] as string[])
  return entries.filter(name => name.endsWith('.txt')).sort()
}

async function fileText(relPath: string): Promise<string> {
  return readFile(join(novelDir(session, NOVEL), relPath), 'utf-8')
}

async function exists(relPath: string): Promise<boolean> {
  try {
    await readFile(join(novelDir(session, NOVEL), relPath))
    return true
  } catch {
    return false
  }
}

test.beforeAll(async () => {
  mockServer = await createScriptedModelServer(scriptedReply, { slowChunkDelayMs: 60 })
  session = await launchElectronSession('pipeline')
  await createNovelViaUI(session.page, NOVEL)
  await seedChapterScenario()

  // 模型播种走统一接缝的 mock 车道（供应商指向本用例的脚本化引擎）；
  // 写作与大纲代理都要绑定，编排往返场景的默认代理是 writer
  const agentDir = join(session.workspaceRoot, '.inkmind')
  await mkdir(agentDir, { recursive: true })
  await seedTestModel(agentDir, mockModelTarget(mockServer.url), plain => encryptTestSecret(session.app, plain), {
    agentIds: ['writer', 'outline', 'general', 'worldview'],
  })

  const opening = session.app.waitForEvent('window')
  await session.page.locator('.novel-card').filter({ hasText: NOVEL }).getByRole('button', { name: '打开' }).click()
  ws = await opening
  await expect(ws.locator('.workspace-shell')).toBeVisible({ timeout: 20_000 })
  novelId = await ws.evaluate(() => {
    const matched = location.hash.match(/\/novel\/(.+)/)
    return matched ? decodeURIComponent(matched[1]) : ''
  })
  expect(novelId, '工作台窗口的 hash 未给出小说 id').toBeTruthy()
})

test.afterAll(async () => {
  try {
    if (session) {
      const logDir = join(session.workspaceRoot, 'logs')
      for (const file of await readdir(logDir).catch(() => [] as string[])) {
        await readFile(join(logDir, file), 'utf-8')
          .then(content => writeFile(join(e2eResultsRoot, `pipeline-main-${file}`), content, 'utf-8'))
          .catch(() => undefined)
      }
    }
  } catch { /* 留痕失败不影响清理 */ }
  await closeElectronSession(session)
  await mockServer?.close()
})

// ── 场景 1：基本链（任务顺序执行） ──────────────────────────────────────

test('场景1 基本链：三个任务按依赖顺序执行，逐单元落盘并通过硬门禁', async () => {
  resetRequests()
  const { pipeline } = await pipe.create('门禁·基本链', [
    { kind: 'task', id: 'step-a', agentId: 'writer', goal: '【落盘 总纲/链路A.md】把第一步产物写入该文件，并说明写入完成。', writes: ['总纲/链路A.md'] },
    { kind: 'task', id: 'step-b', agentId: 'writer', goal: '【落盘 总纲/链路B.md】把第二步产物写入该文件，并说明写入完成。', writes: ['总纲/链路B.md'] },
    { kind: 'task', id: 'step-c', agentId: 'writer', goal: '【落盘 总纲/链路C.md】把第三步产物写入该文件，并说明写入完成。', writes: ['总纲/链路C.md'] },
  ])
  const { runId } = await pipe.run(pipeline.id)
  const run = await waitRunTerminal(runId)
  await dumpRun('scenario1-run', run)

  expect(Object.keys(run.units)).toHaveLength(3)
  expect(Object.values(run.units).map(unit => unit.status).join(), unitSummary(run)).toBe('completed,completed,completed')
  // 三份产物全部落盘；Pipeline 2.0 不再自动开语义核验会话
  for (const path of ['总纲/链路A.md', '总纲/链路B.md', '总纲/链路C.md']) {
    expect(await exists(path), `${path} 应落盘`).toBe(true)
  }
  // 顺序执行：前一个单元收尾之后，后一个单元才启动
  const [a, b, c] = ['step-a', 'step-b', 'step-c'].map(key => run.units[key])
  expect(a.finishedAt! <= b.startedAt!, `A→B 应保序：a.finish=${a.finishedAt} b.start=${b.startedAt}`).toBe(true)
  expect(b.finishedAt! <= c.startedAt!, `B→C 应保序：b.finish=${b.finishedAt} c.start=${c.startedAt}`).toBe(true)
  // 每单元两次模型请求：落盘工具调用 + 收口文本（六次 = 无多余调用）
  expect(requestCount()).toBe(6)
})

// ── 场景 2：逐章续写（清单源 + only=missing） ────────────────────────────

test('场景2 逐章续写：清单源 + only=missing 只补缺失章，已有章零调用', async () => {
  resetRequests()
  const { pipeline } = await pipe.create('门禁·逐章续写', [
    {
      kind: 'loop',
      id: 'continue',
      source: { kind: 'manifest', file: '总纲/章节清单.md' },
      select: { only: 'missing' },
      concurrency: 1,
      children: [
        {
          kind: 'task',
          id: 'body',
          agentId: 'writer',
          goal: '【章节 {{item.name}}】为这一章写正文，写入 正文/{{item.name}}.txt。',
          writes: ['正文/{{item.name}}.txt'],
        },
      ],
    },
  ])
  // 干跑预览与运行同一条编译路径：前两章已落盘，只剩 0003 / 0004
  const preview = await pipe.plan(pipeline.id)
  expect(preview.plan.units.map(unit => unit.item?.label)).toEqual(['0003-低谷', '0004-收束'])

  const beforeFirst = await fileText('正文/0001-开端.txt')
  const { runId } = await pipe.run(pipeline.id)
  const run = await waitRunTerminal(runId)
  await dumpRun('scenario2-run', run)

  expect(Object.values(run.units).map(unit => unit.itemLabel)).toEqual(['0003-低谷', '0004-收束'])
  expect(Object.values(run.units).map(unit => unit.status).join(), unitSummary(run)).toBe('completed,completed')
  expect(await bodyFiles()).toEqual(['0001-开端.txt', '0002-转折.txt', '0003-低谷.txt', '0004-收束.txt'])
  // 已落盘的两章逐字未动
  expect(await fileText('正文/0001-开端.txt')).toBe(beforeFirst)
  // 两章各两次请求（章节事务 + 收口），已有章零调用
  expect(requestCount()).toBe(4)
})

// ── 场景 3：分组并发 ────────────────────────────────────────────────────

test('场景3 分组并发：parallel 分组两个单元同时在跑，起止区间重叠', async () => {
  resetRequests()
  const { pipeline } = await pipe.create('门禁·分组并发', [
    {
      kind: 'group',
      id: 'parallel-group',
      mode: 'parallel',
      children: [
        { kind: 'task', id: 'pa', agentId: 'writer', goal: '【落盘 资料库/并发A.md】【慢速】把并发产物写入该文件。', writes: ['资料库/并发A.md'] },
        { kind: 'task', id: 'pb', agentId: 'writer', goal: '【落盘 资料库/并发B.md】【慢速】把并发产物写入该文件。', writes: ['资料库/并发B.md'] },
      ],
    },
  ])
  const { runId } = await pipe.run(pipeline.id)
  const run = await waitRunTerminal(runId)
  await dumpRun('scenario3-run', run)

  expect(Object.values(run.units).map(unit => unit.status).join(), unitSummary(run)).toBe('completed,completed')
  expect(await exists('资料库/并发A.md')).toBe(true)
  expect(await exists('资料库/并发B.md')).toBe(true)
  // 并发可观察证据：两个单元的在途区间重叠（顺序执行时后者的 startedAt 必然晚于前者的 finishedAt）
  const a = run.units['parallel-group::pa']
  const b = run.units['parallel-group::pb']
  const overlap = b.startedAt! < a.finishedAt! && a.startedAt! < b.finishedAt!
  expect(overlap, `并发单元区间应重叠：a=${a.startedAt}→${a.finishedAt} b=${b.startedAt}→${b.finishedAt}`).toBe(true)
  expect(requestCount()).toBe(4)
})

// ── 场景 4：单元失败继续 + 只重跑失败单元 ───────────────────────────────

test('场景4 失败继续：失败单元只记账、后续单元继续，「只重跑失败单元」复用成功单元', async () => {
  resetRequests()
  const { pipeline } = await pipe.create('门禁·失败继续', [
    { kind: 'task', id: 'step-a', agentId: 'writer', goal: '【落盘 资料库/失败A.md】把第一步产物写入该文件。', writes: ['资料库/失败A.md'] },
    { kind: 'task', id: 'step-b', agentId: 'writer', goal: `【落盘 ${FAILED_UNIT_PATH}】把第二步产物写入该文件。`, writes: [FAILED_UNIT_PATH] },
    { kind: 'task', id: 'step-c', agentId: 'writer', goal: '【落盘 资料库/失败C.md】把第三步产物写入该文件。', writes: ['资料库/失败C.md'] },
  ])
  const first = await pipe.run(pipeline.id)
  const firstRun = await waitRunTerminal(first.runId)
  await dumpRun('scenario4-run', firstRun)

  expect(firstRun.status).toBe('partial')
  expect(firstRun.units['step-a'].status, unitSummary(firstRun)).toBe('completed')
  expect(firstRun.units['step-b'].status, unitSummary(firstRun)).toBe('failed')
  expect(firstRun.units['step-c'].status, unitSummary(firstRun)).toBe('completed')
  // 成功单元各两次请求（落盘 + 收口）；失败项走初轮 + 唯一一次修复回合
  expect(requestCount()).toBe(6)
  expect(await exists('资料库/失败C.md'), '失败单元不得阻断后续单元').toBe(true)

  // 续跑：放行失败产物，成功单元按指纹复用（satisfied、零模型调用），只重跑失败项
  allowFailedUnit = true
  resetRequests()
  const second = await pipe.run(pipeline.id, { resumeFromRunId: first.runId })
  expect(second.reused, '首轮成功单元必须被复用').toEqual([
    expect.objectContaining({ key: 'step-a', status: 'completed' }),
    expect.objectContaining({ key: 'step-c', status: 'completed' }),
  ])
  const secondRun = await waitRunTerminal(second.runId)
  await dumpRun('scenario4-resume-run', secondRun)

  expect(secondRun.status, unitSummary(secondRun)).toBe('completed')
  expect(secondRun.units['step-a'].status).toBe('satisfied')
  expect(secondRun.units['step-b'].status, unitSummary(secondRun)).toBe('completed')
  expect(secondRun.units['step-c'].status).toBe('satisfied')
  expect(await exists(FAILED_UNIT_PATH)).toBe(true)
  expect(requestCount()).toBe(2)
})

// ── 场景 5：指纹复用（中断运行的续跑） ──────────────────────────────────

test('场景5 指纹复用：中断运行的续跑只重跑中断项，已完成项直接结转 satisfied', async () => {
  resetRequests()
  const { pipeline } = await pipe.create('门禁·指纹复用', [
    { kind: 'task', id: 'step-a', agentId: 'writer', goal: '【落盘 资料库/复用A.md】把复用第一步写入该文件。', writes: ['资料库/复用A.md'] },
    { kind: 'task', id: 'step-b', agentId: 'writer', goal: `【落盘 ${REUSE_UNIT_PATH}】【慢速】把复用第二步写入该文件。`, writes: [REUSE_UNIT_PATH] },
  ])
  const first = await pipe.run(pipeline.id)
  // 等第二步的模型请求出现（此刻它正在慢速流式输出，尚未落盘），随即中止整条运行
  const started = Date.now()
  for (;;) {
    if (mockServer.requests.some(request => request.lastUserText.includes(REUSE_UNIT_PATH))) break
    if (Date.now() - started > 60_000) throw new Error('等待第二步启动超时')
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  const aborted = await pipe.abort(first.runId)
  expect(aborted.aborted).toBe(true)
  const firstRun = await waitRunTerminal(first.runId)
  await dumpRun('scenario5-run', firstRun)

  expect(firstRun.status).toBe('aborted')
  expect(firstRun.units['step-a'].status, unitSummary(firstRun)).toBe('completed')
  // 中止落在在途模型调用上：单元终态可能是 interrupted（信号直接收口），也可能因中止
  // 与基础设施重试的竞态落到 failed；两者都在续跑的可重试集合里，不影响指纹复用契约。
  expect(['interrupted', 'failed'], unitSummary(firstRun)).toContain(firstRun.units['step-b'].status)

  allowReuseUnit = true
  resetRequests()
  const second = await pipe.run(pipeline.id, { resumeFromRunId: first.runId })
  expect(second.reused, '已完成单元必须被复用').toEqual([expect.objectContaining({ key: 'step-a', status: 'completed' })])
  const secondRun = await waitRunTerminal(second.runId)
  await dumpRun('scenario5-resume-run', secondRun)

  expect(secondRun.status, unitSummary(secondRun)).toBe('completed')
  expect(secondRun.units['step-a'].status).toBe('satisfied')
  expect(secondRun.units['step-b'].status, unitSummary(secondRun)).toBe('completed')
  // 复用单元零请求：只有中断项的两次请求（写 + 收口）
  expect(requestCount()).toBe(2)
})

// ── 场景 7：无人值守工具面 ──────────────────────────────────────────────

test('场景7 无人值守：单元工具面不含问答/确认工具，全部节点自动跑完', async () => {
  resetRequests()
  const { pipeline } = await pipe.create('门禁·无人值守', [
    { kind: 'task', id: 'auto-a', agentId: 'writer', goal: '【无人值守】【落盘 资料库/无人值守A.md】把第一项产物写入该文件。', writes: ['资料库/无人值守A.md'] },
    { kind: 'task', id: 'auto-b', agentId: 'writer', goal: '【无人值守】【落盘 资料库/无人值守B.md】把第二项产物写入该文件。', writes: ['资料库/无人值守B.md'] },
  ])
  const { runId } = await pipe.run(pipeline.id)
  const run = await waitRunTerminal(runId)
  await dumpRun('scenario7-run', run)

  // 全部节点自动完成：没有停在等待人工确认/作答的状态
  expect(run.status, unitSummary(run)).toBe('completed')
  expect(Object.values(run.units).map(unit => unit.status).join(), unitSummary(run)).toBe('completed,completed')
  expect(await exists('资料库/无人值守A.md')).toBe(true)
  expect(await exists('资料库/无人值守B.md')).toBe(true)

  // 工具面门禁：流水线主会话与核验会话都不得拿到问答/确认类工具。
  // 名单取自出厂 constants（taskDenyToolNames 是唯一真源），再显式点名产品里的两类交互工具。
  const factory = await readFactoryJson<{ pipeline: { taskDenyToolNames: string[] } }>('constants.json')
  const forbidden = new Set([...factory.pipeline.taskDenyToolNames, 'ask_user_question', 'manage_skills', 'create_novel'])
  const turns = mockServer.requests.filter(request => request.lastUserText.includes('【无人值守】'))
  expect(turns.length, '无人值守场景应至少收到一轮模型请求').toBeGreaterThan(0)
  for (const request of turns) {
    for (const name of forbidden) {
      expect(request.toolNames, `流水线不得向模型注入交互工具 ${name}：${request.toolNames.join(',')}`).not.toContain(name)
    }
  }
  // 反向证据：mock 请求确实带工具面（不是因为空 tools 列表而「碰巧没有交互工具」）
  expect(turns.some(request => request.toolNames.includes('write'))).toBe(true)
})

// ── 场景 6：模板应用 + 编排往返 ────────────────────────────────────────

/** 打开流水线抽屉（已开即幂等） */
async function openDrawer(): Promise<Locator> {
  const panel = ws.locator('section[aria-label="流水线工坊"]')
  if (!(await panel.isVisible().catch(() => false))) {
    await ws.locator('.topbar-btn[title="流水线"]').click()
  }
  await expect(panel).toBeVisible()
  return panel
}

/** 区块卡片内按标签定位字段（标签是字段行里的 <span>，filter 命中行后取控件） */
function field(card: Locator, label: string): Locator {
  return card.locator('.block-field').filter({ hasText: label })
}

test('场景6 模板应用与编排往返：模板实例化逐字保真，新卡片字段可读可改可持久', async () => {
  // 编排视图会同时列出全部定义：先清掉前五个场景的流水线，避免同名下拉文案
  // （「每一章（按章纲）」）让模板创建的那条与场景 2 的循环撞定位，也避免十来个区块树同屏拖慢用例
  for (const item of (await pipe.list()).pipelines) await pipe.delete(item.id)

  // 预置一条含三种区块形态的自建流水线（编排视图的字段面走查用）
  const { pipeline: groupPipeline } = await pipe.create('编排往返·分组', [
    {
      kind: 'group',
      id: 'roundtrip-group',
      mode: 'parallel',
      children: [
        { kind: 'task', id: 'ga', agentId: 'writer', goal: '【分组往返】整理资料库入口。', writes: ['资料库/往返A.md'] },
        { kind: 'task', id: 'gb', agentId: 'writer', goal: '【分组往返】整理资料库出口。', writes: ['资料库/往返B.md'] },
      ],
    },
  ])

  const panel = await openDrawer()
  // ① 模板应用：从出厂「续写缺失章节」创建流水线，区块与模板逐字一致
  await panel.getByRole('button', { name: '从模板创建' }).click()
  const picker = ws.getByRole('dialog', { name: '从模板创建' })
  await expect(picker).toBeVisible()
  await picker.locator('.template-card').filter({ hasText: '续写缺失章节' }).click()
  await picker.getByRole('button', { name: '创建流水线' }).click()
  await expect(ws.locator('.n-message').filter({ hasText: '已从模板创建' }).last()).toBeVisible({ timeout: 10_000 })
  const template = (await ws.evaluate(async () => window.inkmind.pipeline.templates())).templates.find(item => item.id === 'template-continue-missing')
  expect(template, '出厂「续写缺失章节」模板应随工作空间种子交付').toBeTruthy()
  const created = (await pipe.list()).pipelines.find(item => item.name.startsWith('续写缺失章节'))
  expect(created).toBeTruthy()
  expect(created!.blocks).toEqual(template!.blocks)

  // ② 编排视图：任务卡 = 目标 / 代理 / 产出文件；循环卡 = 重复对象 + 范围；分组卡 = 执行方式
  await panel.getByRole('tab', { name: '编排' }).click()
  const templateEntry = panel.locator('.pipeline-authoring-entry').filter({ hasText: '每一章（按章纲）' })
  await expect(templateEntry).toBeVisible()
  const loopCard = templateEntry.locator('.block-card[data-block-kind="loop"]').first()
  await expect(field(loopCard, '重复对象').locator('.n-select')).toContainText('每一章（按章纲）')
  await expect(field(loopCard, '范围').locator('.n-select.block-range-only')).toContainText('仅缺失的项')
  const loopTask = templateEntry.locator('.block-tree-item:has(.block-card[data-block-kind="loop"])').first()
    .locator('.block-card[data-block-kind="task"]').first()
  await expect(field(loopTask, '目标').locator('textarea')).toHaveValue(/按同名章纲/)
  await expect(field(loopTask, '代理').locator('.n-select')).toContainText('正文创作代理')
  await expect(field(loopTask, '产出文件').locator('textarea')).toHaveValue('正文/{{item.name}}.txt')
  // 旧模型的表单项一个都不在：判定 / 输入声明 / 失败动作 / 预算 / 人工闸
  for (const legacyLabel of ['产物判定', '输入声明', '失败动作', '失败预算', '完成后等待人工放行']) {
    await expect(templateEntry.locator('.block-field').filter({ hasText: legacyLabel }), `旧字段「${legacyLabel}」不得出现`).toHaveCount(0)
  }

  const groupEntry = panel.locator('.pipeline-authoring-entry').filter({ hasText: '执行方式' })
  await expect(groupEntry).toBeVisible()
  const groupCard = groupEntry.locator('.block-card[data-block-kind="group"]').first()
  await expect(field(groupCard, '执行方式').locator('.n-select')).toContainText('并发执行')
  const groupTask = groupEntry.locator('.block-card[data-block-kind="task"]').first()
  await expect(field(groupTask, '目标').locator('textarea')).toHaveValue(/【分组往返】/)
  await expect(field(groupTask, '产出文件').locator('textarea')).toHaveValue('资料库/往返A.md')

  // ③ 编排自动落盘：改目标立即上屏、去抖后落盘（以宿主契约读回为判据）
  const editedGoal = `为「{{item.name}}」写详细章纲（编排往返留痕 ${Date.now()}）。`
  await field(loopTask, '目标').locator('textarea').fill(editedGoal)
  await expect.poll(async () => {
    const rows = (await pipe.list()).pipelines
    const row = rows.find(item => item.id === created!.id) as { blocks?: Array<{ children?: Array<{ goal?: string }> }> } | undefined
    return row?.blocks?.[0]?.children?.[0]?.goal
  }, { timeout: 10_000 }).toBe(editedGoal)

  // ④ 视图往返：切到运行再切回编排，改动仍在（落盘成功即交还 store 副本为显示真源）
  await panel.getByRole('tab', { name: '运行' }).click()
  await panel.getByRole('tab', { name: '编排' }).click()
  const persistedEntry = panel.locator('.pipeline-authoring-entry').filter({ hasText: '每一章（按章纲）' })
  const persistedTask = persistedEntry.locator('.block-tree-item:has(.block-card[data-block-kind="loop"])').first()
    .locator('.block-card[data-block-kind="task"]').first()
  await expect(field(persistedTask, '目标').locator('textarea')).toHaveValue(editedGoal)
  await expect(groupEntry).toBeVisible()
  expect(groupPipeline.id).toBeTruthy()
  expect(session.consoleErrors).toEqual([])
})

// ── 场景 8：清单缺失 = 空集 + 警告（无人值守不硬拒） ─────────────────────

test('场景8 清单缺失：预览给警告与空计划，运行直接完成、无半份记录', async () => {
  const { pipeline } = await pipe.create('清单缺失·空跑', [
    {
      kind: 'loop',
      id: 'missing-manifest-loop',
      source: { kind: 'manifest', file: '总纲/不存在的章节清单.md' },
      children: [
        { kind: 'task', id: 'body', agentId: 'writer', goal: '为「{{item.name}}」写正文，写入 正文/{{item.name}}.txt。', writes: ['正文/{{item.name}}.txt'] },
      ],
    },
  ])
  const preview = await pipe.plan(pipeline.id) as { plan: { units: unknown[], warnings: Array<{ message: string }> } }
  expect(preview.plan.units).toEqual([])
  expect(preview.plan.warnings.some(warning => warning.message.includes('清单文件'))).toBe(true)

  const { runId } = await pipe.run(pipeline.id)
  const run = await waitRunTerminal(runId)
  expect(run.status).toBe('completed')
  expect(Object.keys(run.units)).toHaveLength(0)
})

// ── 场景 9：自动创作模板 = 按代运行卡真实反映规划与阶段 ─────────────────────

test('场景9 自动创作模板：运行卡显示代次、阶段和批量，并可中止', async () => {
  const panel = await openDrawer()
  await panel.getByRole('tab', { name: '编排' }).click()
  await panel.locator('.pipeline-side-head').getByRole('button', { name: '从模板创建' }).click()
  const picker = ws.getByRole('dialog', { name: '从模板创建' })
  await expect(picker).toBeVisible()
  await picker.locator('.template-card').filter({ hasText: /^\s*自动创作/ }).click()
  await picker.getByRole('button', { name: '创建流水线' }).click()
  await expect(picker).toBeHidden()

  const listed = (await pipe.list()).pipelines as Array<{ id: string, name: string, authoring?: { mode?: string, maxGenerations?: number } }>
  const created = listed.find(pipeline => pipeline.name.startsWith('自动创作'))
  expect(created, `创建后流水线清单：${listed.map(pipeline => pipeline.name).join('、')}`).toBeTruthy()
  expect(created!.authoring).toMatchObject({ mode: 'continuous', maxGenerations: 500 })

  await panel.getByRole('tab', { name: '运行' }).click()
  const card = panel.locator('.pipeline-card').filter({ hasText: '自动创作' }).last()
  await card.getByRole('button', { name: '运行' }).click()
  const dialog = ws.getByRole('dialog', { name: '本次运行参数' })
  await expect(dialog).toBeVisible()
  const runButton = dialog.getByRole('button', { name: '按此计划运行' })
  await expect(runButton).toBeEnabled()
  await runButton.click()

  let planning: RunJson | undefined
  for (let i = 0; i < 100; i += 1) {
    const listedRuns = (await pipe.runs()).runs as RunJson[]
    const running = listedRuns.find(run => run.pipelineId === created!.id)
    if (!running) {
      await new Promise(resolve => setTimeout(resolve, 100))
      continue
    }
    planning = (await pipe.detail(running.runId)).run as RunJson
    if ((planning.authoring?.currentPlan.units.length ?? 0) > 0 || planning.finishedAt) break
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  expect(planning, `宿主规划状态：${JSON.stringify(planning)}`).toBeTruthy()
  expect(planning!.status, `宿主规划状态：${JSON.stringify(planning)}`).not.toBe('failed')
  expect(planning!.authoring?.currentPlan.units.length, `宿主规划状态：${JSON.stringify(planning)}`).toBeGreaterThan(0)

  const autoRun = panel.locator('.pipeline-auto-run')
  await expect(autoRun).toBeVisible()
  await expect(autoRun).toContainText('代次')
  await expect(autoRun).toContainText('当前阶段')
  await expect(autoRun).toContainText('世界观', { timeout: 20_000 })
  await expect(autoRun).toContainText('第 1 批')
  await expect(autoRun).toContainText('实时单元进度')

  let runningId = ''
  for (let i = 0; i < 100; i += 1) {
    const running = (await pipe.runs()).runs.find(run => run.pipelineId === created!.id && !run.finishedAt)
    if (running) { runningId = running.runId; break }
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  expect(runningId).not.toBe('')
  await pipe.abort(runningId)
  await waitRunTerminal(runningId)
  expect(session.consoleErrors).toEqual([])
})
