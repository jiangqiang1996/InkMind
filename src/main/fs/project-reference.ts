// 跨类型创作补偿：新建剧本项目时基于已有小说（或新建小说项目时基于已有剧本），
// 把源项目的必要产物复制到新项目的 资料库/来源小说 或 资料库/来源剧本 作为参考；
// 只读源项目、绝不修改源项目，复制跳过符号链接与配置目录。
import { copyFile, lstat, mkdir, readdir, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { C } from '../../shared/app-config.js'
import { SOURCE_REFERENCE_DIRS, type WorkKind } from '../../shared/work-kind.js'

const MAX_REFERENCE_FILES = 10000
const MAX_REFERENCE_BYTES = 512 * 1024 * 1024

export interface ReferenceCopyResult {
  /** 复制目标：相对新项目根的目录（如 资料库/来源小说） */
  targetDir: string
  copiedFiles: number
  copiedBytes: number
}

async function copyTreeSafe(
  sourceRoot: string,
  targetRoot: string,
  sourceRel: string,
  targetRel: string,
  counters: { files: number; bytes: number },
): Promise<void> {
  const sourceEntry = join(sourceRoot, sourceRel)
  const targetEntry = join(targetRoot, targetRel)
  const info = await lstat(sourceEntry).catch(() => null)
  if (!info || info.isSymbolicLink()) return
  if (info.isDirectory()) {
    await mkdir(targetEntry, { recursive: true })
    const entries = await readdir(sourceEntry, { withFileTypes: true })
    for (const entry of entries) {
      if (entry.name === '.inkmind' || entry.name === '.git' || entry.name === 'node_modules') continue
      await copyTreeSafe(
        sourceRoot,
        targetRoot,
        join(sourceRel, entry.name),
        join(targetRel, entry.name),
        counters,
      )
    }
    return
  }
  if (!info.isFile()) return
  if (counters.files + 1 > MAX_REFERENCE_FILES || counters.bytes + info.size > MAX_REFERENCE_BYTES) {
    throw new Error('来源作品参考文件数量或体积超出限制，无法复制到资料库')
  }
  await mkdir(dirname(targetEntry), { recursive: true })
  await copyFile(sourceEntry, targetEntry)
  counters.files += 1
  counters.bytes += info.size
}

/**
 * 复制来源作品必要产物到新项目的参考资料目录：
 * - 剧本 ← 小说：复制小说的 设计/总纲/卷纲/章纲/正文/伏笔 到 资料库/来源小说/ 下；
 * - 小说 ← 剧本：复制剧本项目的顶层产物（设计/总纲/集纲/正文/伏笔；与小说目录同构，
 *   没有 剧本/ 一层）到 资料库/来源剧本/ 对应目录。
 * 同时写入 资料库/来源说明.md 记录来源与用途。
 */
export async function copySourceProjectReference(input: {
  sourcePath: string
  targetPath: string
  sourceKind: WorkKind
  sourceName: string
  sourceId: string
  targetKind: WorkKind
}): Promise<ReferenceCopyResult> {
  const dirs = C().dirNames
  const targetRel = input.targetKind === 'screenplay' ? SOURCE_REFERENCE_DIRS.novel : SOURCE_REFERENCE_DIRS.screenplay
  const targetAbs = join(input.targetPath, targetRel)
  await mkdir(targetAbs, { recursive: true })
  const counters = { files: 0, bytes: 0 }
  if (input.sourceKind === 'novel' && input.targetKind === 'screenplay') {
    for (const dir of [dirs.design, dirs.mainOutline, dirs.volumeOutline, dirs.chapterOutline, dirs.mainText, dirs.foreshadow]) {
      await copyTreeSafe(input.sourcePath, targetAbs, dir, dir, counters)
    }
  } else if (input.sourceKind === 'screenplay' && input.targetKind === 'novel') {
    // 源剧本项目顶层目录（与小说同构）整体复制到 资料库/来源剧本/ 对应位置
    for (const dir of [dirs.design, dirs.mainOutline, dirs.screenplayOutline, dirs.screenplayBody, dirs.foreshadow]) {
      await copyTreeSafe(input.sourcePath, targetAbs, dir, dir, counters)
    }
  }
  const sourceKindLabel = input.sourceKind === 'novel' ? '小说' : '剧本'
  const targetDesc = input.targetKind === 'screenplay'
    ? '设计、总纲、卷纲、章纲、正文与伏笔资料'
    : '设计（剧本设定、角色设计、视觉资产）、总纲、集纲、正文与连续性台账'
  const lines = [
    `# 来源说明`,
    '',
    `本项目创建时基于已有${sourceKindLabel}《${input.sourceName}》（ID：${input.sourceId}）新建，源项目未被修改。`,
    `源项目的${targetDesc}已复制到 \`${targetRel}/\` 作为后续创作参考。`,
    '',
    '- 参考文件只是创作依据，修改参考文件不会回写源项目；',
    '- 新项目拥有自己独立的设定、大纲与正文，可按当前类型自由创作。',
    '',
  ]
  await mkdir(join(input.targetPath, dirs.material), { recursive: true })
  await writeFile(join(input.targetPath, dirs.material, '来源说明.md'), lines.join('\n'), 'utf-8')
  return { targetDir: targetRel, copiedFiles: counters.files, copiedBytes: counters.bytes }
}
