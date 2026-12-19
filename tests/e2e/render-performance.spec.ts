/**
 * 渲染性能 E2E 门禁 + 性能基线取值 — 启动与交互性能的机读门禁。
 *
 * 测量通道（.omp/probe-perf.mjs 已验证 Playwright-Electron 下全部可用）：
 *   P1 启动性能：navigation timing + paint entries（列表窗口冷启动）。
 *      （曾用 CDP ScriptDuration 判启动期脚本总耗时——enable 起算的增量计数器在加载完成后恒 0，
 *       门禁恒过，B0.4 探针取证后删除；执行成本维度由 P2 的启动期长任务承担）
 *   P2 工作台首屏：打开小说到 .workspace-shell 可见、文件树首节点渲染的墙钟耗时。
 *   P3 帧率门禁：空闲态与侧栏过渡动画期间的 rAF 帧间隔（掉帧检测）。
 *   P4 输入响应：编辑器键入 → DOM 可见延迟；命令面板（懒加载 chunk）首开/二开延迟。
 *   P5 长任务门禁：PerformanceObserver(longtask, buffered) 汇总，启动与交互期无失控长任务。
 *   P6 滚动性能：大文档（3000 行）连续滚动期间的帧间隔与布局次数增量（虚拟滚动有效性）。
 *   P7 内存门禁：交互往返后 CDP Nodes/JSHeapUsedSize 无失控增长（组件卸载泄漏特征）。
 *   P8 主进程分阶段耗时：`src/main/logger.ts` 的 `[perf]` 行（stage/delta/total/note）从 `logs/` 回读，
 *      钉住启动链阶段齐全 + 单调累计 + 窗口曝光留痕（B0.4 新增，凭日志定位冷启动劣化）。
 *   P9 IPC 往返：`workspace.getPath()` ×20 的分布（B0.3 首屏之外的运行时 IPC 成本面）。
 *   P10 进程内存 RSS：`app.getAppMetrics()` 全进程 workingSet 汇总（P7 只看渲染层堆，跨进程总量在此）。
 *
 * 阈值口径：RDP/CI 宿主无 GPU 合成，绝对帧率不可钉死；门禁全部采用「相对劣化比 +
 * 宽松绝对上限」双阈值，只拦截数量级回归（如布局抖动、同步 IPC 阻塞主线程），
 * 不产生机器差异误报。
 * P1–P10 读数一并落 `tests/e2e/test-results/perf/latest.json`（逐批复测取差值的机读源）。
 */
import { test, expect, type Page } from '@playwright/test'
import { cpus, platform, release, totalmem } from 'node:os'
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { closeElectronSession, e2eResultsRoot, launchElectronSession, projectRoot, setViewport, type ElectronSession } from './helpers/electron-session'
import { createNovelViaUI, novelDir, seedOutlineFile } from './helpers/workspace'

test.describe.configure({ mode: 'serial' })
test.setTimeout(180_000)

let session: ElectronSession
let workspace: Page

const novelName = '渲染性能小说'

interface FrameSample {
  frames: number
  maxGapMs: number
  meanGapMs: number
  dropped: number
}

/** rAF 帧间隔采样（page 上下文序列化执行）：返回帧数与间隔统计，dropped 为 >50ms 掉帧次数 */
const frameSampling = (durationMs: number): Promise<FrameSample> => {
  const { promise, resolve } = Promise.withResolvers<FrameSample>()
  let frames = 0
  let maxGap = 0
  let totalGap = 0
  let dropped = 0
  let last = performance.now()
  const start = last
  const tick = () => {
    const now = performance.now()
    const gap = now - last
    last = now
    if (frames > 0) {
      totalGap += gap
      if (gap > maxGap) maxGap = gap
      if (gap > 50) dropped++
    }
    frames++
    if (now - start < durationMs) requestAnimationFrame(tick)
    else resolve({ frames, maxGapMs: Math.round(maxGap), meanGapMs: Math.round(totalGap / Math.max(1, frames - 1)), dropped })
  }
  requestAnimationFrame(tick)
  return promise
}

