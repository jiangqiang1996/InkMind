// 文件名形态工具（单一真源）：扩展名提取与去扩展名。
//
// 使用方：章号解析（`shared/chapter-title.ts`）、章纲↔正文同构映射（`shared/writing-context.ts`）、
// 大纲格式判定（`shared/outline-formats.ts`）与角色关系图文件判定（`shared/character-graph-format.ts`）。
// 口径：扩展名含点、小写；隐藏文件（点在第 0 位，如 `.env`）不视为带扩展名——
// 这些调用点都在按「有名字的主干 + 扩展名」判定产物类型，隐藏文件不属于任何产物形态。

/** 扩展名（含点、小写）；无扩展名或隐藏文件返回空串 */
export function fileExtension(fileName: string): string {
  const dot = fileName.lastIndexOf('.')
  return dot <= 0 ? '' : fileName.slice(dot).toLowerCase()
}

/** 去掉末段扩展名（无扩展名或隐藏文件原样返回） */
export function stripFileExtension(fileName: string): string {
  const dot = fileName.lastIndexOf('.')
  return dot <= 0 ? fileName : fileName.slice(0, dot)
}
