// 工作流节点产物读取与事实登记
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { open, readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { C } from '../../shared/app-config.js'
import { INKMIND_DIR } from '../../shared/protocol.js'
import { isSafeRelativePath, normalizePathSegmentForCompare } from '../../shared/rel-path.js'
import { truncateText } from '../../shared/workflow/handoff.js'
import type { WorkflowArtifactFact } from '../../shared/types/workflow.js'

function normalizeArtifactPath(raw: string): string | null {
  if (!isSafeRelativePath(raw)) return null
  const normalized = raw.replaceAll('\\', '/')
  const configSegment = normalizePathSegmentForCompare(INKMIND_DIR)
  if (normalized.split('/').some(segment => normalizePathSegmentForCompare(segment) === configSegment)) return null
  return normalized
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

/** 记录声明产物在节点执行前的内容摘要；用于识别“已有旧文件但本轮零写入”的伪完成。 */
export async function snapshotWorkspaceFiles(cwd: string, paths: readonly string[]): Promise<Map<string, string | null>> {
  const snapshots = new Map<string, string | null>()
  for (const path of paths) {
    const normalized = normalizeArtifactPath(path)
    if (normalized === null) {
      snapshots.set(path, null)
      continue
    }
    snapshots.set(normalized, await fileDigest(join(cwd, normalized)))
  }
  return snapshots
}

export async function readWorkspaceFile(cwd: string, relPath: string): Promise<{ exists: boolean; content?: string }> {
  const normalized = normalizeArtifactPath(relPath)
  if (normalized === null) return { exists: false }
  const abs = join(cwd, normalized)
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
  const decoder = new TextDecoder('utf-8')
  for (const path of paths) {
    const normalized = normalizeArtifactPath(path)
    if (normalized === null) {
      facts.push({ path, exists: false })
      continue
    }
    const abs = join(cwd, normalized)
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
          // stream: true 保留跨字节边界的未完成 UTF-8 字符，不主动 flush，避免在多字节字符中间截断时写入替换符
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
