/**
 * 模型接缝的环境类判定（tests/helpers/model-preflight）单测：
 * 限流与出口策略拦截按环境问题跳过，普通产品失败不得放过。
 */
import { afterEach, describe, it, expect, vi } from 'vitest'
import {
  isEnvironmentModelFailureText,
  isRateLimitErrorText,
  isUpstreamPolicyBlockText,
  probeEnvProviderProfile,
  providerSmokeInit,
  type EnvProviderConfig,
} from '../../helpers/model-preflight'

describe('环境类失败判定（模型接缝）', () => {
  it('限流：免密额度的真实措辞判为环境类', () => {
    const text = '请求失败：模型调用失败：Free usage limit reached. Subscribe to OpenCode Go to keep going: https://opencode.ai/go 重试'
    expect(isRateLimitErrorText(text)).toBe(true)
    expect(isEnvironmentModelFailureText(text)).toBe(true)
  })

  it('限流：429 / rate limit / too many requests / 中文措辞都判为环境类', () => {
    for (const text of [
      'HTTP 429 Too Many Requests',
      'Rate limit exceeded for model',
      'rate_limit hit',
      'Too Many Requests',
      '请求被限流，请稍后重试',
      '免费额度已用尽',
    ]) {
      expect(isRateLimitErrorText(text), text).toBe(true)
    }
  })

  it('出口策略拦截：出口/地区不可用判为环境类', () => {
    for (const text of [
      "provider isn't available from your current network",
      "provider aren't available from your current network",
      'this model is not available in your region',
      '此服务在您所在地区不可用',
    ]) {
      expect(isUpstreamPolicyBlockText(text), text).toBe(true)
      expect(isEnvironmentModelFailureText(text), text).toBe(true)
    }
  })

  it('模型已下线或不存在：目录漂移判为环境类', () => {
    for (const text of ['Model is unavailable', 'model not found']) {
      expect(isEnvironmentModelFailureText(text), text).toBe(true)
    }
  })

  it('普通产品失败（参数不合法 / 授权已失效）不判为环境类（不得放过真回归）', () => {
    for (const text of [
      '模型调用失败：参数不合法',
      '授权已失效，请重新激活',
      '写入被拒：路径越界',
    ]) {
      expect(isEnvironmentModelFailureText(text), text).toBe(false)
    }
  })
})

const smokeProtocols = [
  {
    api: 'openai-completions',
    wirePath: '/chat/completions',
    body: {
      model: 'test-model',
      messages: [{ role: 'user', content: 'ping' }],
      max_tokens: 1,
      stream: true,
    },
  },
  {
    api: 'openai-responses',
    wirePath: '/responses',
    body: {
      model: 'test-model',
      input: [{ role: 'user', content: [{ type: 'input_text', text: 'ping' }] }],
      max_output_tokens: 16,
      stream: true,
      store: false,
    },
  },
  {
    api: 'anthropic-messages',
    wirePath: '/messages',
    body: {
      model: 'test-model',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'ping' }] }],
      max_tokens: 1,
      stream: true,
    },
  },
] as const

function smokeProfile(api: string, overrides: Partial<EnvProviderConfig> = {}): EnvProviderConfig {
  return {
    baseUrl: 'https://model.test/v1',
    apiKey: 'test-key',
    modelId: 'test-model',
    api,
    headers: { 'x-extra': 'kept' },
    ...overrides,
  }
}

afterEach(() => vi.unstubAllGlobals())

describe('provider 冒烟请求（按 pi-ai 线协议）', () => {
  it.each(smokeProtocols)('$api：body 与鉴权头符合线协议', ({ api, body }) => {
    const init = providerSmokeInit(smokeProfile(api))
    const headers = new Headers(init.headers)

    expect(init.method).toBe('POST')
    expect(JSON.parse(String(init.body))).toEqual(body)
    expect(headers.get('content-type')).toBe('application/json')
    expect(headers.get('accept')).toBe('text/event-stream')
    expect(headers.get('x-extra')).toBe('kept')
    if (api === 'anthropic-messages') {
      expect(headers.get('x-api-key')).toBe('test-key')
      expect(headers.get('authorization')).toBeNull()
      expect(headers.get('anthropic-version')).toBe('2023-06-01')
    } else {
      expect(headers.get('authorization')).toBe('Bearer test-key')
      expect(headers.get('x-api-key')).toBeNull()
      expect(headers.get('anthropic-version')).toBeNull()
    }
  })

  it.each(smokeProtocols)('$api：空 Key 匿名，不注入空鉴权头', ({ api }) => {
    const headers = new Headers(providerSmokeInit(smokeProfile(api, { apiKey: '' })).headers)
    expect(headers.get('authorization')).toBeNull()
    expect(headers.get('x-api-key')).toBeNull()
    expect(headers.get('x-extra')).toBe('kept')
  })

  it('未知协议回落 completions，不误发 Responses/Anthropic 字段', () => {
    const init = providerSmokeInit(smokeProfile('unknown-api'))
    expect(JSON.parse(String(init.body))).toEqual(smokeProtocols[0].body)
    expect(new Headers(init.headers).get('authorization')).toBe('Bearer test-key')
  })

  it('附加头按大小写无关覆盖默认版本头', () => {
    const headers = new Headers(providerSmokeInit(smokeProfile('anthropic-messages', {
      headers: { 'Anthropic-Version': '2024-01-01' },
    })).headers)
    expect(headers.get('anthropic-version')).toBe('2024-01-01')
  })

  it.each(smokeProtocols.flatMap(protocol => [
    { ...protocol, baseUrl: 'https://model.test/v1', expectedUrl: `https://model.test/v1${protocol.wirePath}` },
    { ...protocol, baseUrl: `https://model.test/v1${protocol.wirePath}`, expectedUrl: `https://model.test/v1${protocol.wirePath}` },
  ]))('$api：fetch 使用归一后的 $expectedUrl', async ({ api, baseUrl, expectedUrl, body }) => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)

    const verdict = await probeEnvProviderProfile(smokeProfile(api, { baseUrl }), 1_000)

    expect(verdict).toEqual({ ready: true, reason: '' })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0]!
    expect(url).toBe(expectedUrl)
    expect(JSON.parse(String(init?.body))).toEqual(body)
  })

  it('fetch 异常判不可用，不发起真实网络', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockRejectedValue(new Error('stubbed offline'))
    vi.stubGlobal('fetch', fetchMock)

    const verdict = await probeEnvProviderProfile(smokeProfile('anthropic-messages'), 1_000)

    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(verdict.ready).toBe(false)
    expect(verdict.reason).toContain('不可用')
  })
})
