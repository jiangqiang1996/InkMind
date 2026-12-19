// 应用常量契约（AppConstants）：defaults/constants.json 的类型真源。
// 全仓一切业务常量（数值阈值/字符串/清单/正则源/文案）都定义在内置配置文件里，
// 工作空间 .inkmind/constants.json 可整体或部分覆盖；删除工作空间副本即恢复内置值。
// 本文件只声明形状，禁止出现任何常量取值；取值唯一来源是 defaults/constants.json。
//
// 引导锚点（INKMIND_DIR/DEFAULTS_DIR_NAME/CONSTANTS_FILE/GET_CONSTANTS_CHANNEL）在
// shared/protocol.ts：定位并载入本配置所需的四个值无法存放在它要定位的文件里（自举循环）。
import type { AgentId, AgentScope } from './types/agent.js'
import type { McpServerMode } from './types/mcp.js'
import type { CatalogNode } from './catalog-types.js'
import type { ToolVariableSpec } from './types/plan-features.js'

/** 正则源（pattern 为 RegExp 源文本，flags 缺省空串）：载入时 new RegExp 编译并校验 */
export interface RegexSpec {
  pattern: string
  flags?: string
}

interface VersionHistoryConfig {
  author: { name: string; email: string }
  pageSize: number
  maxPageSize: number
}

interface SkillScriptConfig {
  timeoutMs: number
  maxOutputBytes: number
}

/** 内置工具条目（降得快 / 朱雀检测）：宿主自实现的官方工具，不是 MCP 服务器。
 *  与工作空间级工具（save_draft / inspect_body…）同点位注册到官方 dsh-tools 注册表，
 *  可见性由代理工具绑定清单裁决，可用性另受「开关意图 × 密钥已配置」控制。 */
interface BuiltinToolConfig {
  id: string
  /** 模型侧工具名（官方注册表直注，无 mcp__ 前缀） */
  toolName: string
  /** 界面展示名 */
  displayName: string
  /** 面板说明（一句话） */
  description: string
  /** 运行时配置（endpoint/阈值等；真源 defaults/constants.json，可被工作空间覆盖层调） */
  runtime: Record<string, unknown>
  /** 密钥输入框标签 */
  keyLabel: string
  /** 密钥输入框占位 */
  keyPlaceholder: string
  /** false = 无密钥工具，注册不要求密钥 */
  requiresKey?: boolean
  /** true = 仅配置项（写作参数区间），不注册为模型工具 */
  configOnly?: boolean
  /** true = 常驻工具，开关只读 */
  alwaysEnabled?: boolean
  /** 可配置变量声明（写作参数工具用） */
  variables?: ToolVariableSpec[]
}

/** 内置工具段（降得快 / 朱雀检测；真源 defaults/constants.json builtinTools 段） */
interface BuiltinToolsConfig {
  /** settings.yaml 分节键（开关意图；密钥走 local/auth.json 加密存储） */
  settingsNamespace: string
  /** settings.yaml 通用工具变量分节键（writing_params 走 inkmind-writing 兼容存量） */
  variablesNamespace: string
  /** auth.json 中密钥条目名前缀（keyRefPrefix + id） */
  keyRefPrefix: string
  /** 出厂缺省开关（true = 装好填密钥即可用） */
  defaultEnabled: boolean
  tools: BuiltinToolConfig[]
  ui: Record<string, string>
}

/** 技能目录浏览段（设置页目录树 + 只读编辑器的体量闸门） */
interface SkillBrowserConfig {
  /** 单文件只读预览的字节上限 */
  maxFileBytes: number
  /** 单棵技能树的条目上限（超出即停止展开） */
  maxTreeEntries: number
  /** 目录树展开深度上限 */
  maxDepth: number
}

/** 对话创建技能段（manage_skills create 的体量闸门） */
interface SkillCreateConfig {
  /** SKILL.md 正文字符上限 */
  maxContentChars: number
  /** 附加文件数量上限（SKILL.md 与 skill.json 由宿主生成，不计入） */
  maxFiles: number
  /** 单个附加文件字符上限 */
  maxFileChars: number
  /** 附加文件合计字符上限（防止一次对话把技能目录写成大仓库） */
  maxTotalChars: number
  /** 新建技能的初始版本号 */
  defaultVersion: string
}

/** 技能可见性段（技能管理面板文案单源；装法/停用/密钥补齐/冲突提示/空态） */
interface SkillsUiConfig {
  ui: Record<string, string>
  /** 目录树与只读编辑器的体量闸门（真源 skills.browser） */
  browser: SkillBrowserConfig
  /** 对话创建技能段（真源 skills.create） */
  create: SkillCreateConfig
}

/** 托盘段（最小化到托盘；真源 defaults/constants.json tray）：
 *  用户意图段名 + 出厂缺省 + 设置面板与托盘菜单文案 */
interface TrayConfig {
  /** settings.yaml namespace（用户意图段） */
  settingsNamespace: string
  /** 出厂缺省：关闭（关窗即退出的既有行为保持不变） */
  defaultEnabled: boolean
  /** 设置面板与托盘菜单文案（真源 tray.ui） */
  ui: {
    closeToTrayLabel: string
    closeToTrayHint: string
    loadFailed: string
    saveFailed: string
    saved: string
    menuShow: string
    menuQuit: string
  }
}

/** 工作空间配置目录监听段（技能/代理矩阵热更新；真源 defaults/constants.json workspaceWatch 段） */
interface WorkspaceWatchConfig {
  /** 总开关（false = 不监听，配置改动需重启或重新打开面板生效） */
  enabled: boolean
  /** 去抖窗口（毫秒）：编辑器保存常触发成串事件，合并后才失效缓存与广播 */
  debounceMs: number
}

/** 命令行段（ink-mind CLI 的交互式 shell 文案；真源 defaults/constants.json cli 段） */
interface CliConfig {
  /** 交互式 shell 提示符 */
  prompt: string
  /** 交互式 shell 开场白 */
  replBanner: string
  /** 交互式 shell 退出语 */
  replExit: string
  /** 流水线暂停提示（第一次 Ctrl+C） */
  pipelinePausing: string
  /** 流水线中止提示（第二次 Ctrl+C） */
  pipelineAborting: string
}

interface AgentInstructionsConfig {
  maxBytes: number
  maxSourceBytes: number
}

interface McpConfig {
  /** 服务器名归一空结果的回退 namespace */
  fallbackNamespace: string
  /** serverName 归一后的 namespace 截断上限（外部契约：dsh-mcp-client 要求 [A-Za-z0-9_-]{1,32}） */
  namespaceMaxLength: number
  callTimeoutMs: number
  shutdownTimeoutMs: number
  /** mcp 配置在 dsh-settings 中的 namespace 名（settings.yaml 用户分节键） */
  settingsNamespace: string
  /** 官方客户端自动重连：每次中断内连续失败尝试次数上限 */
  reconnectMaxAttempts: number
  /** 官方客户端自动重连：首次重连延迟（逐次翻倍） */
  reconnectInitialDelayMs: number
  /** 官方客户端自动重连：退避上限 */
  reconnectMaxDelayMs: number
  /** 官方 dsh-mcp-client 直注工具的命名前缀（mcp__服务器__工具；可见性门控按前缀判定） */
  toolNamePrefix: string
}

/** dsh 官方插件栈装配段（引导期 mount 配置的唯一常量真源） */
interface DshConfig {
  coreReadyTimeoutMs: number
  /** 会话持久化（dsh-session-persistence-jsonl）：压缩编码与 dispose 冲刷 */
  sessionPersistence: {
    compression: 'zstd' | 'none'
  }
  /** 上下文压缩（dsh-compaction-basic + tool-result-pruner） */
  compaction: {
    auto: boolean
    thresholdRatio: number
    /** 压力预算 = 窗口 − 输出预留 − 本余量；官方缺省 65536 会让压力预算恒为负，
     *  自动压缩每次被 TargetPressureConfigError 静默吞掉，故必须显式给小值 */
    headroomTokens: number
    /** 与 retainTokens 互斥（dsh-compaction-basic 强校验）：null = 不启用比例保留 */
    retainRatio: number | null
    retainTokens: number
    /** 空串 = 跟随会话路由（dsh-compaction-basic 语义） */
    summarizationProvider: string
    summarizationModel: string
    modelPolicies: Array<{ provider: string; model: string; thresholdRatio?: number; retainRatio?: number }>
    maxTokens: number
    compactionRetries: number
    maxOverflowRetries: number
    prunerThresholdChars: number
    prunerHeadChars: number
    prunerTailChars: number
  }
  /** 官方 workflow 工具栈（dsh-sandbox-policy + dsh-sandbox-local + dsh-ptc-runtime-node
   *  + dsh-workflow-ptc + dsh-tool-workflow）：模型侧编排入口，也是流水线的执行引擎。
   *  工具恒挂载，可见性由代理工具绑定表裁决（绑定即用，未绑定即隐藏 + 遮蔽官方提示段）。 */
  workflow: {
    /** 模型侧工具名（官方 Config.toolName；绑定表勾选名与提示段遮蔽名同源） */
    toolName: string
    /** 渲染给模型的结果字符上限 */
    maxResultChars: number
    /** 是否暴露 run_in_background */
    enableRunInBackground: boolean
    /** 并发子代理上限（0 = 官方按 CPU 自动） */
    maxConcurrentAgents: number
    /** 单次 run 的子代理总数上限（ runaway 背刺） */
    maxTotalAgents: number
    /** parallel/pipeline 单次条目上限 */
    maxItemsPerCall: number
    /** 脚本同步执行超时（ms） */
    syncTimeoutMs: number
    /** PTC 进程执行超时（ms） */
    ptcTimeoutMs: number
    ptcMaxTimeoutMs: number
    ptcMaxOutputBytes: number
    ptcMaxOldGenerationSizeMb: number
    ptcMaxMessageBytes: number
    ptcMaxPendingCalls: number
    ptcGraceMs: number
  }
  /** 文件沙箱策略服务（dsh-sandbox-policy）的部署默认档位，四档权限模式的沙箱轴靠它落地 */
  sandbox: {
    /** 官方 SandboxMode 词汇：read-only / workspace-write / danger-full-access */
    defaultMode: string
  }
  /** 后台任务（dsh-jobs-local） */
  jobs: {
    maxConcurrentJobsPerOwner: number
  }
  /** 子代理委派（dsh-tool-subagent spawn/fork 双后端） */
  subagent: {
    maxDepth: number
    /** spawn 后端工具名（fork 后端见 forkToolName；两处与 agents.delegationToolNames/toolLabels 同源） */
    toolName: string
    forkToolName: string
    backgroundMode: 'one-shot' | 'continuable'
    modelSelectionSettings: boolean
  }
  /** 技能目录（dsh-tool-skill） */
  skillCatalog: {
    descriptionMaxLength: number
    /** 官方 dsh-skill 注册表的 provider 名 */
    providerName: string
    /** 候选 rank（官方注册表排序值） */
    rank: number
    /** 候选 source 标记 */
    source: string
    /** 列表页会话加载技能时追加的路径前缀说明（技能正文按小说相对路径书写，全局会话需加小说目录前缀） */
    listSurfacePathNote: string
  }
  /** 超大结果溢出（dsh-spill-local + dsh-spill-policy） */
  spill: {
    /** 模型可见的内联结果预算（官方字段 maxInlineTokens；超出部分按首尾保留，
     *  完整结果落 spill 文件供 read/grep 回读）。口径是 token-meter 的估算值，
     *  不是字节数——旧键 maxInlineBytes 因官方只认 maxInlineTokens 而静默失效，勿复辟 */
    maxInlineTokens: number
    cleanupPeriodDays: number
  }
  /** web 抓取传输（dsh-web-fetch-http）；搜索/抓取超时与输出上限真源在 websearch 段（单一消费方 dsh-tool-web 挂载） */
  webTools: {
    fetchMaxResponseBytes: number
    fetchMaxBodyChars: number
    fetchMaxRedirects: number
  }
}

interface WindowStartupConfig {
  rendererReadyFallbackMs: number
  crashReloadMaxAttempts: number
  crashReloadWindowMs: number
  runtimeWarmupDelayMs: number
}

interface WindowsConfig {
  /** 窗口标题（main 建窗与渲染层路由同源） */
  titles: { list: string; settings: string }
  listWidth: number
  listHeight: number
  settingsWidth: number
  settingsHeight: number
  novelWidth: number
  novelHeight: number
  minWidth: number
  minHeight: number
}

/** 截图贴图段（真源 defaults/constants.json snip 段）：
 *  全局快捷键 + 全屏选择层几何 + 贴图窗口体量；UI 文案同段集中，禁止散落硬编码。 */
interface SnipConfig {
  /** Electron accelerator；空串 = 不注册全局快捷键（右上角按钮仍可用） */
  shortcut: string
  overlay: {
    /** 初始方框占视口的宽/高比例 */
    initialWidthRatio: number
    initialHeightRatio: number
    /** 选区最小边长（DIP）；小于此值不允许贴图 */
    minSelectionPx: number
  }
  capture: {
    /** 抓屏前隐藏已有贴图后等待合成器刷新的时间 */
    pinHideDelayMs: number
    /** 选择层页面就绪超时：超时即取消并恢复贴图 */
    overlayReadyTimeoutMs: number
    /** 贴图页面上屏超时：超时即销毁并报错 */
    pinReadyTimeoutMs: number
  }
  pin: {
    /** 拖动贴图时至少留在显示器内的像素数（防止整张拖出屏幕） */
    minVisiblePx: number
  }
  ui: {
    captureButtonTitle: string
    /** 含 {shortcut} 占位的按钮工具提示 */
    captureButtonTitleWithShortcut: string
    overlayTitle: string
    overlayHint: string
    /** 尺寸标签模板：{width} × {height} */
    selectionSize: string
    confirm: string
    cancel: string
    confirming: string
    selectionTooSmall: string
    invalidRect: string
    invalidPosition: string
    sessionUnavailable: string
    captureFailedTitle: string
    captureFailedBody: string
    screenPermissionTitle: string
    screenPermissionBody: string
    noDisplaySource: string
    pinWindowTitle: string
    pinMenuSave: string
    pinMenuClose: string
    saveDialogTitle: string
    saveFilterName: string
    saveFileNamePrefix: string
    saveFailedTitle: string
    saveFailedBody: string
    pinLoadFailed: string
    /** 贴图页面没打开（加载失败/渲染进程崩溃）：与「抓不到屏幕」区分，前者可重试且原因不同 */
    pinLoadFailedBody: string
    /** 截图选择层没打开（加载失败/渲染进程崩溃/就绪超时） */
    overlayLoadFailedBody: string
  }
}

/** 悬浮 AI 助手窗口几何（编辑区内浮窗：拖拽缩放下限、默认尺寸、位置钳制留白） */
interface FloatingDockConfig {
  /** 拖拽缩放最小宽/高（px） */
  minWidth: number
  minHeight: number
  /** 无 localStorage 记忆时的默认宽/高（px） */
  defaultWidth: number
  defaultHeight: number
  /** 默认垂直偏移：悬浮在编辑区中央偏上（px） */
  defaultTop: number
  /** 视口边缘留白：位置钳制的最小内边距（px） */
  edgeMargin: number
  /** 顶部额外留白：避开应用标题栏/菜单区（px） */
  topMargin: number
}

interface ThemeConfig {
  lightBackground: string
  darkBackground: string
  /** 出厂配色清单（string[]；顺序即设置页主题面板的卡片顺序）。新增配色需同步：本清单 + theme.ui 的 palette<Id>/palette<Id>Hint
   *  + variables.scss 的 L2 段与 --ink-palette-dot-<id>/--ink-palette-accent-<id> + naive-theme.ts 的 THEME_BRANDS */
  palettes: string[]
  /** 出厂默认配色（非法值一律回落此值） */
  defaultPalette: string
  /** 主题文案（明暗切换按钮 + 设置窗主题面板） */
  ui: {
    /** 明暗切换按钮的 title/aria：按目标态描述（暗色下显示「切换到亮色模式」） */
    toggleToLight: string
    toggleToDark: string
    /** 设置窗主题面板：配色分组标题与引导语 */
    paletteGroupLabel: string
    panelLead: string
    /** 按 `palette<Id>` 约定取配色展示名（Id 首字母大写），`palette<Id>Hint` 为风格说明 */
    [paletteLabel: `palette${string}`]: string
  }
}

/** 新建条目对话框文案（位置提示、命名示例、格式说明） */
interface CreateEntryUiConfig {
  /** 目标位置行标签 */
  positionLabel: string
  /** 父目录为根时的位置文案 */
  rootPositionLabel: string
  /** 文件名输入框标签（同时作为输入框的无障碍名） */
  fileNameLabel: string
  /** 自定义目录名输入框标签（同时作为输入框的无障碍名） */
  dirNameLabel: string
  /** 最终文件名预览行标签 */
  finalNameLabel: string
  /** 格式选择区标题 */
  formatTitle: string
  /** 格式选择区说明（补后缀与手写后缀两种口径） */
  formatHint: string
  /** 用户已手写后缀时的旁注 */
  customExtensionNote: string
  /** 通用目录的命名示例 */
  namePlaceholderDefault: string
  /** 正文目录的命名示例 */
  namePlaceholderBody: string
  /** 剧本正文目录的命名示例 */
  namePlaceholderScript: string
  /** 角色设计目录的命名示例 */
  namePlaceholderCharacter: string
  /** 大纲目录的命名示例 */
  namePlaceholderOutline: string
}

/** 渲染层纯 UI 度量段（截断/布局/节流阈值；与业务校验上限分域） */
interface UiConfig {
  /**  elapsed 秒数展示格式（{seconds} 占位） */
  elapsedSecondsFormat: string
  /** 回合状态行时钟展示阈值（毫秒）：超过该时长才展示已运行时钟（dsh-web showClock） */
  turnStatusClockAfterMs: number
  /** 资料库条目名长度上限（纯 UI 约束） */
  entryNameMaxLength: number
  /** 命令面板一次最多渲染的结果数（全量铺开会挂载成千 DOM 节点；超出提示继续输入） */
  commandPaletteMaxResults: number
  /** 命令面板结果被截断时的提示（{max} = 渲染上限） */
  commandPaletteTruncatedHint: string
  /** 新建条目对话框文案段（真源 defaults/constants.json ui.createEntry 段） */
  createEntry: CreateEntryUiConfig
  /** 大纲层级缩进步长与基准（px） */
  outlineIndentStepPx: number
  outlineIndentBasePx: number
  /** 小说卡封面位（真源 defaults/constants.json ui.novelCard）：封面缩略图渲染尺寸（px，按设备像素计） */
  novelCard: {
    coverThumbWidthPx: number
    coverThumbHeightPx: number
  }
  /** 对话面板文案段（真源 defaults/constants.json ui.chatPanelUi 段） */
  chatPanelUi: ChatPanelUiConfig
  /** 消息操作菜单文案段（复制/编辑/回退/分支/重新生成；真源 defaults/constants.json ui.chatMessageActions 段） */
  chatMessageActions: ChatMessageActionsConfig
  /** 画布右键菜单的视口/容器钳制版式（思维导图 / 角色关系图 / 时间轴共用） */
  contextMenu: ContextMenuConfig
  /** 对话面板段（真源 defaults/constants.json ui.chatPanel 段） */
  chatPanel: ChatPanelConfig
  /** 版本历史文案段（回滚本次落盘） */
  versionHistory: VersionHistoryUiConfig
  /** 工作台三栏拖拽几何（与 .workspace-center min-width 同源） */
  workspaceLayout: {
    sidebarMinWidth: number
    panelMinWidth: number
    centerMinWidth: number
    handleWidth: number
    sidebarDefaultWidth: number
    panelDefaultWidth: number
    timelineMinHeight: number
    timelineDefaultHeight: number
    /** 拖拽手柄键盘步进像素（方向键调整侧栏/右栏宽与底栏高） */
    resizeKeyboardStepPx: number
  }
  /** 选区预览截断字符数 */
  selectionPreviewMaxChars: number
  /** 滚轮 deltaMode=行（DOM_DELTA_LINE）归一到像素用的行高 */
  graphWheelLineHeightPx: number
  /** 画布缩放下限/上限（1 = 世界坐标 1:1 映射 viewBox 单位；缩放经 viewBox 换算，节点坐标不受影响）。
   *  下限即可读下限：思维导图/角色关系图缩到 60%（正文约 8px）为止，再小只剩色块与线，不再让用户误入 */
  graphZoomMin: number
  /** 适应画布允许的最低缩放：大图在 60% 可读下限内放不下时完整总览优先（仍可再放大） */
  graphFitMinZoom: number
  graphZoomMax: number
  /** 细节缩放阈值：低于该值只保留主标题（思维导图节点正文、角色卡定位/摘要让位） */
  graphDetailZoom: number
  /** 缩放按钮步进倍率（每按一次放大/缩小的乘数） */
  graphZoomStep: number
  /** 滚轮缩放指数灵敏度：倍率 = exp(delta × 灵敏度)（指数曲线，触控板细滚与鼠标粗滚同一条公式） */
  graphZoomWheelSensitivity: number
  /** 适应取景的放大倍率上限（内容极小时不无限放大，避免单节点占满屏的荒谬取景） */
  graphZoomFitMax: number
  /** 适应取景时内容包围盒四周留白（世界坐标单位，需容下节点半径与标签溢出） */
  graphFitPadding: number
  /** 画布平移边界留白（px）：内容边缘最多可离开视口多少；取景留白更小时取更小值，保证适应画布不被钳制挪位 */
  graphPanMarginPx: number
  /** 画布滚动条滑块最短长度（px）：内容远超视口时仍保留可抓取的热区 */
  graphScrollbarMinThumbPx: number
  /** 同键警告去重窗口（毫秒） */
  warnThrottleMs: number
  /** 搜索历史条数上限 */
  searchHistoryMaxEntries: number
  /** 子代理输出预览截断字符数 */
  subOutputPreviewMaxChars: number
  /** 子代理输出预览的行数上限（超出以行夹断，完整内容进子会话视图） */
  subPreviewClampLines: number
  /** 变更文件卡悬停显示改动预览的延迟（毫秒） */
  fileChangesHoverDelayMs: number
  /** 距底部视为已滚到底的容差（px） */
  chatBottomThresholdPx: number
  /** 全局替换目标文件数超此值时弹摘要确认（防一次误点改写全书） */
  replaceConfirmFileThreshold: number
  chatTranscriptRetainMax: number
  /** 上下文用量条文案（AI 面板输入区顶部；明细行可折叠） */
  contextUsage: {
    titleLabel: string
    /** 读数语义提示（悬停标题）：数值是最近一轮上报值，不是实时值 */
    readingHint: string
    showDetailsLabel: string
    hideDetailsLabel: string
    detailsToggleLabel: string
    compressLabel: string
    compressTitle: string
    noWindowLabel: string
    waitingLabel: string
  }
  /** 上下文压缩检查点卡片文案（官方 compaction/summary 投影；{count}/{tokens}/{model} 为占位符） */
  compactionCard: {
    title: string
    detail: string
    modelLabel: string
    hint: string
  }
  /** 上下文挂载入口文案（小说窗口右栏与列表窗全局助手共用同一组标签与无障碍名） */
  contextScopeBar: {
    workspaceLabel: string
    workspaceAria: string
    workspaceTitle: string
    externalFileLabel: string
    externalFileAria: string
    externalFileTitle: string
    externalDirectoryLabel: string
    externalDirectoryAria: string
    externalDirectoryTitle: string
  }
}

