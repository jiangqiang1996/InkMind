/**
 * 内联改名骨架单测（src/renderer/composables/useInlineNameEdit.ts）
 * 契约：Enter 提交（preventDefault + trim 后走 commit 回调）、Esc 取消编辑态、
 * IME 合成期两键都让位（不 preventDefault、不提交/不取消）；start 的占位名转空串草稿。
 */
import { describe, it, expect, vi } from 'vitest'
import { useInlineNameEdit } from '@/renderer/composables/useInlineNameEdit'

function fakeKey(options: { isComposing?: boolean } = {}): KeyboardEvent {
  return { isComposing: options.isComposing ?? false, preventDefault: vi.fn() } as unknown as KeyboardEvent
}

function harness(options: { current?: string; placeholder?: string; commit?: (next: string) => void } = {}) {
  const committed: string[] = []
  const edit = useInlineNameEdit({
    current: () => options.current ?? '旧名',
    ...(options.placeholder !== undefined ? { placeholder: options.placeholder } : {}),
    commit: next => {
      committed.push(next)
      options.commit?.(next)
    },
  })
  return { edit, committed }
}

describe('useInlineNameEdit 键盘处理', () => {
  it('Enter（非 IME）：preventDefault 并按草稿提交', () => {
    const { edit, committed } = harness()
    edit.start()
    edit.draft.value = '  新名  '
    const event = fakeKey()
    edit.handleEnter(event)
    expect(event.preventDefault).toHaveBeenCalled()
    expect(committed).toEqual(['新名'])
    expect(edit.editing.value).toBe(false)
  })

  it('Enter（IME 合成期）：候选词上屏让位，不 preventDefault、不提交', () => {
    const { edit, committed } = harness()
    edit.start()
    edit.draft.value = '拼音'
    const event = fakeKey({ isComposing: true })
    edit.handleEnter(event)
    expect(event.preventDefault).not.toHaveBeenCalled()
    expect(committed).toEqual([])
    expect(edit.editing.value).toBe(true)
  })

  it('Esc（非 IME）：preventDefault 并取消编辑态（草稿不提交）', () => {
    const { edit, committed } = harness()
    edit.start()
    edit.draft.value = '改动'
    const event = fakeKey()
    edit.handleEscape(event)
    expect(event.preventDefault).toHaveBeenCalled()
    expect(edit.editing.value).toBe(false)
    expect(committed).toEqual([])
  })

  it('Esc（IME 合成期）：只取消候选，编辑态保持', () => {
    const { edit, committed } = harness()
    edit.start()
    const event = fakeKey({ isComposing: true })
    edit.handleEscape(event)
    expect(event.preventDefault).not.toHaveBeenCalled()
    expect(edit.editing.value).toBe(true)
    expect(committed).toEqual([])
  })

  it('start：占位值转空串草稿（书名场景占位名不进输入框）', () => {
    const { edit } = harness({ current: '未命名小说', placeholder: '未命名小说' })
    edit.start()
    expect(edit.draft.value).toBe('')
    expect(edit.editing.value).toBe(true)
  })
})
