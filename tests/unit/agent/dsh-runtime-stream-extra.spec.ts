/**
 * dsh-runtime 流式归一化纯函数边界测试（无运行时引导，网络零外呼）
 *
 * 覆盖 toProfile 手工损坏配置剖面（baseUrl/models/headers/compat 消毒）、
 * summarizeToolArguments 空参/无优先键/非法 JSON 三路径、contentBlockText
 * 非对象块与非文本块剔除、processStreamChunk 未知 chunk 类型与空清洗结果、
 * flushThinkSplitter 思考模式残留冲刷。
 * 运行时引导与会话门面侧见 dsh-runtime-extra.spec.ts。
 */
import { describe, it, expect, vi } from 'vitest'

vi.mock('electron', () => ({
  app: { getPath: vi.fn(() => '/fake/userData') },
}))
vi.mock('../../../src/main/safe-storage', () => ({
  SafeStorageHelper: {
    decrypt: vi.fn((val: string) => val),
    encrypt: vi.fn((val: string) => val),
    isAvailable: vi.fn(() => true),
  },
}))

import { toProfile, toDeepseekConfig } from '../../../src/main/agent/dsh-runtime'
import { processStreamChunk, processSessionEvent, type DshSessionEvent } from '../../../src/main/agent/dsh-stream'
import { ThinkTagSplitter } from '../../../src/main/agent/think-splitter'

type SessionEvent = Parameters<typeof processSessionEvent>[0]

function toolCallEvent(args: unknown): SessionEvent {
  return { type: 'tool/call', data: { callId: 'c1', name: 'read', arguments: args } } as unknown as SessionEvent
}

function toolResultEvent(blocks: unknown[]): SessionEvent {
  return { type: 'tool/result', data: { message: { source: { callId: 'c1' }, content: blocks } } } as unknown as SessionEvent
}

describe('toProfile 手工损坏配置消毒', () => {
  type ProfileProvider = Parameters<typeof toProfile>[1]
  const base: Record<string, unknown> = { id: 'p', name: 'P', baseUrl: 'https://x', api: 'openai-completions' }
  /** 手工损坏配置：经 unknown 强转注入非法字段（models.json 可被外部改坏） */
  const damaged = (overrides: Record<string, unknown>): ProfileProvider =>
    ({ ...base, models: [{ id: 'm', name: 'M' }], ...overrides }) as unknown as ProfileProvider

  it('baseUrl 非字符串按空串剔除', () => {
    expect(toProfile('p', damaged({ baseUrl: 42 }))).toBeNull()
  })

  it('models 非数组/非法条目/重复 id 剔除，仅保留首条合法', () => {
    const profile = toProfile('p', damaged({
      models: ['junk', { id: 'm', name: 'M' }, { id: 'm', name: 'dup' }, { id: 'm2', name: 'M2' }],
    }))
    expect(profile?.models?.map(m => m.id)).toEqual(['m', 'm2'])
  })

  it('headers 逐键剔除非字符串值；全非法则不写 headers', () => {
    const withStrings = toProfile('p', damaged({ headers: { a: 'x', b: 1 } }))
    expect(withStrings?.headers).toEqual({ a: 'x' })
    const allInvalid = toProfile('p', damaged({ headers: { b: 1 } }))
    expect(allInvalid?.headers).toBeUndefined()
  })

  it('headers/compat 非对象按缺省；compat 对象透传', () => {
    const plain = toProfile('p', damaged({ headers: 'oops', compat: 'oops' }))
    expect(plain?.headers).toBeUndefined()
    expect(plain?.compat).toBeUndefined()
    const withCompat = toProfile('p', damaged({ compat: { thinkingFormat: 'qwen' } }))
    expect(withCompat?.compat).toEqual({ thinkingFormat: 'qwen' })
  })
})

describe('summarizeToolArguments 三路径', () => {
  it('空参数串无摘要', () => {
    const events: DshSessionEvent[] = []
    processSessionEvent(toolCallEvent(''), new Map(), e => events.push(e))
    expect(events[0]).toEqual({ type: 'tool_start', tool: 'read', callId: 'c1', paramsSummary: undefined })
  })

  it('无优先键的合法 JSON 回退原文截断', () => {
    const events: DshSessionEvent[] = []
    processSessionEvent(toolCallEvent('{"a":1}'), new Map(), e => events.push(e))
    expect((events[0] as { paramsSummary?: string }).paramsSummary).toBe('{"a":1}')
  })

  it('非法 JSON 回退原文截断', () => {
    const events: DshSessionEvent[] = []
    processSessionEvent(toolCallEvent('{oops'), new Map(), e => events.push(e))
    expect((events[0] as { paramsSummary?: string }).paramsSummary).toBe('{oops')
  })

  it('按 Harness 详情优先级提取单行裸值（file_path 优先 path / questions 取首问 / queries 数组连接）', () => {
    const summaryOf = (args: string): string | undefined => {
      const events: DshSessionEvent[] = []
      processSessionEvent(toolCallEvent(args), new Map(), e => events.push(e))
      return (events[0] as { paramsSummary?: string }).paramsSummary
    }
    expect(summaryOf('{"path":"fallback.ts","file_path":"src/app.ts"}')).toBe('src/app.ts')
    expect(summaryOf('{"description":"  Review\\n parser  ","prompt":"Long"}')).toBe('Review parser')
    expect(summaryOf('{"queries":["React hooks","external store"]}')).toBe('React hooks, external store')
    expect(summaryOf('{"questions":[{"header":"Scope","question":"Which package?"},{"question":"Which mode?"}]}')).toBe('Which package?')
    expect(summaryOf('{"action":"inspect","paths":"a,b"}')).toBe('inspect')
    expect(summaryOf('{"description":" ","command":42,"path":"src/app.ts"}')).toBe('src/app.ts')
    // 超过 160 字素簇截断（省略号计入上限）；码元超限但字素未超限保持完整
    const long = summaryOf(JSON.stringify({ description: '字'.repeat(200) }))
    expect(long).toHaveLength(160)
    expect(long?.endsWith('…')).toBe(true)
    expect(summaryOf(JSON.stringify({ description: '😀'.repeat(100) }))).toBe('😀'.repeat(100))
    // questions 非数组/混入非法项/全空：跳过并继续按后续优先键提取
    expect(summaryOf('{"questions":"not-array","path":"src/app.ts"}')).toBe('src/app.ts')
    expect(summaryOf('{"questions":[null,"bad",{"question":"第二问"},{"question":"第三问"}]}')).toBe('第二问')
    expect(summaryOf('{"questions":[{"question":""}],"path":"src/app.ts"}')).toBe('src/app.ts')
  })
})

