import { _electron as electron, expect, type ElectronApplication, type Page } from '@playwright/test'
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { rmWithRetry } from '../../helpers/cleanup'

// 路径相对本文件定位仓库根，不依赖 process.cwd()（Playwright 的 cwd 不一定是仓库根，
// 与 fixtures/factory-json.ts 同口径）；helpers/ 位于
// tests/e2e/helpers，仓库根向上三级
export const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')

export const appPath = join(projectRoot, 'out', 'main', 'index.js')

/** 统一 Electron 启动口径（会话与手动启动/重启用例共用）：
 *  绝对入口路径 + 仓库根 cwd（不依赖调用方 process.cwd）、钉死设备缩放、透传 V8 覆盖率采集、
 *  60s 启动停滞上限（云桌面瞬态回环挂死转快速失败交 retries 恢复） */
export async function launchElectronApp(userDataDir: string, extraEnv: Record<string, string> = {}): Promise<ElectronApplication> {
  const coverageEnv: Record<string, string> = process.env.INKMIND_COVERAGE_DIR
    ? { NODE_V8_COVERAGE: process.env.INKMIND_COVERAGE_DIR }
    : {}
  return await electron.launch({
    // 钉死设备缩放：RDP 会话的显示缩放（100%/200%）会改变 DPR，同一视口产出不同物理分辨率
    // 截图，视觉回归基线跨会话必然失配；固定 scale=1 使截图与基线只随代码变化
    args: [appPath, `--user-data-dir=${userDataDir}`, '--force-device-scale-factor=1'],
    cwd: projectRoot,
    env: { ...process.env, NODE_ENV: 'test', ...coverageEnv, ...extraEnv },
    timeout: 60_000,
  })
}

/** e2e 证据根目录：与 playwright.config.ts 的 outputDir 同址（'test-results'，相对配置文件所在目录
 *  解析 = tests/e2e/test-results/）。spec 内显式截图/日志/走查产物一律 join(e2eResultsRoot, …) 落此处，
 *  禁止直写 process.cwd()/test-results 或仓库根 test-results/（执行 cwd 与配置目录不一致时双根漂移）。 */
export const e2eResultsRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'test-results')

function isFirstBoot(configOverrides: Record<string, unknown>): boolean {
  return Object.prototype.hasOwnProperty.call(configOverrides, 'workspaceRoot') &&
    configOverrides.workspaceRoot === null
}

export const VIEWPORT = { width: 2560, height: 1440 }

/**
 * 视觉基线固定视口：基线随宿主分辨率漂移必然全量失配（云桌面会话重连即变），故钉死一个
 * 所有能运行本应用的宿主都可达的尺寸。下界取应用自身 minWidth/minHeight（1280x720，
 * defaults/constants.json windows 段）——物理窗口永不可能更小，旧值 1024x560 低于下界、
 * 只能靠 CSS 视口仿真达成，而仿真与物理窗口分叉正是「内容只画左上角、其余空白」的成因；
 * 上界由 setViewport 按宿主工作区钳制并告警。1280 宽保持桌面断点（>1023px 媒体查询不生效）。
 */
export const VISUAL_VIEWPORT = { width: 1280, height: 720 }

/**
 * 把窗口调整到目标尺寸并居中。
 *
 * 不变量：内容渲染区域必须与窗口大小一致（正式使用与测试脚本同口径），禁止 CSS 视口仿真
 * （page.setViewportSize 只改仿真视口：物理窗口保持创建尺寸时应用只画左上角、其余空白，
 * 本宿主曾观察到建窗期系统放置吞掉单次 setBounds 触发该分叉）。因此本函数只做物理 resize：
 * setContentBounds 钉内容区 + 轮询渲染器真实 innerWidth/innerHeight 对账，收敛即
 * 「窗口内容区 == 渲染视口 == 目标尺寸」三者合一，空白区结构性不可能出现。
 *
 * allowOversize（默认 false）：请求尺寸超过显示器工作区时是否放行超尺寸物理窗口。
 * 钳制口径（缺省）保留给「物理窗口不该大于屏幕」的常规场景；布局审计（ui-audit 等）必须
 * 传 true —— 宿主工作区小于目标分辨率时钳制会让所有分辨率静默退化成同一尺寸，多分辨率
 * 覆盖形同虚设（本宿主 1280x598 工作区即实测把 1920x1080 全部压成 1280x720）。实测
 * Windows 对超工作区的 setContentBounds 正常落实，渲染器 innerWidth/innerHeight 与之
 * 一致，Playwright 截图亦按目标尺寸出图（右下角命中真实元素），故放行是安全的；真放行不了
 * 时收敛对账永假并显式抛错（15s 上限），不会静默产出错误尺寸的取证。
 */
