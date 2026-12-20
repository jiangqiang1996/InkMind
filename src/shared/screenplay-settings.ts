// 剧本设定（设计/剧本设定/00-剧本设定.md）解析与剧本项目路径单一来源。
//
// 口径（与小说目录同构，不出现顶层 剧本/ 一层）：
// - 设计/剧本设定/00-剧本设定.md
// - 设计/角色设计/角色表.md
// - 设计/视觉资产/{00-资产索引.md,角色/,场景/,道具/}
// - 总纲/（一季总纲）
// - 集纲/（每 x 集大纲，x 可为 1 至任意正整数）
// - 正文/（分集 .script）
// - 伏笔/连续性台账.md
// - 资料库/
//
// 剧本设定是项目级目标真源：形态/画幅/集数/单集时长/单集字数/每集场数/单场时长/
// 大纲分组（x）都由作者在该文件填写；全局写作参数只作为缺省区间兜底。
import { C } from './app-config.js'
import type { WordRange } from './writing-range.js'

export type ScreenplayVisualAssetKind = 'character' | 'scene' | 'prop'

function inPrefix(prefix: string | undefined, ...segments: string[]): string {
  return [...(prefix ? prefix.split('/').filter(Boolean) : []), ...segments].join('/')
}

export function screenplaySettingsDir(prefix?: string): string {
  return inPrefix(prefix, C().dirNames.design, C().dirNames.screenplaySettingsDir)
}

export function screenplaySettingsPath(prefix?: string): string {
  return inPrefix(prefix, C().dirNames.design, C().dirNames.screenplaySettingsDir, C().dirNames.screenplaySettingsFile)
}

export function screenplayCharacterPath(prefix?: string): string {
  return inPrefix(prefix, C().dirNames.design, C().dirNames.characterDesign, C().dirNames.screenplayCharacterFile)
}

export function screenplayContinuityPath(prefix?: string): string {
  return inPrefix(prefix, C().dirNames.foreshadow, C().dirNames.screenplayContinuityFile)
}

export function screenplayVisualAssetsDir(): string {
  return `${C().dirNames.design}/${C().dirNames.screenplayVisualAssetsDir}`
}

export function screenplayVisualAssetsSubdir(kind: ScreenplayVisualAssetKind): string {
  const d = C().dirNames
  const name = kind === 'character'
    ? d.screenplayVisualAssetsCharacterDir
    : kind === 'scene'
      ? d.screenplayVisualAssetsSceneDir
      : d.screenplayVisualAssetsPropDir
  return `${screenplayVisualAssetsDir()}/${name}`
}

export function screenplayVisualAssetsIndexPath(): string {
  return `${screenplayVisualAssetsDir()}/${C().dirNames.screenplayVisualAssetsIndexFile}`
}

export interface ScreenplayProjectSettings {
  /** 形态（短剧/剧集/电影/舞台剧/其它；不默认竖屏） */
  form: string
  /** 画幅/呈现（竖屏/横屏/舞台/其它；由作者填） */
  aspect: string
  seasons: string
  episodeCount: string
  /** 单集时长区间（秒） */
  episodeSeconds: WordRange | null
  /** 单集字数区间 */
  episodeWords: WordRange | null
  /** 每集场数区间 */
  sceneCount: WordRange | null
  /** 单场时长区间（秒） */
  sceneSeconds: WordRange | null
  /** 大纲分组：每 x 集一纲（1 至任意正整数；缺省按 1 处理） */
  outlineBatch: number | null
  /** 已解析的原始字段（键为去空白后的中文字段名） */
  fields: Record<string, string>
}

const EMPTY_SETTINGS: ScreenplayProjectSettings = {
  form: '',
  aspect: '',
  seasons: '',
  episodeCount: '',
  episodeSeconds: null,
  episodeWords: null,
  sceneCount: null,
  sceneSeconds: null,
  outlineBatch: null,
  fields: {},
}

function normalizeDigits(value: string): string {
  let out = ''
  for (const ch of value) {
    const code = ch.codePointAt(0) ?? 0
    if (code >= 0xff10 && code <= 0xff19) out += String.fromCodePoint(code - 0xff10 + 0x30)
    else out += ch
  }
  return out
}

