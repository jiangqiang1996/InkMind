// 内置工具 detect_ai_text（朱雀检测）：检测正文的 AI 生成占比并按验收目标判定是否需要重写。
//
// 通道：宿主内置工具（官方 defineTool 直注注册表），不是 MCP 服务器。只读检测，不改正文。
// 运行时配置真源 defaults/constants.json builtinTools.tools[id=zhuque].runtime。
//
// 送检口径：单次送检上限 chunkMaxChars 字，超长按段落边界切块（段内再按句末标点兜底硬切），
// 每块是原文的连续切片并记住字符区间；块结果按字符数加权合并——aiRatio 取加权平均、
// confidence 取块内最大值（最可疑段决定整体）、ratioConfidence 取加权平均。
// 验收目标只看 labels_ratio（0=人工 / 1=AI / 2=疑似）：人工 100% 为最佳；否则 AI 生成
// 占比必须为 0、疑似 AI 占比必须低于 40%。
import { defineTool } from '@deepseek-ai/dsh-tools'
import { C } from '../../shared/app-config.js'
import {
  requireNumber,
  requireObject,
  requirePositiveInt,
  requireConfigString,
  requireStringMap,
} from './runtime-config.js'

import { describeError } from '../../shared/error-text.js'
const DEF_ID = 'zhuque'
const LABEL = '朱雀检测'

/** 逐段证据（回映行号后给模型列证据用） */
interface SegmentResult {
  chunk: number
  order: number | null
  label: number
  confidence: number
  chars: number
  text: string
  range?: [number, number]
  lines?: [number, number]
}

/** 单块归一结果 */
interface BlockResult {
  chunk: number
  range: [number, number]
  lines: [number, number]
  chars: number
  aiRatio: number
  confidence: number
  ratioConfidence: number
  human: number
  ai: number
  suspect: number
  segments: SegmentResult[]
}

/** 单块合并统计 */
interface LabelStats {
  human: { count: number; chars: number }
  ai: { count: number; chars: number }
  suspect: { count: number; chars: number }
}

/** 整体/逐文件判定标签：0 人工 / 1 AI 生成 / 2 疑似 AI */
type VerdictLabel = 0 | 1 | 2

/** 运行时配置（真源 constants builtinTools） */
interface DetectRuntimeConfig {
  endpoint: string
  model: string
  chunkMaxChars: number
  chunkSentenceCut: string
  chunkSentenceRatio: number
  requestTimeoutMs: number
  maxTextChars: number
  maxOutputBytes: number
  maxSegments: number
  maxSegmentText: number
  maxWorstFiles: number
  textLabel: string
  thresholds: { aiRatio: number; aiRatioSuspect: number; confidence: number }
  goal: { ai: number; suspectBelow: number }
  goalDescription: string
  verdicts: Record<string, string>
  httpHints: Record<string, string>
}

