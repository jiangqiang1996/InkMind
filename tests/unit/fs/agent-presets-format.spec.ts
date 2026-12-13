/**
 * agent-presets.yml 解析与序列化（src/main/fs/agent-presets-format.ts）单元测试（纯函数）
 *
 * 覆盖：
 * - 出厂 defaults/agent-presets.yml 真源可解析：base 非空、8 个内置代理 persona 齐全；
 * - parseAgentPresetsText：合法最简文件、官方行缺省值、BOM 剥离、无 persona 插件的预设行忽略；
 * - serializeAgentPresets：固定行序（system-prompt 首位）与逐字段落盘形态；
 * - serialize → parse 往返等价；
 * - 非法 YAML / 非列表 / 重复 system-prompt / persona 字段类型错等一律中文报错；
 * - 未知条目 name 与未知代理 id 只告警留痕、不抛错。
 */
import { describe, it, expect, vi, afterEach } from 'vitest'
import { readFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  AGENT_PRESET_ROW,
  PERSONA_ROW,
  SYSTEM_PROMPT_ROW,
  defaultPersona,
  parseAgentPresetsText,
  serializeAgentPresets,
  updateAgentPresetsText,
} from '../../../src/main/fs/agent-presets-format'
import { agentIds, type AgentId } from '../../../src/shared/types/agent'

// 出厂真源与代理键从真源派生，不硬编码
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')
const FACTORY_FILE = join(repoRoot, 'defaults', 'agent-presets.yml')
const [AGENT_A, AGENT_B] = [...agentIds()] as [AgentId, AgentId]

afterEach(() => {
  vi.restoreAllMocks()
})

/** 一条 system-prompt 行的最简合法文件 */
function minimalPresets(base = '全局基础'): string {
  return [
    '- id: inkmind-system-prompt',
    `  name: '${SYSTEM_PROMPT_ROW}'`,
    '  config:',
    `    personaSuffix: '${base}'`,
  ].join('\n')
}

/** 一条 agent-preset 行的 YAML 片段（persona 字段按传入逐项书写） */
function agentPresetRow(agentId: string, persona: Record<string, unknown>): string {
  const lines = [
    `- id: inkmind-agent-${agentId}`,
    `  name: '${AGENT_PRESET_ROW}'`,
    '  config:',
    `    id: ${agentId}`,
    '    plugins:',
    `      - name: '${PERSONA_ROW}'`,
    '        config:',
  ]
  for (const [key, value] of Object.entries(persona)) {
    lines.push(`          ${key}: ${typeof value === 'string' ? `'${value}'` : String(value)}`)
  }
  return lines.join('\n')
}

describe('出厂 defaults/agent-presets.yml 真源', () => {
  it('可解析且 base 非空、全部内置代理 persona 齐全（代理键恰为 AgentId 全集）', async () => {
    const raw = await readFile(FACTORY_FILE, 'utf-8')
    const config = parseAgentPresetsText(raw)
    expect(config.base.length).toBeGreaterThan(0)
    expect(Object.keys(config.agents).sort()).toEqual([...agentIds()].sort())
    for (const agentId of agentIds()) {
      const persona = config.agents[agentId]!
      // 出厂人设只立身份：身份段非空，其余字段取官方缺省值
      expect(persona.prefix.length, agentId).toBeGreaterThan(0)
      expect(persona.suffix).toBe('')
      expect(persona.complete).toBe(false)
      expect(persona.includeRuntimeContext).toBe(true)
    }
  })

  it('base 与代理身份只立一处：base 不含「你是」，代理 prefix 恒以身份声明开头', async () => {
    const config = parseAgentPresetsText(await readFile(FACTORY_FILE, 'utf-8'))
    expect(config.base).not.toContain('你是')
    for (const agentId of agentIds()) {
      expect(config.agents[agentId]!.prefix.startsWith('你是'), agentId).toBe(true)
    }
  })
})

