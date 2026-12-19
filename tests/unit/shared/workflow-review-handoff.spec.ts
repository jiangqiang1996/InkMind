// 审查结构化结论解析与交接/提示词组装（严格 JSON 契约 + 上下文预算截断）
import { describe, it, expect, afterEach } from 'vitest'
import { C, setAppConstants } from '../../../src/shared/app-config.js'
import { formatReviewVerdict, parseReviewVerdict } from '../../../src/shared/workflow/review.js'
import {
  buildPromptNodePrompt,
  buildReviewNodePrompt,
  renderHandoff,
  summarizeOutput,
  truncateText,
} from '../../../src/shared/workflow/handoff.js'
import type { WorkflowHandoff, WorkflowPromptNode, WorkflowReviewVerdict } from '../../../src/shared/types/workflow.js'

const original = structuredClone(C())

afterEach(() => {
  setAppConstants(original)
})

const promptNode: WorkflowPromptNode = {
  id: 'p-1',
  kind: 'prompt',
  title: '写第一节',
  position: { x: 0, y: 0 },
  instruction: '请完成：{{input}}',
  agentId: 'writer',
  outputMode: 'write',
  writes: ['正文/001.txt'],
}

const verdictFail: WorkflowReviewVerdict = {
  pass: false,
  summary: '存在两处缺陷',
  defects: [{ subject: '节奏', detail: '开头拖沓', suggestion: '压缩前两段' }],
  requiredFixes: ['删除重复描写'],
}

function handoff(extra: Partial<WorkflowHandoff> = {}): WorkflowHandoff {
  return {
    nodeId: 'p-1',
    nodeKind: 'prompt',
    title: '写第一节',
    visit: 1,
    attempt: 1,
    settledAt: '2026-01-01T00:00:00.000Z',
    status: 'completed',
    outputSummary: '完成第一节，留下伏笔。',
    artifacts: [{ path: '正文/001.txt', exists: true, bytes: 120, chars: 80, excerpt: '节选正文' }],
    ...extra,
  }
}

