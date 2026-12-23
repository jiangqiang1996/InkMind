/**
 * 判断结论解析与节点交接上下文组装单测（src/shared/workflow/decision.ts / handoff.ts）。
 */
import { describe, it, expect } from 'vitest'
import { C } from '../../../src/shared/app-config.js'
import {
  formatDecisionVerdict,
  parseDecisionVerdict,
} from '../../../src/shared/workflow/decision.js'
import {
  buildDecisionNodePrompt,
  buildPromptNodePrompt,
  formatVerdictHistory,
  renderHandoff,
  summarizeOutput,
  truncateText,
  type NodeIncomingContext,
} from '../../../src/shared/workflow/handoff.js'
import type {
  WorkflowDecisionNode,
  WorkflowDecisionVerdict,
  WorkflowHandoff,
  WorkflowPromptNode,
} from '../../../src/shared/types/workflow.js'

const verdict = (overrides: Partial<WorkflowDecisionVerdict> = {}): WorkflowDecisionVerdict => ({
  pass: false,
  summary: '缺少关键场景',
  defects: [{ subject: '场景不足', detail: '第三场缺失', suggestion: '补齐第三场' }],
  requiredFixes: ['补齐第三场'],
  ...overrides,
})

const handoff = (overrides: Partial<WorkflowHandoff> = {}): WorkflowHandoff => ({
  nodeId: 'p-1',
  nodeKind: 'prompt',
  title: '执行节点',
  visit: 1,
  attempt: 1,
  settledAt: '2026-01-01T00:00:00.000Z',
  status: 'completed',
  outputSummary: '完成初稿',
  artifacts: [],
  ...overrides,
})

describe('parseDecisionVerdict', () => {
  it('解析裸 JSON / ```json 代码块 / 前后夹带说明文字', () => {
    const plain = parseDecisionVerdict('{"pass":true,"summary":"通过"}')
    expect(plain).toEqual({ ok: true, verdict: { pass: true, summary: '通过', defects: [], requiredFixes: [] } })
    const fenced = parseDecisionVerdict('```json\n{"pass":false,"summary":"不行","requiredFixes":["修复 A"]}\n```')
    expect(fenced).toMatchObject({ ok: true, verdict: { pass: false, requiredFixes: ['修复 A'] } })
    const embedded = parseDecisionVerdict('结论如下：{"pass":true,"summary":"好"} 以上')
    expect(embedded).toMatchObject({ ok: true })
  })

  it('defects 允许只给 subject，detail/suggestion 可省略或为空', () => {
    const parsed = parseDecisionVerdict('{"pass":false,"summary":"有缺陷","defects":[{"subject":"结构"},{"subject":"人物","detail":"单薄"}]}')
    expect(parsed).toEqual({
      ok: true,
      verdict: {
        pass: false,
        summary: '有缺陷',
        defects: [
          { subject: '结构', detail: '', suggestion: '' },
          { subject: '人物', detail: '单薄', suggestion: '' },
        ],
        requiredFixes: [],
      },
    })
  })

  it('拒绝非法 JSON / 非对象 / 缺 pass / 缺 summary / 非法数组与字段', () => {
    const cases: Array<[string, string]> = [
      ['', '判断结论不是合法 JSON 对象'],
      ['not json', '判断结论不是合法 JSON 对象'],
      ['{bad}', '判断结论不是合法 JSON 对象'],
      ['[]', '判断结论不是合法 JSON 对象'],
      ['{"pass":"yes","summary":"x"}', '判断结论缺少布尔字段 pass'],
      ['{"pass":true}', '判断结论缺少非空 summary'],
      ['{"pass":true,"summary":"   "}', '判断结论缺少非空 summary'],
      ['{"pass":true,"summary":"x","defects":"no"}', '判断结论 defects 必须是数组'],
      [`{"pass":true,"summary":"x","defects":${JSON.stringify(Array.from({ length: 21 }, () => ({ subject: 'a' })))}}`, '判断结论 defects 条目过多'],
      ['{"pass":true,"summary":"x","defects":[null]}', '判断结论 defects 条目无效'],
      ['{"pass":true,"summary":"x","defects":[{"subject":"a","detail":1}]}', '判断结论 defects 条目字段无效'],
      ['{"pass":true,"summary":"x","defects":[{"subject":"a","suggestion":1}]}', '判断结论 defects 条目字段无效'],
      ['{"pass":true,"summary":"x","requiredFixes":"no"}', '判断结论 requiredFixes 必须是数组'],
      [`{"pass":true,"summary":"x","requiredFixes":${JSON.stringify(Array.from({ length: 21 }, () => 'f'))}}`, '判断结论 requiredFixes 条目过多'],
      ['{"pass":true,"summary":"x","requiredFixes":[""]}', '判断结论 requiredFixes 条目无效'],
      ['{"pass":false,"summary":"x"}', '判断结论为假时必须给出 defects 或 requiredFixes'],
    ]
    for (const [input, error] of cases) {
      expect(parseDecisionVerdict(input), input).toEqual({ ok: false, error })
    }
  })

  it('超长字段按上限截断且不切断代理对', () => {
    const max = C().workflow.outputSummaryMaxChars
    const summary = 'a'.repeat(max - 1) + '😀' + 'b'
    const parsed = parseDecisionVerdict(JSON.stringify({ pass: true, summary }))
    expect(parsed.ok).toBe(true)
    if (parsed.ok) {
      expect(parsed.verdict.summary.length).toBe(max - 1)
      expect(parsed.verdict.summary).toBe('a'.repeat(max - 1))
    }
    const defect = parseDecisionVerdict(JSON.stringify({
      pass: false,
      summary: 'x',
      defects: [{ subject: 's'.repeat(300), detail: 'd'.repeat(3000), suggestion: 'g'.repeat(3000) }],
    }))
    expect(defect.ok).toBe(true)
    if (defect.ok) {
      expect(defect.verdict.defects[0]!.subject).toHaveLength(200)
      expect(defect.verdict.defects[0]!.detail).toHaveLength(2000)
      expect(defect.verdict.defects[0]!.suggestion).toHaveLength(2000)
    }
  })
})

