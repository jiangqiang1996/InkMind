// 新建条目对话框的纯派生（目标位置文案 / 命名示例）：从父目录推出弹窗要显示什么，组件只做绑定。
//
// 抽成纯函数的理由：组件层无单测基建（单测环境无 jsdom / 无 @vue/test-utils），渲染层逻辑的可测
// 口径就是「纯函数 + 单测」。这两条派生各自含目录分支（正文 / 角色设计域 / 大纲域 / 通用），留在
// 组件里就只能靠 e2e 间接覆盖——分支一改，回归要等整套 e2e 才暴露。
//
// 文案真源 = defaults/constants.json ui.createEntry（工作空间覆盖层可改）；C() 一律在函数体内
// 惰性读取（禁止模块顶层消费）。
import { C } from '@shared/app-config'
import { isCharacterDesignDir, isOutlineFormatDir, isScreenplayBodyDir } from '@shared/outline-formats'

/** 父目录首段（根/空 → 空串；反斜杠归一为正斜杠） */
function firstSegment(relPath: string): string {
  return relPath.replace(/\\/g, '/').split('/').find(segment => segment !== '' && segment !== '.') ?? ''
}

/** 目标位置文案：根目录显示小说根目录，其余显示父目录路径（末尾补 /） */
export function createEntryPositionText(parentPath: string): string {
  const path = parentPath.replace(/\\/g, '/').replace(/\/+$/, '')
  if (!path || path === '.') return C().ui.createEntry.rootPositionLabel
  return `${path}/`
}

/** 文件名命名示例：按父目录 + 作品类型给贴合场景的示例（章节名 / 集名 / 角色名 / 大纲名 / 通用文件名）。
 *  小说与剧本顶层同用 正文/：按 projectKind 区分（缺省按小说章节示例）。 */
export function createEntryNamePlaceholder(parentPath: string, projectKind?: 'novel' | 'screenplay' | null): string {
  const ui = C().ui.createEntry
  const path = parentPath.replace(/\\/g, '/')
  const isScreenplay = projectKind === 'screenplay'
  if (firstSegment(path) === C().dirNames.mainText) {
    return isScreenplay ? ui.namePlaceholderScript : ui.namePlaceholderBody
  }
  if (isScreenplay && isScreenplayBodyDir(path)) return ui.namePlaceholderScript
  if (isCharacterDesignDir(path)) return ui.namePlaceholderCharacter
  if (isOutlineFormatDir(path)) return ui.namePlaceholderOutline
  return ui.namePlaceholderDefault
}
