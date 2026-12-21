/** DeepSeek Harness ui-chat 过程分组/活动摘要纯派生逻辑单测。 */
import { describe, expect, it } from 'vitest'
import {
  assistantTurnStats,
  buildAssistantFlow,
  normalizeProcessDetail,
  processActivity,
  processActivityOfTool,
  processGroupActivity,
  processGroupTitle,
  processTitle,
  thinkingTitle,
  toolDetailFromSummary,
  type ProcessMember,
} from '@renderer/utils/chat-process'
import type { ChatTimelineItem, ReasoningCard, SubSessionCard, ToolEventSummary } from '@shared/types'

function reasoning(content: string, loading = false): ChatTimelineItem {
  const card: ReasoningCard = { content, loading }
  return { kind: 'reasoning', reasoning: card }
}

function tool(id: string, name: string, extra: Partial<ToolEventSummary> = {}): ChatTimelineItem {
  return {
    kind: 'tool',
    tool: { id, tool: name, phase: 'end', loading: false, success: true, ...extra },
  }
}

function sub(id: string, status: SubSessionCard['status'] = 'done'): ChatTimelineItem {
  return {
    kind: 'sub',
    sub: {
      subTaskId: id, taskId: `subagent:${id}`, agentId: 'novel-writer', agentLabel: '写手',
      depth: 1, status, text: '', toolEvents: [],
    },
  }
}

function member(item: ChatTimelineItem, index = 0): ProcessMember {
  if (item.kind === 'reasoning') return { kind: 'reasoning', key: `reasoning:${index}`, index, item }
  if (item.kind === 'tool') return { kind: 'tool', key: `tool:${item.tool.id}`, index, item }
  if (item.kind === 'sub') return { kind: 'sub', key: `sub:${item.sub.subTaskId}`, index, item }
  throw new Error('unsupported member')
}

describe('processActivityOfTool 工具名分类（Harness 精确名称表）', () => {
  it('按名称表分类，不转大小写/不剥离命名空间/不按参数推断', () => {
    expect(processActivityOfTool('read')).toBe('read')
    expect(processActivityOfTool('read_image')).toBe('readImage')
    expect(processActivityOfTool('grep')).toBe('search')
    expect(processActivityOfTool('glob')).toBe('search')
    expect(processActivityOfTool('script_inspect')).toBe('search')
    expect(processActivityOfTool('subagent_inspect')).toBe('search')
    expect(processActivityOfTool('terminal_inspect')).toBe('search')
    expect(processActivityOfTool('write')).toBe('write')
    expect(processActivityOfTool('edit')).toBe('edit')
    expect(processActivityOfTool('apply_patch')).toBe('edit')
    expect(processActivityOfTool('bash')).toBe('commands')
    expect(processActivityOfTool('pwsh')).toBe('commands')
    expect(processActivityOfTool('exec_command')).toBe('commands')
    expect(processActivityOfTool('write_stdin')).toBe('commands')
    expect(processActivityOfTool('terminal_open')).toBe('commands')
    expect(processActivityOfTool('run_code')).toBe('code')
    expect(processActivityOfTool('cua_run_code')).toBe('code')
    expect(processActivityOfTool('web_search')).toBe('webSearch')
    expect(processActivityOfTool('web_fetch')).toBe('webFetch')
    expect(processActivityOfTool('subagent')).toBe('subagents')
    expect(processActivityOfTool('subagent_codex')).toBe('subagents')
    expect(processActivityOfTool('todo_write')).toBe('plan')
    expect(processActivityOfTool('create_goal')).toBe('plan')
    expect(processActivityOfTool('update_goal')).toBe('plan')
    expect(processActivityOfTool('get_goal')).toBe('plan')
    expect(processActivityOfTool('ask_user_question')).toBe('questions')
    expect(processActivityOfTool('request_user_input')).toBe('questions')
    // 表外/大小写/命名空间/InkMind 专属工具归 tools
    expect(processActivityOfTool('Read')).toBe('tools')
    expect(processActivityOfTool('functions.read')).toBe('tools')
    expect(processActivityOfTool('mcp.read')).toBe('tools')
    expect(processActivityOfTool('script')).toBe('tools')
    expect(processActivityOfTool('count_words')).toBe('tools')
  })
})

