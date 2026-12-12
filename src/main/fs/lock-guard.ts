// 文件锁定执法（磁盘侧唯一裁决面）：
//
// 锁定台账落 `<小说>/.inkmind/status.json`（StatusStore），锁定语义为「只读」：
// - 文件条目锁定 = 该文件禁止写入、改名、移动、删除；
// - 目录条目锁定 = 目录及其全部后代禁止写入、新建、改名、移动、删除（继承语义）；
// - 目录子树的删除/移动另外要求子树内不存在任何已锁定条目（否则一次目录操作会连带
//   带走被锁定的子孙）。
//
// 所有落盘入口（人类保存、AI 直写车道、章节事务、导入搬运、条目增删改移）都在这里
// 取同一份判定与同一组中文文案；提示文案真源 defaults/constants.json 的 uiMessages。
import { C } from '../../shared/app-config.js'
import { StatusStore } from './status-store.js'

type LockAction = 'write' | 'create' | 'delete' | 'move' | 'paste'

/** 动作 → 拒绝文案（null = 允许）。路径使用 POSIX 相对路径（与台账键同口径）。 */
export async function lockViolation(cwd: string, relPath: string, action: LockAction): Promise<string | null> {
  const store = await StatusStore.loadForRead(cwd)
  const messages = C().uiMessages
  const source = store.lockSourceOf(relPath)
  switch (action) {
    case 'write':
      if (source === 'self') return messages.entryLocked
      if (source === 'ancestor') return messages.entryLockedByDirectory
      return null
    case 'create':
      // 新建只受父级约束：目标尚不存在，自身条目不可能命中。
      if (source === 'self' || source === 'ancestor') return messages.entryCreateInLockedDirectory
      return null
    case 'delete':
      if (source === 'self') return messages.entryDeleteLocked
      if (source === 'ancestor') return messages.entryDeleteLockedByDirectory
      if (store.hasLockedUnder(relPath)) return messages.entryDeleteContainsLocked
      return null
    case 'move':
      if (source === 'self') return messages.entryMoveLocked
      if (source === 'ancestor') return messages.entryLockedByDirectory
      if (store.hasLockedUnder(relPath)) return messages.entryMoveContainsLocked
      return null
    case 'paste':
      if (source === 'self' || source === 'ancestor') return messages.entryPasteLocked
      return null
  }
}

