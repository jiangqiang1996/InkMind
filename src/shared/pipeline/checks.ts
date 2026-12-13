// 程序判定与风格指标（Pipeline 2.0）
//
// 硬门禁：文件存在/非空、目录非空、字数、正文结构、占位内容。
// 风格指标：只产生 advisory，不参与通过判定。
// 本模块纯函数、零 IO、零模型。

import type {
  PipelineCheck,
  PipelineDefect,
  PipelineStyleMetric,
  PipelineStyleResult,
  PipelineVerdict,
} from '../types/pipeline.js'
import { C } from '../app-config.js'
import { parseScript } from '../script-format.js'
import { replacePlaceholder } from '../text-template.js'
import { chapterTitleOf } from '../chapter-title-uniqueness.js'
import { inspectBody, type BodyFinding, type BodyInspectMode, type BodyInspectOptions, type FlavorLexicon } from './body-inspect.js'

/** 判定输入：声明式路径 → 现读快照 */
export interface CheckFileSnapshot {
  exists: boolean
  content?: string
  entries?: number
  /** 目录产物内的普通文件相对路径（目录产物专属；章纲标题查重要真实文件名） */
  files?: readonly string[]
  /** 非正文产物超过读取上限只读了前缀（artifact_truncated）：占位筛查与验收只作用于前缀 */
  truncated?: boolean
}

export type CheckFileTable = ReadonlyMap<string, CheckFileSnapshot>

/** 词库解析结果 */
export interface CheckBodyLexiconResolution {
  available: boolean
  lexicon?: FlavorLexicon
}

/** 正文检查附加上下文 */
export interface CheckBodyContext {
  lexicons?: ReadonlyMap<string, CheckBodyLexiconResolution>
  traditionalChars?: ReadonlySet<string>
}

function toDefects(findings: BodyFinding[], advisory = false, path?: string): PipelineDefect[] {
  return findings.map(finding => ({
    ...(path ? { path } : {}),
    line: finding.line,
    subject: finding.rule,
    excerpt: finding.excerpt,
    suggestion: finding.message,
    ...(advisory ? { advisory: true } : {}),
  }))
}

/** 占位内容筛查 */
export function placeholderDefects(content: string, patterns: readonly string[]): PipelineDefect[] {
  const defects: PipelineDefect[] = []
  const lines = content.replace(/\r\n/g, '\n').split('\n')
  for (const [index, line] of lines.entries()) {
    for (const pattern of patterns) {
      if (!pattern) continue
      const at = line.indexOf(pattern)
      if (at === -1) continue
      defects.push({
        line: index + 1,
        subject: pattern,
        excerpt: line.trim().slice(0, 60),
        suggestion: `正文含占位内容「${pattern}」，补成实际内容或删掉该段`,
      })
    }
  }
  return defects
}

function bodyInspectModeOf(check: PipelineCheck): BodyInspectMode | undefined {
  if (check.kind === 'body-format') return 'format'
  if (check.kind === 'word-count') return 'words'
  return undefined
}

function primaryPathOf(files: CheckFileTable): string | undefined {
  for (const key of files.keys()) return key
  return undefined
}