describe('normalizeProcessDetail / toolDetailFromSummary', () => {
  it('合并空白、去首尾、限 160 字素簇且省略号计入上限', () => {
    expect(normalizeProcessDetail('  读取\n\n  文件\t路径  ')).toBe('读取 文件 路径')
    expect(normalizeProcessDetail('字'.repeat(160))).toBe('字'.repeat(160))
    const truncated = normalizeProcessDetail('字'.repeat(200))
    expect(truncated).toHaveLength(160)
    expect(truncated.endsWith('…')).toBe(true)
    // 代理对按一个字素簇计数
    const emoji = normalizeProcessDetail('😀'.repeat(161))
    expect(Array.from(emoji.endsWith('…') ? emoji.slice(0, -1) : emoji)).toHaveLength(159)
    expect(emoji.endsWith('…')).toBe(true)
    // 码元长度超限但字素簇未超限：完整保留（遍历结束走正常返回）
    expect(normalizeProcessDetail('😀'.repeat(100))).toBe('😀'.repeat(100))
  })

  it('从裸详情/历史 key: value/原始 JSON 提取 Harness 优先级详情', () => {
    expect(toolDetailFromSummary('正文/第一章.txt', 'read')).toBe('正文/第一章.txt')
    expect(toolDetailFromSummary('file_path: 正文/第一章.txt', 'read')).toBe('正文/第一章.txt')
    expect(toolDetailFromSummary('{"file_path":"src/app.ts","path":"fallback.ts"}', 'read')).toBe('src/app.ts')
    expect(toolDetailFromSummary('{"description":"Review parser","prompt":"Long"}', 'subagent')).toBe('Review parser')
    expect(toolDetailFromSummary('{"queries":["React hooks","external store"]}', 'web_search')).toBe('React hooks, external store')
    expect(toolDetailFromSummary('{"questions":[{"header":"Scope","question":"Which package?"},{"question":"Which mode?"}]}', 'ask_user_question')).toBe('Which package?')
    expect(toolDetailFromSummary('{"questions":[null,"bad",{"question":""},{"question":"第二个问题"}]}', 'ask_user_question')).toBe('第二个问题')
    expect(toolDetailFromSummary('{"questions":"not-array","path":"fallback.ts"}', 'ask_user_question')).toBe('fallback.ts')
    expect(toolDetailFromSummary('{"questions":[{"question":"  "}],"path":"fallback.ts"}', 'ask_user_question')).toBe('fallback.ts')
    expect(toolDetailFromSummary('{"description":42,"path":"src/app.ts"}', 'read')).toBe('src/app.ts')
    expect(toolDetailFromSummary('{"action":"inspect","paths":"a,b"}', 'script')).toBe('inspect')
    // 空值/无受支持字段/数组 JSON 回退
    expect(toolDetailFromSummary('', 'read')).toBe('read')
    expect(toolDetailFromSummary(undefined, 'write')).toBe('write')
    expect(toolDetailFromSummary('{"a":1}', 'read')).toBe('{"a":1}')
    expect(toolDetailFromSummary('[1,2]', 'read')).toBe('[1,2]')
    expect(toolDetailFromSummary('{oops', 'read')).toBe('{oops')
  })
})

describe('processActivity 汇总', () => {
  it('计数按次数降序、同数保持首次出现顺序；重复 callId 只计一次', () => {
    const summary = processActivity([
      member(tool('c1', 'bash')),
      member(tool('c2', 'read')),
      member(tool('c1', 'bash')),
      member(tool('c3', 'read')),
    ])
    expect(summary.counts).toEqual([
      { kind: 'read', count: 2 },
      { kind: 'commands', count: 1 },
    ])
    expect(summary.running).toBeUndefined()
  })

  it('实时活动取最后一个运行中工具及其详情（paramsSummary）', () => {
    const summary = processActivity([
      member(tool('c1', 'bash', { loading: true, paramsSummary: 'npm test' })),
      member(tool('c2', 'read', { loading: true, paramsSummary: '设计/剧本设定.md' })),
      member(tool('c3', 'write', { loading: false })),
    ])
    expect(summary.running).toBe('read')
    expect(summary.runningDetail).toBe('设计/剧本设定.md')
    expect(summary.counts).toEqual([
      { kind: 'commands', count: 1 },
      { kind: 'read', count: 1 },
      { kind: 'write', count: 1 },
    ])
  })

  it('无运行中工具时实时详情取最近推理段落（移除 **、合并空白）', () => {
    const summary = processActivity([
      member(reasoning('第一段\n\n**最新** 思考\n第二行'), 0),
      member(tool('c1', 'read'), 1),
    ])
    expect(summary.running).toBeUndefined()
    expect(summary.runningDetail).toBe('最新 思考 第二行')
    expect(summary.counts).toEqual([{ kind: 'read', count: 1 }])
    // 仅有空段落/无可用推理时详情为空，且零计数时子会话类别不残留
    const empty = processActivity([member(reasoning('  \n\n ** ** '), 0), member(reasoning('尾段'), 1)])
    expect(empty.runningDetail).toBe('尾段')
  })

  it('子会话卡片计入 subagents，但同组已有 subagent 工具调用时不重复计数', () => {
    const onlySub = processActivity([member(sub('s1')), member(sub('s2')), member(sub('s1'))])
    expect(onlySub.counts).toEqual([{ kind: 'subagents', count: 2 }])
    const onlyTool = processActivity([member(tool('c1', 'subagent'))])
    expect(onlyTool.counts).toEqual([{ kind: 'subagents', count: 1 }])
    const withTool = processActivity([member(tool('c1', 'subagent')), member(sub('s1')), member(sub('s2'))])
    expect(withTool.counts).toEqual([{ kind: 'subagents', count: 1 }])
  })
})

