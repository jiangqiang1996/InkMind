/**
 * 专项 E2E：小说列表加载状态（LoadingSkeleton / ErrorState）。
 *
 * 通过替换主进程 workspace:list-novels 处理器制造慢响应/失败，覆盖 NovelListView
 * 依 store.listStatus 渲染的三条路径：
 *   L1 慢 IPC：加载期间展示骨架屏（role=status + 无障碍文案），解析后落到空态。
 *   L2 IPC 失败：错误态展示失败标题与错误信息；失败未解除时点「重新加载」仍回错误态；
 *      恢复原始处理器后再点「重新加载」回到正常（空工作空间 → 空态）。
 *   L3 全程渲染进程控制台零错误（afterAll closeElectronSession 同口径兜底）。
 */
import { test, expect } from '@playwright/test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { launchElectronSession, closeElectronSession, projectRoot, type ElectronSession } from './helpers/electron-session'

test.describe.configure({ mode: 'serial' })
// 本文件断言骨架屏这一瞬态；开启 trace 后 Playwright 在 reload 后注入/截图的开销会把 3s
// 慢桩窗口整体吃掉（实测首个命令到 5.5s 才到页面，骨架已退场），无法观测真实 UI 行为。
test.use({ trace: 'off' })
test.setTimeout(120_000)

let session: ElectronSession

/** 被测 IPC 通道名：与主进程注册处同源（defaults/constants.json ipcChannels 段，e2e 无 vitest setup 故直读出厂文件），避免字面量漂移 */
const IPC_CHANNELS = (JSON.parse(readFileSync(join(projectRoot, 'defaults', 'constants.json'), 'utf-8')) as { ipcChannels: Record<string, string> }).ipcChannels
const LIST_CHANNEL = IPC_CHANNELS.WORKSPACE_LIST_NOVELS
/** 慢桩闸门在主进程 globalThis 上的键：测试观测到骨架屏后再显式放行，避免固定延迟与启动抖动竞态 */
const SLOW_GATE_KEY = '__e2eSlowListGate'
/** 桩错误文案：Electron 序列化后渲染层消息形如 "Error invoking remote method '…': Error: <文案>"，断言用子串 */
const STUB_ERROR_MESSAGE = '模拟列表读取失败'
/** 原始处理器在主进程 globalThis 上的暂存键（跨 app.evaluate 调用共享） */
const ORIGINAL_HANDLER_KEY = '__e2eOriginalListNovelsHandler'

/**
 * 替换列表 IPC 处理器：slow = 挂起直到测试调用 releaseSlowList 后返回空列表；throw = 模拟主进程读取失败。
 * removeHandler + handle 组合避免 Electron "second handler" 重复注册抛错。
 */
async function stubListNovels(kind: 'slow' | 'throw') {
  await session.app.evaluate(({ ipcMain }, { channel, kind, message, gateKey }) => {
    ipcMain.removeHandler(channel)
    if (kind === 'slow') {
      const gate = Promise.withResolvers<void>()
      ;(globalThis as unknown as Record<string, unknown>)[gateKey] = gate
      ipcMain.handle(channel, async () => {
        await gate.promise
        return { novels: [] }
      })
    } else {
      ipcMain.handle(channel, () => { throw new Error(message) })
    }
  }, { channel: LIST_CHANNEL, kind, message: STUB_ERROR_MESSAGE, gateKey: SLOW_GATE_KEY })
}

/** 放行 slow 桩挂起的 list-novels 请求（返回 novels: []） */
async function releaseSlowList() {
  await session.app.evaluate((_event, { gateKey }) => {
    const gate = (globalThis as unknown as Record<string, unknown>)[gateKey] as { resolve?: () => void } | undefined
    gate?.resolve?.()
    delete (globalThis as unknown as Record<string, unknown>)[gateKey]
  }, { gateKey: SLOW_GATE_KEY })
}

/**
 * 恢复原始处理器：_invokeHandlers 中存的是 Electron 内部包装函数
 * （(event, ...args) => Promise<{result|error}>），必须直接 set 回 Map；
 * 若经 handle() 重新注册会再包一层，破坏 invoke 返回形状。
 */
