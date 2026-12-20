// 剧本格式（.script）单一真源：解析、序列化、规范化、校验与统计。
//
// 设计口径（短剧优先，同时兼容剧集/电影/舞台剧）：
// - 纯文本、行式结构，作者可直接读写；结构模式编辑面与源码模式共用同一份文件。
// - 单元头〔集〕/〔幕〕/〔片〕承载标题与来源指纹；场次头「场N [修饰] 内景 地点 时间」；
//   动作写「> 内容」；对白为「角色[（提示/画外音）]：台词」；独立表演提示写「（提示）」；
//   旁白/画外音、字幕、音效、音乐、镜头分别写「旁白：」「字幕：」「音效：」「音乐：」「镜头：」；
//   制作级要素「美术：」「造型：」「道具：」「特效：」随正文导出，供拍摄/动漫制作只读正文即可执行；
//   转场写「-> 内容」；粘贴稿中旧写法（△/▲/→ 或 动作：/转场：/切至：）仍宽容识别，落盘统一归一为 > / ->。
// - 解析器对粘贴稿宽容（未标记行按动作兜底、缺失场号自动补号），对结构性错误给行号；
//   写入工具在解析后用 normalizeScriptContent 归一，作者手编不强制改写。
// - 字数口径复用 shared/word-count（与编辑器状态栏、count_words 工具一致）；
//   预计时长只做展示/区间核对，按语速估算并标「约」，不冒充精确时长。
import { C } from './app-config.js'
import { splitChapterFileName } from './chapter-title.js'
import { normalizePathSegmentForCompare } from './rel-path.js'
import { countWords } from './word-count.js'
import type { WordRange } from './writing-range.js'

/** 剧本单元类型（〔集〕/〔幕〕/〔片〕/〔场〕） */
export type ScriptUnitKind = '集' | '幕' | '片' | '场' | '单元'

/** 剧本块类型：动作、对白、独立表演提示、转场、备注、旁白、字幕、音效、音乐、镜头，
 *  以及制作级要素（美术/场景灯光、角色造型与声线、关键道具、视觉特效） */
export type ScriptBlockType =
  | 'action'
  | 'dialogue'
  | 'parenthetical'
  | 'transition'
  | 'note'
  | 'narration'
  | 'subtitle'
  | 'sfx'
  | 'music'
  | 'shot'
  | 'art'
  | 'styling'
  | 'prop'
  | 'vfx'

/** 来源/产物链接（路径为小说根下相对路径，POSIX 分隔；hash 为内容指纹前缀，可空） */
export interface ScriptLinkRef {
  path: string
  hash: string
}

/** 剧本块（line 为源文件 1 起行号，供体检回执与编辑器跳转） */
export interface ScriptBlock {
  type: ScriptBlockType
  text: string
  /** 对白角色（仅 dialogue） */
  character?: string
  /** 表演提示（对白前的括号内容；仅 dialogue） */
  parenthetical?: string
  /** 元素前缀标签（旁白/画外音/字幕/镜头等元素的原始标签；缺省按类型规范名输出） */
  label?: string
  line: number
}

/** 场次头解析结果（解析不出的字段留空，原行保留在 raw） */
export interface ScriptSceneHeading {
  /** 场次修饰（闪回/回忆/梦境/蒙太奇/空镜/插入/连续/同时等；无为空串） */
  modifier: string
  interior: string
  location: string
  time: string
  raw: string
}

/** 场次 */
export interface ScriptScene {
  number: number
  heading: ScriptSceneHeading
  cast: string[]
  blocks: ScriptBlock[]
  /** 源文件 1 起起止行（含端点） */
  startLine: number
  endLine: number
  words: number
  /** 本场预计时长（秒，按 wordsPerMinute 估算） */
  estimatedSeconds: number
}

/** 剧本头（单元类型、标题、来源/产物链接、钩子与自定义字段） */
export interface ScriptHeader {
  unitKind: ScriptUnitKind | ''
  title: string
  sources: ScriptLinkRef[]
  novelized: ScriptLinkRef[]
  hooks: string[]
  fields: Record<string, string>
}

export type ScriptIssueSeverity = 'error' | 'warning'

export interface ScriptIssue {
  severity: ScriptIssueSeverity
  code: string
  message: string
  line: number
}

/** 剧本统计（字数口径与 countWords 一致；时长为估算） */
export interface ScriptStats {
  scenes: number
  words: number
  dialogueWords: number
  actionWords: number
  characters: string[]
  locations: string[]
  interiorScenes: number
  exteriorScenes: number
  estimatedSeconds: number
  estimatedMinutes: number
  /** 逐场预计时长（秒）：场号 + 估算秒数 */
  sceneDurations: Array<{ number: number; seconds: number }>
}

/** 完整剧本文档（解析结果 + 体检问题 + 统计） */
export interface ScriptDocument {
  header: ScriptHeader
  scenes: ScriptScene[]
  issues: ScriptIssue[]
  stats: ScriptStats
}

export interface ParseScriptOptions {
  /** 文件名（用于标题缺省时按 `NNNN-标题` 推导） */
  fileName?: string
  /** 外部标题兜底（wizard/工具按集生成时给出） */
  defaultTitle?: string
}

export interface ScriptRangeCheckItem {
  min: number | null
  max: number | null
  actual: number
  ok: boolean
}

