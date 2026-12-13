import { contextBridge, ipcRenderer } from 'electron'
import { GET_CONSTANTS_CHANNEL } from '../shared/protocol.js'
import { setAppConstants } from '../shared/app-config.js'
import type { AppConstants } from '../shared/app-constants.js'

// 应用常量快照同步注入（引导第一动作）：渲染层与 preload 自身的全部常量经
// window.inkmindConstants 同步可得（shared/app-config 的 C() 首调自动填充），禁止渲染层读盘/异步取数。
// 通道在 main 引导期（建窗前）注册，sendSync 此处必达。
const appConstantsSnapshot = ipcRenderer.sendSync(GET_CONSTANTS_CHANNEL) as AppConstants
setAppConstants(appConstantsSnapshot)
contextBridge.exposeInMainWorld('inkmindConstants', appConstantsSnapshot)

// IPC 频道表自常量快照派生（单一来源 defaults/constants.json ipcChannels 段）；
// 直接取快照，不在模块顶层调 C()（等价数据，且与「引导第一动作」同一份对象）
const IPC_CHANNELS = appConstantsSnapshot.ipcChannels

// 预加载层（ADR-012：contextBridge 白名单 API 暴露）
// 禁止暴露 ipcRenderer 原始对象、require、process
// 渲染进程通过 window.inkmind.* 调用主进程

/** 事件订阅辅助：注册 handler 并返回卸载函数（消除全部 on* 方法的重复样板） */
const subscribe = (channel: string) => (callback: (data: unknown) => void): (() => void) => {
  const handler = (_event: unknown, data: unknown) => callback(data)
  ipcRenderer.on(channel, handler)
  return () => ipcRenderer.removeListener(channel, handler)
}

