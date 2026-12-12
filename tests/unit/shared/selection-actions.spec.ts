/**
 * 选区快捷操作配置（selection-actions）单元测试。
 *
 * 覆盖：归一化（非法项过滤/去重/上限/空回退默认）、提示词实例化。
 */
import { describe, expect, it } from 'vitest'
import { C, setAppConstants } from '../../../src/shared/app-config'
import {
  builtinPolishRewriteAction,
  defaultSelectionActions,
  normalizeSelectionActions,
  normalizeSelectionAction,
  instantiatePrompt,
} from '../../../src/shared/selection-actions'

describe('normalizeSelectionAction', () => {
  it('合法配置归一化：label 截断 12 字，prompt 截断 4000（占位符须在截断范围内）', () => {
    const action = normalizeSelectionAction({
      id: 'x', label: '一个很长很长很长很长很长很长很长很长很长很长很长很长的名字',
      // 新契约：先截断至 4000 再校验占位符，故占位符须位于前 4000 字内才合法
      prompt: `{selection}\n\n${'字'.repeat(5000)}`,
    }, 0)
    expect(action?.label.length).toBe(12)
    expect(action?.prompt.length).toBe(4000)
  })

  it('占位符被 4000 截断切掉时判非法（先截断再校验）', () => {
    const action = normalizeSelectionAction({
      id: 'x', label: '改写',
      prompt: `前缀${'字'.repeat(5000)}\n\n{selection}`,
    }, 0)
    expect(action).toBeNull()
  })

  it('缺少 {selection} 占位符判非法', () => {
    expect(normalizeSelectionAction({ id: 'x', label: '改写', prompt: '没有占位符' }, 0)).toBeNull()
  })

  it('空 label / 空 prompt 判非法', () => {
    expect(normalizeSelectionAction({ id: 'x', label: '', prompt: '{selection}' }, 0)).toBeNull()
    expect(normalizeSelectionAction({ id: 'x', label: '名', prompt: '' }, 0)).toBeNull()
  })

  it('非对象输入判非法；缺 id 时按索引补', () => {
    expect(normalizeSelectionAction(null, 0)).toBeNull()
    expect(normalizeSelectionAction('字符串', 0)).toBeNull()
    const action = normalizeSelectionAction({ label: '名', prompt: '{selection}' }, 3)
    expect(action?.id).toBe('action-3')
  })

  it('非字符串 label / prompt 归一为空串并判非法', () => {
    expect(normalizeSelectionAction({ id: 'x', label: 42, prompt: '{selection}' }, 0)).toBeNull()
    expect(normalizeSelectionAction({ id: 'x', label: '缩句', prompt: 42 }, 0)).toBeNull()
  })
})

describe('normalizeSelectionActions', () => {
  it('非数组输入回退默认配置', () => {
    expect(normalizeSelectionActions(undefined)).toEqual(defaultSelectionActions())
    expect(normalizeSelectionActions('oops')).toEqual(defaultSelectionActions())
  })

  it('过滤非法项并去重 id', () => {
    const result = normalizeSelectionActions([
      { id: 'a', label: '改写', prompt: '{selection}' },
      { id: 'a', label: '重复id', prompt: '{selection}' },
      { id: 'b', label: '非法', prompt: 'no-placeholder' },
      { id: 'c', label: '缩句', prompt: '精简：{selection}' },
    ])
    expect(result.map(a => a.id)).toEqual(['a', 'c'])
  })

  it('上限 12 项', () => {
    const many = Array.from({ length: 20 }, (_, i) => ({ id: `a${i}`, label: `名${i}`, prompt: '{selection}' }))
    expect(normalizeSelectionActions(many)).toHaveLength(12)
  })

  it('全部非法时回退默认', () => {
    expect(normalizeSelectionActions([{ label: '坏', prompt: '坏' }])).toEqual(defaultSelectionActions())
  })
})

describe('instantiatePrompt', () => {
  it('替换所有 {selection} 占位符', () => {
    expect(instantiatePrompt('改写：{selection}，注意保持 {selection} 原意', '选中文字')).toBe(
      '改写：选中文字，注意保持 选中文字 原意',
    )
  })

  it('无占位符时原样返回', () => {
    expect(instantiatePrompt('没有占位符', '选中文')).toBe('没有占位符')
  })
})

describe('defaultSelectionActions', () => {
  it('默认配置全部合法（含 {selection}）', () => {
    for (const action of defaultSelectionActions()) {
      expect(action.prompt).toContain('{selection}')
      expect(action.label.length).toBeGreaterThan(0)
    }
  })

  it('内置润色动作惰性取自常量且带选区占位符', () => {
    const action = builtinPolishRewriteAction()
    expect(action.label.length).toBeGreaterThan(0)
    expect(action.prompt).toContain('{selection}')
    // 每次返回冻结副本：调用方原地改写不得污染下一次读取
    expect(Object.isFrozen(action)).toBe(true)
  })

  it('常量快照替换后默认动作跟着更新（缓存按快照身份失效）', () => {
    const original = C()
    const overridden = structuredClone(original)
    overridden.selectionActions.defaultActions = [
      { id: 'only', label: '仅此一项', prompt: '处理 {selection}' },
    ]
    setAppConstants(overridden)
    try {
      expect(defaultSelectionActions()).toEqual([{ id: 'only', label: '仅此一项', prompt: '处理 {selection}' }])
    } finally {
      setAppConstants(original)
    }
    expect(defaultSelectionActions().length).toBeGreaterThan(1)
  })
})