describe('contentBlockText 块剔除', () => {
  it('非对象块与非文本块不贡献摘要；缺 content 的外层块按空嵌套展开', () => {
    const events: DshSessionEvent[] = []
    processSessionEvent(toolResultEvent([
      null,
      'str',
      { type: 'image' },
      { type: 'text', text: 'ok' },
    ]), new Map([['c1', 'read']]), e => events.push(e))
    const end = events[0] as { resultSummary?: string }
    expect(end.resultSummary).toBe('ok')
  })
})

describe('processStreamChunk 边界', () => {
  it('未知 chunk 类型不产出事件', () => {
    const events: DshSessionEvent[] = []
    processStreamChunk({ type: 'other' } as never, new ThinkTagSplitter(), e => events.push(e))
    expect(events).toHaveLength(0)
  })

  it('reasoning-delta 清洗后为空不产出事件', () => {
    const events: DshSessionEvent[] = []
    processStreamChunk({ type: 'reasoning-delta', text: '<think></think>' } as never, new ThinkTagSplitter(), e => events.push(e))
    expect(events).toHaveLength(0)
  })

  it('思考模式内回显开标签字面量：清洗后为空不产出 reasoning 事件', () => {
    const events: DshSessionEvent[] = []
    const splitter = new ThinkTagSplitter()
    // 首个 delta 进入思考模式；次个 delta 的思考内容仅为标签字面量 → 清洗为空
    processStreamChunk({ type: 'text-delta', text: '<think>' } as never, splitter, e => events.push(e))
    processStreamChunk({ type: 'text-delta', text: '<think></think>' } as never, splitter, e => events.push(e))
    expect(events).toHaveLength(0)
  })
})

describe('deepseek-native 协议分流', () => {
  type ProfileProvider = Parameters<typeof toProfile>[1]
  const native = (overrides: Record<string, unknown> = {}): ProfileProvider =>
    ({ id: 'deepseek-official', name: 'DeepSeek', baseUrl: 'https://api.deepseek.com', api: 'deepseek-native', models: [{ id: 'deepseek-chat', name: 'DeepSeek Chat' }], ...overrides }) as unknown as ProfileProvider

  it('toProfile 对 deepseek-native 返回 null（走官方适配器独立挂载，不进 pi-ai profile 层）', () => {
    expect(toProfile('deepseek-official', native())).toBeNull()
  })

  it('toDeepseekConfig 产出适配器配置：凭据引用 + 端点 + 模型目录', () => {
    const cfg = toDeepseekConfig('deepseek-official', native())
    expect(cfg).toMatchObject({ baseURL: 'https://api.deepseek.com', models: [{ id: 'deepseek-chat', name: 'DeepSeek Chat' }] })
    expect(String(cfg?.apiKeyEnv)).toMatch(/^INKMIND_KEY_DEEPSEEK_OFFICIAL_[0-9A-F]{6}$/)
  })

  it('条目 id 与适配器路由 id 不符即跳过（模型绑定前缀无法命中，等同损坏条目）', () => {
    expect(toDeepseekConfig('my-deepseek', native())).toBeNull()
  })

  it('baseUrl 缺失/非字符串跳过；模型损坏剔除（重复 id/空 name 回退 id/非法容量按未配置）', () => {
    expect(toDeepseekConfig('deepseek-official', native({ baseUrl: '' }))).toBeNull()
    expect(toDeepseekConfig('deepseek-official', native({ baseUrl: 42 }))).toBeNull()
    const cfg = toDeepseekConfig('deepseek-official', native({
      models: [
        { id: 'm', name: 'M', contextWindow: 0 },
        { id: 'm', name: 'dup' },
        { id: 'm2', name: '' },
        'junk',
      ],
    }))
    expect(cfg?.models).toEqual([{ id: 'm', name: 'M' }, { id: 'm2', name: 'm2' }])
  })

  it('模型清单为空时省略 models 键（走适配器出厂目录）', () => {
    const cfg = toDeepseekConfig('deepseek-official', native({ models: [] }))
    expect(cfg).not.toHaveProperty('models')
  })
})
