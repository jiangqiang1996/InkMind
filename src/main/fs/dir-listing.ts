// 目录清单读取（单一真源）：写作上下文四件推导、任务结束建议、一致性检查范围枚举共用。
// 三个出口同源同口径：
//   listTextFiles   —— 子树内可注入上下文的文本文件（相对小说根的 POSIX 路径，自然序）
//   listEntryNames  —— 一层原始条目名（文件保留扩展名、目录取目录名）
//   listOutlineEntryStems —— 一层卷纲匹配用条目名（文件去扩展名、目录取目录名）
//   目录清单一律经 path-fence 围栏：工作区内指向根外的目录链接/junction 不进入清单，
//   readdir 失败与围栏拒绝都按「不存在」处理（缺省即缺省，不提示不报错），并 writeLog 留痕。
import { readdir } from 'node:fs/promises'
import { join, relative } from 'node:path'
import type { Dirent } from 'node:fs'
import { C, compiledRegex } from '../../shared/app-config.js'
import { isSafeRelativePath } from '../../shared/rel-path.js'
import { compareNaturalName } from '../../shared/natural-sort.js'
import { outlineExtensions } from '../../shared/outline-formats.js'
import { canUseVirtualCwd, validatePath } from './path-fence.js'
import { toPosixPath } from './posix-path.js'
import { writeLog } from '../logger.js'

/** 清单降级留痕：围栏拒绝与 readdir 故障都只留 warn，带完整堆栈供日志定位（「日志落盘」） */
function logListSkipped(message: string, error: unknown): void {
  const detail = error instanceof Error ? error.stack ?? `${error.name}: ${error.message}` : String(error)
  writeLog('warn', 'agent', `${message}: ${detail}`)
}

/** 递归遍历目录树，对每个通过 accept 的文件回调其相对 base 的 POSIX 风格路径。
 *  目录不可读时静默跳过（树可能在变更中）。 */
async function walkTree(dir: string, base: string, accept: (name: string) => boolean, onFile: (relPath: string) => void): Promise<void> {
  let entries: Dirent[]
  try { entries = await readdir(dir, { withFileTypes: true }) } catch { return }
  // 同层子目录并行下探：产出顺序不保证——所有调用方都按 compareNaturalName 排序后消费
  await Promise.all(entries.map(entry => {
    const abs = join(dir, entry.name)
    // 目录链接/junction 不进入自动上下文树；显式 read 工具仍按自身 realpath 围栏裁决。
    if (typeof entry.isSymbolicLink === 'function' && entry.isSymbolicLink()) return undefined
    if (entry.isDirectory()) return walkTree(abs, base, accept, onFile)
    if (entry.isFile() && accept(entry.name)) {
      // 条目名逐个复核路径形态：清单产出的是「可注入上下文的相对路径」，
      // 形变名（NUL、盘符、上溯段）即便经围栏拼出也一律不进清单——消费方会把它当路径用。
      // 分隔符归一走 posix-path 单一真源：仅按本机分隔符切分（POSIX 宿主上文件名里的
      // 反斜杠是合法字符，硬按 '\\' 切会把 `a\b.md` 产出成不存在的 `a/b.md` 假路径）
      const rel = toPosixPath(relative(base, abs))
      if (isSafeRelativePath(rel)) onFile(rel)
    }
    return undefined
  }))
}

/** dir 的围栏内相对路径（'.' 表示整棵小说根）：越界目录链接即抛错，由调用点降级为空清单 */
function fencedDirOf(cwd: string, dir: string): string {
  if (dir === '.' || canUseVirtualCwd(cwd)) return dir
  return validatePath(cwd, dir).canonicalRel
}

/** 列出 dir 子树下的文本文件（相对小说根的 POSIX 路径，自然序）：
 *  dir 传 '.' 表示整棵小说根（一致性检查的默认范围）。
 *  可注入上下文的文本文件口径真源 validation.contextTextFilePattern：二进制素材
 *  （角色参考图/PDF 等）不得被 utf-8 解码成乱码注入 prompt。
 *  目录不存在、围栏拒绝或不可读时返回空数组（缺省即缺省） */
