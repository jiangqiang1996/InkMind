/**
 * 代理配置加载补充单测——覆盖既有 agent-presets.spec 未触达的降级边界：
 * - 出厂捆绑损坏（readBundledAgentPresets 抛错）：工作空间文件缺失/损坏时
 *   readAgentPresetsFile 整体抛错（没有可用的默认值来源）；
 * - buildAgentPersona：配置数据源整体失败时留痕回退空壳 persona，会话仍可装配
 *   （各数据源独立容错，不阻断）；自定义代理不依赖配置文件，捆绑损坏照常给出人设。
 *
 * 出厂捆绑读取（builtin-defaults）经 mock 注入故障；文件系统走真实实现。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type * as BuiltinDefaultsModule from '../../../src/main/fs/builtin-defaults'
import { buildAgentPersona, readAgentPresetsFile } from '../../../src/main/agent/agent-presets'
import { C } from '../../../src/shared/app-config'
import { rmWithRetry } from '../../helpers/cleanup'

const { mockReadBundledAgentPresets } = vi.hoisted(() => ({
  mockReadBundledAgentPresets: vi.fn<() => Promise<string>>(),
}))

// electron mock：builtin-defaults 经 app 定位捆绑目录（本文件注入故障，真实定位走回退查找）
vi.mock('electron', () => ({
  app: { getPath: vi.fn(() => '/fake/userData'), getAppPath: () => '/nonexistent-app' },
}))

// 出厂捆绑读取按用例注入故障（agent-presets 仅消费这一个导出）
vi.mock('../../../src/main/fs/builtin-defaults', async importOriginal => {
  const actual = await importOriginal<typeof BuiltinDefaultsModule>()
  return { ...actual, readBundledAgentPresets: mockReadBundledAgentPresets }
})

beforeEach(() => {
  mockReadBundledAgentPresets.mockReset()
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('agent-presets 数据源容错（出厂捆绑损坏）', () => {
  // 自定义代理数据源（findCustomAgent）经 canonical 路径围栏读工作空间：
  // agentDir 必须真实存在，故用真实临时目录承载「工作空间代理配置」这一前置条件
  let wsRoot: string
  let agentDir: string

  beforeEach(async () => {
    wsRoot = await mkdtemp(join(tmpdir(), 'inkmind-agent-presets-degrade-'))
    agentDir = join(wsRoot, '.inkmind')
    await mkdir(agentDir, { recursive: true })
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.spyOn(console, 'error').mockImplementation(() => {})
  })

  afterEach(async () => {
    await rmWithRetry(wsRoot)
  })

  it('工作空间文件缺失且出厂捆绑不可读：读取整体抛错（无默认值来源），不吞故障', async () => {
    mockReadBundledAgentPresets.mockRejectedValue(new Error('捆绑文件缺失'))
    await expect(readAgentPresetsFile(agentDir)).rejects.toThrow('捆绑文件缺失')
  })

  it('工作空间文件损坏且出厂捆绑不可读：读取整体抛错', async () => {
    await writeFile(join(agentDir, C().paths.agentPresetsFile), '- id: [未闭合', 'utf-8')
    mockReadBundledAgentPresets.mockRejectedValue(new Error('捆绑文件缺失'))
    await expect(readAgentPresetsFile(agentDir)).rejects.toThrow('捆绑文件缺失')
  })

  it('buildAgentPersona：配置数据源整体失败时留痕回退空壳 persona，会话仍可装配', async () => {
    const errSpy = vi.mocked(console.error)
    // 工作空间无 agent-presets.yml（ENOENT）且出厂捆绑不可读 → 读取链整体失败
    mockReadBundledAgentPresets.mockRejectedValue(new Error('捆绑文件缺失'))

    const persona = await buildAgentPersona(agentDir, 'novel-writer')

    // base 与人设全空 → 空壳 persona（官方缺省开关），不阻断会话装配
    expect(persona).toEqual({ prefix: '', suffix: '', complete: false, includeRuntimeContext: true })
    const logged = errSpy.mock.calls.map(call => call.map(String).join(' ')).join('\n')
    expect(logged).toContain('代理配置加载失败，回退空配置')
  })

  it('buildAgentPersona：捆绑损坏但自定义代理记录可读：自定义人设照常给出（suffix 为空基础）', async () => {
    const customDir = join(agentDir, C().paths.agentDir)
    await mkdir(customDir, { recursive: true })
    await writeFile(
      join(customDir, C().paths.customAgentsFile),
      JSON.stringify({
        agents: [{
          id: 'custom-y',
          name: '自定义 Y',
          instructions: '自定义人设 Y',
          tools: [],
          skills: [],
          model: { id: null },
          scope: 'novel',
          metadata: { createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' },
        }],
      }),
      'utf-8',
    )
    mockReadBundledAgentPresets.mockRejectedValue(new Error('捆绑文件缺失'))

    const persona = await buildAgentPersona(agentDir, 'custom-y')

    // 配置源失败按空壳合成，自定义记录自身的身份段原样保留（数据源互相独立）
    expect(persona).toEqual({ prefix: '自定义人设 Y', suffix: '', complete: false, includeRuntimeContext: true })
  })
})
