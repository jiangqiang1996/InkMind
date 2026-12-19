// 版本仓库的纯路径/差异口径（不依赖 isomorphic-git 的静态求值）。
//
// 这些判定在编辑器保存分流、IPC 入参校验与 AI 写入回归里高频使用，而它们只需要正则与
// diff 库；把纯函数留在 version-repository 里会让所有调用方（入口 chunk 可达）为一次路径
// 校验静态加载 isomorphic-git（实测模块求值数秒）。本模块是这些口径的唯一实现，
// version-repository 继续再导出，既有内部引用与测试口径不变。
import { diffLines } from 'diff'
import { C, compiledRegex } from '../../shared/app-config.js'
import { isSafeRelativePath } from '../../shared/rel-path.js'

export function requireVersionId(value: unknown): string {
  if (typeof value !== 'string' || !compiledRegex(C().validation.versionIdPattern).test(value)) throw new Error('版本标识无效')
  return value
}

export function requireVersionPath(value: unknown): string {
  if (typeof value !== 'string' || value.length > C().validation.versionPathMaxLength) throw new Error('版本文件路径无效')
  const specificMessage = '版本历史仅支持工作区内的正文、剧本、Markdown 与 JSON 档案文本'
  // 控制字符/隐藏段/扩展名属「档案文本域」违规：即使 isSafeRelativePath 以词法守卫拒绝，
  // 也保留精确原因文案（而非笼统的版本文件路径无效）。
  const hasControl = /[\u0000-\u001f\u007f]/.test(value)
  const lexicalControlViolation = hasControl
    && !value.startsWith('/') && !value.startsWith('\\') && !/^[A-Za-z]:[\\/]/.test(value)
    && !value.split(/[\\/]/).includes('..')
  if (lexicalControlViolation) throw new Error(specificMessage)
  const safePath = isSafeRelativePath(value)
  if (!safePath) throw new Error('版本文件路径无效')
  const path = value.replace(/\\/g, '/')
  if (path.split('/').some(part => part.startsWith('.')) || !compiledRegex(C().validation.versionRepositoryExtensions).test(path)) {
    throw new Error(specificMessage)
  }
  return path
}

/** 判定路径是否属版本仓库管辖（requireVersionPath 同口径的布尔形态）： */
export function isVersionRepoPath(value: unknown): boolean {
  try { requireVersionPath(value); return true } catch { return false }
}

export function lineChanges(before: string, after: string): { addedLines: number; removedLines: number } {
  let addedLines = 0
  let removedLines = 0
  for (const part of diffLines(before, after)) {
    if (part.added) addedLines += part.count
    if (part.removed) removedLines += part.count
  }
  return { addedLines, removedLines }
}
