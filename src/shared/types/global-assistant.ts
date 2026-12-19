// 全局助手（列表页对话窗）契约类型：确认卡、对话请求与响应形状。
// 频道名/草稿目录/白名单等取值真源 defaults/constants.json globalAssistant 段；本文件只定义形状。
import type { AgentId } from './agent.js'
import type { PendingDelivery, WorkTrack } from './index.js'
import type { PipelineAuthoringConfig } from './pipeline.js'

/** 确认卡类型（全局变更族：建书/建剧本 / 设置段 / MCP / 技能 / 工具权限 / 恢复出厂 / 建流水线 / 跑流水线 /
 *  单键设置 / 自定义代理增删改 / 插件装卸；模型经全局工具创建，用户确认后主进程执行） */
export type GlobalActionKind =
  | 'createNovel'
  | 'createScreenplay'
  | 'updateSettings'
  | 'updateMcp'
  | 'manageSkills'
  | 'updateToolBindings'
  | 'factoryReset'
  | 'createPipeline'
  | 'runPipeline'
  | 'setSetting'
  | 'saveCustomAgent'
  | 'deleteCustomAgent'
  | 'installPlugin'
  | 'removePlugin'
  | 'rollbackVersion'

export type GlobalActionStatus = 'pending' | 'executing' | 'executed' | 'failed' | 'discarded'

/** 终态判定的单一来源：executed/failed/discarded 三态不再接受任何操作，卡片降级为回看形态。
 *  渲染层（GlobalActionCard 折叠）、store（pendingActions 过滤、终态不回退守卫）共用本函数，
 *  此前两处各写一份内联字面量集合，新增终态会漏改其一。 */
export function isTerminalActionStatus(status: GlobalActionStatus): boolean {
  return status === 'executed' || status === 'failed' || status === 'discarded'
}

/** create_novel / create_screenplay 工具参数：name 可缺省（落占位名，进入工作台后可改）；drafts 为草稿文件 → 新项目相对路径的映射（可空 = 只建空项目）；
 *  kind 指定新建项目类型（缺省 novel；create_screenplay 恒为 screenplay）；sourceNovelId 为跨类型参考来源作品
 *  （仅允许小说与剧本互为来源：新建剧本可基于已有小说，新建小说可基于已有剧本；源项目只读不修改，必要产物复制到
 *  新项目 资料库/来源小说 或 资料库/来源剧本）；
 *  initialTask 可选：建项目后在全局助手内直接完成后置任务（写大纲/试读章节等），完成后告知项目名、用户手动进入 */
export interface CreateNovelActionParams {
  name?: string
  /** 作者名（可选；缺省回落全局默认作者名） */
  author?: string
  /** 项目类型（缺省按确认卡种类推断：createNovel=novel，createScreenplay=screenplay） */
  kind?: WorkTrack
  /** 跨类型参考来源作品 ID（新建剧本可基于已有小说，新建小说可基于已有剧本）；源作品只读 */
  sourceNovelId?: string
  /** 建项目时选用的出厂模板 id（唯一作用=快速初始化流水线的区块树；缺省=空白骨架） */
  templateId?: string
  drafts: Array<{ draftName: string; fileName: string; targetPath: string }>
  /** 建项目后直做的后置任务（缺省 = 只建空项目）；agentId 须为对应类型作品域代理（小说域 / 剧本域），task 为具体写作要求 */
  initialTask?: { agentId: string; task: string; skillIds?: string[] }
}

/** update_app_settings 工具参数：patch 为「点路径 → 值」（顶级键不得命中保护清单） */
export interface UpdateSettingsActionParams {
  patch: Record<string, unknown>
}

/** update_mcp_config 工具参数：MCP 服务器配置 JSON 全文（执行前经设置页同款校验） */
export interface UpdateMcpActionParams {
  content: string
}

type ManageSkillsOperation = 'install' | 'uninstall' | 'bind' | 'create'

/**
 * update_tool_bindings 工具参数：某代理的工具可见清单（全量替换语义）。
 *
 * 工具绑定表是工具能力的唯一真源：清单外的工具对代理完全不可见（不出目录、不可调用）。
 * 空数组 = 该代理零工具（fail-closed），不是「恢复出厂」。
 */