describe('parseAgentPresetsText', () => {
  it('合法最简文件（仅 system-prompt 行）：base 解析、agents 为空', () => {
    expect(parseAgentPresetsText(minimalPresets('基础'))).toEqual({ base: '基础', agents: {} })
  })

  it('system-prompt 行缺 personaSuffix 时 base 为空串（缺省即缺省）', () => {
    const raw = ['- id: inkmind-system-prompt', `  name: '${SYSTEM_PROMPT_ROW}'`, '  config: {}'].join('\n')
    expect(parseAgentPresetsText(raw)).toEqual({ base: '', agents: {} })
  })

  it('persona 缺省值：只给 prefix 时 suffix/complete/includeRuntimeContext 取官方缺省', () => {
    const config = parseAgentPresetsText([minimalPresets(), agentPresetRow(AGENT_A, { prefix: '身份段' })].join('\n'))
    expect(config.agents[AGENT_A]).toEqual({ prefix: '身份段', suffix: '', complete: false, includeRuntimeContext: true })
  })

  it('UTF-8 BOM 剥离后照常解析（手工编辑器保存形态）', () => {
    expect(parseAgentPresetsText(`\uFEFF${minimalPresets('基础')}`).base).toBe('基础')
  })

  it('预设行缺 persona 插件行时被忽略（不落进 agents，不抛错）', () => {
    const raw = [
      minimalPresets(),
      `- id: inkmind-agent-${AGENT_A}`,
      `  name: '${AGENT_PRESET_ROW}'`,
      '  config:',
      `    id: ${AGENT_A}`,
      '    plugins: []',
    ].join('\n')
    expect(parseAgentPresetsText(raw)).toEqual({ base: '全局基础', agents: {} })
  })

  it('空文件（YAML null）按空列表处理：base 空串、agents 为空', () => {
    expect(parseAgentPresetsText('')).toEqual({ base: '', agents: {} })
  })

  it('非法 YAML 抛中文错误并携带原始诊断', () => {
    expect(() => parseAgentPresetsText('- id: [未闭合')).toThrow(/agent-presets\.yml 不是合法 YAML/)
  })
})

describe('parseAgentPresetsText 非法形态中文报错', () => {
  it('顶层非列表 / 条目非对象', () => {
    expect(() => parseAgentPresetsText('base: x')).toThrow('agent-presets.yml 格式无效：顶层必须为条目列表')
    expect(() => parseAgentPresetsText('42')).toThrow('顶层必须为条目列表')
    expect(() => parseAgentPresetsText('- 42')).toThrow('每个条目必须为对象')
  })

  it('system-prompt 条目重复 / 缺 config / personaSuffix 非字符串', () => {
    expect(() => parseAgentPresetsText([minimalPresets(), minimalPresets()].join('\n')))
      .toThrow('agent-presets.yml 格式无效：system-prompt 条目重复')
    expect(() => parseAgentPresetsText(`- id: x\n  name: '${SYSTEM_PROMPT_ROW}'`))
      .toThrow('system-prompt 条目缺少 config 对象')
    expect(() => parseAgentPresetsText(`- id: x\n  name: '${SYSTEM_PROMPT_ROW}'\n  config:\n    personaSuffix: 42`))
      .toThrow('personaSuffix 必须为字符串')
  })

  it('预设条目缺 config / 缺 id / plugins 非数组', () => {
    expect(() => parseAgentPresetsText(`- id: x\n  name: '${AGENT_PRESET_ROW}'`))
      .toThrow('代理配置格式无效：代理预设条目缺少 config 对象')
    expect(() => parseAgentPresetsText(`- id: x\n  name: '${AGENT_PRESET_ROW}'\n  config:\n    plugins: []`))
      .toThrow('代理配置格式无效：代理预设条目缺少 config.id')
    expect(() => parseAgentPresetsText([
      `- id: x`, `  name: '${AGENT_PRESET_ROW}'`, '  config:', `    id: ${AGENT_A}`, '    plugins: {}',
    ].join('\n'))).toThrow(`代理 ${AGENT_A} 的预设条目缺少 plugins 数组`)
  })

  it('persona 条目缺 config / 四个字段类型错各自点名', () => {
    const bad = (persona: string): string => [
      minimalPresets(), '- id: x', `  name: '${AGENT_PRESET_ROW}'`, '  config:', `    id: ${AGENT_A}`,
      '    plugins:', `      - name: '${PERSONA_ROW}'`, persona,
    ].join('\n')
    expect(() => parseAgentPresetsText(bad(`      - name: '${PERSONA_ROW}'`))).toThrow(`代理 ${AGENT_A} 的 persona 条目缺少 config 对象`)
    expect(() => parseAgentPresetsText(bad('        config:\n          prefix: 42'))).toThrow(`代理 ${AGENT_A} 的 persona.prefix 必须为字符串`)
    expect(() => parseAgentPresetsText(bad('        config:\n          suffix: 42'))).toThrow(`代理 ${AGENT_A} 的 persona.suffix 必须为字符串`)
    expect(() => parseAgentPresetsText(bad('        config:\n          complete: 1'))).toThrow(`代理 ${AGENT_A} 的 persona.complete 必须为布尔`)
    expect(() => parseAgentPresetsText(bad('        config:\n          includeRuntimeContext: 1'))).toThrow(
      `代理 ${AGENT_A} 的 persona.includeRuntimeContext 必须为布尔`,
    )
  })
})

