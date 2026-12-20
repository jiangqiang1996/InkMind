// 项目级写作参数（主进程唯一读写与生效解析入口）。
// 存储：<项目>/.inkmind/writing-params.json（仅保存项目显式覆盖字段；缺省 = 继承）。
// 生效（按字段独立）：项目覆盖 > 剧本 00-剧本设定.md 目标值 > 全局写作参数 > 出厂默认。
import { join } from 'node:path'
import { rm } from 'node:fs/promises'
import { C } from '../../shared/app-config.js'
import { INKMIND_DIR } from '../../shared/protocol.js'
import type { WorkKind } from '../../shared/work-kind.js'
import { formatWordRange, parseWordRange, type WordRange } from '../../shared/writing-range.js'
import { effectiveScriptRanges, type ScriptRanges } from '../../shared/script-format.js'
import { effectiveChapterWords } from '../../shared/writing-range.js'
import type {
  EffectiveWritingParamsTexts,
  ProjectWritingParams,
  ProjectWritingParamsPayload,
  ScreenplayWritingParamTexts,
  WritingParamSource,
  WritingParamSources,
} from '../../shared/project-writing-params.js'
import { writeTextAtomically } from '../fs/json-ops.js'
import { readTextIfExists } from '../fs/read-text.js'
import { detectProjectKind } from '../fs/project-kind.js'
import { loadScreenplayProjectSettings } from '../agent/screenplay-settings.js'
import { getChapterWordsSetting, getScreenplayRangesSetting } from './runtime-settings.js'

const PROJECT_WRITING_PARAMS_FILE = 'writing-params.json'
const SCREENPLAY_KEYS = ['seconds', 'words', 'scenes', 'sceneSeconds'] as const

export function projectWritingParamsPath(cwd: string): string {
  return join(cwd, INKMIND_DIR, PROJECT_WRITING_PARAMS_FILE)
}

function canonicalOrNull(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const parsed = parseWordRange(raw)
  return parsed ? formatWordRange(parsed) : null
}

function normalizeScreenplayOverride(raw: unknown): Partial<ScreenplayWritingParamTexts> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const source = raw as Record<string, unknown>
  const result: Partial<ScreenplayWritingParamTexts> = {}
  for (const key of SCREENPLAY_KEYS) {
    const value = canonicalOrNull(source[key])
    if (value !== null) result[key] = value
  }
  return result
}

function normalizeProjectOverrides(raw: unknown): ProjectWritingParams {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const source = raw as Record<string, unknown>
  const chapterWords = canonicalOrNull(source.chapterWords)
  const screenplay = normalizeScreenplayOverride(source.screenplay)
  return {
    ...(chapterWords !== null ? { chapterWords } : {}),
    ...(Object.keys(screenplay).length > 0 ? { screenplay } : {}),
  }
}

/** 读取项目覆盖（缺失/损坏/非法字段一律忽略 = 继承；不阻断工具调用） */
export async function readProjectWritingOverrides(cwd: string): Promise<ProjectWritingParams> {
  try {
    const raw = await readTextIfExists(projectWritingParamsPath(cwd))
    if (raw === null || !raw.trim()) return {}
    return normalizeProjectOverrides(JSON.parse(raw))
  } catch {
    return {}
  }
}

/** 保存项目覆盖（null/空串清除对应字段；非法区间与未知键点名拒绝；无覆盖项时删除文件） */
export async function saveProjectWritingOverrides(cwd: string, input: unknown): Promise<ProjectWritingParams> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('项目写作参数格式无效')
  const source = input as Record<string, unknown>
  const unknownTop = Object.keys(source).filter(key => key !== 'chapterWords' && key !== 'screenplay')
  if (unknownTop.length > 0) throw new Error(`项目写作参数不支持字段：${unknownTop.join('、')}`)
  const next: ProjectWritingParams = {}
  const chapterRaw = source.chapterWords
  if (chapterRaw !== undefined && chapterRaw !== null && chapterRaw !== '') {
    if (typeof chapterRaw !== 'string') throw new Error('章节字数区间必须是文本')
    const parsed = parseWordRange(chapterRaw)
    if (!parsed) throw new Error('章节字数区间必须是「下限-上限」形式的合法区间（如 2000-3000）')
    next.chapterWords = formatWordRange(parsed)
  }
  const screenplayRaw = source.screenplay
  if (screenplayRaw !== undefined && screenplayRaw !== null) {
    if (typeof screenplayRaw !== 'object' || Array.isArray(screenplayRaw)) throw new Error('剧本写作参数格式无效')
    const sp = screenplayRaw as Record<string, unknown>
    const unknownScreenplay = Object.keys(sp).filter(key => !(SCREENPLAY_KEYS as readonly string[]).includes(key))
    if (unknownScreenplay.length > 0) throw new Error(`剧本写作参数不支持字段：${unknownScreenplay.join('、')}`)
    const labels: Record<typeof SCREENPLAY_KEYS[number], string> = {
      seconds: '单集时长',
      words: '单集字数',
      scenes: '单集场数',
      sceneSeconds: '单场时长',
    }
    const screenplay: Partial<ScreenplayWritingParamTexts> = {}
    for (const key of SCREENPLAY_KEYS) {
      const raw = sp[key]
      if (raw === undefined || raw === null || raw === '') continue
      if (typeof raw !== 'string') throw new Error(`${labels[key]}区间必须是文本`)
      const parsed = parseWordRange(raw)
      if (!parsed) throw new Error(`${labels[key]}区间必须是「下限-上限」形式的合法区间（如 1-30）`)
      screenplay[key] = formatWordRange(parsed)
    }
    if (Object.keys(screenplay).length > 0) next.screenplay = screenplay
  }
  const path = projectWritingParamsPath(cwd)
  if (!next.chapterWords && !next.screenplay) {
    await rm(path, { force: true })
    return {}
  }
  await writeTextAtomically(path, `${JSON.stringify({ version: 1, ...next }, null, 2)}\n`)
  return next
}