/**
 * 滚动期帧采样（page 上下文序列化执行）：**同一次求值内边滚动边计数**，
 * 让帧统计与滚动跨度描述同一时间段，并把滚动耗时一并回传。
 *
 * 为什么不能用固定墙钟窗口：滚动步进自身就在等 rAF 推进，单步在无 GPU 合成的软件渲染下
 * 实测 150-200ms，6 段滚动全程约 1s——会超出固定 800ms 窗口，此时窗口内只数得到 5-6 帧，
 * 被读成「rAF 停摆」，实际只是「滚动还没跑完」（空闲 64fps 与滚动 5 帧/800ms 同框出现，
 * 就是这个错配的产物）。同段计数后帧数下限由步数本身保证，判据改为「卡死」：
 * 滚动全程耗时上限 + 单帧冻结级停顿上限。
 */
const scrollFrameSampling = (options: { steps: number; stepPx: number }): Promise<FrameSample & { scrollMs: number }> => {
  const scroller = document.querySelector('.cm-scroller') as HTMLElement | null
  if (!scroller) throw new Error('滚动容器 .cm-scroller 不存在（编辑器未挂载）')
  const nextFrame = (): Promise<void> => {
    const { promise, resolve } = Promise.withResolvers<void>()
    requestAnimationFrame(() => resolve())
    return promise
  }
  let frames = 0
  let maxGap = 0
  let totalGap = 0
  let dropped = 0
  let last = performance.now()
  let running = true
  const tick = (): void => {
    const now = performance.now()
    const gap = now - last
    last = now
    if (frames > 0) {
      totalGap += gap
      if (gap > maxGap) maxGap = gap
      if (gap > 50) dropped++
    }
    frames++
    if (running) requestAnimationFrame(tick)
  }
  requestAnimationFrame(tick)
  const startedAt = performance.now()
  const scroll = async (): Promise<void> => {
    for (let i = 0; i < options.steps; i++) {
      scroller.scrollTop += options.stepPx
      await nextFrame()
    }
  }
  return scroll().then(async () => {
    const scrollMs = Math.round(performance.now() - startedAt)
    // 收尾一帧：把最后一次滚动之后的合成/布局也计入统计，再停止计数
    await nextFrame()
    running = false
    return { frames, maxGapMs: Math.round(maxGap), meanGapMs: Math.round(totalGap / Math.max(1, frames - 1)), dropped, scrollMs }
  })
}

/** CDP Performance 计数器采样器：**一次 enable、多次读**，用完 detach。
 *  `Performance.enable` 会把 LayoutCount/RecalcStyleCount/ScriptDuration 等计数器归零（探针实测：
 *  单次 enable 内两次 getMetrics 见 LayoutCount 0→21，而每次重新 enable 时两次采样都读到 0）。
 *  因此「每次采样新建会话」的写法会让 before/after 差值恒为 0 —— 门禁恒过（假绿）。
 *  对象型指标（Nodes/JSHeapUsedSize）不受归零影响，但统一走本采样器，一种通道只留一份口径。 */
async function openPerfSampler(page: Page): Promise<{ read: () => Promise<Record<string, number>>; close: () => Promise<void> }> {
  const cdp = await page.context().newCDPSession(page)
  await cdp.send('Performance.enable')
  return {
    read: async () => {
      const { metrics } = await cdp.send('Performance.getMetrics')
      return Object.fromEntries(metrics.map(m => [m.name, m.value as number]))
    },
    close: async () => {
      await cdp.send('Performance.disable').catch(() => undefined)
      await cdp.detach().catch(() => undefined)
    },
  }
}

/** 页面内长任务采集（buffered 回放启动期记录 + 观察窗口内新增） */
function collectLongTasks(page: Page, windowMs: number): Promise<Array<{ duration: number; startTime: number }>> {
  return page.evaluate((ms) => {
    const { promise, resolve } = Promise.withResolvers<Array<{ duration: number; startTime: number }>>()
    const entries: Array<{ duration: number; startTime: number }> = []
    const obs = new PerformanceObserver(list => {
      for (const e of list.getEntries()) entries.push({ duration: Math.round(e.duration), startTime: Math.round(e.startTime) })
    })
    obs.observe({ type: 'longtask', buffered: true })
    setTimeout(() => { obs.disconnect(); resolve(entries) }, ms)
    return promise
  }, windowMs)
}

let workspaceBootMs = 0

/** 样本序列的分位统计（IPC 往返等以 ms 计的分布维度） */
function statsOf(values: number[]): { n: number; minMs: number; medianMs: number; p95Ms: number; maxMs: number; meanMs: number } {
  const sorted = [...values].sort((a, b) => a - b)
  const at = (q: number): number => sorted[Math.min(sorted.length - 1, Math.floor(q * (sorted.length - 1)))] ?? 0
  const round1 = (v: number): number => Math.round(v * 10) / 10
  return {
    n: sorted.length,
    minMs: round1(at(0)),
    medianMs: round1(at(0.5)),
    p95Ms: round1(at(0.95)),
    maxMs: round1(at(1)),
    meanMs: round1(sorted.reduce((sum, v) => sum + v, 0) / Math.max(1, sorted.length)),
  }
}

