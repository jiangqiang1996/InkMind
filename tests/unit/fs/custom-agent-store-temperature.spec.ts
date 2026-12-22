/**
 * 自定义代理采样温度（src/main/fs/custom-agent-store.ts 的 temperature 字段）单元测试
 *
 * 钉住三条契约：
 * 1. 草稿合法温度 → 落盘到记录顶层，与 model.id 并列（两者是代理级模型调用配置的两个维度）；
 * 2. 未传/传 undefined → 不落该键（不设置不传入）；
 * 3. 越界/非有限数 → 中文拒绝落盘（customAgent.messages.invalidTemperature）；
 *    写侧严格读（normalizeStoredRecordStrict）遇坏值拒整份文件，读侧宽容（listCustomAgents）按未设置跳过。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { listCustomAgents, saveCustomAgent, customAgentsPath } from '../../../src/main/fs/custom-agent-store'
import { C } from '../../../src/shared/app-config'
import { rmWithRetry } from '../../helpers/cleanup'

const MESSAGES = C().customAgent.messages as Record<string, string>
const { min, max } = C().agents.temperature

let dir: string

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'inkmind-custom-agent-temperature-'))
  await mkdir(join(dir, C().paths.agentDir), { recursive: true })
})

afterEach(async () => {
  await rmWithRetry(dir)
})

function draft(overrides: Record<string, unknown> = {}) {
  return { id: 'my-agent', name: '我的代理', instructions: '你是测试代理。', ...overrides }
}

describe('saveCustomAgent 温度字段', () => {
  it('合法温度落盘到记录顶层，listCustomAgents 原样读回', async () => {
    const saved = await saveCustomAgent(dir, draft({ temperature: 0.7 }) as never)
    expect(saved.temperature).toBe(0.7)
    const [read] = await listCustomAgents(dir)
    expect(read.temperature).toBe(0.7)
  })

  it('未传温度不落该键（不设置不传入）', async () => {
    const saved = await saveCustomAgent(dir, draft() as never)
    expect('temperature' in saved).toBe(false)
    const [read] = await listCustomAgents(dir)
    expect('temperature' in read).toBe(false)
  })

  it('越界/非有限数/错误类型一律中文拒绝且不落盘', async () => {
    const expected = MESSAGES.invalidTemperature
      .replace('{min}', String(min))
      .replace('{max}', String(max))
    for (const bad of [min - 0.01, max + 0.01, Number.NaN, Number.POSITIVE_INFINITY, -1, 100, '0.5', true, {}]) {
      await expect(saveCustomAgent(dir, draft({ temperature: bad }) as never)).rejects.toThrow(expected)
    }
    expect(await listCustomAgents(dir)).toEqual([])
  })

  it('Anthropic 协议模型的温度上限为 1：越界中文拒绝，边界值放行', async () => {
    await writeFile(join(dir, C().paths.modelsFile), JSON.stringify({
      providers: [{ id: 'claude', api: 'anthropic-messages', models: [{ id: 'sonnet' }] }],
    }), 'utf-8')
    const expected = MESSAGES.invalidTemperature
      .replace('{min}', String(min))
      .replace('{max}', '1')
    await expect(saveCustomAgent(dir, draft({ modelId: 'claude:sonnet', temperature: 1.5 }) as never))
      .rejects.toThrow(expected)
    const saved = await saveCustomAgent(dir, draft({ modelId: 'claude:sonnet', temperature: 1 }) as never)
    expect(saved.temperature).toBe(1)
  })

  it('重命名时清空温度即从记录上移除该键', async () => {
    await saveCustomAgent(dir, draft({ temperature: 1.1 }) as never)
    const renamed = await saveCustomAgent(dir, draft({ id: 'renamed-agent', temperature: undefined }) as never, 'my-agent')
    expect(renamed.id).toBe('renamed-agent')
    expect('temperature' in renamed).toBe(false)
    const [read] = await listCustomAgents(dir)
    expect('temperature' in read).toBe(false)
  })

  it('写侧严格读：文件里温度越界时整份归一化写回被拒（不静默剔除）', async () => {
    await writeFile(join(dir, C().paths.agentDir, C().paths.customAgentsFile), JSON.stringify({
      agents: [{ id: 'bad-agent', name: '坏温度', instructions: 'x', tools: [], skills: [], temperature: 99 }],
    }), 'utf-8')
    await expect(saveCustomAgent(dir, draft({ id: 'another-agent' }) as never))
      .rejects.toThrow('自定义代理注册表损坏')
    // 原文件未被半截写回（写侧严格读失败不落盘）
    const raw = JSON.parse(await (await import('node:fs/promises')).readFile(customAgentsPath(dir), 'utf-8')) as { agents: Array<{ id: string }> }
    expect(raw.agents).toEqual([{ id: 'bad-agent', name: '坏温度', instructions: 'x', tools: [], skills: [], temperature: 99 }])
  })

  it('读侧宽容读：温度越界的条目按未设置跳过该字段，其余记录照常', async () => {
    await writeFile(join(dir, C().paths.agentDir, C().paths.customAgentsFile), JSON.stringify({
      agents: [
        { id: 'ok-agent', name: '好', instructions: 'x', tools: [], skills: [], temperature: 0.4 },
        { id: 'bad-agent', name: '坏', instructions: 'y', tools: [], skills: [], temperature: 99 },
      ],
    }), 'utf-8')
    const agents = await listCustomAgents(dir)
    expect(agents).toHaveLength(2)
    expect(agents.find(agent => agent.id === 'ok-agent')?.temperature).toBe(0.4)
    expect('temperature' in (agents.find(agent => agent.id === 'bad-agent') ?? {})).toBe(false)
  })
})