/** 单项硬门禁求值；文件缺失一律判不通过（输出契约的唯一硬失败面） */
export function evaluateProgramCheck(
  check: PipelineCheck,
  files: CheckFileTable,
  body: CheckBodyContext = {},
): PipelineVerdict {
  const verdict = (passed: boolean, reason: string | undefined, defects: PipelineDefect[], unavailable = false): PipelineVerdict => ({
    kind: check.kind,
    passed,
    ...(reason ? { reason } : {}),
    defects,
    ...(unavailable ? { unavailable } : {}),
  })

  if (check.kind === 'file-exists') {
    const snapshot = files.get(check.path)
    return snapshot?.exists
      ? verdict(true, undefined, [])
      : verdict(false, `文件未落盘：${check.path}`, [{ path: check.path, subject: 'missing', excerpt: check.path, suggestion: `落盘 ${check.path} 后再判定` }])
  }

  if (check.kind === 'dir-nonempty') {
    const snapshot = files.get(check.path)
    const entries = snapshot?.entries ?? 0
    const min = check.minEntries ?? 1
    return snapshot?.exists && entries >= min
      ? verdict(true, undefined, [])
      : verdict(false, `目录未产出或条目不足：${check.path}（${entries} < ${min}）`, [{
        path: check.path,
        subject: 'missing',
        excerpt: check.path,
        suggestion: `在 ${check.path} 写入至少 ${min} 个文件后再判定`,
      }])
  }

  if (check.kind === 'chapter-title-unique') {
    const snapshot = files.get(check.path)
    const paths = snapshot?.files ?? []
    if (!snapshot?.exists || paths.length === 0) {
      return verdict(false, `章纲目录未产出，无法判定：${check.path}`, [{
        path: check.path,
        subject: 'missing',
        excerpt: check.path,
        suggestion: `先在 ${check.path} 落盘章纲（一章一个文件）`,
      }])
    }
    // 只在章纲域内查重：章纲与正文是两套对应产物，允许同章同名（与 chapter-title-uniqueness 同口径）
    const groups = new Map<string, string[]>()
    for (const file of paths) {
      const title = chapterTitleOf(`${check.path}${file}`)
      if (!title) continue
      const group = groups.get(title)
      if (group) group.push(file)
      else groups.set(title, [file])
    }
    const duplicates = [...groups].filter(([, list]) => list.length > 1)
    if (duplicates.length === 0) return verdict(true, undefined, [])
    const message = C().chapterTitleUniqueness.duplicateMessage
    return verdict(false, `章纲标题重复 ${duplicates.length} 组`, duplicates.map(([title, list]) => ({
      path: check.path,
      subject: replacePlaceholder(message, '{title}', title),
      excerpt: list.join('、'),
      suggestion: `把重复的章纲改名为不同标题（章号不同也算重复）：${list.join('、')}`,
    })))
  }

  if (check.kind === 'script-format') {
    const path = check.path ?? primaryPathOf(files)
    const snapshot = path === undefined ? undefined : files.get(path)
    if (!snapshot?.exists || snapshot.content === undefined) {
      return verdict(false, `剧本未落盘，无法判定（${path ?? '未知路径'}）`, [
        { ...(path ? { path } : {}), subject: 'missing', excerpt: path ?? '', suggestion: '先落盘剧本再判定' },
      ])
    }
    const doc = parseScript(snapshot.content, { fileName: path?.slice(path.lastIndexOf('/') + 1) })
    const errors = doc.issues.filter(item => item.severity === 'error')
    return errors.length === 0
      ? verdict(true, undefined, [])
      : verdict(false, `剧本格式错误 ${errors.length} 处`, errors.map(item => ({
        ...(path ? { path } : {}),
        line: item.line,
        subject: item.code,
        excerpt: item.message,
        suggestion: '按行号修正场次头/单元头/结构后重新提交',
      })))
  }

  const target = check.kind === 'file-nonempty' || check.kind === 'no-placeholder'
    ? check.path
    : undefined
  const primary = target ?? primaryPathOf(files)
  const snapshot = primary === undefined ? undefined : files.get(primary)
  if (!snapshot || !snapshot.exists || snapshot.content === undefined) {
    return verdict(false, `文件未落盘，无法判定（${primary ?? '未知路径'}）`, [
      { ...(primary ? { path: primary } : {}), subject: 'missing', excerpt: primary ?? '', suggestion: '先落盘产物再判定' },
    ])
  }
  const content = snapshot.content

  if (check.kind === 'file-nonempty') {
    // 下限按平台字数口径（countWords）而非字符数——字段名 minWords 与求值语义一致
    const min = check.minWords ?? 1
    const words = inspectBody(content, 'words').stats.words
    return words >= min
      ? verdict(true, undefined, [])
      : verdict(false, `文件字数 ${words} 低于下限 ${min}`, [{ ...(primary ? { path: primary } : {}), subject: 'too-short', suggestion: `补足到 ${min} 字以上` }])
  }

  if (check.kind === 'no-placeholder') {
    const defects = placeholderDefects(content, check.patterns)
    return defects.length === 0
      ? verdict(true, undefined, [])
      : verdict(false, `存在占位内容 ${defects.length} 处`, defects.map(defect => ({ ...defect, ...(primary ? { path: primary } : {}) })))
  }

  const mode = bodyInspectModeOf(check)
  if (!mode) return verdict(false, `未知判定项：${String(check.kind)}`, [])
  const options: BodyInspectOptions = {
    ...(body.traditionalChars ? { traditionalChars: body.traditionalChars } : {}),
    ...(primary !== undefined ? { path: primary } : {}),
  }
  if (mode === 'words' && check.kind === 'word-count') options.range = { min: check.min, max: check.max }
  const inspection = inspectBody(content, mode, options)
  if (mode === 'format') {
    return inspection.blockers.length === 0
      ? verdict(true, undefined, [])
      : verdict(false, `格式硬性问题 ${inspection.blockers.length} 处`, toDefects(inspection.blockers, false, primary))
  }
  const words = inspection.words
  const within = words?.within ?? false
  const range = words?.range ?? { min: 0, max: 0 }
  return within
    ? verdict(true, undefined, [])
    : verdict(false, `字数 ${words?.count ?? 0} 不在区间 ${range.min}~${range.max}`, [
        { ...(primary ? { path: primary } : {}), subject: 'word-count', suggestion: `调整到 ${range.min}~${range.max} 字` },
      ])
}