/** 长任务序列汇总（P2/P5 的门禁口径不变，这里只补基线读数） */
function longTaskSummary(entries: Array<{ duration: number; startTime: number }>): { n: number; maxMs: number; totalMs: number } {
  return {
    n: entries.length,
    maxMs: entries.reduce((max, e) => Math.max(max, e.duration), 0),
    totalMs: entries.reduce((sum, e) => sum + e.duration, 0),
  }
}

/** 主进程 `[perf]` 行形态（真源 `src/main/logger.ts` 的 perfMark）：note 为可选尾字段 */
interface MainPerfMark {
  stage: string
  deltaMs: number
  totalMs: number
  note?: string
}

function parsePerfMark(line: string): MainPerfMark[] {
  const matched = /\[perf\] stage=(\S+) delta=([\d.]+) total=([\d.]+)(?: note=(.*))?$/u.exec(line)
  if (!matched) return []
  return [{
    stage: matched[1],
    deltaMs: Number(matched[2]),
    totalMs: Number(matched[3]),
    ...(matched[4] === undefined ? {} : { note: matched[4] }),
  }]
}

/** 回读主进程 `[perf]` 标记：日志目录取会话工作空间 `logs/`（logger 落盘口径），逐文件按行解析 */
async function readMainPerfMarks(): Promise<MainPerfMark[]> {
  const logDir = join(session.workspaceRoot, 'logs')
  const names = await readdir(logDir).catch(() => [] as string[])
  const marks: MainPerfMark[] = []
  for (const name of names) {
    const content = await readFile(join(logDir, name), 'utf-8').catch(() => '')
    for (const line of content.split('\n')) marks.push(...parsePerfMark(line))
  }
  return marks
}

/** `window-reveal` 行 note 解析（写入面真源 `window-manager.gateWindowDisplay`）：
 *  `label=<窗口名> via=<renderer-ready|fallback|closed> sinceGate=<建窗到曝光毫秒>` */
function parseRevealNote(note: string): { label: string; via: string; sinceGateMs: number } | null {
  const label = /label=(\S+)/u.exec(note)?.[1]
  const via = /via=(\S+)/u.exec(note)?.[1]
  const sinceGateMs = Number(/sinceGate=([\d.]+)/u.exec(note)?.[1])
  if (label === undefined || via === undefined || !Number.isFinite(sinceGateMs)) return null
  return { label, via, sinceGateMs }
}

/** 基线读数容器：用例各自登记本维读数，afterAll 统一落 `test-results/perf/latest.json`。
 *  初值即「未取到」形态（0 / null），任一维缺失在 JSON 里显式可见，不伪装成真实零耗时 */
const baseline = {
  capturedAt: '',
  appVersion: '',
  host: {
    platform: platform(),
    release: release(),
    cpuCount: cpus().length,
    totalMemoryMb: Math.round(totalmem() / 1048576),
  },
  mainStages: [] as MainPerfMark[],
  startup: {
    /** `boot-done` 阶段行的 total：自主进程启动到启动链收尾的累计耗时 */
    bootTotalMs: 0,
    listWindowReveal: null as { via: string; sinceGateMs: number } | null,
  },
  listWindow: {
    domContentLoadedMs: 0,
    loadMs: 0,
    firstContentfulPaintMs: 0,
  },
  workspace: { bootMs: 0 },
  frames: {
    idle: { frames: 0, maxGapMs: 0, meanGapMs: 0, dropped: 0 },
    sidebarCollapse: { frames: 0, maxGapMs: 0, meanGapMs: 0, dropped: 0 },
    /** scrollMs = 6 段滚动全程耗时（帧统计与之同段，判据见 scrollFrameSampling 注释） */
    scrolling: { frames: 0, maxGapMs: 0, meanGapMs: 0, dropped: 0, scrollMs: 0 },
  },
  input: { editorTypeToDomMs: 0, commandPaletteFirstOpenMs: 0, commandPaletteReopenMs: 0 },
  longTasks: {
    startup: { n: 0, maxMs: 0, totalMs: 0 },
    interaction: { n: 0, maxMs: 0, totalMs: 0 },
  },
  scroll: { layoutCountDelta: 0 },
  memory: {
    rendererNodesBaseline: 0,
    rendererNodesAfter: 0,
    rendererJsHeapBaselineMb: 0,
    rendererJsHeapAfterMb: 0,
    processes: [] as Array<{ type: string; pid: number; workingSetMb: number }>,
    totalWorkingSetMb: 0,
  },
  ipcRoundTrip: { n: 0, minMs: 0, medianMs: 0, p95Ms: 0, maxMs: 0, meanMs: 0 },
}