interface AgentContextConfig {
  maxOutputContinuations: number
  /** 选区改写允许采用整篇输出时，文档前后每侧至少需要的非空白字符数 */
  selectionRewriteMinBoundaryChars: number
}

interface PipelineRuntimeConfig {
  /** 运行历史列表条数上限 */
  runListLimit: number
  /** 运行记录目录保留的运行条数（超出按 mtime 淘汰） */
  runRetentionLimit: number
  /** 中止时等待在途单元收口的宽限（毫秒）：让单元把已生成的对话与文件变更写进结果再收口 */
  abortDrainMs: number
  /** 启动锁取得后多久内仍视为可能的活持有者（毫秒）：崩溃恢复器回收「租约已死」运行的
   *  启动锁前，先看锁龄——宽限窗内的锁可能是刚取得锁、租约尚未被观察到的活续跑（跨进程
   *  检查与落盘之间的窗口），一律不回收；陈旧锁 + 死租约才是崩溃残留（含 PID 复用假活） */
  startLockResumeGraceMs: number
}

/** 正文检查（shared/pipeline/body-inspect.ts）的可调阈值与语料数据文件路径 */
interface BodyInspectConfig {
  /** 繁体字占全部汉字比例上限：超过即报候选项（有意穿插的引文 / 专名由模型判真伪） */
  traditionalRatioMax: number
  /** 单行连续多少字无标点即报断句候选项 */
  longLineNoPunctChars: number
  /** 单次检查的文件数上限（防病态目录） */
  inspectMaxFiles: number
  /** 单文件字节上限（防超大文本整读） */
  inspectMaxFileBytes: number
  /** 出厂繁简字对照数据文件（相对 defaults/ 根） */
  variantPairsFile: string
}

/** 代理运行时杂项段（跨进程协议常量：main 构造 / renderer 匹配共用同一前缀） */
interface AgentConfig {
  /** 子会话任务键前缀（subagent:<id>）：dsh-runtime 构造与会话事件归属匹配的单源 */
  subagentTaskIdPrefix: string
}

/** 代理建议条目（settings 面板与聊天空态共用形态；内置默认项固定 id，自定义项用 uuid） */
export interface AgentSuggestionEntry {
  id: string
  text: string
}

/** 未归类的杂项上限（提示词长度/供应商发现/迁移窗口/历史冲刷） */
interface MiscConfig {
  promptMaxLength: number
  modelDiscoveryTimeoutMs: number
  /** 模型发现响应体字节上限：网关异常/恶意返回超大 body 时拒绝解析，防主进程内存被撑爆 */
  modelDiscoveryMaxResponseBytes: number
  migrationWindowCloseTimeoutMs: number
}

/** 导出/导入传输段（zip 包清单、文件对话框过滤名、导入命名与解压资源上限） */
interface TransferConfig {
  /** 传输面板文案（设置「备份与迁移」） */
  ui: {
    exportLabel: string
    exportDesc: string
    exportAction: string
    exportDone: string
    importLabel: string
    importDesc: string
    importAction: string
    importConfirmTitle: string
    importConfirmContent: string
    importConfirmAction: string
    importDone: string
    /** 写入文件数摘要（{count} 占位） */
    importResult: string
    reloadFailed: string
    reloadFailedHint: string
    domainBindings: string
    domainSelectionActions: string
    domainAgentSuggestions: string
    domainFontSizes: string
  }
  /** 包内顶层目录前缀（容器结构契约） */
  novelPrefix: string
  workspacePrefix: string
  /** 包内清单文件名（根目录第一条目） */
  manifestFile: string
  /** 清单 app 字段固定值（识别本应用导出包） */
  manifestApp: string
  /** 清单 formatVersion（当前版本；高于本值拒绝导入） */
  formatVersion: number
  /** 导出文件扩展名（保存对话框 defaultPath 与 filters 共用） */
  archiveExtension: string
  /** 小说导出包文件对话框过滤名 */
  novelFilterName: string
  /** 设置导出包文件对话框过滤名 */
  settingsFilterName: string
  /** 设置导出默认文件名前缀（拼接 -YYYY-MM-DD） */
  settingsDefaultNamePrefix: string
  /** 导入小说展示名非法时的回退缺省名 */
  importDefaultNovelName: string
  /** 导出包文件名消毒（书名 → 合法文件名的正则源，经 compiledRegex() 编译） */
  fileNameSanitize: {
    /** 非法字符类（替换为空） */
    illegalChars: RegexSpec
    /** 首尾空白/点号修剪类（Windows 文件名规则） */
    trimEdge: RegexSpec
  }
  /** deflate 压缩级别（0-9；导出打包用） */
  deflateLevel: number
  /** 小说导出排除的包内相对路径（目录前缀整体剔除，'/' 分隔） */
  novelExcludeRelative: string[]
  /** 设置导出排除的 .inkmind 内相对路径（目录前缀整体剔除，'/' 分隔） */
  settingsExcludeRelative: string[]
  /** 设置导出允许的 .inkmind 内安全数据相对路径（'/' 分隔；不含端点、凭据、权限与可执行内容） */
  settingsExportAllowedRelative: string[]
  /** 设置导入允许的 .inkmind 内安全数据相对路径（'/' 分隔；与导出白名单独立配置） */
  settingsImportAllowedRelative: string[]
  /** 导出包文件大小上限（字节；导入 stat 校验，超出拒绝读取防内存耗尽） */
  maxArchiveFileBytes: number
  /** 导出读预取窗口（并发 readFile 数）：12k 级版本历史小文件目录的读盘与压缩/写盘重叠，
   *  有界防止大文件并发读撑爆内存 */
  exportReadAhead: number
  /** 导出进度推送最小间隔（ms）；完成帧不受节流限制 */
  exportProgressThrottleMs: number
  /** 导出单文件大小上限（字节；导出 stat 校验，超出跳过——超大文件既会撑爆导出内存，也会产出超过导入上限、自身无法再导入的包） */
  maxExportFileBytes: number
  /** 导入包条目数上限（zip 炸弹防线之一） */
  maxEntries: number
  /** 导入包解压后总字节上限（zip 炸弹防线之二） */
  maxTotalUncompressedBytes: number
  /** 清单条目解压字节上限（第一遍扫描防线：高压缩比巨型 manifest 的 zip 炸弹） */
  maxManifestBytes: number
}

/** 全局恢复出厂设置段（设置页「备份与迁移」面板危险操作卡；真源 defaults/constants.json factoryReset 段） */
interface FactoryResetConfig {
  /** 重启调度延迟（ms）：给 invoke 响应与渲染层 localStorage 清空留出完成窗口 */
  restartDelayMs: number
  /** 工作空间根下随恢复出厂一并清除的对话附件目录（dsh 附件存储与其缓存布局；'/' 分隔，工作空间相对） */
  workspaceAttachmentDirs: string[]
  ui: {
    /** 危险操作卡标签与说明 */
    cardLabel: string
    cardDesc: string
    actionLabel: string
    confirmTitle: string
    confirmContent: string
    confirmAction: string
    /** 生产态成功提示（软件即将重启） */
    restarting: string
    /** 测试态成功提示（不重启） */
    done: string
    /** 在途任务忙拒（AI 任务/流水线/导入） */
    busy: string
    /** 重置重入拒绝 */
    busyRunning: string
    /** 关窗中止（未保存修改被用户取消） */
    closeWindowFailed: string
    /** 未重置就请求重启 */
    restartWithoutReset: string
  }
}


export interface RenameConfig {
  snapshotTtlMs: number
  maxSnapshots: number
  maxHits: number
  maxFiles: number
  maxTotalBytes: number
  maxNameLength: number
  messages: Record<string, string>
  /** 改名面板 UI 文案（标题/占位/按钮/汇总） */
  ui: Record<string, string>
}

interface UsageConfig {
  globalDir: string
  retentionDays: number
  defaultRangeDays: number
  millisecondsPerDay: number
  coverExcludedMessage: string
  ui: {
    title: string
    rangePlaceholder: string
    query: string
    empty: string
    loadFailed: string
    selectRange: string
    /** 统计范围选择（全部/单本小说/单个代理） */
    scopeLabel: string
    scopeAll: string
    scopeNovel: string
    scopeAgent: string
    /** 指标卡与表格数值列标签（仅技术上可统计字段：cacheWrite 无 openai 线源、reasoning 被 pi-ai 折进 output） */
    metrics: { count: string; input: string; output: string; cacheRead: string }
    /** 七个统计维度的展示名（分段切换，各维度独立统计） */
    dimensions: Record<string, string>
    /** feature 维度取值标签（feature id → 中文展示名；agent 维度复用 agents.labels） */
    features: Record<string, string>
    /** 维度取值为空时的回退展示名（novelId/agentId 为 null 的全局会话） */
    fallbacks: { novel: string; agent: string }
  }
}

export interface IpcChannelNames {
  WORKSPACE_LIST_NOVELS: string
  WORKSPACE_CREATE_NOVEL: string
  WORKSPACE_DELETE_NOVELS: string
  WORKSPACE_OPEN_NOVEL: string
  WORKSPACE_UPDATE_NOVEL_META: string
  WORKSPACE_GET_NOVEL: string
  WORKSPACE_SHOW_LIST: string
  WORKSPACE_SHOW_SETTINGS: string
  WORKSPACE_GET_PATH: string
  WORKSPACE_PICK_DIRECTORY: string
  WORKSPACE_PICK_EXTERNAL_FILES: string
  WORKSPACE_EXPORT_NOVEL: string
  WORKSPACE_EXPORT_PROGRESS: string
  WORKSPACE_IMPORT_NOVEL: string
  WORKSPACE_NOVELS_CHANGED: string
  WORKSPACE_COVER_READ: string
  WORKSPACE_SCAN_NOVELS: string
  EDITOR_READ_TREE: string
  EDITOR_TREE_CHANGED: string
  EDITOR_READ_FILE: string
  EDITOR_WRITE_FILE: string
  EDITOR_CREATE_ENTRY: string
  EDITOR_RENAME_ENTRY: string
  EDITOR_DELETE_ENTRY: string
  /** 整书导出为单 txt（保存对话框与落盘在主进程） */
  EDITOR_EXPORT_BOOK: string
  EDITOR_EXPORT_SCRIPT: string
  EDITOR_SCRIPT_LINEAGE: string
  EDITOR_MOVE_ENTRY: string
  EDITOR_COPY_ENTRY: string
  EDITOR_IMPORT_EXTERNAL: string
  EDITOR_RESOLVE_ABS_PATH: string
  EDITOR_SEARCH_IN_FILES: string
  EDITOR_REPLACE_IN_FILES: string
  EDITOR_CATALOG_CHILDREN: string
  EDITOR_CATALOG_DESCRIPTIONS: string
  OUTLINE_READ: string
  OUTLINE_APPLY: string
  CHARACTER_GRAPH_READ: string
  AGENT_CHAT: string
  AGENT_CLEAR_SESSION: string
  AGENT_SWITCH: string
  AGENT_NEW_SESSION: string
  AGENT_ABORT: string
  AGENT_RESOLVE_BY_PATH: string
  /** 渲染层上报当前选中项（get_current_file 工具的数据源） */
  AGENT_CURRENT_FILE_SET: string
  AGENT_LIST: string
  AGENT_TEXT_DELTA: string
  AGENT_REASONING: string
  AGENT_DONE: string
  AGENT_ERROR: string
  AGENT_TOOL_EVENT: string
  AGENT_CONTEXT_USAGE: string
  AGENT_EFFECTIVE_MODEL: string
  AGENT_FILE_CHANGE: string
  AGENT_SUB_SESSION_EVENT: string
  /** 官方问答工具（dsh-tool-ask-user）宿主桥三频道：提问推送 / 作答回填 / 终态收口 */
  AGENT_QUESTION_ASKED: string
  AGENT_QUESTION_ANSWER: string
  AGENT_QUESTION_CANCEL: string
  AGENT_QUESTION_SETTLED: string
  AGENT_VERSION_LIST: string
  AGENT_VERSION_DIFF: string
  AGENT_VERSION_ROLLBACK: string
  AGENT_BATCH_GENERATE: string
  AGENT_BATCH_PROGRESS: string
  AGENT_ARTICLE_REWRITE: string
  /** 待送达消息管理三频道：操作 invoke / 送达推送 / 主进程侧移除推送 */
  AGENT_PENDING_UPDATE: string
  AGENT_FORK_SESSION: string
  GLOBAL_FORK_SESSION: string
  AGENT_PENDING_DELIVERED: string
  AGENT_PENDING_CANCELLED: string
  STATUS_SET: string
  STATUS_SYNC_DELETE: string
  STATUS_SYNC_RENAME: string
  STATUS_SYNC_MOVE: string
  SETTINGS_PROVIDER_LIST: string
  SETTINGS_PROVIDER_SAVE: string
  SETTINGS_PROVIDER_DELETE: string
  SETTINGS_PROVIDER_ENABLED_SET: string
  /** 官方目录供应商清单（设置页选择器数据源：pi-ai 内置目录实时读取） */
  SETTINGS_PROVIDER_CATALOG: string
  SETTINGS_MODEL_LIST: string
  SETTINGS_MODEL_DISCOVER: string
  SETTINGS_MODEL_TEST: string
  SETTINGS_MODEL_SAVE: string
  SETTINGS_BINDING_GET: string
  SETTINGS_BINDING_SAVE: string
  SETTINGS_TOOLBINDINGS_GET: string
  SETTINGS_TOOLBINDINGS_SAVE: string
  SETTINGS_SCOPES_GET: string
  SETTINGS_SCOPES_SAVE: string
  SETTINGS_SELECTION_ACTIONS_GET: string
  SETTINGS_SELECTION_ACTIONS_SAVE: string
  /** 对外 MCP 服务：运行状态 / 启停 / 令牌轮换（设置面板「MCP 接入」页的对外服务段） */
  MCP_SERVER_STATUS: string
  MCP_SERVER_SET_ENABLED: string
  MCP_SERVER_ROTATE_TOKEN: string
  SETTINGS_AGENT_SUGGESTIONS_GET: string
  SETTINGS_AGENT_SUGGESTIONS_SAVE: string
  SETTINGS_AGENT_PRESETS_GET: string
  SETTINGS_AGENT_PRESETS_SAVE: string
  SETTINGS_TEMPLATE_SAVE: string
  SETTINGS_TEMPLATE_DELETE: string
  SETTINGS_TEMPLATE_FACTORY_MERGE: string
  SETTINGS_AGENT_DEFAULTS_RESET: string
  SETTINGS_TEMPLATE_DEFAULTS_RESET: string
  SETTINGS_APIKEY_STATUS: string
  SETTINGS_WORKSPACE_GET: string
  SETTINGS_WORKSPACE_MIGRATE: string
  SETTINGS_WORKSPACE_CHANGED: string
  /** 打开运行日志目录（设置页「小说存放目录」面板；main 侧 shell.openPath） */
  SETTINGS_OPEN_LOGS_DIR: string
  SETTINGS_THEME_SET: string
  SETTINGS_THEME_GET: string
  SETTINGS_THEME_CHANGED: string
  SETTINGS_RENDERER_CONFIG_CHANGED: string
  SETTINGS_GLOBAL_GET: string
  SETTINGS_GLOBAL_SAVE: string
  SETTINGS_FONT_SIZES_GET: string
  SETTINGS_FONT_SIZES_SAVE: string
  SETTINGS_EXPORT: string
  SETTINGS_EXPORT_DIAGNOSTICS: string
  SETTINGS_IMPORT: string
  /** 全局恢复出厂设置：执行（清盘+重种子）与重启调度（两段式，渲染层清 localStorage 后调重启） */
  SETTINGS_FACTORY_RESET: string
  SETTINGS_FACTORY_RESET_RESTART: string
  USAGE_QUERY: string
  RENAME_SCAN: string
  RENAME_APPLY: string
  SETTINGS_IMAGE_PROVIDER_LIST: string
  SETTINGS_IMAGE_PROVIDER_SAVE: string
  SETTINGS_IMAGE_PROVIDER_DELETE: string
  SETTINGS_IMAGE_TEST: string
  SETTINGS_IMAGE_DISCOVER: string
  SETTINGS_IMAGE_DEFAULT_SAVE: string
  SETTINGS_AUTHOR_GET: string
  SETTINGS_AUTHOR_SAVE: string
  IMAGE_GENERATE: string
  IMAGE_CANCEL: string
  IMAGE_TASK_REGISTERED: string
  IMAGE_TASK_SETTLED: string
  IMAGE_GENERATED: string
  EDITOR_READ_IMAGE: string
  SKILL_LIST: string
  /** 技能目录树（设置页左栏） */
  SKILL_TREE: string
  /** 技能包内文本文件只读读取（设置页右栏） */
  SKILL_FILE_READ: string
  SKILL_INSTALL: string
  SKILL_UNINSTALL: string
  SKILL_BINDINGS_SAVE: string
  SKILL_DISABLED_SET: string
  SKILL_FOR_AGENT: string
  PIPELINE_LIST: string
  PIPELINE_CREATE: string
  PIPELINE_UPDATE: string
  PIPELINE_DELETE: string
  PIPELINE_RUN: string
  PIPELINE_ABORT: string
  PIPELINE_PAUSE: string
  PIPELINE_RESUME: string
  PIPELINE_PLAN: string
  PIPELINE_TEMPLATES: string
  PIPELINE_RUNS_LIST: string
  PIPELINE_UNIT_START: string
  PIPELINE_UNIT_DONE: string
  PIPELINE_UNIT_ERROR: string
  PIPELINE_AUTHORING_STATE: string
  PIPELINE_COMPLETE: string
  PIPELINE_PROGRESS: string
  PIPELINE_RUN_DETAIL: string
  GLOBAL_CHAT: string
  GLOBAL_SWITCH_AGENT: string
  GLOBAL_LIST_AGENTS: string
  GLOBAL_NEW_SESSION: string
  GLOBAL_PENDING_UPDATE: string
  GLOBAL_ABORT: string
  GLOBAL_CLEAR_SESSION: string
  GLOBAL_ACTION_LIST: string
  GLOBAL_ACTION_CONFIRM: string
  GLOBAL_ACTION_DISCARD: string
  GLOBAL_ACTION_CHANGED: string
  GLOBAL_IMPORT_START: string
  NOTIFICATION_SHOW: string
  LOG_RENDERER_WRITE: string
  WINDOW_RENDERER_READY: string
  SETTINGS_CUSTOMAGENT_LIST: string
  SETTINGS_CUSTOMAGENT_SAVE: string
  SETTINGS_CUSTOMAGENT_DELETE: string
  SETTINGS_BUILTIN_TOOLS_GET: string
  SETTINGS_BUILTIN_TOOLS_SAVE: string
  SETTINGS_APPROVAL_GET: string
  SETTINGS_APPROVAL_SET: string
  SETTINGS_TRAY_GET: string
  SETTINGS_TRAY_SET: string
  AGENT_APPROVAL_ASKED: string
  AGENT_APPROVAL_SETTLED: string
  AGENT_APPROVAL_RESPOND: string
  SETTINGS_COMPACTION_GET: string
  SETTINGS_COMPACTION_SAVE: string
  /** 官方命令面调用（/compact 等 dsh-commands 注册的斜杠命令） */
  AGENT_COMMAND_RUN: string
  /** 上下文压缩检查点推送（官方 dsh-compaction 的 compaction/summary 投影） */
  AGENT_COMPACTION: string
  /** 非聊天会话（流水线/一致性检查/全局助手）持久化后剪枝留痕 */
  AGENT_SESSION_PRUNED: string
  /** 应用版本号读取（设置窗展示当前版本；只读公开信息） */
  APP_VERSION_GET: string
  /** 截图贴图（区域选择 + 全局置顶贴图） */
  SNIP_START: string
  SNIP_SESSION_GET: string
  SNIP_READY: string
  SNIP_CONFIRM: string
  SNIP_CANCEL: string
  PIN_STATE_GET: string
  PIN_READY: string
  PIN_FOCUS: string
  PIN_MOVE: string
  PIN_MENU: string
  PIN_CLOSE: string
}

