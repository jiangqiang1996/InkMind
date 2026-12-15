import { ref } from 'vue'
import { C } from '@shared/app-config'
import { describeThrown } from '../utils/errors'

interface PomodoroCallbacks {
  onTick?: (timeLeft: number, isBreak: boolean) => void
  onComplete?: () => void
  onBreakStart?: () => void
  onBreakEnd?: () => void
}

const LS_WORK_KEY = () => C().storageKeys.pomodoroWork
const LS_BREAK_KEY = () => C().storageKeys.pomodoroBreak
/** 出厂默认时长（秒）：分钟值单一来源 C().pomodoro（设置面板与主进程同款出厂值） */
const DEFAULT_WORK = () => C().pomodoro.defaultWorkMinutes * 60
const DEFAULT_BREAK = () => C().pomodoro.defaultBreakMinutes * 60

// 读取路径与 setter 的 validateMinutes 校验强度对齐：正数之外还需上限（C().pomodoro.maxMinutes，
// 秒化）与整数秒；手工篡改/损坏的 localStorage（如 1e9、0.5、'abc'）不得直接进入计时器。
// 下限保持 1 秒：秒级短时长是 e2e/自动化的合法通道（09-pomodoro SC2 以 3s 工作时长验证相位
// 切换），UI 侧「不足 1 分钟」拒绝仅约束设置面板输入，不约束存储读取
function loadDuration(key: string, fallback: number): number {
  try {
    const stored = localStorage.getItem(key)
    if (stored) {
      const value = Number(stored)
      // 先取整再校验：若先校验 `value > 0` 再取整，(0,1) 区间的坏值（如 '0.5'）
      // 会穿透三项检查后被 Math.floor 归零——零时长进入计时器导致每秒相位翻转
      const floored = Math.floor(value)
      if (Number.isFinite(value) && floored >= 1 && floored <= C().pomodoro.maxMinutes * 60) return floored
    }
  } catch {
    // localStorage unavailable
  }
  return fallback
}

/** 校验并归一化分钟时长为整数秒；无效（非有限/≤0/超过配置上限 C().pomodoro.maxMinutes/不足 1 分钟）时抛中文错误。
 *  模块级具名导出：EditorStatusBar 在调用 setter 前预校验，composable 内 setter 调同一函数
 *  （单一真源，双端校验不漂移） */
export function validateMinutes(minutes: number): number {
  if (!Number.isFinite(minutes) || minutes <= 0) throw new Error('时长必须是有限的正数')
  // 上限与读取侧 loadDuration 对齐（C().pomodoro.maxMinutes）：否则超限时长的设置可经 persist 落盘，
  // 下次加载却被 loadDuration 拒绝而静默回退默认值，用户设置无声丢失
  // 上限文案由 maxMinutes 配置派生：配置变更文案自动同步，杜绝「24 小时」硬编码漂移
  if (minutes > C().pomodoro.maxMinutes) throw new Error(`时长不能超过 ${C().pomodoro.maxMinutes / 60} 小时`)
  // 归一化为整数秒（四舍五入），与 loadDuration 的整数秒口径对齐；
  // 低于 60 秒的时长无实用意义且会让计时循环秒级翻转，直接拒绝
  const seconds = Math.round(minutes * 60)
  if (seconds < 60) throw new Error('时长不能少于 1 分钟')
  return seconds
}

// 模块级单例状态：EditorStatusBar 被宿主以 v-if（diff 对比标签）条件卸载，实例级状态会在
// 切标签时静默销毁进行中的番茄钟（interval 清掉、进度丢失、onComplete 永不触发）；
// 状态与计时器提升到模块级（对齐 useTypewriterSound 模式），卸载/重挂载进度延续。
// 单测经 vi.resetModules() + 动态 import 取干净模块，互不串扰
const workDuration = ref(0)
const breakDuration = ref(0)
const isRunning = ref(false)
const isBreak = ref(false)
const timeLeft = ref(0)
let initialized = false
let intervalId: ReturnType<typeof setInterval> | null = null
let tickAnchor = 0
let timerGeneration = 0
/** 回调由最近一次 usePomodoro(callbacks) 调用登记（生产唯一消费方 EditorStatusBar，
 *  重挂载即重新登记）；模块级计时器的 tick/完成事件经此分发。
 *  持闭包前提（不提供 detach 出口，注释固化）：生产回调仅做模块级通知（notify）与
 *  组件本地 ref/timeout 操作——卸载后执行仅是向已解绑的 ref 写值，无 DOM/资源泄漏；
 *  重挂载以非空回调覆写即完成换代。若未来消费方在回调闭包中捕获需释放的实例资源
 *  （DOM 节点/事件监听/大对象），必须同步补卸载 detach 出口 */