/** 读取并校验运行时配置（形状不符即抛错：后果是工具缺席并留痕） */
export function readDetectRuntimeConfig(): DetectRuntimeConfig {
  const def = C().builtinTools.tools.find(item => item.id === DEF_ID)
  if (!def) throw new Error(`${LABEL} 工具声明缺失（constants builtinTools.tools）`)
  const config = def.runtime
  const thresholds = requireObject(config, 'thresholds', LABEL)
  const goal = requireObject(config, 'goal', LABEL)
  return {
    endpoint: requireConfigString(config, 'endpoint', LABEL),
    model: requireConfigString(config, 'model', LABEL),
    chunkMaxChars: requirePositiveInt(config, 'chunkMaxChars', LABEL),
    chunkSentenceCut: requireConfigString(config, 'chunkSentenceCut', LABEL),
    chunkSentenceRatio: requireNumber(config, 'chunkSentenceRatio', LABEL),
    requestTimeoutMs: requirePositiveInt(config, 'requestTimeoutMs', LABEL),
    maxTextChars: requirePositiveInt(config, 'maxTextChars', LABEL),
    maxOutputBytes: requirePositiveInt(config, 'maxOutputBytes', LABEL),
    maxSegments: requirePositiveInt(config, 'maxSegments', LABEL),
    maxSegmentText: requirePositiveInt(config, 'maxSegmentText', LABEL),
    maxWorstFiles: requirePositiveInt(config, 'maxWorstFiles', LABEL),
    textLabel: requireConfigString(config, 'textLabel', LABEL),
    thresholds: {
      aiRatio: requireNumber(thresholds, 'aiRatio', `${LABEL} thresholds`),
      aiRatioSuspect: requireNumber(thresholds, 'aiRatioSuspect', `${LABEL} thresholds`),
      confidence: requireNumber(thresholds, 'confidence', `${LABEL} thresholds`),
    },
    goal: {
      ai: requireNumber(goal, 'ai', `${LABEL} goal`),
      suspectBelow: requireNumber(goal, 'suspectBelow', `${LABEL} goal`),
    },
    goalDescription: requireConfigString(config, 'goalDescription', LABEL),
    verdicts: requireStringMap(config, 'verdicts', LABEL),
    httpHints: requireStringMap(config, 'httpHints', LABEL),
  }
}

function visibleChars(text: string): number {
  return text.replace(/\s+/g, '').length
}

function round(value: number, digits = 4): number {
  return Number(Number(value).toFixed(digits))
}

/** 服务端数值归一：非数字/非有限值一律落回缺省，绝不让 NaN 流进 JSON（会被序列化成 null） */
function toNumber(value: unknown, fallback = 0): number {
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : fallback
}

/** 判定标签归一：只认 0/1/2 三档，未知取值按「未检出」落 0（档位文本、字符统计与覆盖度三处口径才对齐） */
function normalizeLabel(value: unknown): VerdictLabel {
  const parsed = toNumber(value)
  if (parsed === 1) return 1
  if (parsed === 2) return 2
  return 0
}

/** HTTP 失败原因：状态码 + 处置建议 + 服务端原文（截断），便于调用方直接照做 */
function httpError(status: number, raw: string, config: DetectRuntimeConfig): string {
  const hint = config.httpHints[String(status)]
  const detail = raw ? `（服务端：${raw.slice(0, 200)}）` : ''
  return `HTTP ${status}${hint ? `：${hint}` : ''}${detail}`
}

/** 段落区间：段落之间是连续换行（\n{2,}），分隔符归入后一段，区间因此无缝覆盖全文 */
function paragraphSpans(text: string): Array<{ start: number; end: number }> {
  const spans: Array<{ start: number; end: number }> = []
  const separator = /\n{2,}/g
  let start = 0
  let match: RegExpExecArray | null
  while ((match = separator.exec(text)) !== null) {
    if (match.index > start) spans.push({ start, end: match.index })
    // 分隔符归入后一段：下一段从分隔符起点开始，前一段在其起点结束，区间首尾相接
    start = match.index
  }
  if (start < text.length) spans.push({ start, end: text.length })
  return spans
}