describe('过程组标题与图标类别（Harness 组合规则）', () => {
  const summary = (counts: Array<[Parameters<typeof processTitle>[0]['counts'][number]['kind'], number]>, extra: Partial<{ running: Parameters<typeof processGroupTitle>[0]['running']; runningDetail: string }> = {}) => ({
    counts: counts.map(([kind, count]) => ({ kind, count })),
    running: extra.running,
    runningDetail: extra.runningDetail ?? '',
  })

  it('已结束组：零/一/二/三/四类文案', () => {
    expect(processTitle(summary([]))).toBe('已完成分析')
    expect(processTitle(summary([['read', 3]]))).toBe('已读取文件')
    expect(processTitle(summary([['read', 2], ['search', 1]]))).toBe('已读取文件并搜索代码')
    expect(processTitle(summary([['commands', 2], ['read', 1]]))).toBe('执行了命令并已读取文件')
    expect(processTitle(summary([['read', 2], ['commands', 1], ['edit', 1]]))).toBe('已读取文件，执行了命令，修改了文件')
    expect(processTitle(summary([['read', 2], ['commands', 1], ['edit', 1], ['write', 1]]))).toBe('已读取文件，执行了命令，修改了文件等')
  })

  it('未结束组：运行工具 / 分析请求 / 下一步思考', () => {
    expect(processGroupTitle(summary([], { running: 'read', runningDetail: 'a.md' }), false)).toBe('正在读取文件 · a.md')
    expect(processGroupTitle(summary([], { running: 'read', runningDetail: 'a.md' }), false, false)).toBe('正在读取文件')
    expect(thinkingTitle(summary([]))).toBe('正在分析请求')
    expect(thinkingTitle(summary([['read', 1]]))).toBe('已读取文件，正在思考下一步')
    expect(processGroupTitle(summary([['read', 1]], { runningDetail: '复盘中' }), false)).toBe('已读取文件，正在思考下一步 · 复盘中')
    expect(processGroupTitle(summary([['read', 1]]), true)).toBe('已读取文件')
  })

  it('图标类别：已结束取计数首位，未结束取实时类别', () => {
    expect(processGroupActivity(summary([]), true)).toBe('thinking')
    expect(processGroupActivity(summary([['read', 1], ['commands', 1]]), true)).toBe('read')
    expect(processGroupActivity(summary([['read', 1]]), false)).toBe('thinking')
    expect(processGroupActivity(summary([['read', 1]], { running: 'commands' }), false)).toBe('commands')
  })
})

describe('buildAssistantFlow 分组与边界', () => {
  it('思考/工具/子会话归组，回复切断并关闭前组', () => {
    const items: ChatTimelineItem[] = [
      reasoning('先想'),
      tool('c1', 'read', { paramsSummary: 'a.md' }),
      { kind: 'text', text: '我先读取文件' },
      tool('c2', 'write'),
      sub('s1'),
    ]
    const rows = buildAssistantFlow(items, false)
    expect(rows.map(row => row.kind)).toEqual(['process', 'reply', 'process'])
    const first = rows[0]!
    if (first.kind !== 'process') throw new Error('unexpected')
    expect(first.group.closed).toBe(true)
    expect(first.group.members.map(m => m.kind)).toEqual(['reasoning', 'tool'])
    expect(first.group.summary.counts).toEqual([{ kind: 'read', count: 1 }])
    const reply = rows[1]!
    if (reply.kind !== 'reply') throw new Error('unexpected')
    expect(reply.text).toBe('我先读取文件')
    expect(reply.index).toBe(2)
    const trailing = rows[2]!
    if (trailing.kind !== 'process') throw new Error('unexpected')
    expect(trailing.group.closed).toBe(true)
    expect(trailing.group.members.map(m => m.kind)).toEqual(['tool', 'sub'])
  })

  it('流式尾组未关闭；空白思考不入组、空白正文不拆组', () => {
    const items: ChatTimelineItem[] = [
      reasoning('   '),
      tool('c1', 'read'),
      { kind: 'text', text: ' \n ' },
      tool('c2', 'read'),
    ]
    const streaming = buildAssistantFlow(items, true)
    expect(streaming).toHaveLength(1)
    const group = streaming[0]!
    if (group.kind !== 'process') throw new Error('unexpected')
    expect(group.group.closed).toBe(false)
    expect(group.group.members).toHaveLength(2)

    const streamedReply = buildAssistantFlow([{ kind: 'text', text: '半句话' }], true)
    expect(streamedReply).toEqual([{ kind: 'reply', key: 'reply:0', index: 0, text: '半句话' }])
  })

  it('稳定 key 来自首成员身份；整轮统计分别计数回复/普通工具/子代理', () => {
    const rows = buildAssistantFlow([
      tool('c1', 'read'),
      { kind: 'text', text: '进展' },
      tool('c2', 'subagent'),
      sub('s1'),
      tool('c3', 'script'),
      { kind: 'text', text: '最终回答' },
    ], false)
    expect(rows[0]?.key).toBe('process:tool:c1')
    expect(rows[2]?.key).toBe('process:tool:c2')
    expect(assistantTurnStats(rows)).toEqual({ messageCount: 2, toolCallCount: 2, subagentCount: 2 })
  })
})
