// 出厂结构收敛（小说级）：出厂契约已删除的产物路径在小说目录内物理清理。
//
// 契约：目录删整棵、文件删单个；只删 constants.paths.removedFactoryArtifacts 登记的
// 出厂契约路径，不扫描作者自建目录；父目录被删空后顺带清除空目录（无内容即无损失）。
// 触发点：打开小说（touchNovelOpened 之后），幂等；单项失败只留痕不阻断开窗主流程。
import { rm, rmdir } from 'node:fs/promises'
import { existsSync, lstatSync } from 'node:fs'
import { dirname, join, relative, sep } from 'node:path'
import { C } from '../../shared/app-config.js'
import { assertCanonicalPathWithinRoot } from './workspace-path-guard.js'
import { writeLog } from '../logger.js'
import { describeError } from '../../shared/error-text.js'

/** 收敛报告（启动/开窗日志与排障取证；UI 不消费） */
interface NovelStructureConvergeReport {
  removedDirs: string[]
  removedFiles: string[]
  removedEmptyParents: string[]
  failures: Array<{ target: string; reason: string }>
}

function relKey(novelPath: string, target: string): string {
  return relative(novelPath, target).split(sep).join('/')
}


/** 删除一个已登记目标：符号链接只断链不跟随，目录递归删，文件删单个 */
async function removeTarget(novelPath: string, rel: string, report: NovelStructureConvergeReport): Promise<void> {
  const target = join(novelPath, rel)
  assertCanonicalPathWithinRoot(novelPath, target, { allowMissing: true, blockConfig: true })
  if (!existsSync(target)) return
  const info = lstatSync(target)
  await rm(target, { recursive: info.isDirectory() && !info.isSymbolicLink(), force: true })
  if (info.isDirectory() && !info.isSymbolicLink()) {
    report.removedDirs.push(relKey(novelPath, target))
    await removeEmptyParents(novelPath, target, report)
  } else {
    report.removedFiles.push(relKey(novelPath, target))
  }
}

/** 被删目录到小说根之间的空父目录一并清除（含作者自建层级里的空目录；非空即停）。
 *  原语用 rmdir 而非 rm：Node 的 rm({recursive:false}) 对目录恒抛 ERR_FS_EISDIR（空目录也一样），
 *  会让本函数首次迭代就 return、空目录清除永不生效；rmdir 才是「空则删、非空则 ENOTEMPTY 停」的语义。
 *  同理不得改用 rm({recursive:true})——那会在父目录非空时连作者内容一起删。 */
async function removeEmptyParents(novelPath: string, target: string, report: NovelStructureConvergeReport): Promise<void> {
  let current = dirname(target)
  while (current !== novelPath && current.startsWith(novelPath + sep)) {
    try {
      await rmdir(current)
    } catch {
      return // 非空或不可删：到此为止
    }
    report.removedEmptyParents.push(relKey(novelPath, current))
    current = dirname(current)
  }
}

/**
 * 出厂结构收敛入口（打开小说时执行，幂等）。
 * 出厂契约删除的摘要卡 / 文风卡目录与旧 JSON 台账在此物理清理；
 * 单项失败只记录不抛出：结构收敛是兜底能力，不得阻断开窗主流程。
 */
export async function convergeNovelStructure(novelPath: string): Promise<NovelStructureConvergeReport> {
  const report: NovelStructureConvergeReport = { removedDirs: [], removedFiles: [], removedEmptyParents: [], failures: [] }
  const spec = C().paths.removedFactoryArtifacts
  for (const rel of spec.dirs ?? []) {
    try {
      await removeTarget(novelPath, rel, report)
    } catch (error) {
      report.failures.push({ target: rel, reason: describeError(error) })
      writeLog('warn', 'novel-structure', `[结构收敛] 目录清理失败（保留现状）: ${rel} ${describeError(error)}`)
    }
  }
  for (const rel of spec.files ?? []) {
    try {
      await removeTarget(novelPath, rel, report)
    } catch (error) {
      report.failures.push({ target: rel, reason: describeError(error) })
      writeLog('warn', 'novel-structure', `[结构收敛] 文件清理失败（保留现状）: ${rel} ${describeError(error)}`)
    }
  }
  const removed = report.removedDirs.length + report.removedFiles.length + report.removedEmptyParents.length
  if (removed > 0 || report.failures.length > 0) {
    writeLog(
      'warn',
      'novel-structure',
      `[结构收敛] 出厂已删产物清理完成: 目录 ${report.removedDirs.join(', ') || '无'}；` +
      `文件 ${report.removedFiles.join(', ') || '无'}；空父目录 ${report.removedEmptyParents.join(', ') || '无'}；失败 ${report.failures.length} 项`,
    )
  }
  return report
}
