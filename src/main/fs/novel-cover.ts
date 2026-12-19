// 小说封面取片（列表卡片封面位专用）：在「设计/封面设计」下挑一张图片作为封面。
// 取舍：封面目录是普通作品目录（作者可手放任意图片），故取「最新一张」（mtime 降序、同刻按文件名降序），
// 与 imageGeneration 的产物命名（封面-<timestamp>.png）自然一致；目录缺失/无图片 = 没有封面（返回 null），
// 由调用方回落占位图。本模块无路径入参——调用方给的是已过小说目录围栏校验的目录。
import { readdir, lstat, stat } from 'node:fs/promises'
import { extname, join } from 'node:path'
import { C } from '../../shared/app-config.js'
import { assertCanonicalWorkspacePath } from './workspace-path-guard.js'

interface NovelCover {
  /** 文件名（不含目录） */
  fileName: string
  /** 绝对路径（仅主进程内部使用，不下发渲染层） */
  absPath: string
  /** 扩展名判定的媒体类型（真源 constants.imageGeneration.mediaTypes；本模块已按白名单校验，故非空） */
  mediaType: string
  sizeBytes: number
  mtimeMs: number
}

/** 允许的封面扩展名 → 媒体类型（含点小写）：真源 constants.imageGeneration.mediaTypes，
 *  另把 .jpeg 归一为 .jpg（同一媒体类型的两写，白名单与查询口径必须一致） */
function coverMediaTypes(): Map<string, string> {
  const map = new Map<string, string>()
  for (const [mediaType, ext] of Object.entries(C().imageGeneration.mediaTypes)) {
    map.set(ext.toLowerCase(), mediaType)
    if (ext.toLowerCase() === '.jpg') map.set('.jpeg', mediaType)
  }
  return map
}

/** 取该小说最新一张封面图；目录缺失、无图片、读取异常一律返回 null（调用方回落占位图） */
export async function findNovelCover(novelPath: string): Promise<NovelCover | null> {
  // 封面目录必须经与工作区写入/读取同一把 canonical 围栏：目录被替换为指向工作空间外或
  // .inkmind 的 junction/symlink 时 readdir 会跟随并泄漏外部图片文件名与内容。
  let dir: string
  try {
    dir = assertCanonicalWorkspacePath(novelPath, C().imageGeneration.outputDir, { kind: 'directory', blockConfig: true }).absPath
  } catch {
    return null
  }
  const mediaTypes = coverMediaTypes()
  let entries: string[]
  try {
    entries = await readdir(dir)
  } catch {
    return null
  }
  const candidates: NovelCover[] = []
  for (const fileName of entries) {
    const mediaType = mediaTypes.get(extname(fileName).toLowerCase())
    if (!mediaType) continue
    const absPath = join(dir, fileName)
    try {
      // 先拒符号链接，再过 canonical 真实路径围栏（防目录/文件在枚举后被换成链接），
      // 再 stat 取普通文件信息
      const linkInfo = await lstat(absPath)
      if (linkInfo.isSymbolicLink()) continue
      const checked = assertCanonicalWorkspacePath(novelPath, absPath, { kind: 'file', blockConfig: true })
      const info = await stat(checked.absPath)
      // 只认普通文件：目录不进候选
      if (!info.isFile()) continue
      candidates.push({ fileName, absPath: checked.absPath, mediaType, sizeBytes: info.size, mtimeMs: info.mtimeMs })
    } catch {
      continue
    }
  }
  if (!candidates.length) return null
  candidates.sort((a, b) => (b.mtimeMs - a.mtimeMs) || b.fileName.localeCompare(a.fileName))
  return candidates[0]
}