interface StorageKeyNames {
  theme: string
  themePalette: string
  typewriterSound: string
  pomodoroWork: string
  pomodoroBreak: string
  dailyGoal: string
  dailyWords: string
  sidebarWidth: string
  panelWidth: string
  globalAssistantWidth: string
  sidebarCollapsed: string
  panelCollapsed: string
  dockPosPrefix: string
  dockSizePrefix: string
  chatSessionPrefix: string
  versionTimelineCollapsed: string
  timelineHeight: string
  searchHistory: string
  replaceHistory: string
  chunkReloadFlag: string
  /** Markdown 编辑器最近一次视图模式（edit/preview/split）持久化键 */
  markdownViewMode: string
  /** 时间轴画布朝向（横轴/竖轴）持久化键前缀；按文件路径续接 */
  timelineOrientation: string
  /** 时间轴视图（章节视图/编年视图）持久化键前缀；按文件路径续接 */
  timelineView: string
}

export interface AppConfig {
  /** 应用名（系统通知标题、错误框等全部品牌字面量单一来源） */
  name: string
  /** 窗口标题前缀模板；{name} 占位替换为应用名 */
  titlePrefixTemplate: string
  /** 打包 appId（与 electron-builder.yml 同源一致，改动须双侧同步） */
  appId: string
  /** 小说目录随机 ID 生成配置（书号解耦：目录名=随机 ID，与展示书名无关） */
  novelDirId: {
    /** 目录 ID 前缀 */
    prefix: string
    /** crypto.randomBytes 字节数（hex 编码后长度 ×2） */
    randomBytes: number
    /** 目录查重最大尝试次数（超出抛错，概率上不可达） */
    maxAttempts: number
  }
  /** 未命名小说的占位展示名（建书未填书名/记录缺失回退） */
  untitledNovelName: string
  /** 受支持的 AI Provider 线协议清单（settings 校验、面板选项、dsh toProfile 同源） */
  apiTypes: string[]
  ecosystemAdapters: {
    /** dsh 官方插件目录段（「插件放到指定目录自动生效」）：
     *  pluginDir = 插件根目录（相对 dsh 主目录）；pluginWatch = 是否监听目录变更自动重引导；
     *  pluginWatchDebounceMs = 变更去抖窗口（拷贝一个插件会产生一串文件事件） */
    pluginDir: string
    pluginWatch: boolean
    pluginWatchDebounceMs: number
    /** 外部 MCP 安装插件的文件数上限 */
    pluginInstallMaxFiles: number
    /** 外部 MCP 安装插件的单文件字节上限 */
    pluginInstallMaxFileBytes: number
  }
  /** OpenCode 网关客户端标识（opencode.ai/docs/go 用量治理：自报 UA 而非通用 SDK 名；用户 headers 手写 user-agent 优先） */
  openCode: {
    /** 发往 opencode.ai 网关请求的 User-Agent */
    userAgent: string
  }
  /** 文本对话线协议 → 中文标签（含 wire 路径，便于对照上游文档的端点表选协议；未知协议调用方按原串展示） */
  apiTypeLabels: Record<string, string>
}
/** 文件产出指令（系统提示词注入）：chat/pipeline 为场景全文，
 *  bodyWhole 为正文整篇写入规则（仅在 chapter_write 已授权时注入），
 *  readBeforeWrite 为「覆写既有文件前先读」规则（仅在 read 与 write 同时授权时注入） */
interface FileOutputInstructionsConfig {
  chat: string
  pipeline: string
  bodyWhole: string
  scriptWhole: string
  readBeforeWrite: string
}

/** 代理读取范围策略（系统提示词注入；不是工具权限）。
 *  用户当轮点名目标优先，未点名时按代理默认读取域；详见 read-policy.ts。 */
interface AgentReadPolicyConfig {
  /** 交互会话的读取范围硬边界文本 */
  rules: string
  /** 无人值守会话（流水线等无法向用户确认的场景）的读取范围文本 */
  unattendedRules: string
  /** 内置代理 id → 默认读取域说明（相对会话文件域根） */
  defaultScopes: Record<string, string>
  /** 内置代理缺省条目时的回退读取域 */
  fallbackDefault: string
  /** 自定义代理缺省条目时的回退读取域 */
  customAgentDefault: string
  /** 对话轮注入写作上下文（创作宪章/四件材料）的代理：写作与改编类代理，且只在非剧本锚点上推导 */
  writingContextAgentIds: AgentId[]
  /** 对话轮注入剧本上下文（剧本设定/本集大纲/前后集/角色表/来源）的代理：只在剧本锚点上推导 */
  scriptContextAgentIds: AgentId[]
}

interface AgentRegistryConfig {
  /** 通用代理 ID（技能全集豁免与目录映射兜底） */
  generalId: AgentId
  /** 写作代理 ID（正文事务车道的默认执笔身份） */
  writerId: AgentId
  /** 委派工具名（delegate_task）：小说域与列表域共用，可用性由绑定表裁决；只读会话硬拒绝同一键（dsh-tools readonlyDeniedTool） */
  delegationToolName: string
  /** 代理 ID → 中文标签（AgentId 真源派生自本表键集） */
  labels: Record<AgentId, string>
  /** 列表页专用工具分组（真源 defaults/agents/tool-bindings.json 的 groupOf=global 一族）：
   *  小说工作台内的代理不可绑定、不可见、装配期剔除——三道作用域硬闸的共同真源 */
  listOnlyToolGroups: string[]
  /** 只读检查轮（审计轮）的会话级拒绝工具名单：正文域全部变更族。
   *  守护测试断言该名单 ⊇ 出厂绑定表的一切变更工具，新增写入工具不会悄悄重开审计轮 */
  auditDenyToolNames: string[]
  /** 代理作用域 → 中文标签（设置页作用域选择器；AgentScope 三态 list/novel/both） */
  scopeLabels: Record<AgentScope, string>
  /** 作用域保存警示文案模板（{names} 为被目录映射引用的代理名列表；设置页保存前提示） */
  scopeWarnings: { directoryMapped: string; noNovelAgent: string }
  /** 工具 id → 中文展示标签（聊天工具卡片与代理配置面板共用） */
  toolLabels: Record<string, string>
  /** 图片生成工具真名（聊天消息流在该工具行旁并列图片结果卡；与 toolLabels.generate_image 同源） */
  imageResultTool: string
  /** 工具分组（设置页按组勾选；id 与 groupOf 的值域一致） */
  toolGroups: Array<{ id: string; label: string; hint: string }>
  /** 工具名 → 所属分组 id（内置与宿主工具的静态归类；MCP 工具按前缀归入 mcp 组） */
  groupOf: Record<string, string>
  /** 联网 web 工具族真名清单（注册表分类用：把免密后端注入的工具归入「联网」分组；
   *  可用性由代理绑定清单逐项裁决，没有全局总开关） */
  webToolNames: string[]
  /** 系统命令工具族真名清单（平台双名：Windows=pwsh / 其余=bash；设置页「系统命令」分组与绑定提示共用） */
  shellToolNames: string[]
  /** 官方可选工具真名清单（注册依赖运行期条件，未注册时其绑定仍须可保存）：
   *  workflow 仅在解析到 Node 可执行文件时挂载（见 node-executable.ts） */
  officialOptionalToolNames: string[]
  /** 技能族工具名（skill 加载 + run_skill_script 执行；可见性随技能绑定二次门控） */
  skillToolNames: string[]
  /** 只读会话要收回的技能执行工具（脚本可写盘；技能加载器不在其列——只读审阅仍需读取技能正文） */
  skillScriptToolNames: string[]
  /** 委派工具族真名清单（创建子会话 / 复刻子会话 / 多代理编排）：子代理恒不具备再委派权，
   *  由 dsh-runtime 的身份桥在继承父工具面时剔除 */
  delegationToolNames: string[]
  /** 读取范围策略（系统提示词硬边界；不改变工具权限） */
  readPolicy: AgentReadPolicyConfig
  /** 工具绑定面板的说明文案（绑定即授权，未绑定对代理完全不可见） */
  bindingNote: string
  /** 系统命令工具的风险提示文案 */
  bindingNoteShell: string
  /** 列表页专用分组被隐藏时的说明文案（{group} 为分组中文名） */
  bindingNoteListOnly: string
  /** 列表页专用工具被授予小说域代理时的拒绝文案（{tool} 为工具名） */
  bindingRejectListOnly: string
  /** 跨代理上下文交接块的文案模板（{from}/{to} 为代理中文名，{text} 为上轮对话文字稿） */
  handoffBlockTemplate: string
  /** 代理温度取值域（代理温度的唯一真源：设置页输入框与 main 请求装配同读） */
  temperature: {
    /** 下限（含） */
    min: number
    /** 上限（含） */
    max: number
    /** 输入框步进 */
    step: number
  }
}

interface PathConfig {
  /** 工作空间 AGENTS.md 种子正文模板（{name} 占位） */
  workspaceInstructionsSeedTemplate: string
  /** 工作空间根指令文件名（注入代理上下文的项目根基线） */
  workspaceInstructionsFile: string
  /** 出厂已删除的产物路径（小说级收敛：目录删整棵、文件删单个；启动/打开时物理清理） */
  removedFactoryArtifacts: {
    dirs: string[]
    files: string[]
  }
  /** .inkmind 下代理配置子目录名 */
  agentDir: string
  /** 代理配置文件名（.inkmind/agents/ 下） */
  toolBindingsFile: string
  skillBindingsFile: string
  directoryMappingFile: string
  /** 代理作用域矩阵文件名（.inkmind/agents/ 下；list/novel/both 三态） */
  scopeMatrixFile: string
  /** 代理配置文件名（.inkmind/ 下；官方 dsh 组合条目形态的系统提示词层，含全局基础与全部内置代理人设） */
  agentPresetsFile: string
  /** 模型供应商配置文件（.inkmind/ 下） */
  modelsFile: string
  /** 代理模型绑定文件（.inkmind/ 下） */
  modelBindingsFile: string
  /** 会话持久键台账（.inkmind/ 下；historyKey → 当前 dsh 持久会话键） */
  sessionPersistLedgerFile: string
  /** 窗口位置/大小记忆文件名（应用配置目录，ipc/window-bounds.ts 落盘真源） */
  windowBoundsFile: string
  /** 出厂种子标记文件（.inkmind/ 下） */
  workspaceSeedMarkerFile: string
  /** 自定义代理注册文件名（.inkmind/agents/ 下） */
  customAgentsFile: string
  /** 章节状态文件名（小说 .inkmind/ 下） */
  novelStatusFile: string
  /** 技能子目录名（.inkmind/ 下） */
  skillsDir: string
  /** 本地凭据子目录名（.inkmind/ 下） */
  localDir: string
  /** 本地凭据文件名（.inkmind/local/ 下） */
  authFile: string
  /** 版本历史对象库目录名（小说 .inkmind/ 下） */
  historyDir: string
  /** 流水线运行记录目录名（小说 .inkmind/ 下） */
  pipelineRunsDir: string
  /** 无窗后台任务租约目录名（小说 .inkmind/ 下；跨书委派/chat 的跨进程删除守卫信号） */
  backgroundTasksDir: string
  /** 流水线定义目录名（小说 .inkmind/ 下） */
  pipelinesDir: string
  /** 流水线模板文件名（.inkmind/ 下） */
  pipelineTemplatesFile: string
  /** 全局工作空间日志目录名（工作空间根下） */
  logsDir: string
  /** 三区域字号文件名（.inkmind/ 下） */
  fontSizesFile: string
  /** 选区快捷操作配置文件名（.inkmind/ 下） */
  selectionActionsFile: string
  /** 代理空态快捷建议配置文件名（.inkmind/ 下） */
  agentSuggestionsFile: string
  /** 版本历史索引文件名（gitdir 内） */
  versionsIndexFile: string
  /** 原子写临时文件前缀（树过滤与写入共用） */
  atomicWriteTmpPrefix: string
  /** 工作空间配置损坏原件的备份名后缀（工作空间配置修复落盘时拼在原文件名之后） */
  configCorruptBackupSuffix: string
  /** 版本提交元数据标记前缀（commit message 内嵌 JSON 的定位符） */
  versionMarker: string
  /** 无 sessionId 时回落的代理共享会话键前缀（主进程历史键/全局助手挂载路径判定同源协议常量） */
  agentSessionPrefix: string
  /** 浮窗会话键前缀（渲染层派生会话 ID 与主进程隔离判定共用协议常量） */
  floatingSessionPrefix: string
  /** 文章重写会话键前缀 */
  rewriteSessionPrefix: string
  /** 工作空间级 chat 能力（对外 MCP 与内置全局助手共用）的持久会话键前缀：独立于渲染层会话键家族，防跨车道互相 resume */
  chatCapabilitySessionPrefix: string
  /** 会话前模型预览的伪任务 ID（用量条合并键哨兵） */
  modelPreviewTaskId: string
  /** 持久会话日志目录名（小说 .inkmind/ 下，dsh-session-persistence-jsonl root） */
  sessionsDir: string
  /** dsh-settings 文件提供方的 yaml 路径（.inkmind/ 下） */
  settingsFile: string
  /** 超大结果溢出目录名（小说 .inkmind/ 下，dsh-spill-local root） */
  spillDir: string
}

interface DirNamesConfig {
  /** 受控目录与文件名（设计/总纲/…/创作宪章等）：design-catalog、file-ops、novel-ops、
   *  session-manager 共用单一来源 */
  design: string
  designCharterFile: string
  mainOutline: string
  volumeOutline: string
  chapterOutline: string
  material: string
  mainText: string
  /** 正文目录文件默认扩展名 */
  bodyFileExt: string
  /** 非正文目录文件默认扩展名 */
  defaultFileExt: string
  /** 世界观目录名（设计子树节点） */
  worldview: string
  /** 角色设计目录名（设计子树节点） */
  characterDesign: string
  /** 角色索引文件名（角色设计目录内；索引不是角色卡） */
  characterIndexFile: string
  /** 伏笔目录名（工作空间根顶层） */
  foreshadow: string
  /** 剧本分集大纲目录名（工作空间根顶层：集纲） */
  screenplayOutline: string
  /** 剧本正文目录名（工作空间根顶层：正文，与小说同用 正文/） */
  screenplayBody: string
  /** 剧本正文扩展名 */
  screenplayBodyFileExt: string
  /** 剧本设定子目录名（设计/ 下） */
  screenplaySettingsDir: string
  /** 剧本设定文件名（设计/剧本设定/ 下；目标形态、集数、时长、单场时长、大纲分组、改编尺度） */
  screenplaySettingsFile: string
  /** 剧本角色表文件名（设计/角色设计/ 下） */
  screenplayCharacterFile: string
  /** 剧本连续性台账文件名（伏笔/ 下） */
  screenplayContinuityFile: string
  /** 剧本视觉资产子目录名（设计/ 下） */
  screenplayVisualAssetsDir: string
  /** 剧本视觉资产索引文件名（设计/视觉资产/ 下） */
  screenplayVisualAssetsIndexFile: string
  /** 视觉资产：角色子目录名 */
  screenplayVisualAssetsCharacterDir: string
  /** 视觉资产：场景子目录名 */
  screenplayVisualAssetsSceneDir: string
  /** 视觉资产：道具子目录名 */
  screenplayVisualAssetsPropDir: string
  /** 全局助手临时文件目录（工作空间根顶层；代理临时产物落点） */
  temp: string
}

/** 中文数字字符表（真源 defaults/constants.json chineseNumerals 段）：
 *  自然序名称比较与章号前缀解析共用同一份字表——改字表即两端同时生效，
 *  章号正则的字符类也由本表的键派生（不存在第二份字符清单） */
interface ChineseNumeralsConfig {
  /** 数位字符（零/〇/一…九，含「两」变体）：无单位连写按十进制位值解析（二零二四 → 2024） */
  digits: Record<string, number>
  /** 节内单位（十/百/千）：「十五」式省略数位按 1 计 */
  units: Record<string, number>
  /** 节单位（万/亿）：结算当前节并累加到总数，支持嵌套（一万亿） */
  sectionUnits: Record<string, number>
}

/** 章号与卷名推导配置（文件名 `NNNN-标题`、中文数字一并支持；位数固定不随章数再加位） */
interface ChapterLayoutConfig {
  /** 章号零填充位数（出厂四位） */
  numberDigits: number
  /** 章号与标题之间的合法分隔符 */
  numberSeparators: string[]
}