/** 按段落边界切块，每块记录在原文中的字符区间；块文本是原文字符级切片（服务端 position 可回映） */
export function chunkDetectText(text: string, config: DetectRuntimeConfig): Array<{ start: number; end: number; text: string }> {
  const chunks: Array<{ start: number; end: number }> = []
  let buffer: { start: number; end: number } | null = null
  for (const span of paragraphSpans(text)) {
    const candidate: { start: number; end: number } = buffer ? { start: buffer.start, end: span.end } : span
    if (candidate.end - candidate.start <= config.chunkMaxChars) {
      buffer = candidate
      continue
    }
    if (buffer) chunks.push(buffer)
    if (span.end - span.start <= config.chunkMaxChars) {
      buffer = span
      continue
    }
    // 超长单段（无段落边界的连续长句）：在上限内向前找句末标点切，找不到就硬切，保证块长不超上限
    let cutStart = span.start
    while (span.end - cutStart > config.chunkMaxChars) {
      const window = text.slice(cutStart, cutStart + config.chunkMaxChars)
      const cut = window.lastIndexOf(config.chunkSentenceCut)
      const cutAt = cut >= config.chunkMaxChars * config.chunkSentenceRatio ? cut + 1 : config.chunkMaxChars
      chunks.push({ start: cutStart, end: cutStart + cutAt })
      cutStart += cutAt
    }
    buffer = cutStart < span.end ? { start: cutStart, end: span.end } : null
  }
  if (buffer) chunks.push(buffer)
  return chunks
    .map(chunk => ({ ...chunk, text: text.slice(chunk.start, chunk.end) }))
    .filter(chunk => visibleChars(chunk.text) > 0)
}

/** 行首偏移表：字符偏移 → 行号，供结果回映行号区间 */
function lineIndexStarts(text: string): number[] {
  const starts = [0]
  for (let index = text.indexOf('\n'); index >= 0; index = text.indexOf('\n', index + 1)) {
    starts.push(index + 1)
  }
  return starts
}

/** 偏移落第几行（1 起，二分查行首表） */
function lineAt(lineStarts: number[], offset: number): number {
  let low = 0
  let high = lineStarts.length - 1
  while (low < high) {
    const mid = (low + high + 1) >> 1
    if (lineStarts[mid] <= offset) low = mid
    else high = mid - 1
  }
  return low + 1
}

/** 调一次朱雀接口，返回已解析的响应体（HTTP 非 2xx / 非法 JSON 均按失败抛中文原因） */
async function callZhuque(text: string, apiKey: string, isMerge: boolean, config: DetectRuntimeConfig): Promise<Record<string, unknown>> {
  const response = await fetch(config.endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({ text, is_merge: isMerge }),
    signal: AbortSignal.timeout(config.requestTimeoutMs),
  })
  const raw = await response.text()
  if (!response.ok) throw new Error(httpError(response.status, raw, config))
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new Error('响应不是合法 JSON')
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('响应顶层不是对象')
  const record = parsed as Record<string, unknown>
  if (record.status !== 'success') throw new Error(`推理未成功：${typeof record.msg === 'string' && record.msg ? record.msg : '服务端未给出原因'}`)
  return record
}

/** 逐块归一：服务端把全角空格归一成半角，position 按归一后的文本计数，
 *  故同时产出归一文本与「归一偏移 → 原文偏移」映射，位置才能精确回映原文 */
function normalizedBlock(chunk: { start: number; end: number; text: string }): { text: string; map: number[] } {
  const chars: string[] = []
  const map: number[] = []
  for (let index = chunk.start; index < chunk.end; index += 1) {
    const char = chunk.text[index - chunk.start]
    chars.push(char === '\u3000' ? ' ' : char)
    map.push(index)
  }
  return { text: chars.join(''), map }
}

/** 段内 position → 原文区间：先按 position 取并与回传文本校验，不一致时改按文本定位，
 *  两者都落空只给摘录不给区间（宁可少报位置，也不给错位置） */
function locateSegment(
  position: unknown,
  segmentText: string,
  normalized: { text: string; map: number[] },
  chunkEnd: number,
): [number, number] | null {
  const toOriginal = (from: number, to: number): [number, number] | null => {
    const start = normalized.map[from]
    const end = normalized.map[to - 1] + 1
    return start < chunkEnd && end > start && end <= chunkEnd ? [start, end] : null
  }
  if (Array.isArray(position) && position.length >= 2) {
    const from = Number(position[0])
    const to = Number(position[1])
    if (Number.isFinite(from) && Number.isFinite(to) && from >= 0 && to > from) {
      if (segmentText === '' || normalized.text.slice(from, to) === segmentText) return toOriginal(from, to)
    }
  }
  if (segmentText === '') return null
  const at = normalized.text.indexOf(segmentText)
  return at >= 0 ? toOriginal(at, at + segmentText.length) : null
}