/** 全部硬门禁是否通过（不可用项按通过） */
export function programChecksPassed(verdicts: readonly PipelineVerdict[]): boolean {
  return verdicts.every(verdict => verdict.passed || verdict.unavailable === true)
}

/** 合并缺陷（去重） */
export function mergeDefects(...groups: ReadonlyArray<readonly PipelineDefect[] | undefined>): PipelineDefect[] {
  const merged: PipelineDefect[] = []
  const seen = new Set<string>()
  for (const group of groups) {
    for (const defect of group ?? []) {
      const key = `${defect.path ?? ''}\u0000${defect.line ?? ''}\u0000${defect.subject}\u0000${defect.excerpt ?? ''}`
      if (seen.has(key)) continue
      seen.add(key)
      merged.push(defect)
    }
  }
  return merged
}

/**
 * 风格指标求值：advisory，不参与通过。
 * 正文相关指标只作用于主产物（primaryPath 显式传入；缺省取 files 表首个业务键）。
 */
export function evaluateStyleMetrics(
  metrics: readonly PipelineStyleMetric[],
  files: CheckFileTable,
  body: CheckBodyContext = {},
  primaryPath?: string,
): PipelineStyleResult[] {
  if (metrics.length === 0) return []
  const primary = primaryPath ?? primaryPathOf(files)
  const content = primary === undefined ? '' : files.get(primary)?.content ?? ''
  const results: PipelineStyleResult[] = []
  for (const metric of metrics) {
    if (metric.kind === 'body-readability') {
      if (!content) continue
      const inspection = inspectBody(content, 'format', {
        ...(body.traditionalChars ? { traditionalChars: body.traditionalChars } : {}),
      })
      const details = toDefects(inspection.candidates, true, primary)
      results.push({ kind: metric.kind, label: C().pipeline.ui.styleBodyReadability, count: details.length, details })
      continue
    }
    if (metric.kind === 'ai-flavor') {
      if (!content) continue
      const resolved = body.lexicons?.get(metric.lexicon)
      if (!resolved?.available || !resolved.lexicon) {
        results.push({ kind: metric.kind, label: C().pipeline.ui.styleAiFlavor, count: 0, details: [] })
        continue
      }
      const inspection = inspectBody(content, 'flavor', { lexicon: resolved.lexicon })
      const issues = inspection.flavor?.issues ?? []
      const details: PipelineDefect[] = issues.map(issue => ({
        ...(primary ? { path: primary } : {}),
        line: issue.line,
        subject: issue.rule,
        excerpt: issue.excerpt,
        suggestion: issue.message,
        advisory: true,
      }))
      results.push({ kind: metric.kind, label: C().pipeline.ui.styleAiFlavor, count: issues.length, details })
    }
  }
  return results
}