interface ValidationConfig {
  /** 小说 ID 非法字符正则源 */
  novelIdForbiddenChars: RegexSpec
  /** 条目名非法字符正则源 */
  entryNameForbiddenChars: RegexSpec
  /** 单代理技能绑定条数上限（ipc/skills.ts 绑定保存） */
  maxSkillIds: number
  /** 批量目标描述上限 */
  batchDescriptionMaxLength: number
  /** 搜索/替换入参四处上限 */
  editorMaskMaxLength: number
  editorReplacePathsMax: number
  editorReplaceExcludesMax: number
  editorVisibleLimitsMax: number
  /** 失败消息分类正则源 */
  failureTimeoutPattern: RegexSpec
  failureConfigPattern: RegexSpec
  /** 技能 id kebab 形态（安装入口拦截判据） */
  kebabSkillIdPattern: RegexSpec
  /** 章节源扩展名（scanner 章节判定与标题剥离专供；`正文/x.json` 永不当章节） */
  versionedExtensions: RegexSpec
  /** 版本仓库管辖扩展名（含 .json：档案/注册表/杂项 JSON 入版本历史获回滚能力） */
  versionRepositoryExtensions: RegexSpec
  /** Windows 保留设备名（导入/建档文件名守卫同源） */
  windowsReservedNames: string[]
  /** 安全 ID 形态（流水线/运行/模板 ID 同口径） */
  safeIdPattern: RegexSpec
  /** 流水线区块 ID 形态 */
  blockIdPattern: RegexSpec
  /** 版本 ID 形态（40 位十六进制 git oid） */
  versionIdPattern: RegexSpec
  /** 内容摘要形态（sha256 十六进制；搜索/替换快照 revision 校验共用） */
  contentHashPattern: RegexSpec
  /** 路径分隔符/遍历符检测 */
  pathTraversalPattern: RegexSpec
  /** 技能包 ID 形态（允许中文） */
  skillIdPattern: RegexSpec
  /** 斜杠技能命令形态 */
  slashSkillPattern: RegexSpec
  /** 内置斜杠命令形态（/compact 等命令词与参数提取；与 slashSkillPattern 同构） */
  slashCommandPattern: RegexSpec
  /** 上下文注入的文本文件扩展名匹配 */
  contextTextFilePattern: RegexSpec
  /** 搜索 query 长度上限 */
  queryMaxLength: number
  txtExtPattern: RegexSpec
  /** 日志 source 禁用字符（\r\n\0） */
  logSourceForbiddenPattern: RegexSpec
  /** chunk/CSS 资源加载失败特征文案（路由自愈重载判定） */
  chunkLoadErrorPattern: RegexSpec
  /** 会话 ID / 任务 ID / 版本 ID 长度上限 */
  sessionIdMaxLength: number
  /** 单次会话销毁请求的会话 ID 条数上限（历史条目清空/淘汰的批量面） */
  maxSessionIdsPerDiscard: number
  taskIdMaxLength: number
  versionIdMaxLength: number
  /** 小说名称长度上限 */
  novelNameMaxLength: number
  /** 小说 ID（工作空间目录名）长度上限：文件系统单段名常规上限 */
  novelIdMaxLength: number
  /** 单次删除请求的小说 ID 条数上限（列表页多选删除的批量面） */
  maxNovelIdsPerDelete: number
  /** 作者名长度上限 */
  authorNameMaxLength: number
  /** 供应商名称长度上限（对话与图像供应商共用） */
  providerNameMaxLength: number
  /** 供应商 URL 长度上限 */
  providerUrlMaxLength: number
  /** API Key 长度上限 */
  providerApiKeyMaxLength: number
  /** requireString 缺省长度上限 */
  requireStringDefaultMaxLength: number
  /** 代理 ID 长度上限（IPC requireAgentId） */
  agentIdMaxLength: number
  /** 会话命令名长度上限 */
  commandNameMaxLength: number
  /** 流水线模板 ID 长度上限（与 safeIdPattern 同源） */
  templateIdMaxLength: number
  /** IPC 对话类字符串长度上限 */
  chatTextMaxLength: number
  /** 单条日志消息长度上限（main 侧 IPC 校验） */
  logMessageMaxLength: number
  /** 渲染层日志转发前截断上限（必须小于 logMessageMaxLength） */
  logForwardedMaxLength: number
  /** 日志 source 长度上限 */
  logSourceMaxLength: number
  /** 批量生成单次目标文件数上限 */
  maxBatchTargets: number
  /** 通知标题/正文长度上限 */
  notificationTitleMaxLength: number
  notificationBodyMaxLength: number
  /** 相对路径长度上限 */
  relativePathMaxLength: number
  /** 版本文件路径长度上限 */
  versionPathMaxLength: number
  /** 技能包内文本文件相对路径长度上限（ipc/skills.ts SKILL_FILE_READ） */
  skillFileReadPathMaxLength: number
  /** 思考档位 id 长度上限（ipc/validation.ts optionalThinkingLevel） */
  thinkingLevelMaxLength: number
}

interface LimitsConfig {
  /** 单个任务最多可追加的追问条数（运行中排队上限；超出后 chat 退回互斥拒绝） */
  maxPendingMessages: number
  /** 每日码字目标上限（字） */
  dailyGoalMaxWords: number
  /** 每日码字目标出厂默认值 */
  dailyGoalDefaultWords: number
  /** 「今日码字」单次增量上限（超过视为基线漂移重置） */
  dailyWordDeltaMax: number
  /** 外部文件选择约束 */
  externalPickMaxDepth: number
  externalPickMaxFileCount: number
  externalPickMaxFileSize: number
  externalPickMaxSkippedRecords: number
  /** 挂载目录的一级条目快照上限（目录实况枚举的截断点，超出部分不进快照） */
  externalMountMaxDirEntries: number
  /** count_words 目录目标的直属文件统计上限（超出部分不统计，响应以 truncated/omitted 标出） */
  countWordsMaxDirEntries: number
  /** 一次性文件范围选择票据有效期（毫秒） */
  selectionTicketTtlMs: number
  /** 工具参数/结果摘要上限（字符） */
  toolSummaryMaxChars: number
  /** 子会话结束摘要上限（字符） */
  subSessionSummaryMaxChars: number
  /** 全局助手流水线确认卡结构树摘要的最大行数（超出截断） */
  pipelineTreeSummaryLines: number
  /** 流水线运行摘要里单个单元 output 的回执截断（字符） */
  pipelineUnitOutputEchoChars: number
  /** 工具绑定确认卡预览里工具权限清单的展示条数（超出以「…」收尾） */
  toolPermissionPreviewCount: number
  /** 自定义目录扫描上限 */
  directoryScanMaxDepth: number
  directoryScanMaxDirs: number
  directoryScanMaxFiles: number
  /** 流式长文本渲染尾部截断窗口（字符） */
  streamingTailMaxChars: number
  /** 跨代理上下文交接的文字稿上限（超出即截断，防无限膨胀的会话把上下文吃满） */
  agentHandoffMaxChars: number
  /** 原子写 rename 重试参数（Windows 杀毒/索引占用窗口） */
  atomicWriteRenameRetries: number
  atomicWriteRetryBackoffMs: number
  /** 上下文用量压力分级阈值（百分比） */
  contextPressureWarningPercent: number
  contextPressureCriticalPercent: number
  /** 代理快捷建议条目数上限（settings 面板与保存校验共用） */
  agentSuggestionsLimit: number
  /** 代理建议单条文案上限 */
  agentSuggestionTextLimit: number
  /** 技能脚本输出截断标记 */
  skillScriptTruncationMark: string
  /** 技能安装回收目录（.trash-*）滚动保留上限 */
  skillTrashRetentionLimit: number
  /** 技能脚本可执行扩展名 */
  skillScriptExtensions: string[]
  /** 技能脚本 env 透传白名单 */
  skillScriptEnvAllowlist: string[]
  /** 深度思考标签集合（流式切分协议；开/闭标签按序匹配，兼容多套标签） */
  thinkOpenTags: string[]
  thinkCloseTags: string[]
  /** 系统提示词注入排序（目录指南注入位置契约） */
  directoryGuideOrder: number
  /** 读取范围系统提示段排序（persona 之后、官方 plan/tool 段之前） */
  readPolicyOrder: number
  /** 章节字数硬约束注入排序（目录指南之后的系统提示上下文优先级） */
  wordCountPolicyOrder: number
  /** 正文格式与产物冲突优先级硬规则段（全代理注入，不依赖可被作者改写的工作空间 AGENTS.md） */
  writingPolicyOrder: number
  /** 文件产出规则注入排序（代理契约之后；仅在 write 已授权时注入） */
  fileOutputOrder: number
  /** max-tokens 续写提示词 */
  outputContinuationPrompt: string
  /** 字数里程碑步长（CodeMirror 行号槽标记间隔） */
  wordMilestoneStep: number
  /** 模型侧单文件读取上限（字节；read 工具与对外 MCP read_file 共用，超限要求分批/换手段） */
  readMaxBytes: number
  /** 官方 read 工具的单次读取行数上限（缺省窗口；同时是 limit 参数上限） */
  readLimit: number
  /** 官方 read 工具的单行渲染字符上限（超长行截断） */
  readMaxLineLength: number
  /** 官方 read 工具触发流式读取的起点（字节；达到即走流式窗口，大文件不整读进内存） */
  readStreamMinSize: number
}

interface SearchConfig {
  /** 命中计数上限（大文档病态成本防护） */
  countMatchesCap: number
  /** 查找单文件大小上限（字节） */
  maxFileSize: number
  /** 查找命中总数上限 */
  maxTotalMatches: number
  /** 查找结果文件数上限 */
  maxResultFiles: number
  /** 查找预览上下文半径（字符） */
  previewRadius: number
  /** 搜索表达式长度上限（字符；灾难性回溯防护的第二道，嵌套量词另有一道形态判定） */
  maxQueryLength: number
}

/** 占位符目录条目（真源 defaults/constants.json pipeline.instructionVariables.items） */
interface InstructionVariableItem {
  /** 占位符名（不含花括号） */
  name: string
  /** 书写形态（含花括号，供编辑器插入按钮展示） */
  syntax: string
  /** 含义 */
  meaning: string
  /** 可用范围说明 */
  available: string
}

interface PipelineConfig {
  /** 区块树深度上限（编译期硬校验；任务区块深度为 1） */
  blockMaxDepth: number
  /** 单元总数上限（编译期硬校验；整书 300 章 x 4 步 = 1200） */
  unitCountMax: number
  /** 单元键长度上限（IPC 入口专门的形态校验；单元键含中文与 `::`，不走安全 ID 口径） */
  unitKeyMaxLength: number
  /** 单元级并发缺省值（1 = 全串行即滚动续写） */
  unitConcurrency: number
  /** 运行历史默认可见条数（展开后全部可见） */
  runsVisibleMax: number
  nameMaxLength: number
  descriptionMaxLength: number
  inputMaxLength: number
  /** 流水线抽屉最小/缺省宽度（px），两者与视口间距取 CSS min() 同源 */
  drawerMinWidth: number
  drawerDefaultWidth: number
  drawerViewportGap: number
  /** 抽屉宽度 localStorage 键 */
  drawerWidthStorageKey: string
  /** 区块树条目数上限 */
  blocksMaxLength: number
  blockIdMaxLength: number
  /** 区块 id 自动派生的候选序号池（1..N）；池耗尽才走时间戳回落 */
  blockIdFallbackPool: number
  instructionMaxLength: number
  /** 编排视图自动落盘的合并窗口：区块树每敲一键就发一次 IPC 会让「指令清空」这类中间态
   *  撞上主进程的非空校验并刷错误提示；合并到停手后再落盘，中间态根本不出口 */
  authoringPersistDebounceMs: number
  /** 运行参数弹窗里改「任务输入」后重算干跑预览的去抖（输入参与编译与指纹） */
  runtimePlanDebounceMs: number
  agentIdMaxLength: number
  /** 声明式输出路径长度上限 */
  pathMaxLength: number
  /** 单个声明输入文件的字节上限（防病态文件撑爆 prompt） */
  inputMaxBytes: number
  /** 单个产物读取的字节上限（非正文产物只读前缀；正文不设上限——格式与字数判定需要全文） */
  artifactReadMaxBytes: number
  /** 单个 task 的 writes 条数上限 */
  writesMaxLength: number
  /** 手动枚举项与清单文件行数上限 */
  itemsMaxLength: number
  /** elapsed 走时 tick 间隔（毫秒） */
  elapsedTickIntervalMs: number
  /** 运行级任务输入的标注块标题（执行器 prompt 注入与对话记录 turn 端同源） */
  taskInputBlockHeader: string
  /** 修复指令/判定上下文注入单文件内容的截断上限 */
  filePreviewMaxChars: number
  /** 单元产出注入下游前的截断上限与后缀 */
  unitOutputMaxChars: number
  unitOutputTruncationSuffix: string
  /** AI 味词库路径（相对工作空间 .inkmind/；技能停用时判定按不可用放行） */
  aiFlavorLexiconPath: string
  /** 编译期自动判定派生的参数（作者不配置）：占位内容筛查词表 */
  autoChecks: {
    /** no-placeholder 判定使用的占位词表（对每份声明产物自动派生） */
    placeholderPatterns: string[]
  }
  /** 单元会话工具禁面（需用户应答的问答工具；闸在宿主层，模型工具面仍无人值守） */
  taskDenyToolNames: string[]
  /** 基础设施失败重试次数（网络/供应商瞬时错误；不含质量修复） */
  infraRetries: number
  /** 网络暂停后的自动重试退避（毫秒，逐次取到末项后保持） */
  networkRetryBackoffMs: number[]
  /** 网络暂停自动恢复的最大次数 */
  maxNetworkAutoResumes: number
  /** 跨进程控制文件（pause/abort）轮询间隔（毫秒） */
  controlPollMs: number
  /** 运行租约心跳间隔（毫秒） */
  leaseHeartbeatMs: number
  /** 租约失效阈值（毫秒）：心跳超过该时长未更新即按崩溃残留处理，防 PID 复用把死运行当活运行 */
  leaseTtlMs: number
  /** 供应商静默停流的进度看门狗：无流式/工具事件超过 idleMs 即中止在途会话并按 infra 重试 */
  promptStall: {
    idleMs: number
    checkIntervalMs: number
    /** 中止原因（{minutes} 替换为 idleMs 的分钟数） */
    reason: string
  }
  /** 运行级 token 预算（maxTokens <= 0 表示禁用；不设执行时长上限） */
  budget: {
    maxTokens: number
  }
  /** 同提示词重复执行的可读原因 */
  repeatExecution: {
    unitReuseReason: string
  }
  /** 一次修复的展示参数 */
  repair: {
    /** 失败原因里逐条列出的缺陷条数上限 */
    failureReasonMaxItems: number
  }
  /** 供应商限流自适应并发闸 */
  providerGate: {
    minConcurrency: number
    maxConcurrency: number
    rateLimitBackoffMs: number
    recoverAfterSuccesses: number
    rateLimitMarkers: string[]
    /** 并发满载（无退避窗口）时的槽位轮询间隔（毫秒）；过小会在大量待执行单元排队时忙等 */
    slotPollMs: number
  }
  runtime: PipelineRuntimeConfig
  /** 指令内可用占位符目录（渲染层编辑器与替换规则同源，改目录即改替换范围） */
  instructionVariables: { items: InstructionVariableItem[] }
  /** 区块树编辑器 / 运行时时间线 / 单元详情的中文文案 */
  ui: Record<string, string>
}

/** 代理快捷建议段（目前仅设置面板 UI 文案；条目/文案上限在 limits 段，出厂默认表在 defaultAgentSuggestions 段） */
interface AgentSuggestionsConfig {
  /** 设置面板 UI 文案（取值真源 defaults/constants.json agentSuggestions.ui） */
  ui: AgentSuggestionsUiText
}

/** 代理快捷建议设置面板文案（AgentSuggestionsPanel 专用；键位对齐 SelectionActionsUiText；
 *  {count}/{max}/{label}/{agent}/{agents}/{names} 为占位符，消费方函数式替换防 $ 序列注入） */
interface AgentSuggestionsUiText {
  alertTitle: string
  alertBody: string
  countSummary: string
  agentField: string
  save: string
  restoreDefaults: string
  addItem: string
  retry: string
  loadFailed: string
  emptyGuide: string
  moveUp: string
  moveDown: string
  textPlaceholder: string
  emptyText: string
  remove: string
  removeConfirm: string
  unnamed: string
  newItemText: string
  restoreConfirmTitle: string
  restoreConfirmContent: string
  cancel: string
  restoredOk: string
  restoreFailed: string
  savedOk: string
  saveFailed: string
  retrySave: string
  minOneItem: string
  emptyTexts: string
  textsOverLimit: string
  /** 代理点名装饰（「{agent}」引用与「、」连接符）：minOneItem 的 {agents} 由两者拼装 */
  agentQuoteTemplate: string
  agentListSeparator: string
}

interface EditorConfig {
  /** 大纲自动折叠延时（毫秒） */
  outlineCollapseDelayMs: number
  /** 缩放 token 字号下限（px） */
  scaledTokenMinPx: number
  /** 图编辑器会话内 undo/redo 本地栈上限（条） */
  localHistoryLimit: number
  /** 自动保存防抖（毫秒） */
  saveDebounceMs: number
  /** 编辑模式徽标/占位符/aria 文案（键 = EditorFileMode：txt/markdown/json） */
  modeLabels: Record<string, string>
  modePlaceholders: Record<string, string>
  modeAria: Record<string, string>
  /** 全局搜索输入防抖（毫秒） */
  searchInputDebounceMs: number
  /** 替换前「待补搜」收敛循环的最大轮次：用户在收敛窗口持续键入时按最后一轮输入定稿 */
  replaceConvergeMaxRounds: number
  /** 字号落盘防抖（毫秒） */
  fontSizeSaveDebounceMs: number
  /** 文件树刷新防抖（毫秒） */
  treeRefreshDebounceMs: number
  /** mermaid 渲染防抖（毫秒） */
  mermaidRenderDebounceMs: number
  /** 聊天气泡流式 markdown 的合帧步长（字符）：尾段增量未达该步长时沿用上一次 HTML，避免逐 token 重解析 */
  chatStreamMarkdownMinChars: number
  /** 预览渲染防抖（毫秒）：markdown 预览从即时 computed 改为 watch + debounce 的窗口 */
  previewRenderDebounceMs: number
  /** 分屏双向同步滚动的防回环抑制窗口（毫秒） */
  splitScrollSyncMs: number
  /** 分屏布局尺寸纪律（px）：两侧最小宽度、中缝宽度、阈值迟滞量 */
  split: {
    /** 编辑侧最小宽度 */
    minEditorWidth: number
    /** 预览侧最小宽度 */
    minPreviewWidth: number
    /** 中缝（可拖拽分隔条）宽度 */
    dividerWidth: number
    /** split 进退阈值迟滞量：进入需 ≥ 阈值 + 迟滞，退化需 < 阈值 */
    hysteresis: number
  }
  /** 插入表格选择器的行列上限（交互规格：超出此规模用手写语法更省事） */
  tablePicker: {
    rows: number
    cols: number
  }
  /** 预览滚动→大纲高亮节流窗口（毫秒）与越线容差（px） */
  outlineSyncThrottleMs: number
  outlineSyncTopTolerancePx: number
  /** 三区域字号下限/上限/默认值（px） */
  editorFontSizeMin: number
  editorFontSizeMax: number
  editorFontSizeDefault: number
  sidebarFontSizeMin: number
  sidebarFontSizeMax: number
  sidebarFontSizeDefault: number
  timelineFontSizeMin: number
  timelineFontSizeMax: number
  timelineFontSizeDefault: number
  /** 右键菜单预估尺寸与视口钳制（px） */
  treeMenuEstimatedWidth: number
  treeMenuHeightFull: number
  fileTabsMenuEstimatedWidth: number
  fileTabsMenuEstimatedHeight: number
  editorMenuEstimatedWidth: number
  editorMenuEstimatedHeight: number
  aiSubmenuEstimatedWidth: number
  pathSubmenuEstimatedWidth: number
  /** 复制路径子菜单值列展示长度上限（超出头部省略、尾部关键段保留） */
  pathSubmenuValueMaxLength: number
  contextMenuViewportMargin: number
  /** 选区悬浮栏视口钳制（px） */
  selectionBarFallbackHalfWidth: number
  selectionBarTopMin: number
  selectionBarTopGap: number
  selectionBarBottomMargin: number
  /** 文件内查找命中计数去抖（毫秒） */
  refreshCountDebounceMs: number
  /** 中止按钮闩锁超时（毫秒）：中止请求发出后的反馈等待窗口 */
  abortLatchTimeoutMs: number
  /** 任务进度播报间隔（毫秒） */
  progressAnnounceIntervalMs: number
  /** 字号缩放中央 HUD（IDEA 式）：停留时长（毫秒），HUD 只展示当前字号数字 */
  fontSizeHudDurationMs: number
  /** 编辑区 UI 文案（{count} 等占位符由消费方 interpolate 注入） */
  ui: {
    /** 全局替换完成报告中命中数达上限的截断提示（{count} = 被截断文件数） */
    replaceTruncatedNote: string
  }
}

/** 整书导出段（真源 defaults/constants.json bookExport 段：目录树菜单项/保存对话框/回执文案） */
interface BookExportConfig {
  /** 目录树「正文」右键菜单项文案（书级操作，非文件级） */
  menuLabel: string
  /** 命令面板条目描述（Ctrl+P 的搜索/说明行） */
  paletteDescription: string
  /** 主进程保存对话框标题 */
  dialogTitle: string
  /** 保存对话框过滤器名 */
  filterName: string
  /** 导出文件扩展名（不含点） */
  fileExtension: string
  /** 导出成功提示（{path} = 落盘绝对路径） */
  successToast: string
  /** 导出失败 toast 兜底文案 */
  failedToast: string
  /** 正文目录无可导出章节时的中文错误原因 */
  emptyBook: string
}

interface PomodoroConfig {
  /** 完成闪烁持续时长（毫秒） */
  completionFlashMs: number
  defaultWorkMinutes: number
  defaultBreakMinutes: number
  maxMinutes: number
  /** 计时器 tick 间隔（毫秒） */
  tickIntervalMs: number
}