export interface UpdateToolBindingsActionParams {
  /** 目标代理 ID（内置代理 id 或自定义代理 id） */
  agentId: string
  /** 工具 id 清单（全量替换；未列入者对该代理不可见） */
  toolNames: string[]
}

/**
 * factory_reset 工具参数：恢复出厂设置无需入参。
 *
 * 口径固定（与设置页「恢复出厂设置」同一实现）：清工作空间自定义设置 + 出厂重种子，
 * 保留全部小说产物。
 */
type FactoryResetActionParams = Record<string, never>

/**
 * create_pipeline 工具参数：在目标小说里新建流水线定义（区块树）。
 *
 * blocks 形态 = PipelineBlock[]（task/loop/group 嵌套）；空数组是合法的「还没编排」中间态。
 * 任务级快捷形态由工具层转换（tasks → 扁平任务区块树），落盘形态一律是区块树。
 */
export interface CreatePipelineActionParams {
  /** 目标小说 ID */
  novelId: string
  name: string
  description?: string
  /** 区块树（JSON 文本或已解析数组；执行时刻经 definition-store 校验） */
  blocks: unknown
  /** 持续创作配置（执行时刻结合区块树经同一校验器归一） */
  authoring?: PipelineAuthoringConfig
}

/**
 * run_pipeline 工具参数：启动某本小说的流水线运行（无人值守，产物直写 + 版本快照）。
 */
export interface RunPipelineActionParams {
  /** 目标小说 ID */
  novelId: string
  pipelineId: string
  /** 运行输入（补充构想/要求） */
  input?: string
  /** 范围数量：前 N 项 / 后 N 项 / 第 M–N 项的项数 */
  limit?: number
  /** 范围起点：第 M 项起（1 基；只给 from 不给 limit 时 = 后 N 项） */
  from?: number
  /** 范围覆盖：仅缺失 / 全部 */
  only?: 'all' | 'missing' | 'unsatisfied'
}

/**
 * set_setting 工具参数：按「分段 + 键」写工作空间 settings.yaml（整段替换）。
 * 分段白名单与对外 MCP 的 set_setting 同口径（writing / websearch / builtin-tools / mcp）。
 */
export interface SetSettingActionParams {
  namespace: 'writing' | 'websearch' | 'builtin-tools' | 'mcp'
  section: Record<string, unknown>
}

/** save_custom_agent 工具参数：创建或更新自定义代理 */
export interface SaveCustomAgentActionParams {
  id: string
  name: string
  description?: string
  instructions: string
  tools?: string[]
  skills?: string[]
  scope?: 'list' | 'novel' | 'both'
  /** 更新既有代理时指定其原 ID（不填 = 新建） */
  originalId?: string
}

/** delete_custom_agent 工具参数：删除自定义代理 */
export interface DeleteCustomAgentActionParams {
  id: string
}

/** install_plugin 工具参数：安装 dsh 插件（标准 npm 包形态逐文件写入插件目录） */
export interface InstallPluginActionParams {
  name: string
  files: Array<{ path: string; content: string }>
}

/** remove_plugin 工具参数：移除 dsh 插件 */
export interface RemovePluginActionParams {
  name: string
}

/** rollback_version 工具参数：把某文件回滚到指定版本（确认后执行同一能力执行体） */
export interface RollbackVersionActionParams {
  novelId: string
  versionId: string
  /** 回滚后的内容（缺省取该版本内容） */
  content?: string
}

/** 对话创建技能的附加文件（多文件技能包：references/、scripts/ 等） */
export interface ManageSkillsCreateFile {
  /** 技能包内相对路径（posix；不允许绝对路径、上溯与保留文件 SKILL.md / skill.json） */
  path: string
  /** 文件全文（UTF-8 文本） */
  content: string
}

/** manage_skills 工具参数：install 需 sourceDir（已挂载路径）；uninstall 需 skillId；
 *  bind 需 agentId+skillIds；create 需 id+content（正文不含 frontmatter），可选 name/description、
 *  files（多文件结构：references/、scripts/ 等一起落盘）与 bindAgentIds
 *  （创建后直接把新技能绑定给这些代理，一次对话完成「建技能 + 绑定」） */