async function restoreListNovels() {
  await session.app.evaluate(({ ipcMain }, { channel, key }) => {
    const original = (globalThis as unknown as Record<string, unknown>)[key]
    if (typeof original !== 'function') throw new Error(`通道 ${channel} 的原始处理器未捕获，无法恢复`)
    ipcMain.removeHandler(channel)
    ;(ipcMain as unknown as { _invokeHandlers: Map<string, unknown> })._invokeHandlers.set(channel, original)
  }, { channel: LIST_CHANNEL, key: ORIGINAL_HANDLER_KEY })
}

test.beforeAll(async () => {
  session = await launchElectronSession('list-load-states')
  // 装桩前捕获原始处理器（结构守卫同 helpers getIpcChannels：内部结构变化时显式失败）
  await session.app.evaluate(({ ipcMain }, { channel, key }) => {
    const handlers = (ipcMain as unknown as { _invokeHandlers?: Map<string, unknown> })._invokeHandlers
    if (!handlers) throw new Error('Electron ipcMain._invokeHandlers 不可用：内部结构已变化，本用例需适配')
    const original = handlers.get(channel)
    if (typeof original !== 'function') throw new Error(`通道 ${channel} 的原始处理器不存在，无法在装桩前捕获`)
    ;(globalThis as unknown as Record<string, unknown>)[key] = original
  }, { channel: LIST_CHANNEL, key: ORIGINAL_HANDLER_KEY })
})

test.afterAll(async () => {
  await closeElectronSession(session)
})

test.describe('小说列表加载状态', () => {
  test('L1: 慢速列表 IPC 加载期间展示骨架屏，解析后落到空态', async () => {
    await stubListNovels('slow')
    // 重载使 NovelListView 重新挂载：onMounted → loadNovels 命中挂起闸门
    await session.page.reload()

    const skeleton = session.page.locator('.loading-skeleton')
    // 预算按「重载 + 冷启动到列表挂载」给足：宿主满载时 reload 后的引导可能远超缺省 10s
    await expect(skeleton).toBeVisible({ timeout: 60_000 })
    // 无障碍契约：LoadingSkeleton 以 role=status + aria-live 播报，列表页覆盖文案为「正在加载作品列表」
    await expect(skeleton).toHaveAttribute('role', 'status')
    await expect(skeleton).toHaveAttribute('aria-label', '正在加载作品列表')

    // 放行挂起的 list-novels（novels: []）→ listStatus 'empty' → 空态替换骨架屏
    await releaseSlowList()
    await expect(session.page.locator('.novel-empty-state')).toBeVisible({ timeout: 15_000 })
    await expect(skeleton).toBeHidden()
  })

  test('L2: 列表 IPC 失败展示错误态，重试仍失败，恢复处理器后重试成功', async () => {
    await stubListNovels('throw')
    await session.page.reload()

    const errorState = session.page.locator('.error-state')
    await expect(errorState).toBeVisible()
    // ErrorState：title 由使用方传入，列表错误态传「作品列表加载失败」，描述透出 store.listError（含桩错误文案）
    await expect(errorState).toContainText('作品列表加载失败')
    await expect(errorState).toContainText(STUB_ERROR_MESSAGE)

    // 失败未解除时点「重新加载」：短暂 loading 后仍回错误态（桩同步抛出，回退极快）
    await errorState.getByRole('button', { name: '重新加载' }).click()
    await expect(errorState).toBeVisible()
    await expect(errorState).toContainText(STUB_ERROR_MESSAGE)

    // 恢复原始处理器后再重试：空工作空间 → listStatus 'empty' → 空态
    await restoreListNovels()
    await errorState.getByRole('button', { name: '重新加载' }).click()
    await expect(session.page.locator('.novel-empty-state')).toBeVisible({ timeout: 15_000 })
    await expect(errorState).toBeHidden()
  })

  test('L3: 全程渲染进程控制台无错误', async () => {
    // 与 closeElectronSession 的 teardown 兜底同口径，把失败显式落在用例内便于定位
    expect(session.consoleErrors).toEqual([])
  })
})
