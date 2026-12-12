/**
 * toProfile OpenCode Go 兼容补充覆盖。
 *
 * 回归背景：OpenCode Go 网关缺 x-opencode-session 报 MissingSessionID 400，
 * dsh 上游在官方 Discussion #5495 落地前不会逐请求透传会话头；
 * 用户照文档复制完整端点（…/v1/chat/completions）时 pi-ai SDK 双拼 wire 路径 → 404；
 * 网关用量治理要求客户端自报身份（own user agent 而非通用 SDK 名，见 opencode.ai/docs/go）。
 * toProfile 在装配层兜底：归一 baseURL + 注入供应商级稳定会话头 + 自报客户端 UA。
 */
import { describe, it, expect, vi } from 'vitest'

// dsh-runtime 传递依赖 safe-storage/local-credentials（electron）：单测以最小桩隔离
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

import { toProfile } from '../../../src/main/agent/dsh-runtime'
import { OPENCODE_SESSION_HEADER } from '../../../src/shared/model-endpoint'
import { C } from '../../../src/shared/app-config'

type ProfileProvider = Parameters<typeof toProfile>[1]

function goProvider(overrides: Record<string, unknown> = {}): ProfileProvider {
  return {
    id: 'opencode-go',
    name: 'OpenCode Go',
    baseUrl: 'https://opencode.ai/zen/go/v1/chat/completions',
    api: 'openai-completions',
    models: [{ id: 'own-model-b', name: '自建模型乙' }],
    ...overrides,
  } as unknown as ProfileProvider
}

describe('toProfile OpenCode Go 兼容', () => {
  it('完整端点归一为 API 根（SDK 不再双拼 404）', () => {
    const profile = toProfile('opencode-go', goProvider())
    expect(profile?.baseURL).toBe('https://opencode.ai/zen/go/v1')
  })

  it('自动注入 x-opencode-session（网关路由必需）', () => {
    const profile = toProfile('opencode-go', goProvider())
    expect(profile?.headers?.[OPENCODE_SESSION_HEADER]).toMatch(/^inkmind-/)
  })

  it('用户手写同名头（任意大小写）优先保留', () => {
    const profile = toProfile(
      'opencode-go',
      goProvider({ headers: { 'X-Opencode-Session': 'my-session' } }),
    )
    expect(profile?.headers?.['X-Opencode-Session']).toBe('my-session')
    expect(profile?.headers?.[OPENCODE_SESSION_HEADER]).toBeUndefined()
  })

  it('非 OpenCode 供应商不注入会话头', () => {
    const profile = toProfile(
      'p1',
      goProvider({ baseUrl: 'https://api.example.com/v1' }) as ProfileProvider,
    )
    expect(profile?.baseURL).toBe('https://api.example.com/v1')
    expect(profile?.headers).toBeUndefined()
  })

  it('仿冒域不注入（防会话头外发）', () => {
    const profile = toProfile(
      'p1',
      goProvider({ baseUrl: 'https://evilopencode.ai/v1' }) as ProfileProvider,
    )
    expect(profile?.headers).toBeUndefined()
  })

  it('自动注入 User-Agent 客户端标识（与出厂常量同源）', () => {
    const profile = toProfile('opencode-go', goProvider())
    expect(profile?.headers?.['user-agent']).toBe(C().app.openCode.userAgent)
  })

  it('用户手写 user-agent（任意大小写）优先保留', () => {
    const profile = toProfile(
      'opencode-go',
      goProvider({ headers: { 'User-Agent': 'my-agent/2.0' } }),
    )
    expect(profile?.headers?.['User-Agent']).toBe('my-agent/2.0')
    expect(profile?.headers?.['user-agent']).toBeUndefined()
  })
})
