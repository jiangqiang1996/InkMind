// 文件树相对路径归一：主进程返回 finalPath 时优先消费，返回缺失时仅按同一词法规则兜底。
function normalizeWorkspaceRelativePath(value: string): string {
  const segments = value.replace(/\\/g, '/').split('/')
    .filter(segment => segment.length > 0 && segment !== '.')
  if (segments.some(segment => segment === '..')) return ''
  return segments.join('/')
}

export function movedWorkspacePath(
  sourcePath: string,
  targetDirPath: string,
  finalPath?: string,
): string {
  const authoritative = finalPath ? normalizeWorkspaceRelativePath(finalPath) : ''
  if (authoritative) return authoritative
  const source = normalizeWorkspaceRelativePath(sourcePath)
  const name = source.split('/').pop() ?? ''
  const dir = normalizeWorkspaceRelativePath(targetDirPath)
  return dir ? `${dir}/${name}` : name
}

/** 路径末段展示名（文件与目录同口径）：同时兼容 Windows 反斜杠分隔符——
 *  外部挂载文件、生成图片等来源的路径可能带 `\`，只按 `/` 切分会把整段路径当文件名展示 */
export function baseName(path: string): string {
  return path.split(/[\\/]/).pop() || path
}