function textOf(range: WordRange | null | undefined, fallback: string): string {
  return range ? formatWordRange(range) : fallback
}

async function readGlobalTexts(): Promise<{ texts: EffectiveWritingParamsTexts; sources: WritingParamSources }> {
  const chapterRaw = await getChapterWordsSetting().catch(() => null)
  const chapterParsed = parseWordRange(chapterRaw)
  const chapterEffective = chapterParsed ?? parseWordRange(C().writing.defaultChapterWords) ?? { min: 0, max: C().writing.rangeMaxValue }
  const raw = await getScreenplayRangesSetting().catch(() => ({ seconds: null, words: null, scenes: null, sceneSeconds: null }))
  const effective = effectiveScriptRanges(raw.words, raw.seconds, raw.scenes, raw.sceneSeconds)
  const sourceOf = (rawValue: string | null): WritingParamSource => parseWordRange(rawValue) ? 'global' : 'factory'
  return {
    texts: {
      chapterWords: formatWordRange(chapterEffective),
      screenplay: {
        seconds: textOf(effective.seconds, C().writing.screenplay.defaultEpisodeSeconds),
        words: textOf(effective.words, C().writing.screenplay.defaultEpisodeWords),
        scenes: textOf(effective.scenes, C().writing.screenplay.defaultSceneCount),
        sceneSeconds: textOf(effective.sceneSeconds, C().writing.screenplay.defaultSceneSeconds),
      },
    },
    sources: {
      chapterWords: chapterParsed ? 'global' : 'factory',
      screenplay: {
        seconds: sourceOf(raw.seconds),
        words: sourceOf(raw.words),
        scenes: sourceOf(raw.scenes),
        sceneSeconds: sourceOf(raw.sceneSeconds),
      },
    },
  }
}

/** 解析项目生效写作参数（每字段独立回退），所有工具与界面读取同一真源 */
export async function resolveProjectWritingParams(cwd: string, kind?: WorkKind): Promise<ProjectWritingParamsPayload> {
  const resolvedKind = kind ?? detectProjectKind(cwd) ?? 'novel'
  const [project, globalInfo, screenplayProject] = await Promise.all([
    readProjectWritingOverrides(cwd),
    readGlobalTexts(),
    loadScreenplayProjectSettings(cwd),
  ])
  const projectFile: ScreenplayWritingParamTexts | null = screenplayProject ? {
    seconds: textOf(screenplayProject.episodeSeconds, ''),
    words: textOf(screenplayProject.episodeWords, ''),
    scenes: textOf(screenplayProject.sceneCount, ''),
    sceneSeconds: textOf(screenplayProject.sceneSeconds, ''),
  } : null
  const fileValue = (key: typeof SCREENPLAY_KEYS[number]): string | null => {
    const map: Record<typeof SCREENPLAY_KEYS[number], WordRange | null> = {
      seconds: screenplayProject?.episodeSeconds ?? null,
      words: screenplayProject?.episodeWords ?? null,
      scenes: screenplayProject?.sceneCount ?? null,
      sceneSeconds: screenplayProject?.sceneSeconds ?? null,
    }
    const value = map[key]
    return value ? formatWordRange(value) : null
  }
  const effective: EffectiveWritingParamsTexts = {
    chapterWords: project.chapterWords ?? globalInfo.texts.chapterWords,
    screenplay: { ...globalInfo.texts.screenplay },
  }
  const sources: WritingParamSources = {
    chapterWords: project.chapterWords ? 'project' : globalInfo.sources.chapterWords,
    screenplay: { ...globalInfo.sources.screenplay },
  }
  for (const key of SCREENPLAY_KEYS) {
    const projectValue = project.screenplay?.[key]
    if (projectValue) {
      effective.screenplay[key] = projectValue
      sources.screenplay[key] = 'project'
      continue
    }
    const docValue = fileValue(key)
    if (docValue) {
      effective.screenplay[key] = docValue
      sources.screenplay[key] = 'project-file'
    }
  }
  return {
    kind: resolvedKind,
    project,
    global: globalInfo.texts,
    projectFile: projectFile && Object.values(projectFile).some(Boolean) ? projectFile : null,
    effective,
    sources,
  }
}

/** 当前项目生效章节字数区间（无项目 cwd 时仅用全局/出厂） */
export async function resolveChapterWordRange(cwd?: string | null): Promise<WordRange> {
  if (!cwd) {
    const raw = await getChapterWordsSetting().catch(() => null)
    return effectiveChapterWords(raw)
  }
  const payload = await resolveProjectWritingParams(cwd)
  return parseWordRange(payload.effective.chapterWords) ?? effectiveChapterWords(null)
}

/** 当前项目生效剧本四区间（无项目 cwd 时仅用全局/出厂） */
export async function resolveScriptRanges(cwd?: string | null): Promise<ScriptRanges> {
  if (!cwd) {
    const raw = await getScreenplayRangesSetting().catch(() => ({ seconds: null, words: null, scenes: null, sceneSeconds: null }))
    return effectiveScriptRanges(raw.words, raw.seconds, raw.scenes, raw.sceneSeconds)
  }
  const payload = await resolveProjectWritingParams(cwd)
  const s = payload.effective.screenplay
  return effectiveScriptRanges(s.words, s.seconds, s.scenes, s.sceneSeconds)
}