let activeCallbacks: PomodoroCallbacks = {}

function persist() {
  try {
    localStorage.setItem(LS_WORK_KEY(), String(workDuration.value))
    localStorage.setItem(LS_BREAK_KEY(), String(breakDuration.value))
  } catch {
    // localStorage unavailable
  }
}

/** 首次使用时装载持久化时长（模块顶层不读 C()/localStorage：import 即抛的环境也要能加载本模块） */
function ensureInitialized() {
  if (initialized) return
  initialized = true
  workDuration.value = loadDuration(LS_WORK_KEY(), DEFAULT_WORK())
  breakDuration.value = loadDuration(LS_BREAK_KEY(), DEFAULT_BREAK())
  timeLeft.value = workDuration.value
}

function clearTimer() {
  if (intervalId !== null) {
    clearInterval(intervalId)
    intervalId = null
  }
}

/** 回调安全分发：回调抛异常不得中断计时流程——switchPhase/onTick 异常会沿
 *  transitionWhenComplete 上抛，跳过新 interval 安装，番茄钟静默停摆且相位已切换
 *  （状态机与计时器脱节）；applyElapsed 的 onTick 异常则会沿 tick/pause 上抛。
 *  try/catch 留痕后继续 */
function logPomodoroFailure(message: string, cause: unknown): void {
  try {
    const write = typeof window === 'undefined' ? undefined : window.inkmind?.log?.write
    if (typeof write === 'function') {
      Promise.resolve(write('warn', `${message}: ${describeThrown(cause)}`, 'use-pomodoro')).catch(() => {})
    }
  } catch {
    // 日志桥不可用时计时器继续运行。
  }
}

function fireCallback(name: 'onTick' | 'onComplete' | 'onBreakStart' | 'onBreakEnd', fn: (() => void) | undefined) {
  if (!fn) return
  try {
    fn()
  } catch (e) {
    logPomodoroFailure(`[usePomodoro] ${name} 回调异常（计时流程继续）`, e)
    console.error(`[usePomodoro] ${name} 回调异常（计时流程继续）:`, e)
  }
}

/** 阶段切换公共逻辑：工作↔休息互换并触发对应回调。
 *  announceWorkComplete 仅自然完成（transitionWhenComplete）为 true，手动 skip 不发 onComplete。 */
function switchPhase(announceWorkComplete: boolean, expectedGeneration = timerGeneration) {
  if (isBreak.value) {
    isBreak.value = false
    timeLeft.value = workDuration.value
    fireCallback('onBreakEnd', activeCallbacks.onBreakEnd)
  } else {
    isBreak.value = true
    timeLeft.value = breakDuration.value
    if (announceWorkComplete) fireCallback('onComplete', activeCallbacks.onComplete)
    // onComplete 可重入 pause/reset/skip；回调改变阶段或计时代际后不得继续派发休息开始事件。
    if (isRunning.value && isBreak.value && timerGeneration === expectedGeneration) {
      fireCallback('onBreakStart', activeCallbacks.onBreakStart)
    }
  }
}

function transitionWhenComplete(generation: number) {
  switchPhase(true, generation)
  // Callbacks may pause, restart, or reset the timer. Never overwrite a
  // timer installed by a re-entrant callback.
  if (!isRunning.value || generation !== timerGeneration || intervalId !== null) return
  tickAnchor = Date.now()
  fireCallback('onTick', () => activeCallbacks.onTick?.(timeLeft.value, isBreak.value))
  // onTick 是本函数唯一在守卫之后触发的回调：回调内 pause/reset/skip 会清定时器，
  // 而 tick 归零路径已在调用本函数前 clearTimer（槽位为空），清操作拦不住随后的安装——
  // 安装前二次校验，否则留下 isRunning=false 却持续空转的孤儿 interval
  if (!isRunning.value || generation !== timerGeneration) return
  intervalId = setInterval(tick, C().pomodoro.tickIntervalMs)
}