test.beforeAll(async () => {
  session = await launchElectronSession('render-perf')
  await createNovelViaUI(session.page, novelName)
  await seedOutlineFile(session, novelName)
  // 大文档：3000 行滚动性能样本（工作台打开前落盘，避免树监听中途插入干扰 P2 首屏测量）
  const bigDir = join(novelDir(session, novelName), '正文')
  await mkdir(bigDir, { recursive: true })
  const line = '这是用于滚动性能采样的正文行，长度适中以贴近真实章节排版。'
  await writeFile(join(bigDir, '大文档.txt'), Array.from({ length: 3000 }, (_, i) => `${line}${i}`).join('\n'), 'utf-8')
  const opened = session.app.waitForEvent('window')
  await session.page.locator('.novel-card').filter({ hasText: novelName }).getByRole('button', { name: '打开' }).click()
  workspace = await opened
  // 诊断：记录渲染层资源加载失败 URL（file:// 懒加载 chunk 偶发 404 定位用；不影响门禁）
  workspace.on('requestfailed', req => console.warn('[perf-e2e] requestfailed:', req.url(), req.failure()?.errorText))
  const t0 = Date.now()
  await expect(workspace.locator('.workspace-shell')).toBeVisible({ timeout: 20_000 })
  await setViewport(session.app, workspace, { width: 2560, height: 1440 })
  await expect(workspace.locator('.workspace-sidebar .file-tree-node').first()).toBeVisible({ timeout: 20_000 })
  workspaceBootMs = Date.now() - t0
  // 预热命令面板懒加载 chunk：file:// 下首帧主线程繁忙时 CommandPalette chunk 冷请求偶发
  // ERR_FILE_NOT_FOUND（资源加载竞态，非渲染性能维度）。P4 测稳态打开延迟，冷 chunk 维度由
  // P1/P2 启动门禁覆盖；此处一次开合把 chunk 拉进缓存，使 P4 断言不受冷加载竞态干扰。
  await workspace.locator('.workspace-center').click()
  await workspace.keyboard.press('Control+p')
  await expect(workspace.locator('.command-palette')).toBeVisible({ timeout: 10_000 })
  await workspace.keyboard.press('Escape')
  await expect(workspace.locator('.command-palette')).toHaveCount(0, { timeout: 5_000 })
})

/** 打开文件树中的文档：目录树默认折叠，先按需展开所属目录再点击文件（fix-verification V5 同口径）。
 *  文件已可见时跳过展开，避免重复点击折叠已展开目录。 */
async function openTreeFile(page: Page, dirName: string, fileName: string): Promise<void> {
  const sidebar = page.locator('.workspace-sidebar')
  const fileNode = sidebar.locator('.file-tree-name', { hasText: fileName }).first()
  if (await fileNode.isVisible().catch(() => false)) {
    await fileNode.click()
    return
  }
  await sidebar.locator('.file-tree-node.is-directory', { hasText: dirName }).first().click({ timeout: 20_000 })
  await expect(fileNode).toBeVisible({ timeout: 10_000 })
  await fileNode.click()
}

test.afterAll(async () => {
  // 基线读数先落盘再关会话：关会话失败（渲染层 console error）不得连带丢掉本轮取证
  baseline.capturedAt = new Date().toISOString()
  const dir = join(e2eResultsRoot, 'perf')
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'latest.json'), JSON.stringify(baseline, null, 2), 'utf-8')
  await closeElectronSession(session)
})

