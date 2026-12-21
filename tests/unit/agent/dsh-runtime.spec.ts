/**
 * dsh-runtime 归一化单元测试
 *
 * processSessionEvent：tool/result 分支的多块摘要提取——外层 content 数组的每个 tool-result 块
 * 的嵌套 content 全部并入摘要（此前仅读 content[0]，第 2 块起被静默丢弃），
 * 且任一块 isError 或事件级 error 存在时按失败上报。
 * toProfile：容量字段继承口径——未配置不写硬编码回退（避免猜测值物化为单次请求输出上限），
 * 显式配置透传、损坏值按未配置处理。
 */
import { describe, it, expect, vi } from 'vitest'

// dsh-runtime 传递依赖 safe-storage/local-credentials（electron）：单测以最小桩隔离
vi.mock('electron', () => ({
  app: { getPath: vi.fn(() => '/fake/userData') }
}))
vi.mock('../../../src/main/safe-storage', () => ({
  SafeStorageHelper: {
    decrypt: vi.fn((val: string) => val),
    encrypt: vi.fn((val: string) => val),
    isAvailable: vi.fn(() => true)
  }
}))

import { toProfile, toDeepseekConfig, checkProviderRoute, promptWithContinuation, releaseDshRuntimeForWorkspaceChange } from '../../../src/main/agent/dsh-runtime'
import { processSessionEvent, type DshSessionEvent } from '../../../src/main/agent/dsh-stream'
import { sanitizeReasoningEfforts } from '../../../src/shared/reasoning-efforts'
import { C } from '../../../src/shared/app-config'

// max-tokens 续写参数（与被测代码同源 defaults/constants.json；setup 已填充出厂常量）
const OUTPUT_CONTINUATION_PROMPT = C().limits.outputContinuationPrompt
const MAX_OUTPUT_CONTINUATIONS = C().agentContext.maxOutputContinuations

type SessionEvent = Parameters<typeof processSessionEvent>[0]

/** 组装 tool/result 事件（SDK 类型将 content 收窄为单元组，多块场景经 unknown 强转注入） */
function toolResultEvent(content: unknown[], error?: unknown, isError = false): SessionEvent {
  return {
    type: 'tool/result',
    data: {
      message: { source: { callId: 'call-1' }, content, isError },
      ...(error !== undefined ? { error } : {}),
    },
  } as unknown as SessionEvent
}

function textBlock(text: string) {
  return { type: 'text', text }
}

function run(event: SessionEvent, toolNames = new Map<string, string>()): DshSessionEvent[] {
  const emitted: DshSessionEvent[] = []
  processSessionEvent(event, toolNames, e => emitted.push(e))
  return emitted
}

describe('processSessionEvent tool/result 多块摘要', () => {
  it('合并外层所有 tool-result 块的嵌套文本（不再只取第 1 块）', () => {
    const emitted = run(toolResultEvent([textBlock('第一块'), textBlock('第二块')]), new Map([['call-1', 'read']]))
    expect(emitted).toHaveLength(1)
    const end = emitted[0] as Extract<DshSessionEvent, { type: 'tool_end' }>
    expect(end.type).toBe('tool_end')
    expect(end.tool).toBe('read')
    expect(end.callId).toBe('call-1')
    expect(end.resultSummary).toContain('第一块')
    expect(end.resultSummary).toContain('第二块')
    expect(end.success).toBe(true)
  })

  it('任意外层块 isError=true 时按失败上报', () => {
    const emitted = run(toolResultEvent([textBlock('正文')], undefined, true))
    const end = emitted[0] as Extract<DshSessionEvent, { type: 'tool_end' }>
    expect(end.success).toBe(false)
  })

  it('事件级 error 存在时按失败上报', () => {
    const emitted = run(toolResultEvent([textBlock('内容')], { name: 'AbortError', code: 'aborted' }))
    const end = emitted[0] as Extract<DshSessionEvent, { type: 'tool_end' }>
    expect(end.success).toBe(false)
  })

  it('未登记工具名时回落 tool', () => {
    const emitted = run(toolResultEvent([textBlock('内容')]))
    const end = emitted[0] as Extract<DshSessionEvent, { type: 'tool_end' }>
    expect(end.tool).toBe('tool')
  })

  it('空内容块产出 undefined 摘要但仍是成功终态', () => {
    const emitted = run(toolResultEvent([]))
    const end = emitted[0] as Extract<DshSessionEvent, { type: 'tool_end' }>
    expect(end.resultSummary).toBeUndefined()
    expect(end.success).toBe(true)
  })
})