const api = {
  // 01-workspace
  workspace: {
    listNovels: () => ipcRenderer.invoke(IPC_CHANNELS.WORKSPACE_LIST_NOVELS),
    createNovel: (data: unknown) => ipcRenderer.invoke(IPC_CHANNELS.WORKSPACE_CREATE_NOVEL, data),
    ensureNovelTrack: (data: unknown) => ipcRenderer.invoke(IPC_CHANNELS.WORKSPACE_ENSURE_NOVEL, data),
    ensureScreenplayTrack: (data: unknown) => ipcRenderer.invoke(IPC_CHANNELS.WORKSPACE_ENSURE_SCREENPLAY, data),
    deleteNovels: (data: unknown) => ipcRenderer.invoke(IPC_CHANNELS.WORKSPACE_DELETE_NOVELS, data),
    readCover: (data: unknown) => ipcRenderer.invoke(IPC_CHANNELS.WORKSPACE_COVER_READ, data),
    scanNovels: () => ipcRenderer.invoke(IPC_CHANNELS.WORKSPACE_SCAN_NOVELS),
    openNovel: (data: unknown) => ipcRenderer.invoke(IPC_CHANNELS.WORKSPACE_OPEN_NOVEL, data),
    updateNovelMeta: (data: unknown) => ipcRenderer.invoke(IPC_CHANNELS.WORKSPACE_UPDATE_NOVEL_META, data),
    getNovel: (data: unknown) => ipcRenderer.invoke(IPC_CHANNELS.WORKSPACE_GET_NOVEL, data),
    showList: () => ipcRenderer.invoke(IPC_CHANNELS.WORKSPACE_SHOW_LIST),
    showSettings: () => ipcRenderer.invoke(IPC_CHANNELS.WORKSPACE_SHOW_SETTINGS),
    getPath: () => ipcRenderer.invoke(IPC_CHANNELS.WORKSPACE_GET_PATH),
    pickDirectory: () => ipcRenderer.invoke(IPC_CHANNELS.WORKSPACE_PICK_DIRECTORY),
    pickExternalFiles: (data?: unknown) => ipcRenderer.invoke(IPC_CHANNELS.WORKSPACE_PICK_EXTERNAL_FILES, data),
    // pick 固定值放在展开之后：调用方传入同名字段不得覆盖主进程裁决的会话意图
    prepareContextSelection: (data: { paths: string[] }) => ipcRenderer.invoke(IPC_CHANNELS.WORKSPACE_PICK_EXTERNAL_FILES, { ...data, pick: 'context' }),
    // 小说导出/导入（zip 包；对话框由主进程弹出，取消返回 canceled:true）
    exportNovel: (data: unknown) => ipcRenderer.invoke(IPC_CHANNELS.WORKSPACE_EXPORT_NOVEL, data),
    onNovelExportProgress: subscribe(IPC_CHANNELS.WORKSPACE_EXPORT_PROGRESS),
    importNovel: () => ipcRenderer.invoke(IPC_CHANNELS.WORKSPACE_IMPORT_NOVEL),
    // 小说记录变更推送（创建/删除/zip 导入/对话导入/失败清理）：列表页刷新卡片
    onNovelsChanged: subscribe(IPC_CHANNELS.WORKSPACE_NOVELS_CHANGED)
  },
  // 02-editor 文件系统
  editor: {
    readTree: () => ipcRenderer.invoke(IPC_CHANNELS.EDITOR_READ_TREE),
    readFile: (filePath: string) => ipcRenderer.invoke(IPC_CHANNELS.EDITOR_READ_FILE, filePath),
    writeFile: (data: unknown) => ipcRenderer.invoke(IPC_CHANNELS.EDITOR_WRITE_FILE, data),
    createEntry: (data: unknown) => ipcRenderer.invoke(IPC_CHANNELS.EDITOR_CREATE_ENTRY, data),
    // 大纲图格式文件读写（.mind/.tl 的画布与 JSON 源码双编辑面）：read 返回内容与版本戳，apply 携版本戳 CAS 全量写回
    readOutline: (data: unknown) => ipcRenderer.invoke(IPC_CHANNELS.OUTLINE_READ, data),
    applyOutline: (data: unknown) => ipcRenderer.invoke(IPC_CHANNELS.OUTLINE_APPLY, data),
    // 角色关系图投影读取（.rel 所在目录的角色卡扫描聚合；只读入口，回写走 applyOutline 单文件 CAS）
    readCharacterGraph: (data: unknown) => ipcRenderer.invoke(IPC_CHANNELS.CHARACTER_GRAPH_READ, data),
    renameEntry: (data: unknown) => ipcRenderer.invoke(IPC_CHANNELS.EDITOR_RENAME_ENTRY, data),
    deleteEntry: (data: unknown) => ipcRenderer.invoke(IPC_CHANNELS.EDITOR_DELETE_ENTRY, data),
    // 整书导出为单 txt：章节枚举/装配/落盘与保存对话框均主进程裁决，渲染层只收取消/成功回执
    exportBook: () => ipcRenderer.invoke(IPC_CHANNELS.EDITOR_EXPORT_BOOK),
    exportScript: (data: unknown) => ipcRenderer.invoke(IPC_CHANNELS.EDITOR_EXPORT_SCRIPT, data),
    scriptLineage: (data: unknown) => ipcRenderer.invoke(IPC_CHANNELS.EDITOR_SCRIPT_LINEAGE, data),
    moveEntry: (data: unknown) => ipcRenderer.invoke(IPC_CHANNELS.EDITOR_MOVE_ENTRY, data),
    copyEntry: (data: unknown) => ipcRenderer.invoke(IPC_CHANNELS.EDITOR_COPY_ENTRY, data),
    resolveAbsPath: (data: unknown) => ipcRenderer.invoke(IPC_CHANNELS.EDITOR_RESOLVE_ABS_PATH, data),
    searchInFiles: (data: unknown) => ipcRenderer.invoke(IPC_CHANNELS.EDITOR_SEARCH_IN_FILES, data),
    replaceInFiles: (data: unknown) => ipcRenderer.invoke(IPC_CHANNELS.EDITOR_REPLACE_IN_FILES, data),
    getCatalogChildren: (data: { parentPath: string }) => ipcRenderer.invoke(IPC_CHANNELS.EDITOR_CATALOG_CHILDREN, data),
    getCatalogDescriptions: () => ipcRenderer.invoke(IPC_CHANNELS.EDITOR_CATALOG_DESCRIPTIONS),
    // 主进程推送：文件树变化
    onTreeChanged: subscribe(IPC_CHANNELS.EDITOR_TREE_CHANGED),
    // 编辑区图片预览（base64 + mediaType；上限 imageGeneration.maxFileSizeBytes）
    readImage: (data: unknown) => ipcRenderer.invoke(IPC_CHANNELS.EDITOR_READ_IMAGE, data),
  },

  // 03-agent-engine
  agent: {
    chat: (data: unknown) => ipcRenderer.invoke(IPC_CHANNELS.AGENT_CHAT, data),
    clearSession: (data: unknown) => ipcRenderer.invoke(IPC_CHANNELS.AGENT_CLEAR_SESSION, data),
    switch: (data: unknown) => ipcRenderer.invoke(IPC_CHANNELS.AGENT_SWITCH, data),
    newSession: (data?: unknown) => ipcRenderer.invoke(IPC_CHANNELS.AGENT_NEW_SESSION, data),
    // 中止会话任务：taskId 缺省时中止该小说全部在途任务（返回被中止的 taskId 列表）
    abort: (data: unknown) => ipcRenderer.invoke(IPC_CHANNELS.AGENT_ABORT, data),
    // 待送达消息管理（插话/排队）：提升为插话 / 改为排队 / 撤回
    updatePending: (data: unknown) => ipcRenderer.invoke(IPC_CHANNELS.AGENT_PENDING_UPDATE, data),
    // 消息操作族（回退/编辑/重新生成/分支）：目标 = 用户消息所属任务/台账 id；
    // targetSessionId = 在新对话中分支的新会话键（省略 = 就地回退）
    forkSession: (data: unknown) => ipcRenderer.invoke(IPC_CHANNELS.AGENT_FORK_SESSION, data),
    resolveByPath: (data: unknown) => ipcRenderer.invoke(IPC_CHANNELS.AGENT_RESOLVE_BY_PATH, data),
    // 当前选中文件上报（工作台目录树选中变化时推一次；path 为 null 表示用户未选中任何条目）
    setCurrentFile: (data: unknown) => ipcRenderer.invoke(IPC_CHANNELS.AGENT_CURRENT_FILE_SET, data),
    effectiveModel: (data: unknown) => ipcRenderer.invoke(IPC_CHANNELS.AGENT_EFFECTIVE_MODEL, data),
    list: () => ipcRenderer.invoke(IPC_CHANNELS.AGENT_LIST),
    // 会话命令面（/compact、/goal）：存活会话直接执行，否则主进程建临时会话 resume 持久上下文
    runCommand: (data: unknown) => ipcRenderer.invoke(IPC_CHANNELS.AGENT_COMMAND_RUN, data),
    // 流式输出事件监听（主进程推送）
    onTextDelta: subscribe(IPC_CHANNELS.AGENT_TEXT_DELTA),
    onDone: subscribe(IPC_CHANNELS.AGENT_DONE),
    onError: subscribe(IPC_CHANNELS.AGENT_ERROR),
    onToolEvent: subscribe(IPC_CHANNELS.AGENT_TOOL_EVENT),
    onReasoning: subscribe(IPC_CHANNELS.AGENT_REASONING),
    onContextUsage: subscribe(IPC_CHANNELS.AGENT_CONTEXT_USAGE),
    listVersions: (data?: unknown) => ipcRenderer.invoke(IPC_CHANNELS.AGENT_VERSION_LIST, data),
    getVersionDiff: (data: unknown) => ipcRenderer.invoke(IPC_CHANNELS.AGENT_VERSION_DIFF, data),
    rollbackVersion: (data: unknown) => ipcRenderer.invoke(IPC_CHANNELS.AGENT_VERSION_ROLLBACK, data),
    onFileChange: subscribe(IPC_CHANNELS.AGENT_FILE_CHANGE),
    // 主进程推送：DeepSeek Harness 官方 subagent 编排事件
    onSubSessionEvent: subscribe(IPC_CHANNELS.AGENT_SUB_SESSION_EVENT),
    // 主进程推送：上下文压缩检查点（官方 dsh-compaction 的 compaction/summary）
    onCompaction: subscribe(IPC_CHANNELS.AGENT_COMPACTION),
    // 主进程推送：goal 投影变更（状态条）与持久会话修剪留痕（goal 清理 + toast）
    onGoalChanged: subscribe(IPC_CHANNELS.AGENT_GOAL_CHANGED),
    onSessionPruned: subscribe(IPC_CHANNELS.AGENT_SESSION_PRUNED),
    // 主进程推送：待送达消息送达（清徽标/物化气泡）与主进程侧移除（清退待送达状态）
    onPendingDelivered: subscribe(IPC_CHANNELS.AGENT_PENDING_DELIVERED),
    onPendingCancelled: subscribe(IPC_CHANNELS.AGENT_PENDING_CANCELLED),
    // 官方问答工具（dsh-tool-ask-user）宿主桥：提问推送 / 作答回填 / 终态收口
    onQuestionAsked: subscribe(IPC_CHANNELS.AGENT_QUESTION_ASKED),
    answerQuestion: (data: unknown) => ipcRenderer.invoke(IPC_CHANNELS.AGENT_QUESTION_ANSWER, data),
    onQuestionSettled: subscribe(IPC_CHANNELS.AGENT_QUESTION_SETTLED)
  },

  // 10-writing 增强写作 + 写作参数（章节字数区间）
  writing: {
    batchGenerate: (data: unknown) => ipcRenderer.invoke(IPC_CHANNELS.AGENT_BATCH_GENERATE, data),
    onBatchProgress: subscribe(IPC_CHANNELS.AGENT_BATCH_PROGRESS),
    articleRewrite: (data: unknown) => ipcRenderer.invoke(IPC_CHANNELS.AGENT_ARTICLE_REWRITE, data),
    get: () => ipcRenderer.invoke(IPC_CHANNELS.SETTINGS_WRITING_GET),
    save: (data: unknown) => ipcRenderer.invoke(IPC_CHANNELS.SETTINGS_WRITING_SAVE, data)
  },

  // 上下文压缩（摘要模型设置；官方 dsh-compaction-basic 的 summarization 对）
  compaction: {
    get: () => ipcRenderer.invoke(IPC_CHANNELS.SETTINGS_COMPACTION_GET),
    save: (data: unknown) => ipcRenderer.invoke(IPC_CHANNELS.SETTINGS_COMPACTION_SAVE, data)
  },

  // 08-pipeline 流水线
  pipeline: {
    list: (data: unknown) => ipcRenderer.invoke(IPC_CHANNELS.PIPELINE_LIST, data),
    create: (data: unknown) => ipcRenderer.invoke(IPC_CHANNELS.PIPELINE_CREATE, data),
    update: (data: unknown) => ipcRenderer.invoke(IPC_CHANNELS.PIPELINE_UPDATE, data),
    delete: (data: unknown) => ipcRenderer.invoke(IPC_CHANNELS.PIPELINE_DELETE, data),
    plan: (data: unknown) => ipcRenderer.invoke(IPC_CHANNELS.PIPELINE_PLAN, data),
    run: (data: unknown) => ipcRenderer.invoke(IPC_CHANNELS.PIPELINE_RUN, data),
    abort: (data: unknown) => ipcRenderer.invoke(IPC_CHANNELS.PIPELINE_ABORT, data),
    pause: (data: unknown) => ipcRenderer.invoke(IPC_CHANNELS.PIPELINE_PAUSE, data),
    resume: (data: unknown) => ipcRenderer.invoke(IPC_CHANNELS.PIPELINE_RESUME, data),
    templates: (data?: unknown) => ipcRenderer.invoke(IPC_CHANNELS.PIPELINE_TEMPLATES, data),
    runs: (data: unknown) => ipcRenderer.invoke(IPC_CHANNELS.PIPELINE_RUNS_LIST, data),
    runDetail: (data: unknown) => ipcRenderer.invoke(IPC_CHANNELS.PIPELINE_RUN_DETAIL, data),
    onUnitStart: subscribe(IPC_CHANNELS.PIPELINE_UNIT_START),
    onUnitDone: subscribe(IPC_CHANNELS.PIPELINE_UNIT_DONE),
    onUnitError: subscribe(IPC_CHANNELS.PIPELINE_UNIT_ERROR),
    onAuthoringState: subscribe(IPC_CHANNELS.PIPELINE_AUTHORING_STATE),
    onComplete: subscribe(IPC_CHANNELS.PIPELINE_COMPLETE),
    onProgress: subscribe(IPC_CHANNELS.PIPELINE_PROGRESS)
  },

  // 06-status-tracking（锁定/未锁定；文件与目录共用台账）
  status: {
    set: (data: unknown) => ipcRenderer.invoke(IPC_CHANNELS.STATUS_SET, data),
    syncDelete: (data: unknown) => ipcRenderer.invoke(IPC_CHANNELS.STATUS_SYNC_DELETE, data),
    syncRename: (data: unknown) => ipcRenderer.invoke(IPC_CHANNELS.STATUS_SYNC_RENAME, data),
    syncMove: (data: unknown) => ipcRenderer.invoke(IPC_CHANNELS.STATUS_SYNC_MOVE, data)
  },

  // 审批（工具调用逐次批准）：模式读取/切换 + 在途审批请求推送/作答/终态
  approval: {
    get: () => ipcRenderer.invoke(IPC_CHANNELS.SETTINGS_APPROVAL_GET),
    set: (data: unknown) => ipcRenderer.invoke(IPC_CHANNELS.SETTINGS_APPROVAL_SET, data),
    onAsked: subscribe(IPC_CHANNELS.AGENT_APPROVAL_ASKED),
    onSettled: subscribe(IPC_CHANNELS.AGENT_APPROVAL_SETTLED),
    respond: (data: unknown) => ipcRenderer.invoke(IPC_CHANNELS.AGENT_APPROVAL_RESPOND, data)
  },

  // 07-settings
  settings: {
    providerList: () => ipcRenderer.invoke(IPC_CHANNELS.SETTINGS_PROVIDER_LIST),
    providerSave: (data: unknown) => ipcRenderer.invoke(IPC_CHANNELS.SETTINGS_PROVIDER_SAVE, data),
    providerDelete: (data: unknown) => ipcRenderer.invoke(IPC_CHANNELS.SETTINGS_PROVIDER_DELETE, data),
    providerEnabledSet: (data: unknown) => ipcRenderer.invoke(IPC_CHANNELS.SETTINGS_PROVIDER_ENABLED_SET, data),
    providerCatalog: () => ipcRenderer.invoke(IPC_CHANNELS.SETTINGS_PROVIDER_CATALOG),
    modelList: () => ipcRenderer.invoke(IPC_CHANNELS.SETTINGS_MODEL_LIST),
    modelDiscover: (data: unknown) => ipcRenderer.invoke(IPC_CHANNELS.SETTINGS_MODEL_DISCOVER, data),
    modelTest: (data: unknown) => ipcRenderer.invoke(IPC_CHANNELS.SETTINGS_MODEL_TEST, data),
    modelSave: (data: unknown) => ipcRenderer.invoke(IPC_CHANNELS.SETTINGS_MODEL_SAVE, data),
    bindingGet: () => ipcRenderer.invoke(IPC_CHANNELS.SETTINGS_BINDING_GET),
    bindingSave: (data: unknown) => ipcRenderer.invoke(IPC_CHANNELS.SETTINGS_BINDING_SAVE, data),
    // 工具绑定（每代理可勾选的工具全集；目录取自本次运行注册表）
    toolBindingsGet: () => ipcRenderer.invoke(IPC_CHANNELS.SETTINGS_TOOLBINDINGS_GET),
    toolBindingsSave: (data: unknown) => ipcRenderer.invoke(IPC_CHANNELS.SETTINGS_TOOLBINDINGS_SAVE, data),
    scopesGet: () => ipcRenderer.invoke(IPC_CHANNELS.SETTINGS_SCOPES_GET),
    scopesSave: (data: unknown) => ipcRenderer.invoke(IPC_CHANNELS.SETTINGS_SCOPES_SAVE, data),
    agentPresetsGet: () => ipcRenderer.invoke(IPC_CHANNELS.SETTINGS_AGENT_PRESETS_GET),
    agentPresetsSave: (data: unknown) => ipcRenderer.invoke(IPC_CHANNELS.SETTINGS_AGENT_PRESETS_SAVE, data),
    templateSave: (data: unknown) => ipcRenderer.invoke(IPC_CHANNELS.SETTINGS_TEMPLATE_SAVE, data),
    templateDelete: (data: unknown) => ipcRenderer.invoke(IPC_CHANNELS.SETTINGS_TEMPLATE_DELETE, data),
    agentDefaultsReset: () => ipcRenderer.invoke(IPC_CHANNELS.SETTINGS_AGENT_DEFAULTS_RESET),
    templateDefaultsReset: () => ipcRenderer.invoke(IPC_CHANNELS.SETTINGS_TEMPLATE_DEFAULTS_RESET),
    templateFactoryMerge: () => ipcRenderer.invoke(IPC_CHANNELS.SETTINGS_TEMPLATE_FACTORY_MERGE),
    selectionActionsGet: () => ipcRenderer.invoke(IPC_CHANNELS.SETTINGS_SELECTION_ACTIONS_GET),
    selectionActionsSave: (data: unknown) => ipcRenderer.invoke(IPC_CHANNELS.SETTINGS_SELECTION_ACTIONS_SAVE, data),
    agentSuggestionsGet: () => ipcRenderer.invoke(IPC_CHANNELS.SETTINGS_AGENT_SUGGESTIONS_GET),
    agentSuggestionsSave: (data: unknown) => ipcRenderer.invoke(IPC_CHANNELS.SETTINGS_AGENT_SUGGESTIONS_SAVE, data),
    apiKeyStatus: () => ipcRenderer.invoke(IPC_CHANNELS.SETTINGS_APIKEY_STATUS),
    // 托盘（最小化到托盘）：意图读改写 settings.yaml 托盘段（托盘图标与关窗拦截由 main 收敛）
    trayGet: () => ipcRenderer.invoke(IPC_CHANNELS.SETTINGS_TRAY_GET),
    traySet: (data: unknown) => ipcRenderer.invoke(IPC_CHANNELS.SETTINGS_TRAY_SET, data),
    modelGatewayGet: () => ipcRenderer.invoke(IPC_CHANNELS.SETTINGS_MODEL_GATEWAY_GET),
    modelGatewaySet: (data: unknown) => ipcRenderer.invoke(IPC_CHANNELS.SETTINGS_MODEL_GATEWAY_SET, data),
    modelGatewayRotate: () => ipcRenderer.invoke(IPC_CHANNELS.SETTINGS_MODEL_GATEWAY_ROTATE),
    workspaceGet: () => ipcRenderer.invoke(IPC_CHANNELS.SETTINGS_WORKSPACE_GET),
    workspaceMigrate: (data: unknown) => ipcRenderer.invoke(IPC_CHANNELS.SETTINGS_WORKSPACE_MIGRATE, data),
    // 打开运行日志目录（main 侧 shell.openPath；目录解析与 logger 写入口径同源）
    openLogsDir: () => ipcRenderer.invoke(IPC_CHANNELS.SETTINGS_OPEN_LOGS_DIR),
    // 主进程推送：工作空间迁移完成（列表窗口刷新路径与小说列表）
    onWorkspaceChanged: subscribe(IPC_CHANNELS.SETTINGS_WORKSPACE_CHANGED),
    themeSet: (data: unknown) => ipcRenderer.invoke(IPC_CHANNELS.SETTINGS_THEME_SET, data),
    themeGet: () => ipcRenderer.invoke(IPC_CHANNELS.SETTINGS_THEME_GET),
    // 主进程广播：其他窗口切换主题后本窗口跟随（返回退订函数）
    onThemeChanged: subscribe(IPC_CHANNELS.SETTINGS_THEME_CHANGED),
    globalGet: () => ipcRenderer.invoke(IPC_CHANNELS.SETTINGS_GLOBAL_GET),
    globalSave: (data: unknown) => ipcRenderer.invoke(IPC_CHANNELS.SETTINGS_GLOBAL_SAVE, data),
    fontSizesGet: () => ipcRenderer.invoke(IPC_CHANNELS.SETTINGS_FONT_SIZES_GET),
    fontSizesSave: (data: unknown) => ipcRenderer.invoke(IPC_CHANNELS.SETTINGS_FONT_SIZES_SAVE, data),
    // 主进程广播：渲染层配置（选区快捷操作/代理建议/技能绑定）保存后各小说窗口重新加载（返回退订函数）
    onRendererConfigChanged: subscribe(IPC_CHANNELS.SETTINGS_RENDERER_CONFIG_CHANGED),
    // 全量设置导出/导入（zip 包；取消返回 canceled:true）
    exportAll: () => ipcRenderer.invoke(IPC_CHANNELS.SETTINGS_EXPORT),
    importAll: () => ipcRenderer.invoke(IPC_CHANNELS.SETTINGS_IMPORT),
    // 全局恢复出厂设置（两段式：factoryReset 清盘+重种子，成功后渲染层清 localStorage，
    // 再调 factoryResetRestart 触发自动重启；测试会话重启段返回 restarted:false 不重启）
    factoryReset: () => ipcRenderer.invoke(IPC_CHANNELS.SETTINGS_FACTORY_RESET),
    factoryResetRestart: () => ipcRenderer.invoke(IPC_CHANNELS.SETTINGS_FACTORY_RESET_RESTART)
  },

  // 15-skills 技能管理
  skills: {
    list: () => ipcRenderer.invoke(IPC_CHANNELS.SKILL_LIST),
    install: (data: unknown) => ipcRenderer.invoke(IPC_CHANNELS.SKILL_INSTALL, data),
    uninstall: (data: unknown) => ipcRenderer.invoke(IPC_CHANNELS.SKILL_UNINSTALL, data),
    bindingsSave: (data: unknown) => ipcRenderer.invoke(IPC_CHANNELS.SKILL_BINDINGS_SAVE, data),
    disabledSet: (data: unknown) => ipcRenderer.invoke(IPC_CHANNELS.SKILL_DISABLED_SET, data),
    forAgent: (data: unknown) => ipcRenderer.invoke(IPC_CHANNELS.SKILL_FOR_AGENT, data),
    // 技能目录树（设置页左栏）：只回结构与体量，不回文件内容
    tree: () => ipcRenderer.invoke(IPC_CHANNELS.SKILL_TREE),
    // 技能包内单个文本文件只读读取（设置页右栏）
    readFile: (data: unknown) => ipcRenderer.invoke(IPC_CHANNELS.SKILL_FILE_READ, data)
  },


  // 16-global-assistant 全局助手（小说列表页对话窗；事件流复用 agent.on* 频道，主进程按全局会话 ID 投递列表窗）
  globalAssistant: {
    chat: (data: unknown) => ipcRenderer.invoke(IPC_CHANNELS.GLOBAL_CHAT, data),
    switchAgent: (data: unknown) => ipcRenderer.invoke(IPC_CHANNELS.GLOBAL_SWITCH_AGENT, data),
    listAgents: () => ipcRenderer.invoke(IPC_CHANNELS.GLOBAL_LIST_AGENTS),
    newSession: (data?: unknown) => ipcRenderer.invoke(IPC_CHANNELS.GLOBAL_NEW_SESSION, data),
    abort: (data?: unknown) => ipcRenderer.invoke(IPC_CHANNELS.GLOBAL_ABORT, data),
    // 待送达消息管理（列表窗）：提升为插话 / 改为排队 / 撤回
    updatePending: (data: unknown) => ipcRenderer.invoke(IPC_CHANNELS.GLOBAL_PENDING_UPDATE, data),
    forkSession: (data: unknown) => ipcRenderer.invoke(IPC_CHANNELS.GLOBAL_FORK_SESSION, data),
    clearSession: (data: unknown) => ipcRenderer.invoke(IPC_CHANNELS.GLOBAL_CLEAR_SESSION, data),
    // 确认卡队列（模型经全局工具或快捷区直建，用户确认后主进程异步执行；状态迁移经 changed 推送）
    actionList: () => ipcRenderer.invoke(IPC_CHANNELS.GLOBAL_ACTION_LIST),
    actionConfirm: (data: unknown) => ipcRenderer.invoke(IPC_CHANNELS.GLOBAL_ACTION_CONFIRM, data),
    actionDiscard: (data: unknown) => ipcRenderer.invoke(IPC_CHANNELS.GLOBAL_ACTION_DISCARD, data),
    // 导入外部小说（弹窗「确定导入」）：登记来源授权并向全局助手发起一轮对话，导入由模型在该轮内完成
    startImport: (data: unknown) => ipcRenderer.invoke(IPC_CHANNELS.GLOBAL_IMPORT_START, data),
    onActionChanged: subscribe(IPC_CHANNELS.GLOBAL_ACTION_CHANGED)
  },

  // 17-image-generation 图片生成（封面图）：独立面板路径，不经对话框聊天
  image: {
    generate: (data: unknown) => ipcRenderer.invoke(IPC_CHANNELS.IMAGE_GENERATE, data),
    cancel: (data: unknown) => ipcRenderer.invoke(IPC_CHANNELS.IMAGE_CANCEL, data),
    // 主进程推送：UI 路径任务注册/收尾与工具路径落盘完成（均返回退订函数，按 novelId 过滤由渲染层负责）
    onTaskRegistered: subscribe(IPC_CHANNELS.IMAGE_TASK_REGISTERED),
    onTaskSettled: subscribe(IPC_CHANNELS.IMAGE_TASK_SETTLED),
    onGenerated: subscribe(IPC_CHANNELS.IMAGE_GENERATED),
    // 图像生成设置（供应商 CRUD / 测试连接 / 默认模型 / 全局作者名）
    providerList: () => ipcRenderer.invoke(IPC_CHANNELS.SETTINGS_IMAGE_PROVIDER_LIST),
    providerSave: (data: unknown) => ipcRenderer.invoke(IPC_CHANNELS.SETTINGS_IMAGE_PROVIDER_SAVE, data),
    providerDelete: (data: unknown) => ipcRenderer.invoke(IPC_CHANNELS.SETTINGS_IMAGE_PROVIDER_DELETE, data),
    test: (data: unknown) => ipcRenderer.invoke(IPC_CHANNELS.SETTINGS_IMAGE_TEST, data),
    saveDefault: (data: unknown) => ipcRenderer.invoke(IPC_CHANNELS.SETTINGS_IMAGE_DEFAULT_SAVE, data),
    authorGet: () => ipcRenderer.invoke(IPC_CHANNELS.SETTINGS_AUTHOR_GET),
    authorSave: (data: unknown) => ipcRenderer.invoke(IPC_CHANNELS.SETTINGS_AUTHOR_SAVE, data)
  },
  usage: {
    query: (data: unknown) => ipcRenderer.invoke(IPC_CHANNELS.USAGE_QUERY, data)
  },
  rename: {
    scan: (data: unknown) => ipcRenderer.invoke(IPC_CHANNELS.RENAME_SCAN, data),
    apply: (data: unknown) => ipcRenderer.invoke(IPC_CHANNELS.RENAME_APPLY, data)
  },

  // 自定义代理（plan §3/§24）：CRUD 走注册表读取层，写回 custom-agents.json
  customAgents: {
    list: () => ipcRenderer.invoke(IPC_CHANNELS.SETTINGS_CUSTOMAGENT_LIST),
    save: (data: unknown) => ipcRenderer.invoke(IPC_CHANNELS.SETTINGS_CUSTOMAGENT_SAVE, data),
    delete: (data: unknown) => ipcRenderer.invoke(IPC_CHANNELS.SETTINGS_CUSTOMAGENT_DELETE, data)
  },

  // 对外 MCP 服务：本机回环端点的启停、运行模式、令牌认证开关、状态与令牌轮换
  // （令牌明文仅此出口下发给设置面板；载荷字段校验在主进程）
  mcpServer: {
    status: () => ipcRenderer.invoke(IPC_CHANNELS.MCP_SERVER_STATUS),
    setEnabled: (data: unknown) => ipcRenderer.invoke(IPC_CHANNELS.MCP_SERVER_SET_ENABLED, data),
    rotateToken: () => ipcRenderer.invoke(IPC_CHANNELS.MCP_SERVER_ROTATE_TOKEN),
  },

  // 内置工具（降得快 / 朱雀检测）：开关意图 + 密钥（密钥内容不回传，仅状态与保存）
  builtinTools: {
    get: () => ipcRenderer.invoke(IPC_CHANNELS.SETTINGS_BUILTIN_TOOLS_GET),
    save: (data: unknown) => ipcRenderer.invoke(IPC_CHANNELS.SETTINGS_BUILTIN_TOOLS_SAVE, data)
  },

  // 13-notifications 系统通知
  notifications: {
    show: (data: unknown) => ipcRenderer.invoke(IPC_CHANNELS.NOTIFICATION_SHOW, data)
  },

  // 15-logging 渲染层日志转发（主进程统一落盘到工作空间 logs/）
  log: {
    write: (level: 'debug' | 'info' | 'warn' | 'error', message: string, source?: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.LOG_RENDERER_WRITE, { level, message, source })
  },

  // 窗口首屏就绪信号（白屏治理）：main.ts 在首屏视图挂载后调用，结束主进程 show:false 门控
  app: {
    rendererReady: () => ipcRenderer.send(IPC_CHANNELS.WINDOW_RENDERER_READY),
    // 当前软件版本号（设置窗展示用；主进程经 app-version 的单一真源解析 package.json 版本）
    version: () => ipcRenderer.invoke(IPC_CHANNELS.APP_VERSION_GET)
  },

  // 截图贴图：主应用窗口只调 start；snip.html/pin.html 两个轻量页使用余下频道。
  // 截图/贴图数据绝不离开本机；贴图页只拿主进程裁好的 PNG data URL。
  snip: {
    start: () => ipcRenderer.invoke(IPC_CHANNELS.SNIP_START),
    session: () => ipcRenderer.invoke(IPC_CHANNELS.SNIP_SESSION_GET),
    ready: () => ipcRenderer.invoke(IPC_CHANNELS.SNIP_READY),
    confirm: (data: unknown) => ipcRenderer.invoke(IPC_CHANNELS.SNIP_CONFIRM, data),
    cancel: () => ipcRenderer.invoke(IPC_CHANNELS.SNIP_CANCEL)
  },
  pin: {
    state: () => ipcRenderer.invoke(IPC_CHANNELS.PIN_STATE_GET),
    ready: () => ipcRenderer.invoke(IPC_CHANNELS.PIN_READY),
    focus: () => ipcRenderer.invoke(IPC_CHANNELS.PIN_FOCUS),
    move: (data: unknown) => ipcRenderer.invoke(IPC_CHANNELS.PIN_MOVE, data),
    menu: () => ipcRenderer.invoke(IPC_CHANNELS.PIN_MENU),
    close: () => ipcRenderer.invoke(IPC_CHANNELS.PIN_CLOSE)
  },
}

// contextBridge 白名单 API 暴露（ADR-012）
contextBridge.exposeInMainWorld('inkmind', api)

// 渲染层 window.inkmind 的类型真源为 src/inkmind-api.d.ts 的全局 InkmindApi 声明，此处不再重复导出别名
