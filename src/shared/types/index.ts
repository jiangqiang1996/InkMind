// 01-workspace 类型定义
import type { AgentId, AgentPersonaConfig } from './agent.js'
import type { LockStatus } from './status.js'
import type { OutlineFormatKind } from '../app-constants.js'

export type { McpServerMode } from './mcp.js'
export type { ThemePalette, ThemeVariant } from './theme.js'
export type {
  ApprovalMode,
  ApprovalAskedPayload,
  ApprovalSettledPayload,
  ApprovalDecision,
} from './approval.js'
export type {
  SnipRect,
  SnipViewport,
  SnipSessionInfo,
  SnipConfirmRequest,
  SnipStartResult,
  SnipActionResult,
  PinStateResponse,
  PinMoveRequest,
} from './snip.js'

/** 小说导入态（置备 → 搬运 → 收口三步在一次导入会话内走完；状态只落在小说记录里，
 *  打开裁决只在主进程）：importing = 本次导入仍在途；unfinished = 导入未收口（可进入查看已落盘内容） */
export type NovelImportState = 'importing' | 'unfinished'

/** 作品类型：小说与剧本两套独立项目，创建时固化后不可互换 */
export type WorkTrack = 'novel' | 'screenplay'

export interface NovelItem {
  /** 不变式：id 恒等于目录名（basename(path)），随机生成、终身不变；name 仅展示、随时可改、允许重名 */
  id: string
  name: string
  path: string
  createdAt: string
  /** 上次进入作品工作空间的时刻（ISO 串）；从未打开过为 null */
  lastOpenedAt: string | null
  /** 小说项目为章节数（正文/*.txt），剧本项目为集数（剧本/*.script） */
  chapterCount: number
  /** 作品类型（创建时固化；旧记录按目录事实推导） */
  kind?: WorkTrack
  /** 跨类型转换来源（如剧本项目基于某本小说新建）：记录来源作品信息供展示与追溯 */
  derivedFrom?: { id: string; name: string; kind: WorkTrack }
  /** 「设计/封面设计」下最新一张封面图的文件名（无封面时缺省）；列表卡片据此决定是否取真封面 */
  coverFileName?: string
  /** 本作品作者名（封面文字渲染等消费）；空/缺省时回退全局默认作者名 */
  author?: string
  /** 导入态（缺省 = 非导入期） */
  importState?: NovelImportState
}

export interface CreateNovelRequest {
  /** 展示名称（可选：缺省落占位名 C().app.untitledNovelName，进入工作台后可改；允许重名） */
  name?: string
  /** 本作品作者名；留空使用全局默认作者名 */
  author?: string
  /** 作品类型（novel / screenplay；创建后不可更改） */
  kind?: WorkTrack
  /** 跨类型转换来源作品 ID（新建剧本可选已有小说；新建小说可选已有剧本）；源作品必要产物复制到 资料库/来源参考 */
  sourceNovelId?: string
}

export interface CreateNovelResponse {
  novel: NovelItem
}

/** 批量删除请求（单本删除 = 长度为 1 的 novelIds）：
 *  deleteFiles=false 仅移除列表记录，工作空间目录文件保留（可经扫描入口重新加入列表） */
export interface DeleteNovelsRequest {
  novelIds: string[]
  deleteFiles: boolean
}

/** 单本未删除的原因（批量里逐本隔离，删除不可回滚故不得静默吞掉失败项） */
interface DeleteNovelFailure {
  novelId: string
  reason: string
}

export interface DeleteNovelsResponse {
  deleted: string[]
  failed: DeleteNovelFailure[]
}

/** 工作空间扫描响应：本次收编（重新加入列表）的小说条目 */
export interface ScanNovelsResponse {
  adopted: NovelItem[]
}

/** 书籍信息更新请求（书名/作者名至少一项；author 空串=清除，回落全局默认作者名） */
export interface UpdateNovelMetaRequest {
  novelId: string
  name?: string
  author?: string
}

export interface UpdateNovelMetaResponse {
  novel: NovelItem
}

// 02-editor 文件树类型

/** 编辑区文件模式：txt=正文/纯文本编辑器、markdown=Markdown 编辑+预览、json=JSON 语言模式编辑器。
 *  单一裁决 shared/text-files.ts editorFileModeOf（目录树徽章/标签页/CodeMirror 语言三处共用） */