/** 单块结果归一：占比按 chars 加权所需字段归一，逐段回映成文件级 range 与行号 */
function normalizeBlock(
  chunk: { start: number; end: number; text: string },
  index: number,
  response: Record<string, unknown>,
  lineStarts: number[],
): BlockResult {
  const ratios = response.labels_ratio && typeof response.labels_ratio === 'object' ? (response.labels_ratio as Record<string, unknown>) : {}
  const chars = visibleChars(chunk.text)
  const normalized = normalizedBlock(chunk)
  const rawSegments = Array.isArray(response.segment_labels) ? response.segment_labels : []
  const segments: SegmentResult[] = rawSegments
    .filter((segment): segment is Record<string, unknown> => Boolean(segment) && typeof segment === 'object' && !Array.isArray(segment))
    .map(segment => {
      const text = typeof segment.text === 'string' ? segment.text : String(segment.text ?? '')
      const range = locateSegment(segment.position, text, normalized, chunk.end)
      const label = normalizeLabel(segment.label)
      const orderValue = toNumber(segment.order, Number.NaN)
      return {
        chunk: index,
        order: Number.isFinite(orderValue) ? orderValue : null,
        label,
        confidence: toNumber(segment.conf),
        chars: visibleChars(text),
        text,
        ...(range
          ? {
              range,
              lines: [lineAt(lineStarts, range[0]), lineAt(lineStarts, Math.max(range[0], range[1] - 1))] as [number, number],
            }
          : {}),
      }
    })
  return {
    chunk: index,
    range: [chunk.start, chunk.end],
    lines: [lineAt(lineStarts, chunk.start), lineAt(lineStarts, Math.max(chunk.start, chunk.end - 1))],
    chars,
    aiRatio: toNumber(ratios['1']) + toNumber(ratios['2']),
    confidence: toNumber(response.softmax_confidence),
    ratioConfidence: toNumber(response.ratio_confidence),
    human: toNumber(ratios['0']),
    ai: toNumber(ratios['1']),
    suspect: toNumber(ratios['2']),
    segments,
  }
}

/** 合并多块：占比按字符数加权、confidence 取块内最大、逐段汇总并留块明细 */
function mergeBlocks(blocks: BlockResult[]): {
  chars: number
  aiRatio: number
  confidence: number
  ratioConfidence: number
  human: number
  ai: number
  suspect: number
  flagged: { covered: number; total: number; share: number }
  labelStats: LabelStats
  segments: SegmentResult[]
  chunkDetail: Array<Record<string, unknown>>
} {
  const weights = blocks.map(block => Math.max(1, block.chars))
  const totalChars = weights.reduce((sum, weight) => sum + weight, 0)
  const weighted = (field: 'aiRatio' | 'ratioConfidence' | 'human' | 'ai' | 'suspect'): number =>
    round(blocks.reduce((sum, block, index) => sum + block[field] * weights[index], 0) / totalChars)
  const segments = blocks.flatMap(block => block.segments)
  const labelStats: LabelStats = { human: { count: 0, chars: 0 }, ai: { count: 0, chars: 0 }, suspect: { count: 0, chars: 0 } }
  const flaggedRanges: Array<[number, number]> = []
  for (const segment of segments) {
    const bucket = segment.label === 1 ? 'ai' : segment.label === 2 ? 'suspect' : 'human'
    labelStats[bucket].count += 1
    labelStats[bucket].chars += segment.chars
    if (bucket !== 'human' && segment.range) flaggedRanges.push(segment.range)
  }
  // 可疑覆盖度：可疑片段区间的并集（重叠不重复计），分母是送检原文位置数
  flaggedRanges.sort((a, b) => a[0] - b[0])
  let covered = 0
  let cursorEnd: number | null = null
  for (const [from, to] of flaggedRanges) {
    const start = cursorEnd === null ? from : Math.max(from, cursorEnd)
    if (to > start) covered += to - start
    cursorEnd = cursorEnd === null ? to : Math.max(cursorEnd, to)
  }
  const positions = blocks.reduce((sum, block) => sum + (block.range[1] - block.range[0]), 0)
  const chars = blocks.reduce((sum, block) => sum + block.chars, 0)
  return {
    chars,
    aiRatio: weighted('aiRatio'),
    confidence: round(blocks.reduce((max, block) => Math.max(max, block.confidence), 0)),
    ratioConfidence: weighted('ratioConfidence'),
    human: weighted('human'),
    ai: weighted('ai'),
    suspect: weighted('suspect'),
    flagged: {
      covered,
      total: positions,
      share: round(covered / Math.max(1, positions)),
    },
    labelStats,
    segments,
    chunkDetail: blocks.map(block => ({
      chunk: block.chunk,
      range: block.range,
      lines: block.lines,
      chars: block.chars,
      aiRatio: round(block.aiRatio),
      confidence: round(block.confidence),
      ratioConfidence: round(block.ratioConfidence),
      ratios: { human: round(block.human), ai: round(block.ai), suspect: round(block.suspect) },
      segments: block.segments.length,
    })),
  }
}