/** 逐场时长核对结果：每一场预计秒数都必须落在单场时长区间内（默认 1-30 秒，可按作品调整；严格判定无容差） */
export interface ScriptSceneSecondsCheck {
  min: number | null
  max: number | null
  /** 全部场次都落在区间内（未配置单场区间时恒 true） */
  ok: boolean
  /** 最长一场的预计秒数 */
  longest: number
  /** 越界场次（场号与预计秒数） */
  violations: Array<{ number: number; seconds: number }>
}

/** 剧本区间核对：字数、单集时长（秒）、场数、逐场时长四族各自独立 */
export interface ScriptRangeCheck {
  words: ScriptRangeCheckItem
  seconds: ScriptRangeCheckItem
  scenes: ScriptRangeCheckItem
  sceneSeconds: ScriptSceneSecondsCheck
  ok: boolean
}

export interface ScriptRanges {
  words?: WordRange
  seconds?: WordRange
  scenes?: WordRange
  sceneSeconds?: WordRange
}

const UNIT_KINDS = new Set<string>(['集', '幕', '片', '场', '单元'])
const STRUCTURAL_LABELS = new Set([
  '人物', '角色', '出场人物', '登场人物', '出场', '地点', '时间', '备注', '注', '钩子', '转场', '切至', '动作',
  '改编自', '已小说化', '集', '幕', '片', '场', '单元',
  '旁白', '画外音', '内心独白', '独白', '内心', '画外', '字幕', '屏幕文字', '屏幕字幕', '画外字幕',
  '片头字幕', '片尾字幕', '花字', '音效', '效果音', '音乐', '配乐', '镜头', '景别', '运镜', '分镜',
  '美术', '场景美术', '场景环境', '环境', '置景', '灯光', '光影', '光线',
  '造型', '角色造型', '人物造型', '服装', '服装造型', '声线', '音色',
  '道具', '关键道具', '特效', '视效', '视觉效果',
])
const TIME_WORDS = new Set([
  '日', '夜', '晨', '昏', '早', '晚', '清晨', '早晨', '上午', '中午', '正午', '午后',
  '下午', '傍晚', '黄昏', '晚上', '夜晚', '深夜', '午夜', '半夜', '凌晨', '白天', '黑夜',
  '黎明', '拂晓', '日出', '日落', '日景', '夜景', '连续', '同时',
  '雨', '雨夜', '暴雨', '雷雨', '雪', '雪夜', '阴', '晴', '雾', '风',
])
const SCENE_MODIFIERS = new Set([
  '闪回', '回忆', '梦境', '幻觉', '幻想', '蒙太奇', '空镜', '空镜头', '插入', '插入镜头', '连续', '同时', '主观', '客观',
])
const META_RE = /^〔([^〕]+)〕\s*(.*)$/
const SCENE_HEADING_RE = /^场(?:景)?\s*(\d+)?\s*[：:、.．]?\s*(.*)$/
const INTERIOR_TOKEN_RE = /^(内景|外景|内外景|内\/外|外\/内|内外|内|外)$/
const NUMBERED_SCENE_HEADING_RE = /^(\d+)\s*[.、．]\s*(内景|外景|内外景|内\/外|外\/内|内外|内|外)\s*(.*)$/
// 对白：角色[（表演提示）]：台词。角色名排除括号与冒号，避免把「（低声）」当角色。
const DIALOGUE_RE = /^([^：:（(\s][^：:（(]{0,23})(?:[（(]([^）)]*)[）)])?\s*[：:]\s*(.*)$/
const PARENTHETICAL_LINE_RE = /^[（(]([^（）()]*)[）)]$/
const LEADING_PARENTHETICAL_RE = /^[（(]([^（）()]*)[）)]\s*/
// 非对白的独立元素行：前缀标签 + 冒号 + 内容（标签原件保留在 block.label）。
const ELEMENT_CUES: ReadonlyArray<{ type: ScriptBlockType; pattern: RegExp }> = [
  { type: 'narration', pattern: /^(旁白|画外音|内心独白|独白|内心|画外|O\.S\.|OS|V\.O\.|VO)[：:]\s*(.*)$/i },
  { type: 'subtitle', pattern: /^(字幕|屏幕文字|屏幕字幕|画外字幕|片头字幕|片尾字幕|花字)[：:]\s*(.*)$/ },
  { type: 'sfx', pattern: /^(音效|效果音|SFX)[：:]\s*(.*)$/i },
  { type: 'music', pattern: /^(音乐|配乐|BGM|MUSIC)[：:]\s*(.*)$/i },
  { type: 'shot', pattern: /^(镜头|景别|运镜|分镜)[：:]\s*(.*)$/ },
  { type: 'art', pattern: /^(美术|场景美术|场景环境|环境|置景|灯光|光影|光线)[：:]\s*(.*)$/ },
  { type: 'styling', pattern: /^(造型|角色造型|人物造型|服装|服装造型|声线|音色)[：:]\s*(.*)$/ },
  { type: 'prop', pattern: /^(道具|关键道具)[：:]\s*(.*)$/ },
  { type: 'vfx', pattern: /^(特效|视效|视觉效果|VFX)[：:]\s*(.*)$/i },
]
const CUE_DEFAULT_LABELS: Partial<Record<ScriptBlockType, string>> = {
  narration: '旁白',
  subtitle: '字幕',
  sfx: '音效',
  music: '音乐',
  shot: '镜头',
  art: '美术',
  styling: '造型',
  prop: '道具',
  vfx: '特效',
}
const LINK_HASH_RE = /^[0-9a-f]{6,64}$/i

function scriptCfg() {
  return C().writing.screenplay
}

function dirs() {
  return C().dirNames
}

function normaliseLines(content: string): string[] {
  return content
    .replace(/^\uFEFF/, '')
    .replace(/\r\n?/g, '\n')
    .split('\n')
}

function posix(relPath: string): string {
  return relPath.replace(/\\/g, '/')
}

function fileNameOf(relPath: string): string {
  const path = posix(relPath)
  return path.slice(path.lastIndexOf('/') + 1)
}

function stemOf(relPath: string): string {
  return fileNameOf(relPath).replace(/\.[^.]+$/, '')
}

/** 文件名是否剧本正文扩展名（大小写不敏感） */
export function isScriptFileName(fileName: string): boolean {
  const ext = dirs().screenplayBodyFileExt.toLowerCase()
  return fileName.toLowerCase().endsWith(ext)
}

/** 路径是否剧本正文（顶层 剧本/ 下的 .script）：写入闸门、编辑器路由与树图标共用 */
export function isScriptPath(relPath: string): boolean {
  if (!isScriptFileName(relPath)) return false
  const segments = posix(relPath).split('/').filter(segment => segment !== '' && segment !== '.')
  if (segments.length < 2) return false
  return normalizePathSegmentForCompare(segments[0]) === normalizePathSegmentForCompare(dirs().screenplayBody)
}

/** 路径是否位于某层 剧本/ 下且为 .script（含工作空间列表页的 `<作品目录>/剧本/x.script` 与
 *  `资料库/来源参考/剧本/x.script`）。注意写入闸门仍需顶层 `剧本/`：使用 isScriptPath。 */
export function isScriptBodyPath(relPath: string): boolean {
  if (!isScriptFileName(relPath)) return false
  const segments = posix(relPath).split('/').filter(segment => segment !== '' && segment !== '.')
  if (segments.length < 2) return false
  const body = normalizePathSegmentForCompare(dirs().screenplayBody)
  const outline = normalizePathSegmentForCompare(dirs().screenplayOutline)
  // 顶层 正文/、工作空间相对路径 <作品目录>/正文/ 与 来源剧本副本 资料库/来源参考/正文/ 均识
  return segments.slice(0, -1).some(segment => normalizePathSegmentForCompare(segment) === body)
    && !segments.slice(0, -1).some(segment => normalizePathSegmentForCompare(segment) === outline)
}

/** 路径是否位于某层 集纲/ 下任意文件（顶层 集纲/、工作空间列表页与 来源剧本/集纲/ 副本均识） */
export function isScriptOutlineBodyPath(relPath: string): boolean {
  const segments = posix(relPath).split('/').filter(segment => segment !== '' && segment !== '.')
  if (segments.length < 2) return false
  const outline = normalizePathSegmentForCompare(dirs().screenplayOutline)
  const body = normalizePathSegmentForCompare(dirs().screenplayBody)
  return segments.slice(0, -1).some(segment => normalizePathSegmentForCompare(segment) === outline)
    && !segments.slice(0, -1).some(segment => normalizePathSegmentForCompare(segment) === body)
}

/** 路径是否剧本大纲（顶层 集纲/ 下任意文件；写入与锚点判定兼容来源副本请用 isScriptOutlineBodyPath） */
export function isScriptOutlinePath(relPath: string): boolean {
  const segments = posix(relPath).split('/').filter(segment => segment !== '' && segment !== '.')
  if (segments.length < 2) return false
  return normalizePathSegmentForCompare(segments[0]) === normalizePathSegmentForCompare(dirs().screenplayOutline)
}

/** 剧本正文同 stem 的候选大纲路径（集纲/ 下 .md/.mind/.tl；调用方按磁盘存在性取首个命中）。
 *  保持正文目录前缀（<前缀>/正文/... → <前缀>/集纲/...）：顶层与 来源剧本 副本通用。 */
export function scriptOutlineCandidates(scriptRelPath: string): string[] {
  const d = dirs()
  const segments = posix(scriptRelPath).split('/').filter(segment => segment !== '' && segment !== '.')
  if (segments.length < 2) return []
  const bodyDir = normalizePathSegmentForCompare(d.screenplayBody)
  const bodyIndex = segments.findIndex(segment => normalizePathSegmentForCompare(segment) === bodyDir)
  if (bodyIndex < 0) return []
  const prefix = segments.slice(0, bodyIndex)
  // 保留剧本目录下的分组子目录：剧本/第一卷/0001-x.script → 集纲/第一卷/0001-x.*
  const middle = segments.slice(bodyIndex + 1, -1)
  const stem = stemOf(scriptRelPath)
  const formats = C().outlineFormats
  return [formats.markdown.ext, formats.mind.ext, formats.timeline.ext]
    .map(ext => [...prefix, d.screenplayOutline, ...middle, `${stem}${ext}`].join('/'))
}

/** 集纲/NNNN-标题.* → 剧本/NNNN-标题.script（同构映射；保留来源副本前缀，用于工作流锚点） */
export function scriptBodyPathForOutline(outlineRelPath: string): string | null {
  const d = dirs()
  const segments = posix(outlineRelPath).split('/').filter(segment => segment !== '' && segment !== '.')
  const outlineDir = normalizePathSegmentForCompare(d.screenplayOutline)
  const outlineIndex = segments.findIndex(segment => normalizePathSegmentForCompare(segment) === outlineDir)
  if (outlineIndex < 0 || segments.length - outlineIndex < 2) return null
  const prefix = segments.slice(0, outlineIndex)
  const middle = segments.slice(outlineIndex + 1, -1)
  const stem = stemOf(outlineRelPath)
  return [...prefix, d.screenplayBody, ...middle, `${stem}${d.screenplayBodyFileExt}`].join('/')
}

function singleLine(value: string): string {
  return value.replace(/\r\n?|\n/g, ' ')
}

function sceneHeadingText(scene: ScriptScene): string {
  return singleLine([`场${scene.number}`, scene.heading.modifier, scene.heading.interior, scene.heading.location, scene.heading.time]
    .filter(part => part.trim() !== '')
    .join(' '))
}

function parseMetaLine(line: string): { key: string; value: string } | null {
  const matched = line.match(META_RE)
  if (!matched) return null
  return { key: matched[1].trim(), value: matched[2].trim() }
}

function splitLink(value: string): ScriptLinkRef {
  const trimmed = value.trim().replace(/[，,；;]+$/, '')
  const parts = trimmed.split(/\s+/)
  const last = parts[parts.length - 1] ?? ''
  if (parts.length > 1 && LINK_HASH_RE.test(last)) {
    return { path: parts.slice(0, -1).join(' '), hash: last.toLowerCase() }
  }
  return { path: trimmed, hash: '' }
}

function splitCast(value: string): string[] {
  const names = value
    .split(/[、，,；;/／]+/)
    .map(name => name.trim())
    .filter(name => name !== '')
  return [...new Set(names)]
}

/** 场景头解析：场N 内景/外景 地点 时间；兼容 `场1 内景·地点·夜` 与 `1. 内景 地点 夜`，
 *  以及场次修饰 `闪回/回忆/梦境/蒙太奇/空镜/插入/连续/同时`（前缀或末尾括号）。 */
function parseSceneHeading(line: string): { offset: number; rest: string } | null {
  // 场/场景后直接跟非数字、非空白、非分隔符的字符（场X、场A）不是合法场次头
  if (/^场(?:景)?[^\s\d：:、.．]/.test(line)) return null
  const numbered = line.match(NUMBERED_SCENE_HEADING_RE)
  if (numbered) return { offset: Number.parseInt(numbered[1], 10), rest: `${numbered[2] ?? ''} ${numbered[3] ?? ''}`.trim() }
  const matched = line.match(SCENE_HEADING_RE)
  if (!matched) return null
  const number = matched[1] === undefined || matched[1] === '' ? null : Number.parseInt(matched[1], 10)
  return { offset: number === null ? -1 : number, rest: matched[2] ?? '' }
}

function isTimeToken(token: string): boolean {
  const parts = token.split(/[\/／]/).filter(part => part !== '')
  return parts.length > 0 && parts.every(part => TIME_WORDS.has(part))
}

function parseHeadingFields(raw: string): ScriptSceneHeading {
  let rest = raw.trim()
  let modifier = ''
  const trailing = rest.match(/^(.*?)\s*[（(]([^）)]+)[）)]\s*$/)
  if (trailing && SCENE_MODIFIERS.has(trailing[2].trim())) {
    modifier = trailing[2].trim()
    rest = trailing[1].trim()
  }
  let interior = ''
  const dotParts = rest.split(/\s*[·•]\s*/).map(part => part.trim()).filter(part => part !== '')
  const dotInteriorIndex = dotParts.findIndex(part => INTERIOR_TOKEN_RE.test(part))
  if (dotParts.length >= 2 && dotInteriorIndex >= 0) {
    const before = dotParts.slice(0, dotInteriorIndex).join(' ')
    if (before) modifier = modifier ? `${before} ${modifier}` : before
    interior = normaliseInterior(dotParts[dotInteriorIndex] ?? '')
    rest = dotParts.slice(dotInteriorIndex + 1).join(' ')
  } else {
    // 结构模式允许自由输入修饰语；场号后到内外景 token 之间的词统一视为修饰，
    // 不再只认 SCENE_MODIFIERS 白名单（否则长修饰/自定义修饰经保存重开会把整行解析错位）。
    const tokens = rest.split(/\s+/).filter(token => token !== '')
    const interiorIndex = tokens.findIndex(token => INTERIOR_TOKEN_RE.test(token))
    if (interiorIndex >= 0) {
      const before = tokens.slice(0, interiorIndex).join(' ')
      if (before) modifier = modifier ? `${before} ${modifier}` : before
      interior = normaliseInterior(tokens[interiorIndex] ?? '')
      rest = tokens.slice(interiorIndex + 1).join(' ')
    }
  }
  const tokens = rest.split(/\s+/).filter(token => token !== '')
  let location = rest.trim()
  let time = ''
  if (tokens.length === 1) {
    // 结构编辑器新建场次可以先不填地点：`场3 内景 夜` 的「夜」是时间而非地点
    if (isTimeToken(tokens[0] ?? '')) {
      location = ''
      time = tokens[0] ?? ''
    }
  } else if (tokens.length >= 2) {
    // 格式契约是「地点 时间」：右侧连续的时间词（如「夜 雨」/「日/夜」）整体归时间；
    // 末 token 不是已知时间词时仍按自由文本时间兜底（保持任意时间文本往返不并入地点）
    let splitIndex = tokens.length
    while (splitIndex > 0 && isTimeToken(tokens[splitIndex - 1] ?? '')) splitIndex -= 1
    if (splitIndex === tokens.length) {
      location = tokens.slice(0, -1).join(' ')
      time = tokens[tokens.length - 1] ?? ''
    } else {
      location = tokens.slice(0, splitIndex).join(' ')
      time = tokens.slice(splitIndex).join(' ')
    }
  }
  return { modifier, interior, location, time, raw: raw.trim() }
}