describe('parseAgentPresetsText 未知条目与未知代理（告警忽略，不抛错）', () => {
  it('未知条目 name 只告警忽略：已知条目照常解析', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const config = parseAgentPresetsText([minimalPresets('基础'), '- id: x', "  name: '@other/row'", '  config: {}'].join('\n'))
    expect(config).toEqual({ base: '基础', agents: {} })
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('无法识别的条目'))
  })

  it('未知代理 id 只告警忽略：已知代理照常收下', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const raw = [minimalPresets('基础'), agentPresetRow('已废弃代理', { prefix: '旧人设' }), agentPresetRow(AGENT_A, { prefix: '新身份' })].join('\n')
    const config = parseAgentPresetsText(raw)
    expect(config.agents).toEqual({ [AGENT_A]: { prefix: '新身份', suffix: '', complete: false, includeRuntimeContext: true } })
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('已废弃代理'))
  })

  it('合法文件无告警', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    parseAgentPresetsText([minimalPresets('基础'), agentPresetRow(AGENT_A, { prefix: '身份' })].join('\n'))
    expect(warn).not.toHaveBeenCalled()
  })
})

describe('serializeAgentPresets', () => {
  it('固定行序与字段：system-prompt 首位（personaSuffix=base），代理按给定顺序逐条挂 persona', () => {
    const text = serializeAgentPresets({
      base: '基础提示词',
      agents: {
        [AGENT_A]: { prefix: 'A 身份', suffix: 'A 补充', complete: true, includeRuntimeContext: false },
        [AGENT_B]: defaultPersona(),
      },
    })
    // 行序：system-prompt 在全部代理条目之前；代理顺序 = 对象键序
    const firstAgent = text.indexOf(`inkmind-agent-${AGENT_A}`)
    expect(text.startsWith('- id: inkmind-system-prompt')).toBe(true)
    expect(firstAgent).toBeGreaterThan(0)
    expect(text.indexOf(`inkmind-agent-${AGENT_B}`)).toBeGreaterThan(firstAgent)
    // 条名字面量（官方行名）与各字段逐项落盘
    expect(text).toContain(SYSTEM_PROMPT_ROW)
    expect(text).toContain(AGENT_PRESET_ROW)
    expect(text).toContain(PERSONA_ROW)
    expect(text).toContain('personaSuffix: 基础提示词')
    expect(text).toContain('prefix: A 身份')
    expect(text).toContain('suffix: A 补充')
    expect(text).toContain('complete: true')
    expect(text).toContain('includeRuntimeContext: false')
    // 官方行名经双引号定界（YAML 序列化器对 @ 起始标量的标准形态）
    expect(text).toContain(`name: "${SYSTEM_PROMPT_ROW}"`)
    expect(text).toContain(`name: "${AGENT_PRESET_ROW}"`)
  })

  it('无代理时只输出 system-prompt 一条', () => {
    const text = serializeAgentPresets({ base: '仅基础', agents: {} })
    expect(text).toContain('inkmind-system-prompt')
    expect(text).not.toContain(AGENT_PRESET_ROW)
  })

  it('updateAgentPresetsText 保留注释、未知行与 persona 额外字段，只更新受管值', () => {
    const raw = [
      '# 作者注释：这一行必须保留',
      '- id: inkmind-system-prompt',
      `  name: '${SYSTEM_PROMPT_ROW}'`,
      '  config:',
      "    personaSuffix: '旧基础'",
      '    authorExtra: keep-me',
      `- id: inkmind-agent-${AGENT_A}`,
      `  name: '${AGENT_PRESET_ROW}'`,
      '  config:',
      `    id: ${AGENT_A}`,
      '    plugins:',
      `      - name: '${PERSONA_ROW}'`,
      '        config:',
      "          prefix: '旧身份'",
      "          suffix: ''",
      '          complete: false',
      '          includeRuntimeContext: true',
      '          authorNote: keep-note',
      '- id: author-plugin',
      "  name: '@author/custom-plugin'",
      '  config:',
      '    keep: true',
    ].join('\n')
    const updated = updateAgentPresetsText(raw, {
      base: '新基础',
      agents: {
        [AGENT_A]: { prefix: '新身份', suffix: '收尾', complete: true, includeRuntimeContext: false },
        [AGENT_B]: defaultPersona(),
      },
    })
    expect(updated).toContain('# 作者注释：这一行必须保留')
    expect(updated).toContain('authorExtra: keep-me')
    expect(updated).toContain('authorNote: keep-note')
    expect(updated).toContain('@author/custom-plugin')
    const parsed = parseAgentPresetsText(updated)
    expect(parsed.base).toBe('新基础')
    expect(parsed.agents[AGENT_A]).toEqual({ prefix: '新身份', suffix: '收尾', complete: true, includeRuntimeContext: false })
    expect(parsed.agents[AGENT_B]).toEqual(defaultPersona())
  })

  it('updateAgentPresetsText 边界：损坏/非列表回退、缺行追加、缺 plugins 补建、全量移除内置代理', () => {
    const config = { base: '新基础', agents: { [AGENT_A]: defaultPersona() } }
    // 非法 YAML / 顶层非列表：回退固定序列化
    expect(updateAgentPresetsText('{{{', config)).toBe(serializeAgentPresets(config))
    expect(updateAgentPresetsText('foo: bar', config)).toBe(serializeAgentPresets(config))
    // 只有代理行（缺 system-prompt）：追加 system-prompt；plugins 缺失：补 persona
    const onlyAgent = [
      `- id: inkmind-agent-${AGENT_A}`,
      `  name: '${AGENT_PRESET_ROW}'`,
      '  config:',
      `    id: ${AGENT_A}`,
    ].join('\n')
    const missingParts = parseAgentPresetsText(updateAgentPresetsText(onlyAgent, config))
    expect(missingParts.base).toBe('新基础')
    expect(missingParts.agents[AGENT_A]).toEqual(defaultPersona())
    // 已有 plugins 数组但没有 persona 行：追加 persona 而不是覆盖整个 plugins
    const emptyPlugins = [
      `- id: inkmind-agent-${AGENT_A}`,
      `  name: '${AGENT_PRESET_ROW}'`,
      '  config:',
      `    id: ${AGENT_A}`,
      '    plugins: []',
    ].join('\n')
    const repaired = parseAgentPresetsText(updateAgentPresetsText(emptyPlugins, config))
    expect(repaired.agents[AGENT_A]).toEqual(defaultPersona())
    // 全量保存省略 AGENT_B：其内置代理行被移除
    const twoAgents = [
      minimalPresets('旧基础'),
      agentPresetRow(AGENT_A, { ...defaultPersona() }),
      agentPresetRow(AGENT_B, { ...defaultPersona() }),
    ].join('\n')
    expect(Object.keys(parseAgentPresetsText(updateAgentPresetsText(twoAgents, config)).agents)).toEqual([AGENT_A])
    // 非映射行原样保留（更新循环跳过；parse 严格拒绝该形态，只断言文本不被吞掉）
    const withLegacyRow = `- 旧格式残留\n${twoAgents}`
    const updated = updateAgentPresetsText(withLegacyRow, config)
    expect(updated).toContain('旧格式残留')
    expect(updated).not.toContain(AGENT_B)
  })

  it('serialize → parse 往返等价（全体字段与空 persona 均保留）', () => {
    const config = {
      base: '第一段\n\n第二段',
      agents: {
        [AGENT_A]: { prefix: '身份', suffix: '补充', complete: true, includeRuntimeContext: false },
        [AGENT_B]: defaultPersona(),
      },
    }
    expect(parseAgentPresetsText(serializeAgentPresets(config))).toEqual(config)
  })
})