export type EditorFileMode = 'txt' | 'markdown' | 'json'
export interface FileTreeNodeData {
  type: 'file' | 'directory'
  name: string
  path: string
  children?: FileTreeNodeData[]
  expanded?: boolean
  /** 生效锁定状态（自身直接锁定或祖先目录锁定）：树图标与只读态读取 */
  status?: LockStatus | null
  /** 直接锁定标记：true = 该条目自身在锁台账里有 locked 记录（false/缺省 = 锁定来自祖先目录） */
  lockDirect?: boolean
  /** 字数（仅文本文件，采用通用中英文混合字数统计规范） */
  wordCount?: number
  /** 文件类型徽章标记：.txt→'txt'、.md/.markdown→'markdown'、.json/.jsonc/.mind/.tl→'json'，其余文件不设 */
  fileType?: EditorFileMode
  /** 大纲格式标记（.mind/.tl，JSON 存储）与角色关系图（.rel）：目录树图标与打开路由的映射真源
   *  （shared/outline-formats 与 shared/character-graph-format）；其余文件不设 */
  outlineKind?: OutlineFormatKind | 'characterGraph' | 'screenplay'
  /** 角色卡性别（仅 设计/角色设计 下带元数据块的 .md）：目录树据此显示性别色点；未写不设 */
  gender?: string
  /** 文本文件标记（文件节点）：true 可打开预览，false（二进制等非文本）仅展示不可打开 */
  text?: boolean
  /** 图片文件标记（文件节点）：true 时编辑区以图片预览打开（只读，不进文本缓冲） */
  image?: boolean
  /** 合成结构节点标记（树空白区右键的合成根 '.'）：readTree 不产出；菜单隐藏重命名/删除/复制条目 */
  virtual?: boolean
}

export interface EditorSelection {
  text: string
  startLine: number
  endLine: number
}

// 04-chat-window 消息类型
export type MessageRole = 'user' | 'assistant'

export interface ChatMessage {
  id: string
  role: MessageRole
  content: string
  timestamp: string
  /** 本轮耗时（毫秒，任务正常完成时写入；旧转录/进行中消息缺省） */
  durationMs?: number
  taskId?: string
  streamState: 'streaming' | 'done' | 'error'
  toolEvents?: ToolEventSummary[]
  reasoning?: ReasoningCard
  retryContext?: ChatRetryContext
  failureReason?: string
  fileChanges?: FileChangeSummary[]
  /** DeepSeek Harness subagent 编排产生的子会话卡片 */
  subSessions?: SubSessionCard[]
  /** 执行顺序时间线：渲染严格按事件到达顺序交错呈现（深度思考/正文/工具/子会话） */
  timeline?: ChatTimelineItem[]
  /** 模型输出达到单次长度上限被截断（经 DonePayload.truncated 布尔传递；finishReason 仅 stop/aborted，无 length 终态）：内容/文件写入可能不完整 */
  truncated?: boolean
  /** 本轮被用户中止（finishReason=aborted）：区别于失败的中性终态标记，气泡下方渲染「本轮已中止」提示 */
  aborted?: boolean
  /** 待送达态（仅 user 消息）：运行中发送的插话消息尚未被模型消费，消息下方渲染待插入徽标与调整入口 */
  pending?: { id: string; delivery: PendingDelivery }
  /** fork 锚点标识（仅 user 消息）：该消息所属任务/台账 id，供「回退 / 编辑重发 / 在新对话中分支」
   *  定位该消息之前的日志序号；与 taskId（助手消息的任务归属）分开，避免挑选消息的消费方把用户气泡误当助手消息 */
  forkTargetId?: string
  /** 该轮发送时的工作台活动文件（仅 user 消息）：重新生成/编辑重发时据此登记同一份写基线，
   *  不随「此刻恰好打开的文件」漂移（写前比较要求模型先观察到目标，漂移会让写入被拒） */
  sourcePath?: string
  /** 上下文压缩检查点卡片（官方 compaction/summary 投影；空正文的独立条目，随消息流按时间落位） */
  compaction?: CompactionCard
  /** 斜杠命令输入（user 消息）：命令芯片气泡（不加普通消息动作） */
  commandInput?: { name: string }
  /** 斜杠命令结果（assistant 消息）：GenericCommandCard 同款披露行（标题 + 摘要 + 可展开全文） */
  commandResult?: { name: string; ok: boolean }
}

/** 待送达消息的投递方式（与主进程投递语义一一对应）：
 *  steer=插话（下一个步骤边界送达，不打断当前生成）；queue=排队（当前轮收尾后逐条送达）；
 *  after=结束后发送（不进当前任务，等整个任务彻底收尾后作为独立下一轮继续，基于上一轮结果） */