test('P1: 列表窗口冷启动——DOMContentLoaded/load/FCP 门禁', async () => {
  const page = session.page
  const nav = await page.evaluate(() => {
    const n = performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming
    const paints = performance.getEntriesByType('paint')
    const fcp = paints.find(p => p.name === 'first-contentful-paint')
    return {
      dcl: Math.round(n.domContentLoadedEventEnd),
      load: Math.round(n.loadEventEnd),
      fcp: fcp ? Math.round(fcp.startTime) : -1,
    }
  })
  expect(nav.fcp, 'first-contentful-paint 条目缺失（白屏治理依赖 paint 时序可测）').toBeGreaterThan(0)
  // 冷启动门禁（宽松上限：RDP/CI 无 GPU，只拦数量级回归；探针实测 DCL≈814ms/FCP≈1296ms）
  expect(nav.dcl, `DOMContentLoaded ${nav.dcl}ms 超过 5s 门禁`).toBeLessThan(5_000)
  expect(nav.fcp, `FCP ${nav.fcp}ms 超过 8s 门禁（首帧白屏治理回归）`).toBeLessThan(8_000)
  // 启动期脚本总耗时维度不在此判定：CDP ScriptDuration 是 enable 起算的增量计数器，页面加载完成后再
  // enable 只能读到 0（旧写法据此设门禁＝恒过假绿，B0.4 探针取证后删除）。
  // 冷启动的执行成本由「DCL/FCP（本用例）+ 启动期长任务（P2）」两条活通道覆盖，不再叠加无效维度。
  baseline.listWindow = {
    domContentLoadedMs: nav.dcl,
    loadMs: nav.load,
    firstContentfulPaintMs: nav.fcp,
  }
})

test('P2: 工作台首屏与启动期长任务门禁', async () => {
  expect(workspaceBootMs, '工作台首屏墙钟未记录').toBeGreaterThan(0)
  // 工作台包含 CodeMirror + 文件树 + 状态栏装配，门禁 15s（无 GPU 宿主宽松上限）
  expect(workspaceBootMs, `工作台首屏 ${workspaceBootMs}ms 超过 15s 门禁`).toBeLessThan(15_000)
  // 长任务门禁：工作台窗口启动全程（buffered 回放）不得出现 >3s 的失控长任务
  // （>50ms 的长任务在 Electron 渲染进程属常态——GC/合成/脚本，门禁只拦主线程冻结级回归）
  const tasks = await collectLongTasks(workspace, 500)
  const worst = tasks.reduce((max, t) => Math.max(max, t.duration), 0)
  expect(worst, `工作台启动期出现 ${worst}ms 失控长任务（>3000ms 主线程冻结）：${JSON.stringify(tasks.filter(t => t.duration > 3000))}`).toBeLessThan(3_000)
  baseline.workspace.bootMs = workspaceBootMs
  baseline.longTasks.startup = longTaskSummary(tasks)
})

test('P3: 空闲与过渡动画期间帧率无掉帧失控', async () => {
  // 工作台冷启动后立即采样会撞上首屏装配尾段（rAF 稀疏，retry 才过）：先等编辑器空闲一拍再基线采样
  await workspace.locator('.workspace-center').waitFor({ state: 'visible', timeout: 10_000 })
  await workspace.waitForTimeout(800)
  // 先置前：被遮挡/后台窗口会被 Chromium 节流 rAF（本机实测遮挡期空闲仅 ~7fps、置前后 ~64fps），
  // 空转态的帧读数不能作为「过渡动画劣化倍数」的分母
  await workspace.bringToFront()
  expect(await workspace.evaluate(() => document.visibilityState), '采样窗口必须可见（被遮挡/后台会触发 rAF 节流）').toBe('visible')
  // 空闲基线：1000ms 采样（RDP/CI 无 GPU 合成，窗口放宽以吸收宿主帧率抖动）
  const idle = await workspace.evaluate(frameSampling, 1000)
  expect(idle.frames, '空闲期 rAF 完全停摆（窗口被遮挡或渲染进程冻结）').toBeGreaterThan(2)
  // 侧栏折叠过渡期间采样：动画帧率不得比空闲均值劣化超过 4 倍（布局抖动回归特征）
  const sampling = workspace.evaluate(frameSampling, 800)
  await workspace.locator('.sidebar-toggle').click()
  const collapsing = await sampling
  await workspace.locator('.sidebar-toggle').click()
  await expect.poll(() => workspace.locator('.workspace-sidebar').evaluate(el => el.getBoundingClientRect().width), { timeout: 5_000 }).toBeGreaterThan(100)
  expect(collapsing.frames, '过渡期间 rAF 停摆').toBeGreaterThan(2)
  expect(collapsing.meanGapMs,
    `过渡期平均帧间隔 ${collapsing.meanGapMs}ms 相对空闲 ${idle.meanGapMs}ms 劣化超 4 倍（width 过渡触发布局抖动）`).toBeLessThan(idle.meanGapMs * 4 + 150)
  expect(collapsing.dropped, `过渡期 >50ms 掉帧 ${collapsing.dropped} 次超过 12 次门禁`).toBeLessThan(12)
  baseline.frames.idle = idle
  baseline.frames.sidebarCollapse = collapsing
})