type ProfileProvider = Parameters<typeof toProfile>[1]

/** 最小合法供应商配置（modelOverrides 缺省即未配置容量） */
function profileProvider(modelOverrides?: unknown): ProfileProvider {
  return {
    id: 'p1',
    name: '供应商一',
    baseUrl: 'https://example.com/v1',
    models: [{ id: 'm1', name: '模型一' }],
    ...(modelOverrides === undefined ? {} : { modelOverrides }),
  } as ProfileProvider
}

describe('toProfile 容量继承', () => {
  it('未配置模型容量时 entry 不写回退值，由路由级 defaultMaxTokens 兜底', () => {
    const profile = toProfile('p1', profileProvider())
    expect(profile?.models).toEqual([{ id: 'm1', name: '模型一' }])
    expect(profile?.defaultMaxTokens).toBe(65536)
  })

  it('合法 override 透传、损坏值按未配置处理', () => {
    const profile = toProfile('p1', profileProvider({ m1: { maxTokens: 4096, contextWindow: 0 } }))
    expect(profile?.models).toEqual([{ id: 'm1', name: '模型一', maxTokens: 4096 }])
  })

  it('显式配置的 contextWindow/maxTokens 原样进入 entry（用户选择即请求上限）', () => {
    const profile = toProfile('p1', profileProvider({ m1: { maxTokens: 32768, contextWindow: 131072 } }))
    expect(profile?.models).toEqual([{ id: 'm1', name: '模型一', maxTokens: 32768, contextWindow: 131072 }])
    expect(profile?.defaultMaxTokens).toBe(65536)
  })

  it('maxTokens 等于 contextWindow 时收敛到路由默认上限，避免切模压缩检查零消息预算', () => {
    const profile = toProfile('p1', profileProvider({ m1: { maxTokens: 4194304, contextWindow: 4194304 } }))
    expect(profile?.models).toEqual([{ id: 'm1', name: '模型一', maxTokens: 65536, contextWindow: 4194304 }])
  })

  it('maxTokens 吞掉压缩余量时收敛到四分之一可用窗口，合法上限保持原样', () => {
    const tight = toProfile('p1', profileProvider({ m1: { maxTokens: 3584, contextWindow: 4096 } }))
    expect(tight?.models).toEqual([{ id: 'm1', name: '模型一', maxTokens: 768, contextWindow: 4096 }])
    const fromModel = toProfile('p1', {
      id: 'p1',
      name: '供应商一',
      baseUrl: 'https://example.com/v1',
      models: [{ id: 'm1', name: '模型一', contextWindow: 131072, maxTokens: 131072 }],
    } as ProfileProvider)
    expect(fromModel?.models).toEqual([{ id: 'm1', name: '模型一', maxTokens: 32512, contextWindow: 131072 }])
  })

  // A27：模型条目自身携带的容量字段（pi-ai 官方结构透传，modelSave 全字段落盘）被 toProfile 直接消费，
  // provider.modelOverrides 同名覆盖优先；损坏值仍按未配置处理
  it('模型条目级 contextWindow/maxTokens 兜底生效，override 优先', () => {
    const provider = {
      id: 'p1',
      name: '供应商一',
      baseUrl: 'https://example.com/v1',
      // maxTokens 故意给字符串（模拟手工改坏 models.json）：与声明类型无重叠，须双重断言
      models: [{ id: 'm1', name: '模型一', contextWindow: 131072, maxTokens: 'corrupt' }],
      modelOverrides: { m1: { maxTokens: 4096 } },
    } as unknown as ProfileProvider
    const profile = toProfile('p1', provider)
    expect(profile?.models).toEqual([{ id: 'm1', name: '模型一', contextWindow: 131072, maxTokens: 4096 }])
  })
})

