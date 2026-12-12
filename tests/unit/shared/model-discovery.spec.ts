import { describe, expect, it } from 'vitest'
import { normalizeDiscoveredModelEntry } from '@shared/model-discovery'

const FALLBACK = 1_000_000

describe('normalizeDiscoveredModelEntry', () => {
  it('读取本地网关形态：display_name / context_window / max_output_tokens / supported_reasoning_levels', () => {
    const entry = {
      id: 'commandcode/stealth/glyph-cluster:free',
      display_name: 'Glyph Cluster',
      context_window: 256000,
      context_length: 256000,
      max_input_tokens: 256000,
      max_output_tokens: 256000,
      reasoning: true,
      reasoning_levels: ['low', 'medium', 'high', 'xhigh'],
      supported_reasoning_levels: [{ effort: 'low' }, { effort: 'medium' }, { effort: 'high' }, { effort: 'xhigh' }],
    }
    expect(normalizeDiscoveredModelEntry(entry, 'data', FALLBACK)).toEqual({
      id: 'commandcode/stealth/glyph-cluster:free',
      name: 'Glyph Cluster',
      contextWindow: 256000,
      maxTokens: 256000,
      reasoningEfforts: { low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh' },
    })
  })

  it('上游没有上下文/输出/思考信息时：上下文回退默认值，其余不声明', () => {
    expect(normalizeDiscoveredModelEntry({ id: 'plain-model' }, 'data', FALLBACK)).toEqual({
      id: 'plain-model',
      name: 'plain-model',
      contextWindow: FALLBACK,
    })
  })

  it('Google 清单：name 是 models/<id>，displayName 是展示名，inputTokenLimit/outputTokenLimit 转容量', () => {
    const entry = {
      name: 'models/gemini-2.5-pro',
      displayName: 'Gemini 2.5 Pro',
      inputTokenLimit: 1048576,
      outputTokenLimit: 65536,
    }
    expect(normalizeDiscoveredModelEntry(entry, 'models', FALLBACK)).toEqual({
      id: 'gemini-2.5-pro',
      name: 'Gemini 2.5 Pro',
      contextWindow: 1048576,
      maxTokens: 65536,
    })
  })

  it('OpenRouter 形态：顶层 context_length 优先，top_provider.max_completion_tokens 作为输出上限', () => {
    const entry = {
      id: 'openai/gpt-4o',
      name: 'OpenAI: GPT-4o',
      context_length: 128000,
      top_provider: { context_length: 64000, max_completion_tokens: 16384 },
    }
    expect(normalizeDiscoveredModelEntry(entry, 'data', FALLBACK)).toEqual({
      id: 'openai/gpt-4o',
      name: 'OpenAI: GPT-4o',
      contextWindow: 128000,
      maxTokens: 16384,
    })
  })

  it('vLLM 形态：max_model_len 作为上下文', () => {
    expect(normalizeDiscoveredModelEntry({ id: 'qwen', max_model_len: 32768 }, 'data', FALLBACK)).toMatchObject({
      contextWindow: 32768,
    })
  })

  it('非法值一律忽略并回退（0/负数/小数/字符串/数组元素缺失）', () => {
    expect(normalizeDiscoveredModelEntry({
      id: 'bad',
      context_window: 0,
      context_length: -1,
      max_input_tokens: 1.5,
      max_output_tokens: 'big',
    }, 'data', FALLBACK)).toEqual({ id: 'bad', name: 'bad', contextWindow: FALLBACK })
  })

  it('思考档位只保留 pi-ai 七档：未知名字/off/none 不猜，大小写与空白归一', () => {
    const entry = {
      id: 'm',
      supported_reasoning_levels: [{ effort: ' HIGH ' }, 'medium', 'extra-high', 'none', 'off', 'default'],
    }
    expect(normalizeDiscoveredModelEntry(entry, 'data', FALLBACK)?.reasoningEfforts).toEqual({ medium: 'medium', high: 'high' })
  })

  it('capabilities 嵌套的思考档位也可读取；没有合法档位时不声明', () => {
    expect(normalizeDiscoveredModelEntry({
      id: 'm',
      capabilities: { reasoning_levels: ['minimal', 'max'] },
    }, 'data', FALLBACK)?.reasoningEfforts).toEqual({ minimal: 'minimal', max: 'max' })
    expect(normalizeDiscoveredModelEntry({ id: 'm', reasoning_levels: ['none'] }, 'data', FALLBACK)).not.toHaveProperty('reasoningEfforts')
  })

  it('缺 id/空 id/非对象元素返回 null', () => {
    expect(normalizeDiscoveredModelEntry(null, 'data', FALLBACK)).toBeNull()
    expect(normalizeDiscoveredModelEntry('model', 'data', FALLBACK)).toBeNull()
    expect(normalizeDiscoveredModelEntry([], 'data', FALLBACK)).toBeNull()
    expect(normalizeDiscoveredModelEntry({ id: '   ' }, 'data', FALLBACK)).toBeNull()
    expect(normalizeDiscoveredModelEntry({ name: 'models/' }, 'models', FALLBACK)).toBeNull()
  })

  it('display_name 优先于 name；name 等于 id 时仍保留 id 作为展示名', () => {
    expect(normalizeDiscoveredModelEntry({ id: 'x', name: 'X', display_name: 'X 显示名' }, 'data', FALLBACK)?.name).toBe('X 显示名')
    expect(normalizeDiscoveredModelEntry({ id: 'x', name: 'x' }, 'data', FALLBACK)?.name).toBe('x')
    expect(normalizeDiscoveredModelEntry({ id: 'x', label: 'X 标签' }, 'data', FALLBACK)?.name).toBe('X 标签')
  })
})