export async function setViewport(
  app: ElectronApplication,
  page: Page,
  target: { width: number; height: number },
  options?: { exact?: boolean; allowOversize?: boolean },
): Promise<void> {
  const targetUrl = page.url()
  const min = appWindowMinimum()
  const allowOversize = options?.allowOversize === true
  const { width, height, area, usedMinimum } = await app.evaluate(
    ({ screen }, { width: targetWidth, height: targetHeight, minimum, frameMargin, allowOversize: allow }) => {
      const work = screen.getPrimaryDisplay().workArea
      // 内容区钳制须预留窗口框（标题栏+边框约 40px）：内容区顶到工作区高度时
      // 整窗放不下，Windows 静默拒绝 setContentBounds，收敛对账永假
      const fittedWidth = allow ? targetWidth : Math.min(targetWidth, work.width)
      const fittedHeight = allow ? targetHeight : Math.min(targetHeight, Math.max(work.height - frameMargin, 240))
      const width = Math.max(fittedWidth, minimum.minWidth)
      const height = Math.max(fittedHeight, minimum.minHeight)
      return {
        width,
        height,
        area: { width: work.width, height: work.height },
        usedMinimum: width > fittedWidth || height > fittedHeight,
      }
    },
    { width: target.width, height: target.height, minimum: min, frameMargin: 48, allowOversize },
  )
  if (width !== target.width || height !== target.height) {
    const minimumNote = usedMinimum ? '，低于应用最小窗口时保留最小物理尺寸并允许部分屏外居中' : ''
    console.warn(`[e2e] setViewport 被宿主工作区钳制: 请求 ${target.width}x${target.height} → 实际 ${width}x${height}${minimumNote}`)
  } else if (allowOversize && (width > area.width || height > area.height)) {
    console.log(`[e2e] setViewport 超尺寸窗口（宿主工作区 ${area.width}x${area.height}）: 实际 ${width}x${height}，按目标尺寸放行`)
  }
  // exact（默认，视觉基线口径）：内容区==渲染视口==目标三者合一；
  // 非 exact：断开 RDP 等宿主态下系统静默钳制/忽略物理 resize，降级为
  // 「内容区==渲染视口」自洽即收敛（空白区不变量仍成立），尺寸偏差告警留痕
  const exact = options?.exact !== false
  // 窗口注册竞态：firstWindow resolve 可早于主进程把窗口加入 getAllWindows()；
  // 建窗期系统放置亦可能吞掉单次 resize。轮询双对账：主进程内容区尺寸 + 渲染器真实视口尺寸，
  // 两者同时等于目标才视为收敛（任一路未到位即重试 setContentBounds）
  let lastSize = ''
  let converged = false
  // 150 轮 ×100ms：并发打包等高负载宿主收敛可超 5s
  for (let attempt = 0; attempt < 150; attempt++) {
    const probe = await app.evaluate(({ BrowserWindow, screen }, { size, url }) => {
      const wins = BrowserWindow.getAllWindows().filter(win => !win.isDestroyed())
      // 按 webContents URL 匹配承载该 page 的窗口：多窗口会话（列表/工作台/设置）中
      // 第一个窗口不一定是目标窗口；无 URL 命中时回退唯一存活窗口（保持单窗口旧行为）
      const current = wins.find(win => win.webContents.getURL() === url) ?? (wins.length === 1 ? wins[0] : undefined)
      if (!current) return { match: false, w: 0, h: 0 }
      const bounds = current.getContentBounds()
      if (bounds.width === size.width && bounds.height === size.height) return { match: true, w: bounds.width, h: bounds.height }
      // 最大化/最小化态下 Windows 忽略 setContentBounds 的尺寸分量（最大化位置生效尺寸保持；
      // 最小化常见于断开 RDP 的宿主）：先还原再钉尺寸，否则收敛对账永假
      if (current.isMinimized()) current.restore()
      if (current.isMaximized()) current.unmaximize()
      const area = screen.getPrimaryDisplay().workArea
      current.setContentBounds({
        x: area.x + Math.round((area.width - size.width) / 2),
        y: area.y + Math.round((area.height - size.height) / 2),
        width: size.width,
        height: size.height,
      }, process.platform !== 'darwin')
      // 回读 resize 后的内容区：返回 resize 前的旧 bounds 会让非严格模式在
      // 「请求尺寸尚未生效」时误判收敛（旧尺寸 == 旧渲染视口），既可能按旧尺寸截图，
      // 也无法区分「宿主拒绝 resize」与「resize 尚未生效」
      const after = current.getContentBounds()
      return { match: after.width === size.width && after.height === size.height, w: after.width, h: after.height }
    }, { size: { width, height }, url: targetUrl })
    // 渲染器真实视口：仿真 API 未参与，此值只可能来自物理窗口内容区
    const [renderW, renderH] = await page.evaluate(() => [window.innerWidth, window.innerHeight])
    lastSize = `窗口 ${probe.w}×${probe.h}，视口 ${renderW}×${renderH}`
    if (probe.match && renderW === width && renderH === height) { converged = true; break }
    if (!exact && probe.w > 0 && probe.w === renderW && probe.h === renderH) {
      console.warn(`[e2e] setViewport 非严格模式：宿主钳制内容区为 ${probe.w}x${probe.h}（请求 ${width}x${height}），内容区与渲染视口自洽，按实际尺寸收敛`)
      converged = true
      break
    }
    const { promise, resolve } = Promise.withResolvers<void>()
    setTimeout(resolve, 100)
    await promise
  }
  // 轮询耗尽必须显式失败：静默降级曾导致整个 helper 失效、E-008/视觉快照全挂；
  // 分叉继续只会产出空白区截图与漂移基线
  if (!converged) throw new Error(`setViewport：窗口内容区与渲染视口 15s 内未收敛到 ${width}x${height}（${lastSize}）`)
}
/** 应用最小窗口（与运行时常量同源：defaults/constants.json windows 段，测试侧只读不改） */
let windowMinimumCache: { minWidth: number; minHeight: number } | null = null
function appWindowMinimum(): { minWidth: number; minHeight: number } {
  if (windowMinimumCache) return windowMinimumCache
  const constants = JSON.parse(readFileSync(join(projectRoot, 'defaults', 'constants.json'), 'utf-8')) as { windows: { minWidth: number; minHeight: number } }
  windowMinimumCache = { minWidth: constants.windows.minWidth, minHeight: constants.windows.minHeight }
  return windowMinimumCache
}

