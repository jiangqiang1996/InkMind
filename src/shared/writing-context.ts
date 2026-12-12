// 写作上下文「四件」的纯路径推导（规划与正文材料恰好四件，由作者选中的正文文件纯路径推导）。
//
// 锚点是作者选中的正文文件，四件材料全部由路径与文件名推导：
//   1) 完整总纲      = 总纲/ 下全部文件
//   2) 本章所属卷纲  = 正文/<卷名>/<文件名> 的中间段取卷名，命中 卷纲/<卷名>.*（文件）或 卷纲/<卷名>/**（目录）
//   3) 本章章纲      = 与选中文件同 stem、同卷子目录，扩展名取任一登记的大纲格式（.md/.mind/.tl）
//   4) 前后两章正文  = 全局章号严格大于 / 严格小于本章的最小 / 最大已写章
// 四个结果各自独立缺省，互不影响；无 frontmatter 依赖、无索引、无检索、无预算截断。
// 缺省 = 该文件或目录不存在，除此之外没有任何判定（软件不校验结构、不提示结构）。
// 本模块是纯函数（无 fs / 无 Electron）：目录清单由调用方读盘后传入。

import { C } from './app-config.js'
// 章号解析的真源在 shared/chapter-title.ts（与标题行装配、导入命名同一处）：文件名切分出
// 章号与标题段这件事有三个消费方，各写一份正则会在分隔符字表这种口径上静默漂移
import { parseChapterNumber } from './chapter-title.js'
import { stripFileExtension } from './file-name.js'
import { outlineExtensions } from './outline-formats.js'

/** 四件材料的稳定标识（缺省检测留痕与建议文案共用） */
export type FourItemKind = 'mainOutline' | 'volumeOutline' | 'chapterOutline' | 'bodyNeighbors'

interface FourItem {
  kind: FourItemKind
  /** 命中的相对路径（工作空间内、小说根下，POSIX 分隔）；缺省时为空数组 */
  paths: string[]
  /** 本件对当前锚点是否适用（如无卷形态下卷纲不适用）；false 时不是「缺省」，不据此建议补件 */
  applicable: boolean
  /** 推导说明（落空时写明缺省原因，进日志） */
  note: string
}

/** 章号条目：正文文件名解析出的全局章号 + 卷名 */
interface BodyChapterEntry {
  /** 正文侧相对路径（含扩展名） */
  relPath: string
  /** 卷名（`正文/<卷名>/<文件名>` 的中间段；无卷为空串） */
  volume: string
  /** 全局章号；解析不出来为 null（此时该文件不是章节，不参与前后推导） */
  number: number | null
}

interface WritingContextInput {
  /** 作者选中的正文文件相对路径（锚点） */
  anchorRelPath: string
  /** 正文/ 子树下的全部文件 */
  bodyFiles: readonly string[]
  /** 总纲/ 子树下的全部文件 */
  mainOutlineFiles: readonly string[]
  /** 卷纲/ 子树下的全部文件（文件条目与目录条目都出现在这份清单里） */
  volumeOutlineFiles: readonly string[]
  /** 卷纲/ 下的一层条目名（文件取去扩展名的 stem、目录取目录名） */
  volumeOutlineEntryNames: readonly string[]
  /** 章纲/ 子树下的全部文件 */
  chapterOutlineFiles: readonly string[]
}

interface WritingContextPlan {
  anchorRelPath: string
  /** 锚点解析出的全局章号；解析不出来为 null（锚点不是章节） */
  anchorNumber: number | null
  /** 锚点所在卷名；无卷为空串 */
  volume: string
  items: FourItem[]
  /** 由 正文/ 下最大章号 +1 现算的下一章章号（不落盘，现算） */
  nextChapterNumber: number
}

function posix(relPath: string): string {
  return relPath.replace(/\\/g, '/')
}

function segmentsOf(relPath: string): string[] {
  return posix(relPath).split('/').filter(segment => segment !== '' && segment !== '.')
}

/** 正文文件 → 章条目（卷名取 `正文/<卷名>/<文件名>` 的中间段；段数不足 2 即无卷） */
export function bodyChapterEntry(relPath: string): BodyChapterEntry {
  const parts = segmentsOf(relPath)
  const underBody = parts[0] === C().dirNames.mainText
  const fileName = underBody && parts.length >= 2 ? parts[parts.length - 1] : ''
  return {
    relPath: posix(relPath),
    volume: underBody && parts.length >= 3 ? parts[1] : '',
    number: fileName ? parseChapterNumber(fileName) : null,
  }
}

/** 四件中一件的推导结果（缺省即 paths 为空 + note 写明原因） */
function fourItem(kind: FourItemKind, paths: string[], note: string, applicable = true): FourItem {
  return { kind, paths, applicable, note }
}

/** 章号方向上的最近一章（strictly 比 anchor 小/大的候选里章号最接近的一个） */
function nearestChapter(entries: BodyChapterEntry[], anchorNumber: number, direction: 'before' | 'after'): BodyChapterEntry | null {
  let best: BodyChapterEntry | null = null
  let bestNumber = 0
  for (const entry of entries) {
    if (entry.number === null) continue
    const isCandidate = direction === 'before' ? entry.number < anchorNumber : entry.number > anchorNumber
    if (!isCandidate) continue
    const isCloser = best === null || (direction === 'before' ? entry.number > bestNumber : entry.number < bestNumber)
    if (isCloser) { best = entry; bestNumber = entry.number }
  }
  return best
}