function normalizeFieldKey(raw: string): string {
  return raw
    .replace(/^[\s#>*\-+]+/, '')
    .replace(/^\d+[.、]\s*/, '')
    .replace(/[（(].*?[)）]/g, '')
    .replace(/\*\*/g, '')
    .replace(/__/g, '')
    .replace(/[\s:：]/g, '')
    .trim()
}

function unwrapOuterParentheses(value: string): string | null {
  const open = value[0]
  const close = open === '（' ? '）' : open === '(' ? ')' : ''
  if (!close || value[value.length - 1] !== close) return null
  let depth = 0
  for (let index = 0; index < value.length; index++) {
    if (value[index] === open) depth += 1
    else if (value[index] === close) {
      depth -= 1
      if (depth === 0 && index < value.length - 1) return null
    }
  }
  return depth === 0 ? value.slice(1, -1).trim() : null
}

function stripValueDecorations(raw: string): string {
  let value = normalizeDigits(raw)
    .replace(/\*\*/g, '')
    .replace(/^[：:\s]+/, '')
    .trim()
  // 整个值被一对括号包住（如「（60-120 秒）」）先脱外层，再清除其余注释性括号组
  for (;;) {
    const unwrapped = unwrapOuterParentheses(value)
    if (
      unwrapped === null || unwrapped === '' || unwrapped === value
      || !/\d/.test(unwrapped)
      || !/^[\d\s.~～\-–—至到秒分钟小时minsecs]+$/i.test(unwrapped)
    ) break
    value = unwrapped
  }
  return value.replace(/[（(][^）)]*[)）]/g, '').replace(/^[：:\s]+/, '').trim()
}

/** 解析非负整数区间：支持「a-b」「a–b」「a~b」「a 至 b」，以及单值（单值按 min=max） */
export function parseFlexibleRange(raw: string, maxAllowed = Number.MAX_SAFE_INTEGER): WordRange | null {
  const value = stripValueDecorations(raw).replace(/[,\s]/g, '')
  if (!value) return null
  const match = /^(\d+)(?:[-–—~～至到](\d+))?/.exec(value)
  if (!match) return null
  const min = Number(match[1])
  const max = match[2] === undefined ? min : Number(match[2])
  if (!Number.isSafeInteger(min) || !Number.isSafeInteger(max) || min > max || max > maxAllowed) return null
  return { min, max }
}

/** 解析时长区间（返回秒）：支持秒与分钟单位（如 60-120 秒 / 60秒-120秒 / 1-2 分钟 /
 *  45分钟-60分钟 / 1分30秒-2分 / 1.5分钟 / 90秒） */
export function parseDurationSecondsRange(raw: string): WordRange | null {
  const cleaned = stripValueDecorations(raw).replace(/\s+/g, '').toLowerCase()
  if (!cleaned) return null
  const defaultUnitSeconds = /分|min/.test(cleaned) ? 60 : 1
  const parts = cleaned.split(/[-–—~～至到]/)
  if (parts.length === 0 || parts.length > 2 || parts.some(part => part === '')) return null
  const toSeconds = (token: string): number | null => {
    if (/^\d+(?:\.\d+)?$/.test(token)) return Number(token) * defaultUnitSeconds
    const matched = /^(?:(\d+(?:\.\d+)?)(?:分钟|分|min))?(?:(\d+(?:\.\d+)?)(?:秒钟|秒|s))?$/.exec(token)
    if (!matched || (!matched[1] && !matched[2])) return null
    return Number(matched[1] ?? 0) * 60 + Number(matched[2] ?? 0)
  }
  const min = toSeconds(parts[0] ?? '')
  const max = parts.length === 2 ? toSeconds(parts[1] ?? '') : min
  if (min === null || max === null || !Number.isFinite(min) || !Number.isFinite(max) || min > max) return null
  return { min, max }
}

function parseOutlineBatch(value: string): number | null {
  const cleaned = normalizeDigits(stripValueDecorations(value))
  const direct = /(\d+)/.exec(cleaned)
  if (direct) {
    const n = Number(direct[1])
    return Number.isSafeInteger(n) && n >= 1 ? n : null
  }
  return null
}

/** 解析 设计/剧本设定/00-剧本设定.md：宽容中英文冒号、全角数字与列表前缀；缺项留 null */
export function parseScreenplaySettings(markdown: string): ScreenplayProjectSettings {
  const result: ScreenplayProjectSettings = { ...EMPTY_SETTINGS, fields: {} }
  for (const rawLine of markdown.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').split('\n')) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    const matched = /^[\s>*\-+\d.、]*([^:：]+)[:：](.*)$/.exec(line)
    if (!matched) continue
    const key = normalizeFieldKey(matched[1])
    const value = (matched[2] ?? '').trim()
    if (!key || !value) continue
    result.fields[key] = value
    const plain = stripValueDecorations(value)
    if (key === '形态' || key === '目标形态' || key === '作品形态') result.form = plain
    else if (key === '画幅' || key === '画幅呈现' || key === '画幅/呈现' || key === '呈现') result.aspect = plain
    else if (key === '季数') result.seasons = plain
    else if (key === '总集数' || key === '集数') result.episodeCount = plain
    else if (key === '单集时长' || key === '单集时间' || key === '每集时长' || key === '每集时间') {
      result.episodeSeconds = parseDurationSecondsRange(value)
    } else if (key === '单集字数' || key === '每集字数') {
      result.episodeWords = parseFlexibleRange(value)
    } else if (key === '每集场数' || key === '单集场数' || key === '场数') {
      result.sceneCount = parseFlexibleRange(value)
    } else if (key === '单场时长' || key === '单场时间' || key === '每场时长' || key === '每场时间') {
      result.sceneSeconds = parseDurationSecondsRange(value)
    } else if (key === '大纲分组' || key === '每几集大纲' || key === '每x集大纲' || key === '每X集大纲' || key.includes('大纲分组')) {
      result.outlineBatch = parseOutlineBatch(value)
    }
  }
  return result
}

/** 合并全局缺省区间与项目设定：项目设定有效时覆盖全局区间 */
export function mergeScreenplayRanges(base: {
  words?: WordRange
  seconds?: WordRange
  scenes?: WordRange
  sceneSeconds?: WordRange
}, project: ScreenplayProjectSettings | null): {
  words?: WordRange
  seconds?: WordRange
  scenes?: WordRange
  sceneSeconds?: WordRange
} {
  return {
    ...(project?.episodeWords ? { words: project.episodeWords } : base.words ? { words: base.words } : {}),
    ...(project?.episodeSeconds ? { seconds: project.episodeSeconds } : base.seconds ? { seconds: base.seconds } : {}),
    ...(project?.sceneCount ? { scenes: project.sceneCount } : base.scenes ? { scenes: base.scenes } : {}),
    ...(project?.sceneSeconds ? { sceneSeconds: project.sceneSeconds } : base.sceneSeconds ? { sceneSeconds: base.sceneSeconds } : {}),
  }
}