/**
 * CSS 仿真视口：应用物理窗口存在下限（defaults/constants.json windows.minWidth=1280），
 * 低于该下限的响应式断点（移动端/窄屏媒体查询）无法经物理改窗达成，只能仿真 CSS 视口。
 * 仿真与物理窗口分叉（内容仍按物理窗口尺寸绘制），故仅适用于 computed style 类断言，
 * 禁止用于截图/视觉基线。返回恢复函数：调用后清除覆盖并释放 CDP 会话，
 * 否则后续 setViewport 的 innerWidth 收敛对账永假（仿真值覆盖渲染器真实视口）。
 */
export async function emulateCssViewport(page: Page, size: { width: number; height: number }): Promise<() => Promise<void>> {
  // Electron 持久上下文无固定视口（noViewport），page.setViewportSize 直接拒绝：
  // 走 CDP Emulation.setDeviceMetricsOverride 覆盖渲染视口（媒体查询按覆盖值生效）。
  // 覆盖与会话同生命周期（detach 即失效），会话由返回的恢复函数持有并负责收尾。
  const cdp = await page.context().newCDPSession(page)
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: size.width, height: size.height, deviceScaleFactor: 1, mobile: false })
  return async () => {
    await cdp.send('Emulation.clearDeviceMetricsOverride').catch(() => undefined)
    await cdp.detach().catch(() => undefined)
  }
}
export interface ElectronSession {
  app: ElectronApplication
  page: Page
  workspaceRoot: string
  /** 本会话独 userData 目录（内含 config.json）：并发/孤儿实例无法污染共享配置 */
  configDir: string
  configFile: string
  consoleErrors: string[]
  /** close 时保留目录（reuse 链路中间会话）；缺省 false */
  keepOnClose: boolean
}

