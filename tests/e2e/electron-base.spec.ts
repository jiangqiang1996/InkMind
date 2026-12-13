/**
 * Electron 基础与安全 E2E 测试
 *
 * 覆盖: Electron 应用基础、contextBridge 白名单、进程隔离、安全约束
 * 设计文档: designs/inkmind-2026-08-20/architecture.md, security.md
 * 分辨率: 2K (2560x1440) - 固定 PC 布局
 */

import { test, expect } from '@playwright/test'
import { closeElectronSession, launchElectronSession, setViewport, type ElectronSession } from './helpers/electron-session'
import { novelDir } from './helpers/workspace'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { existsSync } from 'node:fs'
import { readFile, rm } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'

let ctx: ElectronSession

test.beforeAll(async () => {
  ctx = await launchElectronSession('electron-base')
})

test.afterAll(async () => {
  await closeElectronSession(ctx)
})

// ==================== Electron 应用基础 ====================

test.describe('TC-Electron: 应用基础', () => {

  // 原 E-001「electron.launch 启动成功」为同义反复断言（ctx 由 beforeAll 赋值，
  // 启动失败时 beforeAll 已直接抛错终止，断言永不可能失败），已并入 E-007 的 app.isReady 检查

  test('E-002: 应用未打包状态（开发模式）', async () => {
    const isPackaged = await ctx.app.evaluate(async ({ app }) => app.isPackaged)
    expect(isPackaged).toBe(false)
  })

  test('E-003: 窗口截图功能', async () => {
    // 随机后缀避免并行 worker 互相覆盖固定文件名；try/finally 保证断言失败也清理
    const path = join(tmpdir(), `inkmind-e2e-shot-${randomUUID()}.png`)
    try {
      await ctx.page.screenshot({ path })
      expect(existsSync(path)).toBe(true)
    } finally {
      await rm(path, { force: true }).catch(() => undefined)
    }
  })

  test('E-004: app.getPath 返回有效路径', async () => {
    const userData = await ctx.app.evaluate(async ({ app }) => app.getPath('userData'))
    expect(userData).toBeTruthy()
  })

  test('E-005: firstWindow 返回有效 Page', async () => {
    const win = await ctx.app.firstWindow()
    expect(win).toBeDefined()
    expect(await win.title()).toBeTruthy()
  })

  test('E-006: BrowserWindow 实例存在', async () => {
    const count = await ctx.app.evaluate(async ({ BrowserWindow }) =>
      BrowserWindow.getAllWindows().length
    )
    expect(count).toBeGreaterThan(0)
  })

  test('E-007: app.isReady 返回 true（含原 E-001 启动成功验证）', async () => {
    const result = await ctx.app.evaluate(async ({ app }) => ({
      ready: app.isReady(),
    }))
    expect(result.ready).toBe(true)
  })

  test('E-008: 视口设置为 2K 分辨率', async () => {
    // 请求 2K；显示工作区更小时 helper 按工作区钳制（宿主静默再钳时非严格模式自洽收敛）
    await setViewport(ctx.app, ctx.page, { width: 2560, height: 1440 }, { exact: false })
    // Electron 物理改窗（无仿真视口）下 page.viewportSize() 恒为 null：
    // 真实视口只能读渲染器 innerWidth/innerHeight（与 setViewport 收敛对账同源）
    const [w, h] = await ctx.page.evaluate(() => [window.innerWidth, window.innerHeight])
    const area = await ctx.app.evaluate(async ({ screen }) => {
      const a = screen.getPrimaryDisplay().workArea
      return { width: a.width, height: a.height }
    })
    // 内容区与渲染视口合一（无空白区不变量）：窗口内容区即渲染视口（按 page URL 定位承载窗口，与 helper 同口径）
    const pageUrl = ctx.page.url()
    const bounds = await ctx.app.evaluate(async ({ BrowserWindow }, url: string) => {
      const wins = BrowserWindow.getAllWindows().filter(x => !x.isDestroyed())
      const target = wins.find(x => x.webContents.getURL() === url) ?? (wins.length === 1 ? wins[0] : undefined)
      return target ? target.getContentBounds() : null
    }, pageUrl)
    expect(w).toBe(bounds!.width)
    expect(h).toBe(bounds!.height)
    // 2K 请求的包络：不超过请求值、不低于启动基线（宿主钳制只可能落在其间）
    expect(w).toBeLessThanOrEqual(Math.min(2560, area.width))
    expect(h).toBeLessThanOrEqual(1440)
    expect(w).toBeGreaterThanOrEqual(1280)
    expect(h).toBeGreaterThanOrEqual(720)
  })
})

// ==================== contextBridge 白名单验证 ====================

