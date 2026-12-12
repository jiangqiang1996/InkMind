/**
 * diffDrafts 单元测试
 *
 * 覆盖契约：草稿键构造器（稳定性 / 区分性）、模块级草稿 Map 的 set/get 往返、
 * drop 丢弃语义（含不存在键的幂等）。
 * 模块级 Map 跨用例共享：每个用例经 vi.resetModules + 动态导入取全新模块，保证隔离。
 */
import { describe, it, expect, afterEach, vi } from 'vitest'

type DiffDraftsModule = typeof import('@/renderer/composables/diffDrafts')

/** 取一份全新的模块实例（模块级草稿 Map 随之重置） */
async function freshModule(): Promise<DiffDraftsModule> {
  vi.resetModules()
  return await import('@/renderer/composables/diffDrafts')
}

afterEach(() => {
  vi.resetModules()
})

describe('diffDrafts 草稿键构造器', () => {
  it('同一标识多次构造得到相同的键（草稿可再次找回）', async () => {
    const mod = await freshModule()
    expect(mod.versionDraftKey('v1')).toBe(mod.versionDraftKey('v1'))
  })

  it('不同标识构造出不同的键（草稿互不串扰）', async () => {
    const mod = await freshModule()
    expect(mod.versionDraftKey('v1')).not.toBe(mod.versionDraftKey('v2'))
  })
})

describe('diffDrafts 草稿存取', () => {
  it('未写入过的键读出 undefined', async () => {
    const mod = await freshModule()
    expect(mod.getDiffDraft(mod.versionDraftKey('missing'))).toBeUndefined()
  })

  it('set 后 get 原样取回内容；重复 set 以最后一次为准', async () => {
    const mod = await freshModule()
    const key = mod.versionDraftKey('v1')
    mod.setDiffDraft(key, '第一稿')
    expect(mod.getDiffDraft(key)).toBe('第一稿')
    mod.setDiffDraft(key, '第二稿')
    expect(mod.getDiffDraft(key)).toBe('第二稿')
  })

  it('空字符串是合法草稿内容：set("") 后 get 返回空串而非 undefined', async () => {
    const mod = await freshModule()
    const key = mod.versionDraftKey('v1')
    mod.setDiffDraft(key, '')
    expect(mod.getDiffDraft(key)).toBe('')
  })

  it('drop 丢弃草稿：再次 get 为 undefined，且不影响其他键', async () => {
    const mod = await freshModule()
    const k1 = mod.versionDraftKey('v1')
    const k2 = mod.versionDraftKey('v2')
    mod.setDiffDraft(k1, 'A')
    mod.setDiffDraft(k2, 'B')
    mod.dropDiffDraft(k1)
    expect(mod.getDiffDraft(k1)).toBeUndefined()
    expect(mod.getDiffDraft(k2)).toBe('B')
  })

  it('drop 不存在的键为幂等无操作（不抛出）', async () => {
    const mod = await freshModule()
    mod.setDiffDraft(mod.versionDraftKey('v1'), 'A')
    mod.dropDiffDraft(mod.versionDraftKey('never-set'))
    // 既有草稿不受误伤
    expect(mod.getDiffDraft(mod.versionDraftKey('v1'))).toBe('A')
  })
})

describe('diffDrafts 脏判定（关闭标签前确认）', () => {
  it('登记基线后未编辑 = 不脏；改过内容 = 脏；重置回基线 = 不脏', async () => {
    const mod = await freshModule()
    const key = mod.versionDraftKey('v1')
    mod.setDiffBaseline(key, '基线')
    expect(mod.getDiffDraft(key)).toBe('基线')
    expect(mod.isDiffDraftDirty(key)).toBe(false)

    mod.setDiffDraft(key, '改过')
    expect(mod.isDiffDraftDirty(key)).toBe(true)

    mod.setDiffDraft(key, '基线')
    expect(mod.isDiffDraftDirty(key)).toBe(false)
  })

  it('setDiffBaseline 保留已有草稿内容，只刷新基线', async () => {
    const mod = await freshModule()
    const key = mod.versionDraftKey('v1')
    mod.setDiffDraft(key, '已有编辑')
    mod.setDiffBaseline(key, '新基线')
    expect(mod.getDiffDraft(key)).toBe('已有编辑')
    expect(mod.isDiffDraftDirty(key)).toBe(true)
  })

  it('未登记任何条目的键恒不脏（关闭时不误弹确认）', async () => {
    const mod = await freshModule()
    expect(mod.isDiffDraftDirty(mod.versionDraftKey('missing'))).toBe(false)
  })
})
