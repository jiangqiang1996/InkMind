/**
 * OpenAI 兼容网关端点归一（model-endpoint）单元测试。
 *
 * 口径（与 pi-ai SDK 追加 wire 路径语义对齐）：
 * 完整端点写法（…/v1/chat/completions）与 API 根写法（…/v1）等价，
 * 归一后 SDK 不再双拼 …/chat/completions/chat/completions → 404；
 * OpenCode 网关地址按 hostname 全等/子域判定，会话头为供应商级稳定值。
 */
import { describe, it, expect } from 'vitest'
import {
  normalizePiBaseUrl,
  isOpenCodeHost,
  stableOpenCodeSessionId,
  chatCompletionsUrl,
  modelListEndpointPlan,
  stripProtocolFamilySegment,
  resolveModelApi,
  OPENCODE_SESSION_HEADER,
} from '@shared/model-endpoint'

describe('normalizePiBaseUrl', () => {
  it('API 根写法原样保留（去尾斜杠）', () => {
    expect(normalizePiBaseUrl('https://opencode.ai/zen/go/v1', 'openai-completions')).toBe(
      'https://opencode.ai/zen/go/v1',
    )
    expect(normalizePiBaseUrl('https://api.example.com/v1///', 'openai-completions')).toBe(
      'https://api.example.com/v1',
    )
  })

  it('完整端点写法剥离 wire 后缀（openai-completions）', () => {
    expect(
      normalizePiBaseUrl('https://opencode.ai/zen/go/v1/chat/completions', 'openai-completions'),
    ).toBe('https://opencode.ai/zen/go/v1')
    expect(
      normalizePiBaseUrl('https://opencode.ai/zen/go/v1/chat/completions/', 'openai-completions'),
    ).toBe('https://opencode.ai/zen/go/v1')
  })

  it('未知/缺失 api 按 openai-completions 回退（与 toProfile 同口径）', () => {
    expect(normalizePiBaseUrl('https://x.example/v1/chat/completions', 'nope')).toBe(
      'https://x.example/v1',
    )
    expect(normalizePiBaseUrl('https://x.example/v1/chat/completions')).toBe(
      'https://x.example/v1',
    )
  })

  it('responses/messages 后缀按协议剥离、不跨协议误伤', () => {
    expect(normalizePiBaseUrl('https://x.example/v1/responses', 'openai-responses')).toBe(
      'https://x.example/v1',
    )
    expect(normalizePiBaseUrl('https://x.example/v1/messages', 'anthropic-messages')).toBe(
      'https://x.example/v1',
    )
    // openai-completions 不剥离 /responses
    expect(normalizePiBaseUrl('https://x.example/v1/responses', 'openai-completions')).toBe(
      'https://x.example/v1/responses',
    )
  })

  it('非字符串/空串返回空串（调用方按未配置处理）', () => {
    expect(normalizePiBaseUrl(undefined)).toBe('')
    expect(normalizePiBaseUrl({})).toBe('')
    expect(normalizePiBaseUrl('   ')).toBe('')
  })
})

describe('isOpenCodeHost', () => {
  it('官方域与子域命中', () => {
    expect(isOpenCodeHost('https://opencode.ai/zen/go/v1')).toBe(true)
    expect(isOpenCodeHost('https://foo.opencode.ai/v1')).toBe(true)
  })

  it('仿冒域与坏地址不命中（防会话头外发）', () => {
    expect(isOpenCodeHost('https://evilopencode.ai/v1')).toBe(false)
    expect(isOpenCodeHost('https://opencode.ai.evil.com/v1')).toBe(false)
    expect(isOpenCodeHost('not-a-url')).toBe(false)
  })
})

describe('stableOpenCodeSessionId', () => {
  it('同一供应商稳定、仅含合法头字符', () => {
    const a = stableOpenCodeSessionId('opencode-go')
    expect(a).toBe(stableOpenCodeSessionId('opencode-go'))
    expect(a).toMatch(/^[A-Za-z0-9_-]+$/)
  })

  it('非法字符消毒为空时回退默认名', () => {
    expect(stableOpenCodeSessionId('@@@')).toMatch(/^inkmind-.+/)
  })
})

describe('chatCompletionsUrl', () => {
  it('完整端点直接使用、根地址追加（避免双拼 404）', () => {
    expect(chatCompletionsUrl('https://opencode.ai/zen/go/v1/chat/completions')).toBe(
      'https://opencode.ai/zen/go/v1/chat/completions',
    )
    expect(chatCompletionsUrl('https://opencode.ai/zen/go/v1')).toBe(
      'https://opencode.ai/zen/go/v1/chat/completions',
    )
    expect(OPENCODE_SESSION_HEADER).toBe('x-opencode-session')
  })

  it('openai-responses / anthropic-messages：按线协议拼 wire 路径、已完整不双拼', () => {
    expect(chatCompletionsUrl('https://x.example/v1', 'openai-responses')).toBe('https://x.example/v1/responses')
    expect(chatCompletionsUrl('https://x.example/v1/responses', 'openai-responses')).toBe('https://x.example/v1/responses')
    expect(chatCompletionsUrl('https://x.example/v1', 'anthropic-messages')).toBe('https://x.example/v1/messages')
    expect(chatCompletionsUrl('https://x.example/v1/messages', 'anthropic-messages')).toBe('https://x.example/v1/messages')
  })
})