export interface SessionLaunchOptions {
  viewportExact?: boolean
  /** 会话起始视口（缺省 VIEWPORT）。多分辨率审计按目标分辨率启动，避免所有用例挤在起始尺寸；
   *  配合 allowOversize 在紧凑工作区宿主上仍能取得真实大视口 */
  viewport?: { width: number; height: number }
  /** 复用既有 userData/工作空间目录（重启同一安装态：revoked/宽限水位等跨启动场景）：
   *  两目录是调用方的既有安装态，launch 失败路径与 keepOnClose 均不代删，最终会话负责清理 */
  reuse?: { configBase: string; workspaceRoot: string }
  /** closeElectronSession 保留目录（reuse 链路的中间会话；最终会话负责清理） */
  keepOnClose?: boolean
}

export async function launchElectronSession(name: string, configOverrides: Record<string, unknown> = {}, extraEnv: Record<string, string> = {}, launchOptions?: SessionLaunchOptions): Promise<ElectronSession> {
  // 每会话独立 userData 目录：历史上所有 E2E 共享 ~/.inkmind 并在退出时回写
  // config.json（备份/恢复），并发或孤儿实例会把共享配置指向已删除的临时工作区，
  // 导致运行中实例的工作空间根/代理配置整体失效。隔离后无需备份恢复。
  const configBase = launchOptions?.reuse?.configBase ?? await mkdtemp(join(tmpdir(), `inkmind-userdata-${name}-`))
  const configDir = join(configBase, '.inkmind')
  await mkdir(configDir, { recursive: true })
  const configFile = join(configDir, 'config.json')
  const workspaceRoot = launchOptions?.reuse?.workspaceRoot ?? await mkdtemp(join(tmpdir(), `inkmind-${name}-`))
  // reuse 语义是「重启同一安装态」：config.json 是应用持久态的唯一真源（小说记录、主题偏好
  // uiPreferences、默认作者名），骨架覆写会把它们整体抹掉（重启后小说不再出现在列表、主题
  // 回落亮色）。故 reuse 且文件已存在时以既有配置为基底合并覆盖键；首启/隔离路径写最小骨架。
  const baseConfig = launchOptions?.reuse && existsSync(configFile)
    ? JSON.parse(readFileSync(configFile, 'utf-8')) as Record<string, unknown>
    : {
      // first-boot 场景由下方 ...configOverrides 的 workspaceRoot: null 覆盖
      workspaceRoot,
      novels: [],
      uiPreferences: {},
    }
  const config = { ...baseConfig, ...configOverrides }
  await writeFile(configFile, JSON.stringify(config, null, 2), 'utf-8')
  // 调用方可经 configOverrides 自带工作空间（启动前种子场景）：断言与回收以生效根为准
  const effectiveRoot = typeof config.workspaceRoot === 'string' ? config.workspaceRoot : workspaceRoot
  if (effectiveRoot !== workspaceRoot) await rmWithRetry(workspaceRoot).catch(() => undefined)

  let app: ElectronApplication | undefined
  try {
    app = await launchElectronApp(configDir, extraEnv)
    const consoleErrors: string[] = []
    const attachConsoleAudit = (target: Page) => {
      target.on('console', message => {
        if (message.type() === 'error') consoleErrors.push(`console.error: ${message.text()}`)
      })
      target.on('pageerror', error => consoleErrors.push(`pageerror: ${error.message}\n${error.stack ?? '(无堆栈)'}`))
    }
    // 首窗等待同样给 60s 预算（与 launch 上限一致）：Playwright 默认 30s，长跑/重载下
    // 第 N 次启动可能吃满 30s 才出窗，曾把 VR-018 的 beforeAll 打成「firstWindow 超时」（整组 3 用例连带未跑）
    const page = await app.firstWindow({ timeout: 60_000 })
    attachConsoleAudit(page)
    app.on('window', attachConsoleAudit)
    // 封闭性：file:// 同源 localStorage 跨运行共享（最近打开/主题等 UI 偏好），每次会话清空
    await page.evaluate(() => localStorage.clear()).catch(() => { /* 页面尚未就绪时忽略 */ })
    await expect.poll(async () => {
      try {
        const result = await page.evaluate(async () => await window.inkmind.workspace.getPath()) as { path: string | null }
        return result.path
      } catch {
        return undefined
      }
    }, { timeout: 60_000 }).toBe(isFirstBoot(configOverrides) ? null : effectiveRoot)
    // 视口设置必须在窗口创建流程（initWorkspace → createListWindow → applyBounds）完成后执行：
    // firstWindow resolve 早于主进程 applyBounds，紧随其后的 setBounds 会被创建流程覆盖（竞态）。
    await setViewport(app, page, launchOptions?.viewport ?? VIEWPORT, { exact: launchOptions?.viewportExact !== false, allowOversize: launchOptions?.viewport !== undefined })
    // 会话就绪还需等首个路由完成挂载。IPC/尺寸就绪仍早于 router 异步门禁与懒加载视图；
    // 过早写 hash 会被初始导航重置，表现为 navigateTo 永久等不到目标路由。
    await expect.poll(
      async () => page.locator('.novel-list-view, .welcome-view').count(),
      { timeout: 60_000 },
    ).toBeGreaterThan(0)
    return { app, page, workspaceRoot: effectiveRoot, configDir, configFile, consoleErrors, keepOnClose: launchOptions?.keepOnClose === true }
  } catch (e) {
    // launch 本身或启动后任一阶段失败：关闭可能已启动的应用并清理本轮 mkdtemp 临时目录，
    // 避免孤儿 Electron 进程持有句柄与目录泄漏污染后续测试运行
    //（调用方拿到 reject 时 session 为 undefined，无法兜底）。
    // reuse 下 configBase/workspaceRoot 是调用方传入的既有安装态（契约：最终会话负责
    // 清理由最终会话负责），launch 失败不得代删
    await app?.close().catch(() => undefined)
    if (!launchOptions?.reuse) {
      // Windows 句柄未释放时 rm 抛 EBUSY/ENOTEMPTY：退避重试（cleanup 约定），
      // 末次失败仅告警泄漏路径，清理失败不得掩盖 launch 的真实失败原因
      await rmWithRetry(dirname(configDir)).catch(err => console.warn('[e2e] 临时配置目录清理失败，路径泄漏待人工清理:', dirname(configDir), err))
      await rmWithRetry(workspaceRoot).catch(err => console.warn('[e2e] 临时工作空间清理失败，路径泄漏待人工清理:', workspaceRoot, err))
    }
    throw e
  }
}