/** 结算流逝时间（tick/pause 共用）：推进锚点、递减 timeLeft 并通知 onTick。
 *  返回是否实际推进；归零与相位切换由调用方决定（tick 触发 transitionWhenComplete，pause 刻意不触发） */
function applyElapsed(): boolean {
  const elapsed = Math.floor((Date.now() - tickAnchor) / 1000)
  if (elapsed <= 0) return false
  tickAnchor += elapsed * 1000
  timeLeft.value = Math.max(0, timeLeft.value - elapsed)
  fireCallback('onTick', () => activeCallbacks.onTick?.(timeLeft.value, isBreak.value))
  return true
}

function tick() {
  if (!isRunning.value) return
  const generation = timerGeneration
  if (!applyElapsed()) return
  // onTick 可能调用 pause/reset/skip；回调改变计时代际后，旧 tick 不得继续完成阶段切换。
  if (!isRunning.value || generation !== timerGeneration) return
  if (timeLeft.value <= 0) {
    clearTimer()
    transitionWhenComplete(generation)
  }
}

function start() {
  if (isRunning.value) return
  // 防御性兜底：正常流程中 tick 归零即经 switchPhase 重置为正值，reset/skip/时长 setter 也保证正值；
  // 仅回调抛异常等极端路径可达。刻意不复用 switchPhase——非自然完成，不应触发 onComplete/onBreakStart
  if (timeLeft.value <= 0) {
    isBreak.value = !isBreak.value
    timeLeft.value = isBreak.value ? breakDuration.value : workDuration.value
  }
  isRunning.value = true
  timerGeneration++
  tickAnchor = Date.now()
  clearTimer()
  intervalId = setInterval(tick, C().pomodoro.tickIntervalMs)
}

function pause() {
  // 补算流逝时间但不经 tick()：tick 归零会触发 transitionWhenComplete（错发 onComplete/onBreakStart），
  // 与 reset() 的防御口径一致；归零场景留给 start() 的 timeLeft<=0 防御分支处理
  if (isRunning.value) applyElapsed()
  isRunning.value = false
  timerGeneration++
  clearTimer()
}

function reset() {
  // 直接停止，不经 pause() 的 tick()：避免 timeLeft 恰好归零时
  // 误触发 transitionWhenComplete（错发 onComplete/onBreakStart、误播提示音）
  isRunning.value = false
  timerGeneration++
  clearTimer()
  isBreak.value = false
  timeLeft.value = workDuration.value
}

function skip() {
  clearTimer()
  timerGeneration++
  isRunning.value = false
  switchPhase(false)
}

/** 设置工作时长（分钟）。当前生产 UI（EditorStatusBar）仅读取时长；
 *  setter 属 composable 公开 API（单测在用），预留给设置面板接入，勿按死代码清理 */
function setWorkDuration(minutes: number) {
  const seconds = validateMinutes(minutes)
  workDuration.value = seconds
  // 仅空闲且工作相位时同步剩余时间（注释固化）：运行中不打断在途倒计时（新时长自下一工作段生效）；
  // 休息相位 timeLeft 属休息倒计时，不得被工作时长覆写
  if (!isRunning.value && !isBreak.value) timeLeft.value = seconds
  persist()
}

function setBreakDuration(minutes: number) {
  breakDuration.value = validateMinutes(minutes)
  if (!isRunning.value && isBreak.value) timeLeft.value = breakDuration.value
  persist()
}

/** 番茄钟句柄：状态与计时器为模块级单例（见文件头注释），本函数仅登记回调并返回共享状态。
 *  组件卸载不再销毁进行中的计时——EditorStatusBar 条件挂载（diff 标签切换）后进度延续。
 *  空参（默认 {}）调用不覆写在途回调：模块级单例下静默清空会让计时继续但 tick/完成事件
 *  不再分发（提示音、完成通知丢失）且无痕迹 */
export function usePomodoro(callbacks: PomodoroCallbacks = {}) {
  ensureInitialized()
  if (Object.keys(callbacks).length > 0) activeCallbacks = callbacks
  return {
    isRunning,
    isBreak,
    timeLeft,
    workDuration,
    breakDuration,
    start,
    pause,
    reset,
    skip,
    setWorkDuration,
    setBreakDuration,
  }
}