describe('checkProviderRoute 会话供应商门', () => {
  const missing = (id: string): string => `供应商 ${id} 配置缺失`
  it('deepseek-native 供应商经 toDeepseekConfig 门放行（toProfile 短路 null 不得连坐会话创建）', () => {
    const provider = { id: 'deepseek-official', baseUrl: 'https://api.deepseek.com', api: 'deepseek-native', models: [{ id: 'deepseek-chat', name: 'DeepSeek 对话' }] } as ProfileProvider
    // 门修复前该分支恒抛「配置缺失」：toProfile 对 deepseek-native 短路 null
    expect(toProfile('deepseek-official', provider)).toBeNull()
    expect(checkProviderRoute('deepseek-official', provider, 'deepseek-chat', missing)).toBeNull()
    expect(toDeepseekConfig('deepseek-official', provider)).not.toBeNull()
  })
  it('deepseek-native 条目 id 不等于 deepseek-official 或 baseUrl 空时被门拒绝', () => {
    const wrongId = { id: 'p-other', baseUrl: 'https://api.deepseek.com', api: 'deepseek-native', models: [] } as ProfileProvider
    expect(checkProviderRoute('p-other', wrongId, 'deepseek-chat', missing)).toBe('供应商 p-other 配置缺失')
    const noBase = { id: 'deepseek-official', api: 'deepseek-native', models: [] } as ProfileProvider
    expect(checkProviderRoute('deepseek-official', noBase, 'deepseek-chat', missing)).toBe('供应商 deepseek-official 配置缺失')
  })
  it('deepseek-native 透传模型清单时未知模型被门拒绝，空清单走适配器出厂目录放行', () => {
    const provider = { id: 'deepseek-official', baseUrl: 'https://api.deepseek.com', api: 'deepseek-native', models: [{ id: 'deepseek-chat' }] } as ProfileProvider
    expect(checkProviderRoute('deepseek-official', provider, 'nope', missing)).toBe('模型 nope 未在供应商 deepseek-official 的模型列表中配置')
    const empty = { id: 'deepseek-official', baseUrl: 'https://api.deepseek.com', api: 'deepseek-native', models: [] } as ProfileProvider
    expect(checkProviderRoute('deepseek-official', empty, 'deepseek-reasoner', missing)).toBeNull()
  })
  it('pi-ai 协议分支保持既有口径：无 baseUrl 拒绝、被剔除模型拒绝', () => {
    expect(checkProviderRoute('p1', { id: 'p1', baseUrl: '', models: [{ id: 'm1' }] } as ProfileProvider, 'm1', missing)).toBe('供应商 p1 配置缺失')
    expect(checkProviderRoute('p1', profileProvider(), 'ghost', missing)).toBe('模型 ghost 未在供应商 p1 的模型列表中配置')
    expect(checkProviderRoute('p1', profileProvider(), 'm1', missing)).toBeNull()
  })
})

describe('toProfile 深度思考能力声明', () => {
  function reasoningProvider(model: Record<string, unknown>): ProfileProvider {
    return {
      id: 'p1',
      name: '供应商一',
      baseUrl: 'https://example.com/v1',
      models: [model],
    } as unknown as ProfileProvider
  }

  it('档位声明原样透传（off 空值可显式关闭 + 自定义 wire 拼写）', () => {
    const profile = toProfile('p1', reasoningProvider({
      id: 'm1', name: '模型一',
      reasoningEfforts: { off: null, low: 'low', max: 'ultra' },
    }))
    expect(profile?.models![0].reasoningEfforts).toEqual({ off: null, low: 'low', max: 'ultra' })
  })

  it('未声明档位表即无推理能力元数据（请求不带任何思考参数）', () => {
    const profile = toProfile('p1', reasoningProvider({ id: 'm1', name: '模型一' }))
    expect(profile?.models![0]).toEqual({ id: 'm1', name: '模型一' })
  })

  it('模型级 compat 透传（与档位声明互不影响）', () => {
    const profile = toProfile('p1', reasoningProvider({
      id: 'm1', name: '模型一',
      reasoningEfforts: { off: null, high: 'high' },
      compat: { thinkingFormat: 'qwen' },
    }))
    expect(profile?.models![0].reasoningEfforts).toEqual({ off: null, high: 'high' })
    expect(profile?.models![0].compat).toEqual({ thinkingFormat: 'qwen' })
  })

  // 模型档案只认 pi-ai 七档（官方桥 profile schema 的键集）：生态档位键混进来会让整条
  // 供应商路由解析失败，手改 models.json 也不能把运行时带崩
  it('生态档位键（light/balanced/deep）不进模型档案，pi-ai 档位照常保留', () => {
    const profile = toProfile('p1', reasoningProvider({
      id: 'm1', name: '模型一',
      reasoningEfforts: { off: null, high: 'high', light: '2k', balanced: '8k', deep: 'max' },
    }))
    expect(profile?.models![0].reasoningEfforts).toEqual({ off: null, high: 'high' })
  })

  // 官方桥明确拒绝「只提供 off 之外没有任何档位」的声明：这种表在运行期无档位可用，
  // 按未声明处理（请求不带任何思考参数，模型走上游默认思考），而不是让整轮被拒
  it('仅声明关闭档视为未声明（官方桥拒绝这种表，运行期不可能执行）', () => {
    for (const off of [null, 'none']) {
      const profile = toProfile('p1', reasoningProvider({
        id: 'm1', name: '模型一',
        reasoningEfforts: { off },
      }))
      expect(profile?.models![0]).toEqual({ id: 'm1', name: '模型一' })
    }
  })
})

