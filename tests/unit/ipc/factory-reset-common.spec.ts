import { beforeEach, describe, expect, it, vi } from 'vitest'
import { C } from '../../../src/shared/app-config.js'

const mocks = vi.hoisted(() => ({
  reload: vi.fn(),
  theme: vi.fn(async () => undefined),
  skills: vi.fn(),
  approval: vi.fn(),
  notify: vi.fn(),
  broadcast: vi.fn(),
}))

vi.mock('../../../src/main/app-config.js', () => ({ reloadAppConstants: mocks.reload }))
vi.mock('../../../src/main/theme.js', () => ({ initThemeFromConfig: mocks.theme }))
vi.mock('../../../src/main/skills/skill-provider.js', () => ({ invalidateSkillCatalog: mocks.skills }))
vi.mock('../../../src/main/agent/approval-host.js', () => ({ invalidateApprovalModeCache: mocks.approval }))
vi.mock('../../../src/main/settings/runtime-settings.js', () => ({ notifySettingsChanged: mocks.notify }))

const { applyFactoryResetRuntimeRefresh } = await import('../../../src/main/ipc/factory-reset-common.js')

describe('恢复出厂运行态刷新', () => {
  beforeEach(() => vi.clearAllMocks())

  it('审批缓存与订阅者回到出厂，技能与审批偏好广播同步刷新', async () => {
    const windowManager = { broadcastRendererConfigChanged: mocks.broadcast } as never
    await applyFactoryResetRuntimeRefresh(windowManager)
    expect(mocks.reload).toHaveBeenCalledOnce()
    expect(mocks.approval).toHaveBeenCalledOnce()
    expect(mocks.notify).toHaveBeenCalledWith(C().approval.settingsNamespace)
    expect(mocks.broadcast.mock.calls.map(call => call[0].kind)).toEqual(['skillBindings', 'approvalMode'])
  })
})
