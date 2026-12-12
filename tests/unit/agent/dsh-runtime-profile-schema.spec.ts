/**
 * dsh profile 契约单测：产物必须通过官方 dsh-llm-pi-ai 配置 schema 校验。
 *
 * 回归背景：models.json 里模型级 `reasoningEfforts` 是声明思考档位的常规写法（旧版曾由
 * 已删除的 limits.defaultReasoningEfforts 出厂常量合成，该遗物已随机制退役清出）。constants
 * 快照是冻结对象，直接把该引用塞进 profile 会让官方 schema 归一化 dict 时无法写入派生对象，
 * 判定为「形状不合法」——
 * 后果是整个 provider 层挂载抛错：该工作空间内所有模型（含生态免费目录）全部不可用，
 * 表现为设置页免费卡「模型（0）」且聊天轮次整体报错。
 *
 * 本 spec 用官方导出的 Config 逐形态钉住：reasoning:true 合成档位、手写档位透传、
 * 协议派生 profile 三类产物均零 issue，并断言档位对象未被冻结引用。
 */
import { describe, it, expect, vi } from 'vitest'
import { Config } from '@deepseek-ai/dsh-llm-pi-ai'

vi.mock('electron', () => ({
  app: { getPath: vi.fn(() => '/fake/userData') }
}))

import { toProfiles } from '../../../src/main/agent/dsh-runtime'
import type { ProviderEntry } from '../../../src/main/fs/models-config'

/** toProfiles 消费的供应商配置（与 loadProviderConfigs 落盘形态同形） */
type ProviderConfig = ProviderEntry

/** 官方 schema 校验入口（cordis 走 standard-schema 的同一通道） */
const validate = (providers: Record<string, unknown>): string[] => {
  const result = (Config as unknown as { '~standard': { validate(value: unknown): { issues?: unknown } } })
    ['~standard'].validate({ providers })
  return result.issues ? (result.issues as Array<{ message: string }>).map(issue => issue.message) : []
}

const provider = (overrides: Partial<ProviderConfig> = {}): ProviderConfig => ({
  id: 'go',
  name: 'go',
  baseUrl: 'https://example.invalid/v1',
  api: 'openai-completions',
  models: [],
  ...overrides,
} as ProviderConfig)

describe('dsh profile 通过官方配置 schema', () => {
  it('声明的档位表透传后可挂载（不得携带冻结引用）', () => {
    const groups = toProfiles('go', provider({ models: [{ id: 'm1', name: 'm1', reasoningEfforts: { off: null, high: 'high' } }] }))
    expect(validate({ go: groups[0].profile })).toEqual([])
    const efforts = (groups[0].profile.models![0] as { reasoningEfforts?: Record<string, string | null> }).reasoningEfforts
    expect(efforts).toEqual({ off: null, high: 'high' })
    expect(Object.isFrozen(efforts)).toBe(false)
  })

  it('无思考声明的模型不写档位字段（零 issue）', () => {
    const groups = toProfiles('go', provider({ models: [{ id: 'm1', name: 'm1' }] }))
    expect(validate({ go: groups[0].profile })).toEqual([])
    expect(groups[0].profile.models![0]).not.toHaveProperty('reasoningEfforts')
  })

  it('模型级协议覆盖派生出的第二组 profile 也可挂载', () => {
    const groups = toProfiles('go', provider({
      api: 'openai-completions',
      models: [
        { id: 'm1', name: 'm1', reasoningEfforts: { off: null, high: 'high' } },
        { id: 'm2', name: 'm2', reasoningEfforts: { off: null, high: 'high' }, api: 'anthropic-messages' },
      ],
    }))
    expect(groups.length).toBe(2)
    const providers = Object.fromEntries(groups.map(group => [group.key, group.profile]))
    expect(validate(providers)).toEqual([])
  })
})