function normaliseInterior(value: string): string {
  if (value === '内') return '内景'
  if (value === '外') return '外景'
  if (value === '内外' || value === '内/外' || value === '外/内') return '内外景'
  return value
}

/** 去掉转场行前缀（-> / → / 切至 / 转场），只留转场内容：落盘统一序列化为「-> 内容」 */
function stripTransitionCue(value: string): string {
  return value.trim().replace(/^(?:切至|转场)(?:[：:]\s*|\s+)/, '').trim()
}

function matchElementCue(line: string): { type: ScriptBlockType; label: string; text: string } | null {
  for (const cue of ELEMENT_CUES) {
    const matched = line.match(cue.pattern)
    if (matched) return { type: cue.type, label: matched[1].trim(), text: (matched[2] ?? '').trim() }
  }
  return null
}

function blockLabel(block: ScriptBlock): string {
  return block.label?.trim() || CUE_DEFAULT_LABELS[block.type] || ''
}

function blockWords(block: ScriptBlock): number {
  if (block.type === 'dialogue') return countWords(`${block.character ?? ''}${block.parenthetical ?? ''}${block.text}`)
  if (block.type === 'narration') return countWords(`${block.label ?? ''}${block.text}`)
  return countWords(block.text)
}

function sceneWords(scene: ScriptScene): number {
  return countWords(sceneHeadingText(scene)) + scene.blocks.reduce((total, block) => total + blockWords(block), 0)
}

