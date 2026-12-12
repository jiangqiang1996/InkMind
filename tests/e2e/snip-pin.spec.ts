/**
 * 截图贴图验收（真实 Electron 桌面）：
 * - 右上角按钮出现在列表/设置窗；
 * - 截图按钮 → 全屏选择层 → 确认 → 贴图窗口 + 系统剪贴板有图；
 * - 贴图始终置顶、可左键拖动（渲染层 pointer → 主进程 setPosition）；
 * - 点击贴图后 Esc 关闭；一次可存在多张贴图，退出应用全部清理。
 *
 * 真实抓屏依赖当前会话有可枚举的屏幕源（无桌面/未授权环境整组 skip，不判失败）。
 */

import { test, expect, type Page } from '@playwright/test'
import { closeElectronSession, launchElectronSession, type ElectronSession } from './helpers/electron-session'
import { createNovelViaUI, NOVEL_SETUP_TIMEOUT_MS } from './helpers/workspace'

test.describe.configure({ mode: 'serial' })
test.setTimeout(NOVEL_SETUP_TIMEOUT_MS)

let ctx: ElectronSession
let captureAvailable = false

async function waitForNewWindowSuffix(suffix: string, before: ReadonlySet<Page>, timeout = 20_000): Promise<Page> {
  // 新 BrowserWindow 的 'window' 事件可能早于 loadURL/loadFile 落定（page.url() 仍是 about:blank），
  // 且同后缀旧窗口（上一张贴图）会干扰存在性匹配；按「调用前窗口集合」排除旧页，轮询新页 URL。
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    const page = ctx.app.windows().find(candidate => !before.has(candidate) && candidate.url().includes(suffix))
    if (page) return page
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  throw new Error(`等待新窗口 ${suffix} 超时（${timeout}ms）`)
}

async function startCaptureViaButton(): Promise<Page> {
  const before = new Set(ctx.app.windows())
  await ctx.page.locator('[data-testid="snip-capture-btn"]').click()
  const overlay = await waitForNewWindowSuffix('snip.html', before)
  await expect(overlay.locator('[data-testid="snip-confirm-btn"]')).toBeEnabled({ timeout: 20_000 })
  return overlay
}

async function startCaptureViaIpc(): Promise<Page> {
  const before = new Set(ctx.app.windows())
  await ctx.page.evaluate(() => window.inkmind.snip.start())
  const overlay = await waitForNewWindowSuffix('snip.html', before)
  await expect(overlay.locator('[data-testid="snip-confirm-btn"]')).toBeEnabled({ timeout: 20_000 })
  return overlay
}

async function confirmOverlay(overlay: Page): Promise<Page> {
  const before = new Set(ctx.app.windows())
  // 选择层会在主进程收口时销毁，点击本身可能先于导航收口而 reject；贴图窗口是最终契约
  await overlay.locator('[data-testid="snip-confirm-btn"]').click({ noWaitAfter: true }).catch(() => undefined)
  const pin = await waitForNewWindowSuffix('pin.html', before)
  const pinWindow = await ctx.app.browserWindow(pin)
  await expect.poll(
    () => pinWindow.evaluate(win => win.isVisible()),
    { timeout: 20_000 },
  ).toBe(true)
  await expect(pin.locator('[data-testid="pin-root"] img')).toBeVisible()
  return pin
}

async function pinWindowHandle(pin: Page) {
  return await ctx.app.browserWindow(pin)
}

test.beforeAll(async () => {
  ctx = await launchElectronSession('snip-pin')
  captureAvailable = await ctx.app.evaluate(async ({ desktopCapturer }) => {
    try {
      const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 16, height: 16 } })
      return sources.length > 0
    } catch {
      return false
    }
  })
})

test.afterAll(async () => {
  await closeElectronSession(ctx)
})

