// 一次质量修复指令（Pipeline 2.0）
//
// 只处理硬门禁缺陷；整个单元最多一次修复。
// 不在宿主改写内容：这里只装配可执行的修复指令，落盘仍由模型经工具完成。

import type { PipelineDefect } from '../../shared/types/pipeline.js'
import { isBodyPath } from '../../shared/body-format.js'
import { C } from '../../shared/app-config.js'

export interface RepairFileSnapshot {
  path: string
  exists: boolean
  content?: string
}

function fileSection(file: RepairFileSnapshot): string {
  if (file.path.endsWith('/')) {
    return `【目标目录】\n${file.path}\n当前目录没有合格产物：请在目录内创建合格文件，不得把目录路径当作文件写入。`
  }
  if (!file.exists) {
    return `【目标文件】\n${file.path}\n当前不存在：必须先在修复回合创建该文件。`
  }
  const content = file.content ?? ''
  const previewMax = C().pipeline.filePreviewMaxChars
  const preview = content.length > previewMax
    ? `${content.slice(0, previewMax)}\n…（内容过长已截断，修复前请先用 read 读取完整文件）`
    : content
  return `【目标文件】\n${file.path}\n-----\n${preview}\n-----`
}

function defectLine(defect: PipelineDefect, index: number): string {
  const file = defect.path ? ` 文件：${defect.path}` : ''
  const position = defect.line === undefined ? '（无行号）' : `第 ${defect.line} 行`
  const excerpt = defect.excerpt ? `｜原文：${defect.excerpt}` : ''
  return `${index + 1}.${file} ${position}｜${defect.subject}${excerpt} → ${defect.suggestion}`
}

function isStructuralBodyDefect(defect: PipelineDefect, bodyFiles: readonly RepairFileSnapshot[]): boolean {
  const path = defect.path ?? (bodyFiles.length === 1 ? bodyFiles[0]!.path : undefined)
  if (!path || !isBodyPath(path)) return false
  if (defect.subject === 'missing' || defect.subject === 'blank-line-in-body' || defect.subject === 'body-canonical-line-ending') return true
  return defect.subject === 'body-canonical' && (defect.line ?? 1) <= 2
}

/** 修复方式提示：按文件区分正文章节事务与普通文件 write/edit；目录与结构缺陷走各自正确车道。 */
function toolHint(files: readonly RepairFileSnapshot[], defects: readonly PipelineDefect[]): string {
  const bodyFiles = files.filter(file => isBodyPath(file.path))
  const ordinaryFiles = files.filter(file => !isBodyPath(file.path))
  const ordinaryDirectories = ordinaryFiles.filter(file => file.path.endsWith('/'))
  const ordinaryDocuments = ordinaryFiles.filter(file => !file.path.endsWith('/'))
  const lines = ['【修复方式】']
  if (bodyFiles.length > 0) {
    lines.push(`- 正文文件（${bodyFiles.map(file => file.path).join('、')}）：先用 read 读取确认当前内容；`)
    if (defects.some(defect => isStructuralBodyDefect(defect, bodyFiles))) {
      lines.push('  标题行、第 2 行空行、段落空行布局或 LF/尾随换行等结构缺陷直接用 chapter_write 整章重写；')
    } else {
      lines.push('  按缺陷行号用 chapter_patch 定向修补（行号 1 基、必须是段落行）；')
      lines.push('  缺陷过多或整段需要重写时用 chapter_write 整章重写；')
    }
  }
  if (ordinaryDirectories.length > 0) {
    lines.push(`- 目录产物（${ordinaryDirectories.map(file => file.path).join('、')}）：在目录内创建合格文件，再用 write/edit 写改具体文件；`)
  }
  if (ordinaryDocuments.length > 0 || (bodyFiles.length === 0 && ordinaryDirectories.length === 0)) {
    lines.push(`- ${ordinaryDocuments.length > 0 ? `普通文件（${ordinaryDocuments.map(file => file.path).join('、')}）` : '目标文件'}：先用 read 读取确认当前内容；`)
    lines.push('  用 write 覆盖或 edit 定向修补；')
  }
  lines.push('- 修复后必须重新落盘，不能只在回复里声称已修复。')
  return lines.join('\n')
}

/**
 * 装配唯一一次质量修复指令。
 * 目标为已展开占位符的单元指令；缺陷来自硬门禁；文件为当前磁盘快照。
 */
export function buildRepairInstruction(options: {
  goal: string
  defects: readonly PipelineDefect[]
  files: readonly RepairFileSnapshot[]
}): string {
  const { goal, defects, files } = options
  return [
    goal,
    '【本次修复的硬性缺陷】',
    ...defects.map(defectLine),
    toolHint(files, defects),
    '【修复要求】',
    '- 只修缺陷清单指出的位置；其余情节、设定、人物关系、称呼、时间线与章节结构保持不变。',
    '- 逐条处理，处理完在回复末尾列出已修复的缺陷序号。',
    ...files.map(fileSection),
  ].join('\n\n')
}