function issue(issues: ScriptIssue[], severity: ScriptIssueSeverity, code: string, message: string, line: number): void {
  issues.push({ severity, code, message, line })
}

function sceneSecondsEstimate(words: number): number {
  if (words <= 0) return 0
  const wpm = Math.max(1, scriptCfg().wordsPerMinute)
  return Math.max(1, Math.round((words / wpm) * 60))
}

function finaliseScene(scene: ScriptScene, endLine: number): ScriptScene {
  const words = sceneWords(scene)
  return { ...scene, endLine, words, estimatedSeconds: sceneSecondsEstimate(words) }
}

/** 解析剧本文本（纯函数，不抛内容错误；结构性错误进 issues） */
export function parseScript(content: string, options: ParseScriptOptions = {}): ScriptDocument {
  const lines = normaliseLines(content)
  const issues: ScriptIssue[] = []
  const header: ScriptHeader = { unitKind: '', title: '', sources: [], novelized: [], hooks: [], fields: {} }
  const scenes: ScriptScene[] = []
  let current: ScriptScene | null = null
  let lastNumber = 0
  const seenNumbers = new Set<number>()
  let inHeader = true

  const finaliseCurrent = (endLine: number) => {
    if (current) {
      scenes.push(finaliseScene(current, endLine))
      current = null
    }
  }

  for (let index = 0; index < lines.length; index++) {
    const lineNo = index + 1
    const rawLine = lines[index]
    const line = rawLine.trim()
    if (line === '') continue

    const meta = parseMetaLine(line)
    if (meta) {
      if (inHeader) {
        if (UNIT_KINDS.has(meta.key)) {
          header.unitKind = meta.key as ScriptUnitKind
          if (!header.title) header.title = meta.value
        } else if (meta.key === '改编自') {
          header.sources.push(splitLink(meta.value))
        } else if (meta.key === '已小说化') {
          header.novelized.push(splitLink(meta.value))
        } else if (meta.key === '钩子') {
          if (meta.value) header.hooks.push(meta.value)
        } else {
          header.fields[meta.key] = meta.value
        }
        continue
      }
      // 场景内的〔注〕是备注；其它元数据行宽容处理成备注并提示
      if (meta.key === '注') {
        current?.blocks.push({ type: 'note', text: meta.value, line: lineNo })
        continue
      }
      issue(issues, 'warning', 'metadata-after-scene', `元数据「${meta.key}」出现在场次之后，已按备注处理`, lineNo)
      current?.blocks.push({ type: 'note', text: `${meta.key}：${meta.value}`, line: lineNo })
      continue
    }

    const sceneMatch = parseSceneHeading(line)
    if (sceneMatch) {
      finaliseCurrent(index)
      inHeader = false
      const explicit = sceneMatch.offset >= 0
      const number = explicit ? sceneMatch.offset : lastNumber + 1
      if (seenNumbers.has(number)) {
        issue(issues, 'error', 'scene-number-duplicate', `场号 ${number} 重复`, lineNo)
      }
      seenNumbers.add(number)
      lastNumber = Math.max(lastNumber, number)
      current = {
        number,
        heading: parseHeadingFields(sceneMatch.rest),
        cast: [],
        blocks: [],
        startLine: lineNo,
        endLine: lineNo,
        words: 0,
        estimatedSeconds: 0,
      }
      continue
    }

    // 以「场」开头且带内外景结构的畸形场次头给明确错误；普通动作/角色行（场记：/场内…/场景一转…）按内容解析
    if (/^场(?:景)?[^\s\d：:、.．]\S*\s+(?:内景|外景|内外景|内\/外|外\/内|内外|内|外)(?:\s|$)/.test(line)) {
      issue(issues, 'error', 'scene-heading-invalid', '场次头格式无效，应为「场N 内景/外景 地点 时间」', lineNo)
    }

    if (!current) {
      if (!header.title) header.title = line
      else issue(issues, 'warning', 'preamble-ignored', '首个场次前的非元数据行将被忽略', lineNo)
      continue
    }

    const castMatch = line.match(/^(人物|角色|出场人物|登场人物|出场)[：:]\s*(.*)$/)
    if (castMatch) {
      for (const name of splitCast(castMatch[2] ?? '')) {
        if (!current.cast.includes(name)) current.cast.push(name)
      }
      continue
    }

    if (line.startsWith('->')) {
      current.blocks.push({ type: 'transition', text: stripTransitionCue(line.replace(/^->\s*/, '')), line: lineNo })
      continue
    }
    if (line.startsWith('→')) {
      current.blocks.push({ type: 'transition', text: stripTransitionCue(line.replace(/^→\s*/, '')), line: lineNo })
      continue
    }
    const transitionMatch = line.match(/^(?:切至|转场)(?:[：:]\s*(.*)|\s+(.*))$/)
    if (transitionMatch) {
      current.blocks.push({ type: 'transition', text: stripTransitionCue(transitionMatch[1] ?? transitionMatch[2] ?? ''), line: lineNo })
      continue
    }

    const parenthetical = line.match(PARENTHETICAL_LINE_RE)
    if (parenthetical) {
      current.blocks.push({ type: 'parenthetical', text: parenthetical[1]?.trim() ?? '', line: lineNo })
      continue
    }

    if (line.startsWith('>')) {
      current.blocks.push({ type: 'action', text: line.replace(/^>\s*/, ''), line: lineNo })
      continue
    }
    const actionCue = line.match(/^动作[：:]\s*(.*)$/)
    if (actionCue) {
      current.blocks.push({ type: 'action', text: (actionCue[1] ?? '').trim(), line: lineNo })
      continue
    }
    // 粘贴稿宽容：旧稿的动作符号仍识别，归一化/落盘统一输出「> 内容」
    if (/^[△▲]/.test(line)) {
      current.blocks.push({ type: 'action', text: line.replace(/^[△▲]\s*/, ''), line: lineNo })
      continue
    }

    const elementCue = matchElementCue(line)
    if (elementCue) {
      current.blocks.push({ type: elementCue.type, text: elementCue.text, label: elementCue.label, line: lineNo })
      continue
    }

    // 结构编辑器新建的对白块可以先空着角色（甚至整块为空）：`：台词` / `（提示）：台词` / `：`
    // 仍应回读为对白块，否则一次保存/重开就会被误判成动作并破坏块序列
    const emptyCue = line.match(/^(?:[（(]([^）)]*)[）)])?\s*[：:]\s*(.*)$/)
    if (emptyCue) {
      const parenthetical = emptyCue[1]?.trim() ?? ''
      const speech = (emptyCue[2] ?? '').trim()
      current.blocks.push({
        type: 'dialogue',
        character: '',
        text: speech,
        ...(parenthetical ? { parenthetical } : {}),
        line: lineNo,
      })
      continue
    }

    const dialogue = line.match(DIALOGUE_RE)
    if (dialogue && isScriptDialogueCue(dialogue[1].trim())) {
      const character = dialogue[1].trim()
      const cueParenthetical = dialogue[2]?.trim() ?? ''
      const speech = dialogue[3] ?? ''
      const innerParenthetical = speech.match(LEADING_PARENTHETICAL_RE)
      const block: ScriptBlock = {
        type: 'dialogue',
        character,
        text: innerParenthetical ? speech.slice(innerParenthetical[0].length).trim() : speech.trim(),
        ...(cueParenthetical || innerParenthetical
          ? { parenthetical: cueParenthetical || (innerParenthetical?.[1]?.trim() ?? '') }
          : {}),
        line: lineNo,
      }
      if (current.cast.length > 0 && !current.cast.includes(character)) {
        issue(issues, 'warning', 'dialogue-character-not-in-cast', `角色「${character}」不在本场人物表中`, lineNo)
      }
      if (block.text.length > 300) {
        issue(issues, 'warning', 'dialogue-too-long', `对白超过 300 字（${block.text.length} 字），建议拆成多句或分场`, lineNo)
      }
      current.blocks.push(block)
      continue
    }

    current.blocks.push({ type: 'action', text: line, line: lineNo })
  }

  finaliseCurrent(lines.length)

  if (!header.title) {
    const baseFileName = options.fileName?.replace(/\\/g, '/').split('/').pop() ?? ''
    const fallback = options.defaultTitle?.trim()
      || (baseFileName ? splitChapterFileName(baseFileName).title : '')
    if (fallback) header.title = fallback
    else issue(issues, 'warning', 'missing-title', '缺少剧本标题（在文件首行写「〔集〕第N集 标题」）', 1)
  }
  if (scenes.length === 0) {
    issue(issues, 'error', 'no-scenes', '剧本没有任何场次（至少需要一场「场1 内景 地点 时间」）', 1)
  }
  for (const scene of scenes) {
    if (scene.blocks.length === 0) {
      issue(issues, 'warning', 'scene-empty', `场${scene.number} 没有动作或对白`, scene.startLine)
    }
  }

  const stats = computeStats(scenes, countWords(content))
  return { header, scenes, issues, stats }
}

