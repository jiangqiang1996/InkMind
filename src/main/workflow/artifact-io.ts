// 工作流节点产物读取与事实登记
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { open, readFile, readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { C } from '../../shared/app-config.js'
import { INKMIND_DIR } from '../../shared/protocol.js'
import { isSafeRelativePath, normalizePathSegmentForCompare } from '../../shared/rel-path.js'
import { truncateText } from '../../shared/workflow/handoff.js'
import type { WorkflowArtifactFact } from '../../shared/types/workflow.js'

/** 归一后的声明产物：key 保留声明原文形态（目录声明带结尾 /，与图定义/回执逐字对应），path 为磁盘相对路径 */
interface NormalizedArtifactPath {
  key: string
  path: string
  directory: boolean
}

function normalizeArtifactPath(raw: string): NormalizedArtifactPath | null {
  const normalized = raw.replaceAll('\\', '/')
  const directory = normalized.endsWith('/')
  const path = directory ? normalized.replace(/\/+$/, '') : normalized
  if (!isSafeRelativePath(path)) return null
  const configSegment = normalizePathSegmentForCompare(INKMIND_DIR)
  if (path.split('/').some(segment => normalizePathSegmentForCompare(segment) === configSegment)) return null
  return { key: directory ? `${path}/` : path, path, directory }
}

async function fileDigest(abs: string): Promise<string | null> {
  try {
    const info = await stat(abs)
    if (!info.isFile()) return null
    const hash = createHash('sha256')
    for await (const chunk of createReadStream(abs)) hash.update(chunk)
    return hash.digest('hex')
  } catch {
    return null
  }
}

/** 目录声明的快照：递归按相对路径序累加「路径 + 文件内容摘要」。
 *  只跟随普通目录/普通文件（链接一律跳过），缺失/不可读返回 null（与单文件同口径）；
 *  遍历中不可读的文件以 <unreadable> 参与摘要，下一次快照仍能感知整体变化。
 *  遍历受 artifactDigestMaxDepth / artifactDigestMaxEntries 约束：声明目录一旦指向
 *  素材库/依赖目录这类深树大目录，前后两次快照不得无界哈希。截断标记带上该层条目数，
 *  于是预算外的「新增条目」仍会改变摘要（预算外的内容修改不可见——比较用于判「本轮是否
 *  有产出」，不可见时只会保守判未产出，不会误判为已完成）。 */
async function directoryDigest(abs: string): Promise<string | null> {
  let rootInfo
  try {
    rootInfo = await stat(abs)
  } catch {
    return null
  }
  if (!rootInfo.isDirectory()) return null
  const maxDepth = C().limits.artifactDigestMaxDepth
  const budget = { entries: C().limits.artifactDigestMaxEntries }
  const hash = createHash('sha256')
  const walk = async (dir: string, prefix: string, depth: number): Promise<void> => {
    if (depth > maxDepth) {
      hash.update(`${prefix}\u0000<depth-limit>\n`)
      return
    }
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      hash.update(`${prefix}\u0000<unreadable>\n`)
      return
    }
    entries.sort((a, b) => a.name.localeCompare(b.name))
    let truncated = false
    for (const entry of entries) {
      if (budget.entries <= 0) {
        truncated = true
        break
      }
      budget.entries -= 1
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name
      if (entry.isSymbolicLink()) continue
      if (entry.isDirectory()) {
        hash.update(`${rel}/\n`)
        await walk(join(dir, entry.name), rel, depth + 1)
        continue
      }
      if (!entry.isFile()) continue
      hash.update(`${rel}\u0000${await fileDigest(join(dir, entry.name)) ?? '<unreadable>'}\n`)
    }
    if (truncated) hash.update(`${prefix}\u0000<entries-limit:${entries.length}>\n`)
  }
  await walk(abs, '', 0)
  return hash.digest('hex')
}

/** 声明产物在节点执行前的内容摘要；用于识别“已有旧文件但本轮零写入”的伪完成。
 *  目录声明按子树摘要（键与声明原文一致），文件声明按单文件摘要。 */
export async function snapshotWorkspaceFiles(cwd: string, paths: readonly string[]): Promise<Map<string, string | null>> {
  const snapshots = new Map<string, string | null>()
  for (const path of paths) {
    const normalized = normalizeArtifactPath(path)
    if (normalized === null) {
      snapshots.set(path, null)
      continue
    }
    const abs = join(cwd, normalized.path)
    snapshots.set(normalized.key, normalized.directory ? await directoryDigest(abs) : await fileDigest(abs))
  }
  return snapshots
}

export async function readWorkspaceFile(cwd: string, relPath: string): Promise<{ exists: boolean; content?: string }> {
  const normalized = normalizeArtifactPath(relPath)
  if (normalized === null || normalized.directory) return { exists: false }
  const abs = join(cwd, normalized.path)
  try {
    const info = await stat(abs)
    if (!info.isFile()) return { exists: false }
    return { exists: true, content: await readFile(abs, 'utf-8') }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { exists: false }
    throw error
  }
}

export async function readArtifactFacts(cwd: string, paths: readonly string[]): Promise<WorkflowArtifactFact[]> {
  const facts: WorkflowArtifactFact[] = []
  const maxBytes = C().workflow.artifactReadMaxBytes
  const maxExcerpt = C().workflow.artifactExcerptMaxChars
  for (const path of paths) {
    const normalized = normalizeArtifactPath(path)
    if (normalized === null) {
      facts.push({ path, exists: false })
      continue
    }
    const abs = join(cwd, normalized.path)
    if (normalized.directory) {
      // 目录级声明：存在即事实成立；摘录给出运行期实际落下的文件名，供下游提示词定位
      try {
        const info = await stat(abs)
        if (!info.isDirectory()) {
          facts.push({ path, exists: false })
          continue
        }
        const names = (await readdir(abs)).sort((a, b) => a.localeCompare(b))
        const excerpt = names.length > 0 ? truncateText(names.join('\n'), maxExcerpt, '\n…（列表已截断）') : undefined
        facts.push({ path, exists: true, ...(excerpt ? { excerpt } : {}) })
      } catch {
        facts.push({ path, exists: false })
      }
      continue
    }
    try {
      const info = await stat(abs)
      if (!info.isFile()) {
        facts.push({ path, exists: false })
        continue
      }
      const readLength = Math.min(info.size, maxBytes)
      let text = ''
      if (readLength > 0) {
        const handle = await open(abs, 'r')
        try {
          const buffer = Buffer.allocUnsafe(readLength)
          const { bytesRead } = await handle.read(buffer, 0, readLength, 0)
          // 每文件独立解码器：stream: true 只保留本文件截断在字符中间时的未完成字节，不污染下一个文件
          const decoder = new TextDecoder('utf-8')
          text = decoder.decode(buffer.subarray(0, bytesRead), { stream: true })
        } finally {
          await handle.close()
        }
      }
      const chars = text.replace(/\s+/g, '').length
      facts.push({
        path,
        exists: true,
        bytes: info.size,
        chars,
        ...(text.trim() ? { excerpt: truncateText(text.trim(), maxExcerpt, '\n…（摘录已截断）') } : {}),
      })
    } catch {
      facts.push({ path, exists: false })
    }
  }
  return facts
}
