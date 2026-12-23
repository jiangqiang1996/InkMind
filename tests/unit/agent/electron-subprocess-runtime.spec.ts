/**
 * Electron 子进程运行时的环境限定单测（src/main/agent/electron-subprocess-runtime.ts）：
 * ELECTRON_RUN_AS_NODE 只在 spawn 同步窗口内可见，窗口结束即恢复——
 * 常驻会污染 Chromium 之后拉起的 utility 子进程（打印合成器 exit 9，printToPDF 永不返回）。
 */
import { describe, it, expect, afterEach } from 'vitest'
import { LocalSubprocessRuntime } from '@deepseek-ai/dsh-subprocess-local'
import { ElectronSubprocessRuntime, withElectronRunAsNode } from '../../../src/main/agent/electron-subprocess-runtime.js'

const original = process.env.ELECTRON_RUN_AS_NODE

afterEach(() => {
  if (original === undefined) delete process.env.ELECTRON_RUN_AS_NODE
  else process.env.ELECTRON_RUN_AS_NODE = original
})

describe('withElectronRunAsNode', () => {
  it('同步回调内可见 ELECTRON_RUN_AS_NODE=1，结束后删除（原本未设置）', () => {
    delete process.env.ELECTRON_RUN_AS_NODE
    expect(withElectronRunAsNode(() => process.env.ELECTRON_RUN_AS_NODE)).toBe('1')
    expect(process.env.ELECTRON_RUN_AS_NODE).toBeUndefined()
  })

  it('回调抛错也恢复原值（原本已有值）', () => {
    process.env.ELECTRON_RUN_AS_NODE = 'legacy'
    expect(() => withElectronRunAsNode(() => {
      expect(process.env.ELECTRON_RUN_AS_NODE).toBe('1')
      throw new Error('boom')
    })).toThrow('boom')
    expect(process.env.ELECTRON_RUN_AS_NODE).toBe('legacy')
  })

  it('返回值原样透传', () => {
    expect(withElectronRunAsNode(() => 42)).toBe(42)
  })
})

describe('ElectronSubprocessRuntime', () => {
  it('spawn 的同步窗口内提供 ELECTRON_RUN_AS_NODE，返回后恢复（官方 runner 只在 spawn 时读环境）', () => {
    const proto = LocalSubprocessRuntime.prototype as unknown as { spawn: (...args: unknown[]) => unknown }
    const original = proto.spawn
    let observed: string | undefined
    proto.spawn = () => {
      observed = process.env.ELECTRON_RUN_AS_NODE
      return { fake: true }
    }
    try {
      delete process.env.ELECTRON_RUN_AS_NODE
      const runtime = Object.create(ElectronSubprocessRuntime.prototype) as ElectronSubprocessRuntime
      expect(runtime.spawn({} as never)).toEqual({ fake: true })
      expect(observed).toBe('1')
      expect(process.env.ELECTRON_RUN_AS_NODE).toBeUndefined()
    } finally {
      proto.spawn = original
    }
  })
})
