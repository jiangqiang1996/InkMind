// 剧本上下文「材料包」的纯路径推导（宿主注入用，不做文件权限裁决）。
//
// 锚点是作者选中的剧本正文（剧本/NNNN-标题.script）或集纲（集纲/NNNN-标题.*，或分组文件 集纲/NNNN-NNNN.*）。
// 目录与小说同构（顶层没有 剧本/ 一层）：
//   1) 剧本设定（设计/剧本设定/00-剧本设定.md）+ 总纲全部文件
//   2) 本集集纲（同 stem 的 集纲/ 文件）
//   3) 前/后集剧本（按集号最近）
//   4) 角色表（设计/角色设计/角色表.md）+ 连续性台账（伏笔/连续性台账.md）
//   5) 剧本头部〔改编自〕声明的来源章节（改编任务）
// 本模块只做路径运算，目录清单由调用方读盘后传入；缺件即缺省，不报错。
import { parseScriptUnitNumber, parseOutlineEpisodeRange, resolveOutlineForEpisode, scriptOutlineCandidates, isScriptBodyPath, isScriptOutlineBodyPath } from './script-format.js'
import { parseChapterNumber } from './chapter-title.js'
import { screenplayCharacterPath, screenplayContinuityPath, screenplaySettingsPath } from './screenplay-settings.js'

export type ScriptContextItemKind = 'scriptSettings' | 'mainOutline' | 'episodeOutline' | 'scriptNeighbors' | 'scriptCharacters' | 'scriptContinuity' | 'scriptSources'

export interface ScriptContextItem {
  kind: ScriptContextItemKind
  paths: string[]
  note: string
}

export interface ScriptContextPlan {
  anchorRelPath: string
  unitNumber: number | null
  items: ScriptContextItem[]
}

export interface ScriptContextInput {
  anchorRelPath: string
  /** 总纲/ 子树全部文件 */
  mainOutlineFiles: readonly string[]
  /** 集纲/ 子树全部文件 */
  outlineFiles: readonly string[]
  /** 剧本/ 子树全部文件（.script） */
  scriptFiles: readonly string[]
  /** 剧本头部〔改编自〕声明的来源路径（小说根相对） */
  sources?: readonly string[]
  /** 设计/角色设计/角色表.md 是否存在 */
  hasCharacterFile?: boolean
  /** 伏笔/连续性台账.md 是否存在 */
  hasContinuityFile?: boolean
  /** 剧本材料根前缀（小说化项目读来源副本时为 `资料库/来源参考`；缺省作品根） */
  rootPrefix?: string
}

function posix(relPath: string): string {
  return relPath.replace(/\\/g, '/')
}

function settingsPath(prefix?: string): string {
  return screenplaySettingsPath(prefix)
}

function characterPath(prefix?: string): string {
  return screenplayCharacterPath(prefix)
}

function continuityPath(prefix?: string): string {
  return screenplayContinuityPath(prefix)
}

function nearest(files: readonly string[], anchorNumber: number, direction: 'before' | 'after'): string | null {
  let best: string | null = null
  let bestNumber = 0
  for (const file of files) {
    const number = parseScriptUnitNumber(file.slice(file.lastIndexOf('/') + 1))
    if (number === null) continue
    const candidate = direction === 'before' ? number < anchorNumber : number > anchorNumber
    if (!candidate) continue
    if (best === null || (direction === 'before' ? number > bestNumber : number < bestNumber)) {
      best = file
      bestNumber = number
    }
  }
  return best
}