export interface ManageSkillsActionParams {
  operation: ManageSkillsOperation
  sourceDir?: string
  /**
   * install 专用：建卡时的会话 id。
   *
   * 执行期必须按它重跑一次挂载授权复核（`isMountedDir`）——建卡到用户确认之间存在时间窗，
   * 期间挂载登记可被丢弃/关闭窗口清空、目录也可被换成符号链接或 junction。
   * 只复核一次就等于把授权判定留给过去某个时刻的状态（TOCTOU）。
   */
  sessionId?: string
  skillId?: string
  agentId?: AgentId
  skillIds?: string[]
  /** create：技能 ID（kebab-case） */
  id?: string
  /** create：展示名（缺省回落 id） */
  name?: string
  /** create：技能描述（写进 frontmatter，代理据此判断何时加载） */
  description?: string
  /** create：SKILL.md 正文（不含 frontmatter） */
  content?: string
  /** create：技能包内附加文件（多文件结构；SKILL.md 与 skill.json 由宿主生成） */
  files?: ManageSkillsCreateFile[]
  /** create：创建后要绑定的代理 ID 列表（逐个并入各自现有绑定，不清空既有项） */
  bindAgentIds?: AgentId[]
}

export type GlobalActionParams =
  | CreateNovelActionParams
  | UpdateSettingsActionParams
  | UpdateMcpActionParams
  | ManageSkillsActionParams
  | UpdateToolBindingsActionParams
  | FactoryResetActionParams
  | CreatePipelineActionParams
  | RunPipelineActionParams
  | SetSettingActionParams
  | SaveCustomAgentActionParams
  | DeleteCustomAgentActionParams
  | InstallPluginActionParams
  | RemovePluginActionParams
  | RollbackVersionActionParams
/** 确认卡（GLOBAL_ACTION_LIST / CHANGED 推送 / CONFIRM 响应共用载荷） */
export interface GlobalActionCard {
  id: string
  kind: GlobalActionKind
  /** 卡片标题（globalAssistant.confirmCardLabels 取值） */
  label: string
  status: GlobalActionStatus
  params: GlobalActionParams
  /** 人可读预览行（settings 为「键路径：当前值 → 新值」，mcp 为配置全文首段等） */
  preview: string[]
  createdAt: string
  settledAt?: string
  result?: { ok: boolean; message: string; novelId?: string }
}

/** 全局助手对话请求（GLOBAL_CHAT）：文件范围仅支持外部绝对路径（入口 fail-closed） */
export interface GlobalChatRequest {
  agentId?: string
  text: string
  sessionId?: string
  userContextFiles?: string[]
  /** 本轮临时模型（'provider:model' 完整引用）：缺省走生效绑定逻辑，会话键不变跨模型续聊 */
  modelId?: string
  /** 本轮临时思考变体（pi-ai 档位 id / 'off' / 'auto'）：优先级高于绑定级与目录默认档，不落盘 */
  thinkingLevel?: string
  /** 运行中发送的投递方式：缺省插话（steer），排队（queue）显式传入 */
  delivery?: PendingDelivery
  /** 跨代理上下文接力（与小说窗 agent:chat 同口径）：本会话切过代理时首轮携带上轮文字稿 */
  handoff?: { fromAgentId: string; text: string }
}

export interface GlobalActionConfirmRequest {
  actionId: string
}

/** 确认响应：执行器已异步启动，返回 executing 态卡片；终态经 GLOBAL_ACTION_CHANGED 推送送达 */
export interface GlobalActionConfirmResponse {
  action: GlobalActionCard
}

/** 导入外部小说请求（GLOBAL_IMPORT_START，弹窗「确定导入」入口）：
 *  主进程登记来源导入授权（键 = sessionId ?? `agent:<agentId>`，与随后的对话轮同键），
 *  等价指令由渲染层经标准对话入口发出（用户气泡、转录落盘、插话/排队复用同一条路径）。 */
export interface GlobalImportStartRequest {
  sources: string[]
  /** 发起对话的代理（缺省 = 全局助手出厂代理） */
  agentId?: string
  /** 当前对话会话键（缺省回落 `agent:<agentId>`）：授权登记与对话轮必须同键 */
  sessionId?: string
}

/** 导入请求回执：来源授权已登记，指令由调用方随后经 GLOBAL_CHAT 发出 */
export interface GlobalImportStartResponse {
  started: boolean
}

export interface GlobalActionListResponse {
  actions: GlobalActionCard[]
}

export interface GlobalActionDiscardResponse {
  discarded: boolean
}
