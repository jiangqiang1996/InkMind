/**
 * 09-pomodoro E2E 测试 - 番茄钟计时器 UI
 *
 * 覆盖: 启动/暂停、工作/休息循环、时长配置、跨重载持久化
 * 设计用例编号为追溯锚点；设计文档未随仓库存放
 * 分辨率: 2K (2560x1440) - 固定 PC 布局
 */

import { test, expect, type Page, type Locator } from '@playwright/test'
import { closeElectronSession, launchElectronSession, type ElectronSession } from './helpers/electron-session'
import { createNovelViaUI, NOVEL_SETUP_TIMEOUT_MS } from './helpers/workspace'

let session: ElectronSession
let workspace: Page

test.describe.configure({ mode: 'serial' })
test.setTimeout(NOVEL_SETUP_TIMEOUT_MS)

test.beforeAll(async () => {
  session = await launchElectronSession('09-pomodoro')
  await createNovelViaUI(session.page, '番茄钟测试')
  const opened = session.app.waitForEvent('window')
  await session.page.locator('.novel-card').filter({ hasText: '番茄钟测试' }).getByRole('button', { name: '打开' }).click()
  workspace = await opened
  await expect(workspace.locator('.workspace-shell')).toBeVisible({ timeout: 15_000 })
  await workspace.bringToFront()
})

test.afterAll(async () => {
  await closeElectronSession(session)
})

/** 时长键名与 usePomodoro.ts 的 LS_WORK_KEY/LS_BREAK_KEY 保持一致；存储单位为秒 */
const LS_WORK_KEY = 'pomodoro-work-duration'
const LS_BREAK_KEY = 'pomodoro-break-duration'

/** 写入 localStorage 时长键（单位为秒；缺省键不写入），reload 后生效 */
async function setDurations(page: Page, durations: { work?: string; brk?: string }) {
  const args: [string, string, string | undefined, string | undefined] = [LS_WORK_KEY, LS_BREAK_KEY, durations.work, durations.brk]
  await page.evaluate(([wk, bk, w, b]) => {
    if (w !== undefined) localStorage.setItem(wk, w)
    if (b !== undefined) localStorage.setItem(bk, b)
  }, args)
}

/** 确保番茄钟处于暂停态：若运行中则点击暂停，用轮询断言替代固定等待 */
async function ensurePaused(timer: Locator) {
  if (await timer.evaluate(el => el.classList.contains('pomodoro-running'))) {
    await timer.click()
  }
  await expect(timer).not.toHaveClass(/pomodoro-running/, { timeout: 5_000 })
}

/** 确保番茄钟处于运行态：若暂停则点击启动，用轮询断言替代固定等待 */
async function ensureRunning(timer: Locator) {
  if (!(await timer.evaluate(el => el.classList.contains('pomodoro-running')))) {
    await timer.click()
  }
  await expect(timer).toHaveClass(/pomodoro-running/, { timeout: 5_000 })
}

// ==================== TC-09-SC1: 番茄钟计时器启动/暂停 ====================

test.describe('TC-09-SC1: 番茄钟计时器启动/暂停', () => {

  test('SC1-001: 状态栏存在番茄钟入口', async () => {
    const timer = workspace.locator('.pomodoro-timer')
    await expect(timer).toBeVisible({ timeout: 10_000 })
    // 默认显示番茄图标和计时
    const icon = timer.locator('.pomodoro-icon')
    await expect(icon).toBeVisible()
    const time = timer.locator('.pomodoro-time')
    await expect(time).toBeVisible()
  })

  test('SC1-002: 点击启动计时器后显示运行中', async () => {
    const timer = workspace.locator('.pomodoro-timer')

    // 初始状态：确保未运行
    await ensurePaused(timer)

    // 点击启动
    await timer.click()
    await expect(timer).toHaveClass(/pomodoro-running/)

    // 轮询等待时间发生变化（减少），避免固定等待 2 秒
    const timeText = timer.locator('.pomodoro-time')
    const initialTime = await timeText.textContent()
    expect(initialTime).toBeTruthy()
    await expect(timeText).not.toHaveText(initialTime!, { timeout: 5_000 })
  })

  test('SC1-003: 再次点击暂停计时器', async () => {
    const timer = workspace.locator('.pomodoro-timer')

    // 确保在运行中
    await ensureRunning(timer)

    const timeText = timer.locator('.pomodoro-time')

    // 点击暂停；pause 会结算已过去的不足一秒，这之后的值才是稳定快照。
    await timer.click()
    await expect(timer).not.toHaveClass(/pomodoro-running/)
    const pausedTime = await timeText.textContent()

    await workspace.waitForTimeout(2000)
    const afterPause = await timeText.textContent()
    expect(afterPause).toBe(pausedTime)
  })

  test('SC1-004: 暂停后重新启动继续倒计时', async () => {
    const timer = workspace.locator('.pomodoro-timer')
    const timeText = timer.locator('.pomodoro-time')

    // 确保当前是暂停状态
    await ensurePaused(timer)

    // 重新启动
    await timer.click()
    await expect(timer).toHaveClass(/pomodoro-running/)

    // 轮询等待时间减少
    const afterStart0 = await timeText.textContent()
    expect(afterStart0).toBeTruthy()
    await expect(timeText).not.toHaveText(afterStart0!, { timeout: 5_000 })
  })
})