/** 判定标签：0 人工 / 1 AI / 2 疑似（阈值来自运行时配置） */
function verdictOf(aiRatio: number, confidence: number, config: DetectRuntimeConfig): VerdictLabel {
  if (aiRatio >= config.thresholds.aiRatio || confidence >= config.thresholds.confidence) return 1
  if (aiRatio >= config.thresholds.aiRatioSuspect) return 2
  return 0
}

/** 判定依据：命中哪几条阈值就写哪几条，供报告直述分档原因 */
function verdictReasons(aiRatio: number, confidence: number, config: DetectRuntimeConfig): string[] {
  const reasons: string[] = []
  if (aiRatio >= config.thresholds.aiRatio) reasons.push(`AI 占比 ${aiRatio.toFixed(2)} ≥ ${config.thresholds.aiRatio}`)
  if (confidence >= config.thresholds.confidence) reasons.push(`整体置信度 ${confidence.toFixed(2)} ≥ ${config.thresholds.confidence}`)
  if (reasons.length === 0 && aiRatio >= config.thresholds.aiRatioSuspect) {
    reasons.push(`AI 占比 ${aiRatio.toFixed(2)} 落在疑似区间 ${config.thresholds.aiRatioSuspect}~${config.thresholds.aiRatio}`)
  }
  if (reasons.length === 0) {
    reasons.push(`AI 占比 ${aiRatio.toFixed(2)} < ${config.thresholds.aiRatioSuspect}，整体置信度 ${confidence.toFixed(2)} < ${config.thresholds.confidence}`)
  }
  return reasons
}

/** 逐段证据：按置信度降序取前 maxSegments 条，附裁剪后的文本摘录 */
function topSegments(segments: SegmentResult[], config: DetectRuntimeConfig): Array<Record<string, unknown>> {
  return [...segments]
    .sort((a, b) => b.confidence - a.confidence)
    .slice(0, config.maxSegments)
    .map(segment => ({ ...segment, verdict: config.verdicts[String(segment.label)], text: segment.text.slice(0, config.maxSegmentText) }))
}

/** 单份文本的完整检测结果（逐块调用 + 合并） */
interface DetectFileReport {
  path: string
  chars: number
  skipped?: string
  label?: VerdictLabel
  verdict?: string
  reasons?: string[]
  aiRatio?: number
  confidence?: number
  ratioConfidence?: number
  ratios?: { human: number; ai: number; suspect: number }
  flagged?: { covered: number; total: number; share: number }
  labelStats?: LabelStats
  chunks?: number
  chunkDetail?: Array<Record<string, unknown>>
  segments?: Array<Record<string, unknown>>
  segmentsTotal?: number
}

