/**
 * dsh 持久会话 ID 契约单一来源（session-keys 叶子模块）
 *
 * 契约：`inkmind:${novelId}::${historyKey}`。session-manager（渲染层会话）与工作空间级
 * chat 能力（capabilities 的 persistentId 派生）共用同一派生；叶子模块无依赖，供两条
 * 车道静态引入而不形成装配环。派生形状变化会同时改变两条车道的 resume 键——由本组钉住。
 */
import { describe, expect, it } from 'vitest'
import { persistentSessionId } from '../../../src/main/agent/session-keys.js'
import { C } from '../../../src/shared/app-config.js'

describe('persistentSessionId（dsh 持久会话 ID 契约单一来源）', () => {
  it('派生形状 = inkmind:<novelId>::<historyKey>', () => {
    expect(persistentSessionId('n1', 's-abc')).toBe('inkmind:n1::s-abc')
  })

  it('前缀家族经 constants paths 段拼接后仍落在同一契约内（chat 能力车道）', () => {
    // capabilities 的 chat 车道：historyKey = chatCapabilitySessionPrefix + 调用方 sessionId
    const key = persistentSessionId('n1', `${C().paths.chatCapabilitySessionPrefix}caller-session`)
    expect(key).toMatch(/^inkmind:n1::chat-capability:.+/)
    // 与渲染层会话键（无前缀直用 sessionId）不交叉：同一 novelId 下两条车道永不互相 resume
    expect(key).not.toBe(persistentSessionId('n1', 'caller-session'))
  })
})
