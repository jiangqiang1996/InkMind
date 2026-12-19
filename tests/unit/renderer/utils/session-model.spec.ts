/**
 * 会话临时模型数据源单测（src/renderer/utils/session-model.ts）
 *
 * 覆盖：完整引用切分（首个冒号口径/空白剥离/非法形态）、下拉标签口径、
 * 清单合成（provider 名映射/原序保留/非法条目跳过/空态）。
 * window.inkmind 以最小 settings 桩替换（model-preview.spec 同款写法）。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import {
  splitSessionModelRef,
  sessionModelOptionLabel,
  loadSessionModelOptions,
} from '../../../../src/renderer/utils/session-model'

function installSettings(modelList: unknown, providerList: unknown): void {
  globalThis.window = {
    inkmind: {
      settings: {
        modelList: vi.fn().mockResolvedValue(modelList),
        providerList: vi.fn().mockResolvedValue(providerList),
      },
    },
  } as unknown as Window & typeof globalThis & { inkmind: unknown }
}

describe('splitSessionModelRef', () => {
  it('合法引用按首个冒号切分', () => {
    expect(splitSessionModelRef('deepseek:deepseek-chat')).toEqual({ provider: 'deepseek', model: 'deepseek-chat' })
    expect(splitSessionModelRef('p:m:with:colons')).toEqual({ provider: 'p', model: 'm:with:colons' })
  })

  it('首尾空白剥离', () => {
    expect(splitSessionModelRef('  p:m  ')).toEqual({ provider: 'p', model: 'm' })
  })

  it.each([['无冒号', 'nocolon'], ['前导冒号', ':m'], ['结尾冒号', 'p:'], ['空白串', '   ']])(
    '非法形态返回 null：%s',
    (_label, ref) => {
      expect(splitSessionModelRef(ref)).toBeNull()
    },
  )
})

describe('sessionModelOptionLabel', () => {
  it('供应商名缺省时仅展示模型标签', () => {
    expect(sessionModelOptionLabel('供应商甲', '模型一')).toBe('供应商甲 / 模型一')
    expect(sessionModelOptionLabel('', '模型一')).toBe('模型一')
  })
})

describe('loadSessionModelOptions', () => {
  beforeEach(() => {
    installSettings({ models: [] }, [])
  })

  afterEach(() => {
    delete (globalThis as Record<string, unknown>).window
  })

  it('按 modelList 原序合成选项，标签为「供应商 / 模型」', async () => {
    installSettings(
      {
        models: [
          { id: 'p1:m1', providerId: 'p1', label: '模型一', contextWindow: 64000 },
          { id: 'p2:m2', providerId: 'p2', label: '模型二', name: 'Model Two' },
        ],
      },
      [
        { id: 'p1', name: '供应商甲' },
        { id: 'p2', name: '供应商乙' },
      ],
    )
    const { options, byId } = await loadSessionModelOptions()
    expect(options).toEqual([
      { label: '供应商甲 / 模型一', value: 'p1:m1' },
      { label: '供应商乙 / 模型二', value: 'p2:m2' },
    ])
    expect(byId.get('p1:m1')).toMatchObject({
      providerId: 'p1',
      providerName: '供应商甲',
      modelId: 'm1',
      label: '模型一',
      contextWindow: 64000,
    })
    expect(byId.get('p2:m2')).toMatchObject({ providerId: 'p2', modelId: 'm2' })
  })

  it('非法条目跳过（缺 id/空 id/非对象）', async () => {
    installSettings(
      { models: [null, { providerId: 'p1' }, { id: '', providerId: 'p1' }, { id: 'p1:ok', providerId: 'p1', label: '好模型' }] },
      [{ id: 'p1', name: '供应商甲' }],
    )
    const { options } = await loadSessionModelOptions()
    expect(options).toEqual([{ label: '供应商甲 / 好模型', value: 'p1:ok' }])
  })

  it('供应商名缺失时回退模型自带名/供应商 id', async () => {
    installSettings(
      { models: [{ id: 'px:m1', providerId: 'px', label: '模型一' }] },
      [],
    )
    const { options, byId } = await loadSessionModelOptions()
    expect(options).toEqual([{ label: 'px / 模型一', value: 'px:m1' }])
    expect(byId.get('px:m1')?.providerName).toBe('px')
  })

  it('清单异常结构按空清单处理', async () => {
    installSettings({ models: null }, [])
    const { options, byId } = await loadSessionModelOptions()
    expect(options).toEqual([])
    expect(byId.size).toBe(0)
  })

  it('普通供应商模型按清单原序展示，不附加过滤条件', async () => {
    installSettings(
      {
        models: [
          { id: 'p1:m1', providerId: 'p1', label: '模型一' },
          { id: 'p1:m2', providerId: 'p1', label: '模型二' },
          { id: 'p1:m3', providerId: 'p1', label: '模型三' },
        ],
      },
      [{ id: 'p1', name: '供应商甲' }],
    )
    const { options } = await loadSessionModelOptions()
    expect(options.map(option => option.value)).toEqual(['p1:m1', 'p1:m2', 'p1:m3'])
  })
})
