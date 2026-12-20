// 代理工具绑定（单一真源）：`.inkmind/agents/tool-bindings.json` 的 `bindings` 段，
// 形态 `{ "<代理 id>": ["read", "write", "mcp__files__*", ...] }`。
//
// 设计要点：
// - 绑定项既可以是精确工具名，也可以是 `mcp__<服务器>__*` 这样的「整台服务器通配」。
//   MCP 服务器的工具清单由外部进程决定、随版本漂移，逐个工具名登记会立刻失配，
//   故按服务器聚合勾选是唯一稳定形态；解析时对当次运行注册表做前缀展开。
// - 绑定表是**授权面**，工具注册表是**存在面**：绑定项必须命中本次运行真实注册的工具名
//   才生效（`resolveAllowedTools` 求交集）。新增工具若出厂未勾选即不可见，勾选即可用；
//   指向未注册工具的条目静默失效，不会产生「配置里配了但模型看不到」的反向错觉——
//   模型看到的目录与 guard 执法用的是同一份名单。
// - 未登记条目的代理一律零工具（fail-closed）。内置代理的出厂面在 defaults/agents/tool-bindings.json，
//   按交付范围逐代理差异化维护：正文事务族（chapter_*）只给 general/writer/global，出图
//   （generate_image）只给 general/publish/global，读图（read_image）只给 general/research/publish/global；
//   委派族只给 general/global（工作空间 AGENTS.md 有声明），其余差异以绑定表为准。
// - 特例留痕：global 代理绑定 rename_scan 仅为 build-character 技能的工具依赖门放行（技能声明该
//   工具时绑定表必须含它才对代理可见）——global 是列表域代理，rename-tools 对全局会话恒拒绝，
//   「绑定即被拒」是预期形态，列表页路径只引导、不落盘。
// - list_subagent_models（官方 subagent 工具族的模型发现面）刻意不入出厂绑定：委派会话的模型
//   由目标代理在设置页的绑定裁决，模型无需（也不应）在运行期改道其它委派路由；未勾选即对
//   模型不可见，是 fail-closed 的预期形态而非收口遗漏。
// - 作用域分层的判定与过滤在 shared/tool-catalog.ts（三道硬闸的共同真源），此处只消费。
import { filterToolsForDomain, isMcpWildcard, type ToolDomain } from '../../shared/tool-catalog.js'
import { agentIds } from '../../shared/types/agent.js'
import { effectiveToolBindings } from '../fs/agent-config.js'
import { findCustomAgent } from '../fs/custom-agent-store.js'

/** 绑定项前缀（去掉通配末位 `*`）；非通配项返回 null。 */
function mcpWildcardPrefix(entry: string): string | null {
  return isMcpWildcard(entry) ? entry.slice(0, entry.length - 1) : null
}

/**
 * 绑定表 × 注册表求交集。`registered` 是本次运行真实注册的工具名（dsh tools.schemas()）。
 */
export function resolveAllowedTools(bindings: readonly string[], registered: readonly string[]): string[] {
  const available = new Set(registered)
  const allowed = new Set<string>()
  for (const entry of bindings) {
    const prefix = mcpWildcardPrefix(entry)
    if (prefix === null) {
      if (available.has(entry)) allowed.add(entry)
      continue
    }
    for (const name of available) {
      if (name.startsWith(prefix)) allowed.add(name)
    }
  }
  return [...allowed]
}

/**
 * 代理工具绑定表的原始条目（工作空间真源；文件缺失/损坏按各自读取契约回退出厂）。
 * 自定义代理的绑定取注册表记录内 tools（同一份「勾选清单」，与内置代理同形）；
 * 记录缺失即零工具（fail-closed）。
 */
export async function loadAgentToolBindings(inkmindDir: string, agentId: string): Promise<readonly string[]> {
  if (!agentIds().has(agentId)) {
    const custom = await findCustomAgent(inkmindDir, agentId)
    if (!custom) {
      console.warn('[tool-binding] 自定义代理记录缺失，按零工具处理:', agentId)
      return []
    }
    return [...custom.tools]
  }
  const bindings = await effectiveToolBindings(inkmindDir)
  return bindings[agentId] ?? []
}

/**
 * 会话装配入口：绑定表 × 注册表 → 最终可见工具名清单。
 * `registered` 为空（纯模型会话、核验会话尚未建工具运行时的窗口）时返回空数组，
 * 调用方按「无工具」处理而非放行全集。
 * `domain` 缺省表示不按作用域过滤（仅用于不关心会话域的查询面，如描述展示）。
 */
export async function resolveAgentAllowedTools(
  inkmindDir: string,
  agentId: string,
  registered: readonly string[],
  domain?: ToolDomain,
  projectKind?: 'novel' | 'screenplay' | null,
): Promise<string[]> {
  const allowed = resolveAllowedTools(await loadAgentToolBindings(inkmindDir, agentId), registered)
  return domain === undefined ? allowed : filterToolsForDomain(allowed, domain, projectKind)
}
