// 全局会话（cwd=工作空间根）写/提案路径的小说归属解析：`<novelDir>/...` 形态的相对路径
// 剥离首段小说目录后归入该书的小说域口径（版本历史 cwd、档案闸门 cwd 均取小说绝对目录）。
// 小说域会话（sessionNovelId 为真实小说 id）路径本就小说相对，解析恒返回 null 由调用方原样使用。
import { isAbsolute } from 'node:path'
import { resolveNovelByDirName } from '../fs/novel-ops.js'
import { getAppConfigPath } from '../fs/workspace-init.js'
import { topLevelDirectoryBaseNames } from '../../shared/design-catalog.js'
import { normalizePathSegmentForCompare } from '../../shared/rel-path.js'

interface ResolvedNovelTarget {
  /** 小说工作空间绝对目录（版本历史/档案仓储的 cwd 口径） */
  cwd: string
  /** 剥离小说目录首段后的小说相对路径（posix 段拼接） */
  relPath: string
  novelId: string
}

/** 小说产物顶级目录名（设计/伏笔/大纲/正文/资料库…）：列表页会话把这些路径写到工作空间根
 *  就是「书外落盘」——路径必须以 `<小说目录>/` 开头。临时目录与未知自建目录不在其列。
 *  比较按文件系统身份归一：`正文.`/`正文 ` 在 Win32 会落到 `正文`，不能因拼写变体漏判。 */
export function novelProductPathRoot(relPath: string): string | null {
  const first = relPath.replace(/\\/g, '/').split('/').filter(segment => segment.length > 0 && segment !== '.')[0]
  if (!first) return null
  const key = normalizePathSegmentForCompare(first)
  for (const root of topLevelDirectoryBaseNames()) {
    if (normalizePathSegmentForCompare(root) === key) return root
  }
  return null
}

/** 小说归属解析：sessionNovelId 存在（小说域会话）返回 null；否则取 relPath 首段按目录名命中
 *  小说记录时返回小说域三元组，未命中（首段非小说目录/形态非法/记录缺失）返回 null */
export async function resolveNovelTarget(
  cwd: string,
  relPath: string,
  sessionNovelId: string | null | undefined,
): Promise<ResolvedNovelTarget | null> {
  if (sessionNovelId) return null
  if (typeof relPath !== 'string' || relPath.includes('\0') || isAbsolute(relPath)) return null
  // win/posix 分隔符同收口：空段与 '.' 段折叠，'..' 段越界语义由调用方守卫承接（此处恒未命中小说）
  const segments = relPath.split(/[\\/]+/).filter(segment => segment.length > 0 && segment !== '.')
  if (segments.length === 0 || segments.includes('..')) return null
  const record = await resolveNovelByDirName(cwd, segments[0], getAppConfigPath())
  if (!record) return null
  return { cwd: record.path, relPath: segments.slice(1).join('/'), novelId: record.id }
}