interface LogConfig {
  /** 日志文件名前后缀（prune 匹配同源） */
  filePrefix: string
  fileSuffix: string
  /** 每日日志保留天数 */
  retentionDays: number
  /** 初始化前内存环形缓冲容量 */
  bufferCapacity: number
  /** 落盘微批窗口（毫秒） */
  batchWindowMs: number
}

interface UiMessagesConfig {
  /** 条目锁定提示（自身锁定 / 祖先目录锁定 / 新建 / 删除 / 移动 / 粘贴） */
  entryLocked: string
  novelPathNeedsPrefix: string
  entryLockedByDirectory: string
  entryCreateInLockedDirectory: string
  entryDeleteLocked: string
  entryDeleteLockedByDirectory: string
  entryDeleteContainsLocked: string
  entryMoveLocked: string
  entryMoveContainsLocked: string
  entryPasteLocked: string
  /** 条目名无效/分隔符/非法字符/路径无效四键 */
  entryNameInvalid: string
  entryNameSeparator: string
  entryNameInvalidChars: string
  entryPathInvalid: string
  /** 副本后缀（持久化进磁盘文件名） */
  copySuffix: string
  /** 崩溃覆盖层文案（preload 注入 C() 读取） */
  crashOverlayMessage: string
  crashOverlayReload: string
  /** 图片预览失败文案（读盘失败/目标不是文件/未知错误） */
  imagePreviewMissing: string
  imagePreviewNotFile: string
  imagePreviewFailed: string
  /** 流水线运行态通知/拒绝文案（与 main 拒绝 reason 同源） */
  pipelineRunNotAccepted: string
  pipelineAbortFinished: string
  pipelineSubscribeFailed: string
  pipelineRunCompleted: string
  pipelineRunPartial: string
  pipelineRunFailed: string
  pipelineRunAborted: string
  pipelineRunPaused: string
  pipelinePauseUnavailable: string
  pipelineResumeUnavailable: string
  /** 批量生成缺任务 ID 诊断文案 */
  batchMissingTaskId: string
  /** 失败消息分类前缀（超时/配置/通用） */
  failureTimeoutPrefix: string
  failureConfigPrefix: string
  failureGenericPrefix: string
  /** AI 全局互斥占用提示（发起端守卫） */
  aiMutexBusy: string
  /** AI 任务运行中的全局替换互斥提示（执行前守卫，与 aiMutexBusy 同族的场景变体） */
  aiMutexGlobalReplace: string
  /** 命令面与会话互斥共用 beginCommand 守卫的占用提示 */
  aiMutexCommand: string
  /** 命令转录文案（官方 command-input / GenericCommandCard） */
  commandInputAria: string
  commandDone: string
  commandFailed: string
  /** 文件被锁定时拒绝修改的提示（AI 写执法与渲染层各保存入口共用同一文案） */
  fileLockedEditRefused: string
  /** 保存进行中的动作让位提示（重新加载/保留版本/保存/重试共用模板，{action} 为动作名） */
  saveBusyAction: string
  /** 待送达消息总量上限提示 */
  pendingQueueFull: string
  /** 插话待送达徽标提示 */
  pendingSteerHint: string
  /** 运行中不支持的请求形态（改写/批量/临时模型）提示 */
  pendingNeedsIdle: string
  /** 待送达管理动作与提示（提升为插话/改为排队/撤回及结果反馈） */
  pendingPromote: string
  pendingPromoteHint: string
  pendingDemote: string
  pendingDemoteHint: string
  pendingCancel: string
  pendingCancelHint: string
  /** 结束后发送条目徽标与提示 */
  pendingAfterTag: string
  pendingAfterHint: string
  pendingDemoted: string
  pendingPromoted: string
  pendingCancelled: string
  pendingAlreadyDelivered: string
  pendingCrossSession: string
  /** 收尾窗口内插话无法改派：如实回报「将按原计划送达」，不误报「已送达」（台账仍在、收尾后按插话补投） */
  pendingFinalizing: string
  pendingResumeFailed: string
  /** 回退到已生效消息（fork atSeq）文案：在途拒绝 / 目标无效 / 无可回退历史 / 清退排队 */
  forkBusy: string
  forkNoTarget: string
  forkNoHistory: string
  forkPurgedPending: string
  /** 已重新加载磁盘版本 */
  editorDiskVersionReloaded: string
  /** 已保留你的版本并覆盖磁盘新内容 */
  editorKeptMyVersion: string
  /** 未找到对应标签页，无法在文件树中定位 */
  editorTabNotFoundLocate: string
  /** 返回小说列表失败，请重试 */
  showListFailed: string
  /** 打开设置失败，请重试 */
  showSettingsFailed: string
  /** 请先打开要重写的文章。 */
  rewriteRequiresOpenArticle: string
  /** 不能将目录粘贴到其自身或子目录内 */
  pasteIntoSelfDenied: string
  /** 该文件非文本格式，仅支持文本文件格式的预览 */
  previewTextFileOnly: string
  /** 无未保存修改 */
  noUnsavedChanges: string
  /** 保存未成功，操作已取消 */
  saveCancelledNotSaved: string
  /** 内容不能为空 */
  diffContentEmptyDenied: string
  /** 右栏内容与当前磁盘一致，无改动可写入；如不需要本次恢复请关闭对比 */
  diffNoChangesToWrite: string
  /** 版本改动为只读留档，切到「恢复预览」后可编辑并保存 */
  versionReadonlyArchive: string
  /** 文件正在被其他程序持续修改，本次恢复未生效，请稍后重试 */
  restoreBlockedByExternalLock: string
  /** 未找到活动运行，无法中止；正在重新同步流水线状态 */
  pipelineNoActiveRunAbort: string
  /** 当前没有正在生成的 AI 任务 */
  noActiveAiTask: string
  /** 所选文件过大，已跳过。 */
  attachFileSkippedSizeExceed: string
  /** 所选文件无法读取，已跳过。 */
  attachFileSkippedUnreadable: string
  /** 不支持的文件类型，已跳过。 */
  attachFileSkippedUnsupportedType: string
  /** 所选文件夹无法读取，已跳过。 */
  attachFolderSkippedUnreadable: string
  /** 仅 Markdown 文件支持预览 */
  markdownPreviewOnly: string
  /** 排队区汇总条文案（数量与标题占位符由渲染层替换） */
  pendingQueueDock: string
  pendingQueueDockTitle: string
  /** 会话命令不能排队发送的提示 */
  commandCannotQueue: string
  /** 运行态发送方式菜单与提示行（插话/排队/结束后发送三档） */
  deliveryMenuLabel: string
  deliverySteerSend: string
  deliveryQueueSend: string
  deliveryAfterSend: string
  deliveryHint: string
  /** AI 互斥占用入口短提示（选区动作/文章重写） */
  aiMutexEntry: string
  messageActionBusy: string
  /** 批量运行中全量中止入口拦截提示 */
  batchRunningAbort: string
  /** 批量生成终态通知（{failed}/{completed}/{total} 占位） */
  batchGenerateFailed: string
  batchGenerateCompleted: string
  /** 批量中止未确认/失败提示（{reason} 占位） */
  batchAbortUnconfirmed: string
  batchAbortFailed: string
  /** 会话控制重入拦截与拒绝文案（命令在途/轮换被拒/切换代理被拒与失败） */
  commandInFlightNewSession: string
  newSessionBusy: string
  newSessionRotateFailed: string
  commandInFlightSwitchAgent: string
  commandInFlightSwitchSession: string
  /** 切历史会话的中止等待窗里新受理了对话任务：拒绝切换（新任务未被中止，切走会孤儿化） */
  switchSessionTaskStarted: string
  switchAgentBusy: string
  switchAgentFailed: string
  sessionRotatedRetry: string
  /** 会话修剪提示（历史被压缩以释放上下文的唯一可见通道） */
  sessionPruned: string
  /** 上下文窗口溢出（官方 CONTEXT_WINDOW_EXCEEDED 归一后的可执行提示：压缩 / 换更大窗口模型） */
  contextWindowExceeded: string
  /** 全局变更执行成功但结果缺少 message 时的兜底文案（不得回落失败前缀） */
  actionCompleted: string
  /** 视觉标签（档案/字段注册表等）下命令面板不适用命令的可感知提示 */
  editorVisualCommandUnsupported: string
  /** 预览/对比标签下查找替换不适用（命令入口的可感知提示） */
  editorFindUnavailableInView: string
  /** 没有任何打开的文件时查找替换不可用（快捷键入口的可感知提示，与命令入口同一口径：
   *  不可用必须可感知，静默失败会被当成按键失灵） */
  editorFindNoOpenTab: string
  /** 磁盘分叉未裁决时拦截保存的可感知提示（保存路径与写冲突路径共用一句） */
  editorDiskDivergenceSaveBlocked: string
  /** 正文目录缺失（整书导出/批量生成入口的可感知提示） */
  editorBodyDirMissing: string
  /** 「工作空间未初始化」错误文案（main 抛出与渲染层全等比较共用） */
  workspaceNotReady: string
  /** 原稿缺失拒绝文案（import_novel 执行器与挂载通道共用） */
  importExternalNoSources: string
  /** 原稿路径数超限（置备桥与全局工具共用同一文案） */
  importExternalSourcesExceeded: string
  /** 原稿路径无效（非字符串/空白/非绝对路径共用同一文案） */
  importExternalInvalidPath: string
  /** 对话流内问答卡文案（官方 ask_user_question 工具的宿主呈现） */
  questionCardTitle: string
  questionSubmit: string
  questionCustomPlaceholder: string
  questionCancelled: string
  questionCancelledByUser: string
  /** 问答卡体高度上限（像素）：题数多/选项描述长时卡内滚动，提交行 sticky 常驻可点 */
  questionCardMaxHeightPx: number
  /** 通用提示 toast 时长（毫秒） */
  toastDurationMs: number
  /** 文件树「复制路径」成功提示（IDEA 同构：复制后无回显，toast 是唯一反馈） */
  pathCopied: string
  /** 文件树「复制路径」失败提示（剪贴板 API 不可用/被拒） */
  pathCopyFailed: string
  /** 新建条目重名拒绝文案（create-entry 预检） */
  entryCreateExists: string
  /** 斜杠技能未命中可用技能时的可见提示（三个宿主共用同一文案） */
  slashSkillUnmatched: string
  /** 确认卡加载失败行的重试钮文案（交互坞与全局助手共用同一真源） */
  retryActions: string
  /** 字符完整性命中后的重生成提示（textIntegrityMessage 逐条 finding 呈现时追加） */
  textIntegrityRerunHint: string
  /** 章节草稿查询失败（已提交/放弃/不存在，或任务生命周期已结束） */
  chapterDraftNotFound: string
  /** 草稿归属不符（来自另一本书 / 另一次并发任务）——append / commit / abort 三个动词共用 */
  chapterDraftNotOwned: string
  /** 段落因字符完整性被拒（{issues} 为 textIntegrityMessage 逐条拼接） */
  chapterDraftBlocked: string
  /** 连续拒收达上限的硬停提示（{count} 为上限取值） */
  chapterDraftHardStop: string
  /** 提交后字数落在区间外（{words}/{min}/{max}） */
  chapterDraftCommitRangeMiss: string
  /** chapter_begin 收到非正文路径 */
  chapterDraftBeginRefused: string
  /** chapter_begin 目标文件已有其他任务在途草稿（静默覆盖即数据丢失，显式拒绝） */
  chapterDraftBeginBusy: string
  /** 草稿正在提交落盘（提交期间关闭追加/放弃/重开/再次提交，避免同一草稿并发改状态） */
  chapterDraftCommitting: string
  chapterDraftConflictRebased: string
  /** 目标文件正被另一任务整篇写入或定向修补（同一路径同一时刻只允许一个写入方） */
  chapterTargetBusy: string
  /** 空草稿提交 */
  chapterDraftEmpty: string
  /** 空段落拒收（纯空白块） */
  chapterDraftBlockEmpty: string
  /** 单段落超长（{max}） */
  chapterDraftBlockTooLarge: string
  /** chapter_write 命中同路径在途草稿（两条写入车道会互相覆盖） */
  chapterWriteDraftInFlight: string
  /** 整章内容字符完整性不过（{issues}），本次写入未落盘 */
  chapterWriteBlocked: string
  /** write 工具收到正文路径时的改道提示（指向章节事务动词） */
  writeRefusesBodyPath: string
  /** write 收到剧本正文路径时的改道提示（指向剧本事务动词） */
  writeRefusesScriptPath: string
  /** chapter_patch 命中同路径在途草稿（两条写入车道会互相覆盖） */
  chapterPatchDraftInFlight: string
  /** 补丁数组为空 */
  chapterPatchEmpty: string
  /** 补丁行区间非法（{range} 行区间、{reason} 原因） */
  chapterPatchRangeInvalid: string
  /** 补丁行区间重叠（{a}-{b} 与 {c}-{d}） */
  chapterPatchOverlap: string
  /** 补丁行区间未落在任何自然段上 */
  chapterPatchNoParagraph: string
  /** 目标正文没有任何段落可补 */
  chapterPatchNothing: string
  /** 补丁内容字符完整性不过（{issues}），本次修补未落盘 */
  chapterPatchBlocked: string
  /** 文件操作原生错误码 → 中文文案 */
  entryOpErrors: Record<string, string>
  /** 文件缺失归一文案（file-ops 读盘 ENOENT 归一抛出；渲染层「文件已被删除」判定与 main 抛出共用同一真源，
   *  同 workspaceNotReady 的 main 抛出/渲染层比较口径——Electron 不跨 IPC 保留 Error.code） */
  fileMissing: string
  /** 落盘成功但版本历史写入失败的哨兵前缀（version-repository 与写入车道全等比较共用） */
  writeOkHistoryFailed: string
  /** 写入前漂移拒绝文案（CAS 写入车道与版本仓库拒绝共用，须逐字一致） */
  writeConflictDetected: string
  /** 本轮未观察到目标内容（文件已存在但模型没读过）时的拒绝文案：官方 FS_NOT_OBSERVED 同口径 */
  writeTargetNotObserved: string
  /** 大纲 CAS 回写被拒（STALE_OUTLINE）的错误文案：主进程抛错与渲染层识别/提示共用同一份 */
  outlineStaleConflict: string
  /** 小说卡片作者位回落全局默认名时的后缀标记（仅展示态视觉区分，不进编辑链路） */
  novelCardAuthorFallbackSuffix: string
}

/** 批量生成指令模板段（模型指令骨架，占位 {count}/{path}/{description}/{instruction}） */
interface BatchGenerateConfig {
  instructionHeader: string
  targetLine: string
  targetDescription: string
  instructionLine: string
}


interface WindowBoundsConfig {
  maxCoordinate: number
  maxDimension: number
  minVisibleRatio: number
}

interface RoutesConfig {
  /** 路由标题文案（main 窗口标题与 meta.title 同源） */
  titles: { novelList: string; welcome: string; novelWorkspace: string; settings: string }
  settings: string
  novelPrefix: string
  /** 首次使用导航路由（未配置工作空间时的强制门禁页） */
  welcome: string
  /** 编辑区 diff 标签 id 前缀（版本对比） */
  diffTabVersionPrefix: string
}

/** 章节标题查重段（工具说明与写前拒绝文案；真源 defaults/constants.json chapterTitleUniqueness 段） */
interface ChapterTitleUniquenessConfig {
  toolDescription: string
  scopeDescription: string
  invalidScopeMessage: string
  failureMessage: string
  duplicateMessage: string
}

/** 章节标题行装配段（正文第 1 行「第N章 标题」由宿主导出；真源 defaults/constants.json writing.chapterTitle 段） */
interface ChapterTitleConfig {
  /** 序号数字形式：arabic = 第1章（网络平台主流，四位数章号短一截）/ chinese = 第一章（出版与传统书稿体例）。
   *  一书之内不混用两种形态（GB/T 15835「同类别同形式」）。 */
  numberStyle: 'arabic' | 'chinese'
  /** 序号前缀（第） */
  prefix: string
  /** 序号量词（章；亦可用 节/回/话，需与正文标题行判定口径同步） */
  suffix: string
  /** 序号与标题之间的分隔（一个半角空格） */
  separator: string
}

/** 上下文压缩段（摘要模型设置入口）：官方 dsh-compaction-basic 的 summarization 对
 *  （空对 = 跟随最近一次路由请求的模型，官方默认；非空时两项必须成对出现） */
interface CompactionConfig {
  /** settings.yaml 分节键（摘要模型；键 summarizationProvider / summarizationModel） */
  settingsNamespace: string
  /** 设置页「上下文压缩」面板文案（真源 defaults/constants.json compaction.ui 段） */
  ui: {
    subtitle: string
    followLabel: string
    followHint: string
    customLabel: string
    modelPlaceholder: string
    needModel: string
    save: string
    saved: string
    loadFailed: string
    saveFailed: string
    reloadFailed: string
  }
}

/** 剧本轨道种子文件（首次开启剧本创作时落盘；已存在不覆盖） */
interface ScreenplaySeedConfig {
  settingsTemplate: string
  characterTemplate: string
  continuityTemplate: string
}

/** 短剧/剧本写作参数（单集时长、字数、场数区间；剧本工具、体检与流水线判定共用） */
interface ScreenplayWritingConfig {
  /** 集序显示模板（{n} 为集号） */
  unitLabel: string
  /** settings.yaml 分节内单集时长区间的键名（值恒为「下限-上限」秒） */
  episodeSecondsKey: string
  /** 出厂缺省单集时长区间（秒） */
  defaultEpisodeSeconds: string
  /** settings.yaml 分节内单集字数区间的键名 */
  episodeWordsKey: string
  /** 出厂缺省单集字数区间 */
  defaultEpisodeWords: string
  /** settings.yaml 分节内单集场数区间的键名 */
  sceneCountKey: string
  /** 出厂缺省单集场数区间 */
  defaultSceneCount: string
  /** settings.yaml 分节内单场时长区间的键名 */
  sceneSecondsKey: string
  /** 出厂缺省单场时长区间（秒；一般 15 秒以内） */
  defaultSceneSeconds: string
  /** 时长估算语速（字/分钟） */
  wordsPerMinute: number
}

/** 写作段（章节字数区间硬约束：区间在「设置 → 模型工具 → 写作参数」维护，由 count_words 与写入回执自动核对） */
interface WritingConfig {
  /** settings.yaml 分节键（写作参数；章节字数区间） */
  settingsNamespace: string
  /** 分节内章节字数区间的键名（值恒为「下限-上限」） */
  chapterWordsKey: string
  /** 出厂缺省区间（落盘缺失/非法时回退；形态自身必须合法） */
  defaultChapterWords: string
  /** 区间分隔符（值恒为「下限<sep>上限」） */
  rangeSeparator: string
  /** 区间上限的合法最大值（防误填撑爆体检与工具回执语义） */
  rangeMaxValue: number
  /** 字数硬约束注入文案（静态政策；区间由 count_words 与写入回执自动核对） */
  wordCountInstruction: string
  /** 正文格式与产物冲突优先级硬规则文案（全代理系统提示段） */
  writingPolicyInstruction: string
  /** 章节段落缩进（两个全角空格 U+3000；装配器施加，正文体检的缩进相关判定同此口径） */
  bodyIndent: string
  /** 章节标题行装配（序号取自文件名的章号，标题取自文件名标题段或模型首行） */
  chapterTitle: ChapterTitleConfig
  /** 剧本写作参数（单集时长、单集字数、单集场数与单场时长区间、时长估算语速） */
  screenplay: ScreenplayWritingConfig
  /** 写作参数校验文案（真源 defaults/constants.json writing.ui 段；面板已并入模型工具页，
   *  仅保留 writing-range 区间校验实际消费的消息） */
  ui: Record<string, string>
}

/** 审批段（官方权限预设四档：文件沙箱模式 × 审批策略，宿主在写入口与派发前执法） */
interface ApprovalConfig {
  /** settings.yaml 分节键 */
  settingsNamespace: string
  /** 出厂缺省权限模式（read-only / workspace-write / danger-full-access / auto） */
  defaultMode: string
  /** 需要审批的工具名（有副作用、且没有自身的确认卡入口） */
  manualToolNames: string[]
  /** 模式展示名（键集即档位全集，取值即官方 preset 机器值） */
  modes: Record<string, string>
  /** 档位 → 官方 SandboxMode 词汇（`auto` 无沙箱，映射到 danger-full-access） */
  sandboxMode: Record<string, string>
  /** 需要显式风险确认的实验性档位 */
  experimentalModes: string[]
  /** 实验档在菜单里的角标文案（官方 EXP） */
  expBadge: string
  /** `auto` 档模型审查的回复长度上限（只要一个词，但要给推理型模型的思考段留出预算：
   *  实测免费推理模型在 32/128 token 下把预算全花在思考上、正文为空 → 裁决恒解析失败、
   *  整档静默退化为「每次都转人工」；512 起正文稳定产出） */
  autoReviewMaxTokens: number
  /** auto 档审查调用的硬超时：审查器与主任务共用模型通道，卡死时不能拖住整个工具派发 */
  autoReviewTimeoutMs: number
  /** 选择器、风险确认与保存回执文案 */
  ui: Record<string, string>
  /** 审批卡文案（工具名/原因/允许/拒绝） */
  card: Record<string, string>
}