// ==================== TC-09-SC2: 工作/休息循环 ====================

test.describe('TC-09-SC2: 工作/休息循环', () => {

  test('SC2-002: 工作完成后自动进入休息', async () => {
    // 设置极短工作时长（3秒）与放宽的休息时长（10秒）：本用例只验证「工作结束进入休息」，
    // 休息窗口须覆盖 break class 轮询 + ☕ 图标断言的执行时间（2 秒短休息在慢 CI 上会先结束、
    // 图标回到 🍅 导致间歇性假失败）；「休息结束回到工作」的秒级短休息由 SC2-003 自行设置。
    // 存储单位为秒，与 usePomodoro.ts loadDuration 格式一致。
    // （原 SC2-001 为纯 setup 用例，已并入本用例，消除隐式串行依赖）
    const timer = workspace.locator('.pomodoro-timer')
    await ensurePaused(timer)
    await setDurations(workspace, { work: '3', brk: '10' })
    await workspace.reload()
    await expect(workspace.locator('.workspace-shell')).toBeVisible({ timeout: 15_000 })

    const t = workspace.locator('.pomodoro-timer')
    await expect(t).toBeVisible({ timeout: 10_000 })
    await ensurePaused(t)
    await t.click()

    // 等待工作周期完成并在休息窗口内观察状态，避免跨过短休息周期。
    await expect(t).toHaveClass(/pomodoro-break/, { timeout: 5_000 })

    // 图标应变为 ☕
    await expect(t.locator('.pomodoro-icon')).toHaveText('☕')
  })

  test('SC2-003: 休息结束后自动回到工作', async () => {
    // 自行设置秒级时长并 reload 触发：SC2-002 使用 10 秒长休息，本用例不再继承其
    // 残留休息状态（消除跨用例时序耦合，模式与 SC2-004 一致）
    await setDurations(workspace, { work: '3', brk: '2' })
    await workspace.reload()
    await expect(workspace.locator('.workspace-shell')).toBeVisible({ timeout: 15_000 })

    const timer = workspace.locator('.pomodoro-timer')
    await expect(timer).toBeVisible({ timeout: 5_000 })
    await ensurePaused(timer)
    await timer.click()
    // 等待工作结束并进入休息（轮询而非固定 5 秒等待）
    await expect(timer).toHaveClass(/pomodoro-break/, { timeout: 6_000 })

    // 轮询等待休息周期完成，回到工作状态（自动重试断言替代硬等 4 秒）
    await expect(timer).not.toHaveClass(/pomodoro-break/, { timeout: 8_000 })

    const icon = timer.locator('.pomodoro-icon')
    const iconText = await icon.textContent()
    expect(iconText).toBe('🍅')
  })

  test('SC2-004: 休息期间暂停后重新启动', async () => {
    // 设置极短时长
    await setDurations(workspace, { work: '3', brk: '5' })
    await workspace.reload()
    await expect(workspace.locator('.workspace-shell')).toBeVisible({ timeout: 15_000 })

    const timer = workspace.locator('.pomodoro-timer')
    await expect(timer).toBeVisible({ timeout: 5_000 })

    // 确保暂停
    await ensurePaused(timer)

    // 启动并等待进入休息（轮询而非固定 5 秒）
    await timer.click()
    await expect(timer).toHaveClass(/pomodoro-break/, { timeout: 6_000 })

    // 在休息中暂停
    await ensurePaused(timer)

    const timeBefore = await timer.locator('.pomodoro-time').textContent()
    expect(timeBefore).toBeTruthy()

    // 重新启动
    await timer.click()
    await expect(timer).toHaveClass(/pomodoro-running/)

    // 轮询等待时间变化（减少），避免硬等 2 秒
    await expect(timer.locator('.pomodoro-time')).not.toHaveText(timeBefore!, { timeout: 5_000 })
  })
})

