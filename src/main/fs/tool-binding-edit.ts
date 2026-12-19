// 工具绑定条目归一（单一实现）：设置页「代理配置 → 工具绑定」保存与对话驱动的
// update_tool_bindings 建卡共用同一套形态裁决，避免两处口径漂移。
//
// 归一规则（与设置页保存入口逐条同源）：
//   - 精确工具名必须命中本次运行注册表（builtin 工具与官方可选工具例外：未注册时意图仍可保存）；
//   - MCP 条目分两类：整台通配 `mcp__<服务器>__*`（服务器须在已知清单内）与精确
//     `mcp__<服务器>__<工具>`（服务器已连通时须命中注册表；未连通时按拼写不可判，放行）；
//   - 存量条目：运行时注册表可用时，未注册的退役条目静默剔除（不阻断整行保存）；
//     运行时尚未引导（注册表为空）时原样保留——空注册表不能证明工具退役；
//   - 平台双名（pwsh/bash）按出厂语义保留本平台对侧名。
//
// 落点（写入侧）：内置代理的绑定存工作空间 tool-bindings.json 矩阵，自定义代理的绑定存
// 注册表记录内 tools——运行时 loadAgentToolBindings 对两族各读各的落点，写错一侧等于静默
// 不生效，故写入入口一律经 updateAgentToolBindings 编排，不各自拼落盘逻辑。
import { isMcpWildcard, mcpServerOf, assertToolsAllowedForScope } from '../../shared/tool-catalog.js'
import { C } from '../../shared/app-config.js'

/** 归一上下文（调用方负责取数：本模块零 IO、零全局依赖，可单测） */
interface ToolBindingNormalizeContext {
  /** 本次运行真实注册的工具名 */
  registered: ReadonlySet<string>
  /** 已连通（有注册工具）的 MCP 服务器名 */
  connectedServers: ReadonlySet<string>
  /** 已知 MCP 服务器名（用户已配置或内置服务定义） */
  knownServers: ReadonlySet<string>
  /** 宿主自实现的内置工具名（降得快 / 朱雀检测：未注册时照常保存） */
  builtinToolNames: ReadonlySet<string>
  /** 该代理当前已保存的条目（存量保留口径） */
  existing: readonly string[]
  /** 平台双名工具（系统命令族）：跨平台保留 */
  platformToolNames: readonly string[]
  /** 官方可选工具（workflow）：注册依赖本机 Node，缺失时绑定照常保存 */
  optionalToolNames: readonly string[]
  /** 运行时尚未引导（本次运行注册表为空）：此时「不在注册表」不能证明工具已退役，
   *  存量条目必须原样保留——否则设置页在运行时引导完成前保存会把 read/write/chapter_* 全清掉 */
  registryUnavailable?: boolean
}

/**
 * 归一工具绑定条目清单（去重、保序）。
 * 非法条目抛中文原因（调用方转成面向用户的错误消息）。
 */
export function normalizeToolBindingEntries(
  entries: readonly string[],
  ctx: ToolBindingNormalizeContext,
): string[] {
  const normalized: string[] = []
  for (const entry of entries) {
    if (typeof entry !== 'string' || !entry.trim()) throw new Error('工具名称无效')
    if (isMcpWildcard(entry)) {
      const server = mcpServerOf(entry)
      if (server === null || !ctx.knownServers.has(server)) throw new Error(`MCP 服务器不存在: ${entry}`)
      normalized.push(entry)
      continue
    }
    if (mcpServerOf(entry) !== null) {
      const server = mcpServerOf(entry) as string
      if (ctx.knownServers.has(server) && (ctx.registered.has(entry) || !ctx.connectedServers.has(server))) {
        normalized.push(entry)
        continue
      }
      if (ctx.existing.includes(entry)) {
        // 注册表不可用时「未注册」不代表工具退役：存量条目原样保留（否则整表被清空）
        if (ctx.registryUnavailable === true) normalized.push(entry)
        continue
      }
      throw new Error(`工具不存在或当前不可用: ${entry}`)
    }
    if (ctx.builtinToolNames.has(entry)) {
      normalized.push(entry)
      continue
    }
    if (ctx.registered.has(entry)
      || ctx.platformToolNames.includes(entry)
      || ctx.optionalToolNames.includes(entry)) {
      normalized.push(entry)
      continue
    }
    if (ctx.existing.includes(entry)) {
      if (ctx.registryUnavailable === true) normalized.push(entry)
      continue
    }
    throw new Error(`工具不存在或当前不可用: ${entry}`)
  }
  return [...new Set(normalized)]
}

