/**
 * 权限模式 ↔ 官方沙箱档位的映射（四档落地的关键接缝）。
 *
 * 官方四档本质是「文件沙箱模式 × 审批策略」的组合：
 *   仅可查看 = read-only、工作区内修改 = workspace-write、完全权限 = danger-full-access，
 *   而自动审查（auto）按官方描述「无沙箱运行」→ danger-full-access + 逐调用模型审查。
 * 映射真源是 constants `approval.sandboxMode`；本用例钉住「四档都有映射、脏值回退默认」。
 */
import { describe, expect, it } from 'vitest'
import { C } from '@shared/app-config'
import {
  isApprovalMode,
  requiresRiskConfirmation,
  sandboxModeForApproval,
} from '@shared/types/approval'

const MODES = C().approval.modes
const MAPPING = C().approval.sandboxMode
const FALLBACK = C().dsh.sandbox.defaultMode

describe('权限模式取值域', () => {
  it('四档与官方 ui-permission-presets 逐字一致', () => {
    expect(Object.keys(MODES)).toEqual(['read-only', 'workspace-write', 'danger-full-access', 'auto'])
    expect(MODES['read-only']).toBe('仅可查看')
    expect(MODES['workspace-write']).toBe('工作区内修改')
    expect(MODES['danger-full-access']).toBe('完全权限')
    expect(MODES.auto).toBe('自动审查')
  })

  it('只认键集内的值（脏值不得进设置）', () => {
    for (const mode of Object.keys(MODES)) expect(isApprovalMode(mode, MODES)).toBe(true)
    expect(isApprovalMode('manual', MODES)).toBe(false)   // 旧三档已退役
    expect(isApprovalMode('full', MODES)).toBe(false)
    expect(isApprovalMode('', MODES)).toBe(false)
    expect(isApprovalMode(null, MODES)).toBe(false)
  })

  it('只有完全权限与自动审查需要风险确认（官方同款）', () => {
    expect(requiresRiskConfirmation('danger-full-access')).toBe(true)
    expect(requiresRiskConfirmation('auto')).toBe(true)
    expect(requiresRiskConfirmation('read-only')).toBe(false)
    expect(requiresRiskConfirmation('workspace-write')).toBe(false)
  })
})

describe('sandboxModeForApproval', () => {
  it('四档各自映射到正确的官方 SandboxMode', () => {
    expect(sandboxModeForApproval('read-only', MAPPING, FALLBACK)).toBe('read-only')
    expect(sandboxModeForApproval('workspace-write', MAPPING, FALLBACK)).toBe('workspace-write')
    expect(sandboxModeForApproval('danger-full-access', MAPPING, FALLBACK)).toBe('danger-full-access')
    // 官方描述：自动审查「无沙箱运行」——沙箱轴等同于完全访问，安全边界来自模型审查
    expect(sandboxModeForApproval('auto', MAPPING, FALLBACK)).toBe('danger-full-access')
  })

  it('每个档位都有映射（漏配会让该档静默落回默认）', () => {
    for (const mode of Object.keys(MODES)) {
      expect(MAPPING[mode], `档位 ${mode} 缺少沙箱映射`).toBeTruthy()
    }
  })

  it('未知模式回退部署默认，不把非法值写进会话日志', () => {
    expect(sandboxModeForApproval('bogus', MAPPING, FALLBACK)).toBe(FALLBACK)
    // 原型链键不得命中（Object.hasOwn 守卫）
    expect(sandboxModeForApproval('constructor', MAPPING, FALLBACK)).toBe(FALLBACK)
    expect(sandboxModeForApproval('__proto__', MAPPING, FALLBACK)).toBe(FALLBACK)
  })
})