export type PendingDelivery = 'steer' | 'queue' | 'after'

/** 排队区条目（渲染层延期消息汇总条的展示单位；不进入消息流，送达时物化为正式消息） */
export interface PendingQueueItem {
  id: string
  text: string
  createdAt: string
  /** 延期投递方式：queue=当前轮结束后排队送达（缺省）；after=整个任务结束后发送下一轮 */
  delivery?: 'queue' | 'after'
  /** 送达后重放消息的重试上下文（进入消息流时挂到 user/assistant 消息上） */
  retryContext: ChatRetryContext
}

/** 子会话执行卡片（编排过程可视化） */
export interface SubSessionCard {
  subTaskId: string
  /** 子会话的任务 id：子代理身份桥把 taskId 改写为 subagent:<id> */
  taskId: string
  agentId: string
  agentLabel?: string
  /** 嵌套委派深度（真源 SubSessionEventPayload.depth，建卡时透传；根会话直接子代理为 1，缺省按 1 展示） */
  depth?: number
  status: 'running' | 'done' | 'error'
  text: string
  /** 子代理深度思考（dsh-web ReasoningRow：折叠披露行） */
  reasoning?: ReasoningCard
  toolEvents?: ToolEventSummary[]
  error?: string
  /** 子会话内部执行顺序时间线（与主消息同范式；不含 'sub' 嵌套变体——
   *  生产端 message-stream 仅推 reasoning/tool/text，消费端 SubSessionView 也只渲染这三种，类型层保证穷尽） */
  timeline?: Exclude<ChatTimelineItem, { kind: 'sub' }>[]
}

/** 消息时间线条目：与执行流一一对应，渲染层按数组顺序呈现 */
export type ChatTimelineItem =
  | { kind: 'reasoning'; reasoning: ReasoningCard }
  | { kind: 'text'; text: string }
  | { kind: 'tool'; tool: ToolEventSummary }
  | { kind: 'sub'; sub: SubSessionCard }

export interface FileChangeSummary {
  versionId: string
  filePath: string
  lineChanges: number
  operation: 'replace' | 'append' | 'rollback'
  addedLines: number
  removedLines: number
  /** 回滚生成的新节点所撤销的原始版本。 */
  restoredFromVersionId?: string
  /** 产生该变更的任务（对话/工作流）；渲染层按此把写入徽章挂到对应消息 */
  taskId?: string
}

/**
 * 上下文压缩检查点（官方 dsh-compaction 的 compaction/summary 投影）：
 * 较早的一段历史被替换成一条摘要，近期对话原样保留。渲染层据此在消息流里留痕——
 * 官方事件只进日志、摘要以一条替换型 user/message 承载，宿主不消费就完全看不见。
 */
export interface CompactionCard {
  /** 本次压缩事务的稳定标识（同一事务的 start/summary/end 共用） */
  compactionId: string
  /** 被折叠（遮蔽）的表层节点数 */
  shadowedCount: number
  /** 被折叠内容的估算 token 数（官方 token-meter 定价） */
  shadowedTokens: number
  /** 写摘要的供应商与模型（官方 compaction/summary 的 provider/model 字段） */
  provider: string
  model: string
}

// 一致性检查结果条目（business.md §五 一致性检查结果定位跳转）

export interface ToolEventSummary {
  id: string
  /** 工具名：InkMind 实际注册的工具保留字面量补全（read/write 为 dsh-tools 注册名，'edit' 无任何注册来源已移除）；(string & {}) 允许扩展名而不塌缩联合类型 */
  tool: 'read' | 'write' | (string & {})
  phase: 'start' | 'end'
  paramsSummary?: string
  resultSummary?: string
  success?: boolean
  loading: boolean
}

export interface ReasoningCard {
  content: string
  loading: boolean
}

export interface ChatRetryContext {
  text: string
  agentId: string
  sessionId: string
  fileScope: FileScopeItem[]
  options?: {
    actionType?: SupportedActionType
    sourcePath?: string
    selectedText?: string
    selectionRange?: { startLine: number; endLine: number }
    /** 发送时的临时模型（忠实原轮：重试/重新生成沿用本轮模型，不跟随后来的切换） */
    modelId?: string
    /** 发送时的临时思考变体（忠实原轮：重试/重新生成沿用本轮变体，不跟随后来的切换） */
    thinkingLevel?: string
  }
}