/** 对话面板文案段（手柄无障碍名与交互坞/折叠条文案；真源 defaults/constants.json ui.chatPanelUi 段） */
interface ChatPanelUiConfig {
  collapsePanel: string
  resizeHandleAria: string
  /** 交互坞无障碍名（坞内承载授权确认卡与问答卡） */
  dockAria: string
}

/** 画布右键菜单版式（思维导图 / 角色关系图 / 时间轴共用；真源 defaults/constants.json ui.contextMenu 段） */
interface ContextMenuConfig {
  /** 菜单估算宽度（px） */
  widthPx: number
  /** 菜单单项估算高度（px） */
  itemHeightPx: number
  /** 与容器边缘的最小间距（px） */
  marginPx: number
  /** 菜单单侧上下内边距（总高 = 项数 × itemHeightPx + paddingYpx × 2） */
  paddingYpx: number
}

/** 消息操作菜单文案段（悬停操作条与右键菜单共用；真源 defaults/constants.json ui.chatMessageActions 段） */
interface ChatMessageActionsConfig {
  /** 右键菜单无障碍名 */
  menuAria: string
  /** 菜单视口钳制的预估宽（px） */
  menuEstimatedWidthPx: number
  /** 菜单单项预估高（px） */
  menuItemHeightPx: number
  /** 菜单与视口边缘的最小间距（px） */
  menuViewportMarginPx: number
  copy: string
  copyTitle: string
  /** 复制成功离散提示 */
  copyDone: string
  /** 复制失败离散提示（剪贴板不可用） */
  copyFailed: string
  edit: string
  editTitle: string
  /** 就地编辑输入框占位（Enter 语义随行文案） */
  editPlaceholder: string
  editCancel: string
  editSend: string
  rewind: string
  rewindTitle: string
  regenerate: string
  regenerateTitle: string
  branch: string
  branchTitle: string
  /** 回退成功提示（提示词已回填输入框） */
  rewindDone: string
  /** 分支成功提示（提示词已回填新会话输入框） */
  branchDone: string
  /** 忙时四动作置灰的悬浮说明 */
  busyTitle: string
  /** 文件影响面板标题 */
  impactTitle: string
  /** 影响面板摘要（{messages} 条消息 / {files} 个文件） */
  impactSummary: string
  /** 同时回滚文件选项 */
  impactRollbackOption: string
  /** 保留文件仅丢弃对话选项 */
  impactKeepOption: string
  impactConfirm: string
  impactCancel: string
  /** 选择保留文件后的提示（{files} 个文件） */
  impactKeptFiles: string
  /** 列表窗降级说明（无编辑器链路，无法安全回滚） */
  impactGaNote: string
  /** 单文件版本恢复入口（文件变更卡行内按钮） */
  restoreVersion: string
  restoreVersionTitle: string
  /** 错误气泡无 failureReason 时的兜底文案 */
  sendFailedFallback: string
  /** 截断提示主体与「可回复继续」后缀（只读视图不带后缀） */
  truncatedHint: string
  truncatedHintResume: string
  /** 用户中止的中性提示与流式中的读屏播报 */
  turnAborted: string
  respondingAria: string
}

/** 版本历史文案段（回滚本次落盘一族；真源 defaults/constants.json ui.versionHistory 段） */
interface VersionHistoryUiConfig {
  rollbackBatch: string
  rollbackBatchTitle: string
  /** {count} = 本次落盘涉及的文件数 */
  rollbackBatchBody: string
  /** {restored} = 已恢复文件数 */
  rollbackBatchDone: string
  /** {restored} / {skipped} */
  rollbackBatchPartial: string
}

/** 对话面板段（左侧保底与交互坞高度上限；真源 defaults/constants.json ui.chatPanel 段） */
interface ChatPanelConfig {
  /** 小说列表保底宽：列表窗口右侧面板的可用上限由此反推（列表窗此前无左侧保底，面板只能靠 maxWidth 收窄）。
   *  取值依据：工具条单行最紧凑态（含全部控件与可用搜索框）实测约 580px，加左右外边距 64 与容错留 ~700px——
   *  低于此值时工具条会被裁剪（「扫描工作空间」等尾部控件丢失）。窗口 minWidth 1280 下：保底 + 面板缺省 560 + 手柄 5 = 1265 ≤ 1280，
   *  面板仍可达缺省宽并小幅拖宽（上限 575）。 */
  listMinWidthPx: number
  /** 交互坞绝对高度上限 */
  dockMaxHeightPx: number
  /** 交互坞高度视口占比上限（矮面板下让位给消息流与输入区） */
  dockMaxHeightRatio: number
}

/** 章节事务段（正文段落级产出的尺寸与硬停上限，全部为闸门阈值） */
/** 系统命令工具的执行预算（超时、输出内存上限、溢写落盘上限、进程组终止宽限） */
interface ShellConfig {
  /** 默认超时（毫秒） */
  timeoutMs: number
  /** 单次调用允许请求的最大超时（毫秒） */
  maxTimeoutMs: number
  /** 进程组终止宽限（毫秒）：中止或超时后 provider 收尾的等待窗口 */
  graceMs: number
  /** 单流（stdout/stderr 各自）内存保留上限（字节），超出只保留尾部 */
  maxOutputBytes: number
  /** 完整流溢写文件的字节上限，超过即丢弃溢写文件 */
  maxSpillBytes: number
  /** 是否向模型暴露 run_in_background（后台任务控制族未挂载时保持 false，超时即杀） */
  runInBackground: boolean
}

interface ChapterDraftConfig {
  /** 单段落字符上限（超限即拒收，促模型拆分而非一次性长生成） */
  maxBlockChars: number
  /** 连续拒收达此次数即硬停（防死循环；模型须改变策略） */
  maxConsecutiveRejections: number
}

/** 变更文件列表段（官方 ChangedFiles 卡片文案；真源 defaults/constants.json fileChanges 段） */
interface FileChangesConfig {
  editedCount: string
  editedSingle: string
  added: string
  deleted: string
  allFiles: string
  collapse: string
  openReview: string
  viewDiff: string
  previewHint: string
  diffLoading: string
  diffError: string
  diffMissing: string
  diffCreated: string
  diffDeleted: string
  diffUnchanged: string
  diffTruncated: string
  restore: string
  restoreBatch: string
  close: string
  retry: string
}

/** 问答卡段（提问者标注与提交失败文案；真源 defaults/constants.json questionCard 段） */
interface QuestionCardConfig {
  askerPrefix: string
  askerTitle: string
  hostList: string
  hostNovel: string
  /** 作答未送达时的卡内回执（表单保留可重试，不再假报「已提交」） */
  submitFailed: string
  customPlaceholder: string
  navPrev: string
  navNext: string
  minimize: string
  maximize: string
  cancel: string
  skip: string
  next: string
  submitting: string
  unanswered: string
  incomplete: string
  unavailable: string
  cancelFailed: string
  skippedNote: string
}

/** 子会话视图段（占满式子代理内部会话的面包屑与「回复子会话」入口文案） */
interface SubSessionViewConfig {
  backToMain: string
  depthTitle: string
  depthLabel: string
  copy: string
  copyDone: string
  copyEmpty: string
  runningEmpty: string
  empty: string
  replyPlaceholder: string
  replySubmit: string
}

/** 图像生成段（封面图片生成：供应商协议、尺寸/张数上限、落盘与提示词约束模板） */
interface ImageGenerationConfig {
  /** Google 官方图像协议端点 */
  googleOfficialBaseUrl: string
  /** 支持的图像供应商线协议（设置面板选项与保存校验同源） */
  apiTypes: string[]
  /** 线协议 → 中文标签 */
  apiTypeLabels: Record<string, string>
  /** 单次生成请求超时（毫秒） */
  timeoutMs: number
  /** 测试连接请求超时（毫秒） */
  testConnectionTimeoutMs: number
  /** 单次生成候选张数上限 */
  maxCandidates: number
  /** 缺省生成尺寸（宽x高） */
  defaultSize: string
  /** 尺寸白名单（宽x高，保存/调用双侧校验） */
  sizePresets: string[]
  /** 缺省落盘目录（小说工作空间相对路径） */
  outputDir: string
  /** 文件名模板（{timestamp} 占位） */
  fileNameTemplate: string
  /** mediaType → 扩展名映射（落盘文件命名） */
  mediaTypes: Record<string, string>
  /** 编辑区图片预览读取上限（字节） */
  maxFileSizeBytes: number
  /** 图片相册式预览的最小/最大缩放倍率与步进 */
  previewMinScale: number
  previewMaxScale: number
  previewZoomStep: number
  /** 书名文字渲染约束模板（{title} 占位） */
  titleInstructionTemplate: string
  /** 作者名文字渲染约束模板（{author} 占位） */
  authorInstructionTemplate: string
  /** 书名/作者名系统提示注入的排序值（systemPrompt.context order） */
  metaContextOrder: number
  /** 未配置图像模型时的统一中文提示 */
  notConfiguredMessage: string
  /** 已配置图像模型但未设默认图像模型时的中文提示（与 notConfiguredMessage 分流：
   *  用户已添加供应商与模型，再让其「添加供应商与模型」会把人引向已完成的动作） */
  noDefaultModelMessage: string
  /** 封面生成缺作者名时的拒绝文案（书名/作者名强制渲染门禁） */
  authorRequiredMessage: string
}

/** 全局助手段（列表页对话窗：会话锚点、默认代理、草稿区、确认卡文案与设置保护键；
 *  代理可见集改由作用域矩阵裁决（scope-matrix.json），原 agentWhitelist 键已废弃） */
interface GlobalAssistantConfig {
  /** 伪小说会话 ID（WindowManager/SessionManager 锚点键；小说名校验的保留名） */
  sessionId: string
  /** 全局助手代理 ID */
  agentId: AgentId
  /** 灵感草稿区目录（工作空间 .inkmind/ 下相对路径） */
  draftsDir: string
  /** 列表页入口按钮文案 */
  entryButtonLabel: string
  /** 渲染层会话 ID localStorage 键 */
  sessionStorageKey: string
  /** 确认卡委派执行合成父任务 ID 前缀（主进程 relay 与渲染层宿主消息归属同源） */
  delegateParentTaskPrefix: string
  /** 确认卡参数预览序列化截断上限（字符） */
  actionPreviewMaxChars: number
  /** 面板默认宽度（px，与面板初始宽同源；上限由左侧保底反推，无绝对上限） */
  panelDefaultWidth: number
  /** 面板最小宽度（px，拖拽与键盘下限） */
  panelMinWidth: number
  /** 列表窗助手面板事件桥就绪等待上限（ms）：超时视为挂载失败，导入入口给原因并解锁关闭 */
  panelReadyTimeoutMs: number
  /** 面板就绪超时的用户提示 */
  panelReadyTimeoutMessage: string
  /** update_app_settings 拒绝触碰的覆盖层顶级键（配置自举与安全边界） */
  protectedConfigKeys: string[]
  /** 草稿源路径字段非法 */
  draftPathInvalid: string
  /** 草稿目标路径非法（{path} 占位） */
  draftTargetPathInvalid: string
  /** 草稿源文件不是草稿目录内的普通文件 */
  draftSourceInvalid: string
  /** 设置覆盖层 JSON 损坏，拒绝覆盖 */
  settingsOverlayCorrupt: string
  /** 设置覆盖层 JSON 可解析但顶层形状非法 */
  settingsOverlayShapeInvalid: string
  /** 设置覆盖层损坏且备份失败 */
  settingsOverlayBackupFailed: string
  /** 确认卡类型 → 中文标签 */
  confirmCardLabels: Record<string, string>
  /** 会话历史上限（超出按 updatedAt 淘汰最旧会话的转录与索引条目） */
  historyMaxSessions: number
  /** 历史会话标题摘录长度上限（首条用户消息截断） */
  historyTitleMaxChars: number
  /** 重启后过期确认卡被丢弃时的交代文案（与历史会话切换提示无关，独立语义） */
  actionExpiredHint: string
  /** 历史会话浏览 UI 文案 */
  historyUi: GlobalAssistantHistoryUi
  /** 全局助手输入区与空态文案（空态快捷建议按钮不走本段：按代理取表，真源 defaultAgentSuggestions 段） */
  inputUi: GlobalAssistantInputUi
  /** 全局助手会话控制确认文案 */
  sessionUi: GlobalAssistantSessionUi
}

/** 全局助手历史会话浏览文案（面板历史列表与只读详情共用） */
interface GlobalAssistantHistoryUi {
  buttonLabel: string
  listTitle: string
  emptyHint: string
  currentBadge: string
  /** 切回该历史会话继续对话 */
  switchLabel: string
  removeLabel: string
  /** 单条历史删除的确认文案（与按钮文案分开：弹层正文必须说明删除范围与不可恢复） */
  removeConfirm: string
  clearAllLabel: string
  clearAllConfirm: string
  /** 关闭历史列表、回到当前会话 */
  closeLabel: string
  /** 消息计数模板（{count} 占位） */
  messageCount: string
  titleFallback: string
  /** 切回语义提示（说明模型上下文随会话延续） */
  switchHint: string
  /** 有在途任务时切回：确认标题/正文/确认动作 */
  switchActiveTitle: string
  switchActiveConfirm: string
  switchActivePositive: string
  /** 切换失败（条目已不在列表内） */
  switchFailed: string
  /** 切换失败（该会话的代理已被删除） */
  switchAgentMissing: string
}

/** 全局助手输入区文案段（真源 defaults/constants.json globalAssistant.ui.input） */
interface GlobalAssistantInputUi {
  placeholder: string
  emptyText: string
  emptyHint: string
}

interface GlobalAssistantSessionUi {
  newSessionLabel: string
  newSessionTitle: string
  newSessionActiveContent: string
  newSessionContent: string
  switchAgentTitle: string
  switchAgentContent: string
  cancelLabel: string
}

/** 导入容器格式段（置备层格式探测与转换的扩展名真源；规则全文见仓库根 AGENTS.md §3「外部小说导入」段） */
export interface ImportContainerFormatsConfig {
  docxExtensions: string[]
  epubExtensions: string[]
  /** 明确拒绝的格式（PDF 等排版格式，文本提取有损，与逐字保真承诺冲突） */
  rejectedExtensions: string[]
}
/** 置备层体积与深度约束（越限即跳过回显 / fail-closed） */
interface ImportLimitsConfig {
  maxFileBytes: number
  maxFileCount: number
  maxDepth: number
  /** 可打印非空白字符占比下限：低于此值判为二进制，只留档不进 文本/ */
  printableFloor: number
}
/** 目录页排除判定（统计特征，零模型） */
interface ImportTocDetectConfig {
  headFraction: number
  minRunLength: number
  minTrailingChars: number
  /** 目录页与前置段判定时「后接长文本」的回看行数 */
  trailingLookbackLines: number
}
/** 前置非正文段扫描段（文件头部行数上限） */
interface ImportPrefaceConfig {
  /** 前置段扫描行数（超出部分的关键词行不作前置段） */
  scanLines: number
}
/** 编码判读段：CJK 占比下限（低于此值判为错解码乱码，继续试下一编码候选） */
interface ImportDecodeConfig {
  cjkRatioFloor: number
}
/** 结构候选段（章节候选表的生成参数：标题族判定与每文件摘要预览） */
interface ImportStructureConfig {
  /** 无强标题族命中时的「裸短行」阈值（字符数上限） */
  bareShortMaxChars: number
  /** 每文件摘要预览字符数（模型判断正文/设计稿分流的第一手依据） */
  headPreviewChars: number
  /** 每文件候选标题行上限（超限截断并在候选表留痕） */
  candidateLinesPerFile: number
}
/** 导入外部小说弹窗文案（列表页头部按钮唤起：选稿 chips、文件/目录双选入口、确定导入） */
interface ImportDialogUi {
  /** 弹窗标题 */
  title: string
  /** 单文件/多文件选择按钮（files-only 原生对话框，Windows 混选不可靠故与目录分设） */
  pickFilesLabel: string
  /** 目录选择按钮（directories-only 原生对话框，目录整体放行由置备层递归镜像） */
  pickDirsLabel: string
  sendLabel: string
  cancelLabel: string
  emptyHint: string
  sentToast: string
  /** 导入请求未受理（无可用代理/互斥占用）的可见提示 */
  notStarted: string
  skippedSummary: string
}
/** 小说导入态文案（记录带导入态时列表卡片标注 + 主进程打开守卫的拒绝原因） */
interface ImportStatesUi {
  importingLabel: string
  /** 打开守卫的拒绝原因（导入中） */
  importingHint: string
  failedLabel: string
  /** 导入未收口时的卡片说明（可进入查看已落盘内容） */
  failedHint: string
  /** 同内容副本登记的说明（{source} 占位） */
  duplicateHint: string
}
/** 外部小说导入段（模型驱动：宿主只做置备的全量复制与按计划逐字搬运，
 *  书名识别 / 正文边界裁决 / 设计层归纳由模型在导入会话内完成；
 *  规则全文见仓库根 AGENTS.md §3 的「外部小说导入」段） */
interface NovelImportConfig {
  sourceDir: string
  /** 置备三层之一：原件/（外部源的逐字节全量镜像，保留来源目录结构） */
  originalDir: string
  /** 置备三层之一：文本/（规范化 UTF-8 投影，模型与搬运的唯一读取面） */
  textDir: string
  /** 逐项复制台账（路径 / 字节 / sha256 / 编码 / 行数 / 重复源） */
  manifestFile: string
  /** 章节候选表（程序按标题族抽出的候选边界 + 每文件摘要，模型裁决的输入） */
  candidateFile: string
  encodingReportFile: string
  /** 建书占位名（导入收口前书名由模型识别后回写） */
  placeholderName: string
  /** 模型产出的搬运计划（书名 + 章节裁决 + 设计稿搬运区间） */
  planFile: string
  /** 程序产出的搬运校验（逐章 sha256 与来源行区间） */
  checksumFile: string
  /** 在途导入租约：超时未收口自动归一为 unfinished，防止外部客户端中途断开后书籍永久卡在导入中 */
  stagingTimeoutMs: number
  /** 编码探测候选序列（BOM 与往返校验之外的严格解码顺序） */
  encodings: string[]
  containerFormats: ImportContainerFormatsConfig
  limits: ImportLimitsConfig
  tocDetect: ImportTocDetectConfig
  preface: ImportPrefaceConfig
  prefaceKeywords: string[]
  decode: ImportDecodeConfig
  structure: ImportStructureConfig
  /** 跳过 / 拒绝原因枚举 → 中文 */
  skipReasons: Record<string, string>
  importDialog: ImportDialogUi
  /** 弹窗确定后注入全局助手的等价指令文本（{sources} 占位：来源清单顿号连接） */
  assistantTemplate: string
  states: ImportStatesUi
  rejectedPdfHint: string
}

/** 联网搜索段（官方 dsh-web 生态：宿主内置免密搜索提供方 web-search-provider，零凭据、与对话供应商无关） */
interface WebSearchConfig {
  settingsNamespace: string
  /** 免密搜索提供方装配参数（web-search-provider：providerId 为其注册进 web seam 的 provider id，
   *  engine/bingMarket/lang 为免密引擎与检索语言——挂载期钉住，端点与凭据一律不参与） */
  freeSearch: {
    providerId: string
    engine: string
    bingMarket: string
    lang: string
    settingsNamespace: string
  }
  /** 抓取传输钉选的 provider id（官方 dsh-web-fetch-http 注册的 id）。web seam 在「多个可用
   *  provider 且未钉选」时报 WEB_PROVIDER_AMBIGUOUS，故官方传输必须显式钉住 */
  fetchProviderId: string
  maxResults: number
  maxQueries: number
  searchTimeoutMs: number
  fetchTimeoutMs: number
  fetchMaxOutputChars: number
}