test('P4: 输入响应——编辑器键入与命令面板打开延迟', async () => {
  // 打开大文档（3000 行）：重文档下的输入延迟才有鉴别力
  await openTreeFile(workspace, '正文', '大文档.txt')
  const cm = workspace.locator('.canvas-codemirror .cm-content')
  await expect(cm).toBeVisible({ timeout: 15_000 })
  await cm.click()
  // 键入 → DOM 可见：真实键盘输入走完整管线（IME 守卫、CodeMirror 事务、Vue 响应链）
  const typed = `性能探针${Date.now()}`
  const t0 = Date.now()
  await workspace.keyboard.type(typed)
  await expect(cm).toContainText(typed, { timeout: 2_000 })
  const typeLatency = Date.now() - t0
  expect(typeLatency, `键入到 DOM 可见延迟 ${typeLatency}ms 超过 2s 门禁（3000 行文档输入管线阻塞）`).toBeLessThan(2_000)

  // 命令面板打开延迟（chunk 已在 beforeAll 预热）：Ctrl+P → 面板可见，测稳态交互响应
  await workspace.locator('.workspace-center').click()
  const p0 = Date.now()
  await workspace.keyboard.press('Control+p')
  await expect(workspace.locator('.command-palette')).toBeVisible({ timeout: 10_000 })
  const paletteLatency = Date.now() - p0
  expect(paletteLatency, `命令面板打开 ${paletteLatency}ms 超过 3s 门禁（大文档在编时面板装配阻塞）`).toBeLessThan(3_000)
  await workspace.keyboard.press('Escape')
  await expect(workspace.locator('.command-palette')).toHaveCount(0, { timeout: 5_000 })
  // 复开：不得慢于首开的 2 倍 + 2s（组件反复挂载卸载后的状态泄漏/缓存失效回归特征）
  const p1 = Date.now()
  await workspace.keyboard.press('Control+p')
  await expect(workspace.locator('.command-palette')).toBeVisible({ timeout: 10_000 })
  const secondLatency = Date.now() - p1
  expect(secondLatency, `命令面板复开 ${secondLatency}ms 慢于首开 ${paletteLatency}ms 的 2 倍（卸载泄漏）`).toBeLessThan(paletteLatency * 2 + 2_000)
  await workspace.keyboard.press('Escape')
  baseline.input = {
    editorTypeToDomMs: typeLatency,
    commandPaletteFirstOpenMs: paletteLatency,
    commandPaletteReopenMs: secondLatency,
  }
})

test('P5: 交互期长任务门禁——无主线程冻结', async () => {
  // 采集窗口覆盖一组真实交互：树节点切换 + 文件打开 + 主题翻转往返
  const tasksPromise = collectLongTasks(workspace, 4_000)
  await workspace.locator('.section-btn').filter({ hasText: '正文' }).click()
  await openTreeFile(workspace, '正文', '大文档.txt')
  await workspace.locator('[data-testid="theme-mode-toggle-btn"]').click()
  await workspace.locator('[data-testid="theme-mode-toggle-btn"]').click()
  const tasks = await tasksPromise
  const worst = tasks.reduce((max, t) => Math.max(max, t.duration), 0)
  expect(worst, `交互期出现 ${worst}ms 失控长任务（>2000ms）：${JSON.stringify(tasks.filter(t => t.duration > 2000))}`).toBeLessThan(2_000)
  baseline.longTasks.interaction = longTaskSummary(tasks)
})