/** 对白角色段判定（解析器与源码高亮共用）：结构标签、带标点或旧符号开头的行不是对白角色 */
export function isScriptDialogueCue(value: string): boolean {
  if (STRUCTURAL_LABELS.has(value)) return false
  if (/[。！？，、；：〔〕（）()]/.test(value)) return false
  if (/^(场|>|->|▲|△|→)/.test(value)) return false
  return true
}

function computeStats(scenes: ScriptScene[], totalWords: number): ScriptStats {
  const characters = new Set<string>()
  const locations = new Set<string>()
  let dialogueWords = 0
  let actionWords = 0
  let interiorScenes = 0
  let exteriorScenes = 0
  for (const scene of scenes) {
    for (const name of scene.cast) characters.add(name)
    if (scene.heading.location) locations.add(scene.heading.location)
    if (scene.heading.interior.includes('内')) interiorScenes++
    if (scene.heading.interior.includes('外')) exteriorScenes++
    for (const block of scene.blocks) {
      if (block.type === 'dialogue') {
        dialogueWords += blockWords(block)
        if (block.character) characters.add(block.character)
      } else if (block.type === 'narration') {
        dialogueWords += blockWords(block)
      } else if (block.type === 'action' || block.type === 'parenthetical' || block.type === 'subtitle'
        || block.type === 'sfx' || block.type === 'music' || block.type === 'shot'
        || block.type === 'art' || block.type === 'styling' || block.type === 'prop' || block.type === 'vfx') {
        actionWords += blockWords(block)
      }
    }
  }
  const wpm = Math.max(1, scriptCfg().wordsPerMinute)
  // 单集预计时长按全文口径（与既有 totalWords 一致：含标题/头部/人物表）
  const estimatedSeconds = totalWords > 0 ? Math.max(1, Math.round((totalWords / wpm) * 60)) : 0
  const sceneDurations = scenes.map(scene => ({
    number: scene.number,
    seconds: scene.estimatedSeconds,
  }))
  return {
    scenes: scenes.length,
    words: totalWords,
    dialogueWords,
    actionWords,
    characters: [...characters].sort((a, b) => a.localeCompare(b, 'zh-Hans-CN')),
    locations: [...locations].sort((a, b) => a.localeCompare(b, 'zh-Hans-CN')),
    interiorScenes,
    exteriorScenes,
    estimatedSeconds,
    estimatedMinutes: Math.round((estimatedSeconds / 60) * 10) / 10,
    sceneDurations,
  }
}