async function detectText(raw: string, apiKey: string, isMerge: boolean, config: DetectRuntimeConfig): Promise<DetectFileReport> {
  const chars = visibleChars(raw)
  if (chars > config.maxTextChars) {
    throw new Error(`文本超过 ${config.maxTextChars} 字符上限，请按章节分次送检`)
  }
  const chunks = chunkDetectText(raw, config)
  if (chunks.length === 0) return { path: config.textLabel, chars: 0, skipped: '文本无有效内容' }
  const lineStarts = lineIndexStarts(raw)
  const blocks: BlockResult[] = []
  for (const [index, chunk] of chunks.entries()) {
    const response = await callZhuque(chunk.text, apiKey, isMerge, config)
    blocks.push(normalizeBlock(chunk, index, response, lineStarts))
  }
  const merged = mergeBlocks(blocks)
  const label = verdictOf(merged.aiRatio, merged.confidence, config)
  return {
    path: config.textLabel,
    chars: merged.chars,
    label,
    verdict: config.verdicts[String(label)],
    reasons: verdictReasons(merged.aiRatio, merged.confidence, config),
    aiRatio: merged.aiRatio,
    confidence: merged.confidence,
    ratioConfidence: merged.ratioConfidence,
    ratios: { human: merged.human, ai: merged.ai, suspect: merged.suspect },
    flagged: merged.flagged,
    labelStats: merged.labelStats,
    chunks: chunks.length,
    chunkDetail: merged.chunkDetail,
    segments: topSegments(merged.segments, config),
    ...(merged.segments.length > config.maxSegments ? { segmentsTotal: merged.segments.length } : {}),
  }
}

/** 结果体积处置：逐段摘录是唯一可裁的大头，先清空 text 并在顶层标 trimmed，
 *  仍超上限就失败关闭（宁可报错也不让结果被截成半截 JSON） */
function serializeOutput(output: Record<string, unknown>, config: DetectRuntimeConfig): string {
  const json = JSON.stringify(output, null, 2)
  if (Buffer.byteLength(json, 'utf8') <= config.maxOutputBytes) return json
  const files = Array.isArray(output.files) ? (output.files as Array<Record<string, unknown>>) : []
  const trimmed = {
    ...output,
    segmentsTrimmed: true,
    files: files.map(file =>
      Array.isArray(file.segments)
        ? { ...file, segments: (file.segments as Array<Record<string, unknown>>).map(({ text, ...rest }) => rest) }
        : file),
  }
  const trimmedJson = JSON.stringify(trimmed, null, 2)
  if (Buffer.byteLength(trimmedJson, 'utf8') <= config.maxOutputBytes) return trimmedJson
  throw new Error(`结果体积超过单次回传上限 ${config.maxOutputBytes} 字节，请分批送检`)
}

/** 整轮汇总：判定分布、送检字数、调用次数与最可疑条目，供报告开头一句话交代。
 *  当前每轮只送检一份文本（textLabel），worst 至多一条；保留列表形态与条数上限，
 *  说明与消费面（模型转述建议）都面向「可疑条目清单」。 */
function summarize(files: DetectFileReport[], calls: number, config: DetectRuntimeConfig): Record<string, unknown> {
  const labels: Record<number, number> = { 0: 0, 1: 0, 2: 0 }
  let chars = 0
  for (const file of files) {
    labels[file.label ?? 0] += 1
    chars += file.chars
  }
  const worst = files
    .filter(file => (file.label ?? 0) > 0)
    .slice(0, config.maxWorstFiles)
    .map(file => ({
      path: file.path,
      label: file.label,
      verdict: file.verdict,
      aiRatio: file.aiRatio,
      confidence: file.confidence,
      flaggedShare: file.flagged?.share,
    }))
  return {
    detected: files.length,
    calls,
    chars,
    labels,
    flaggedFiles: files.filter(file => (file.label ?? 0) > 0).length,
    worst,
  }
}

