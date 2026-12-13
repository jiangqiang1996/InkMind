// 文档类型徽章：文件 → 徽章文案 + 分类色位。
// 「颜色即数据」的单一真源：目录树、标签条、编辑器徽标共用本表，禁止在组件里再写一份映射。
// 分类色位取 L4 分类色板（variables.scss --ink-cat-*），不等同于语义色（成功/警告/错误）。
import { C } from '@shared/app-config'
import type { EditorFileMode, FileTreeNodeData } from '@shared/types'

/** 分类色位（对应 global.scss 的 .ink-doc-badge--<kind>） */
type DocBadgeKind = 'txt' | 'md' | 'json' | 'mind' | 'tl' | 'rel' | 'script'

/** 文本模式 → 色位（.txt 正文 / .md 文档 / .json 数据） */
const MODE_KIND: Record<EditorFileMode, DocBadgeKind> = {
  txt: 'txt',
  markdown: 'md',
  json: 'json',
}

/** 大纲图格式 → 色位（.mind 导图 / .tl 时间轴 / .rel 角色关系图） */
const OUTLINE_KIND: Record<'mind' | 'timeline' | 'characterGraph' | 'screenplay', DocBadgeKind> = {
  mind: 'mind',
  timeline: 'tl',
  characterGraph: 'rel',
  screenplay: 'script',
}

interface DocBadge {
  kind: DocBadgeKind
  /** 徽章文案（大纲格式取扩展名大写；文本模式取 editor.modeLabels） */
  label: string
}

/** 取节点的文档类型徽章；目录或未登记类型的文件返回 null（不渲染徽章） */
export function docBadgeOf(node: Pick<FileTreeNodeData, 'fileType' | 'outlineKind'>): DocBadge | null {
  const outlineKind = node.outlineKind
  // outlineKind 类型含 markdown（大纲三格式之一），但它走 .md 的文本模式色位，不属图格式
  if (outlineKind === 'screenplay') return { kind: 'script', label: '剧' }
  if (outlineKind === 'mind' || outlineKind === 'timeline' || outlineKind === 'characterGraph') {
    return { kind: OUTLINE_KIND[outlineKind], label: C().outlineFormats[outlineKind].ext.replace(/^\./, '').toUpperCase() }
  }
  if (node.fileType) {
    const label = (C().editor.modeLabels as Record<EditorFileMode, string>)[node.fileType]
    return { kind: MODE_KIND[node.fileType], label }
  }
  return null
}

/** 徽章类名（颜色随分类色位） */
export function docBadgeClass(kind: DocBadgeKind): string {
  return `ink-doc-badge ink-doc-badge--${kind}`
}
