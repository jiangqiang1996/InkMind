// 工作流节点产物读取与事实登记
import { readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { C } from '../../shared/app-config.js'
import { isSafeRelativePath } from '../../shared/rel-path.js'
import { truncateText } from '../../shared/workflow/handoff.js'
import type { WorkflowArtifactFact } from '../../shared/types/workflow.js'

export async function readWorkspaceFile(cwd: string, relPath: string): Promise<{ exists: boolean; content?: string }> {
  if (!isSafeRelativePath(relPath) || relPath.split('/').some(segment => segment === '.inkmind')) return { exists: false }
  const abs = join(cwd, relPath)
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
    if (!isSafeRelativePath(path)) {
      facts.push({ path, exists: false })
      continue
    }
    const abs = join(cwd, path)
    try {
      const info = await stat(abs)
      if (!info.isFile()) {
        facts.push({ path, exists: false })
        continue
      }
      const handle = await readFile(abs, 'utf-8')
      const text = handle.length > maxBytes ? handle.slice(0, maxBytes) : handle
      const chars = text.replace(/\s+/g, '').length
      facts.push({
        path,
        exists: true,
        bytes: info.size,
        chars,
        ...(text.trim() ? { excerpt: truncateText(text.trim(), maxExcerpt, '\n…（摘录已截断）') } : {}),
      })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') facts.push({ path, exists: false })
      else facts.push({ path, exists: false })
    }
  }
  return facts
}
