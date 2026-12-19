// 审查节点结构化结论解析（严格 JSON 契约）
import { C } from '../app-config.js'
import type { WorkflowReviewDefect, WorkflowReviewVerdict } from '../types/workflow.js'

export type ReviewParseResult =
  | { ok: true; verdict: WorkflowReviewVerdict }
  | { ok: false; error: string }

function extractJsonObject(text: string): string | null {
  const trimmed = text.trim()
  if (!trimmed) return null
  const fenced = /^```(?:json)?\s*([\s\S]*?)```$/i.exec(trimmed)
  const body = fenced ? fenced[1]!.trim() : trimmed
  if (body.startsWith('{') && body.endsWith('}')) return body
  const start = body.indexOf('{')
  const end = body.lastIndexOf('}')
  if (start < 0 || end <= start) return null
  return body.slice(start, end + 1)
}

function cleanText(value: unknown, max: number): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!trimmed || trimmed.includes('\0')) return null
  return trimmed.length > max ? trimmed.slice(0, max) : trimmed
}

export function parseReviewVerdict(rawText: string): ReviewParseResult {
  const json = extractJsonObject(rawText)
  if (json === null) return { ok: false, error: '审查结论不是合法 JSON 对象' }
  let parsed: unknown
  try {
    parsed = JSON.parse(json)
  } catch {
    return { ok: false, error: '审查结论不是合法 JSON 对象' }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { ok: false, error: '审查结论必须是 JSON 对象' }
  const record = parsed as Record<string, unknown>
  if (typeof record.pass !== 'boolean') return { ok: false, error: '审查结论缺少布尔字段 pass' }
  const maxSummary = C().workflow.outputSummaryMaxChars
  const summary = cleanText(record.summary, maxSummary)
  if (summary === null) return { ok: false, error: '审查结论缺少非空 summary' }

  const defects: WorkflowReviewDefect[] = []
  if (record.defects !== undefined) {
    if (!Array.isArray(record.defects)) return { ok: false, error: '审查结论 defects 必须是数组' }
    if (record.defects.length > 20) return { ok: false, error: '审查结论 defects 条目过多' }
    for (const raw of record.defects) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, error: '审查结论 defects 条目无效' }
      const item = raw as Record<string, unknown>
      const subject = cleanText(item.subject, 200)
      const detail = cleanText(item.detail ?? '', 2000)
      const suggestion = cleanText(item.suggestion ?? '', 2000)
      if (subject === null || detail === null || suggestion === null) return { ok: false, error: '审查结论 defects 条目字段无效' }
      defects.push({ subject, detail, suggestion })
    }
  }

  const requiredFixes: string[] = []
  if (record.requiredFixes !== undefined) {
    if (!Array.isArray(record.requiredFixes)) return { ok: false, error: '审查结论 requiredFixes 必须是数组' }
    if (record.requiredFixes.length > 20) return { ok: false, error: '审查结论 requiredFixes 条目过多' }
    for (const item of record.requiredFixes) {
      const text = cleanText(item, 1000)
      if (text === null) return { ok: false, error: '审查结论 requiredFixes 条目无效' }
      requiredFixes.push(text)
    }
  }

  if (record.pass === false && defects.length === 0 && requiredFixes.length === 0) {
    return { ok: false, error: '审查结论未通过时必须给出 defects 或 requiredFixes' }
  }
  return { ok: true, verdict: { pass: record.pass, summary, defects, requiredFixes } }
}

export function formatReviewVerdict(verdict: WorkflowReviewVerdict): string {
  const lines = [`结论：${verdict.pass ? '通过' : '未通过'}`, `摘要：${verdict.summary}`]
  if (verdict.defects.length > 0) {
    lines.push('缺陷：')
    for (const defect of verdict.defects) {
      lines.push(`- ${defect.subject}${defect.detail ? `：${defect.detail}` : ''}${defect.suggestion ? `（建议：${defect.suggestion}）` : ''}`)
    }
  }
  if (verdict.requiredFixes.length > 0) {
    lines.push('必须修复：')
    for (const fix of verdict.requiredFixes) lines.push(`- ${fix}`)
  }
  return lines.join('\n')
}