describe('modelListEndpointPlan（模型清单端点候选）', () => {
  it('常规 API 根只有一条清单端点', () => {
    expect(modelListEndpointPlan('https://api.example.com/v1', 'openai-completions')).toEqual({
      urls: ['https://api.example.com/v1/models'],
      listKey: 'data',
    })
  })

  it('网关按协议族分目录时追加族根清单端点（对话端点与清单端点不同路径）', () => {
    expect(modelListEndpointPlan('https://gateway.example.com/inference/go/openai/v1', 'openai-completions')).toEqual({
      urls: [
        'https://gateway.example.com/inference/go/openai/v1/models',
        'https://gateway.example.com/inference/go/v1/models',
      ],
      listKey: 'data',
    })
  })

  it('完整 wire 端点先归一（剥 wire 后缀）再算清单端点', () => {
    expect(modelListEndpointPlan('https://gateway.example.com/inference/go/openai/v1/chat/completions', 'openai-completions').urls).toEqual([
      'https://gateway.example.com/inference/go/openai/v1/models',
      'https://gateway.example.com/inference/go/v1/models',
    ])
  })

  it('anthropic 族：主端点 /v1/models + 族根候选；清单字段仍是 data', () => {
    expect(modelListEndpointPlan('https://gateway.example.com/inference/go/anthropic/v1', 'anthropic-messages')).toEqual({
      urls: [
        'https://gateway.example.com/inference/go/anthropic/v1/models',
        'https://gateway.example.com/inference/go/v1/models',
      ],
      listKey: 'data',
    })
    // 裸域写法（无 /v1 段）仍按协议族主端点
    expect(modelListEndpointPlan('https://api.anthropic.example', 'anthropic-messages').urls).toEqual([
      'https://api.anthropic.example/v1/models',
    ])
  })

  it('google 族：/v1beta/models + models 字段；无族目录形态时无额外候选', () => {
    expect(modelListEndpointPlan('https://api.google.example/', 'google-generative-ai')).toEqual({
      urls: ['https://api.google.example/v1beta/models'],
      listKey: 'models',
    })
  })

  it('google 族：baseUrl 已带 /v1beta 版本段时不双拼 /v1beta/v1beta', () => {
    expect(modelListEndpointPlan('https://generativelanguage.googleapis.com/v1beta', 'google-generative-ai')).toEqual({
      urls: ['https://generativelanguage.googleapis.com/v1beta/models'],
      listKey: 'models',
    })
    expect(modelListEndpointPlan('https://generativelanguage.googleapis.com/v1beta/', 'google-generative-ai').urls).toEqual([
      'https://generativelanguage.googleapis.com/v1beta/models',
    ])
    // 网关按协议族分目录 + 带版本段的 Google 族：主端点与族根候选都不双拼
    expect(modelListEndpointPlan('https://gateway.example.com/inference/go/google/v1beta', 'google-generative-ai')).toEqual({
      urls: [
        'https://gateway.example.com/inference/go/google/v1beta/models',
        'https://gateway.example.com/inference/go/v1beta/models',
      ],
      listKey: 'models',
    })
  })

  it('非族目录形态的路径不产生族根候选（避免对任意网关试探无关路径）', () => {
    expect(modelListEndpointPlan('https://api.example.com/proxy/v1', 'openai-completions').urls).toEqual([
      'https://api.example.com/proxy/v1/models',
    ])
    // 版本段形态不符（不是 v1/v1beta 这类）也不剥族目录
    expect(modelListEndpointPlan('https://api.example.com/openai/latest', 'openai-completions').urls).toEqual([
      'https://api.example.com/openai/latest/models',
    ])
  })

  it('坏地址不抛错（交调用方按地址无效处理）', () => {
    expect(modelListEndpointPlan('这不是地址', 'openai-completions').urls).toEqual(['这不是地址/models'])
  })

  it('空串与非字符串输入回退空串（调用方按未配置处理）', () => {
    expect(stripProtocolFamilySegment('')).toBe('')
    expect(stripProtocolFamilySegment('   ')).toBe('')
    expect(stripProtocolFamilySegment(undefined as unknown as string)).toBe('')
    expect(modelListEndpointPlan('', 'openai-completions').urls).toEqual(['/models'])
  })
})

describe('resolveModelApi', () => {
  const supported = ['openai-completions', 'openai-responses', 'anthropic-messages']

  it('模型级合法值优先于供应商级', () => {
    expect(resolveModelApi('anthropic-messages', 'openai-responses', supported)).toBe('anthropic-messages')
  })

  it('模型级缺失/非法 → 继承供应商级合法值', () => {
    expect(resolveModelApi(undefined, 'openai-responses', supported)).toBe('openai-responses')
    expect(resolveModelApi('bogus', 'openai-responses', supported)).toBe('openai-responses')
  })

  it('两侧均不可用 → 回退 openai-completions；非字符串输入不采信', () => {
    expect(resolveModelApi('bogus', 'bogus', supported)).toBe('openai-completions')
    expect(resolveModelApi({}, 42, supported)).toBe('openai-completions')
    expect(resolveModelApi('openai-responses', 'openai-responses', [])).toBe('openai-completions')
  })
})