export async function listTextFiles(cwd: string, dir: string): Promise<string[]> {
  const result: string[] = []
  try {
    await walkTree(join(cwd, fencedDirOf(cwd, dir)), cwd, name => compiledRegex(C().validation.contextTextFilePattern).test(name), rel => result.push(rel))
  } catch (error) {
    logListSkipped(`context_file_list_skipped dir=${dir}`, error)
    return []
  }
  // 自然序使「第10章」排在「第2章」后（纯字典序会排到「第1章」与「第2章」之间，
  // 导致前后两章推导错乱；与同类章节排序口径一致）
  return result.sort(compareNaturalName)
}

/** 列出 dir 子树下的剧本正文（.script，相对小说根的 POSIX 路径，自然序）：
 *  剧本上下文的前后集推导与工作流 scripts 工作集共用；目录不存在/围栏拒绝返回空数组。 */
export async function listScriptFiles(cwd: string, dir: string): Promise<string[]> {
  const ext = C().dirNames.screenplayBodyFileExt.toLowerCase()
  const result: string[] = []
  try {
    await walkTree(join(cwd, fencedDirOf(cwd, dir)), cwd, name => name.toLowerCase().endsWith(ext), rel => result.push(rel))
  } catch (error) {
    logListSkipped(`script_file_list_skipped dir=${dir}`, error)
    return []
  }
  return result.sort(compareNaturalName)
}

/** 列出 dir 子树下的大纲文件（.md/.mind/.tl，相对小说根的 POSIX 路径，自然序）：
 *  写作上下文的章纲/卷纲/总纲必须与章节枚举共用同一扩展名表，否则 .mind/.tl 章纲
 *  会在「章纲存在」与「写作上下文缺章纲」之间自相矛盾。 */
export async function listOutlineFiles(cwd: string, dir: string): Promise<string[]> {
  const allowed = outlineExtensions().map(ext => ext.toLowerCase())
  const result: string[] = []
  try {
    await walkTree(join(cwd, fencedDirOf(cwd, dir)), cwd, name => allowed.some(ext => name.toLowerCase().endsWith(ext)), rel => result.push(rel))
  } catch (error) {
    logListSkipped(`outline_file_list_skipped dir=${dir}`, error)
    return []
  }
  return result.sort(compareNaturalName)
}

/** 列出 dir 下的一层安全条目（原始 Dirent；目录不存在或围栏拒绝返回空数组） */
async function listSafeEntries(cwd: string, dir: string): Promise<Dirent[]> {
  try {
    const entries = await readdir(join(cwd, fencedDirOf(cwd, dir)), { withFileTypes: true })
    // 条目名逐个复核路径形态：清单产出的是「会被当路径用的条目名」，
    // 形变名（NUL、冒号、盘符）即便经围栏拼出也一律不进清单
    return entries.filter(entry => isSafeRelativePath(entry.name))
  } catch (error) {
    logListSkipped(`context_entry_list_skipped dir=${dir}`, error)
    return []
  }
}

/** 列出 dir 下的一层原始条目名（文件保留扩展名、目录取目录名；generation/list_files 工具可直接拼相对路径）。 */
export async function listEntryNames(cwd: string, dir: string): Promise<string[]> {
  return (await listSafeEntries(cwd, dir)).map(entry => entry.name)
}

/** 列出 dir 下的一层卷纲匹配名（文件取去扩展名的 stem、目录取目录名；卷纲条目识别用）。 */
export async function listOutlineEntryStems(cwd: string, dir: string): Promise<string[]> {
  return (await listSafeEntries(cwd, dir))
    .map(entry => (entry.isDirectory() ? entry.name : entry.name.replace(/\.[^.]+$/, '')))
}
