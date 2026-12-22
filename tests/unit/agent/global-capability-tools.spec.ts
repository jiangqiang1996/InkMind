// 全局助手的工作空间级能力工具（agent/global-capability-tools）单测：
// 钉住「界面适配层」的职责边界——直接执行类能力直挂清单执行体；变更类能力只建确认卡，
// 建卡失败不得掀翻回合（回落为 EAGENT_MODEL 回执）；预览行覆盖各类能力（含未登记预览的兜底）。
import { describe, it, expect, beforeEach, vi } from 'vitest'

const h = vi.hoisted(() => ({
  saveThrows: null as Error | null,
  saved: [] as Array<{ sessionId: string; kind: string; params: unknown; preview: string[] }>,
}))

vi.mock('electron', () => ({
  app: { getPath: vi.fn(() => '/fake/userData'), getAppPath: vi.fn(() => process.cwd()) },
}))

vi.mock('../../../src/main/agent/global-action-store.js', () => ({
  saveGlobalAction: vi.fn((input: { sessionId: string; kind: string; params: unknown; preview: string[] }) => {
    if (h.saveThrows) throw h.saveThrows
    h.saved.push(input)
    return { id: 'card-1', label: '确认卡', kind: input.kind, status: 'pending', params: input.params, preview: input.preview }
  }),
}))

vi.mock('../../../src/main/agent/agent-identity.js', () => ({
  getAgentIdentity: vi.fn(() => ({ agentId: 'global', scope: { sessionId: 'sess-global' } })),
}))

// 能力清单：真实清单 + 一条「尚未登记预览形态」的确认类能力（预览走兜底行，不崩）
vi.mock('../../../src/main/workspace-tools/capabilities.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../../../src/main/workspace-tools/capabilities.js')>()
  return {
    ...actual,
    workspaceCapabilities: [
      ...actual.workspaceCapabilities,
      {
        name: 'mystery_capability',
        title: '未登记预览形态的能力',
        description: '测试用：确认类能力但清单里没有登记预览形态',
        parameters: {},
        mutation: 'confirm' as const,
        run: async () => ({ ok: true }),
      },
    ],
  }
})

import { createGlobalCapabilityTools } from '../../../src/main/agent/global-capability-tools.js'

/** 工具执行入口（defineTool 形态：execute(args, exec)） */
async function runTool(name: string, args: Record<string, unknown>): Promise<string> {
  const tool = createGlobalCapabilityTools().find(item => item.name === name)
  if (!tool) throw new Error(`工具未注册：${name}`)
  const execute = (tool as unknown as {
    execute?: (args: unknown, exec: unknown) => Promise<string>
  }).execute
  if (!execute) throw new Error(`工具无执行体：${name}`)
  return execute(args, { agent: { id: 'global' } })
}

describe('全局助手能力工具（界面适配层）', () => {
  beforeEach(() => {
    h.saveThrows = null
    h.saved = []
  })

  it('变更类能力：只建确认卡（不直接改全局配置）', async () => {
    const text = await runTool('set_setting', { namespace: 'writing', section: { chapterWords: { min: 2100, max: 2500 } } })
    const parsed = JSON.parse(text) as { ok: boolean; actionId: string }
    expect(parsed.ok).toBe(true)
    expect(parsed.actionId).toBe('card-1')
    expect(h.saved).toHaveLength(1)
    expect(h.saved[0]?.kind).toBe('setSetting')
    // 确认卡携带会话归属（跨历史会话隔离依据）
    expect(h.saved[0]?.sessionId).toBe('sess-global')
  })

  it('建卡失败（执行器抛错）：回落为 EAGENT_MODEL 回执，不掀翻回合', async () => {
    h.saveThrows = new Error('台账不可写')
    const text = await runTool('set_setting', { namespace: 'writing', section: {} })
    const parsed = JSON.parse(text) as { code: string; message: string }
    expect(parsed.code).toBe('EAGENT_MODEL')
    expect(parsed.message).toContain('台账不可写')
  })

  it('预览行覆盖各类能力（设置段 / 自定义代理 / 插件）', async () => {
    await runTool('set_setting', { namespace: 'writing', section: { chapterWords: { min: 2100, max: 2500 } } })
    expect(h.saved[0]?.preview.join('|')).toContain('设置段：writing')

    await runTool('save_custom_agent', { id: 'c1', domain: 'novel', name: '自定义甲', instructions: '做点事', tools: ['read'], skills: [] })
    expect(h.saved[1]?.preview.join('|')).toContain('代理：自定义甲')
    expect(h.saved[1]?.preview.join('|')).toContain('绑定工具：read')

    await runTool('install_plugin', { name: 'demo-plugin', files: [{ path: 'package.json', content: '{}' }] })
    expect(h.saved[2]?.preview.join('|')).toContain('安装插件：demo-plugin')
  })

  it('更新既有自定义代理：预览行写明「更新既有代理」', async () => {
    await runTool('save_custom_agent', { id: 'c1', originalId: 'c0', domain: 'novel', name: '自定义甲', instructions: '做点事' })
    expect(h.saved[0]?.preview.join('|')).toContain('更新既有代理：c0')
  })

  it('确认类能力未登记预览形态：预览走兜底行（不崩，也不漏信息）', async () => {
    await runTool('mystery_capability', { whatever: 1 })
    expect(h.saved[0]?.preview.join('|')).toContain('能力：未登记预览形态的能力')
  })
})