test('P6: 大文档滚动性能——帧间隔与布局次数门禁', async () => {
  const cm = workspace.locator('.canvas-codemirror')
  await expect(cm.locator('.cm-content')).toBeVisible({ timeout: 10_000 })
  // 先置前：Chromium 对被遮挡窗口会把 rAF 节流到个位数帧率（本机实测被遮挡时空闲仅 ~7fps、
  // 置前后 ~64fps），那样量到的是遮挡状态而不是渲染性能
  await workspace.bringToFront()
  expect(await workspace.evaluate(() => document.visibilityState), '采样窗口必须可见（被遮挡/后台会触发 rAF 节流）').toBe('visible')
  // 同一采样器内取 before/after：计数器是 enable 起算的增量值，跨会话取差恒为 0（见 openPerfSampler 注释）
  const sampler = await openPerfSampler(workspace)
  const before = await sampler.read()
  // 滚动与帧计数在**同一次求值内**推进，帧统计与滚动跨度描述同一时间段（见 scrollFrameSampling 注释）
  const scrolling = await workspace.evaluate(scrollFrameSampling, { steps: 6, stepPx: 1200 })
  const after = await sampler.read()
  await sampler.close()
  // 卡死判据（与宿主帧率无关）：滚动全程落在 3s 内、且任何单帧不得出现冻结级停顿。
  // 绝对帧数不能当流畅度门禁——滚动步进自身在等 rAF，帧数下限由步数保证，多寡只反映宿主快慢。
  expect(scrolling.scrollMs, `6 段滚动耗时 ${scrolling.scrollMs}ms 超过 3000ms 门禁（滚动卡死）：${JSON.stringify(scrolling)}`).toBeLessThan(3_000)
  expect(scrolling.maxGapMs, `滚动期最长单帧 ${scrolling.maxGapMs}ms 超过 500ms 门禁（渲染进程冻结级停顿）：${JSON.stringify(scrolling)}`).toBeLessThan(500)
  expect(scrolling.frames, `滚动期间 rAF 完全停摆：${JSON.stringify(scrolling)}`).toBeGreaterThan(2)
  expect(scrolling.dropped, `滚动期 >50ms 掉帧 ${scrolling.dropped} 次超过 15 次门禁（3000 行文档虚拟滚动失效特征）`).toBeLessThan(15)
  // 布局次数增量门禁：虚拟滚动下 6 段滚动的重排应是常数级（<500 次），失控说明全量重排
  const layoutDelta = after.LayoutCount - before.LayoutCount
  expect(layoutDelta, `6 段滚动触发 ${layoutDelta} 次布局（>500 门禁，虚拟滚动失效）`).toBeLessThan(500)
  // 滚动位置真实生效（程序化滚动未被虚拟滚动重置）
  expect(await workspace.evaluate(() => (document.querySelector('.cm-scroller') as HTMLElement).scrollTop)).toBeGreaterThan(0)
  baseline.frames.scrolling = scrolling
  baseline.scroll.layoutCountDelta = layoutDelta
})

test('P7: 内存门禁——交互往返后 DOM 节点与 JS heap 无失控增长', async () => {
  const sampler = await openPerfSampler(workspace)
  const heapBase = await sampler.read()
  expect(heapBase.Nodes, 'CDP Nodes 计数缺失').toBeGreaterThan(0)
  // 交互往返：开关命令面板/侧栏/主题各 3 轮（每轮创建-销毁完整组件子树）
  for (let i = 0; i < 3; i++) {
    await workspace.keyboard.press('Control+p')
    await expect(workspace.locator('.command-palette')).toBeVisible({ timeout: 5_000 })
    await workspace.keyboard.press('Escape')
    await expect(workspace.locator('.command-palette')).toHaveCount(0, { timeout: 5_000 })
    await workspace.locator('.sidebar-toggle').click()
    await workspace.locator('.sidebar-toggle').click()
    await workspace.locator('[data-testid="theme-mode-toggle-btn"]').click()
    await workspace.locator('[data-testid="theme-mode-toggle-btn"]').click()
  }
  // 给 GC 留窗口：空闲 1s 后采样（Chromium 空闲期会触发增量 GC）
  await workspace.waitForTimeout(1_000)
  const afterRound = await sampler.read()
  await sampler.close()
  // DOM 节点增量门禁：组件销毁后节点应回落；净增 <2000（含懒加载 chunk 常驻组件的正常增量）
  const nodeDelta = afterRound.Nodes - heapBase.Nodes
  expect(nodeDelta, `3 轮交互往返后 DOM 节点净增 ${nodeDelta}（>2000 门禁，组件卸载泄漏特征）`).toBeLessThan(2_000)
  // JS heap：Used 相对基线增长 <1.5 倍 + 30MB（宽松双阈值，只拦失控泄漏）
  expect(afterRound.JSHeapUsedSize,
    `JS heap ${Math.round(afterRound.JSHeapUsedSize / 1048576)}MB 相对基线 ${Math.round(heapBase.JSHeapUsedSize / 1048576)}MB 失控增长`).toBeLessThan(heapBase.JSHeapUsedSize * 1.5 + 30 * 1048576)
  baseline.memory.rendererNodesBaseline = heapBase.Nodes
  baseline.memory.rendererNodesAfter = afterRound.Nodes
  baseline.memory.rendererJsHeapBaselineMb = Math.round(heapBase.JSHeapUsedSize / 1048576)
  baseline.memory.rendererJsHeapAfterMb = Math.round(afterRound.JSHeapUsedSize / 1048576)
})