// ==================== TC-09-SC3: 时长配置 ====================

test.describe('TC-09-SC3: 时长配置', () => {

  test('SC3-001: 设置工作时长为 15 分钟并持久化', async () => {
    // 暂停计时器
    const timer = workspace.locator('.pomodoro-timer')
    await ensurePaused(timer)

    // 设置 15 分钟工作时长（存储单位为秒，与 usePomodoro.ts loadDuration 一致）
    await setDurations(workspace, { work: '900' })

    // 刷新使设置生效
    await workspace.reload()
    await expect(workspace.locator('.workspace-shell')).toBeVisible({ timeout: 15_000 })

    // 验证初始显示为 15:00（900 秒 = 15 分钟）
    const timeText = workspace.locator('.pomodoro-time')
    await expect(timeText).toBeVisible({ timeout: 5_000 })
    const display = await timeText.textContent()
    expect(display).toMatch(/15:00/)
  })

  test('SC3-002: 设置休息时长为 10 分钟并持久化', async () => {
    // 设置休息时长 600 秒并配合极短工作时长（3 秒）触发进入休息阶段，
    // 验证应用侧可观察行为（休息倒计时从 10:00 起跳），而非自写自读 localStorage 的同义反复
    await setDurations(workspace, { work: '3', brk: '600' })
    await workspace.reload()
    await expect(workspace.locator('.workspace-shell')).toBeVisible({ timeout: 15_000 })

    const timer = workspace.locator('.pomodoro-timer')
    await expect(timer).toBeVisible({ timeout: 10_000 })
    await ensurePaused(timer)
    await timer.click()

    // 工作段结束后进入休息：休息倒计时基于应用加载的 600 秒起跳（允许轮询期间已走数秒）
    await expect(timer).toHaveClass(/pomodoro-break/, { timeout: 8_000 })
    // 休息态显示带「休息 」前缀（pomodoroDisplay），按 MM:SS 正则提取，避免前缀污染解析
    const raw = (await timer.locator('.pomodoro-time').textContent()) ?? ''
    const match = raw.match(/(\d{1,3}):(\d{2})/)
    if (!match) throw new Error(`休息态时间格式异常: ${raw}`)
    const seconds = Number(match[1]) * 60 + Number(match[2])
    expect(seconds).toBeGreaterThanOrEqual(590)
    expect(seconds).toBeLessThanOrEqual(600)
  })

  test('SC3-003: 无效时长值回退到默认', async () => {
    // 暂停计时器
    const timer = workspace.locator('.pomodoro-timer')
    await ensurePaused(timer)

    // 设置无效值
    await setDurations(workspace, { work: 'invalid', brk: '-5' })

    await workspace.reload()
    await expect(workspace.locator('.workspace-shell')).toBeVisible({ timeout: 15_000 })

    // 默认工作时长 25 分钟 = 25:00
    const timeText = workspace.locator('.pomodoro-time')
    await expect(timeText).toBeVisible({ timeout: 5_000 })
    const display = await timeText.textContent()
    expect(display).toMatch(/25:00/)
  })

  test('SC3-004: 零值时长回退到默认', async () => {
    await setDurations(workspace, { work: '0' })

    await workspace.reload()
    await expect(workspace.locator('.workspace-shell')).toBeVisible({ timeout: 15_000 })

    const timeText = workspace.locator('.pomodoro-time')
    await expect(timeText).toBeVisible({ timeout: 5_000 })
    const display = await timeText.textContent()
    // 零值回退到默认 25:00
    expect(display).toMatch(/25:00/)
  })

  test('SC3-005: 设置弹层 Esc 关闭并把焦点归还触发器', async () => {
    const pomodoroTrigger = workspace.locator('.pomodoro-setting-trigger')
    await pomodoroTrigger.click()
    await expect(workspace.locator('.pomodoro-setting-popover')).toBeVisible()
    await workspace.keyboard.press('Escape')
    await expect(workspace.locator('.pomodoro-setting-popover')).toHaveCount(0)
    await expect(pomodoroTrigger).toBeFocused()

    // 每日目标弹层同一条 Escape 仲裁链（两个弹层共用关闭出口与焦点归位）
    const goalTrigger = workspace.locator('.daily-goal-trigger')
    await goalTrigger.click()
    await expect(workspace.locator('.goal-setting-popover')).toBeVisible()
    await workspace.keyboard.press('Escape')
    await expect(workspace.locator('.goal-setting-popover')).toHaveCount(0)
    await expect(goalTrigger).toBeFocused()
  })
})

