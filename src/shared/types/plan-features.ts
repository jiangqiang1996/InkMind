// 内置服务、写作参数、自定义代理与工具绑定共享类型（纯类型，无 Electron 依赖；preload/渲染层/主进程共用）
import type { AgentScope } from './agent.js'
import type { McpServerMode } from './mcp.js'

// ── 内置工具（降得快 / 朱雀检测；settings:builtin-tools:get/save）──
/** 单个内置工具的状态（降得快 / 朱雀检测）：开关意图 + 密钥是否已配置 + 模型侧工具名 */
export interface BuiltinToolStatus {
  id: string
  /** 模型侧工具名（官方注册表直注，无 mcp__ 前缀） */
  toolName: string
  name: string
  description: string
  /** 开关意图（出厂缺省开启；关闭即整体下线） */
  enabled: boolean
  /** API Key 是否已配置（密钥内容永不回传渲染层） */
  hasKey: boolean
}

/** save 请求：三态载荷（只改开关 / 只改密钥 / 两者同改）；apiKey 空串 = 清除 */
export interface BuiltinToolsSaveRequest {
  id: string
  enabled?: boolean
  apiKey?: string
}

// ── 写作参数（settings:writing:get/save）──

/** 剧本/短剧三区间（规范形态「下限-上限」） */
export interface ScreenplayRangeParams {
  seconds: string
  words: string
  scenes: string
}

/** get/save 响应：章节字数区间 + 剧本/短剧三区间 */
export interface WritingParamsResponse {
  chapterWords: string
  screenplay: ScreenplayRangeParams
}

/** 三区间的一端（非负整数、下限小于上限） */
export interface RangePair {
  min: number
  max: number
}

/** save 请求：章节区间两端；screenplay 缺省 = 不改剧本参数 */
export interface WritingParamsSaveRequest {
  min: number
  max: number
  screenplay?: {
    seconds: RangePair
    words: RangePair
    scenes: RangePair
  }
}

// ── 上下文压缩摘要模型（settings:compaction:get/save）──

/** get/save 响应：摘要目标（空对 = 跟随最近一次路由请求的模型，官方默认） */
export interface CompactionSettingsResponse {
  provider: string
  model: string
}

/** save 请求：summary 目标对（两项要么同时为空，要么同时非空；官方 summarization 配对语义） */
export interface CompactionSettingsSaveRequest {
  provider: string
  model: string
}

// ── 自定义代理（settings:customagent:list/save/delete）──

/** 自定义代理持久化条目（custom-agents.json agents[] 的写入形态，plan §3 推荐格式） */
export interface CustomAgentRecord {
  id: string
  name: string
  description: string
  instructions: string
  /** 出厂绑定工具名（注册表自由名，MCP 工具可用整台通配 mcp__<server>__*） */
  tools: string[]
  skills: string[]
  model: { id: string | null }
  /** 该代理的采样温度（0~2；缺省 = 不向该代理的任何请求注入 temperature）。
   *  与思考变体是并列的第二维度——不随 model.id 变化，换模型/清空绑定都不清除它。
   *  取值合法性真源 @shared/model-temperature normalizeAgentTemperature */
  temperature?: number
  /** 作用域（缺省 'novel'）：list=仅列表页全局助手，novel=仅小说工作台，both=两侧均可 */
  scope?: AgentScope
  metadata: { createdAt: string; updatedAt: string }
}

/** 设置界面草稿（save 请求）：originalId 存在表示重命名既有代理 */
export interface CustomAgentDraft {
  id: string
  name: string
  description?: string
  instructions: string
  tools?: string[]
  skills?: string[]
  modelId?: string | null
  /** 采样温度（缺省/undefined = 不注入）：取值域与合法性见 @shared/model-temperature */
  temperature?: number
  scope?: AgentScope
}

export interface CustomAgentListResponse {
  success: boolean
  agents: CustomAgentRecord[]
  reason?: string
}

export interface CustomAgentSaveResponse {
  success: boolean
  agent?: CustomAgentRecord
  reason?: string
}