/** 单块的标准落盘行形态（剧本序列化、TXT 导出与结构预览共用同一实现） */
export function formatScriptBlock(block: ScriptBlock): string {
  const text = singleLine(block.text)
  if (block.type === 'action') return `> ${text}`
  if (block.type === 'dialogue') {
    const character = singleLine(block.character ?? '')
    const parenthetical = block.parenthetical ? `（${singleLine(block.parenthetical)}）` : ''
    return `${character}${parenthetical}：${text}`
  }
  if (block.type === 'parenthetical') return `（${text}）`
  if (block.type === 'transition') return `-> ${text}`
  if (block.type === 'note') return `〔注〕${text}`
  return `${singleLine(blockLabel(block))}：${text}`
}

/** 序列化（唯一落盘形态）：头部字段 → 场次 → 块；空行只作可读分隔，解析时忽略 */
export function serializeScript(doc: ScriptDocument): string {
  const lines: string[] = []
  const title = singleLine(doc.header.title)
  if (doc.header.unitKind) lines.push(`〔${doc.header.unitKind}〕${title}`)
  else if (title) lines.push(title)
  for (const source of doc.header.sources) {
    const path = singleLine(source.path)
    const hash = singleLine(source.hash)
    lines.push(`〔改编自〕${path}${hash ? ` ${hash}` : ''}`)
  }
  for (const target of doc.header.novelized) {
    const path = singleLine(target.path)
    const hash = singleLine(target.hash)
    lines.push(`〔已小说化〕${path}${hash ? ` ${hash}` : ''}`)
  }
  for (const hook of doc.header.hooks) {
    const text = singleLine(hook)
    if (text) lines.push(`〔钩子〕${text}`)
  }
  for (const [key, value] of Object.entries(doc.header.fields)) {
    lines.push(`〔${singleLine(key)}〕${singleLine(value)}`)
  }
  if (lines.length > 0) lines.push('')

  for (const scene of doc.scenes) {
    lines.push(sceneHeadingText(scene))
    if (scene.cast.length > 0) lines.push(`人物：${singleLine(scene.cast.join('、'))}`)
    for (const block of scene.blocks) lines.push(formatScriptBlock(block))
    lines.push('')
  }
  return `${lines.join('\n').replace(/[ \t]+$/gm, '').replace(/\n+$/, '')}\n`
}

