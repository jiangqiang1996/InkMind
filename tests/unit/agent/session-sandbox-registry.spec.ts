import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  applySandboxModeToAllTrackedSessions,
  applySandboxModeToTrackedSessions,
  registerSandboxModeSession,
  resetSandboxModeSessionsForTests,
  trackedSandboxSessionCount,
} from '../../../src/main/agent/session-sandbox-registry.js'

afterEach(() => {
  resetSandboxModeSessionsForTests()
})

describe('session-sandbox-registry', () => {
  it('按作品筛选广播并累计成功数，注销后不再命中', () => {
    const a = { applySandboxMode: vi.fn(() => true) }
    const b = { applySandboxMode: vi.fn(() => false) }
    const other = { applySandboxMode: vi.fn(() => true) }
    const offA = registerSandboxModeSession('n1', a)
    registerSandboxModeSession('n1', b)
    registerSandboxModeSession('n2', other)

    expect(trackedSandboxSessionCount()).toBe(3)
    expect(applySandboxModeToTrackedSessions('n1', 'read-only')).toBe(1)
    expect(a.applySandboxMode).toHaveBeenCalledWith('read-only')
    expect(b.applySandboxMode).toHaveBeenCalledWith('read-only')
    expect(other.applySandboxMode).not.toHaveBeenCalled()

    offA()
    expect(trackedSandboxSessionCount()).toBe(2)
  })

  it('全量广播：单条抛错不阻断其余会话，成功计数准确', () => {
    const ok = { applySandboxMode: vi.fn(() => true) }
    const bad = { applySandboxMode: vi.fn(() => { throw new Error('closed') }) }
    const off = { applySandboxMode: vi.fn(() => false) }
    registerSandboxModeSession('n1', bad)
    registerSandboxModeSession('n1', ok)
    registerSandboxModeSession('n2', off)

    expect(applySandboxModeToAllTrackedSessions('workspace-write')).toBe(1)
    expect(ok.applySandboxMode).toHaveBeenCalledWith('workspace-write')
    expect(bad.applySandboxMode).toHaveBeenCalledWith('workspace-write')
    expect(off.applySandboxMode).toHaveBeenCalledWith('workspace-write')
  })

  it('单作品广播中单条异常同样隔离，测试复位清空登记表', () => {
    const bad = { applySandboxMode: vi.fn(() => { throw new Error('closed') }) }
    const ok = { applySandboxMode: vi.fn(() => true) }
    registerSandboxModeSession('n1', bad)
    registerSandboxModeSession('n1', ok)

    expect(applySandboxModeToTrackedSessions('n1', 'danger-full-access')).toBe(1)
    resetSandboxModeSessionsForTests()
    expect(trackedSandboxSessionCount()).toBe(0)
  })
})