export type ChatState = 'idle' | 'sending' | 'streaming' | 'done' | 'error' | 'aborted'
export type AiInteractionMode = 'chat' | 'assistant' | 'batch' | 'workflow'

/** 外部挂载跳过原因（workspace.pickExternalFiles 响应与 FileScopeItem.skipReason 同源） */
export type ExternalSkipReason = 'depth_exceed' | 'count_exceed' | 'size_exceed' | 'unsupported_type' | 'unreadable'

export interface FileScopeItem {
  path: string
  source: 'workspace' | 'external'
  /** 挂载单位：文件（内容随上下文注入）或文件夹（只给目录，子树按需读取） */
  kind: 'file' | 'directory'
  label: string
  size?: number
  skipped?: boolean
  skipReason?: ExternalSkipReason
}

// 05-floating-assist 类型（选区快捷动作的动作类型；浮窗消息走 ChatMessage，无独立契约）
export type SupportedActionType = 'rewrite' | 'analyze' | 'generate' | 'check'

// ── 用户消息动作与文件影响面板（工作台对话 + 全局助手双宿主共用同一形状）──

/** 用户消息动作：就地丢弃族（回退/编辑/重新生成）+ 分支 */
export type UserMessageActionKind = 'rewind' | 'edit' | 'regenerate' | 'branch'

/** 被丢弃范围内的一条版本化写入（执行序 = 逆时间：最新在前、同消息内逆序） */
export interface DiscardedFileEntry {
  versionId: string
  filePath: string
  addedLines: number
  removedLines: number
}

/** 文件影响计划：entries = 回滚执行序，files = 面板展示聚合（首次出现序） */
export interface DiscardedFilesPlan {
  messageCount: number
  entries: DiscardedFileEntry[]
  files: Array<{ path: string; added: number; removed: number }>
}

/** 挂起中的文件影响面板（非空即对话框独占） */
export interface PendingImpact {
  kind: UserMessageActionKind
  message: ChatMessage
  text?: string
  plan: DiscardedFilesPlan
}

// 07-settings 类型
export interface Provider {
  id: string
  name: string
  baseUrl: string
  hasApiKey: boolean
  api?: string
  /** 官方目录供应商（pi-ai 内置目录路由）：端点/协议/模型由目录实时提供 */
  catalog?: boolean
  /** 目录声明 Key 可留空（云凭据链/ADC；未填 Key 时卡片显示「免 Key」而非「未配置」） */
  keyOptional?: boolean
  /** 目录供应商附加环境值（如 CLOUDFLARE_ACCOUNT_ID；非密钥） */
  env?: Record<string, string>
  headers?: Record<string, string>
  compat?: Record<string, unknown>
  modelOverrides?: Record<string, Record<string, unknown>>
  /** 供应商停用开关（models.json enabled 字段；缺省启用） */
  enabled?: boolean
}

export interface ProviderFormData {
  id?: string
  /** 编辑场景下该供应商是否已配置 API Key（真实状态，非由 id 推断） */
  hasApiKey?: boolean
  name: string
  apiKey: string
  baseUrl: string
  api?: string
  /** 官方目录供应商（新建时由目录选择器置位；保存后不可变） */
  catalog?: boolean
  /** 目录供应商附加环境值 */
  env?: Record<string, string>
  headers?: Record<string, string>
  compat?: Record<string, unknown>
  modelOverrides?: Record<string, Record<string, unknown>>
}

/** 官方目录供应商选项（设置页选择器数据源；main 侧按 pi-ai 内置目录实时合成） */
export interface CatalogProviderOption {
  id: string
  name: string
  /** 目录官方端点：表单占位符展示，用户留空即继承该地址 */
  baseUrl?: string
  modelCount: number
  /** 目录声明 apiKey 认证（可填 Key） */
  keySupported: boolean
  /** 目录声明 OAuth 登录流 */
  oauthSupported: boolean
  /** Key 可留空（云凭据链/ADC 等） */
  keyOptional: boolean
  /** 必须自定义端点（如 Azure） */
  requiresBaseUrl: boolean
  /** 附加环境字段（名称 → 标签） */
  envFields: Array<{ name: string; label: string; placeholder?: string }>
  /** Key 获取入口 */
  helpUrl?: string
  /** 该供应商是否已在 models.json 配置 */
  configured: boolean
}