/**
 * 归一化：解析后重排场号、清理空块、统一序列化。
 * 供 AI 写入工具使用；作者手动编辑不经过本函数（编辑器只做体检，不改作者原文）。
 */
export function normalizeScriptContent(content: string, options: ParseScriptOptions & { renumber?: boolean } = {}): string {
  const doc = parseScript(content, options)
  const scenes = doc.scenes.map((scene, index) => ({
    ...scene,
    number: options.renumber === false ? scene.number : index + 1,
    blocks: scene.blocks.filter(block => block.text.trim() !== '' || block.type === 'dialogue'),
  }))
  return serializeScript({ ...doc, scenes })
}

/** 单场预计秒数是否落在单场区间内（严格上下限，无容差）；未配置区间视为通过 */
export function isSceneSecondsWithinRange(seconds: number, range: WordRange | null | undefined): boolean {
  return !range || (seconds >= range.min && seconds <= range.max)
}

/** 逐场时长核对：配置了 sceneSeconds 时逐场判断（任一场越界即 ok=false） */
export function checkSceneSeconds(
  durations: ReadonlyArray<{ number: number; seconds: number }>,
  range: WordRange | undefined,
): ScriptSceneSecondsCheck {
  const longest = durations.reduce((max, item) => Math.max(max, item.seconds), 0)
  if (!range) return { min: null, max: null, ok: true, longest, violations: [] }
  const violations = durations.filter(item => !isSceneSecondsWithinRange(item.seconds, range))
  return {
    min: range.min,
    max: range.max,
    ok: violations.length === 0,
    longest,
    violations: violations.map(item => ({ number: item.number, seconds: item.seconds })),
  }
}

