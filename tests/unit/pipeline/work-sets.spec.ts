// 工作项集范围控制：自然序 / 前 N 项 / 逐级覆盖 / 逐项占位符
import { describe, expect, it } from 'vitest'
import {
  applyLimit,
  applyOnly,
  itemPlaceholders,
  normalizeWorkLabel,
  rangeFormFromSelect,
  rangeFormValid,
  rangeSelectFromForm,
  selectWorkItems,
  sortWorkItems,
  toWorkItem,
  type WorkItemCandidate,
} from '../../../src/shared/pipeline/work-sets.js'

const item = (label: string, path?: string): WorkItemCandidate => (path ? { label, path } : { label })

describe('normalizeWorkLabel', () => {
  it('去扩展名并归一分隔符', () => {
    expect(normalizeWorkLabel('正文\\第一卷\\0003-开端.txt')).toBe('正文/第一卷/0003-开端')
    expect(normalizeWorkLabel('章纲/0001-开端.md')).toBe('章纲/0001-开端')
  })

  it('目录名（无扩展名）保持原样', () => {
    expect(normalizeWorkLabel('第一卷')).toBe('第一卷')
  })
})

describe('sortWorkItems', () => {
  it('自然序：第 1 项排在第 10 项之前', () => {
    const sorted = sortWorkItems([item('00010'), item('0002'), item('0001')])
    expect(sorted.map(entry => entry.label)).toEqual(['0001', '0002', '00010'])
  })

  it('不改动入参', () => {
    const input = [item('b'), item('a')]
    sortWorkItems(input)
    expect(input.map(entry => entry.label)).toEqual(['b', 'a'])
  })
})

describe('applyLimit', () => {
  it('缺省取全部', () => {
    expect(applyLimit([item('a'), item('b')])).toHaveLength(2)
  })

  it('0 与负数与非整数都按空集处理（不写任何章节）', () => {
    expect(applyLimit([item('a')], 0)).toEqual([])
    expect(applyLimit([item('a')], -3)).toEqual([])
    expect(applyLimit([item('a')], 1.5)).toEqual([])
  })

  it('超过总数时取全部', () => {
    expect(applyLimit([item('a')], 9)).toHaveLength(1)
  })
})

describe('applyOnly', () => {
  const satisfied = new Set(['0002'])
  const isSatisfied = (candidate: WorkItemCandidate): boolean => satisfied.has(candidate.label)

  it('all 模式全取', () => {
    expect(applyOnly([item('0001'), item('0002')], 'all', isSatisfied)).toHaveLength(2)
  })

  it('missing 模式只留未满足项（续写）', () => {
    expect(applyOnly([item('0001'), item('0002'), item('0003')], 'missing', isSatisfied).map(e => e.label))
      .toEqual(['0001', '0003'])
  })

  it('unsatisfied 与 missing 同形（判定由编译器按产物现读给出）', () => {
    expect(applyOnly([item('0001'), item('0002')], 'unsatisfied', isSatisfied).map(e => e.label)).toEqual(['0001'])
  })

  it('全部满足得空集', () => {
    expect(applyOnly([item('0002')], 'missing', isSatisfied)).toEqual([])
  })
})

