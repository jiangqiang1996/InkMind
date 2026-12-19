/**
 * useTypewriterSound 单元测试
 * 覆盖：enable/disable/toggle、localStorage 持久化、keydown 过滤、
 * AudioContext 状态处理、模块级守卫、错误回退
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
  const listeners = new Map<string, Array<(e: unknown) => void>>()
  const documentStub = {
    documentElement: { setAttribute: () => {}, style: {} },
    createElement: () => ({}),
    addEventListener: (type: string, cb: (e: unknown) => void) => {
      listeners.set(type, [...(listeners.get(type) ?? []), cb])
    },
    removeEventListener: (type: string, cb: (e: unknown) => void) => {
      listeners.set(type, (listeners.get(type) ?? []).filter(fn => fn !== cb))
    },
    dispatchEvent: (event: { type: string }) => {
      for (const cb of listeners.get(event.type) ?? []) cb(event)
      return true
    },
    querySelector: () => null,
    body: { appendChild: () => {}, removeChild: () => {} },
  }
  ;(globalThis as Record<string, unknown>).localStorage = localStorageStub
  ;(globalThis as Record<string, unknown>).document = documentStub
  // 复刻 preload 注入语义：vi.resetModules 后动态导入的 useTypewriterSound 经 window.inkmindConstants 自动回填常量持有者
  ;(globalThis as Record<string, unknown>).window = { inkmindConstants: C() }
  return { store, listeners, localStorageStub, documentStub }
}

function uninstallDomStub() {
  delete (globalThis as Record<string, unknown>).localStorage
  delete (globalThis as Record<string, unknown>).document
  delete (globalThis as Record<string, unknown>).window
  delete (globalThis as Record<string, unknown>).AudioContext
}

// ---- FakeAudioContext ----

class FakeAudioContext {
  state = 'running'
  sampleRate = 44100
  currentTime = 0
  destination = {}
  resume = vi.fn(async () => { this.state = 'running' })
  close = vi.fn(async () => { this.state = 'closed' })
  // 按源码调用签名 (channels, length, sampleRate) 返回精确长度的通道数据：
  // 固定长度会静默吞掉 getClickBuffer 的越界写入，掩盖缓冲长度计算回归
  createBuffer = vi.fn((_channels: number, length: number) => ({ getChannelData: () => new Float32Array(length) }))
  createBufferSource = vi.fn(() => ({
    buffer: null,
    connect: vi.fn(),
    start: vi.fn(),
    stop: vi.fn(),
    onended: null as null | (() => void),
  }))
  createGain = vi.fn(() => ({
    gain: {
      value: 1,
      setValueAtTime: vi.fn(),
      linearRampToValueAtTime: vi.fn(),
      exponentialRampToValueAtTime: vi.fn(),
    },
    connect: vi.fn(),
    disconnect: vi.fn(),
  }))
}

// ---- tests ----

describe('useTypewriterSound', () => {
  let lastCtx: FakeAudioContext
  // beforeEach 安装的桩句柄：各用例直接引用，避免二次 installDomStub 造成僵尸桩
  let stub: ReturnType<typeof installDomStub>

  beforeEach(() => {
    stub = installDomStub()
    lastCtx = new FakeAudioContext()
    ;(globalThis as Record<string, unknown>).AudioContext = class {
      constructor() { return lastCtx }
    }
  })

  afterEach(() => {
    // uninstallDomStub 已删除 localStorage/document/AudioContext
    uninstallDomStub()
    vi.resetModules()
  })

  describe('enable/disable/toggle', () => {
    it('默认关闭', async () => {
      const { useTypewriterSound } = await import('@/renderer/composables/useTypewriterSound')
      const sound = useTypewriterSound()
      expect(sound.isEnabled.value).toBe(false)
    })

    it('enable 开启并持久化', async () => {
      const { store } = stub
      const { useTypewriterSound } = await import('@/renderer/composables/useTypewriterSound')
      const sound = useTypewriterSound()
      sound.enable()
      expect(sound.isEnabled.value).toBe(true)
      expect(store.get('inkmind-typewriter-sound')).toBe('true')
    })

    it('disable 关闭并持久化', async () => {
      const { store } = stub
      store.set('inkmind-typewriter-sound', 'true')
      vi.resetModules()
      const { useTypewriterSound } = await import('@/renderer/composables/useTypewriterSound')
      const sound = useTypewriterSound()
      expect(sound.isEnabled.value).toBe(true)
      sound.disable()
      expect(sound.isEnabled.value).toBe(false)
      expect(store.get('inkmind-typewriter-sound')).toBe('false')
    })

    it('toggle 交替切换', async () => {
      const { store } = stub
      const { useTypewriterSound } = await import('@/renderer/composables/useTypewriterSound')
      const sound = useTypewriterSound()
      sound.toggle()
      expect(sound.isEnabled.value).toBe(true)
      expect(store.get('inkmind-typewriter-sound')).toBe('true')
      sound.toggle()
      expect(sound.isEnabled.value).toBe(false)
      expect(store.get('inkmind-typewriter-sound')).toBe('false')
    })

    it('重复 startListening 不重复注册', async () => {
      const { listeners } = stub
      const { useTypewriterSound } = await import('@/renderer/composables/useTypewriterSound')
      const sound = useTypewriterSound()
      sound.toggle() // 开启 → 注册监听 (turn on → register listener)
      sound.toggle() // 关闭 → 注销监听 (turn off → unregister listener)
      sound.toggle() // 再次开启 (turn on again)
      expect(listeners.get('keydown')).toHaveLength(1)
      // 已开启时再次 enable：startListening 的 keydownHandler 守卫应阻止重复注册 (calling enable again when already enabled: the keydownHandler guard in startListening should prevent duplicate registration)
      sound.enable()
      expect(listeners.get('keydown')).toHaveLength(1)
      // 单次按键只应播放一次；若监听器被重复注册，会触发多次 (a single keypress should play only once; if the listener were registered twice, it would fire multiple times)
      document.dispatchEvent({
        type: 'keydown',
        key: 'a',
        ctrlKey: false,
        metaKey: false,
        altKey: false,
        isComposing: false,
        target: { closest: (sel: string) => (sel === '.cm-editor' ? { mark: true } : null) },
      } as unknown as Event)
      expect(lastCtx.createBufferSource).toHaveBeenCalledTimes(1)
    })
  })

  describe('localStorage 持久化', () => {
    it('从 localStorage 加载 true', async () => {
      const { store } = stub
      store.set('inkmind-typewriter-sound', 'true')
      vi.resetModules()
      const { useTypewriterSound } = await import('@/renderer/composables/useTypewriterSound')
      const sound = useTypewriterSound()
      expect(sound.isEnabled.value).toBe(true)
    })

    it('localStorage 存储其他值回退 false', async () => {
      const { store } = stub
      store.set('inkmind-typewriter-sound', 'yes')
      vi.resetModules()
      const { useTypewriterSound } = await import('@/renderer/composables/useTypewriterSound')
      const sound = useTypewriterSound()
      expect(sound.isEnabled.value).toBe(false)
    })

    it('localStorage 不可用时回退关闭', async () => {
      delete (globalThis as Record<string, unknown>).localStorage
      vi.resetModules()
      const { useTypewriterSound } = await import('@/renderer/composables/useTypewriterSound')
      const sound = useTypewriterSound()
      expect(sound.isEnabled.value).toBe(false)
    })

    it('localStorage.getItem 抛出异常时回退 false', async () => {
      ;(globalThis as Record<string, unknown>).localStorage = {
        getItem: () => { throw new Error('quota exceeded') },
        setItem: () => {},
      }
      vi.resetModules()
      const { useTypewriterSound } = await import('@/renderer/composables/useTypewriterSound')
      const sound = useTypewriterSound()
      expect(sound.isEnabled.value).toBe(false)
    })

    it('localStorage.setItem 抛出异常时 enable 不崩溃', async () => {
      ;(globalThis as Record<string, unknown>).localStorage = {
        getItem: () => null,
        setItem: () => { throw new Error('quota exceeded') },
      }
      vi.resetModules()
      const { useTypewriterSound } = await import('@/renderer/composables/useTypewriterSound')
      const sound = useTypewriterSound()
      expect(() => sound.enable()).not.toThrow()
      expect(sound.isEnabled.value).toBe(true)
    })
  })

  describe('keydown 过滤', () => {
    async function setupAndEnable() {
      const { useTypewriterSound } = await import('@/renderer/composables/useTypewriterSound')
      const sound = useTypewriterSound()
      sound.enable()
      return sound
    }

    function makeKeydownEvent(overrides: Record<string, unknown> = {}): Event {
      return {
        type: 'keydown',
        key: 'a',
        ctrlKey: false,
        metaKey: false,
        altKey: false,
        isComposing: false,
        target: { closest: (sel: string) => (sel === '.canvas-codemirror' || sel === '.cm-editor' ? { mark: true } : null) },
        ...overrides,
      } as unknown as Event
    }

    it('普通字符键播放声音', async () => {
      await setupAndEnable()
      document.dispatchEvent(makeKeydownEvent({ key: 'a' }))
      const source = (lastCtx.createBufferSource as ReturnType<typeof vi.fn>).mock.results[0].value
      expect(source.start).toHaveBeenCalled()
    })

    it('Ctrl + 字符键不播放声音', async () => {
      await setupAndEnable()
      document.dispatchEvent(makeKeydownEvent({ ctrlKey: true }))
      expect(lastCtx.createBufferSource).not.toHaveBeenCalled()
    })

    it('Meta + 字符键不播放声音', async () => {
      await setupAndEnable()
      document.dispatchEvent(makeKeydownEvent({ metaKey: true }))
      expect(lastCtx.createBufferSource).not.toHaveBeenCalled()
    })

    it('Alt + 字符键不播放声音', async () => {
      await setupAndEnable()
      document.dispatchEvent(makeKeydownEvent({ altKey: true }))
      expect(lastCtx.createBufferSource).not.toHaveBeenCalled()
    })

    it('非字符键不播放声音 (Enter)', async () => {
      await setupAndEnable()
      document.dispatchEvent(makeKeydownEvent({ key: 'Enter' }))
      expect(lastCtx.createBufferSource).not.toHaveBeenCalled()
    })

    it('非字符键不播放声音 (Backspace)', async () => {
      await setupAndEnable()
      document.dispatchEvent(makeKeydownEvent({ key: 'Backspace' }))
      expect(lastCtx.createBufferSource).not.toHaveBeenCalled()
    })

    it('非字符键不播放声音 (ArrowUp)', async () => {
      await setupAndEnable()
      document.dispatchEvent(makeKeydownEvent({ key: 'ArrowUp' }))
      expect(lastCtx.createBufferSource).not.toHaveBeenCalled()
    })

    it('IME 组合输入时不播放声音', async () => {
      await setupAndEnable()
      document.dispatchEvent(makeKeydownEvent({ key: 'a', isComposing: true }))
      expect(lastCtx.createBufferSource).not.toHaveBeenCalled()
    })

    it('事件 target 为 null 时不播放声音', async () => {
      await setupAndEnable()
      document.dispatchEvent(makeKeydownEvent({ target: null }))
      expect(lastCtx.createBufferSource).not.toHaveBeenCalled()
    })

    it('事件 target 不在编辑器内时不播放声音', async () => {
      await setupAndEnable()
      document.dispatchEvent(makeKeydownEvent({
        target: { closest: () => null },
      }))
      expect(lastCtx.createBufferSource).not.toHaveBeenCalled()
    })

    it('目标在 .cm-editor 内时播放声音', async () => {
      await setupAndEnable()
      document.dispatchEvent(makeKeydownEvent({
        key: 'b',
        target: { closest: (sel: string) => (sel === '.cm-editor' ? { mark: true } : null) },
      }))
      const source = (lastCtx.createBufferSource as ReturnType<typeof vi.fn>).mock.results[0]?.value
      expect(source?.start).toHaveBeenCalled()
    })

    it('目标在 .canvas-codemirror 内时播放声音', async () => {
      await setupAndEnable()
      document.dispatchEvent(makeKeydownEvent({
        key: 'c',
        target: { closest: (sel: string) => (sel === '.canvas-codemirror' ? { mark: true } : null) },
      }))
      const source = (lastCtx.createBufferSource as ReturnType<typeof vi.fn>).mock.results[0]?.value
      expect(source?.start).toHaveBeenCalled()
    })
  })

  describe('AudioContext 状态', () => {
    async function setupAndEnable() {
      const { useTypewriterSound } = await import('@/renderer/composables/useTypewriterSound')
      const sound = useTypewriterSound()
      sound.enable()
      return sound
    }

    function makeKeydownEvent(): Event {
      return {
        type: 'keydown',
        key: 'a',
        ctrlKey: false,
        metaKey: false,
        altKey: false,
        isComposing: false,
        target: { closest: (sel: string) => (sel === '.canvas-codemirror' || sel === '.cm-editor' ? { mark: true } : null) },
      } as unknown as Event
    }

    it('挂起状态的 AudioContext 被恢复', async () => {
      lastCtx.state = 'suspended'
      await setupAndEnable()
      document.dispatchEvent(makeKeydownEvent())
      expect(lastCtx.resume).toHaveBeenCalled()
    })

    it('关闭的 AudioContext 被重新创建', async () => {
      // 用计数构造器替换 beforeEach 的单例桩：每次 new 都产生新实例，才能观测"重新创建" (replace the beforeEach singleton stub with a counting constructor: each `new` produces a new instance, so "recreation" is observable)
      const instances: FakeAudioContext[] = []
      ;(globalThis as Record<string, unknown>).AudioContext = class {
        constructor() {
          const ctx = new FakeAudioContext()
          instances.push(ctx)
          return ctx
        }
      }
      await setupAndEnable()
      // 第一次按键：模块内 audioCtx 为空，创建首个实例 (first keypress: the module's audioCtx is null, so the first instance is created)
      document.dispatchEvent(makeKeydownEvent())
      expect(instances).toHaveLength(1)
      expect(instances[0].createBufferSource).toHaveBeenCalled()
      // 模拟 ctx 被关闭后再次按键：应命中 state === 'closed' 分支并重新创建 (simulate ctx being closed and then a keypress again: should hit the state === 'closed' branch and recreate)
      instances[0].state = 'closed'
      document.dispatchEvent(makeKeydownEvent())
      expect(instances).toHaveLength(2)
      expect(instances[1].createBufferSource).toHaveBeenCalled()
    })

    it('AudioContext 不可用时静默忽略', async () => {
      ;(globalThis as Record<string, unknown>).AudioContext = class {
        constructor() { throw new Error('AudioContext not available') }
      }
      vi.resetModules()
      const { useTypewriterSound } = await import('@/renderer/composables/useTypewriterSound')
      const sound = useTypewriterSound()
      sound.enable()
      expect(() => {
        document.dispatchEvent(makeKeydownEvent())
      }).not.toThrow()
    })
  })

  describe('模块级守卫', () => {
    it('document 不可用时模块加载不崩溃（enable/disable 当前未防护、访问 document 抛错）', async () => {
      // uninstallDomStub 已删除 localStorage/document/window/AudioContext，无需再单独 delete；
      // 补回常量注入保持被测条件（首次 useTypewriterSound 才读存储键，import 本身不读）
      uninstallDomStub()
      ;(globalThis as Record<string, unknown>).window = { inkmindConstants: C() }
      vi.resetModules()
      const { useTypewriterSound } = await import('@/renderer/composables/useTypewriterSound')
      const sound = useTypewriterSound()
      // 模块加载守卫（typeof document）保证导入不崩溃
      expect(sound.isEnabled.value).toBe(false)
      // 现状记录：startListening/stopListening 直接访问 document，无守卫 → 抛 ReferenceError。
      // 这是未防护行为而非设计承诺；若源码日后补上守卫，此两条断言应改为「不抛且状态不变」
      expect(() => sound.enable()).toThrow()
      expect(() => sound.disable()).toThrow()
    })

    it('localStorage 不可用时模块加载不崩溃', async () => {
      // beforeEach 已安装桩：仅移除 localStorage 即可，不重装（重装会产生与 stub 句柄脱钩的僵尸桩）
      delete (globalThis as Record<string, unknown>).localStorage
      const { useTypewriterSound } = await import('@/renderer/composables/useTypewriterSound')
      const sound = useTypewriterSound()
      expect(sound.isEnabled.value).toBe(false)
    })
  })

  describe('返回值', () => {
    it('返回 isEnabled, enable, disable, toggle', async () => {
      const { useTypewriterSound } = await import('@/renderer/composables/useTypewriterSound')
      const sound = useTypewriterSound()
      // isEnabled 是可响应式 ref，默认值为 false (isEnabled is a reactive ref with a default value of false)
      expect(sound.isEnabled.value).toBe(false)
      expect(typeof sound.enable).toBe('function')
      expect(typeof sound.disable).toBe('function')
      expect(typeof sound.toggle).toBe('function')
    })
  })

  describe('播放资源复用与释放', () => {
    function makeKeydownEvent(key = 'a'): Event {
      return {
        type: 'keydown',
        key,
        ctrlKey: false,
        metaKey: false,
        altKey: false,
        isComposing: false,
        target: { closest: (sel: string) => (sel === '.canvas-codemirror' || sel === '.cm-editor' ? { mark: true } : null) },
      } as unknown as Event
    }

    /** 计数构造器：每次 new AudioContext 产生独立实例，观测「复用 vs 重建」 */
    function installCountingAudioContext() {
      const instances: FakeAudioContext[] = []
      ;(globalThis as Record<string, unknown>).AudioContext = class {
        constructor() {
          const ctx = new FakeAudioContext()
          instances.push(ctx)
          return ctx
        }
      }
      return instances
    }

    it('同音高二次播放：复用音频上下文与缓冲缓存，不再重新合成', async () => {
      // 固定随机音高（0.5 → freqCenter 1000Hz）：两次按键命中同一缓存键
      vi.spyOn(Math, 'random').mockReturnValue(0.5)
      const instances = installCountingAudioContext()
      try {
        const { useTypewriterSound } = await import('@/renderer/composables/useTypewriterSound')
        useTypewriterSound().enable()
        document.dispatchEvent(makeKeydownEvent('a'))
        document.dispatchEvent(makeKeydownEvent('b'))
        // 上下文复用：第二次播放未重建 AudioContext
        expect(instances).toHaveLength(1)
        // 缓冲缓存命中：createBuffer 仅首次合成调用，第二次直接复用
        expect(instances[0].createBuffer).toHaveBeenCalledTimes(1)
        // 两次都实际发声
        expect(instances[0].createBufferSource).toHaveBeenCalledTimes(2)
      } finally {
        vi.mocked(Math.random).mockRestore()
      }
    })

    it('resume 拒绝时就地捕获：播放流程不中断、无未捕获 rejection', async () => {
      lastCtx.state = 'suspended'
      lastCtx.resume = vi.fn(() => Promise.reject(new Error('resume blocked')))
      const { useTypewriterSound } = await import('@/renderer/composables/useTypewriterSound')
      useTypewriterSound().enable()
      document.dispatchEvent(makeKeydownEvent())
      expect(lastCtx.resume).toHaveBeenCalledTimes(1)
      // resume 失败不打断本次播放：source 照常启动
      const source = (lastCtx.createBufferSource as ReturnType<typeof vi.fn>).mock.results[0].value
      expect(source.start).toHaveBeenCalled()
      // 冲刷微任务：rejection 已被 .catch(() => undefined) 就地消化（否则此处产生未捕获 rejection）
      await new Promise(resolve => setTimeout(resolve, 0))
    })

    it('未 enable 直接 disable：stopListening 早退，不触碰 document 监听', async () => {
      const removeSpy = vi.spyOn(stub.documentStub, 'removeEventListener')
      const { useTypewriterSound } = await import('@/renderer/composables/useTypewriterSound')
      const sound = useTypewriterSound()
      // keydownHandler 为 null → 早退：不得以 null handler 调 removeEventListener
      sound.disable()
      expect(removeSpy).not.toHaveBeenCalled()
      expect(sound.isEnabled.value).toBe(false)
      expect(stub.store.get('inkmind-typewriter-sound')).toBe('false')
    })

    it('disable 关闭活动音频上下文并捕获 close 拒绝；重新 enable 后重建上下文', async () => {
      vi.spyOn(Math, 'random').mockReturnValue(0.5)
      const instances = installCountingAudioContext()
      try {
        const { useTypewriterSound } = await import('@/renderer/composables/useTypewriterSound')
        const sound = useTypewriterSound()
        sound.enable()
        document.dispatchEvent(makeKeydownEvent())
        expect(instances).toHaveLength(1)
        // close 拒绝：disable 就地捕获，不外抛、不留未捕获 rejection
        instances[0].close = vi.fn(() => Promise.reject(new Error('close failed')))
        sound.disable()
        expect(instances[0].close).toHaveBeenCalledTimes(1)
        await new Promise(resolve => setTimeout(resolve, 0))
        // 置空后重新 enable 并播放：构建全新上下文，缓冲缓存随旧上下文作废
        sound.enable()
        document.dispatchEvent(makeKeydownEvent('b'))
        expect(instances).toHaveLength(2)
        // 若缓存未作废，同音高将命中旧缓冲 → createBuffer 不会被调用
        expect(instances[1].createBuffer).toHaveBeenCalledTimes(1)
      } finally {
        vi.mocked(Math.random).mockRestore()
      }
    })
  })
})