describe('formatDecisionVerdict / formatVerdictHistory', () => {
  it('格式化通过结论与缺陷/修复列表', () => {
    expect(formatDecisionVerdict({ pass: true, summary: '通过', defects: [], requiredFixes: [] })).toBe('结论：真\n摘要：通过')
    const text = formatDecisionVerdict(verdict())
    expect(text).toContain('结论：假')
    expect(text).toContain('缺陷：\n- 场景不足：第三场缺失（建议：补齐第三场）')
    expect(text).toContain('必须修复：\n- 补齐第三场')
    const partial = formatDecisionVerdict({ pass: false, summary: 'x', defects: [{ subject: 'A', detail: '', suggestion: '改' }], requiredFixes: [] })
    expect(partial).toContain('- A（建议：改）')
  })

  it('历史结论空返回首次判断，多条只保留最近 N 条', () => {
    expect(formatVerdictHistory(undefined)).toBe('（首次判断）')
    expect(formatVerdictHistory([])).toBe('（首次判断）')
    const list = Array.from({ length: 7 }, (_, i) => ({ pass: false, summary: `第${i}次`, defects: [], requiredFixes: ['修'] }))
    const text = formatVerdictHistory(list)
    expect(text).not.toContain('第0次')
    expect(text).toContain('第6次')
    expect(formatVerdictHistory(list, 10)).toContain('第0次')
  })
})

describe('truncateText / summarizeOutput / renderHandoff', () => {
  it('截断：短文本原样、超长带后缀、上限小于后缀长度时硬截断', () => {
    expect(truncateText('abc', 10)).toBe('abc')
    expect(truncateText('abcdefghij', 8)).toBe('abcdefgh')
    expect(truncateText('abcdefghij', 3)).toBe('abc')
    expect(truncateText('abcdef', 0)).toBe('')
    // 截断点落在代理对中间：回退一位，不产出孤立代理项（emoji 占 2 个码元）
    const cut = truncateText(`a${String.fromCodePoint(0x1F600)}tail`, 2, '')
    expect(cut).toBe('a')
    expect(cut.isWellFormed()).toBe(true)
    expect(summarizeOutput('  hello  ')).toBe('hello')
    expect(summarizeOutput('x'.repeat(C().workflow.outputSummaryMaxChars + 100)).length).toBeLessThanOrEqual(C().workflow.outputSummaryMaxChars)
  })

  it('渲染完整交接包（循环项/判决/产物/摘录/错误）', () => {
    const rendered = renderHandoff(handoff({
      status: 'failed',
      loopItem: '0001-开端',
      error: '超时',
      verdict: verdict(),
      artifacts: [
        { path: '正文/0001.txt', exists: true, bytes: 100, chars: 50, excerpt: '第一段\n第二段' },
        { path: '正文/0002.txt', exists: false },
      ],
    }), { includeExcerpts: true })
    expect(rendered).toContain('循环项：0001-开端')
    expect(rendered).toContain('错误：超时')
    expect(rendered).toContain('判断结论：')
    expect(rendered).toContain('- 正文/0001.txt（存在，100 字节，50 字符）')
    expect(rendered).toContain('  摘录：第一段\n  第二段')
    expect(rendered).toContain('- 正文/0002.txt（不存在）')
    expect(renderHandoff(handoff())).toContain('产物：（无声明产物）')
  })
})

