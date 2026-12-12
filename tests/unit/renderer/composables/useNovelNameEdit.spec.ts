// @vitest-environment jsdom
/**
 * useNovelNameEdit 单元测试（jsdom：setNameInputRef 依赖 HTMLInputElement 判定，聚焦/全选需真实输入框）
 * 覆盖契约：进入编辑态时占位名清空、真实书名预填并在 nextTick 后聚焦全选、
 * 取消不提交、提交守卫（未编辑/空白/与现值相同均不提交）、提交成功以 trim 值回写显示名、
 * IPC 失败不回写显示名、setNameInputRef 对非输入元素置空（后续进入编辑态不聚焦）。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { nextTick, ref } from 'vue'
import { C } from '@shared/app-config'

const updateNovelMetaMock = vi.hoisted(() => vi.fn())
// workspace store 依赖 discrete（import 即挂载 naive-ui DOM 容器）：整体替换为最小桩，断言锚定 hoisted mock
vi.mock('@/renderer/stores/workspace', () => ({
  useWorkspaceStore: () => ({ updateNovelMeta: updateNovelMetaMock }),
}))

import { useNovelNameEdit } from '@/renderer/composables/useNovelNameEdit'

const NOVEL_ID = 'novel-1'

/** 挂载书名编辑组合式函数：novelId/显示名为外部传入的 ref（调用方持有） */
function setup(displayName: string) {
  const novelId = ref(NOVEL_ID)
  const novelDisplayName = ref(displayName)
  const edit = useNovelNameEdit(novelId, novelDisplayName)
  return { novelDisplayName, ...edit }
}

/** 真实输入框并挂入文档：jsdom 仅对文档内元素生效 focus() */
function mountInput(value: string): HTMLInputElement {
  const input = document.createElement('input')
  input.value = value
  document.body.appendChild(input)
  return input
}

describe('useNovelNameEdit', () => {
  beforeEach(() => {
    updateNovelMetaMock.mockReset()
    updateNovelMetaMock.mockResolvedValue(true)
  })

  afterEach(() => {
    document.body.innerHTML = ''
  })

  it('初始态：未编辑、草稿为空、暴露模板 maxlength 常量', () => {
    const { editingName, nameDraft, NOVEL_NAME_MAX_LENGTH } = setup('夜航船')

    expect(editingName.value).toBe(false)
    expect(nameDraft.value).toBe('')
    expect(NOVEL_NAME_MAX_LENGTH).toBe(C().validation.novelNameMaxLength)
  })

  it('startNameEdit：显示名为未命名占位 → 草稿清空（不把占位名当书名编辑）', () => {
    const { startNameEdit, editingName, nameDraft } = setup(C().app.untitledNovelName)

    startNameEdit()

    expect(editingName.value).toBe(true)
    expect(nameDraft.value).toBe('')
  })

  it('startNameEdit：真实书名预填，并在 nextTick 后聚焦且全选输入框内容', async () => {
    const { startNameEdit, editingName, nameDraft, setNameInputRef } = setup('夜航船')
    const input = mountInput('夜航船')
    setNameInputRef(input)

    startNameEdit()
    expect(nameDraft.value).toBe('夜航船')
    expect(editingName.value).toBe(true)

    await nextTick()
    expect(document.activeElement).toBe(input)
    expect(input.selectionStart).toBe(0)
    expect(input.selectionEnd).toBe(input.value.length)
  })

  it('setNameInputRef：非输入元素（普通元素/字符串）置空，进入编辑态不聚焦任何元素', async () => {
    const { startNameEdit, setNameInputRef } = setup('夜航船')
    const div = document.createElement('div')
    document.body.appendChild(div)

    setNameInputRef(div)
    setNameInputRef('不是元素')
    startNameEdit()

    await nextTick()
    expect(document.activeElement).not.toBe(div)
    expect(document.activeElement).toBe(document.body)
  })

  it('cancelNameEdit：退出编辑态且不提交草稿', () => {
    const { startNameEdit, cancelNameEdit, editingName, nameDraft, novelDisplayName } = setup('夜航船')
    startNameEdit()
    nameDraft.value = '改了一半'

    cancelNameEdit()

    expect(editingName.value).toBe(false)
    expect(novelDisplayName.value).toBe('夜航船')
    expect(updateNovelMetaMock).not.toHaveBeenCalled()
  })

  it('commitNameEdit：未处于编辑态时直接返回（不提交）', async () => {
    const { commitNameEdit, editingName, novelDisplayName } = setup('夜航船')

    await commitNameEdit()

    expect(updateNovelMetaMock).not.toHaveBeenCalled()
    expect(editingName.value).toBe(false)
    expect(novelDisplayName.value).toBe('夜航船')
  })

  it('commitNameEdit：与现值相同 → 退出编辑态但不提交', async () => {
    const { startNameEdit, commitNameEdit, editingName, nameDraft } = setup('夜航船')

    startNameEdit()
    nameDraft.value = '夜航船'
    await commitNameEdit()
    expect(updateNovelMetaMock).not.toHaveBeenCalled()
    expect(editingName.value).toBe(false)
  })

  it('commitNameEdit：空白草稿 = 回退占位名（与建书留空同语义）', async () => {
    const { startNameEdit, commitNameEdit, editingName, nameDraft, novelDisplayName } = setup('夜航船')

    startNameEdit()
    nameDraft.value = '   '
    await commitNameEdit()

    expect(updateNovelMetaMock).toHaveBeenCalledWith(NOVEL_ID, { name: '' })
    expect(novelDisplayName.value).toBe(C().app.untitledNovelName)
    expect(editingName.value).toBe(false)
  })

  it('commitNameEdit：以 trim 值提交并回写显示名', async () => {
    const { startNameEdit, commitNameEdit, editingName, nameDraft, novelDisplayName } = setup('夜航船')
    startNameEdit()
    nameDraft.value = '  新书名  '

    await commitNameEdit()

    expect(updateNovelMetaMock).toHaveBeenCalledWith(NOVEL_ID, { name: '新书名' })
    expect(novelDisplayName.value).toBe('新书名')
    expect(editingName.value).toBe(false)
  })

  it('commitNameEdit：IPC 失败（store 返回 false）→ 显示名保持原值', async () => {
    updateNovelMetaMock.mockResolvedValue(false)
    const { startNameEdit, commitNameEdit, editingName, nameDraft, novelDisplayName } = setup('夜航船')
    startNameEdit()
    nameDraft.value = '新书名'

    await commitNameEdit()

    expect(novelDisplayName.value).toBe('夜航船')
    expect(editingName.value).toBe(false)
    expect(nameDraft.value).toBe('新书名')
  })
})
