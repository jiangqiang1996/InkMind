/**
 * 文件沙箱写闸门（四档权限模式的沙箱轴）。
 *
 * 官方四档 = 文件沙箱模式 × 审批策略，前三档的差异全在沙箱模式上：
 * read-only 一律拒写、workspace-write 只许工作区内、danger-full-access 不限制。
 * 本项目不挂官方 dsh-fs-sandbox 后端，改由 InkMindFileSystem 在写入口承接同一个
 * 官方 SandboxMode 词汇——本用例钉住判据表，防止档位与执法漂移。
 */
import { afterEach, describe, expect, it } from 'vitest'
import { attachSandboxRuntimeContext, currentSandboxPolicy, isSandboxMode, resetSandboxEnforcementForTests, SANDBOX_MODES, sandboxWriteVerdict } from '@main/agent/sandbox-enforcement'

/** 官方逐调用策略的最小形态（只看 mode；其余字段本判据不消费） */
function policy(mode: string) {
  return { mode, workspaceRoot: 'C:/novel' } as never
}

describe('沙箱模式词汇', () => {
  it('只认官方三档（auto 不是沙箱模式）', () => {
    expect(SANDBOX_MODES).toEqual(['read-only', 'workspace-write', 'danger-full-access'])
    for (const mode of SANDBOX_MODES) expect(isSandboxMode(mode)).toBe(true)
    // 权限模式的 `auto` 走沙箱时不落 danger-full-access（见 approval.sandboxMode 映射），
    // 它不是合法 SandboxMode——传进来会被判非法而非「未知即放行」
    expect(isSandboxMode('auto')).toBe(false)
    expect(isSandboxMode(undefined)).toBe(false)
    expect(isSandboxMode(1)).toBe(false)
  })
})

describe('sandboxWriteVerdict', () => {
  it('无策略（策略服务未挂载）时不限制——与官方「无约束后端不声称约束」同口径', () => {
    expect(sandboxWriteVerdict(undefined, false)).toEqual({ allowed: true })
  })

  it('read-only：工作区内外都拒写（这才是「仅可查看」的实质）', () => {
    for (const inside of [true, false]) {
      const verdict = sandboxWriteVerdict(policy('read-only'), inside)
      expect(verdict.allowed).toBe(false)
      if (!verdict.allowed) {
        expect(verdict.code).toBe('FS_PERMISSION_DENIED')
        expect(verdict.reason).toContain('仅可查看')
      }
    }
  })

  it('workspace-write：工作区内放行，越界拒绝', () => {
    expect(sandboxWriteVerdict(policy('workspace-write'), true)).toEqual({ allowed: true })
    const outside = sandboxWriteVerdict(policy('workspace-write'), false)
    expect(outside.allowed).toBe(false)
    if (!outside.allowed) {
      expect(outside.code).toBe('FS_PERMISSION_DENIED')
      expect(outside.reason).toContain('工作区内修改')
    }
  })

  it('danger-full-access：不限制文件写入', () => {
    expect(sandboxWriteVerdict(policy('danger-full-access'), true)).toEqual({ allowed: true })
    expect(sandboxWriteVerdict(policy('danger-full-access'), false)).toEqual({ allowed: true })
  })

  it('非法 mode 字面量不参与裁决（旧日志/覆盖层脏值按不限制处理，不误拦用户）', () => {
    expect(sandboxWriteVerdict(policy('bogus-mode'), false)).toEqual({ allowed: true })
  })
})

describe('currentSandboxPolicy：自定义落盘工具取同一个档位', () => {
  afterEach(() => resetSandboxEnforcementForTests())

  it('装配期登记的 ctx 逐次现取策略服务（不缓存服务实例：带 inject 的服务挂载那刻尚未就绪）', () => {
    let mode = 'read-only'
    attachSandboxRuntimeContext({ get: name => (name === 'sandboxPolicy' ? { resolve: () => ({ mode }) } : undefined) })
    expect(currentSandboxPolicy({ id: 's1' })).toEqual({ mode: 'read-only' })
    // 运行时切换档位后立即读到新值（同一次装配、无重新登记）
    mode = 'workspace-write'
    expect(currentSandboxPolicy({ id: 's1' })).toEqual({ mode: 'workspace-write' })
  })

  it('服务未装配 / get 抛错 / 无会话 / 非法 mode → undefined（按不限制处理，不抛）', () => {
    expect(currentSandboxPolicy({ id: 's1' })).toBeUndefined()
    attachSandboxRuntimeContext({ get: () => undefined })
    expect(currentSandboxPolicy({ id: 's1' })).toBeUndefined()
    attachSandboxRuntimeContext({ get: () => ({ resolve: () => ({ mode: 'bogus' }) }) })
    expect(currentSandboxPolicy({ id: 's1' })).toBeUndefined()
    attachSandboxRuntimeContext({ get: () => ({ resolve: () => { throw new Error('日志已关闭') } }) })
    expect(currentSandboxPolicy({ id: 's1' })).toBeUndefined()
    attachSandboxRuntimeContext({ get: () => ({ resolve: () => ({ mode: 'read-only' }) }) })
    expect(currentSandboxPolicy(undefined)).toBeUndefined()
  })
})