describe('selectWorkItems（整体口径）', () => {
  const items = [item('第一卷/0003'), item('第一卷/0002'), item('第一卷/0001')]

  it('缺省 select：排序后全取', () => {
    expect(selectWorkItems(items, undefined, undefined, () => false).map(e => e.label))
      .toEqual(['第一卷/0001', '第一卷/0002', '第一卷/0003'])
  })

  it('前三章 = limit 3', () => {
    expect(selectWorkItems(items, { limit: 3 }, undefined, () => false)).toHaveLength(3)
    expect(selectWorkItems(items, { limit: 1 }, undefined, () => false).map(e => e.label)).toEqual(['第一卷/0001'])
  })

  it('不写任何章节 = limit 0', () => {
    expect(selectWorkItems(items, { limit: 0 }, undefined, () => false)).toEqual([])
  })

  it('运行参数逐级覆盖模板默认值', () => {
    expect(selectWorkItems(items, { limit: 3 }, { limit: 2 }, () => false)).toHaveLength(2)
    expect(selectWorkItems(items, { only: 'all' }, { only: 'missing' }, c => c.label.endsWith('0002')).map(e => e.label))
      .toEqual(['第一卷/0001', '第一卷/0003'])
  })

  it('模式过滤 + 前 N 项按序叠加（先筛后截断）', () => {
    const selected = selectWorkItems(
      items,
      { only: 'missing', limit: 1 },
      undefined,
      c => c.label.endsWith('0003'),
    )
    expect(selected.map(e => e.label)).toEqual(['第一卷/0001'])
  })

  it('后 N 项 = 只给 from（取末 N 项）', () => {
    const ten = Array.from({ length: 10 }, (_, index) => item(String(index + 1).padStart(4, '0')))
    expect(selectWorkItems(ten, { from: 3 }, undefined, () => false).map(e => e.label))
      .toEqual(['0008', '0009', '0010'])
    // N ≥ 总项数即全量
    expect(selectWorkItems(ten, { from: 99 }, undefined, () => false)).toHaveLength(10)
  })

  it('第 M–N 项 = from + limit（limit 为项数）', () => {
    const ten = Array.from({ length: 10 }, (_, index) => item(String(index + 1).padStart(4, '0')))
    // 第 4–6 项：from=4、limit=3
    expect(selectWorkItems(ten, { from: 4, limit: 3 }, undefined, () => false).map(e => e.label))
      .toEqual(['0004', '0005', '0006'])
    // 起点越界 = 空集；终点越过总数 = 到末尾
    expect(selectWorkItems(ten, { from: 20, limit: 5 }, undefined, () => false)).toEqual([])
    expect(selectWorkItems(ten, { from: 8, limit: 100 }, undefined, () => false).map(e => e.label)).toEqual(['0008', '0009', '0010'])
  })

  it('运行参数以 from/limit 覆盖模板位置区间', () => {
    const ten = Array.from({ length: 10 }, (_, index) => item(String(index + 1).padStart(4, '0')))
    // 模板写「后 5 项」，运行参数改「第 2–3 项」
    expect(selectWorkItems(ten, { from: 5 }, { from: 2, limit: 2 }, () => false).map(e => e.label)).toEqual(['0002', '0003'])
  })

  it('范围控件读写往返：三种模式 → from/limit → 再反推模式', () => {
    expect(rangeSelectFromForm({ mode: 'all', count: null, start: null })).toEqual({})
    expect(rangeSelectFromForm({ mode: 'first', count: 5, start: null })).toEqual({ limit: 5 })
    expect(rangeSelectFromForm({ mode: 'last', count: 5, start: null })).toEqual({ from: 5 })
    expect(rangeSelectFromForm({ mode: 'range', count: 10, start: 4 })).toEqual({ from: 4, limit: 7 })
    expect(rangeFormFromSelect({ limit: 5 })).toEqual({ mode: 'first', count: 5, start: null })
    expect(rangeFormFromSelect({ from: 5 })).toEqual({ mode: 'last', count: 5, start: null })
    expect(rangeFormFromSelect({ from: 4, limit: 7 })).toEqual({ mode: 'range', count: 10, start: 4 })
    expect(rangeFormFromSelect(undefined)).toEqual({ mode: 'all', count: null, start: null })
  })

  it('范围控件合法性：第 M–N 项要求 M ≤ N，前/后 N 项要求 N ≥ 1', () => {
    expect(rangeFormValid({ mode: 'all', count: null, start: null })).toBe(true)
    expect(rangeFormValid({ mode: 'first', count: 3, start: null })).toBe(true)
    expect(rangeFormValid({ mode: 'first', count: 0, start: null })).toBe(false)
    expect(rangeFormValid({ mode: 'last', count: null, start: null })).toBe(false)
    expect(rangeFormValid({ mode: 'range', count: 10, start: 4 })).toBe(true)
    expect(rangeFormValid({ mode: 'range', count: 3, start: 4 })).toBe(false)
    expect(rangeFormValid({ mode: 'range', count: 10, start: null })).toBe(false)
    // 非法区间不产出任何位置键（不会把自相矛盾的范围发下去）
    expect(rangeSelectFromForm({ mode: 'range', count: 3, start: 4 })).toEqual({})
  })

  it('序号按枚举序列标注：范围过滤后不移位（{{item.index}} 的语义）', () => {
    const selected = selectWorkItems(
      [item('0001'), item('0002'), item('0003')],
      { only: 'missing' },
      undefined,
      c => c.label === '0001',
    )
    expect(selected.map(entry => [entry.label, entry.ordinal, entry.total])).toEqual([
      ['0002', 2, 3],
      ['0003', 3, 3],
    ])
    // 过滤后 toWorkItem 的显式 index 不得覆盖枚举序号
    expect(toWorkItem(selected[0]!, 1, 2).placeholders['item.index']).toBe('2')
    expect(toWorkItem(selected[0]!, 1, 2).placeholders['item.total']).toBe('3')
  })
})

describe('项占位符与工作项', () => {
  it('占位符表含 file/name/index/total', () => {
    expect(itemPlaceholders(item('第一卷/0001-开端', '正文/第一卷/0001-开端.txt'), 2, 5)).toEqual({
      'item.file': '正文/第一卷/0001-开端.txt',
      'item.name': '第一卷/0001-开端',
      'item.index': '2',
      'item.total': '5',
    })
  })

  it('无路径项的 file 回退为标签', () => {
    expect(itemPlaceholders(item('0001-开端'), 1, 1)['item.file']).toBe('0001-开端')
  })

  it('toWorkItem 补齐占位符并保留标签/路径', () => {
    const work = toWorkItem(item('0001', '正文/0001.txt'), 2, 5)
    expect(work).toEqual({
      label: '0001',
      path: '正文/0001.txt',
      placeholders: {
        'item.name': '0001',
        'item.file': '正文/0001.txt',
        'item.index': '2',
        'item.total': '5',
      },
    })
  })
})