// ==================== TC-09-SC4: 跨重载持久化 ====================

test.describe('TC-09-SC4: 跨重载持久化', () => {

  test('SC4-001: 设置时长后重载保持', async () => {
    // 设置自定义时长
    await setDurations(workspace, { work: '1800', brk: '300' })

    // 第一次重载
    await workspace.reload()
    await expect(workspace.locator('.workspace-shell')).toBeVisible({ timeout: 15_000 })

    const timeText = workspace.locator('.pomodoro-time')
    await expect(timeText).toBeVisible({ timeout: 5_000 })
    const firstDisplay = await timeText.textContent()

    // 第二次重载
    await workspace.reload()
    await expect(workspace.locator('.workspace-shell')).toBeVisible({ timeout: 15_000 })

    const timeText2 = workspace.locator('.pomodoro-time')
    await expect(timeText2).toBeVisible({ timeout: 5_000 })
    const secondDisplay = await timeText2.textContent()

    // 两次重载后应显示相同的初始值
    expect(secondDisplay).toBe(firstDisplay)
  })

  test('SC4-002: 启动后重载回到未运行状态', async () => {
    const timer = workspace.locator('.pomodoro-timer')

    // 确保暂停
    await ensurePaused(timer)

    // 设置时长并启动
    // 25 秒（存储单位为秒），短时长便于观察重载后行为
    await setDurations(workspace, { work: '25' })
    await workspace.reload()
    await expect(workspace.locator('.workspace-shell')).toBeVisible({ timeout: 15_000 })

    const t = workspace.locator('.pomodoro-timer')
    await expect(t).toBeVisible({ timeout: 5_000 })

    // 启动
    await t.click()
    await expect(t).toHaveClass(/pomodoro-running/)

    // 重载
    await workspace.reload()
    await expect(workspace.locator('.workspace-shell')).toBeVisible({ timeout: 15_000 })

    // 重载后应回到未运行状态
    const afterReload = workspace.locator('.pomodoro-timer')
    await expect(afterReload).toBeVisible({ timeout: 5_000 })
    const isRunningAfter = await afterReload.evaluate(el => el.classList.contains('pomodoro-running'))
    expect(isRunningAfter).toBe(false)
  })

  test('SC4-003: 休息状态信息不跨重载保留', async () => {
    // 设置极短时长并触发休息
    await setDurations(workspace, { work: '3', brk: '10' })
    await workspace.reload()
    await expect(workspace.locator('.workspace-shell')).toBeVisible({ timeout: 15_000 })

    const timer = workspace.locator('.pomodoro-timer')
    await expect(timer).toBeVisible({ timeout: 5_000 })

    // 启动并等待进入休息（轮询而非固定 5 秒）
    await ensurePaused(timer)
    await timer.click()
    await expect(timer).toHaveClass(/pomodoro-break/, { timeout: 6_000 })

    // 重载
    await workspace.reload()
    await expect(workspace.locator('.workspace-shell')).toBeVisible({ timeout: 15_000 })

    const afterReload = workspace.locator('.pomodoro-timer')
    await expect(afterReload).toBeVisible({ timeout: 5_000 })
    // 重载后不应在休息状态
    const isBreakAfter = await afterReload.evaluate(el => el.classList.contains('pomodoro-break'))
    expect(isBreakAfter).toBe(false)

    // 图标应为番茄
    const icon = afterReload.locator('.pomodoro-icon')
    const iconText = await icon.textContent()
    expect(iconText).toBe('🍅')
  })

  test('SC4-004: 恢复默认时长配置后重载显示 25:00', async () => {
    // 重置为默认值
    await setDurations(workspace, { work: '1500', brk: '300' })

    await workspace.reload()
    await expect(workspace.locator('.workspace-shell')).toBeVisible({ timeout: 15_000 })

    const timeText = workspace.locator('.pomodoro-time')
    await expect(timeText).toBeVisible({ timeout: 5_000 })
    const display = await timeText.textContent()
    // 1500s = 25:00
    expect(display).toMatch(/25:00/)
  })
})