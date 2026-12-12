import { ref } from 'vue'
import { C } from '@shared/app-config'
import { isImeComposing } from '../utils/ime'

const LS_KEY = () => C().storageKeys.typewriterSound
const isEnabled = ref(false)
let initialized = false

function loadEnabled(): boolean {
  try {
    return localStorage.getItem(LS_KEY()) === 'true'
  } catch {
    return false
  }
}

function saveEnabled(value: boolean) {
  try {
    localStorage.setItem(LS_KEY(), String(value))
  } catch {
    /* localStorage unavailable */
  }
}

let audioCtx: AudioContext | null = null
let keydownHandler: ((e: KeyboardEvent) => void) | null = null

/** 编辑器容器选择器：仅这些容器内的按键触发音效（与画布 CodeMirror 容器类名强耦合，类名变更需同步） */
const EDITOR_CONTAINER_SELECTOR = '.canvas-codemirror'
const CM_EDITOR_SELECTOR = '.cm-editor'

/** 预生成的点击音缓冲：按音高中心（Hz）索引复用，避免每次按键逐采样点合成造成频繁堆分配 */
const clickBufferCache = new Map<number, { buffer: AudioBuffer; duration: number }>()

function getAudioContext(): AudioContext {
  if (!audioCtx || audioCtx.state === 'closed') {
    audioCtx = new AudioContext()
    // 缓冲绑定于旧上下文，重建后必须作废缓存
    clickBufferCache.clear()
  }
  return audioCtx
}

function playClick() {
  try {
    const ctx = getAudioContext()
    if (ctx.state === 'suspended') {
      // resume() 的拒绝必须就地捕获：void 即弃会让外层 try/catch 失去作用
      ctx.resume().catch(() => undefined)
    }

    const now = ctx.currentTime
    // 每次按键随机音高中心（600-1400Hz，量化到 50Hz 步进以复用缓冲），提供自然变化
    const freqCenter = Math.round((600 + Math.random() * 800) / 50) * 50
    const { buffer, duration } = getClickBuffer(ctx, freqCenter)

    const source = ctx.createBufferSource()
    source.buffer = buffer

    const gain = ctx.createGain()
    gain.gain.setValueAtTime(0.12, now)
    gain.gain.exponentialRampToValueAtTime(0.001, now + duration)

    source.connect(gain)
    gain.connect(ctx.destination)
    source.start(now)
    source.stop(now + duration + 0.01)
  } catch {
    /* 音频上下文可能不可用；静默忽略 */
  }
}

/** 取（或首次生成）指定音高的点击音缓冲；时长在 25-45ms 区间内随音高确定派生 */
function getClickBuffer(ctx: AudioContext, freqCenter: number): { buffer: AudioBuffer; duration: number } {
  const cached = clickBufferCache.get(freqCenter)
  if (cached) return cached

  const duration = 0.025 + ((freqCenter % 400) / 400) * 0.02 // 25-45ms
  const sampleRate = ctx.sampleRate
  const length = Math.floor(sampleRate * duration)
  const buffer = ctx.createBuffer(1, length, sampleRate)
  const data = buffer.getChannelData(0)

  for (let i = 0; i < length; i++) {
    const t = i / sampleRate
    // 快速指数衰减包络
    const envelope = Math.exp(-t * 100)
    // 滤波噪声（机械咔哒声）与正弦音调（闷击声）混合
    const noise = (Math.random() * 2 - 1) * 0.35
    const tone = Math.sin(2 * Math.PI * freqCenter * t) * 0.12
    data[i] = (noise + tone) * envelope
  }

  const entry = { buffer, duration }
  clickBufferCache.set(freqCenter, entry)
  return entry
}

function onKeydown(e: KeyboardEvent) {
  // 仅可打印单字符按键触发（排除组合键）
  if (e.ctrlKey || e.metaKey || e.altKey) return
  // 跳过导航键与功能键
  if (e.key.length !== 1) return
  // 跳过 IME 组合输入（单一来源 utils/ime：isComposing 在部分 keydown 时序下滞后，keyCode 229 兜底）
  if (isImeComposing(e)) return
  // 事件目标不在编辑器容器内则跳过
  const target = e.target as HTMLElement | null
  if (!target) return
  if (!target.closest(EDITOR_CONTAINER_SELECTOR) && !target.closest(CM_EDITOR_SELECTOR)) return

  playClick()
}

function startListening() {
  if (keydownHandler) return
  keydownHandler = onKeydown
  document.addEventListener('keydown', keydownHandler)
}

function stopListening() {
  if (!keydownHandler) return
  document.removeEventListener('keydown', keydownHandler)
  keydownHandler = null
}

/** 首次使用时装载持久化开关并按需开始监听（模块顶层不读 C()/localStorage：
 *  测试与非渲染环境 import 本模块不得抛错） */
function ensureInitialized() {
  if (initialized) return
  initialized = true
  isEnabled.value = loadEnabled()
  if (typeof document !== 'undefined' && isEnabled.value) startListening()
}

export function useTypewriterSound() {
  ensureInitialized()
  function enable() {
    isEnabled.value = true
    saveEnabled(true)
    startListening()
  }

  function disable() {
    isEnabled.value = false
    saveEnabled(false)
    stopListening()
    // 释放音频输出资源：置空后 getAudioContext 会在下次 enable 播放时重建并作废缓冲缓存
    if (audioCtx) {
      const ctx = audioCtx
      audioCtx = null
      ctx.close().catch(() => undefined)
    }
  }

  function toggle() {
    if (isEnabled.value) {
      disable()
    } else {
      enable()
    }
  }

  return { isEnabled, enable, disable, toggle }
}