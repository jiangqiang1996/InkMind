/**
 * settings store 覆盖率补充（技能停用开关）
 *
 * 覆盖既有 settings.spec.ts / settings-extra.spec.ts / settings-extra2.spec.ts / settings-cov.spec.ts
 * 未触达的 setSkillDisabled 路径：
 * - 停用/启用正常路径（提交后重载清单）；
 * - 提交失败路径（回传主进程中文原因并复位在途标记，使行内开关可继续操作）；
 * - 在途守卫（锁粒度逐技能：同一技能连点直接拒绝；不同技能互不阻塞，各自发出 IPC）。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'
import { useSettingsStore } from '@/renderer/stores/settings'
import { C } from '@shared/app-config'

/** window.inkmind 桩：本组用例只用到 skills 一族，其余留空 */
function setupWindowMock() {
  const api = {
    skills: {
      list: vi.fn().mockResolvedValue({ skills: [], bindings: {}, disabled: [] }),
      disabledSet: vi.fn().mockResolvedValue({ success: true }),
    },
  }
  vi.stubGlobal('window', { inkmind: api })
  return api
}

describe('settings store — 技能停用开关', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(console, 'warn').mockImplementation(() => {})
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  describe('技能停用/启用', () => {
    it('停用成功：提交后重载清单，在途标记复位', async () => {
      const api = setupWindowMock()
      const store = useSettingsStore()

      await expect(store.setSkillDisabled('build-cover', true)).resolves.toEqual({ ok: true })

      expect(api.skills.disabledSet).toHaveBeenCalledWith({ skillId: 'build-cover', disabled: true })
      expect(api.skills.list).toHaveBeenCalledTimes(1)
      expect(store.skillsState).toBe('loaded')
      expect(store.disablingSkillIds.size).toBe(0)
    })

    it('提交失败：回传主进程中文原因，且在途标记复位使下一次提交仍可发出', async () => {
      const api = setupWindowMock()
      const reason = '技能目录不可写，请检查工作空间权限'
      api.skills.disabledSet.mockRejectedValueOnce(new Error(reason))
      const store = useSettingsStore()

      await expect(store.setSkillDisabled('de-ai-flavor', false)).resolves.toEqual({ ok: false, message: reason })
      expect(store.disablingSkillIds.size).toBe(0)

      // 失败后未被在途标记卡住：排除故障再点一次即可提交
      await expect(store.setSkillDisabled('de-ai-flavor', false)).resolves.toEqual({ ok: true })
      expect(api.skills.disabledSet).toHaveBeenCalledTimes(2)
    })

    it('同一技能在途再次提交：直接拒绝且不发出第二次 IPC（行内开关防连点）', async () => {
      const api = setupWindowMock()
      const inFlight = Promise.withResolvers<{ success: boolean }>()
      api.skills.disabledSet.mockReturnValueOnce(inFlight.promise)
      const store = useSettingsStore()

      const first = store.setSkillDisabled('build-cover', true)
      expect(store.disablingSkillIds.has('build-cover')).toBe(true)
      await expect(store.setSkillDisabled('build-cover', false)).resolves.toEqual({ ok: false, message: C().skills.ui.toggleBusy })
      expect(api.skills.disabledSet).toHaveBeenCalledTimes(1)

      inFlight.resolve({ success: true })
      await expect(first).resolves.toEqual({ ok: true })
      expect(store.disablingSkillIds.size).toBe(0)
    })

    it('不同技能互不阻塞：第一个开关在途时第二个照常提交（锁粒度只到单个技能）', async () => {
      const api = setupWindowMock()
      const inFlight = Promise.withResolvers<{ success: boolean }>()
      api.skills.disabledSet.mockReturnValueOnce(inFlight.promise)
      const store = useSettingsStore()

      const first = store.setSkillDisabled('build-cover', true)
      expect(store.disablingSkillIds.has('build-cover')).toBe(true)
      await expect(store.setSkillDisabled('de-ai-flavor', true)).resolves.toEqual({ ok: true })
      expect(api.skills.disabledSet).toHaveBeenCalledTimes(2)
      expect(api.skills.disabledSet).toHaveBeenLastCalledWith({ skillId: 'de-ai-flavor', disabled: true })

      inFlight.resolve({ success: true })
      await expect(first).resolves.toEqual({ ok: true })
      expect(store.disablingSkillIds.size).toBe(0)
    })
  })
})