describe('节点提示词组装', () => {
  const promptNode: WorkflowPromptNode = {
    id: 'p-1',
    kind: 'prompt',
    title: '写作',
    position: { x: 0, y: 0 },
    instruction: '按 {{input}} 写 {{item}}',
    agentId: 'novel-writer',
    outputMode: 'write',
    writes: ['正文/{{item}}.txt'],
  }
  const decisionNode: WorkflowDecisionNode = {
    id: 'd-1',
    kind: 'decision',
    title: '判断',
    position: { x: 0, y: 0 },
    instruction: '检查 {{item}} 是否满足 {{input}}',
  }

  it('buildPromptNodePrompt：起点/执行节点/写入与只读规则/运行输入替换/运行参数段', () => {
    const start = buildPromptNodePrompt({ node: promptNode, runInput: '本次要求', params: { topic: '雨夜剑客', style: '' } })
    expect(start).toContain('【无人值守执行规则】')
    expect(start).toContain('按 本次要求 写 {{item}}')
    expect(start).toContain('本次运行补充要求】\n本次要求')
    expect(start).toContain('没有上游交接内容')
    expect(start).toContain('本节点为写入模式，允许写入的产物路径：正文/{{item}}.txt')
    expect(start).toContain('【运行参数】\n- topic：雨夜剑客')
    expect(start).not.toContain('style：')
    const readonly = buildPromptNodePrompt({ node: { ...promptNode, outputMode: 'readonly', writes: [], instruction: '' } })
    expect(readonly).toContain('本节点为只读模式')
    expect(readonly).toContain('【任务输入｜本次运行补充要求】\n（无）')
    expect(readonly).toContain('【执行目标】\n')
  })

  it('buildPromptNodePrompt：各类入口描述、上游交接与上次交接、上下文预算截断', () => {
    const cases: Array<[NodeIncomingContext, string]> = [
      [{ when: 'always', sourceKind: 'loop', sourceTitle: '循环', loopItem: 'a', loopIndex: 1, loopTotal: 2 }, '开始新一项迭代（第 1/2 项：a）'],
      [{ when: 'pass', sourceKind: 'loop', sourceTitle: '循环' }, '全部迭代完成'],
      [{ when: 'pass', sourceKind: 'decision', sourceTitle: '判断' }, '判定为真'],
      [{ when: 'fail', sourceKind: 'decision', sourceTitle: '判断' }, '判定为假'],
      [{ when: 'always', sourceKind: 'prompt', sourceTitle: '上游' }, '上游节点「上游」执行完成'],
      [{ when: 'always' }, '上游节点执行完成'],
    ]
    for (const [incoming, expected] of cases) {
      expect(buildPromptNodePrompt({ node: promptNode, incoming })).toContain(expected)
    }
    const loopIncoming: NodeIncomingContext = {
      when: 'fail',
      sourceKind: 'decision',
      sourceTitle: '判断',
      verdict: verdict(),
      loopItem: '0002-发展',
      loopIndex: 2,
      loopTotal: 3,
      targetLastHandoff: handoff({ visit: 1, outputSummary: '上次稿', loopItem: '0002-发展' }),
    }
    const withContext = buildPromptNodePrompt({ node: promptNode, incoming: loopIncoming })
    expect(withContext).toContain('【当前循环项】\n0002-发展（第 2/3 项）')
    expect(withContext).toContain('【上游判断结论】')
    expect(withContext).toContain('【本节点上次交接（供继续修复参考）】')
    expect(withContext).toContain('上次稿')
    // 上游交接已有 verdict 时不重复渲染独立判断结论段
    const withHandoff = buildPromptNodePrompt({
      node: promptNode,
      incoming: {
        when: 'fail',
        sourceKind: 'decision',
        sourceTitle: '判断',
        verdict: verdict(),
        sourceHandoff: handoff({ nodeKind: 'decision', verdict: verdict() }),
      },
    })
    expect(withHandoff.match(/【上游判断结论】/g)).toBeNull()
    expect(withHandoff).toContain('【上游节点「判断」交接】')
    // 超长上下文按预算截断
    const long = buildPromptNodePrompt({
      node: promptNode,
      incoming: {
        when: 'always',
        sourceKind: 'prompt',
        sourceHandoff: handoff({ outputSummary: 'x'.repeat(C().workflow.handoffContextMaxChars + 100) }),
        targetLastHandoff: handoff({ outputSummary: 'y'.repeat(C().workflow.handoffContextMaxChars) }),
      },
    })
    expect(long.length).toBeLessThan(C().workflow.handoffContextMaxChars + 1800)
    expect(long).toContain('内容过长已截断')
  })

  it('buildDecisionNodePrompt：判断规则/历史结论截断/输出格式/输入替换', () => {
    const text = buildDecisionNodePrompt({
      node: decisionNode,
      runInput: '本轮',
      params: { topic: '雨夜剑客' },
      previousVerdicts: [verdict()],
      incoming: {
        when: 'always',
        sourceKind: 'prompt',
        sourceTitle: '写作',
        sourceHandoff: handoff({
          artifacts: [{ path: '正文/0001.txt', exists: true, bytes: 10, chars: 5, excerpt: '摘录' }],
        }),
      },
    })
    expect(text).toContain('【无人值守判断规则】')
    expect(text).toContain('检查 {{item}} 是否满足 本轮')
    expect(text).toContain('【历史判断结论】')
    expect(text).toContain('第 1 次判断')
    expect(text).toContain('【运行参数】\n- topic：雨夜剑客')
    expect(text).toContain('【输出格式】')
    expect(text).toContain('摘录：摘录')
    const start = buildDecisionNodePrompt({ node: { ...decisionNode, instruction: '' } })
    expect(start).toContain('（这是工作流的起点节点，没有上游交接内容。）')
    expect(start).toContain('（首次判断）')
  })
})