describe('parseReviewVerdict：严格 JSON 契约', () => {
  it('合法 JSON（含代码块/前后说明）解析成功并归一可选项', () => {
    const parsed = parseReviewVerdict('```json\n{"pass": true, "summary": " 通过 "}\n```')
    expect(parsed).toEqual({
      ok: true,
      verdict: { pass: true, summary: '通过', defects: [], requiredFixes: [] },
    })
    const fenced = parseReviewVerdict('结论如下：\n{"pass": false, "summary": "不行", "defects": [{"subject": "a", "detail": "b", "suggestion": "c"}], "requiredFixes": ["修"]}\n请处理')
    expect(fenced.ok).toBe(true)
    if (fenced.ok) {
      expect(fenced.verdict.pass).toBe(false)
      expect(fenced.verdict.defects).toHaveLength(1)
      expect(fenced.verdict.requiredFixes).toEqual(['修'])
    }
  })

  it('非法输出/非对象/缺字段/类型错误/未通过无修复项均拒绝', () => {
    expect(parseReviewVerdict('')).toEqual({ ok: false, error: '审查结论不是合法 JSON 对象' })
    expect(parseReviewVerdict('没有 JSON')).toEqual({ ok: false, error: '审查结论不是合法 JSON 对象' })
    expect(parseReviewVerdict('{bad json}')).toEqual({ ok: false, error: '审查结论不是合法 JSON 对象' })
    expect(parseReviewVerdict('[1,2]')).toEqual({ ok: false, error: '审查结论不是合法 JSON 对象' })
    expect(parseReviewVerdict('{"summary":"x"}')).toEqual({ ok: false, error: '审查结论缺少布尔字段 pass' })
    expect(parseReviewVerdict('{"pass":"true","summary":"x"}')).toEqual({ ok: false, error: '审查结论缺少布尔字段 pass' })
    expect(parseReviewVerdict('{"pass":true,"summary":"  "}')).toEqual({ ok: false, error: '审查结论缺少非空 summary' })
    expect(parseReviewVerdict('{"pass":true,"summary":"x","defects":"bad"}')).toEqual({ ok: false, error: '审查结论 defects 必须是数组' })
    expect(parseReviewVerdict('{"pass":true,"summary":"x","defects":[{"subject":"a"}]}')).toEqual({ ok: false, error: '审查结论 defects 条目字段无效' })
    expect(parseReviewVerdict('{"pass":true,"summary":"x","requiredFixes":[1]}')).toEqual({ ok: false, error: '审查结论 requiredFixes 条目无效' })
    expect(parseReviewVerdict('{"pass":false,"summary":"不行"}')).toEqual({ ok: false, error: '审查结论未通过时必须给出 defects 或 requiredFixes' })
    expect(parseReviewVerdict(JSON.stringify({ pass: true, summary: 'x', defects: Array.from({ length: 21 }, () => ({ subject: 'a' })) })))
      .toEqual({ ok: false, error: '审查结论 defects 条目过多' })
    expect(parseReviewVerdict(JSON.stringify({ pass: true, summary: 'x', requiredFixes: Array.from({ length: 21 }, () => 'a') })))
      .toEqual({ ok: false, error: '审查结论 requiredFixes 条目过多' })
  })

  it('超长文本按常量上限截断；空缺陷/空修复数组在未通过时仍视为缺少修复要求', () => {
    const max = C().workflow.outputSummaryMaxChars
    const parsed = parseReviewVerdict(JSON.stringify({ pass: true, summary: 'a'.repeat(max + 50), defects: [], requiredFixes: [] }))
    expect(parsed.ok).toBe(true)
    if (parsed.ok) expect(parsed.verdict.summary).toHaveLength(max)
    expect(parseReviewVerdict('{"pass":false,"summary":"x","defects":[],"requiredFixes":[]}').ok).toBe(false)
  })

  it('formatReviewVerdict 输出可读文本', () => {
    const text = formatReviewVerdict(verdictFail)
    expect(text).toContain('结论：未通过')
    expect(text).toContain('摘要：存在两处缺陷')
    expect(text).toContain('缺陷：')
    expect(text).toContain('- 节奏：开头拖沓（建议：压缩前两段）')
    expect(text).toContain('必须修复：')
    expect(text).toContain('- 删除重复描写')
    expect(formatReviewVerdict({ pass: true, summary: '好', defects: [], requiredFixes: [] })).toBe('结论：通过\n摘要：好')
  })
})

