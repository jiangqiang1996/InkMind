/**
 * 代理配置加载单元测试（工作空间 .inkmind/agent-presets.yml 全量真源架构）
 *
 * 覆盖：
 * - readFactoryAgentPresets：出厂 defaults/agent-presets.yml 直读（官方组合条目形态）
 * - readAgentPresetsFile：工作空间文件即真源（每次直读）；文件缺失/损坏自动恢复出厂默认并留痕
 * - writeAgentPresetsFile：全量重写（无差量、无合并），写后读回一致
 * - buildAgentPersona：内置代理 prefix = 文件 persona.prefix、suffix = base + persona.suffix（空行拼接）；
 *   缺条目的代理仅保留全局基础；自定义代理以记录 instructions 作身份段（suffix = base）；
 *   未知代理按空人设（不抛错）
 *
 * 测试模块函数 readFactoryAgentPresets/readAgentPresetsFile/writeAgentPresetsFile/buildAgentPersona
 * （每次直读，无内存缓存）
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import YAML from 'yaml'
import {
  buildAgentPersona,
  readAgentPresetsFile,
  readFactoryAgentPresets,
  writeAgentPresetsFile,
} from '../../../src/main/agent/agent-presets'
import { readBundledAgentPresets } from '../../../src/main/fs/builtin-defaults'
import { C } from '../../../src/shared/app-config'
import { agentIds, type AgentPersonaConfig } from '../../../src/shared/types/agent'
import { rmWithRetry } from '../../helpers/cleanup'

// electron mock：builtin-defaults 的捆绑目录定位经 app.getAppPath 起步（返回不存在路径 →
// 走「向上查找 defaults/constants.json」回退分支，锚定仓库内真实出厂目录）
vi.mock('electron', () => ({
  app: { getPath: vi.fn(() => '/fake/userData'), getAppPath: () => '/nonexistent-app' },
}))

/** 工作空间配置文件路径（键名真源 C().paths.agentPresetsFile） */
function presetsPath(inkmindDir: string): string {
  return join(inkmindDir, C().paths.agentPresetsFile)
}

/** 手工书写一份官方组合条目形态的工作空间文件（真实格式，不经序列化器） */
function handcraftedYaml(base: string, agents: Record<string, Partial<AgentPersonaConfig>> = {}): string {
  const lines = [
    '# 手工编辑的工作空间代理配置',
    '- id: inkmind-system-prompt',
    "  name: '@deepseek-ai/dsh-system-prompt'",
    '  config:',
    `    personaSuffix: ${JSON.stringify(base)}`,
  ]
  for (const [agentId, persona] of Object.entries(agents)) {
    lines.push(
      `- id: inkmind-agent-${agentId}`,
      "  name: '@deepseek-ai/dsh-agent-preset'",
      '  config:',
      `    id: ${agentId}`,
      '    plugins:',
      "      - name: '@deepseek-ai/dsh-persona'",
      '        config:',
    )
    for (const [key, value] of Object.entries(persona)) {
      lines.push(`          ${key}: ${typeof value === 'string' ? JSON.stringify(value) : String(value)}`)
    }
  }
  return lines.join('\n')
}

