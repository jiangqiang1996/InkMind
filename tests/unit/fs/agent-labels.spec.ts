// 代理展示名解析（fs/agent-labels）单测：
// 内置代理按 labels 翻译；自定义代理查注册表；未知 ID 一律 null
// （静默落一个不存在的代理只会留下永远不生效的绑定）。
import { describe, it, expect, beforeEach, vi } from 'vitest'

const h = vi.hoisted(() => ({ custom: [] as Array<{ id: string; name: string }> }))

vi.mock('../../../src/main/fs/custom-agent-store.js', () => ({
  listCustomAgents: vi.fn(async () => h.custom),
}))

import { resolveAgentLabel } from '../../../src/main/fs/agent-labels.js'
import { agentLabels } from '../../../src/shared/types/agent.js'

describe('代理展示名与存在性', () => {
  beforeEach(() => {
    h.custom = []
  })

  it('内置代理：按 labels 翻译展示名', async () => {
    const labels = agentLabels()
    const builtin = Object.keys(labels)[0] as keyof typeof labels
    expect(builtin).toBeTruthy()
    expect(await resolveAgentLabel('/tmp/agent-dir', builtin)).toBe(labels[builtin])
  })

  it('自定义代理：查注册表（与内置同权）', async () => {
    h.custom = [{ id: 'custom-a', name: '自定义甲' }]
    expect(await resolveAgentLabel('/tmp/agent-dir', 'custom-a')).toBe('自定义甲')
  })

  it('未知 ID：展示名为 null', async () => {
    expect(await resolveAgentLabel('/tmp/agent-dir', 'nope')).toBeNull()
  })
})