/** 自定义代理段（plan §3/§20：数量、名称、指令与委派深度上限） */
interface CustomAgentConfig {
  maxCount: number
  maxNameLength: number
  maxIdLength: number
  maxDescriptionLength: number
  maxInstructionsBytes: number
  maxTools: number
  maxSkills: number
  idPattern: RegexSpec
  /** 可绑定工具名形态（内置工具标识符 / MCP 工具 mcp__<服务器>__<工具> / 整台通配 mcp__<服务器>__*） */
  toolNamePattern: RegexSpec
  messages: Record<string, string>
}

/** 选区快捷操作段（工作空间 .inkmind/selection-actions.json 的归一化边界与面板文案；真源 defaults/constants.json selectionActions 段） */
interface SelectionActionsConfig {
  /** 条目数上限（面板与归一化器同源） */
  maxItems: number
  /** 按钮名长度上限 */
  labelMaxLength: number
  /** 提示词长度上限 */
  promptMaxLength: number
  /** 按钮 tooltip 长度上限 */
  tooltipMaxLength: number
  ui: Record<string, string>
  /** 出厂快捷操作表（内置项固定 id，用户可在面板增删改但不得改内置 id） */
  defaultActions: Array<{ id: string; label: string; prompt: string }>
  /** 内置「润色重写」入口（选区栏 ⚡ 与右键菜单共用，面板不可删改） */
  builtinPolishRewriteAction: { id: string; label: string; prompt: string }
}
/** 对外 MCP 服务段（真源 defaults/constants.json mcpServer 段）：
 *  本机回环 Streamable HTTP 端点，供外部 AI 软件以官方 MCP 协议调用墨灵能力。
 *  （与 main/mcp/mcp-config.ts 的入站服务器条目同名不同义，故此处命名为 Outbound*） */
export interface OutboundMcpServerConfig {
  /** 出厂缺省启停意图（settings.yaml 未写过该段时按此裁决，缺省 false = 不监听端口）。
   *  权威真源是用户在设置面板的开关（落工作空间 settings.yaml），本键只是缺省值、不是启动闸门 */
  defaultEnabled: boolean
  /** 出厂缺省运行模式（settings.yaml 未写过 mode 时按此裁决；内部/外部共用同一端口与端点） */
  defaultMode: McpServerMode
  /** 出厂缺省是否要求接入令牌（settings.yaml 未写过 requireAuth 时按此裁决）。
   *  权威真源是用户在设置面板的开关；缺省 true = 保留身份认证，只有显式关闭才是免认证模式 */
  defaultRequireAuth: boolean
  /** 启停意图段的 namespace 名（settings.yaml 用户分节键） */
  settingsNamespace: string
  /** 监听地址（出厂仅回环，不对外暴露） */
  host: string
  /** 监听端口 */
  port: number
  /** 接入令牌随机字节数（base64url 编码后约 4/3 倍字符） */
  tokenBytes: number
  /** userData 下的令牌文件名 */
  tokenFileName: string
  /** 停服等待活跃连接释放的超时（毫秒；超时即强制断开剩余连接，设置面板与退出流程不被挂起） */
  shutdownTimeoutMs: number
  /** 单次对话工具调用的最长等待（毫秒） */
  chatTimeoutMs: number
  /** 工具响应文本截断上限（字符） */
  maxOutputChars: number
  /** 对话任务表保留条数（超出后淘汰最旧条目，防止长期运行无限增长） */
  chatTaskRetentionLimit: number
  /** 版本历史清单的默认返回条数（外部调用可传 limit 覆盖） */
  versionListDefaultLimit: number
  /** 外部驱动模式的专属配置（提示词/格式规范/小说清单上限） */
  external: OutboundMcpExternalConfig
  ui: Record<string, string>
}

/** 外部驱动模式（external）专属配置：不调内置模型，文件读写由外部软件完成 */
interface OutboundMcpExternalConfig {
  /** 流程提示词目录（相对 defaults/；Markdown 文件，文件名与 prompt 规范一一对应） */
  promptsDir: string
  /** initialize 时下发的全局契约文件（相对 defaults/） */
  instructionsFile: string
  /** 缺省小说列表 / NOVEL_REQUIRED 回执的最大返回条数 */
  novelListLimit: number
  /** 外部模式工具回执的截断上限（格式规范比普通回执长） */
  maxOutputChars: number
  /** AGENTS.md 内联进布局回执与流程提示词的单份字符上限（超出带 truncated 标记） */
  instructionsInlineMaxChars: number
  /** list_novel_files 的文件条目预算（同时也是目录递归预算，防深层空目录链） */
  fileListLimit: number
  /** book_stats 允许的正文文件数上限（超出提示按卷分批） */
  bookStatsMaxChapters: number
  /** book_stats 逐章明细的最大条数（聚合与总数不受限；控制回执体积） */
  bookStatsDetailLimit: number
}

/** 关于作者页文案（作者信息、相关链接与支持方式；真源 defaults/constants.json settings.ui.about） */
interface AboutUiText {
  /** 应用与作者简介 */
  intro: string
  /** 作者标签前缀 */
  authorLabel: string
  /** 作者名 */
  authorName: string
  /** 相关链接段标题 */
  linksTitle: string
  /** 代码仓库链接标签 */
  repoLabel: string
  /** 代码仓库地址 */
  repoUrl: string
  /** 支持作者段标题 */
  supportTitle: string
  /** 支持作者段说明 */
  supportIntro: string
  /** 赞赏码标题 */
  rewardTitle: string
  /** 微信公众号标题 */
  officialAccountTitle: string
  /** 微信视频号标题 */
  wechatChannelsTitle: string
  /** 抖音号标题 */
  douyinTitle: string
  /** 抖音号补充说明（直播内容） */
  douyinHint: string
}

/** 设置窗口导航分组 id（settings.ui.nav.groups 键集合；SettingsNav 的 NavGroupId 同源） */
export type SettingsNavGroupId = 'general' | 'models' | 'agents-tools' | 'writing' | 'data'

/** 设置窗口面板 id（settings.ui.nav.items 与 subtitles 键集合；与 stores/settings SettingsPanel 同清单） */
type SettingsPanelId = 'workspace' | 'theme' | 'tray' | 'providers' | 'model-binding' | 'compaction' |  'agents' | 'custom-agents' | 'skills' | 'global' | 'model-tools' | 'mcp-access' | 'selection-actions' | 'agent-suggestions' | 'font-sizes' | 'transfer' | 'usage' | 'about'

/** 设置窗口导航文案（分组标题与面板标签；SettingsLayout 区块标题复用 items） */
interface SettingsNavText {
  groups: Record<SettingsNavGroupId, string>
  items: Record<SettingsPanelId, string>
  /** 导航过滤框（全部面板的可检索入口） */
  filter: {
    placeholder: string
    noResult: string
  }
}

/** 模型工具页文案（内置工具 / 编排工作流 / 联网搜索；真源 defaults/constants.json settings.ui.modelTools） */
interface ModelToolsUiText {
  /** 图像生成与编辑工具配置区标题/说明 */
  imageToolsTitle: string
  imageToolsHint: string
  /** 顶部说明标题（工具授权口径） */
  introTitle: string
  /** 顶部说明正文（工具绑定逐项勾选） */
  introBody: string
}

/** MCP 接入页文案（连接外部 MCP 服务器 + 对外 MCP 服务；真源 defaults/constants.json settings.ui.mcpAccess） */
interface McpAccessUiText {
  /** 顶部说明标题（双向接入） */
  introTitle: string
  /** 顶部说明正文（两个方向各是什么） */
  introBody: string
  /** 外部服务器配置段标题 */
  serversTitle: string
  /** 外部服务器配置段说明（两种传输形态、热重载与工具注入命名） */
  serversHint: string
  /** 配置文件路径行（{path} 为 settings.yaml 绝对路径） */
  fileLabel: string
  /** 留空保存 = 删除全部服务器配置的说明 */
  emptyHint: string
  /** JSON 输入框占位示例 */
  placeholder: string
  /** 保存按钮 */
  save: string
  /** 保存成功提示 */
  saved: string
  /** 保存失败兜底提示 */
  saveFailed: string
  /** 配置加载失败兜底提示 */
  loadFailed: string
  /** 渲染层 JSON 预校验失败提示 */
  invalidJson: string
}

/** 设置窗口界面文案（SettingsLayout/SettingsHeader/SettingsEmpty 共用；真源 defaults/constants.json settings.ui） */
interface SettingsUiText {
  /** 保存互斥忙提示（settings/image-settings 两 store 同源） */
  saveBusy: string
  headerTitle: string
  backToList: string
  backToListFailed: string
  retry: string
  cancel: string
  emptyNoData: string
  nav: SettingsNavText
  /** 设置窗侧栏底部的版本号展示（label = 「版本」前缀；unavailable = 取不到版本时的占位词） */
  appVersion: {
    label: string
    unavailable: string
  }
  /** 区块标题（SettingsSection title；键为 camelCase，仅覆盖使用共享区块标题的面板；workspace/transfer/usage 面板自带标题不在此列） */
  sections: {
    theme: string
    providers: string
    modelBinding: string
    imageGeneration: string
    compaction: string
    skills: string
    global: string
    modelTools: string
    mcpAccess: string
    selectionActions: string
    agentSuggestions: string
    agents: string
    customAgents: string
    fontSizes: string
    tray: string
    about: string
  }
  /** 各面板副标题（SettingsHeader subtitle） */
  subtitles: Record<SettingsPanelId, string>
  /** 模型工具页文案（顶部说明；真源 defaults/constants.json settings.ui.modelTools） */
  modelTools: ModelToolsUiText
  /** MCP 接入页文案（顶部说明与外部服务器配置段；真源 defaults/constants.json settings.ui.mcpAccess） */
  mcpAccess: McpAccessUiText
  /** 关于作者页文案（真源 defaults/constants.json settings.ui.about） */
  about: AboutUiText
  providersLoadFailed: string
  workspaceNotReadyGuide: string
  keyStorageWarningTitle: string
  keyStorageWarningBody: string
  /** 设置导入安全跳过计数提示（{count} 为跳过条目数） */
  importSkippedSummary: string
  /** 设置包没有可安全导入条目的提示（{count} 为跳过条目数） */
  importNoSafeData: string
  addProvider: string
  editProvider: string
  bindingsLoadFailed: string
  bindingEmptyText: string
  goToProviders: string
  defaultModelLabel: string
  defaultModelPlaceholder: string
  dirtyTitle: string
  dirtyNavContent: string
  dirtyNavPositive: string
  dirtyCloseContent: string
  dirtyClosePositive: string
  deleteProviderTitle: string
  deleteProviderContent: string
  addModelFailed: string
  editModelFailed: string
  /** 档位选择器标签（绑定面板 / 模型卡 / 对话输入区共用） */
  thinkingLabel: string
  /** 「默认」选项（= auto：跟随目录默认档，缺省回落最低可用档；短标签，语义由 thinkingAutoHint 承载） */
  thinkingAuto: string
  /** 「不思考」选项（= off；模型无关闭档时该选项禁用并给出解释） */
  thinkingOff: string
  /** 档位中文名表（键 = pi-ai 档位 id；不含 off/auto，二者各有专属文案） */
  thinkingLevelNames: Record<string, string>
  /** 「默认」选项 title：默认档来源与回落口径 */
  thinkingAutoHint: string
  /** 模型未声明任何可用思考档（能力不可知）时的说明 */
  thinkingNoLevels: string
  /** 用户要求不思考但该模型没有关闭档时的解释 */
  thinkingCannotDisable: string
  /** 所选档位当前不可用已就近降级的一次性提示（{level} 为降级后的档位名） */
  thinkingDegraded: string
  /** 温度输入框标签（模型绑定页与自定义代理表单共用） */
  temperatureLabel: string
  /** 温度输入框占位（未设置；留空即不注入 temperature） */
  temperatureUnset: string
  /** 温度输入框说明：留空即不注入，以及上游不采信的已知场景 */
  temperatureHint: string
  /** 温度取值域外/非数字时的中文拒绝原因 */
  temperatureInvalid: string
  removeModelFailed: string
  discoverFailed: string
  defaultModelSaved: string
  defaultModelSaveFailed: string
  bindingsSaveSkipped: string
  bindingsSaveFailed: string
  /** 代理绑定空态提示（BindingPanel 绑定清单为空时） */
  agentBindingEmpty: string
  /** 绑定面板说明（模型与档位即改即存、会话级临时档位不改默认） */
  bindingsNote: string
  /** 代理未自选模型时的说明（变体随默认模型，本行不出现变体选项） */
  bindingThinkingFollowDefault: string
  /** 重新拉取（空清单不是加载失败，按钮不写「重试」） */
  refresh: string
  /** 已有 Key 时的占位提示（ApiKeyInput：留空 = 不修改已存 Key） */
  apiKeyKeepPlaceholder: string
  /** 模型对话框：上下文窗口标签（ProviderCard 模型容量表单） */
  modelContextWindowLabel: string
  modelContextWindowPlaceholder: string
  modelContextWindowHint: string
  /** 模型对话框：单次输出上限标签 */
  modelMaxTokensLabel: string
  modelMaxTokensPlaceholder: string
  modelMaxTokensHint: string
  /** 模型对话框：模型级兼容开关标签 */
  modelCompatLabel: string
  modelCompatPlaceholder: string
  modelCompatHint: string
  /** 模型对话框：可用思考档位声明（勾选档位 + 各档 wire 拼写，取代布尔开关） */
  modelReasoningEffortsLabel: string
  modelReasoningEffortsHint: string
  /** 模型对话框：变体常量输入占位与 title（常量自由填写，变体名固定为协议七档） */
  modelReasoningEffortsWirePlaceholder: string
  modelReasoningEffortsWireTitle: string
  /** 变体编辑器：添加变体按钮 */
  modelReasoningEffortsAdd: string
  /** 模型对话框：只声明了「不思考」档（官方桥拒绝这种声明）时的 inline 错误 */
  modelReasoningEffortsNoThinking: string
  /** 模型对话框：容量非正整数 inline 错误 */
  modelCapacityInvalid: string
  /** 模型对话框：JSON 非对象 inline 错误 */
  modelJsonInvalid: string
  /** 手动模型表单未保存草稿的关闭确认文案 */
  modelFormDirtyContent: string
  /** Key 获取入口（目录供应商帮助链接） */
  keyHelp: string
  /** 添加/编辑模型弹窗标题（手动表单；获取模型是独立入口） */
  addModel: string
  editModel: string
  /** 添加供应商弹窗：接入方式切换与自定义模式提示 */
  sourceLabel: string
  sourceCatalog: string
  sourceCustom: string
  customHint: string
  /** 供应商卡「测试连接」按钮（逐个测试该供应商下全部已保存模型） */
  testConnection: string
  /** 供应商停用开关（普通供应商卡；通道卡有自己的通道开关） */
  providerEnableSwitchLabel: string
  providerDisabledTag: string
  /** 供应商 Key 状态标签：已配置 / 未填 API Key / 目录要求 Key 而未配置 */
  providerConfiguredTag: string
  providerKeyMissingTag: string
  providerKeyMissingHint: string
  providerNotConfiguredTag: string
  /** 图像生成面板的发现结果「全部填入」 */
  fillAllModels: string
  /** 供应商卡空模型区提示与「获取模型」弹窗（批量勾选保存） */
  modelsEmptyHint: string
  modelsEmptyDisabled: string
  getModels: string
  getModelsHint: string
  getModelsLoading: string
  getModelsEmpty: string
  getModelsAllAdded: string
  getModelsSelectAll: string
  getModelsClearAll: string
  /** {total} 个模型，已选 {selected} 个 */
  getModelsSelectedCount: string
  getModelsAlreadyAdded: string
  /** 保存 {count} 个模型 */
  getModelsSave: string
  getModelsManualAdd: string
  getModelsRetry: string
  getModelsDirtyClose: string
  /** 列表行容量/思考徽标：{size} 上下文 / {size} 上下文（默认） / 思考：{levels} */
  getModelsContext: string
  getModelsContextDefault: string
  getModelsThinking: string
  /** 批量保存回执：{added}/{skipped} 占位 */
  getModelsSaved: string
  getModelsSavedPartial: string
  /** 供应商级「测试连接」：无模型/停用/进度/汇总/模型标签状态点 */
  modelTestNoModels: string
  modelTestDisabledProvider: string
  providerDisabledModelAction: string
  /** 测试中 {done}/{total} */
  modelTestProgress: string
  modelTestAllPassed: string
  modelTestSummary: string
  modelTestPassedTitle: string
  /** 测试失败：{reason} */
  modelTestFailedTitle: string
  modelTestFailedFallback: string
  /** 官方目录供应商清单（左栏，pi-ai 内置目录实时读取；端点/协议/模型由目录提供） */
  catalogSectionTitle: string
  catalogSectionHint: string
  /** 目录模式尚未选中条目时的空态指引（避免误落到自定义表单） */
  catalogPickFirst: string
  /** 目录清单搜索框占位（按名称或标识过滤） */
  catalogSearchPlaceholder: string
  /** 目录清单过滤后为空时的提示 */
  catalogListEmpty: string
  /** 目录清单计数（{available} 可用 / {configured} 已添加） */
  catalogListCount: string
  /** 条目元信息标签：已添加 / 需 Key / 免 Key / {count} 项环境值 / 需端点 */
  catalogAddedTag: string
  catalogKeyRequiredTag: string
  /** 目录条目要求 API Key 时的字段下说明（与免 Key 说明成对出现） */
  catalogKeyRequiredHint: string
  catalogKeyOptionalTag: string
  catalogEnvCountTag: string
  catalogBaseUrlTag: string
  /** 身份块中的条目标识标签（对照 models.json 用） */
  catalogIdentityIdLabel: string
  /** 编辑时目录条目已从目录消失的提示（依赖升级导致） */
  catalogIdentityDrift: string
  /** 高级配置折叠区标题与已填项数徽标（{count} 项） */
  advancedSectionTitle: string
  advancedFilledBadge: string
  /** 供应商表单未保存草稿的关闭确认文案 */
  providerFormDirtyContent: string
  /** 目录模型数徽标（{count} 占位） */
  catalogModelCount: string
  /** 供应商卡「官方目录」徽标 */
  catalogBadge: string
  /** Key 可留空供应商的提示（云凭据链/ADC 等 ambient 认证） */
  catalogKeyOptionalHint: string
  /** 仅支持 OAuth 的目录供应商提示（如 OpenAI Codex 订阅） */
  catalogOauthOnlyHint: string
  /** 目录供应商模型区提示：模型由目录实时提供，不可增删改 */
  catalogManagedModels: string
  /** 目录供应商不支持模型发现/连接测试的提示 */
  catalogDiscoverUnsupported: string
  /** 目录供应商附加环境字段分区标签与提示（如 Cloudflare 账户 ID） */
  catalogEnvSectionLabel: string
  catalogEnvSectionHint: string
}

/** 官方目录供应商覆盖层（constants.json settings.catalogProviders）：pi-ai 目录推导不出的
 *  配置要求在此声明（可随工作空间覆盖）——哪些 Key 可留空、哪些必须自定义端点、
 *  哪些需要附加环境字段、Key 获取地址。 */
interface CatalogProviderOverlay {
  /** Key 可留空的目录供应商 id（云凭据链/ADC 等 ambient 认证） */
  keyOptional: string[]
  /** 必须自定义端点的目录供应商 id（如 Azure 的资源地址） */
  requiresBaseUrl: string[]
  /** 附加环境字段（providerId → 字段清单；值经凭据缝按环境名解析） */
  envFields: Record<string, Array<{ name: string; label: string; placeholder?: string }>>
  /** Key 获取入口（providerId → 网址） */
  helpUrls: Record<string, string>
}