/** 整体合并：本次送检的全部内容按字符数加权成一个整体（最终报告不按章节拆分） */
function aggregateOverall(files: DetectFileReport[], config: DetectRuntimeConfig): Record<string, unknown> {
  const weights = files.map(file => Math.max(1, file.chars))
  const totalChars = weights.reduce((sum, weight) => sum + weight, 0)
  const weighted = (field: 'human' | 'ai' | 'suspect'): number =>
    round(files.reduce((sum, file, index) => sum + (file.ratios?.[field] ?? 0) * weights[index], 0) / totalChars)
  const human = weighted('human')
  const ai = weighted('ai')
  const suspect = weighted('suspect')
  const aiRatio = round(ai + suspect)
  const confidence = round(files.reduce((max, file) => Math.max(max, file.confidence ?? 0), 0))
  const ratioConfidence = round(files.reduce((sum, file, index) => sum + (file.ratioConfidence ?? 0) * weights[index], 0) / totalChars)
  const covered = files.reduce((sum, file) => sum + (file.flagged?.covered ?? 0), 0)
  const positions = files.reduce((sum, file) => sum + (file.flagged?.total ?? 0), 0)
  const label = verdictOf(aiRatio, confidence, config)
  return {
    available: true,
    chars: totalChars,
    aiRatio,
    confidence,
    ratioConfidence,
    ratios: { human, ai, suspect },
    label,
    verdict: config.verdicts[String(label)],
    reasons: verdictReasons(aiRatio, confidence, config),
    flagged: { covered, total: positions, share: round(covered / Math.max(1, positions)) },
  }
}

/** 覆盖完整性：应检文本是否都出了结论（本工具收文本不扫盘，故只有失败项计入） */
function coverageOf(detected: number, failures: unknown[], unresolved: number): Record<string, unknown> {
  return {
    detected,
    failures: failures.length,
    skipped: 0,
    blockingSkips: 0,
    unresolved,
    complete: failures.length === 0 && unresolved === 0,
  }
}

/** 验收目标判定：status = ideal / pass / fail / unknown；建议文字由工具单点生成，模型只负责转述 */
function goalOf(overall: Record<string, unknown>, coverage: Record<string, unknown>, config: DetectRuntimeConfig): Record<string, unknown> {
  const target = { ai: config.goal.ai, suspectBelow: config.goal.suspectBelow, description: config.goalDescription }
  const missing = Number(coverage.failures ?? 0) + Number(coverage.unresolved ?? 0)
  if (overall.available !== true) {
    return {
      target,
      available: false,
      status: 'unknown',
      verdict: '未出结论',
      pass: false,
      ideal: false,
      coverage,
      advice: '本次没有出结论的内容；先处理失败项后重新检测，暂不判定是否重写。',
    }
  }
  const ratios = (overall.ratios ?? {}) as { human?: number; ai?: number; suspect?: number }
  const ai = ratios.ai ?? 0
  const suspect = ratios.suspect ?? 0
  const human = ratios.human ?? 0
  const aiPass = ai === config.goal.ai
  const suspectPass = suspect < config.goal.suspectBelow
  const ideal = aiPass && suspect === 0
  const pass = aiPass && suspectPass
  const status = ideal ? 'ideal' : pass ? 'pass' : 'fail'
  const percent = {
    ai: round(ai * 100, 2),
    suspect: round(suspect * 100, 2),
    human: round(human * 100, 2),
  }
  let advice: string
  if (status === 'ideal') {
    advice = missing > 0
      ? '已出结论的内容人工占比 100%，但另有应检内容未出结论；建议补检后再做最终判定。'
      : '人工占比 100%，完全达到目标，可以继续发布流程。'
  } else if (status === 'pass') {
    // 阈值文案由配置派生（工作空间可覆盖 goal 阈值，硬编码会让判定与文案脱节）；
    // pass 分支以 aiPass（ai === goal.ai，通常 0）为前提
    const summary = `AI 生成占比 ${percent.ai.toFixed(2)}%，疑似 AI 占比 ${percent.suspect.toFixed(2)}%（低于 ${(config.goal.suspectBelow * 100).toFixed(0)}%），人工占比 ${percent.human.toFixed(2)}%`
    advice = missing > 0
      ? `已出结论的内容达到目标（${summary}），但另有应检内容未出结论；建议补检后再做最终判定。`
      : `达到目标：${summary}；人工占比未达 100%，但符合验收目标，可以继续发布流程。`
  } else {
    const reasons: string[] = []
    if (!aiPass) reasons.push(`AI 生成占比 ${percent.ai.toFixed(2)}%，必须为 ${(config.goal.ai * 100).toFixed(0)}%`)
    if (!suspectPass) reasons.push(`疑似 AI 占比 ${percent.suspect.toFixed(2)}%，必须低于 ${(config.goal.suspectBelow * 100).toFixed(0)}%`)
    advice = `未达到目标：${reasons.join('；')}。建议用户重写本次检测的正文（该章节），重写后重新检测。`
    if (missing > 0) advice += `另有 ${missing} 项应检内容未出结论，补检后再复核。`
  }
  return {
    target,
    available: true,
    status,
    verdict: status === 'ideal' ? '完全达标' : status === 'pass' ? '达标' : '未达标',
    pass,
    ideal,
    ai,
    suspect,
    human,
    percent,
    aiPass,
    suspectPass,
    coverage,
    advice,
  }
}