test.describe('截图贴图（真实桌面）', () => {
  test('SP-01 按钮三窗可见 → 选区 → 贴图/剪贴板 → 拖动 → Esc → 多贴图', async () => {
    test.skip(!captureAvailable, '当前会话没有可枚举的屏幕源（无桌面/未授权），跳过真实截屏验收')

    // 设置窗（独立 BrowserWindow）与列表窗共用右上角截图按钮
    const beforeSettings = new Set(ctx.app.windows())
    await ctx.page.evaluate(() => window.inkmind.workspace.showSettings())
    const settings = await waitForNewWindowSuffix('#/settings', beforeSettings)
    await expect(settings.locator('[data-testid="snip-capture-btn"]')).toBeVisible()
    await settings.close()

    // 工作台顶栏：同一 SnipCaptureButton 的第三处挂载（建一本临时书再关窗）
    const novelName = '截图贴图验收样书'
    await createNovelViaUI(ctx.page, novelName)
    const beforeNovel = new Set(ctx.app.windows())
    await ctx.page.locator('.novel-card').filter({ hasText: novelName }).getByRole('button', { name: '打开' }).click()
    const novel = await waitForNewWindowSuffix('/novel/', beforeNovel)
    await expect(novel.locator('[data-testid="snip-capture-btn"]')).toBeVisible({ timeout: 30_000 })
    await novel.close()

    // 第一张：按钮入口
    const overlay = await startCaptureViaButton()
    const pin = await confirmOverlay(overlay)

    const pinWindow = await pinWindowHandle(pin)
    const pinInfo = await pinWindow.evaluate(win => ({
      visible: win.isVisible(),
      alwaysOnTop: win.isAlwaysOnTop(),
      bounds: win.getBounds(),
    }))
    expect(pinInfo.visible).toBe(true)
    expect(pinInfo.alwaysOnTop).toBe(true)
    expect(pinInfo.bounds.width).toBeGreaterThan(0)
    expect(pinInfo.bounds.height).toBeGreaterThan(0)

    const image = await pin.locator('img').evaluate(img => ({
      width: (img as HTMLImageElement).naturalWidth,
      height: (img as HTMLImageElement).naturalHeight,
    }))
    expect(image.width).toBeGreaterThan(0)
    expect(image.height).toBeGreaterThan(0)

    const clipboard = await ctx.app.evaluate(async ({ clipboard }) => {
      const items = await clipboard.read()
      const item = items.find(entry => entry.types.includes('image/png'))
      if (!item) return { hasImage: false, bytes: 0 }
      const image = await item.getType('image/png')
      return { hasImage: true, bytes: image instanceof Blob ? image.size : 0 }
    })
    expect(clipboard.hasImage).toBe(true)
    expect(clipboard.bytes).toBeGreaterThan(0)

    // 左键拖动：渲染层按 screenX/screenY 计算目标位置，主进程 setPosition。
    // 拖动方向自适应：贴图窗落在屏幕左缘（before.x < 80）时向左拖的目标会被钳到 0、
    // 「x 变小」无可行方向，此时向右拖并断言 x 变大——方向随落点走，契约是「拖得动」
    const before = await pinWindow.evaluate(win => win.getBounds())
    const dragLeft = before.x >= 80
    const targetX = dragLeft ? before.x - 80 : before.x + 80
    const targetY = before.y + 40
    await pin.evaluate(({ screenX, screenY }) => {
      const root = document.querySelector('[data-testid="pin-root"]') as HTMLElement
      const pointerId = 17
      root.dispatchEvent(new PointerEvent('pointerdown', {
        bubbles: true, cancelable: true, button: 0, buttons: 1, pointerId,
        clientX: 10, clientY: 10, screenX, screenY,
      }))
      root.dispatchEvent(new PointerEvent('pointermove', {
        bubbles: true, cancelable: true, button: 0, buttons: 1, pointerId,
        clientX: 10, clientY: 10, screenX, screenY,
      }))
      root.dispatchEvent(new PointerEvent('pointerup', {
        bubbles: true, cancelable: true, button: 0, pointerId,
        clientX: 10, clientY: 10, screenX, screenY,
      }))
    }, { screenX: targetX + 10, screenY: targetY + 10 })
    const pollX = expect.poll(
      async () => (await pinWindow.evaluate(win => win.getBounds())).x,
      { timeout: 10_000 },
    )
    if (dragLeft) await pollX.toBeLessThan(before.x)
    else await pollX.toBeGreaterThan(before.x)

    // 点击贴图取得焦点后 Esc 关闭
    await pin.locator('[data-testid="pin-root"]').click({ position: { x: 8, y: 8 } })
    // Esc 处理器会在按键回调内销毁窗口，Playwright 的 press 可能先收到 target closed；关闭结果以 isClosed 为准
    await pin.keyboard.press('Escape').catch(() => undefined)
    await expect.poll(() => pin.isClosed(), { timeout: 10_000 }).toBe(true)

    // 第二张：IPC 入口（同时验证多贴图；第一张已关闭，这里连续保留两张）
    const overlay2 = await startCaptureViaButton()
    const pin2 = await confirmOverlay(overlay2)
    const overlay3 = await startCaptureViaIpc()
    const pin3 = await confirmOverlay(overlay3)

    const pinPages = ctx.app.windows().filter(page => page.url().includes('pin.html'))
    expect(pinPages.length).toBe(2)
    const visible = await ctx.app.evaluate(async ({ BrowserWindow }) => {
      return BrowserWindow.getAllWindows()
        .filter(win => !win.isDestroyed() && win.webContents.getURL().includes('pin.html'))
        .map(win => ({ visible: win.isVisible(), alwaysOnTop: win.isAlwaysOnTop() }))
    })
    expect(visible).toHaveLength(2)
    expect(visible.every(item => item.visible && item.alwaysOnTop)).toBe(true)

    // 收尾：关闭全部贴图（避免影响后续套件/退出清理）
    for (const page of [pin2, pin3]) {
      // 关闭动作在事件回调内销毁窗口，evaluate 回执可能收到 target closed
      await page.evaluate(() => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })))
        .catch(() => undefined)
    }
    await expect.poll(
      () => ctx.app.windows().filter(page => page.url().includes('pin.html')).length,
      { timeout: 10_000 },
    ).toBe(0)
  })

  test('SP-03 拖边角手柄缩放、拖动选区与贴图落点对齐', async () => {
    test.skip(!captureAvailable, '当前会话没有可枚举的屏幕源（无桌面/未授权），跳过真实截屏验收')

    const overlay = await startCaptureViaButton()
    const selection = overlay.locator('[data-testid="snip-selection"]')
    const before = await selection.boundingBox()
    expect(before).not.toBeNull()
    const viewport = await overlay.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight }))
    // 测试进程无法移动 OS 光标，初始方框会落在真实光标处；按当前四边余量挑一个可增大的方向
    const verticalUp = before!.y > 40
    const verticalDown = before!.y + before!.height < viewport.height - 40
    const horizontalLeft = before!.x > 40
    const choice = verticalUp
      ? { handleClass: '.snip-handle-n', dx: 0, dy: -40, axis: 'height' as const }
      : verticalDown
        ? { handleClass: '.snip-handle-s', dx: 0, dy: 40, axis: 'height' as const }
        : horizontalLeft
          ? { handleClass: '.snip-handle-w', dx: -40, dy: 0, axis: 'width' as const }
          : { handleClass: '.snip-handle-e', dx: 40, dy: 0, axis: 'width' as const }
    const handleBox = await overlay.locator(choice.handleClass).boundingBox()
    expect(handleBox).not.toBeNull()
    const startX = handleBox!.x + handleBox!.width / 2
    const startY = handleBox!.y + handleBox!.height / 2
    await overlay.mouse.move(startX, startY)
    await overlay.mouse.down()
    await overlay.mouse.move(startX + choice.dx, startY + choice.dy, { steps: 6 })
    await overlay.mouse.up()
    const beforeSize = choice.axis === 'height' ? before!.height : before!.width
    await expect.poll(async () => {
      const current = await selection.boundingBox()
      if (!current) return 0
      return choice.axis === 'height' ? current.height : current.width
    }, { timeout: 5_000 }).toBeGreaterThan(beforeSize + 30)

    const after = await selection.boundingBox()
    expect(after).not.toBeNull()
    const afterSize = choice.axis === 'height' ? after!.height : after!.width
    expect(afterSize).toBeGreaterThan(beforeSize + 30)

    // 拖动方框内部移动位置：移动方向按四边余量选择，确保不会撞到视口边界
    const centerX = after!.x + after!.width / 2
    const centerY = after!.y + after!.height / 2
    const dx = after!.x > 20 ? -20 : 20
    const dy = after!.y > 20 ? -20 : 20
    await overlay.mouse.move(centerX, centerY)
    await overlay.mouse.down()
    await overlay.mouse.move(centerX + dx, centerY + dy, { steps: 5 })
    await overlay.mouse.up()
    await expect.poll(async () => {
      const current = await selection.boundingBox()
      if (!current) return false
      return Math.round(current.x) !== Math.round(after!.x) || Math.round(current.y) !== Math.round(after!.y)
    }, { timeout: 5_000 }).toBe(true)
    const finalBox = await selection.boundingBox()
    expect(finalBox).not.toBeNull()
    const overlayWindow = await ctx.app.browserWindow(overlay)
    const overlayBounds = await overlayWindow.evaluate(win => win.getBounds())

    const pin = await confirmOverlay(overlay)
    const pinWindow = await ctx.app.browserWindow(pin)
    const bounds = await pinWindow.evaluate(win => win.getBounds())
    const pinSize = choice.axis === 'height' ? bounds.height : bounds.width
    expect(Math.abs(pinSize - afterSize)).toBeLessThanOrEqual(2)
    expect(Math.abs(bounds.width - finalBox!.width)).toBeLessThanOrEqual(2)
    expect(Math.abs(bounds.height - finalBox!.height)).toBeLessThanOrEqual(2)
    expect(Math.abs(bounds.x - (overlayBounds.x + finalBox!.x))).toBeLessThanOrEqual(2)
    expect(Math.abs(bounds.y - (overlayBounds.y + finalBox!.y))).toBeLessThanOrEqual(2)
    await pin.keyboard.press('Escape').catch(() => undefined)
    await expect.poll(() => pin.isClosed(), { timeout: 10_000 }).toBe(true)
  })

  test('SP-02 选择层 Esc 取消不产生贴图', async () => {
    test.skip(!captureAvailable, '当前会话没有可枚举的屏幕源（无桌面/未授权），跳过真实截屏验收')

    const overlay = await startCaptureViaButton()
    // 取消处理器会在按键回调内销毁选择层，press 可能先收到 target closed；结果以 isClosed 为准
    await overlay.keyboard.press('Escape').catch(() => undefined)
    await expect.poll(() => overlay.isClosed(), { timeout: 10_000 }).toBe(true)
    const pinCount = ctx.app.windows().filter(page => page.url().includes('pin.html')).length
    expect(pinCount).toBe(0)
  })
})