/** 供应商表单标签与校验文案（ProviderFormDialog 与主进程 validateProvider 同键读取，消除双源） */
interface SettingsFormText {
  nameLabel: string
  namePlaceholder: string
  apiKeyLabel: string
  baseUrlLabel: string
  baseUrlPlaceholder: string
  apiTypeLabel: string
  apiTypePlaceholder: string
  advancedLabel: string
  advancedPlaceholder: string
  advancedHint: string
  cancel: string
  save: string
  nameRequired: string
  apiKeyRequired: string
  /** Key 非必填的提示（本地免密端点等）；创建/编辑均在 Key 字段下方展示 */
  apiKeyOptionalHint: string
  apiKeyInvalid: string
  /** 系统安全存储不可用时拒绝写入密钥的中文错误 */
  apiKeyStorageUnavailable: string
  /** 配置事务文件损坏错误模板（{kind} 为文件名） */
  transactionCorrupt: string
  /** 配置事务文件备份失败错误模板（{kind} 为文件名） */
  transactionBackupFailed: string
  /** 配置事务目标路径非普通文件错误模板（{kind} 为文件名） */
  transactionPathInvalid: string
  /** 配置事务回滚失败错误模板 */
  transactionRollbackFailed: string
  baseUrlRequired: string
  urlInvalid: string
  apiTypeRequired: string
  apiTypeInvalid: string
  advancedJsonInvalid: string
  advancedNotObject: string
  headersInvalid: string
  compatInvalid: string
  modelOverridesInvalid: string
  modelOverridesNumbersInvalid: string
  /** 供应商表单：请求头结构化分区标签与提示 */
  headersSectionLabel: string
  headersSectionHint: string
  headersKeyPlaceholder: string
  headersValuePlaceholder: string
  headersAdd: string
  /** 供应商表单：模型容量覆盖结构化分区标签与提示 */
  overridesSectionLabel: string
  overridesSectionHint: string
  overridesModelPlaceholder: string
  overridesAdd: string
  /** 高级 JSON 框追加提示（结构化表单与文本框的合并口径） */
  advancedMergeHint: string
  /** 结构化行删除按钮（请求头/容量覆盖行） */
  rowRemove: string
  /** 目录供应商表单：未知 id（手工构造/依赖版本漂移） */
  catalogUnknown: string
  /** 目录供应商表单：创建时缺少必需 API Key */
  catalogKeyRequired: string
  /** 模型绑定：目标供应商已停用 */
  modelProviderDisabled: string
  /** 目录供应商表单：当前不可用（仅 OAuth、无 Key 通道；选择器不展示，保存入口拒绝） */
  catalogUnsupported: string
  /** 目录供应商表单：必须填写自定义端点（如 Azure 资源地址） */
  catalogBaseUrlRequired: string
  /** 目录供应商表单：模型由目录实时提供（MODEL_SAVE 拒绝文案） */
  catalogModelManaged: string
  /** 目录供应商表单：已有手工条目不允许切换为目录供应商（反之亦然） */
  catalogImmutable: string
  /** 目录供应商表单：容量覆盖指向不在目录中的模型 */
  catalogOverrideUnknown: string
  /** 目录供应商表单：环境变量形状非法 */
  envInvalid: string
  /** 目录供应商表单：环境变量行占位与添加按钮 */
  envKeyPlaceholder: string
  envValuePlaceholder: string
  envAdd: string
}
/** 当前选中文件工具（get_current_file）的回话术：三种「拿不到」各有各的原因与话术 */
interface CurrentFileMessages {
  noSelection: string
  directorySelected: string
  missing: string
  channelNotReady: string
}

/** 设置窗口段（界面文案 + 供应商表单文案 + 官方目录覆盖层） */
interface SettingsConfig {
  ui: SettingsUiText
  form: SettingsFormText
  customIdPrefix: string
  /** 模型发现：上游未声明上下文窗口/输出上限时的默认值（出厂 1,000,000 / 65,536） */
  modelDiscovery: {
    defaultContextWindow: number
    defaultMaxTokens: number
  }
  /** 模型测试（设置页「测试连接」的一次性最小对话请求） */
  modelTest: {
    prompt: string
    maxTokens: number
    timeoutMs: number
  }
  catalogProviders: CatalogProviderOverlay
}

/** 列表窗口段（页面标题、工具条过滤与排序、头部导入菜单、小说卡片文案） */
interface NovelListUiConfig {
  pageTitle: string
  pageSubtitle: string
  /** 内容区最大宽度（px）：宽窗下把卡片网格收进可扫读的内容带，标题/副标题不再被推到窗口两端 */
  contentMaxWidthPx: number
  toolbar: {
    searchPlaceholder: string
    searchClearLabel: string
    searchNoResult: string
    sortLabel: string
    countLabel: string
    filteredCountLabel: string
    /** 多选删除：全选开关（作用于当前筛选结果） */
    selectAllLabel: string
    selectAllTitle: string
    selectedCountLabel: string
    clearSelectionLabel: string
    deleteSelectedLabel: string
    /** 工作空间扫描：把磁盘上未登记的小说目录重新收编进列表 */
    scanLabel: string
    scanTitle: string
  }
  sortOptions: Record<NovelListSortKey, string>
  /** 页面标题右侧统计条（作品数 / 总章节） */
  stats: {
    booksLabel: string
    chaptersLabel: string
  }
  header: {
    createNovelLabel: string
    createScreenplayLabel: string
    importTriggerLabel: string
    importPackageLabel: string
    importPackageDesc: string
    importExternalLabel: string
    importExternalDesc: string
  }
  card: {
    openLabel: string
    openTitle: string
    renameTitle: string
    renameAria: string
    selectTitle: string
    authorEditTitle: string
    authorAddTitle: string
    authorAddLabel: string
    chapterCountLabel: string
    episodeCountLabel: string
    createdLabel: string
    lastOpenedLabel: string
  }
  /** 小说 / 剧本两个独立列表的页签文案 */
  listKinds: { novel: string; screenplay: string }
  /** 对应列表无作品时的空态文案 */
  kindEmpty: {
    novelTitle: string
    novelHint: string
    screenplayTitle: string
    screenplayHint: string
    novelCreateLabel: string
    screenplayCreateLabel: string
  }
  /** 删除确认对话框文案（单本与批量共用一份，批量按数量出聚合文案） */
  deleteDialog: {
    title: string
    singleText: string
    multipleText: string
    targetsLabel: string
    targetAria: string
    deleteFilesLabel: string
    deleteFilesHintKeep: string
    deleteFilesHintDelete: string
    cancelLabel: string
    confirmLabel: string
    submittingLabel: string
    /** 删除守卫的拒绝原因：流水线运行 / 在途导入 / 无窗后台会话任一在途时逐本回报（主进程裁决） */
    busyHint: string
    /** 待删书名清单的滚动区上限（px）：批量删除时不撑破对话框 */
    namesMaxHeightPx: number
  }
  /** 列表窗动作结果提示文案 */
  feedback: {
    deletedOne: string
    deletedMany: string
    deletedPartial: string
    deleteFailedFallback: string
    scanFound: string
    scanNone: string
    scanFailedFallback: string
  }
}

/** 小说列表排序档（联合类型真源：与 novelListUi.sortOptions 的 Record 键集同源） */
export type NovelListSortKey = 'recent' | 'created' | 'name' | 'chapters'

/** 大纲文件格式种类：markdown=纯文本大纲（.md）、mind=思维导图（.mind，JSON 存储）、
 *  timeline=时间轴（.tl，JSON 存储）。扩展名即格式唯一真源（shared/outline-formats.ts） */
export type OutlineFormatKind = 'markdown' | 'mind' | 'timeline'

/** 角色域文件格式种类：characterCard=角色卡（.md + YAML front matter，一角色一文件）、
 *  characterGraph=角色关系图（.rel，JSON 引用文件：节点与关系来自角色卡）。
 *  两者与大纲格式共用 constants.outlineFormats 注册表与新建向导，但不参与大纲扩展名路由 */
export type CharacterFileFormatKind = 'characterCard' | 'characterGraph'

/** 剧本格式种类：screenplay=剧本正文（.script，纯文本结构化剧本，由剧本编辑器读写） */
export type ScriptFileFormatKind = 'screenplay'

/** 单种大纲格式的出厂规格（真源 defaults/constants.json outlineFormats 段，工作空间可覆盖） */
export interface OutlineFormatSpec {
  /** 扩展名（含点、小写） */
  ext: string
  /** 展示名（新建向导/图标提示） */
  label: string
  /** 一句话用途（创建向导的格式说明） */
  description: string
  /** 新建该格式文件时的初始骨架内容（其余为空串）；创建时由 outlineSkeleton 按格式写入文件名 */
  skeleton: string
}

/** 文件格式注册表（键 = OutlineFormatKind | CharacterFileFormatKind | 'text'）；
 *  text=正文纯文本（.txt），仅作新建正文时的后缀快捷项，不参与 outlineExtensions / 图格式识别 */
interface OutlineFormatsConfig {
  markdown: OutlineFormatSpec
  mind: OutlineFormatSpec
  timeline: OutlineFormatSpec
  characterCard: OutlineFormatSpec
  characterGraph: OutlineFormatSpec
  text: OutlineFormatSpec
  screenplay: OutlineFormatSpec
}

/** 角色关系图段（真源 defaults/constants.json characterGraph，工作空间可覆盖）：
 *  扫描/解析上限、关系类型词典（布尔值 = 是否对称类型：对称双写两端、有向只写 from 侧） */
interface CharacterGraphConfig {
  /** 单张图最多收录的角色卡数量（超出截断并标记） */
  maxCards: number
  /** 单个卡片文件体积上限（字节；超出记损坏不进图） */
  maxCardBytes: number
  /** 卡片 id 长度上限 */
  maxIdLength: number
  /** 角色名长度上限 */
  maxNameLength: number
  /** 别名数量上限（超出截断并告警） */
  maxAliases: number
  /** 标签数量上限（超出截断并告警） */
  maxTags: number
  /** 单卡关系记录数量上限（超出截断并告警） */
  maxRelationsPerCard: number
  /** 单条关系分期段数上限（超出截断并告警） */
  maxStagesPerRelation: number
  /** 关系备注长度上限 */
  maxNoteLength: number
  /** 节点卡正文摘要长度上限（首个非空行截断长度） */
  bodyDigestLength: number
  /** 性别字段长度上限 */
  maxGenderLength: number
  /** 性别出厂选项（面板下拉；目录树色点按 genderTones 着色，自定义取值按文本稳定哈希取色） */
  genderOptions: string[]
  /** 性别 → 分类色相（真源 variables.scss 的 --ink-cat-*；键为性别取值，值为色相名） */
  genderTones: Record<string, string>
  /** 单张关系图最多可排除的文件数量 */
  maxGraphExcludes: number
  /** 排除清单单条路径长度上限 */
  maxExcludePathLength: number
  /** 关系类型词典：类型名 → 是否对称类型 */
  relationTypes: Record<string, boolean>
}

/** 时间轴段（真源 defaults/constants.json timeline，工作空间可覆盖）：解析上限与画布几何 */
interface TimelineConfig {
  /** 事件条目数量上限（超出按解析错误拒绝） */
  maxItems: number
  /** 时间刻度数量上限（超出按解析错误拒绝） */
  maxMarks: number
  /** 章节视图的最少格数（空文档/短文档的起步轴长） */
  minSlots: number
  /** 章节视图在最大已用章号之后保留的余量格数 */
  slotMargin: number
  /** 画布最小槽宽（px） */
  minSlotWidth: number
  /** 画布最大槽宽（px） */
  maxSlotWidth: number
  /** 默认槽宽（px；缩放百分比的基准） */
  defaultSlotWidth: number
  /** 条目行高（px） */
  rowHeight: number
  /** 刻度标签最小间距（px；槽宽不足时隔格显示） */
  labelMinSpacing: number
  /** 竖轴模式的默认槽长（px；一个时间带的高度，缩放百分比的基准） */
  verticalDefaultSlotSize: number
  /** 竖轴模式的泳道宽（px；一条泳道 = 一列事件） */
  verticalLaneWidth: number
  /** 竖轴模式的刻度尺列宽（px；左侧粘滞刻度栏） */
  verticalRulerWidth: number
  /** 画布缩放范围（1 = 100%）：下限即「字号可读」下限，再缩只会压布局不压字 */
  zoomMin: number
  zoomMax: number
  /** 字号缩放下限（1 = 出厂字号）：缩小时字号停在出厂 92%（约 10–11px），布局继续压缩 */
  textMinScale: number
  /** 细节缩放阈值：低于该比例隐藏条目的锚点徽标/时间短语/次级徽标，把整格宽度让给标题 */
  detailZoom: number
  /** 条目高度（px，100% 时） */
  itemHeight: number
  /** 条目内边距与槽位缝隙（px，100% 时） */
  itemGap: number
  /** 刻度尺厚度（px，100% 时） */
  rulerHeight: number
}

/** 应用常量全集（defaults/constants.json 根形状） */
export interface AppConstants {
  app: AppConfig
  agents: AgentRegistryConfig
  paths: PathConfig
  dirNames: DirNamesConfig
  /** 章号解析与卷名推导的单一真源（规划三层目录约定的机械化口径） */
  chapterLayout: ChapterLayoutConfig
  /** 章节标题查重工具与写前闸门文案 */
  chapterTitleUniqueness: ChapterTitleUniquenessConfig
  /** 中文数字字表（章号前缀解析与自然序比较共用） */
  chineseNumerals: ChineseNumeralsConfig
  validation: ValidationConfig
  /** 内置会话命令文案（渲染层 ChatInput 斜杠命令补全的展示面；id 白名单真源 = shared/types/agent 的 SESSION_COMMANDS） */
  commands: {
    /** 内置斜杠命令（id/name/description；与主进程命令面同一命令集，新增命令须两侧同步） */
    slashBuiltins: Array<{ id: string; name: string; description: string }>
  }
  limits: LimitsConfig
  search: SearchConfig
  pipeline: PipelineConfig
  /** 正文检查阈值与语料数据路径（shared/pipeline/body-inspect.ts 消费） */
  bodyInspect: BodyInspectConfig
  selectionActions: SelectionActionsConfig
  /** 对外 MCP 服务段（外部 AI 软件按官方 MCP 协议调用本项目） */
  mcpServer: OutboundMcpServerConfig
  /** 代理快捷建议段（设置面板 UI 文案；出厂默认表见 defaultAgentSuggestions） */
  agentSuggestions: AgentSuggestionsConfig
  editor: EditorConfig
  /** 整书导出段（目录树「正文」右键菜单项与保存对话框） */
  bookExport: BookExportConfig
  pomodoro: PomodoroConfig
  log: LogConfig
  uiMessages: UiMessagesConfig
  /** 系统命令工具段（真源 defaults/constants.json shell 段） */
  shell: ShellConfig
  /** 章节事务段（真源 defaults/constants.json chapterDraft 段） */
  chapterDraft: ChapterDraftConfig
  /** 变更文件列表段（真源 defaults/constants.json fileChanges 段） */
  fileChanges: FileChangesConfig
  /** 问答卡段（提问者标注与提交回执文案；真源 defaults/constants.json questionCard 段） */
  questionCard: QuestionCardConfig
  /** 子会话视图段（真源 defaults/constants.json subSessionView 段） */
  subSessionView: SubSessionViewConfig
  windowBounds: WindowBoundsConfig
  routes: RoutesConfig
  ipcChannels: IpcChannelNames
  storageKeys: StorageKeyNames
  versionHistory: VersionHistoryConfig
  skillScript: SkillScriptConfig
  /** 内置工具段（降得快 / 朱雀检测；真源 defaults/constants.json builtinTools 段） */
  builtinTools: BuiltinToolsConfig
  /** 工作空间配置目录监听段（技能/代理矩阵热更新；真源 defaults/constants.json workspaceWatch 段） */
  workspaceWatch: WorkspaceWatchConfig
  /** 命令行段（ink-mind CLI 交互式 shell 文案） */
  cli: CliConfig
  /** 技能可见性段（技能管理面板文案：安装/停用/密钥补齐/冲突提示） */
  skills: SkillsUiConfig
  /** 托盘段（最小化到托盘；真源 defaults/constants.json tray 段） */
  tray: TrayConfig
  agentInstructions: AgentInstructionsConfig
  mcp: McpConfig
  dsh: DshConfig
  windowStartup: WindowStartupConfig
  windows: WindowsConfig
  /** 截图贴图（真源 defaults/constants.json snip 段） */
  snip: SnipConfig
  floatingDock: FloatingDockConfig
  theme: ThemeConfig
  ui: UiConfig
  /** 列表窗口界面文案段（页面标题、工具条过滤与排序、头部导入菜单、卡片文案） */
  novelListUi: NovelListUiConfig
  agentContext: AgentContextConfig
  /** 代理运行时杂项段 */
  agent: AgentConfig
  usage: UsageConfig
  rename: RenameConfig
  /** 联网搜索段（官方 dsh-web 生态） */
  websearch: WebSearchConfig
  /** 自定义代理段（plan §3） */
  customAgent: CustomAgentConfig
  /** 受控目录清单（小说：设计/资料库子树与顶层节点；种子文件与惰性创建由清单驱动） */
  designCatalog: CatalogNode[]
  /** 剧本项目目录清单（顶层与小说同构：设计/总纲/集纲/正文/伏笔/资料库，无 剧本/ 一层） */
  screenplayCatalog: CatalogNode[]
  /** 大纲三格式注册表（扩展名/展示名/骨架；shared/outline-formats.ts 唯一读取面） */
  outlineFormats: OutlineFormatsConfig
  /** 角色关系图段（扫描/解析上限与关系类型词典；shared/character-card-format.ts 唯一读取面） */
  characterGraph: CharacterGraphConfig
  /** 时间轴段（解析上限与画布几何；shared/timeline-format.ts 与画布组件唯一读取面） */
  timeline: TimelineConfig
  /** 代理空态快捷建议出厂默认（工作空间 agent-suggestions.json 缺失/损坏回退） */
  defaultAgentSuggestions: Record<AgentId, AgentSuggestionEntry[]>
  /** 文件产出指令（base/chat/pipeline 三段） */
  fileOutputInstructions: FileOutputInstructionsConfig
  /** 杂项上限段 */
  misc: MiscConfig
  /** 导出/导入传输段 */
  transfer: TransferConfig
  /** 全局恢复出厂设置段（危险操作卡文案与重启调度参数） */
  factoryReset: FactoryResetConfig
  /** 写作段（章节字数范围硬约束） */
  writing: WritingConfig
  /** 剧本轨道种子（设定/角色表/连续性台账模板） */
  screenplay: ScreenplaySeedConfig
  /** 审批段（工具调用逐次批准） */
  approval: ApprovalConfig
  /** 上下文压缩段（摘要模型设置入口；官方 dsh-compaction-basic 的 summarization 对） */
  compaction: CompactionConfig
  /** 全局助手段（列表页对话窗） */
  globalAssistant: GlobalAssistantConfig
  /** 批量生成指令模板段（模型指令骨架） */
  batchGenerate: BatchGenerateConfig
  /** 外部小说导入段（置备全量复制 + 模型驱动识别归纳） */
  novelImport: NovelImportConfig
  /** 图像生成段（封面图片生成） */
  imageGeneration: ImageGenerationConfig
  /** 当前选中文件工具的「拿不到」话术（真源 defaults/constants.json currentFile） */
  currentFile: CurrentFileMessages
  /** 设置窗口段（界面文案/供应商表单文案单源） */
  settings: SettingsConfig
  /** 版本预览段（diff 上下文与行数缺省） */
  versionPreview: VersionPreviewConfig
  /** 版本仓储段（git 默认分支单源） */
  repository: RepositoryConfig
  /** 安全协议段（凭据落盘格式前缀） */
  security: SecurityConfig
  /** 文章重写段 */
  articleRewrite: ArticleRewriteConfig
  /** 文件预览白名单段 */
  files: FilesConfig
}


/** 文章重写段（选项标签与自定义百分比域） */
interface ArticleRewriteConfig {
  style: Record<string, string>
  perspective: Record<string, string>
  tense: Record<string, string>
  length: Record<string, string>
  customLengthMin: number
  customLengthMax: number
  customLengthDefault: number
  /** 重写指令骨架（占位 {style}/{perspective}/{tense}/{length}） */
  instruction: string
  /** 自定义长度标签（占位 {percent}） */
  customLengthLabel: string
}
/** 文件预览白名单段 */
interface FilesConfig {
  textExtensions: string[]
  /** Markdown 编辑模式扩展名（预览/格式工具栏门控单一来源） */
  markdownExtensions: string[]
  /** JSON 编辑模式扩展名（json 语言高亮 + 校验门控单一来源） */
  jsonExtensions: string[]
  imageExtensions: string[]
  /** 目录树首屏字数统计的最大并发读盘数（树条目无上限，防止一次性打开数千个文件句柄） */
  wordCountConcurrency: number
}

interface VersionPreviewConfig {
  defaultContextLines: number
  defaultMaxLines: number
  /** gap 行文案模板（{count} 占位） */
  gapLine: string
}

/** 版本仓储段 */
interface RepositoryConfig {
  /** git 默认分支（init 与 HEAD 损坏检测同源） */
  gitDefaultBranch: string
}

/** 安全协议段 */
interface SecurityConfig {
  /** defaultSession 放行的渲染进程权限名（Electron 安全清单第 12 条，最小授权面；
   *  剪贴板读写为编辑区右键粘贴与正文复制的真实消费面，其余权限一律拒绝） */
  allowedRendererPermissions: string[]
}