/** detect_ai_text 工具：逐块送检后合并、输出结构化报告（结论与建议一律以 goal 为准） */
export function createDetectAiTextTool(apiKey: string) {
  const config = readDetectRuntimeConfig()
  return defineTool({
    name: 'detect_ai_text',
    description: `检测传入的纯文本正文的 AI 生成占比：输出人工/AI/疑似三项占比、整体置信度、逐段标签（带行号）与验收目标判定。只读检测；单次最多 ${config.maxTextChars} 字符，超长会按段落边界自动分块并加权合并。先用 read 取得目标文章全文再调用。`,
    parameters: {
      text: { type: 'string', required: true, description: '要检测的正文全文（先用 read 取得目标文章内容，原样传入）' },
      split: { type: 'boolean', description: 'true = 逐段独立置信度（is_merge=false）；缺省 = 整体判定（is_merge=true）' },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value) }],
    },
    async execute(args) {
      const raw = args as Record<string, unknown>
      const text = typeof raw.text === 'string' ? raw.text : ''
      if (!text.trim()) throw new Error('text 不能为空：请把要检测的正文全文传入')
      const isMerge = raw.split !== true
      const results: DetectFileReport[] = []
      const failures: Array<{ path: string; error: string }> = []
      try {
        results.push(await detectText(text, apiKey, isMerge, config))
      } catch (error) {
        failures.push({ path: config.textLabel, error: describeError(error) })
      }
      const detected = results.filter(file => !file.skipped)
      const calls = detected.reduce((sum, file) => sum + (file.chunks ?? 0), 0)
      const unresolved = results.filter(file => file.skipped).length
      const coverage = coverageOf(detected.length, failures, unresolved)
      const overall = detected.length > 0 ? aggregateOverall(detected, config) : { available: false }
      const goal = goalOf(overall, coverage, config)
      const output: Record<string, unknown> = {
        endpoint: config.endpoint,
        model: config.model,
        scope: '纯文本',
        isMerge,
        thresholds: config.thresholds,
        verdicts: config.verdicts,
        summary: summarize(detected, calls, config),
        overall,
        goal,
        files: results,
        ...(failures.length > 0 ? { failures } : {}),
      }
      return serializeOutput(output, config)
    },
  })
}