/** 四项区间失败说明（工具回执与校验技能共用文案）：全部通过返回空数组 */
export function describeScriptRangeFailures(check: ScriptRangeCheck): string[] {
  const failures: string[] = []
  if (!check.words.ok) failures.push(`字数 ${check.words.actual} 不在 ${check.words.min ?? '-'}–${check.words.max ?? '-'} 区间`)
  if (!check.seconds.ok) failures.push(`时长 ${check.seconds.actual} 秒 不在 ${check.seconds.min ?? '-'}–${check.seconds.max ?? '-'} 秒区间`)
  if (!check.scenes.ok) failures.push(`场数 ${check.scenes.actual} 不在 ${check.scenes.min ?? '-'}–${check.scenes.max ?? '-'} 场区间`)
  if (!check.sceneSeconds.ok) {
    const detail = check.sceneSeconds.violations.map(item => `场${item.number}=${item.seconds}秒`).join('、')
    failures.push(`单场时长越界（${check.sceneSeconds.min ?? '-'}–${check.sceneSeconds.max ?? '-'} 秒）：${detail}`)
  }
  return failures
}

/** 区间核对（字数/时长/场数/逐场时长）：工具回执、编辑器状态条与工作流判定共用 */
export function checkScriptRanges(stats: ScriptStats, ranges: ScriptRanges): ScriptRangeCheck {
  const item = (range: WordRange | undefined, actual: number): ScriptRangeCheckItem => ({
    min: range?.min ?? null,
    max: range?.max ?? null,
    actual,
    ok: !range || (actual >= range.min && actual <= range.max),
  })
  const words = item(ranges.words, stats.words)
  const seconds = item(ranges.seconds, stats.estimatedSeconds)
  const scenes = item(ranges.scenes, stats.scenes)
  const sceneSeconds = checkSceneSeconds(stats.sceneDurations ?? [], ranges.sceneSeconds)
  return { words, seconds, scenes, sceneSeconds, ok: words.ok && seconds.ok && scenes.ok && sceneSeconds.ok }
}

/** 剧本区间值解析：兼容项目设定里的单值区间（a-a，目标值明确时 min=max），其余口径与字数区间一致 */
function parseScriptRange(value: string | null | undefined): WordRange | null {
  if (typeof value !== 'string') return null
  const parts = value.trim().split(C().writing.rangeSeparator)
  if (parts.length !== 2) return null
  const [rawMin, rawMax] = parts
  if (!/^\d+$/.test(rawMin) || !/^\d+$/.test(rawMax)) return null
  const min = Number(rawMin)
  const max = Number(rawMax)
  if (!Number.isSafeInteger(min) || !Number.isSafeInteger(max)) return null
  if (min > max || max > C().writing.rangeMaxValue) return null
  return { min, max }
}

/** 生效区间：落盘值合法时使用，否则回退出厂默认；出厂默认损坏时按无上限兜底 */
export function effectiveScriptRanges(
  rawWords?: string | null,
  rawSeconds?: string | null,
  rawScenes?: string | null,
  rawSceneSeconds?: string | null,
): ScriptRanges {
  const cfg = scriptCfg()
  const words = parseScriptRange(rawWords) ?? parseScriptRange(cfg.defaultEpisodeWords) ?? undefined
  const seconds = parseScriptRange(rawSeconds) ?? parseScriptRange(cfg.defaultEpisodeSeconds) ?? undefined
  const scenes = parseScriptRange(rawScenes) ?? parseScriptRange(cfg.defaultSceneCount) ?? undefined
  const sceneSeconds = parseScriptRange(rawSceneSeconds) ?? parseScriptRange(cfg.defaultSceneSeconds) ?? undefined
  return { words, seconds, scenes, sceneSeconds }
}

/** 时长展示：90 秒 → 1 分 30 秒；只用于状态条/体检回执 */
export function formatScriptDuration(seconds: number): string {
  if (seconds <= 0) return '0 秒'
  if (seconds < 60) return `${seconds} 秒`
  const minutes = Math.floor(seconds / 60)
  const rest = seconds % 60
  return rest === 0 ? `${minutes} 分钟` : `${minutes} 分 ${rest} 秒`
}

/** 剧本文件名 → 集/场号（复用章节号契约；解析不出返回 null） */
export function parseScriptUnitNumber(fileName: string): number | null {
  return splitChapterFileName(fileName).number
}

/** 剧本文件名 → 标题段（`0001-夜雨.script` → 夜雨） */
export function parseScriptUnitTitle(fileName: string): string {
  return splitChapterFileName(fileName).title
}

/** 剧本文件渲染标题：优先头部标题，缺省按集号+文件名标题装配 */
export function scriptDisplayTitle(doc: ScriptDocument, fileName?: string): string {
  if (doc.header.title) return doc.header.title
  if (!fileName) return ''
  const number = parseScriptUnitNumber(fileName)
  const title = parseScriptUnitTitle(fileName)
  const unit = number === null ? '' : scriptCfg().unitLabel.replace('{n}', String(number))
  return [unit, title].filter(part => part !== '').join(' ')
}