test.describe('TC-Bridge: contextBridge 白名单', () => {

  test('Bridge-001: window.inkmind 存在', async () => {
    const exists = await ctx.page.evaluate(() => Boolean(window.inkmind))
    expect(exists).toBe(true)
  })

  test('Bridge-002: window.inkmind 含所有命名空间', async () => {
    const result = await ctx.page.evaluate(() => {
      const w = window.inkmind
      // preload 全量命名空间清单（src/preload/index.ts）：整体缺失时本用例必须红。
      // window 命名空间已随 setTitle 死接口清理移除（renderer 零消费者，标题由主进程锁定），清单不含它
      return {
        workspace: Boolean(w.workspace),
        editor: Boolean(w.editor),
        agent: Boolean(w.agent),
        writing: Boolean(w.writing),
        pipeline: Boolean(w.pipeline),
        status: Boolean(w.status),
        settings: Boolean(w.settings),
        skills: Boolean(w.skills),
        notifications: Boolean(w.notifications),
        log: Boolean(w.log),
      }
    })
    Object.values(result).forEach((v) => expect(v).toBe(true))
  })

  test('Bridge-003: window.inkmind.workspace API 完整', async () => {
    const result = await ctx.page.evaluate(() => {
      const w = window.inkmind.workspace
      return {
        listNovels: typeof w.listNovels === 'function',
        createNovel: typeof w.createNovel === 'function',
        deleteNovels: typeof w.deleteNovels === 'function',
        scanNovels: typeof w.scanNovels === 'function',
        openNovel: typeof w.openNovel === 'function',
        getPath: typeof w.getPath === 'function',
        pickDirectory: typeof w.pickDirectory === 'function',
        // editor.readTree 的完整性断言归属 02-editor.spec.ts 的 editor 命名空间用例，
        // 不再混入 workspace 完整性检查（避免失败归因误导）
      }
    })
    Object.values(result).forEach((v) => expect(v).toBe(true))
  })

  test('Bridge-004: ipcRenderer 原始对象不暴露', async () => {
    const exposed = await ctx.page.evaluate(() => {
      // 泄漏探测需绕过类型系统：检测 window 上不应存在的 Node 全局
      return Reflect.get(window, 'ipcRenderer') !== undefined ||
             Reflect.get(window, 'require') !== undefined
    })
    expect(exposed).toBe(false)
  })

  test('Bridge-005: process 对象不暴露（contextIsolation）', async () => {
    const exposed = await ctx.page.evaluate(() => {
      const proc = Reflect.get(window, 'process')
      return proc !== undefined && proc !== null
    })
    expect(exposed).toBe(false)
  })
})

// ==================== 安全与进程隔离 ====================

test.describe('TC-Security: 安全与进程隔离', () => {

  // 原 Sec-001/Sec-002 实为同一断言的重复（均只检测渲染进程 require 全局不存在，
  // 并未分别实际加载 node:fs / node:path），合并为一条（同 E-001 并入 E-007 的先例）
  test('Sec-001: 渲染进程不暴露 require 全局（无法加载 node:fs / node:path）', async () => {
    const canRequire = await ctx.page.evaluate(() => {
      // 泄漏探测需绕过类型系统：检测不应存在的 Node require 全局；若存在则尝试实际加载模块
      try {
        const req = Reflect.get(window, 'require')
        if (typeof req !== 'function') return false
        const load = req as (module: string) => unknown
        return load('fs') !== undefined || load('path') !== undefined
      } catch { return false }
    })
    expect(canRequire).toBe(false)
  })

  test('Sec-003: API Key（sk- 前缀）明文不落盘', async () => {
    // 检测范围：OpenAI/DeepSeek 风格的 sk- / sk_test 前缀密钥。
    // 非 sk 前缀的密钥格式（如 key-、Bearer）不在本用例覆盖范围内。
    const inkmindDir = join(ctx.workspaceRoot, '.inkmind')
    // ADR-017：凭据只落 local/auth.json（saveAuthMap 只写该路径），旧路径 auth.json 不存在
    expect(existsSync(join(inkmindDir, 'auth.json'))).toBe(false)
    const authPath = join(inkmindDir, 'local', 'auth.json')
    if (!existsSync(authPath)) {
      test.info().annotations.push({ type: 'skip-reason', description: 'local/auth.json 不存在（未配置供应商），无落盘密钥可检查' })
      return
    }
    const content = await readFile(authPath, 'utf-8')
    // 加密存储依赖运行平台（Windows DPAPI）；无加密可用时实现按 ADR-017 回退
    // plain: 前缀明文（回退路径由集成测试单独覆盖），此时跳过密文断言并附明确原因
    const encrypted = !content.includes('plain:')
    test.skip(!encrypted, '平台加密不可用（safeStorage 回退 plain:），跳过明文不落盘断言')
    expect(content).not.toContain('sk-')
    expect(content).not.toContain('sk_test')
  })

  test('Sec-004: config.json 记录 workspaceRoot', async () => {
    const configPath = ctx.configFile
    const content = await readFile(configPath, 'utf-8')
    const config = JSON.parse(content)
    expect(config.workspaceRoot).toBe(ctx.workspaceRoot)
  })

  test('Sec-005: 小说名称特殊字符处理', async () => {
    await ctx.page.evaluate(() => { window.location.hash = '#/' })
    await ctx.page.waitForSelector('.novel-list-view')

    await ctx.page.locator('.app-header').getByRole('button', { name: '新建小说' }).click()
    // 含空格与合法特殊字符（& 不在应用拒绝的 <>:"|?* 之列），匹配用例名「特殊字符处理」的实际覆盖
    await ctx.page.getByPlaceholder('可选，留空稍后在工作台命名').fill('测试 小说A&B')
    const dialog = ctx.page.locator('[role="dialog"]').filter({ hasText: '创建新作品' }).first()
    await dialog.getByRole('button', { name: '创建' }).click()
    await expect(dialog).toBeHidden()

    // 目录创建为异步落盘：轮询替代固定等待，慢盘/慢渲染下不误报
    await expect.poll(() => existsSync(novelDir(ctx, '测试 小说A&B')), { timeout: 5_000 }).toBe(true)
  })
})