describe('交接与提示词组装', () => {
  it('truncateText / summarizeOutput 受上限约束并带截断后缀', () => {
    expect(truncateText('abc', 10)).toBe('abc')
    const cut = truncateText('abcdefghij'.repeat(5), 20)
    expect(cut.length).toBeLessThanOrEqual(20)
    expect(cut).toContain('截断')
    expect(truncateText('abcdefghij', 6)).toBe('abcdef')
    const long = 'x'.repeat(C().workflow.outputSummaryMaxChars + 100)
    expect(summarizeOutput(long).length).toBeLessThanOrEqual(C().workflow.outputSummaryMaxChars)
  })

  it('renderHandoff 渲染状态/审查/产物与摘录', () => {
    const failed = renderHandoff(handoff({ status: 'failed', error: '模型挂了', artifacts: [], review: verdictFail }), { includeExcerpts: true })
    expect(failed).toContain('节点：写第一节（第 1 次访问，尝试 1）')
    expect(failed).toContain('状态：失败')
    expect(failed).toContain('错误：模型挂了')
    expect(failed).toContain('审查结论：')
    expect(failed).toContain('产物：（无声明产物）')
    const ok = renderHandoff(handoff(), { includeExcerpts: true })
    expect(ok).toContain('状态：完成')
    expect(ok).toContain('摘要：\n完成第一节，留下伏笔。')
    expect(ok).toContain('- 正文/001.txt（存在，120 字节，80 字符）')
    expect(ok).toContain('摘录：节选正文')
    const missing = renderHandoff(handoff({ artifacts: [{ path: '无.txt', exists: false }] }))
    expect(missing).toContain('- 无.txt（不存在）')
  })

  it('执行节点提示词：无人值守规则、输入占位替换、写入/只读交付要求', () => {
    const text = buildPromptNodePrompt({ node: promptNode, runInput: '写雨夜相遇' })
    expect(text).toContain('【无人值守执行规则】')
    expect(text).toContain('不包含其他节点的对话历史')
    expect(text).toContain('不得向用户提问')
    expect(text).toContain('请完成：写雨夜相遇')
    expect(text).toContain('本节点为写入模式，允许写入的产物路径：正文/001.txt')
    expect(text).toContain('（这是工作流的起点节点，没有上游交接内容）')
    expect(text).toContain('【任务输入｜本次运行补充要求】\n写雨夜相遇')

    const readonly = buildPromptNodePrompt({ node: { ...promptNode, outputMode: 'readonly', writes: [] }, runInput: '   ' })
    expect(readonly).toContain('本节点为只读模式')
    expect(readonly).toContain('（无）')
  })

  it('执行节点提示词：失败回退携带审查结论、被审查节点交接与本节点上次交接，且受总预算截断', () => {
    const incoming = {
      when: 'fail' as const,
      reviewTitle: '审查第一节',
      verdict: verdictFail,
      reviewedNodeTitle: '写第一节',
      reviewedHandoff: handoff(),
      targetLastHandoff: handoff({ visit: 2, outputSummary: '上一次修到一半' }),
    }
    const text = buildPromptNodePrompt({ node: { ...promptNode, instruction: '继续写' }, runInput: 'x', incoming })
    expect(text).toContain('上一节点审查未通过（回退修复）')
    expect(text).toContain('（审查节点：审查第一节）')
    expect(text).toContain('【审查结论】')
    expect(text).toContain('存在两处缺陷')
    expect(text).toContain('【被审查节点「写第一节」交接】')
    expect(text).toContain('【本节点上次交接（供继续修复参考）】')
    expect(text).toContain('上一次修到一半')

    setAppConstants({ ...C(), workflow: { ...C().workflow, handoffContextMaxChars: 80 } })
    const bounded = buildPromptNodePrompt({ node: { ...promptNode, instruction: '继续写' }, incoming })
    const contextPart = bounded.slice(bounded.indexOf('【交接上下文】'))
    expect(contextPart.length).toBeLessThan(300)
  })

  it('审查节点提示词包含标准、被审查交接、历史结论与严格 JSON 输出格式', () => {
    const text = buildReviewNodePrompt({
      reviewTitle: '审查节点',
      criteria: '必须完整',
      reviewedPrompt: promptNode,
      reviewedVisit: 2,
      reviewedHandoff: handoff(),
      previousVerdicts: [verdictFail],
    })
    expect(text).toContain('【无人值守审查规则】')
    expect(text).toContain('不得向用户提问')
    expect(text).toContain('【审查标准】\n必须完整')
    expect(text).toContain('【被审查节点】写第一节（第 2 次访问）')
    expect(text).toContain('【被审查节点交接】')
    expect(text).toContain('完成第一节，留下伏笔。')
    expect(text).toContain('【历史审查意见】')
    expect(text).toContain('第 1 次审查')
    expect(text).toContain('{"pass":true,"summary"')
    const empty = buildReviewNodePrompt({
      reviewTitle: '审查节点', criteria: '标准', reviewedPrompt: promptNode, reviewedVisit: 1,
    })
    expect(empty).toContain('（被审查节点没有可用交接内容）')
    expect(empty).toContain('（首次审查）')
  })
})
