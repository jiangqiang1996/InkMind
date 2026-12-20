import { describe, expect, it } from 'vitest'
import { useLocalHistory } from '../../../../src/renderer/composables/useLocalHistory'

describe('useLocalHistory 撤销重做本地栈', () => {
  it('初始无可撤销/无可重做', () => {
    const history = useLocalHistory('A', 10)
    expect(history.canUndo.value).toBe(false)
    expect(history.canRedo.value).toBe(false)
    expect(history.undo()).toBeNull()
    expect(history.redo()).toBeNull()
  })

  it('record 后 undo 回到上一状态、redo 前进', () => {
    const history = useLocalHistory('A', 10)
    history.record('B')
    history.record('C')
    expect(history.canUndo.value).toBe(true)
    expect(history.undo()).toBe('B')
    expect(history.undo()).toBe('A')
    expect(history.canUndo.value).toBe(false)
    expect(history.canRedo.value).toBe(true)
    expect(history.redo()).toBe('B')
    expect(history.redo()).toBe('C')
    expect(history.canRedo.value).toBe(false)
  })

  it('相同快照不重复入栈', () => {
    const history = useLocalHistory('A', 10)
    history.record('A')
    expect(history.canUndo.value).toBe(false)
  })

  it('record 后清空重做栈（分支切换）', () => {
    const history = useLocalHistory('A', 10)
    history.record('B')
    history.undo()
    expect(history.canRedo.value).toBe(true)
    history.record('C')
    expect(history.canRedo.value).toBe(false)
  })

  it('超过上限丢弃最旧快照', () => {
    const history = useLocalHistory('0', 3)
    for (const value of ['1', '2', '3', '4']) history.record(value)
    // 仅保留最近 3 步：undo 三次到底，再 undo 返回 null
    expect(history.undo()).toBe('3')
    expect(history.undo()).toBe('2')
    expect(history.undo()).toBe('1')
    expect(history.undo()).toBeNull()
  })

  it('reset 清空历史并把当前状态设为给定值', () => {
    const history = useLocalHistory('A', 10)
    history.record('B')
    history.reset('Z')
    expect(history.canUndo.value).toBe(false)
    expect(history.canRedo.value).toBe(false)
    history.record('Y')
    expect(history.undo()).toBe('Z')
  })

  it('amend 原地更新当前快照：连续输入只占一个撤销步，undo/redo 保留完整终态', () => {
    const history = useLocalHistory('原文', 10)
    history.record('A')
    history.amend('AB')
    history.amend('ABC')
    expect(history.undo()).toBe('原文')
    expect(history.redo()).toBe('ABC')
    expect(history.canRedo.value).toBe(false)
  })
})