/**
 * 工具绑定归一（取数 + 归一）：对话驱动的工具权限配置入口用。
 *
 * 取数一律走动态 import：运行时注册表（dsh-runtime）、内置工具定义与 MCP 服务器清单
 * 三个模块与本模块之间存在装配环（dsh 工具注册 → 全局工具 → 本模块），动态 import
 * 把环限制在调用时刻，不影响模块求值。
 */
export async function normalizeAgentToolBindings(
  inkmindDir: string,
  agentId: string,
  entries: readonly string[],
): Promise<string[]> {
  const [{ runtimeToolNames }, { builtinToolDefs }, { getMcpServers }, { loadAgentToolBindings }] = await Promise.all([
    import('../agent/dsh-runtime.js'),
    import('../tools/builtin-tools.js'),
    import('../settings/runtime-settings.js'),
    import('../agent/tool-binding.js'),
  ])
  const registered = new Set(runtimeToolNames())
  const knownServers = new Set(Object.keys(await getMcpServers()))
  const connectedServers = new Set<string>()
  for (const name of registered) {
    const server = mcpServerOf(name)
    if (server !== null) connectedServers.add(server)
  }
  return normalizeToolBindingEntries(entries, {
    registered,
    connectedServers,
    knownServers,
    builtinToolNames: new Set(builtinToolDefs().map(def => def.toolName)),
    // 存量条目必须取该代理的真实落点：自定义代理在注册表记录内（矩阵里没有它的行），
    // 读错一侧会让「注册表不可用时保留存量」的分支永远拿不到存量
    existing: await loadAgentToolBindings(inkmindDir, agentId),
    platformToolNames: C().agents.shellToolNames,
    optionalToolNames: C().agents.officialOptionalToolNames,
    registryUnavailable: registered.size === 0,
  })
}

/** 工具绑定写入结果：target 决定渲染层该刷新哪个面板（绑定矩阵 ↔ 自定义代理注册表） */
interface AgentToolBindingUpdate {
  agentId: string
  label: string
  toolNames: string[]
  target: 'builtin' | 'custom'
}

/**
 * 工具绑定写入（归一 + 落盘）：对话确认卡执行器与对外 MCP 能力共用。
 *
 * 内置代理写 tool-bindings.json 矩阵（并入设置共享写队列，避免与设置页保存互相覆盖），
 * 自定义代理写注册表记录内 tools（运行时只读记录，矩阵里的行永远不会被消费）。
 * 作用域以各自真源裁决：内置代理取作用域矩阵，自定义代理取记录内 scope（在写锁内按
 * 磁盘现值裁决，与落盘同一份基线）。
 */
export async function updateAgentToolBindings(
  inkmindDir: string,
  agentId: string,
  entries: readonly string[],
): Promise<AgentToolBindingUpdate> {
  const [{ agentIds }, { resolveAgentLabel }, { updateCustomAgentTools }, { effectiveScopes, defaultScopeFor, effectiveToolBindings, persistToolBindings }, { withSettingsFileLock }, { invalidateSkillCatalog }] = await Promise.all([
    import('../../shared/types/agent.js'),
    import('./agent-labels.js'),
    import('./custom-agent-store.js'),
    import('./agent-config.js'),
    import('../settings/settings-write-queue.js'),
    import('../skills/skill-provider.js'),
  ])
  const id = typeof agentId === 'string' ? agentId.trim() : ''
  if (!id) throw new Error('代理 ID 无效')
  const label = await resolveAgentLabel(inkmindDir, id)
  if (!label) throw new Error(`代理 ID 无效: ${id}`)
  const normalized = await normalizeAgentToolBindings(inkmindDir, id, entries)
  if (agentIds().has(id)) {
    const scopes = await effectiveScopes(inkmindDir)
    assertToolsAllowedForScope(scopes[id] ?? defaultScopeFor(id), normalized)
    await withSettingsFileLock(async () => {
      const current = await effectiveToolBindings(inkmindDir, { strict: true })
      current[id] = normalized
      await persistToolBindings(inkmindDir, current)
    })
    invalidateSkillCatalog()
    return { agentId: id, label, toolNames: normalized, target: 'builtin' }
  }
  await updateCustomAgentTools(inkmindDir, id, normalized)
  invalidateSkillCatalog()
  return { agentId: id, label, toolNames: normalized, target: 'custom' }
}