export interface CustomAgentDeleteResponse {
  success: boolean
  reason?: string
}

// ── 工具绑定（settings:toolbindings:get/save；内置代理出厂清单 = defaults/agents/tool-bindings.json）──

/** 单个工具的目录元信息（工具全集来自本次运行注册表，渲染层只读展示） */
export interface ToolBindingToolRow {
  /** 工具名（注册表自由名；MCP 工具为 mcp__<服务器>__<工具>） */
  name: string
  /** 界面展示名（内置工具有中文标签，第三方工具回落工具名本身） */
  label: string
  /** 分组 id（真源 constants.agents.groupOf 推导，渲染层经 groups 取中文组名） */
  group: string
  /** 工具说明（注册表 description） */
  description: string
  /** 是否 MCP 工具 */
  mcp: boolean
  /** 匹配到的 MCP 服务器名（非 MCP 工具为 undefined） */
  mcpServer?: string
}

/** MCP 服务器目录行：绑定表按整台服务器通配勾选（工具清单随外部进程版本漂移） */
export interface ToolBindingMcpRow {
  /** 服务器名（配置清单 inkmind-mcp 段） */
  name: string
  /** 通配绑定项（面板整台勾选写入的就是它） */
  wildcard: string
  /** 本次运行已注册的工具名（服务器未连通时为空数组） */
  tools: string[]
  /** 本次运行是否已挂载（false 时勾选仍可保存，运行期工具集为空即不可见） */
  connected: boolean
}

/** 单个内置代理的工具绑定行 */
export interface ToolBindingAgentRow {
  agentId: string
  agentName: string
  /** 出厂绑定清单（捆绑 tool-bindings.json 的原始条目，含通配；不可变基线） */
  factoryBindings: string[]
  /** 生效勾选清单（出厂清单 ∩ 用户勾选，缺省 = 出厂清单） */
  bindings: string[]
  /** 与本次运行注册表求交后的最终可见工具名（绑定表 × 注册表，无豁免旁路） */
  allowedTools: string[] | null
}

/** get 响应：工具目录 + MCP 服务器目录 + 内置代理绑定 */
export interface ToolBindingsResponse {
  tools: ToolBindingToolRow[]
  mcpServers: ToolBindingMcpRow[]
  /** 分组 id → 中文组名（真源 constants.agents.toolGroups） */
  groups: Record<string, string>
  /** 列表页专用分组 id（真源 constants.agents.listOnlyToolGroups）：小说域代理整组不可绑定 */
  listOnlyGroups: string[]
  bindingNote: string
  bindingNoteShell: string
  bindingNoteListOnly: string
  agents: ToolBindingAgentRow[]
}

/** save 请求：按代理整表覆盖勾选清单（未提交的代理保持现值） */
export interface ToolBindingsSaveRequest {
  rows: Array<{ agentId: string; bindings: string[] }>
}

// ── 对外 MCP 服务（settings:mcp-server 三频道）──

/** 对外 MCP 服务运行状态（令牌明文仅设置面板可见；MCP 请求侧只做比对） */
export interface McpServerStatus {
  /** 用户选择的启停意图（工作空间 settings.yaml 的权威真源，出厂缺省关闭）。
   *  与 running 分开：意图为真但端口没起来时，开关仍显示开启并由 error 说明实况 */
  enabled: boolean
  /** 运行模式（同一端口同一端点；external = 外部驱动、无内置模型） */
  mode: McpServerMode
  /** 是否要求接入令牌（工作空间 settings.yaml；出厂缺省 true = 保留身份认证，
   *  false = 免认证模式：外部客户端无需 Bearer 令牌即可调用） */
  requireAuth: boolean
  /** 是否正在监听 */
  running: boolean
  /** 生效端口（未监听时为配置端口） */
  port: number
  /** 服务地址（外部 AI 软件的 MCP 客户端填入该 URL） */
  endpoint: string
  /** 接入令牌（Bearer） */
  token: string
  /** 监听失败原因（空 = 无失败） */
  error: string
  /** 启停/轮换回执 */
  success?: boolean
}
