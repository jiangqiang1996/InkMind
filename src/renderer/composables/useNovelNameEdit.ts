// 书名内联编辑（EditorLayout 面包屑）：点击进入输入态，Enter/blur 提交，Esc 取消。
// 编辑态/草稿/IME 骨架由 useInlineNameEdit 承载（与列表卡片共用），本组合层只注入提交通道：
// 提交走 workspace store updateNovelMeta；IPC 失败时 store 已 toast，本地展示名不回滚（广播/重载会拉回真值）。
import { type Ref } from 'vue'
import { C } from '@shared/app-config'
import { useWorkspaceStore } from '../stores/workspace'
import { useInlineNameEdit } from './useInlineNameEdit'

export function useNovelNameEdit(novelId: Ref<string>, novelDisplayName: Ref<string>) {
  const workspaceStore = useWorkspaceStore()
  const untitledName = C().app.untitledNovelName

  const skeleton = useInlineNameEdit({
    current: () => novelDisplayName.value,
    placeholder: untitledName,
    commit: next => { void commitToStore(next) },
  })

  async function commitToStore(next: string): Promise<void> {
    // 空名合法：主进程回退占位名（与建书留空、列表卡片清空改名同口径）
    if (!next) {
      const ok = await workspaceStore.updateNovelMeta(novelId.value, { name: '' })
      if (ok) novelDisplayName.value = untitledName
      return
    }
    const ok = await workspaceStore.updateNovelMeta(novelId.value, { name: next })
    if (ok) novelDisplayName.value = next
  }

  return {
    NOVEL_NAME_MAX_LENGTH: C().validation.novelNameMaxLength,
    editingName: skeleton.editing,
    nameDraft: skeleton.draft,
    setNameInputRef: skeleton.setInputRef,
    startNameEdit: skeleton.start,
    cancelNameEdit: skeleton.cancel,
    commitNameEdit: skeleton.commit,
  }
}