/** 优雅关闭预算（Playwright app.close 无超时，主进程退出挂死会吃掉整段 afterAll 预算）。
 *  主进程清理在 1s 内完成（日志可见），剩余耗时是 Electron/Chromium 子进程树收尾：
 *  宿主机满载时实测可超过 60s（全量串行套件中偶发 60s+），给足 120s 余量；
 *  超预算仍显式 taskkill 整树并抛错，不静默放行。 */
const ELECTRON_CLOSE_TIMEOUT_MS = 120_000
/** 强杀兜底后等待进程退出事件的预算 */
const ELECTRON_KILL_WAIT_MS = 5_000

async function closeElectronApp(app: ElectronApplication): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const closed = app.close().then(() => 'closed' as const, () => 'closed' as const)
  const timeout = new Promise<'timeout'>(resolve => {
    timer = setTimeout(() => resolve('timeout'), ELECTRON_CLOSE_TIMEOUT_MS)
  })
  const outcome = await Promise.race([closed, timeout])
  if (timer) clearTimeout(timer)
  if (outcome === 'closed') return
  // 优雅关闭超预算：强杀进程树并等待退出事件，随后由调用方继续清理临时目录并显式抛错，
  // 避免单个退出异常吞掉整个 afterAll 预算并在稳定失败时伪装成通过。
  // Windows 上 Playwright 经 cmd.exe shell 启动 Electron（app.process() 的 PID 是 cmd 包装进程），
  // 直接 child.kill 只杀 cmd 会留下孤儿 Electron 主进程与渲染子进程污染后续用例——必须 taskkill /T 整树。
  console.warn(`[e2e] Electron 进程 ${ELECTRON_CLOSE_TIMEOUT_MS}ms 内未优雅退出，强制结束进程`)
  const child = app.process()
  await new Promise<void>(resolve => {
    let settled = false
    const done = (): void => { if (!settled) { settled = true; resolve() } }
    const killTimer = setTimeout(done, ELECTRON_KILL_WAIT_MS)
    child.once('exit', () => { clearTimeout(killTimer); done() })
    try {
      if (child.exitCode !== null || child.killed) {
        done()
        return
      }
      if (process.platform === 'win32' && typeof child.pid === 'number') {
        spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
      } else {
        child.kill('SIGKILL')
      }
    } catch {
      done()
    }
  })
  throw new Error(`Electron 进程在 ${ELECTRON_CLOSE_TIMEOUT_MS}ms 内未退出（已强制结束）`)
}