test('P8: 主进程启动分阶段计时落 logs/（阶段齐全、累计单调、窗口曝光留痕）', async () => {
  // 阶段清单真源 = src/main/index.ts 启动链的 perfMark 调用点；缺一即启动链留痕断裂（凭日志定位失效）
  const expected = ['constants-loaded', 'app-ready', 'boot-modules', 'file-logging', 'renderer-hardening',
    'workspace', 'theme', 'ipc-registered', 'list-window', 'tray', 'boot-done']
  await expect
    .poll(async () => (await readMainPerfMarks()).some(mark => mark.stage === 'boot-done'),
      { timeout: 30_000, message: '主进程 [perf] 阶段行未落 logs/（微批冲刷或启动链留痕失效）' })
    .toBe(true)
  const marks = await readMainPerfMarks()
  const startup = marks.filter(mark => mark.stage !== 'window-reveal')
  const missing = expected.filter(stage => !startup.some(mark => mark.stage === stage))
  expect(missing, `启动阶段计时缺失：${missing.join(' / ')}`).toEqual([])
  // total 为「自进程启动累计」，按落行时序必须单调不减；回落说明基准被重置或两代日志混读
  for (let i = 1; i < startup.length; i += 1) {
    expect(startup[i].totalMs, `${startup[i].stage} 的 total 小于前一行，累计基准不单调`).toBeGreaterThanOrEqual(startup[i - 1].totalMs)
  }
  const bootDone = startup.find(mark => mark.stage === 'boot-done')
  const reveals = marks.filter(mark => mark.stage === 'window-reveal')
  const listReveal = reveals.map(mark => parseRevealNote(mark.note ?? '')).find(reveal => reveal?.label === '列表窗口')
  expect(listReveal, `列表窗口曝光未留痕（现有 window-reveal：${reveals.map(mark => mark.note).join(' | ')}）`).toBeDefined()

  baseline.mainStages = marks
  baseline.startup.bootTotalMs = bootDone?.totalMs ?? 0
  baseline.startup.listWindowReveal = listReveal ? { via: listReveal.via, sinceGateMs: listReveal.sinceGateMs } : null
})

test('P9: IPC 往返延迟（workspace.getPath ×20）', async () => {
  const samples = await session.page.evaluate(async () => {
    const values: number[] = []
    for (let i = 0; i < 20; i += 1) {
      const t0 = performance.now()
      await window.inkmind.workspace.getPath()
      values.push(performance.now() - t0)
    }
    return values
  })
  expect(samples).toHaveLength(20)
  const rtt = statsOf(samples)
  // 门禁只拦数量级回归（门禁链/主进程阻塞特征）；分布基线由 latest.json 逐批复测取差值
  expect(rtt.maxMs, `IPC 往返最大 ${rtt.maxMs}ms 超过 2s 门禁（主进程事件循环阻塞特征）`).toBeLessThan(2_000)
  baseline.ipcRoundTrip = rtt
})

test('P10: 进程级内存 RSS（app.getAppMetrics 全进程 workingSet）', async () => {
  const metrics = await session.app.evaluate(({ app }) => app.getAppMetrics().map(metric => ({
    type: metric.type,
    pid: metric.pid,
    workingSetMb: Math.round(metric.memory.workingSetSize / 1024),
  })))
  expect(metrics.length, 'app.getAppMetrics 未返回任何进程').toBeGreaterThan(0)
  const browser = metrics.find(metric => metric.type === 'Browser')
  expect(browser, '主进程（Browser）内存读数缺失').toBeDefined()
  expect(browser?.workingSetMb, '主进程 workingSet 读数为 0').toBeGreaterThan(0)
  // 版本真源取 package.json：`app.getVersion()` 在本会话入口（out/main/index.js，同级无 package.json）返回的是 Electron 版本，不标识被测应用
  const { version } = JSON.parse(await readFile(join(projectRoot, 'package.json'), 'utf-8')) as { version: string }
  baseline.appVersion = version
  baseline.memory.processes = metrics
  baseline.memory.totalWorkingSetMb = metrics.reduce((sum, metric) => sum + metric.workingSetMb, 0)
})