/** 剧本上下文推导（纯函数）：任何一件落空即缺省，各件互不影响。 */
export function planScriptContext(input: ScriptContextInput): ScriptContextPlan {
  const anchor = posix(input.anchorRelPath)
  const prefix = input.rootPrefix
  const isScriptAnchor = isScriptBodyPath(anchor)
  const isOutlineAnchor = isScriptOutlineBodyPath(anchor)
  const anchorName = anchor.slice(anchor.lastIndexOf('/') + 1)
  // 分组集纲（0001-0010.md）按范围起始集推导前后集；单集集纲按自身集号
  const anchorRange = isOutlineAnchor ? parseOutlineEpisodeRange(anchorName) : null
  const anchorNumber = isOutlineAnchor
    ? anchorRange?.start ?? parseChapterNumber(anchorName)
    : isScriptAnchor
      ? parseScriptUnitNumber(anchorName)
      : null
  const items: ScriptContextItem[] = []

  items.push({ kind: 'scriptSettings', paths: [settingsPath(prefix)], note: '剧本设定（目标形态/集数/时长/尺度）' })
  items.push({
    kind: 'mainOutline',
    paths: input.mainOutlineFiles.map(posix).sort(),
    note: input.mainOutlineFiles.length > 0 ? `总纲 ${input.mainOutlineFiles.length} 份` : '缺省：总纲/ 不存在或为空',
  })

  // 本集大纲：单集文件按同 stem 精确匹配；分组文件（一个文件多集）按集号找覆盖范围
  if (isOutlineAnchor) {
    items.push({
      kind: 'episodeOutline',
      paths: [anchor],
      note: anchorRange ? `当前剧本大纲（分组文件：第 ${anchorRange.start}-${anchorRange.end} 集）` : '当前剧本大纲',
    })
  } else if (isScriptAnchor) {
    const hit = resolveOutlineForEpisode(anchor, input.outlineFiles)
    const hitRange = hit ? parseOutlineEpisodeRange(hit) : null
    const episodeNumber = parseScriptUnitNumber(anchorName)
    items.push({
      kind: 'episodeOutline',
      paths: hit ? [hit] : [],
      note: hit
        ? hitRange && episodeNumber !== null
          ? `本集大纲 ${hit}（分组文件，定位 ## ${String(episodeNumber).padStart(4, '0')}）`
          : `本集大纲 ${hit}`
        : `缺省：无覆盖本集的剧本大纲（${scriptOutlineCandidates(anchor)[0] ?? ''}）`,
    })
  } else {
    items.push({ kind: 'episodeOutline', paths: [], note: '不适用：锚点不是剧本正文或剧本大纲' })
  }

  // 前后集剧本：按集号取最近；大纲锚点则取同集正文并保留前后集
  if (anchorNumber !== null) {
    const scriptFiles = input.scriptFiles.map(posix)
    // 正文锚点只注入前后集（当前集由模型按需 read）；单集大纲锚点额外注入同集正文，
    // 便于从大纲直接落地；分组大纲锚点覆盖多集，不注入单集正文
    const anchorBody = isOutlineAnchor && !anchorRange
      ? scriptFiles.find(file => parseScriptUnitNumber(file.slice(file.lastIndexOf('/') + 1)) === anchorNumber) ?? null
      : null
    const previous = nearest(scriptFiles, anchorNumber, 'before')
    const next = nearest(scriptFiles, anchorNumber, 'after')
    const paths = [previous, anchorBody, next].filter((path): path is string => path !== null)
    items.push({
      kind: 'scriptNeighbors',
      paths: [...new Set(paths)],
      note: `${anchorBody ? '本集命中' : '本集缺省'}；${previous ? '前集命中' : '缺省：无前集'}；${next ? '后集命中' : '缺省：无后集'}`,
    })
  } else {
    items.push({ kind: 'scriptNeighbors', paths: [], note: '缺省：文件名解析不出集号' })
  }

  items.push({
    kind: 'scriptCharacters',
    paths: input.hasCharacterFile === false ? [] : [characterPath(prefix)],
    note: input.hasCharacterFile === false ? '缺省：设计/角色设计/角色表.md 不存在' : '剧本角色表',
  })
  items.push({
    kind: 'scriptContinuity',
    paths: input.hasContinuityFile === false ? [] : [continuityPath(prefix)],
    note: input.hasContinuityFile === false ? '缺省：伏笔/连续性台账.md 不存在' : '剧本连续性台账',
  })

  const sources = (input.sources ?? []).map(posix).filter(path => path !== '')
  items.push({
    kind: 'scriptSources',
    paths: [...new Set(sources)].sort(),
    note: sources.length > 0 ? `改编来源 ${sources.length} 份` : '缺省：剧本头部未声明〔改编自〕来源',
  })

  return { anchorRelPath: anchor, unitNumber: anchorNumber, items }
}