export async function closeElectronSession(session: ElectronSession | undefined): Promise<void> {
  if (!session) return
  // close 失败不再静默吞错：保留现场与主进程日志供定位根因，清理交由人工；
  // 真实错误在 afterAll 原样上抛（普通成功路径照常清理临时目录）
  let closeError: unknown = null
  try {
    await closeElectronApp(session.app)
  } catch (error) {
    closeError = error
  }
  if (closeError !== null) {
    // 关闭超时/失败保留现场与主进程日志供定位根因（清理交由人工或后续修复后回归）
    console.error(`[e2e] Electron 关闭失败，保留取证目录：config=${dirname(session.configDir)} workspace=${session.workspaceRoot}`)
    throw closeError
  }
  if (!session.keepOnClose) {
    // 与 launch 失败路径同口径：Windows EBUSY 退避重试，末次失败告警泄漏路径而非静默吞错
    await rmWithRetry(dirname(session.configDir)).catch(err => console.warn('[e2e] 临时配置目录清理失败，路径泄漏待人工清理:', dirname(session.configDir), err))
    await rmWithRetry(session.workspaceRoot).catch(err => console.warn('[e2e] 临时工作空间清理失败，路径泄漏待人工清理:', session.workspaceRoot, err))
  }
  if (session.consoleErrors.length) throw new Error(`渲染进程控制台异常:\n${session.consoleErrors.join('\n')}`)
}

export async function navigateTo(page: Page, hash: string): Promise<void> {
  await page.evaluate((h) => { window.location.hash = h }, hash)
  // 等待路由真正生效（hash 未被路由守卫改写、页面未销毁）；失败必须显式抛出而非吞掉。
  // 上限定 60s：hash 落定是二值行为（守卫改写秒级失败、页面响应秒级落定），预算只吸收宿主
  // 负载下渲染线程的瞬态停滞，与 launch 的 60s 首屏上界同口径；LIC-S01 在满载宿主上
  // 30s 预算仍偶发超时，放宽后停滞不再伪装成路由失败
  await page.waitForFunction(
    (expected) => window.location.hash === expected,
    hash,
    { timeout: 60_000 },
  )
  // hash 生效后不追加固定等待：调用方（01-workspace/07-settings/portable-config）
  // 均紧跟 toBeVisible 等自动重试断言，路由组件挂载由其覆盖
}

export async function getIpcChannels(app: ElectronApplication): Promise<string[]> {
  return app.evaluate(async ({ ipcMain }) => {
    // _invokeHandlers 是 Electron 私有内部结构（非公开 API）：测试断言需要枚举已注册的
    // invoke 通道，无公开替代；Electron 大版本升级时需适配。空值守卫使结构变化显式失败。
    const handlers = (ipcMain as unknown as { _invokeHandlers?: Map<unknown, unknown> })._invokeHandlers
    if (!handlers) throw new Error('Electron ipcMain._invokeHandlers 不可用：内部结构已变化，getIpcChannels 需适配')
    return Array.from(handlers.keys()).map(String)
  })
}
