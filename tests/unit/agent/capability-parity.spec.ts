/**
 * 能力面对齐单测（对外 MCP ↔ 内置全局助手）。
 *
 * 产品口径：**MCP 能做的事情，内置全局助手默认全部能做**（出厂绑定表默认给全局助手开满）。
 * 本文件把这条口径做成机械可验的契约：
 *   1. 对外 MCP 的工具集 = 能力清单（main/workspace-tools/capabilities.ts）的同名投影；
 *   2. 能力清单的每一项，在内置全局助手的工具面都有落点：同名工具，或能力等价���别名
 *      （别名表 global-capability-tools.capabilityAliases，如 read_file → 原生 read）；
 *   3. 承载能力的全局助手工具，都在出厂绑定表里默认给「全局助手」代理勾上
 *      （默认全开 = 不必用户先去设置里逐项勾）。
 */
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { C } from '../../../src/shared/app-config.js'
import { workspaceCapabilities } from '../../../src/main/workspace-tools/capabilities.js'
import { externalCapabilities } from '../../../src/main/mcp-server/external/capabilities.js'
import { registerMcpTools } from '../../../src/main/mcp-server/tools.js'
import { registerGlobalAssistantTools } from '../../../src/main/agent/global-tools.js'
import { capabilityAliases } from '../../../src/main/agent/global-capability-tools.js'

/** 内置全局助手实际注册的工具名 */
function globalToolNames(): string[] {
  const names: string[] = []
  registerGlobalAssistantTools({
    tools: {
      register: (definition: never) => {
        names.push((definition as unknown as { name: string }).name)
        return () => undefined
      },
    },
  })
  return names
}

/** 对外 MCP 实际注册的工具名 */
function mcpToolNames(): string[] {
  const names: string[] = []
  registerMcpTools({
    registerTool: (name: string, _config: unknown, _handler: unknown) => { names.push(name) },
  } as unknown as McpServer)
  return names
}

/**
 * 官方工具栈提供的文件工具（@deepseek-ai/dsh-tool-fs）：不在全局工具注册面里，
 * 但全局助手出厂绑定即含这三件（能力等价别名 read_file → read / write_file → write 的落点）。
 */
const OFFICIAL_FILE_TOOLS = ['read', 'write', 'edit']

/** dsh-tools 注册到代理工具面的内置工具（全局助手出厂绑定默认包含；与能力清单同名同能力时无需重复注册） */
const DSH_TOOL_NAMES = [
  'chapter_write', 'chapter_begin', 'chapter_append', 'chapter_commit', 'chapter_patch', 'chapter_abort',
  'script', 'run_skill_script', 'generate_image', 'count_words', 'get_writing_params', 'inspect_body', 'check_chapter_titles',
  'get_selection', 'humanize_text', 'detect_ai_text', 'rename_scan',
]

/** 内置全局助手可用的工具名（自注册面 ∪ 官方文件工具 ∪ 内置 dsh-tools） */
function availableGlobalTools(): Set<string> {
  return new Set([...globalToolNames(), ...OFFICIAL_FILE_TOOLS, ...DSH_TOOL_NAMES])
}

/** 出厂绑定表（工具绑定表的唯一真源） */
function factoryBindings(): Record<string, string[]> {
  const raw = readFileSync(join(process.cwd(), 'defaults', 'agents', 'tool-bindings.json'), 'utf-8')
  return (JSON.parse(raw) as { bindings: Record<string, string[]> }).bindings
}

describe('能力面对齐：统一对外 MCP、全局助手能力与验收清单', () => {
  it('全局助手工具注册层 = 宿主能力清单的同名投影', () => {
    const names = mcpToolNames()
    expect(names.sort()).toEqual(workspaceCapabilities.map(capability => capability.name).sort())
  })

  it('能力清单的每一项在全局助手侧都有落点（同名工具或能力等价别名）', () => {
    const globalNames = availableGlobalTools()
    const missing: string[] = []
    for (const capability of workspaceCapabilities) {
      const target = globalNames.has(capability.name)
        ? capability.name
        : capabilityAliases[capability.name]
      if (!target || !globalNames.has(target)) missing.push(capability.name)
    }
    expect(missing, `全局助手缺少这些能力的落点：${missing.join('、')}`).toEqual([])
  })

  it('别名表的目标工具真实存在（别名不是空壳）', () => {
    const globalNames = availableGlobalTools()
    for (const [capabilityName, alias] of Object.entries(capabilityAliases)) {
      expect(workspaceCapabilities.some(capability => capability.name === capabilityName)).toBe(true)
      expect(globalNames.has(alias), `别名 ${capabilityName} → ${alias} 的目标工具不存在`).toBe(true)
    }
  })

  it('承载全局能力的工具在出厂绑定表里默认给全局助手勾上；作品专属能力不授予全局助手', () => {
    const globalNames = availableGlobalTools()
    const bindings = factoryBindings()
    const globalAgent = bindings[C().globalAssistant.agentId] ?? []
    const workbenchOnly = new Set([
      'script', 'chapter_write', 'chapter_patch', 'chapter_begin', 'chapter_append', 'chapter_commit', 'chapter_abort',
      'inspect_body', 'check_chapter_titles', 'rename_scan',
    ])
    for (const name of workbenchOnly) {
      expect(globalAgent, `全局助手不得默认持有作品专属工具 ${name}`).not.toContain(name)
    }
    const carried = workspaceCapabilities
      .map(capability => (globalNames.has(capability.name) ? capability.name : capabilityAliases[capability.name]))
      .filter((name): name is string => Boolean(name) && !workbenchOnly.has(name))
    const missing = carried.filter(name => !globalAgent.includes(name))
    expect(missing, `全局助手的出厂绑定缺少：${missing.join('、')}`).toEqual([])
  })

  it('能力清单的工具名互不重复', () => {
    const names = workspaceCapabilities.map(capability => capability.name)
    expect(new Set(names).size).toBe(names.length)
  })

  it('统一对外 MCP 全工具验收脚本的 EXPECTED_TOOL_NAMES 与 externalCapabilities 逐项一致（防验收清单漂移）', () => {
    const source = readFileSync(join(process.cwd(), 'scripts', 'test', 'mcp-opencode-acceptance.mjs'), 'utf-8')
    const block = /const EXPECTED_TOOL_NAMES = \[([\s\S]*?)\n\]/.exec(source)
    expect(block, '验收脚本缺少 EXPECTED_TOOL_NAMES 清单块').not.toBeNull()
    const names = [...block![1].matchAll(/'([^']+)'/g)].map(match => match[1])
    expect(new Set(names).size, '验收清单工具名不得重复').toBe(names.length)
    const unified = externalCapabilities.map(capability => capability.name)
    expect(new Set(unified).size, '统一 MCP 工具名不得重复').toBe(unified.length)
    expect(names.sort()).toEqual([...unified].sort())
    for (const forbidden of ['chat', 'chat_status', 'chat_abort', 'generate_image', 'list_versions', 'read_version_diff', 'rollback_version']) {
      expect(names, `统一 MCP 验收清单不得包含 ${forbidden}`).not.toContain(forbidden)
      expect(unified, `统一 MCP 能力清单不得包含 ${forbidden}`).not.toContain(forbidden)
    }
  })
})