/** 自定义代理注册记录（normalizeRecord 要求 id/name/instructions 齐备） */
function customAgentRecord(id: string, instructions: string): Record<string, unknown> {
  return {
    id,
    name: `自定义 ${id}`,
    description: '',
    instructions,
    tools: [],
    skills: [],
    model: { id: null },
    scope: 'novel',
    metadata: { createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' },
  }
}

async function writeCustomAgents(inkmindDir: string, records: Array<Record<string, unknown>>): Promise<void> {
  const agentDir = join(inkmindDir, C().paths.agentDir)
  await mkdir(agentDir, { recursive: true })
  await writeFile(join(agentDir, C().paths.customAgentsFile), JSON.stringify({ agents: records }), 'utf-8')
}

describe('agent-presets（工作空间 agent-presets.yml 真源 + 缺失自动恢复出厂默认）', () => {
  let tmpDir: string
  let inkmindDir: string

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'agent-presets-test-'))
    inkmindDir = join(tmpDir, '.inkmind')
    await mkdir(inkmindDir, { recursive: true })
  })

  afterEach(async () => {
    await rmWithRetry(tmpDir)
    // 统一恢复 console spy：断言失败时逐处 mockRestore 会被跳过，泄漏的 mock 会吞掉后续用例日志
    vi.restoreAllMocks()
  })

  describe('readFactoryAgentPresets', () => {
    it('直读出厂 defaults/agent-presets.yml：base 与各代理 persona 来自捆绑文件真源', async () => {
      const config = await readFactoryAgentPresets()
      // 期望值由捆绑文件经 yaml 独立解析派生（不硬编码文案，锚定真源而非测试副本）
      const rows = YAML.parse(await readBundledAgentPresets()) as Array<{
        name: string
        config: { personaSuffix?: string; id?: string; plugins?: Array<{ name: string; config: AgentPersonaConfig }> }
      }>
      const systemRow = rows.find(row => row.name === '@deepseek-ai/dsh-system-prompt')!
      expect(config.base).toBe(systemRow.config.personaSuffix)
      expect(config.base.length).toBeGreaterThan(0)
      // 出厂代理键恰为内置 AgentId 全集，且各 persona 与捆绑文件逐字一致
      expect(Object.keys(config.agents).sort()).toEqual([...agentIds()].sort())
      for (const agentId of agentIds()) {
        const row = rows.find(row => row.name === '@deepseek-ai/dsh-agent-preset' && row.config.id === agentId)!
        expect(config.agents[agentId]).toEqual(row.config.plugins![0].config)
      }
    })
  })

  describe('readAgentPresetsFile', () => {
    it('读取工作空间 agent-presets.yml 全量真源（官方组合条目形态）', async () => {
      await writeFile(
        presetsPath(inkmindDir),
        handcraftedYaml('全局基础提示词', {
          'novel-writer': { prefix: '写作代理身份段', suffix: '写作收尾段', complete: true, includeRuntimeContext: false },
        }),
        'utf-8',
      )
      const config = await readAgentPresetsFile(inkmindDir)
      expect(config.base).toBe('全局基础提示词')
      expect(config.agents['novel-writer']).toEqual({ prefix: '写作代理身份段', suffix: '写作收尾段', complete: true, includeRuntimeContext: false })
    })

    it('UTF-8 BOM 剥离后照常解析（手工编辑器保存形态）', async () => {
      await writeFile(presetsPath(inkmindDir), `\uFEFF${handcraftedYaml('带 BOM 的基础', {})}`, 'utf-8')
      const config = await readAgentPresetsFile(inkmindDir)
      expect(config.base).toBe('带 BOM 的基础')
    })

    it('工作空间文件缺失时自动恢复出厂默认并留痕（只读不落盘）', async () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const config = await readAgentPresetsFile(inkmindDir)
      expect(config).toEqual(await readFactoryAgentPresets())
      const logged = warnSpy.mock.calls.map(call => call.map(String).join(' ')).join('\n')
      expect(logged).toContain('缺失')
      // 带默认值的设置项：缺失 = 自动恢复出厂默认（只读回退，不落盘）
      expect(existsSync(presetsPath(inkmindDir))).toBe(false)
    })

    it('非法 YAML 自动恢复出厂默认并留痕（不抛错）', async () => {
      await writeFile(presetsPath(inkmindDir), '- id: [未闭合', 'utf-8')
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const config = await readAgentPresetsFile(inkmindDir)
      expect(config).toEqual(await readFactoryAgentPresets())
      const logged = warnSpy.mock.calls.map(call => call.map(String).join(' ')).join('\n')
      expect(logged).toContain('损坏')
    })

    it.each<[string, string]>([
      ['顶层非列表', 'personaSuffix: x'],
      ['system-prompt 条目重复', `${handcraftedYaml('A')}\n${handcraftedYaml('B')}`],
      ['persona.prefix 非字符串', handcraftedYaml('基础', { 'novel-writer': { prefix: 123 as unknown as string } })],
      ['persona.complete 非布尔', handcraftedYaml('基础', { 'novel-writer': { prefix: '身份', complete: 1 as unknown as boolean } })],
    ])('结构非法（%s）整文件自动恢复出厂默认并留痕', async (_label, raw) => {
      await writeFile(presetsPath(inkmindDir), raw, 'utf-8')
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const config = await readAgentPresetsFile(inkmindDir)
      // 结构校验失败 = 损坏：整文件恢复出厂默认，不做条目级宽容合并
      expect(config).toEqual(await readFactoryAgentPresets())
      const logged = warnSpy.mock.calls.map(call => call.map(String).join(' ')).join('\n')
      expect(logged).toContain('损坏')
    })

    it('文件未写入条目不回退出厂：文件内容即全部生效配置', async () => {
      await writeFile(presetsPath(inkmindDir), handcraftedYaml('仅基础', {}), 'utf-8')
      const config = await readAgentPresetsFile(inkmindDir)
      expect(config.base).toBe('仅基础')
      expect(config.agents).toEqual({})
    })

    it('未知代理 ID 条目忽略留痕，已知条目照常生效（不整体回退）', async () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
      await writeFile(
        presetsPath(inkmindDir),
        handcraftedYaml('基础', {
          '已废弃代理': { prefix: '旧人设' },
          'novel-writer': { prefix: '写作身份' },
        }),
        'utf-8',
      )
      const config = await readAgentPresetsFile(inkmindDir)
      expect(config.base).toBe('基础')
      expect(config.agents['novel-writer']?.prefix).toBe('写作身份')
      expect(config.agents['已废弃代理']).toBeUndefined()
      const logged = warnSpy.mock.calls.map(call => call.map(String).join(' ')).join('\n')
      expect(logged).toContain('已废弃代理')
    })

    it('重复读取实时反映当前工作空间文件（无内存缓存）', async () => {
      await writeFile(presetsPath(inkmindDir), handcraftedYaml('第一次读取', {}), 'utf-8')
      expect((await readAgentPresetsFile(inkmindDir)).base).toBe('第一次读取')
      await writeFile(presetsPath(inkmindDir), handcraftedYaml('第二次读取', {}), 'utf-8')
      expect((await readAgentPresetsFile(inkmindDir)).base).toBe('第二次读取')
    })
  })

  describe('writeAgentPresetsFile', () => {
    it('全量重写工作空间文件，写后读回一致（四字段逐项保留）', async () => {
      const config = {
        base: '定制基础',
        agents: {
          'novel-writer': { prefix: '写作定制', suffix: '收尾补充', complete: true, includeRuntimeContext: false },
          'novel-worldview': { prefix: '', suffix: '', complete: false, includeRuntimeContext: true },
        },
      }
      await writeAgentPresetsFile(inkmindDir, config)
      // 落盘即官方组合条目 YAML 文本（工作空间文件为真源，无差量计算）
      const raw = await readFile(presetsPath(inkmindDir), 'utf-8')
      expect(raw).toContain('@deepseek-ai/dsh-system-prompt')
      expect(raw).toContain('@deepseek-ai/dsh-agent-preset')
      expect(raw).toContain('@deepseek-ai/dsh-persona')
      // 读回一致：与出厂相等的条目同样落盘（全量文件不做出厂跟随省略）
      expect(await readAgentPresetsFile(inkmindDir)).toEqual(config)
    })

    it('原文件语法损坏时保留备份并拒绝覆盖（不静默改写成固定 YAML）', async () => {
      await mkdir(inkmindDir, { recursive: true })
      const broken = 'base: [unterminated\n  - bad'
      await writeFile(presetsPath(inkmindDir), broken, 'utf-8')
      await expect(writeAgentPresetsFile(inkmindDir, {
        base: '新基础',
        agents: { 'novel-writer': { prefix: '', suffix: '', complete: false, includeRuntimeContext: true } },
      })).rejects.toThrow('已保留备份并拒绝覆盖')
      expect(await readFile(presetsPath(inkmindDir), 'utf-8')).toBe(broken)
      expect(await readFile(`${presetsPath(inkmindDir)}.bak`, 'utf-8')).toBe(broken)
    })

    it('重复保存以最后一次全量为准（覆盖而非合并）', async () => {
      await writeAgentPresetsFile(inkmindDir, {
        base: '第一次',
        agents: { 'novel-writer': { prefix: 'A', suffix: '', complete: false, includeRuntimeContext: true } },
      })
      await writeAgentPresetsFile(inkmindDir, {
        base: '第二次',
        agents: { 'novel-worldview': { prefix: 'B', suffix: '', complete: false, includeRuntimeContext: true } },
      })
      const config = await readAgentPresetsFile(inkmindDir)
      expect(config.base).toBe('第二次')
      expect(config.agents).toEqual({ 'novel-worldview': { prefix: 'B', suffix: '', complete: false, includeRuntimeContext: true } })
    })
  })

  describe('buildAgentPersona', () => {
    it('内置代理：prefix = 文件 persona.prefix，suffix = 全局基础 + persona.suffix（空行拼接）', async () => {
      await writeFile(
        presetsPath(inkmindDir),
        handcraftedYaml('全局基础提示词', {
          'novel-writer': { prefix: '写作身份段', suffix: '写作收尾段', complete: true, includeRuntimeContext: false },
        }),
        'utf-8',
      )
      const persona = await buildAgentPersona(inkmindDir, 'novel-writer')
      expect(persona).toEqual({
        prefix: '写作身份段',
        suffix: ['全局基础提示词', '写作收尾段'].join('\n\n'),
        complete: true,
        includeRuntimeContext: false,
      })
    })

    it('persona.suffix 为空：suffix 仅全局基础（不产生多余空段）', async () => {
      await writeFile(
        presetsPath(inkmindDir),
        handcraftedYaml('全局基础提示词', { 'novel-writer': { prefix: '写作身份段', suffix: '' } }),
        'utf-8',
      )
      const persona = await buildAgentPersona(inkmindDir, 'novel-writer')
      expect(persona.prefix).toBe('写作身份段')
      expect(persona.suffix).toBe('全局基础提示词')
      // 未书写的开关字段取官方缺省值
      expect(persona.complete).toBe(false)
      expect(persona.includeRuntimeContext).toBe(true)
    })

    it('全局基础为空：suffix 仅 persona.suffix（filter(Boolean) 丢弃空片段）', async () => {
      await writeFile(
        presetsPath(inkmindDir),
        handcraftedYaml('', { 'novel-writer': { prefix: '写作身份段', suffix: '写作收尾段' } }),
        'utf-8',
      )
      const persona = await buildAgentPersona(inkmindDir, 'novel-writer')
      expect(persona.prefix).toBe('写作身份段')
      expect(persona.suffix).toBe('写作收尾段')
    })

    it('工作空间文件缺该代理条目：prefix 为空、suffix 仅全局基础（不回退出厂片段）', async () => {
      await writeFile(presetsPath(inkmindDir), handcraftedYaml('仅基础', {}), 'utf-8')
      const persona = await buildAgentPersona(inkmindDir, 'novel-writer')
      expect(persona).toEqual({ prefix: '', suffix: '仅基础', complete: false, includeRuntimeContext: true })
    })

    it('工作空间文件缺失时整体恢复出厂默认配置：writer 人设与全局基础均来自出厂真源', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {})
      const factory = await readFactoryAgentPresets()
      const persona = await buildAgentPersona(inkmindDir, 'novel-writer')
      expect(persona.prefix).toBe(factory.agents['novel-writer']!.prefix)
      expect(persona.suffix).toBe(factory.base)
    })

    it('自定义代理：prefix = 记录 instructions，suffix = 全局基础（不读文件代理条目）', async () => {
      await writeFile(presetsPath(inkmindDir), handcraftedYaml('全局基础提示词', {}), 'utf-8')
      await writeCustomAgents(inkmindDir, [customAgentRecord('custom-x', '自定义代理人设正文')])
      const persona = await buildAgentPersona(inkmindDir, 'custom-x')
      expect(persona).toEqual({
        prefix: '自定义代理人设正文',
        suffix: '全局基础提示词',
        complete: false,
        includeRuntimeContext: true,
      })
    })

    it('未知代理（既无文件条目也非自定义）：空人设 + 全局基础，不抛错', async () => {
      await writeFile(presetsPath(inkmindDir), handcraftedYaml('全局基础提示词', {}), 'utf-8')
      const persona = await buildAgentPersona(inkmindDir, 'ghost-agent')
      expect(persona).toEqual({ prefix: '', suffix: '全局基础提示词', complete: false, includeRuntimeContext: true })
    })
  })
})