/** 四件推导（纯函数）：任何一件落空即该件缺省，四件互不影响。
 *  bodyFiles 等目录清单由调用方读盘传入；本函数只做路径运算。 */
export function planWritingContext(input: WritingContextInput): WritingContextPlan {
  const anchor = bodyChapterEntry(input.anchorRelPath)
  const entries = input.bodyFiles.map(bodyChapterEntry)
  // 下一章 = 正文/ 下最大章号 +1（现算，不落盘任何状态）；无任何已写章时为 1
  const numbers = entries.map(entry => entry.number).filter((value): value is number => value !== null)
  const nextChapterNumber = numbers.length > 0 ? Math.max(...numbers) + 1 : 1

  const mainOutline = fourItem(
    'mainOutline',
    input.mainOutlineFiles.map(posix).sort(),
    input.mainOutlineFiles.length > 0 ? `总纲 ${input.mainOutlineFiles.length} 份` : '缺省：总纲/ 不存在或为空',
  )

  // 卷纲：无卷（锚点路径无中间段）时不适用；有卷但 卷纲/ 下无同名条目才叫缺省
  const volumeOutline = planVolumeOutline(input, anchor.volume)
  // 章纲：与选中文件同 stem、同卷子目录、扩展名换 .md
  const chapterOutline = planChapterOutline(input, anchor)
  // 前后两章：章号严格大于 / 严格小于本章的最近已写章（章号有空洞时按最近已写章取）
  const neighbors = planBodyNeighbors(entries, anchor)

  return { anchorRelPath: anchor.relPath, anchorNumber: anchor.number, volume: anchor.volume, items: [mainOutline, volumeOutline, chapterOutline, neighbors], nextChapterNumber }
}

/** 本章所属卷纲： 卷纲/<卷名>.*（文件形态）或 卷纲/<卷名>/**（目录形态） */
function planVolumeOutline(input: WritingContextInput, volume: string): FourItem {
  const cfg = C()
  if (!volume) return fourItem('volumeOutline', [], '不适用：本章无卷子目录（无卷形态不推导卷纲）', false)
  if (!input.volumeOutlineEntryNames.includes(volume)) return fourItem('volumeOutline', [], `缺省：卷纲/ 下无同名条目「${volume}」`)
  const fileForms = outlineExtensions().map(ext => `${cfg.dirNames.volumeOutline}/${volume}${ext}`)
  const dirPrefix = `${cfg.dirNames.volumeOutline}/${volume}/`
  const paths = input.volumeOutlineFiles
    .map(posix)
    .filter(path => fileForms.includes(path) || path.startsWith(dirPrefix))
    .sort()
  return fourItem('volumeOutline', paths, paths.length > 0 ? `卷纲 ${paths.length} 份` : `缺省：卷纲/ 下条目「${volume}」无内容`)
}

/** 本章章纲： 正文/第一卷/0002-转折.txt → 章纲/第一卷/0002-转折.md（卷子目录前缀保留）。
 *  章纲文件名同 stem 命中三种大纲扩展名任一（.md/.mind/.tl，shared/outline-formats 单一映射表） */
function planChapterOutline(input: WritingContextInput, anchor: BodyChapterEntry): FourItem {
  const dirs = C().dirNames
  if (anchor.number === null) return fourItem('chapterOutline', [], '缺省：锚点文件名解析不出章号（该文件不是章节）')
  // 与章纲同构映射：换根目录 + 换扩展名，卷子目录层级原样保留
  const parts = segmentsOf(anchor.relPath)
  const dirSegments = [dirs.chapterOutline, ...parts.slice(1, -1)]
  const stem = stripFileExtension(parts[parts.length - 1])
  const allowed = outlineExtensions()
  const match = input.chapterOutlineFiles
    .map(posix)
    .find(path => {
      const segs = segmentsOf(path)
      const fileName = segs[segs.length - 1]
      return segs.slice(0, -1).join('/') === dirSegments.join('/')
        && stripFileExtension(fileName) === stem
        && allowed.some(ext => fileName.toLowerCase().endsWith(ext.toLowerCase()))
    })
  if (!match) {
    const outlinePath = [...dirSegments, `${stem}${dirs.defaultFileExt}`].join('/')
    return fourItem('chapterOutline', [], `缺省：无同名同卷章纲（${outlinePath}）`)
  }
  return fourItem('chapterOutline', [match], `章纲 ${match}`)
}

/** 前后两章正文： 章号严格小于 / 严格大于本章的最近已写章；一侧缺失即该侧缺省 */
function planBodyNeighbors(entries: BodyChapterEntry[], anchor: BodyChapterEntry): FourItem {
  if (anchor.number === null) return fourItem('bodyNeighbors', [], '缺省：锚点文件名解析不出章号（不是章节）')
  const previous = nearestChapter(entries, anchor.number, 'before')
  const next = nearestChapter(entries, anchor.number, 'after')
  const paths = [previous?.relPath, next?.relPath].filter((path): path is string => path !== undefined)
  const note = `${previous ? '前章命中' : '缺省：无前章'}${previous && next ? '；' : ''}${next ? '后章命中' : '缺省：无后章'}`
  return fourItem('bodyNeighbors', paths, note)
}
