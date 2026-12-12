/**
 * usePomodoro 单元测试
 * 覆盖：工作/休息循环、start/pause/reset/skip、localStorage 持久化、
 * 时长设置、回调、竞态条件修复
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { C } from '@shared/app-config'

// ---- helpers ----

function installDomStub() {
  const store = new Map<string, string>()
  const localStorageStub = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => { store.set(k, String(v)) },
    removeItem: (k: string) => { store.delete(k) },
    clear: () => store.clear(),
  }
  const logWrite = vi.fn().mockResolvedValue(undefined)
  ;(globalThis as Record<string, unknown>).localStorage = localStorageStub
  // 复刻 preload 注入语义：vi.resetModules 后动态导入的 usePomodoro 经 window.inkmindConstants 自动回填常量持有者
  ;(globalThis as Record<string, unknown>).window = { inkmindConstants: C(), inkmind: { log: { write: logWrite } } }
  return { store, logWrite }
}

function uninstallDomStub() {
  // usePomodoro 依赖 localStorage 与常量注入（不读 document）：安装/卸载对称
  delete (globalThis as Record<string, unknown>).localStorage
  delete (globalThis as Record<string, unknown>).window
}

// ---- tests ----

describe('usePomodoro', () => {
  // beforeEach 安装一份桩句柄：各用例直接引用 stub.store，避免二次安装浪费
  let stub: ReturnType<typeof installDomStub>

  beforeEach(() => {
    stub = installDomStub()
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
    uninstallDomStub()
    vi.resetModules()
  })

  async function fresh() {
    vi.resetModules()
    const mod = await import('@/renderer/composables/usePomodoro')
    return mod.usePomodoro
  }

  describe('工作/休息循环', () => {
    it('start 开始计时，pause 暂停，reset 重置', async () => {
      const usePomodoro = await fresh()
      const pom = usePomodoro()
      pom.start()
      expect(pom.isRunning.value).toBe(true)
      vi.advanceTimersByTime(3000)
      expect(pom.timeLeft.value).toBe(25 * 60 - 3)
      pom.pause()
      expect(pom.isRunning.value).toBe(false)
      const pausedTime = pom.timeLeft.value
      vi.advanceTimersByTime(5000)
      expect(pom.timeLeft.value).toBe(pausedTime)
      pom.reset()
      expect(pom.timeLeft.value).toBe(25 * 60)
      expect(pom.isBreak.value).toBe(false)
    })

    it('工作完成触发 onComplete 并自动进入休息', async () => {
      const usePomodoro = await fresh()
      const events: string[] = []
      const onTickCalls: Array<{ timeLeft: number; isBreak: boolean }> = []
      const pom = usePomodoro({
        onComplete: () => events.push('complete'),
        onBreakStart: () => events.push('break-start'),
        onBreakEnd: () => events.push('break-end'),
        onTick: (timeLeft, isBreak) => onTickCalls.push({ timeLeft, isBreak }),
      })
      pom.setWorkDuration(1)
      expect(pom.workDuration.value).toBe(60)
      pom.start()
      vi.advanceTimersByTime(61_000)
      expect(events).toContain('complete')
      expect(events).toContain('break-start')
      expect(pom.isBreak.value).toBe(true)
      const workTicks = onTickCalls.filter(c => !c.isBreak)
      expect(workTicks.length).toBeGreaterThan(0)
      vi.advanceTimersByTime(5 * 60 * 1000 + 1000)
      expect(events).toContain('break-end')
      expect(pom.isBreak.value).toBe(false)
    })

    it('休息结束自动回到工作', async () => {
      const usePomodoro = await fresh()
      const events: string[] = []
      const pom = usePomodoro({
        onBreakEnd: () => events.push('break-end'),
        onComplete: () => events.push('complete'),
      })
      pom.setWorkDuration(1)
      pom.setBreakDuration(1)
      pom.start()
      vi.advanceTimersByTime(61_000)
      expect(pom.isBreak.value).toBe(true)
      expect(events).toContain('complete')
      vi.advanceTimersByTime(61_000)
      expect(pom.isBreak.value).toBe(false)
      expect(events).toContain('break-end')
    })
  })

  describe('skip', () => {
    it('skip 在工作时直接进入休息（手动跳过不派发休息开始事件：已停表无倒计时在跑）', async () => {
      const usePomodoro = await fresh()
      const events: string[] = []
      const pom = usePomodoro({ onBreakStart: () => events.push('break-start') })
      pom.skip()
      expect(pom.isBreak.value).toBe(true)
      expect(pom.timeLeft.value).toBe(pom.breakDuration.value)
      // skip 先停表再切相位，阶段切换守卫要求运行态 → 不派发休息开始事件
      expect(events).toEqual([])
      expect(pom.isRunning.value).toBe(false)
    })

    it('skip 在休息时回到工作', async () => {
      const usePomodoro = await fresh()
      const pom = usePomodoro()
      pom.skip()
      expect(pom.isBreak.value).toBe(true)
      pom.skip()
      expect(pom.isBreak.value).toBe(false)
      expect(pom.isRunning.value).toBe(false)
    })

    it('skip 在运行时清除计时器并停止', async () => {
      const usePomodoro = await fresh()
      const clearSpy = vi.spyOn(globalThis, 'clearInterval')
      const pom = usePomodoro()
      pom.start()
      vi.advanceTimersByTime(2000)
      pom.skip()
      expect(pom.isRunning.value).toBe(false)
      expect(pom.isBreak.value).toBe(true)
      // start 时 intervalId 为空不会清除；唯一的 clearInterval 必须来自 skip 的 clearTimer。
      // 仅断言 isRunning/timeLeft 无法区分「已清除」与「残留 tick 被守卫拦截」。
      expect(clearSpy).toHaveBeenCalledTimes(1)
      vi.advanceTimersByTime(5000)
      expect(pom.isRunning.value).toBe(false)
      expect(pom.timeLeft.value).toBe(pom.breakDuration.value)
      clearSpy.mockRestore()
    })
  })

  describe('竞态条件修复', () => {
    it('tick 执行期间 pause 不触发后续循环', async () => {
      const usePomodoro = await fresh()
      const events: string[] = []
      let tickCount = 0
      const pom = usePomodoro({
        onTick: () => { tickCount++ },
        onComplete: () => events.push('complete'),
        onBreakStart: () => events.push('break-start'),
        onBreakEnd: () => events.push('break-end'),
      })
      pom.setWorkDuration(1)
      pom.start()
      vi.advanceTimersByTime(3000)
      pom.pause()
      expect(pom.isRunning.value).toBe(false)
      // 可区分断言：pause 已清除计时器 → timeLeft 冻结、onTick 停止、无新阶段事件
      const timeLeftAfterPause = pom.timeLeft.value
      const ticksAfterPause = tickCount
      const eventsAfterPause = events.length
      vi.advanceTimersByTime(10000)
      expect(pom.timeLeft.value).toBe(timeLeftAfterPause)
      expect(tickCount).toBe(ticksAfterPause)
      expect(events).toHaveLength(eventsAfterPause)
      expect(events).not.toContain('break-end')
    })

    it('reset 在 tick 过渡边界上安全执行', async () => {
      const usePomodoro = await fresh()
      const pom = usePomodoro()
      pom.setWorkDuration(1)
      pom.start()
      vi.advanceTimersByTime(60_000)
      pom.reset()
      expect(pom.isRunning.value).toBe(false)
      expect(pom.isBreak.value).toBe(false)
      expect(pom.timeLeft.value).toBe(60)
    })

    it('pause 在 timeLeft 恰好归零的边界不触发阶段切换', async () => {
      const usePomodoro = await fresh()
      const events: string[] = []
      const pom = usePomodoro({
        onComplete: () => events.push('complete'),
        onBreakStart: () => events.push('break-start'),
        onBreakEnd: () => events.push('break-end'),
      })
      pom.setWorkDuration(1)
      pom.start()
      // 走到 timeLeft=1 后让系统时间跨过归零点，但 interval 尚未触发（模拟标签页节流）
      vi.advanceTimersByTime(59_000)
      expect(pom.timeLeft.value).toBe(1)
      vi.setSystemTime(Date.now() + 2_000)
      pom.pause()
      // 修复前：pause 内部 tick() 归零触发 transitionWhenComplete，错发 onComplete/onBreakStart 并切到休息
      expect(pom.isRunning.value).toBe(false)
      expect(pom.timeLeft.value).toBe(0)
      expect(pom.isBreak.value).toBe(false)
      expect(events).toEqual([])
      // 归零状态留给 start() 的防御分支：切到休息但不发 onComplete（非自然完成）
      pom.start()
      expect(pom.isBreak.value).toBe(true)
      expect(pom.timeLeft.value).toBe(pom.breakDuration.value)
      expect(events).toEqual([])
    })

    it('onComplete 回调内 pause：转换守卫不重装计时器，且不再派发休息开始事件', async () => {
      const usePomodoro = await fresh()
      const events: string[] = []
      let ticks = 0
      const pom = usePomodoro({
        onComplete: () => { events.push('complete'); pom.pause() },
        onBreakStart: () => events.push('break-start'),
        onTick: () => { ticks++ },
      })
      pom.setWorkDuration(1)
      pom.start()
      vi.advanceTimersByTime(60_000)
      // 自然归零：切入休息并派发完成回调；onComplete 内 pause 已离开运行态，
      // 阶段切换守卫命中 → 不再派发休息开始事件（回调已停表时收到开始事件会与实际状态矛盾）
      expect(events).toEqual(['complete'])
      expect(pom.isBreak.value).toBe(true)
      expect(pom.isRunning.value).toBe(false)
      // 守卫价值：未重装计时器 → 休息倒计时冻结、onTick 不再派发
      const timeLeftAfter = pom.timeLeft.value
      const ticksAfter = ticks
      vi.advanceTimersByTime(10_000)
      expect(pom.timeLeft.value).toBe(timeLeftAfter)
      expect(ticks).toBe(ticksAfter)
    })

    it('转换结算 onTick 内 pause：安装前二次校验命中，不再重装计时器', async () => {
      const usePomodoro = await fresh()
      let pausedOnce = false
      let ticks = 0
      const pom = usePomodoro({
        onTick: (_timeLeft, isBreak) => {
          ticks++
          // 命中 transitionWhenComplete 的结算帧（休息首帧）：此时守卫已通过、计时器尚未重装；
          // pause 后安装前的二次校验（isRunning/generation）命中 → 不再产生孤儿 interval
          if (isBreak && !pausedOnce) {
            pausedOnce = true
            pom.pause()
          }
        },
      })
      pom.setWorkDuration(1)
      pom.start()
      vi.advanceTimersByTime(60_000)
      expect(pausedOnce).toBe(true)
      expect(pom.isBreak.value).toBe(true)
      expect(pom.isRunning.value).toBe(false)
      // 无遗留计时器：时间不推进、不再派发 onTick
      const timeLeftAfter = pom.timeLeft.value
      const ticksAfter = ticks
      vi.advanceTimersByTime(5_000)
      expect(pom.timeLeft.value).toBe(timeLeftAfter)
      expect(ticks).toBe(ticksAfter)
    })

    it('转换结算 onTick 内 pause+start：仅 start 的计时器存活，结算不重复', async () => {
      const usePomodoro = await fresh()
      let hookFired = false
      let ticks = 0
      const pom = usePomodoro({
        onTick: (timeLeft, isBreak) => {
          ticks++
          // 结算帧重入 pause+start：start 递增 generation 并装入新计时器；
          // transitionWhenComplete 安装前二次校验因 generation 变化跳过 → 仅一个 interval 存活
          if (isBreak && timeLeft === pom.breakDuration.value && !hookFired) {
            hookFired = true
            pom.pause()
            pom.start()
          }
        },
      })
      pom.setWorkDuration(1)
      pom.start()
      vi.advanceTimersByTime(61_000)
      expect(hookFired).toBe(true)
      expect(pom.isBreak.value).toBe(true)
      expect(pom.isRunning.value).toBe(true)
      // 单一计时器：首拍推进 1 秒，无同帧双拍重复结算
      expect(pom.timeLeft.value).toBe(pom.breakDuration.value - 1)
      const ticksAfterDouble = ticks

      // pause 清理在案 intervalId：无孤儿计时器，时间不再推进
      pom.pause()
      expect(pom.isRunning.value).toBe(false)
      vi.advanceTimersByTime(5_000)
      expect(pom.timeLeft.value).toBe(pom.breakDuration.value - 1)
      expect(ticks).toBe(ticksAfterDouble)
    })

    it('休息相位归零暂停后 start：防御分支翻回工作相位并兜底完整工作时长', async () => {
      const usePomodoro = await fresh()
      const events: string[] = []
      const pom = usePomodoro({
        onComplete: () => events.push('complete'),
        onBreakStart: () => events.push('break-start'),
        onBreakEnd: () => events.push('break-end'),
      })
      pom.setWorkDuration(1)
      pom.setBreakDuration(1)
      pom.skip() // → 休息相位、timeLeft=完整休息时长、未运行（skip 会发 onBreakStart，清空后仅观察 start 路径）
      expect(pom.isBreak.value).toBe(true)
      events.length = 0
      pom.start()
      // 走到 timeLeft=1 后让系统时间跨过归零点，再 pause（模拟标签页节流）：
      // pause 刻意不触发相位切换 → 停留在 isBreak=true、timeLeft=0
      vi.advanceTimersByTime(59_000)
      expect(pom.timeLeft.value).toBe(1)
      vi.setSystemTime(Date.now() + 2_000)
      pom.pause()
      expect(pom.timeLeft.value).toBe(0)
      expect(pom.isBreak.value).toBe(true)
      expect(events).toEqual([])
      // start 防御分支：休息中归零 → 翻回工作相位，timeLeft 兜底为完整工作时长（三元 false 侧），
      // 且非自然完成不发任何阶段事件
      pom.start()
      expect(pom.isBreak.value).toBe(false)
      expect(pom.timeLeft.value).toBe(pom.workDuration.value)
      expect(pom.isRunning.value).toBe(true)
      expect(events).toEqual([])
    })
  })

  describe('时长设置', () => {
    it('setWorkDuration 仅在非运行非休息时更新 timeLeft', async () => {
      const usePomodoro = await fresh()
      const pom = usePomodoro()
      pom.setWorkDuration(30)
      expect(pom.workDuration.value).toBe(30 * 60)
      expect(pom.timeLeft.value).toBe(30 * 60)
    })

    it('setWorkDuration 在运行时仅更新 workDuration 不更新 timeLeft', async () => {
      const usePomodoro = await fresh()
      const pom = usePomodoro()
      pom.start()
      vi.advanceTimersByTime(2000)
      const timeLeftBefore = pom.timeLeft.value
      pom.setWorkDuration(30)
      expect(pom.workDuration.value).toBe(30 * 60)
      expect(pom.timeLeft.value).toBe(timeLeftBefore)
    })

    it('setWorkDuration 在休息时仅更新 workDuration 不更新 timeLeft', async () => {
      const usePomodoro = await fresh()
      const pom = usePomodoro()
      pom.skip()
      const timeLeftBefore = pom.timeLeft.value
      pom.setWorkDuration(30)
      expect(pom.workDuration.value).toBe(30 * 60)
      expect(pom.timeLeft.value).toBe(timeLeftBefore)
    })

    it('setBreakDuration 更新 breakDuration 并持久化', async () => {
      const { store } = stub
      const usePomodoro = await fresh()
      const pom = usePomodoro()
      pom.setBreakDuration(8)
      expect(pom.breakDuration.value).toBe(8 * 60)
      expect(store.get('pomodoro-break-duration')).toBe('480')
    })

    it('setWorkDuration 持久化', async () => {
      const { store } = stub
      const usePomodoro = await fresh()
      const pom = usePomodoro()
      pom.setWorkDuration(45)
      expect(store.get('pomodoro-work-duration')).toBe('2700')
    })

    it('拒绝少于 1 分钟的时长（归一化整数秒后 <60）', async () => {
      const usePomodoro = await fresh()
      const pom = usePomodoro()
      expect(() => pom.setWorkDuration(0.5)).toThrow('时长不能少于 1 分钟')
      expect(() => pom.setBreakDuration(0.99)).toThrow('时长不能少于 1 分钟') // 59.4 → round 59 < 60
      // 拒绝即不落盘：默认值保持不变
      expect(pom.workDuration.value).toBe(25 * 60)
      expect(pom.breakDuration.value).toBe(5 * 60)
    })

    it('小数分钟归一化为整数秒（四舍五入）', async () => {
      const usePomodoro = await fresh()
      const pom = usePomodoro()
      pom.setWorkDuration(1.5)
      expect(pom.workDuration.value).toBe(90)
      pom.setBreakDuration(1.008) // 60.48 秒 → 四舍五入 60
      expect(pom.breakDuration.value).toBe(60)
    })

    it('setBreakDuration 在休息相位且空闲时同步 timeLeft；运行中不打断在途倒计时', async () => {
      const usePomodoro = await fresh()
      const pom = usePomodoro()
      pom.skip() // → 休息相位、未运行
      expect(pom.isBreak.value).toBe(true)
      pom.setBreakDuration(8)
      expect(pom.timeLeft.value).toBe(8 * 60)
      // 运行中的休息倒计时：新时长自下一休息段生效，不覆写当前 timeLeft
      pom.start()
      vi.advanceTimersByTime(2_000)
      pom.setBreakDuration(10)
      expect(pom.breakDuration.value).toBe(10 * 60)
      expect(pom.timeLeft.value).toBe(8 * 60 - 2)
    })
  })

  describe('localStorage 持久化', () => {
    it('从 localStorage 加载自定义 workDuration', async () => {
      const { store } = stub
      store.set('pomodoro-work-duration', '1800')
      store.set('pomodoro-break-duration', '600')
      const usePomodoro = await fresh()
      const pom = usePomodoro()
      expect(pom.workDuration.value).toBe(1800)
      expect(pom.breakDuration.value).toBe(600)
    })

    it('localStorage 非法值回退默认', async () => {
      const { store } = stub
      store.set('pomodoro-work-duration', 'abc')
      store.set('pomodoro-break-duration', '-1')
      const usePomodoro = await fresh()
      const pom = usePomodoro()
      expect(pom.workDuration.value).toBe(25 * 60)
      expect(pom.breakDuration.value).toBe(5 * 60)
    })

    it('localStorage 为 0 时回退默认', async () => {
      const { store } = stub
      store.set('pomodoro-work-duration', '0')
      const usePomodoro = await fresh()
      const pom = usePomodoro()
      expect(pom.workDuration.value).toBe(25 * 60)
    })

    it('localStorage 秒级短时长为合法通道（e2e/自动化），原样生效', async () => {
      const { store } = stub
      // 秒级短时长是 e2e/自动化的合法存储通道（09-pomodoro SC2 以 3s 工作时长验证相位切换）；
      // UI 侧「不足 1 分钟」拒绝仅约束设置面板输入，不约束存储读取
      store.set('pomodoro-work-duration', '30')
      store.set('pomodoro-break-duration', '59')
      const usePomodoro = await fresh()
      const pom = usePomodoro()
      expect(pom.workDuration.value).toBe(30)
      expect(pom.breakDuration.value).toBe(59)
    })

    it('localStorage 损坏值（小数/NaN/超限）回退默认', async () => {
      const { store } = stub
      store.set('pomodoro-work-duration', '0.5')
      store.set('pomodoro-break-duration', '1e9')
      const usePomodoro = await fresh()
      const pom = usePomodoro()
      expect(pom.workDuration.value).toBe(25 * 60)
      expect(pom.breakDuration.value).toBe(5 * 60)
    })

    it('localStorage 为空时使用默认值', async () => {
      const { store } = stub
      const usePomodoro = await fresh()
      const pom = usePomodoro()
      expect(pom.workDuration.value).toBe(25 * 60)
      expect(pom.breakDuration.value).toBe(5 * 60)
    })

    it('setWorkDuration 和 setBreakDuration 都持久化', async () => {
      const { store } = stub
      const usePomodoro = await fresh()
      const pom = usePomodoro()
      pom.setWorkDuration(20)
      pom.setBreakDuration(10)
      expect(store.get('pomodoro-work-duration')).toBe('1200')
      expect(store.get('pomodoro-break-duration')).toBe('600')
    })
  })

  describe('回调', () => {
    it('onTick 每秒钟被调用并传递正确参数', async () => {
      const usePomodoro = await fresh()
      const ticks: Array<{ timeLeft: number; isBreak: boolean }> = []
      const pom = usePomodoro({
        onTick: (timeLeft, isBreak) => ticks.push({ timeLeft, isBreak }),
      })
      pom.setWorkDuration(1)
      pom.start()
      vi.advanceTimersByTime(2500)
      expect(ticks.length).toBeGreaterThanOrEqual(2)
      expect(ticks.every(t => !t.isBreak)).toBe(true)
      for (let i = 1; i < ticks.length; i++) {
        expect(ticks[i].timeLeft).toBeLessThan(ticks[i - 1].timeLeft)
      }
    })

    it('onBreakStart 在进入休息时触发', async () => {
      const usePomodoro = await fresh()
      const events: string[] = []
      const pom = usePomodoro({
        onComplete: () => events.push('complete'),
        onBreakStart: () => events.push('break-start'),
      })
      pom.setWorkDuration(1)
      pom.start()
      vi.advanceTimersByTime(61_000)
      // 先钉住 complete 确实触发，再做顺序比较（否则 indexOf 为 -1 时顺序断言恒真）
      expect(events).toContain('complete')
      expect(events.indexOf('complete')).toBeLessThan(events.indexOf('break-start'))
    })

    it('onBreakEnd 在休息结束时触发', async () => {
      const usePomodoro = await fresh()
      const events: string[] = []
      const pom = usePomodoro({
        onBreakEnd: () => events.push('break-end'),
      })
      pom.setWorkDuration(1)
      pom.setBreakDuration(1)
      pom.start()
      vi.advanceTimersByTime(61_000)
      vi.advanceTimersByTime(61_000)
      expect(events).toContain('break-end')
    })

    it('回调抛异常：写文件日志 + console.error 双通道留痕，计时流程继续（相位切换与计时器安装不受阻）', async () => {
      const usePomodoro = await fresh()
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
      try {
        const pom = usePomodoro({
          onTick: () => { throw new Error('onTick 异常') },
          onComplete: () => { throw new Error('onComplete 异常') },
        })
        pom.setWorkDuration(1)
        pom.start()

        vi.advanceTimersByTime(61_000)

        // 异常经 fireCallback 捕获留痕（含回调名），不沿 transitionWhenComplete 上抛
        expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('onTick'), expect.any(Error))
        expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('onComplete'), expect.any(Error))
        // 文件日志同步留痕：控制台不落盘时也能凭日志文件定位回调故障
        expect(stub.logWrite).toHaveBeenCalledWith('warn', expect.stringContaining('onTick'), 'use-pomodoro')
        expect(stub.logWrite).toHaveBeenCalledWith('warn', expect.stringContaining('onComplete'), 'use-pomodoro')
        // 流程继续：已进入休息相位且新计时器仍在推进
        expect(pom.isBreak.value).toBe(true)
        expect(pom.isRunning.value).toBe(true)
        vi.advanceTimersByTime(3000)
        expect(pom.timeLeft.value).toBeLessThan(pom.breakDuration.value)
      } finally {
        errorSpy.mockRestore()
      }
    })

    it('回调可选，不传不报错', async () => {
      const usePomodoro = await fresh()
      const pom = usePomodoro()
      pom.setWorkDuration(1)
      pom.start()
      expect(() => { vi.advanceTimersByTime(61_000) }).not.toThrow()
      // 计时确实在推进：1 分钟工作时长已过，进入休息（防止「计时器未启动」也通过）
      expect(pom.isBreak.value).toBe(true)
    })
  })

  describe('start 重复调用', () => {
    it('start 重复调用为空操作', async () => {
      const usePomodoro = await fresh()
      const intervalSpy = vi.spyOn(globalThis, 'setInterval')
      const pom = usePomodoro()
      pom.start()
      pom.start()
      // isRunning 守卫生效：第二次 start 未重新安装区间
      expect(intervalSpy).toHaveBeenCalledTimes(1)
      vi.advanceTimersByTime(2000)
      expect(pom.timeLeft.value).toBe(25 * 60 - 2)
      intervalSpy.mockRestore()
    })
  })

  describe('返回值', () => {
    it('返回所有预期属性', async () => {
      const usePomodoro = await fresh()
      const pom = usePomodoro()
      expect(pom.isRunning).toBeDefined()
      expect(pom.isBreak).toBeDefined()
      expect(pom.timeLeft).toBeDefined()
      expect(pom.workDuration).toBeDefined()
      expect(pom.breakDuration).toBeDefined()
      expect(typeof pom.start).toBe('function')
      expect(typeof pom.pause).toBe('function')
      expect(typeof pom.reset).toBe('function')
      expect(typeof pom.skip).toBe('function')
      expect(typeof pom.setWorkDuration).toBe('function')
      expect(typeof pom.setBreakDuration).toBe('function')
    })

    it('默认状态正确', async () => {
      const usePomodoro = await fresh()
      const pom = usePomodoro()
      expect(pom.isRunning.value).toBe(false)
      expect(pom.isBreak.value).toBe(false)
      // 默认倒计时与工作时长一致（回退逻辑的非法值→默认断言见「localStorage 持久化」小节）
      expect(pom.timeLeft.value).toBe(pom.workDuration.value)
    })
  })

  describe('validateMinutes 边界', () => {
    it('非有限或非正数：抛「时长必须是有限的正数」且状态不变', async () => {
      const usePomodoro = await fresh()
      const pom = usePomodoro()
      // 两类坏值分别命中 || 条件的两侧：非有限（NaN/Infinity）与非正数（0/负数）
      expect(() => pom.setWorkDuration(NaN)).toThrow('时长必须是有限的正数')
      expect(() => pom.setWorkDuration(Infinity)).toThrow('时长必须是有限的正数')
      expect(() => pom.setBreakDuration(0)).toThrow('时长必须是有限的正数')
      expect(() => pom.setBreakDuration(-5)).toThrow('时长必须是有限的正数')
      // 拒绝即不改状态：时长保持出厂默认（从 C() 派生，不硬编码）
      expect(pom.workDuration.value).toBe(C().pomodoro.defaultWorkMinutes * 60)
      expect(pom.breakDuration.value).toBe(C().pomodoro.defaultBreakMinutes * 60)
      expect(pom.timeLeft.value).toBe(C().pomodoro.defaultWorkMinutes * 60)
    })

    it('超过 maxMinutes 上限：抛配置派生的上限文案；等于上限合法', async () => {
      const usePomodoro = await fresh()
      const pom = usePomodoro()
      const max = C().pomodoro.maxMinutes
      expect(() => pom.setWorkDuration(max + 1)).toThrow(`时长不能超过 ${max / 60} 小时`)
      // 边界：等于上限合法（判定为 > 而非 >=），空闲工作相位下 timeLeft 同步
      pom.setWorkDuration(max)
      expect(pom.workDuration.value).toBe(max * 60)
      expect(pom.timeLeft.value).toBe(max * 60)
    })
  })

  describe('pause 幂等', () => {
    it('未运行时 pause 无副作用：不结算流逝时间不触发回调', async () => {
      const usePomodoro = await fresh()
      const ticks: number[] = []
      const pom = usePomodoro({ onTick: t => ticks.push(t) })
      // 从未 start：命中 pause 的 isRunning=false 分支
      pom.pause()
      expect(pom.isRunning.value).toBe(false)
      expect(pom.timeLeft.value).toBe(C().pomodoro.defaultWorkMinutes * 60)
      expect(ticks).toEqual([])
      // 运行→暂停后重复 pause：同样不补结算
      pom.start()
      vi.advanceTimersByTime(2_000)
      pom.pause()
      const settled = ticks.slice()
      pom.pause()
      vi.advanceTimersByTime(5_000)
      expect(ticks).toEqual(settled)
      expect(pom.timeLeft.value).toBe(C().pomodoro.defaultWorkMinutes * 60 - 2)
    })
  })

  describe('tick 守卫（已排队回调与回调内停表）', () => {
    it('已停表后到期的 tick 回调：早退不推进时间、不派发 onTick', async () => {
      const usePomodoro = await fresh()
      const ticks: number[] = []
      const pom = usePomodoro({ onTick: t => ticks.push(t) })
      const intervalSpy = vi.spyOn(globalThis, 'setInterval')
      pom.start()
      const tick = intervalSpy.mock.calls.at(-1)?.[0] as () => void
      intervalSpy.mockRestore()

      // pause 已清掉 interval，但事件循环里已排队的这一拍仍会抵达
      pom.pause()
      const frozen = pom.timeLeft.value
      tick()
      expect(pom.timeLeft.value).toBe(frozen)
      expect(ticks).toEqual([])
      expect(pom.isRunning.value).toBe(false)
    })

    it('同毫秒内重复 tick：无流逝时间即早退（不重复派发 onTick、不误切相位）', async () => {
      const usePomodoro = await fresh()
      const ticks: number[] = []
      const pom = usePomodoro({ onTick: t => ticks.push(t) })
      pom.setWorkDuration(1)
      const intervalSpy = vi.spyOn(globalThis, 'setInterval')
      pom.start()
      const tick = intervalSpy.mock.calls.at(-1)?.[0] as () => void
      intervalSpy.mockRestore()

      // 标签页节流下多拍挤在同一毫秒：第一拍推进 1 秒，其余拍无流逝即早退
      vi.advanceTimersByTime(C().pomodoro.tickIntervalMs)
      const afterFirst = ticks.length
      const timeLeftAfterFirst = pom.timeLeft.value
      tick()
      tick()
      expect(ticks).toHaveLength(afterFirst)
      expect(pom.timeLeft.value).toBe(timeLeftAfterFirst)
      expect(pom.isBreak.value).toBe(false)
    })

    it('onTick 回调内 pause：结算后旧 tick 不得继续完成阶段切换', async () => {
      const usePomodoro = await fresh()
      const events: string[] = []
      let paused = false
      const pom = usePomodoro({
        onTick: () => {
          // 只在倒计时打到 1 秒的那一拍停表：此刻若旧 tick 继续走阶段切换分支
          // （timeLeft<=0）会错发 complete/break-start
          if (!paused && pom.timeLeft.value === 1) { paused = true; pom.pause() }
        },
        onComplete: () => events.push('complete'),
        onBreakStart: () => events.push('break-start'),
      })
      pom.setWorkDuration(1)
      pom.start()
      vi.advanceTimersByTime(59_000)
      expect(paused).toBe(true)
      expect(pom.timeLeft.value).toBe(1)
      expect(pom.isRunning.value).toBe(false)
      expect(events).toEqual([])
      expect(pom.isBreak.value).toBe(false)
      // 暂停期间不再有任何阶段事件（归零留给 start() 的防御分支处理）
      const timeLeftAfter = pom.timeLeft.value
      vi.advanceTimersByTime(10_000)
      expect(pom.timeLeft.value).toBe(timeLeftAfter)
      expect(events).toEqual([])
    })

    it('日志桥自身拒绝：回调异常留痕降级为静默，不产生未处理 rejection', async () => {
      const usePomodoro = await fresh()
      // 留痕 promise 的 catch 必须吞掉日志桥自身的失败，否则回调异常会连带
      // 在渲染进程产生未捕获 rejection，计时流程一并被打断
      stub.logWrite.mockRejectedValue(new Error('日志落盘失败'))
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
      const pom = usePomodoro({ onTick: () => { throw new Error('onTick 异常') } })
      pom.setWorkDuration(1)
      pom.start()

      vi.advanceTimersByTime(2_500)
      // 留痕调用已发生、计时流程未被打断
      expect(stub.logWrite).toHaveBeenCalledWith('warn', expect.stringContaining('onTick'), 'use-pomodoro')
      expect(pom.timeLeft.value).toBeLessThan(pom.workDuration.value)
      await Promise.resolve()
      errorSpy.mockRestore()
    })
  })
})