describe('sanitizeReasoningEfforts 消毒', () => {
  it('剔除非档位键、非 off 档 null 值、空串 wire', () => {
    expect(sanitizeReasoningEfforts({ off: null, bogus: 'x', high: null, low: '', medium: 'medium' }))
      .toEqual({ off: null, medium: 'medium' })
  })

  it('消毒后无任何思考档位（仅 off / 全损坏 / 非对象）按未配置处理', () => {
    expect(sanitizeReasoningEfforts({ off: null })).toBeUndefined()
    expect(sanitizeReasoningEfforts({ high: null })).toBeUndefined()
    expect(sanitizeReasoningEfforts('broken')).toBeUndefined()
  })
})


/** 假会话：reasons[i] 为第 i+1 次 prompt 结束后的 turn 结束原因，texts[i] 为第 i+1 次 prompt 的返回文本 */
function makeFakeSession(reasons: string[], texts: string[]) {
  const prompts: string[] = []
  let turn = 0
  return {
    prompts,
    session: {
      prompt: async (text: string) => {
        prompts.push(text)
        const index = turn
        turn += 1
        return { text: texts[index] ?? '', interrupted: false }
      },
      lastTurnEndReason: () => reasons[turn - 1] ?? 'completed',
    },
  }
}

describe('promptWithContinuation max-tokens 续写', () => {
  it('正常完成不续写', async () => {
    const { prompts, session } = makeFakeSession(['completed'], ['回复'])
    const result = await promptWithContinuation(session, '原始提示', { hasOutput: () => false, aborted: () => false })
    expect(prompts).toEqual(['原始提示'])
    expect(result).toEqual({ text: '回复', interrupted: false, truncated: false, continuations: 0 })
  })

  it('空产出 + max-tokens 截断时同会话续写一次', async () => {
    const { prompts, session } = makeFakeSession(['max-tokens', 'completed'], ['', '续写正文'])
    const result = await promptWithContinuation(session, '原始提示', { hasOutput: () => false, aborted: () => false })
    expect(prompts).toEqual(['原始提示', OUTPUT_CONTINUATION_PROMPT])
    expect(result).toEqual({ text: '续写正文', interrupted: false, truncated: false, continuations: 1 })
  })

  it('反复截断达到续写上限后停止并标记 truncated', async () => {
    const { prompts, session } = makeFakeSession(['max-tokens', 'max-tokens', 'max-tokens', 'max-tokens'], ['', '', '', ''])
    const result = await promptWithContinuation(session, '原始提示', { hasOutput: () => false, aborted: () => false })
    expect(prompts).toHaveLength(1 + MAX_OUTPUT_CONTINUATIONS)
    expect(prompts.slice(1)).toEqual(Array(MAX_OUTPUT_CONTINUATIONS).fill(OUTPUT_CONTINUATION_PROMPT))
    expect(result.truncated).toBe(true)
    expect(result.continuations).toBe(MAX_OUTPUT_CONTINUATIONS)
  })

  it('已有可见产出时截断不续写（保留截断标记路径）', async () => {
    const { prompts, session } = makeFakeSession(['max-tokens'], ['部分正文'])
    const result = await promptWithContinuation(session, '原始提示', { hasOutput: () => true, aborted: () => false })
    expect(prompts).toEqual(['原始提示'])
    expect(result.truncated).toBe(true)
  })

  it('调用方已中止时入口即抛：一次模型调用都不发起', async () => {
    // abort 落在两回合之间时对空闲代理 cancel 是 no-op：入口必须拦住（否则照常烧满一轮模型调用）
    const { prompts, session } = makeFakeSession(['max-tokens', 'max-tokens'], ['', ''])
    await expect(
      promptWithContinuation(session, '原始提示', { hasOutput: () => false, aborted: () => true }),
    ).rejects.toThrow('任务已中止')
    expect(prompts).toEqual([])
  })
})

describe('releaseDshRuntimeForWorkspaceChange', () => {
  it('未驻留运行时（含引导失败）时安全 no-op：迁移流程不因没有运行时失败', async () => {
    await expect(releaseDshRuntimeForWorkspaceChange()).resolves.toBeUndefined()
  })
})
