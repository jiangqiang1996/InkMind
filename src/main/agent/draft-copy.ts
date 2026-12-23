// 灵感草稿复制（全局助手确认卡与对外 MCP 建作品共用）：
// 草稿源路径逐段拒绝链接，并在 realpath 维度确认仍位于 draftsRoot 内；目标路径做词法、
// .inkmind 黑名单与包含性复核，复制前后各复核一次以缩小链接替换窗口。
import { dirname, join, relative, resolve } from 'node:path'
import { copyFile, lstat, mkdir, realpath } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { C } from '../../shared/app-config.js'
import { replacePlaceholder } from '../../shared/text-template.js'
import { isSafePathSegment, isSafeRelativePath } from '../../shared/rel-path.js'
import { pathContains } from '../fs/path-fence.js'
import { assertCanonicalPathWithinRoot, isInkmindPathSegment } from '../fs/workspace-path-guard.js'
import { draftsRootDir } from './global-mount-registry.js'
import type { CreateNovelActionParams } from '../../shared/types/global-assistant.js'

/** 草稿源路径逐段拒绝链接，并在 realpath 维度确认仍位于 draftsRoot 内 */
async function assertDraftSourceInside(root: string, source: string): Promise<void> {
  let rootInfo
  try {
    rootInfo = await lstat(root)
    const rootReal = await realpath(root)
    if (rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) {
      throw new Error(C().globalAssistant.draftSourceInvalid)
    }
    const rel = relative(resolve(root), resolve(source))
    let current = resolve(root)
    for (const segment of rel.split(/[\\/]/).filter(Boolean)) {
      current = join(current, segment)
      try {
        const info = await lstat(current)
        if (info.isSymbolicLink()) throw new Error(C().globalAssistant.draftSourceInvalid)
        const real = await realpath(current)
        if (!pathContains(rootReal, real)) throw new Error(C().globalAssistant.draftSourceInvalid)
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') return
        throw err
      }
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') throw new Error(C().globalAssistant.draftSourceInvalid)
    throw err
  }
}

/** 草稿复制进新项目：源路径逐段校验、源文件必须为草稿根内普通文件，目标路径做 .inkmind 与包含性复核。 */
export async function copyDraftsIntoNovel(agentDir: string, novelPath: string, drafts: CreateNovelActionParams['drafts']): Promise<number> {
  const root = draftsRootDir(agentDir)
  let copied = 0
  for (const draft of drafts) {
    if (!isSafeRelativePath(draft.targetPath)) {
      throw new Error(replacePlaceholder(C().globalAssistant.draftTargetPathInvalid, '{path}', draft.targetPath))
    }
    // 配置目录黑名单（与写车道 enforceWritePermission 同口径）：建书草稿不得把 .inkmind/ 覆盖层
    // （constants.json、agents/tool-bindings.json、skills/<id>/SKILL.md 等）当作落点绕过宿主写纪律
    if (draft.targetPath.split(/[\\/]/).some(isInkmindPathSegment)) {
      throw new Error(replacePlaceholder(C().globalAssistant.draftTargetPathInvalid, '{path}', draft.targetPath))
    }
    if (!isSafePathSegment(draft.draftName) || !isSafePathSegment(draft.fileName) || !isSafeRelativePath(draft.draftName) || !isSafeRelativePath(draft.fileName)) {
      throw new Error(C().globalAssistant.draftPathInvalid)
    }
    const source = resolve(root, draft.draftName, draft.fileName)
    if (!pathContains(resolve(root), source)) throw new Error(C().globalAssistant.draftPathInvalid)
    await assertDraftSourceInside(root, source)
    let sourceInfo
    try {
      sourceInfo = await lstat(source)
      const realSource = await realpath(source)
      const realRoot = await realpath(root)
      if (sourceInfo.isSymbolicLink() || !sourceInfo.isFile() || !pathContains(realRoot, realSource)) {
        throw new Error(C().globalAssistant.draftSourceInvalid)
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') throw new Error(C().globalAssistant.draftSourceInvalid)
      throw err
    }
    const target = resolve(novelPath, draft.targetPath)
    if (!pathContains(resolve(novelPath), target)) throw new Error(C().globalAssistant.draftPathInvalid)
    // mkdir 之前先按最近存在祖先做 realpath 包含性复核：否则链接父目录会先被建出目录
    // （写到工作空间之外），再由下方复核拒绝，留下越界副作用。
    // 建书目录尚不存在时没有可逃逸的链接父目录（整链将由 mkdir 真实创建），跳过预检。
    if (existsSync(novelPath)) {
      try {
        assertCanonicalPathWithinRoot(novelPath, dirname(target), { allowMissing: true, blockConfig: true })
      } catch {
        // 与下方建目录后的复核同文案：越界（含经链接父目录）一律按目标路径非法回绝
        throw new Error(C().globalAssistant.draftPathInvalid)
      }
    }
    await mkdir(dirname(target), { recursive: true })
    // mkdir 后复核源文件与目标父目录的 realpath 包含性，缩小检查到复制之间的链接替换窗口
    await assertDraftSourceInside(root, source)
    const realNovel = await realpath(novelPath)
    const realTargetParent = await realpath(dirname(target))
    if (!pathContains(realNovel, realTargetParent)) throw new Error(C().globalAssistant.draftPathInvalid)
    await copyFile(source, target)
    copied++
  }
  return copied
}
