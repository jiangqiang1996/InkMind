/**
 * fs-context 调用上下文桥单测：guard / tools-execute / intent 事件把「本次工具调用的
 * signal → 代理身份」写进 WeakMap，InkMindFileSystem 提供方按 signal 回读身份；
 * 缺 signal / 缺身份时静默跳过（系统调用语义：提供方原样委派本机后端）。
 */
import { describe, expect, it } from 'vitest'
import { identityForSignal, rememberCallIdentity } from '../../../src/main/agent/fs-context'
import type { AgentIdentity } from '../../../src/main/agent/dsh-tools'

function identityOf(cwd: string): AgentIdentity {
  return {
    agentId: 'novel-writer',
    cwd,
    agentDir: `${cwd}/.inkmind`,
    scope: { novelId: 'n', sessionId: 's', taskId: 't', hostSurface: 'novel' },
    allowedTools: ['read'],
  }
}

describe('fs-context 调用上下文桥', () => {
  it('登记后按 signal 回读身份；不同 signal 互不串扰', () => {
    const signal = new AbortController().signal
    const other = new AbortController().signal
    const identity = identityOf('C:/ws')
    rememberCallIdentity(signal, identity)
    expect(identityForSignal(signal)).toBe(identity)
    expect(identityForSignal(other)).toBeUndefined()
    expect(identityForSignal(undefined)).toBeUndefined()
  })

  it('缺 signal 或身份未注册时静默跳过（不登记、不抛错）', () => {
    expect(() => { rememberCallIdentity(undefined, identityOf('C:/ws')) }).not.toThrow()
    const signal = new AbortController().signal
    rememberCallIdentity(signal, undefined)
    expect(identityForSignal(signal)).toBeUndefined()
  })
})