export interface Model {
  id: string
  providerId: string
  providerName?: string
  label: string
  name?: string
  /** 模型级线协议覆盖（MODEL_LIST 下发显式值、缺席=继承供应商；MODEL_SAVE 白名单校验，主进程挂载拆分消费） */
  api?: string
  baseUrl?: string
  /** pi-ai 官方结构：思考档位 → wire 拼写（仅 off 允许 null）。**能力声明**（该模型支持哪些档），
   *  由目录派生（只读模型）或用户声明（自建模型）；变体**选择**在模型绑定
   *（AgentModelBinding.thinkingLevel）与对话输入区，供应商页只按本字段只读展示 */
  reasoningEfforts?: Record<string, string | null>
  /** 模型级容量（token 数）：随 modelSave 持久化进 models.json 条目，由 dsh-runtime toProfile
   *  直接消费——provider.modelOverrides 的同名覆盖优先，两者均缺省时走 pi-ai catalog/路由默认继承
   *  （自定义路由的默认输出上限由 settings.modelDiscovery.defaultMaxTokens 收口） */
  contextWindow?: number
  maxTokens?: number
  compat?: Record<string, unknown>
  /** 目录合成模型（只读：不可编辑/删除/加模型；变体标签只读展示——
   *  选择在模型绑定页与对话输入区；绑定可用） */
  readonly?: boolean
  /** 设置页「测试连接」结果（主进程内存态，仅本次运行期；不落 models.json） */
  testStatus?: 'passed' | 'failed'
  /** 测试失败原因（testStatus='failed' 时存在） */
  testReason?: string
}

export interface ProviderModelTree {
  providerId: string
  providerName: string
  models: Model[]
}

export interface AgentModelBinding {
  agentId: AgentId
  agentName: string
  modelId: string | null
  /** 该代理**自选模型**的思考变体（pi-ai 档位 id / 'off'；缺省=跟随目录默认档）：
   *  仅在该代理自选模型时有意义；未自选模型时沿用默认模型的变体（defaultThinkingLevel）。
   *  会话级临时变体不落此处，取值真值表见 @shared/model-thinking */
  thinkingLevel?: string
  /** 该代理的采样温度（0~2；缺省/undefined = 不注入）：
   *  与思考变体并列且解耦——不随 modelId 的取值/清空变化。
   *  合法性真源 @shared/model-temperature normalizeAgentTemperature */
  temperature?: number
}

/** 代理配置读取响应（工作空间 .inkmind/agent-presets.yml，官方 dsh 组合条目形态；
 *  全部内置代理含 general 同文件；persona 结构见 @shared/types/agent AgentPersonaConfig） */
export interface AgentPresetsGetResponse {
  /** 全局基础提示词（部署级 personaSuffix，不立身份：身份由各代理 persona 的 prefix 承载） */
  base: string
  /** 代理 ID → persona 配置（含 general） */
  agents: Record<string, AgentPersonaConfig>
  /** 提示词长度上限（defaults/constants.json promptMaxLength）：与 main 侧保存校验同源，UI maxlength 据此渲染 */
  promptMaxLength: number
}

export interface AgentPresetsSaveRequest {
  base?: string
  agents?: Record<string, Partial<AgentPersonaConfig>>
}

/** 工作空间级设置读取响应（工作空间根 AGENTS.md + .inkmind/settings.yaml inkmind-mcp 段） */
export interface GlobalSettingsGetResponse {
  /** 代理指令（工作空间根 AGENTS.md）；未设置为空串 */
  instructions: string
  /** MCP 服务器配置原文（工作空间 .inkmind/settings.yaml inkmind-mcp 段序列化）；未设置为空串 */
  mcp: string
  /** 代理指令文件绝对路径（展示用） */
  instructionsPath: string
  /** MCP 配置文件绝对路径（展示用） */
  mcpPath: string
}

/** 全局设置保存请求：instructions/mcp 均可选，仅提交需要保存的字段 */
export interface GlobalSettingsSaveRequest {
  instructions?: string
  mcp?: string
}

/** 渲染层配置变更广播载荷：设置窗口保存选区快捷操作/代理建议/技能绑定/模型绑定/字号/自定义代理后，
 *  主进程广播给全部窗口（kind 指明变更域，接收方按需重新加载对应 store）。
 *  modelList = 模型清单发生变化。 */
export interface RendererConfigChangedPayload {
  kind: 'selectionActions' | 'agentSuggestions' | 'skillBindings' | 'modelBindings' | 'fontSizes' | 'customAgents' | 'modelList' | 'approvalMode' | 'author' | 'writingParams'
}

