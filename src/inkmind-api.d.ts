// window.inkmind 全局 API 类型声明（ADR-012：contextBridge 白名单 API）
// 此文件含顶层 import，本身即模块：declare global 将 InkmindApi 与 Window 扩展注入全局作用域

import type {
  NovelItem,
  CreateNovelRequest,
  CreateNovelResponse,
  DeleteNovelsRequest,
  DeleteNovelsResponse,
  ScanNovelsResponse,
  ReadNovelCoverRequest,
  ReadNovelCoverResponse,
  UpdateNovelMetaRequest,
  UpdateNovelMetaResponse,
  FileTreeNodeData,
  AgentPresetsGetResponse,
  AgentPresetsSaveRequest,
  GlobalSettingsGetResponse,
  GlobalSettingsSaveRequest,
  RendererConfigChangedPayload,
  FileChangeSummary,
  Provider,
  ProviderFormData,
  CatalogProviderOption,
  Model,
  AgentModelBinding,
  ExternalSkipReason
} from './shared/types/index.js'
import type { McpServerMode } from './shared/types/mcp.js'
import type { CharacterGraphReadResult } from './shared/types/character-graph.js'
import type { UsageQuery, UsageSummary } from './shared/types/usage.js'
import type {
  CustomAgentListResponse,
  CustomAgentDraft,
  CustomAgentSaveResponse,
  CustomAgentDeleteResponse,
  ToolBindingsResponse,
  ToolBindingsSaveRequest,
  McpServerStatus,
  BuiltinToolsStatusResponse,
  BuiltinToolsSaveRequest,
  CompactionSettingsResponse,
  CompactionSettingsSaveRequest
} from './shared/types/plan-features.js'
import type {
  VersionListRequest,
  VersionListResponse,
  VersionDiffResponse,
  RollbackVersionResponse
} from './shared/types/version.js'
import type {
  ExportNovelRequest,
  ExportNovelResponse,
  ExportBookResponse,
  ImportNovelResponse,
  ExportSettingsResponse,
  ImportSettingsResponse
} from './shared/types/transfer.js'
import type { AppConstants } from './shared/app-constants.js'
import type { DiagnosticsExportRequest, DiagnosticsExportResponse } from './shared/types/diagnostics.js'
import type {
  SearchInFilesInput,
  SearchInFilesResult,
  ReplaceInFilesInput,
  ReplaceInFilesResult
} from './shared/types/search.js'
import type {
  AgentChatRequest,
  SubSessionEventPayload,
  CompactionPayload,
  AgentTurnResponse,
  AgentSwitchRequest,
  AgentSwitchResponse,
  AgentNewSessionRequest,
  AgentNewSessionResponse,
  AgentAbortRequest,
  AgentAbortResponse,
  AgentClearSessionRequest,
  AgentClearSessionResponse,
  ResolveByPathRequest,
  ResolveByPathResponse,
  AgentListResponse,
  AgentErrorPayload,
  TextDeltaPayload,
  ReasoningPayload,
  DonePayload,
  ToolEventPayload,
  ContextUsagePayload,
  EffectiveModelResponse,
  AgentRunCommandRequest,
  AgentRunCommandResponse,
  AgentSessionPrunedPayload,
  AgentPendingUpdateRequest,
  AgentForkRequest,
  AgentForkResponse,
  AgentPendingUpdateResponse,
  PendingDeliveredPayload,
  PendingCancelledPayload,
  QuestionAskedPayload,
  QuestionAnswerRequest,
  QuestionSettledPayload
} from './shared/types/agent.js'
import type {
  WorkflowListRequest,
  WorkflowListResponse,
  WorkflowCreateRequest,
  WorkflowCreateResponse,
  WorkflowUpdateRequest,
  WorkflowUpdateResponse,
  WorkflowDeleteRequest,
  WorkflowDeleteResponse,
  WorkflowRunRequest,
  WorkflowRunResponse,
  WorkflowAbortRequest,
  WorkflowAbortResponse,
  WorkflowRunsListRequest,
  WorkflowRunsListResponse,
  WorkflowRunDetailRequest,
  WorkflowRunDetailResponse,
  WorkflowAttemptRequest,
  WorkflowAttemptResponse,
  WorkflowNodeTemplateListRequest,
  WorkflowNodeTemplateListResponse,
  WorkflowNodeTemplateSaveRequest,
  WorkflowNodeTemplateSaveResponse,
  WorkflowNodeTemplateDeleteRequest,
  WorkflowNodeTemplateDeleteResponse,
  WorkflowNodeStartPayload,
  WorkflowNodeProgressPayload,
  WorkflowNodeSettledPayload,
  WorkflowTransitionPayload,
  WorkflowCompletePayload
} from './shared/types/workflow.js'
import type {
  BatchGenerateRequest,
  BatchGenerateResponse,
  BatchProgressPayload,
  ArticleRewriteRequest
} from './shared/types/writing.js'
import type {
  StatusSetRequest,
  StatusSetResponse
} from './shared/types/status.js'
import type {
  ApprovalMode,
  ApprovalAskedPayload,
  ApprovalSettledPayload,
  ApprovalDecision
} from './shared/types/approval.js'
import type {
  SkillListResponse,
  SkillInstallResponse,
  SkillBindingsSaveRequest,
  SkillTreeResponse,
  ScopeMatrixRow,
  ScopeMatrixResponse
} from './shared/types/skills.js'
import type { SelectionActionConfig } from './shared/selection-actions.js'
import type { AgentSuggestionsMap } from './shared/agent-suggestions.js'
import type { FontSizes } from './shared/font-sizes.js'
import type {
  GlobalChatRequest,
  GlobalActionCard,
  GlobalActionListRequest,
  GlobalActionListResponse,
  GlobalActionConfirmRequest,
  GlobalActionConfirmResponse,
  GlobalActionDiscardRequest,
  GlobalActionDiscardResponse,
  GlobalImportStartRequest,
  GlobalImportStartResponse
} from './shared/types/global-assistant.js'
import type {
  ImageGenerateRequest,
  ImageGenerateResponse,
  ImageCancelRequest,
  ImageCancelResponse,
  ImageTaskPayload,
  ImageGeneratedPayload,
  ReadImageRequest,
  ReadImageResponse,
  ImageProviderListResponse,
  ImageProviderSaveRequest,
  ImageProviderSaveResponse,
  ImageProviderDeleteRequest,
  ImageProviderDeleteResponse,
  ImageTestRequest,
  ImageTestResponse,
  ImageModelDiscoverRequest,
  ImageModelDiscoverResponse,
  ImageDefaultSaveRequest,
  ImageDefaultSaveResponse,
  AuthorGetResponse,
  AuthorSaveRequest,
  AuthorSaveResponse
} from './shared/types/image.js'
import type {
  RenameScanRequest,
  RenameScanResponse,
  RenameApplyRequest,
  RenameApplyResponse
} from './shared/types/rename.js'
import type {
  SnipSessionInfo,
  SnipConfirmRequest,
  SnipStartResult,
  SnipActionResult,
  PinStateResponse,
  PinMoveRequest
} from './shared/types/snip.js'
declare global {
  interface InkmindApi {
    workspace: {
      listNovels: () => Promise<{ novels: NovelItem[] }>
      createNovel: (data: CreateNovelRequest) => Promise<CreateNovelResponse>
      /** 已有作品显式开启剧本轨（幂等；返回本次新建的种子文件，已存在不覆盖） */
      /** 批量删除小说（单本删除 = 长度为 1 的 novelIds）；deleteFiles=false 只移除列表记录，
       *  工作空间目录文件保留，可用 scanNovels 重新加入列表 */
      deleteNovels: (data: DeleteNovelsRequest) => Promise<DeleteNovelsResponse>
      /** 列表卡片封面位：读取该小说「设计/封面设计」下最新一张封面图（无封面/超限返回 success:false） */
      readCover: (data: ReadNovelCoverRequest) => Promise<ReadNovelCoverResponse>
      /** 扫描工作空间：把根下已有但未登记的小说目录收编进列表，返回本次新增条目 */
      scanNovels: () => Promise<ScanNovelsResponse>
      openNovel: (data: { novelId: string }) => Promise<{ success: boolean }>
      /** 书籍信息更新（书名/作者名；只动记录展示字段，目录与 id 不变） */
      updateNovelMeta: (data: UpdateNovelMetaRequest) => Promise<UpdateNovelMetaResponse>
      /** 单条记录查询（渲染层展示名数据源）；不存在返回 null */
      getNovel: (data: { novelId: string }) => Promise<{ novel: NovelItem | null }>
      showList: () => Promise<{ success: boolean }>
      showSettings: () => Promise<{ success: boolean }>
      getPath: () => Promise<{ path: string | null }>
      pickDirectory: () => Promise<{ path: string | null }>
      /** 外部选择：pick 四态（file=单个文件、files=仅文件多选、directories=仅目录多选整体放行、context=挂载清单刷新签发一次性票据）。
       *  files=逐个文件（内容注入单位），directories=目录本身（挂载单位是目录，内层文件不进清单也不预注入） */
      pickExternalFiles: (data?: { pick?: 'file' | 'files' | 'directories' | 'context'; paths?: string[] }) => Promise<{ files: string[]; directories: string[]; skipped: Array<{ path: string; reason: ExternalSkipReason }>; selectionId?: string }>
      /** 根据当前挂载清单签发一次性选择票据（文件与目录混装，按实盘形态分档）；聊天请求只消费 selectionId */
      prepareContextSelection: (data: { paths: string[] }) => Promise<{ files: string[]; directories: string[]; skipped: Array<{ path: string; reason: ExternalSkipReason }>; selectionId: string }>
      /** 小说导出：整目录（含版本历史/聊天历史）打包 zip；取消返回 canceled */
      exportNovel: (data: ExportNovelRequest) => Promise<ExportNovelResponse>
      /** 小说导出进度（仅发起导出的窗口收到；done/total 为已打包条目数与预估总数） */
      onNovelExportProgress: (cb: (payload: { novelId: string; done: number; total: number }) => void) => () => void
      /** 小说导入：选包解出目录（同名自动派生名称）并注册记录；取消返回 canceled */
      importNovel: () => Promise<ImportNovelResponse>
      /** 小说记录变更推送（创建/删除/导入/对话导入/失败清理）；返回退订函数 */
      onNovelsChanged: (callback: () => void) => (() => void)
    }
    editor: {
      readTree: () => Promise<{ tree: FileTreeNodeData[] }>
      readFile: (filePath: string) => Promise<{ content: string }>
      /** 写文件；expectedContent 为「写前比较并交换」的基准（渲染层最后已知在磁盘上的内容）：
       *  磁盘已不是那份就拒写（writeConflictDetected），避免旧缓冲静默覆盖外部的新内容。 */
      writeFile: (data: { filePath: string; content: string; expectedContent?: string }) => Promise<{ success: boolean }>
      createEntry: (data: { parentPath: string; name: string; type: 'file' | 'directory' }) => Promise<{ success: boolean }>
      /** 读取大纲图格式文件内容与版本戳（画布/源码两面回写 CAS 的比对基准） */
      readOutline: (data: { filePath: string }) => Promise<{ content: string; mtimeMs: number; hash: string }>
      /** 全量写回大纲图格式文件（CAS：mtime + sha256 不一致即拒绝为 STALE_OUTLINE） */
      applyOutline: (data: { filePath: string; content: string; mtimeMs: number; hash: string }) => Promise<{ success: boolean }>
      /** 读取角色关系图投影（扫描 .rel 所在目录的角色卡聚合节点与关系；只读入口，回写走 applyOutline 单文件 CAS） */
      readCharacterGraph: (data: { graphPath: string }) => Promise<CharacterGraphReadResult>
      renameEntry: (data: { oldPath: string; newName: string }) => Promise<{ success: boolean; finalName?: string }>
      deleteEntry: (data: { path: string }) => Promise<{ success: boolean }>
      /** 整书导出为单 txt（保存对话框由主进程弹出，取消返回 canceled） */
      exportBook: () => Promise<ExportBookResponse>
      /** 导出剧本：单集（path）或全剧（all=true 合并 剧本/ 下全部 .script）；txt/html/pdf；保存对话框由主进程弹出 */
      exportScript: (data: { path: string; all?: never; format: 'txt' | 'html' | 'pdf' } | { path?: never; all: true; format: 'txt' | 'html' | 'pdf' }) => Promise<
        { canceled: true } | { canceled: false; success: boolean; path: string; format: 'txt' | 'html' | 'pdf'; episodeCount: number }
      >
      /** 剧本血缘状态：〔改编自〕与〔已小说化〕的源文件是否存在、内容指纹是否已变化 */
      scriptLineage: (data: { path: string; content?: string }) => Promise<{
        sources: Array<{ path: string; recordedHash: string; currentHash: string | null; state: 'in-sync' | 'stale' | 'missing' | 'unknown' }>
        novelized: Array<{ path: string; recordedHash: string; currentHash: string | null; state: 'in-sync' | 'stale' | 'missing' | 'unknown' }>
      }>
      /** 移动文件/目录到目标目录；finalPath 为主进程物化的最终相对路径（渲染层权威值） */
      moveEntry: (data: { srcPath: string; destDirPath: string }) => Promise<{ success: boolean; finalPath: string }>
      /** 复制文件/目录到目标目录（粘贴-复制语义）；同名冲突自动派生副本名，finalPath 为最终相对路径 */
      copyEntry: (data: { srcPath: string; destDirPath: string }) => Promise<{ success: boolean; finalPath: string }>
      /** 导入系统外部文件/文件夹到目标目录（左侧树拖入/粘贴）；同名冲突派生副本名，失败条目进 errors */
      importExternal: (data: { sourcePaths: string[]; destDirPath: string }) => Promise<{
        success: boolean
        entries: Array<{ sourcePath: string; finalPath: string; kind: 'file' | 'directory' }>
        errors: Array<{ sourcePath: string; reason: string }>
      }>
      /** 取 Electron File 对象的磁盘绝对路径（webUtils 代理；非磁盘文件返回空串） */
      pathForFile: (file: File) => string
      /** 解析条目的工作空间绝对路径（文件树「复制路径」）；拒绝 .inkmind 与越界路径 */
      resolveAbsPath: (data: { path: string }) => Promise<{ absPath: string }>
      searchInFiles: (data: SearchInFilesInput) => Promise<SearchInFilesResult>
      replaceInFiles: (data: ReplaceInFilesInput) => Promise<ReplaceInFilesResult>
      onTreeChanged: (callback: (data: { changedPaths: string[] }) => void) => (() => void)
      /** 获取父目录下的预设子目录建议（含作用描述；新建目录对话框候选项） */
      getCatalogChildren: (data: { parentPath: string }) => Promise<{ options: Array<{ name: string; description: string }> }>
      /** 获取全部清单目录路径→作用描述映射（目录树 tooltip） */
      getCatalogDescriptions: () => Promise<Record<string, string>>
      /** 当前项目写作参数（项目覆盖 / 工作空间默认 / 最终生效与来源；结构化 JSON） */
      getProjectWritingParams: () => Promise<import('@shared/project-writing-params').ProjectWritingParamsPayload>
      /** 保存当前项目写作参数覆盖（整组替换：未出现字段 = 清除覆盖、恢复继承；带 expectedRevision 并发保护） */
      saveProjectWritingParams: (data: import('@shared/project-writing-params').ProjectWritingParamsSaveRequest) => Promise<import('@shared/project-writing-params').ProjectWritingParamsPayload>
      /** 编辑区图片预览：读取工作空间图片文件为 base64（上限 imageGeneration.maxFileSizeBytes） */
      readImage: (data: ReadImageRequest) => Promise<ReadImageResponse>
    }
    agent: {
      chat: (data: AgentChatRequest) => Promise<AgentTurnResponse>
      clearSession: (data: AgentClearSessionRequest) => Promise<AgentClearSessionResponse>
      switch: (data: AgentSwitchRequest) => Promise<AgentSwitchResponse>
      newSession: (data?: AgentNewSessionRequest) => Promise<AgentNewSessionResponse>
      /** 中止会话任务：taskId 缺省时中止该小说全部在途任务，返回被中止的 taskId 列表 */
      abort: (data: AgentAbortRequest) => Promise<AgentAbortResponse>
      /** 待送达消息管理（插话/排队）：提升为插话 / 改为排队 / 撤回；失败经 reason 携带中文原因 */
      updatePending: (data: AgentPendingUpdateRequest) => Promise<AgentPendingUpdateResponse>
      /** 回退到已生效消息（fork atSeq）：渲染层随后截断本地对话，下一条消息从回退点继续 */
      forkSession: (data: AgentForkRequest) => Promise<AgentForkResponse>
      resolveByPath: (data: ResolveByPathRequest) => Promise<ResolveByPathResponse>
      /** 查询代理生效模型（会话前上下文用量条预览）；未绑定且无全局默认时 model 为 null。
       *  modelId 传入临时覆盖时返回该模型的展示元数据（预览口径与请求装配同源） */
      effectiveModel: (data: { agentId: string; modelId?: string }) => Promise<EffectiveModelResponse>
      list: () => Promise<AgentListResponse>
      /** 会话命令面（/compact）：存活会话直接执行，否则主进程建临时会话 resume 持久上下文后执行即弃 */
      runCommand: (data: AgentRunCommandRequest) => Promise<AgentRunCommandResponse>
      onTextDelta: (callback: (data: TextDeltaPayload) => void) => (() => void)
      onReasoning: (callback: (data: ReasoningPayload) => void) => (() => void)
      onDone: (callback: (data: DonePayload) => void) => (() => void)
      onError: (callback: (data: AgentErrorPayload) => void) => (() => void)
      onToolEvent: (callback: (data: ToolEventPayload) => void) => (() => void)
      onContextUsage: (callback: (data: ContextUsagePayload) => void) => (() => void)
      listVersions: (data?: VersionListRequest) => Promise<VersionListResponse>
      getVersionDiff: (data: { versionId: string }) => Promise<VersionDiffResponse>
      rollbackVersion: (data: { versionId: string; force?: boolean; content?: string }) => Promise<RollbackVersionResponse>
      onFileChange: (callback: (data: FileChangeSummary) => void) => (() => void)
      onSubSessionEvent: (callback: (data: SubSessionEventPayload) => void) => (() => void)
      /** 主进程推送：上下文压缩检查点（官方 dsh-compaction 的 compaction/summary 投影） */
      onCompaction: (callback: (data: CompactionPayload) => void) => (() => void)
      /** 主进程推送：持久会话修剪留痕（渲染层 toast 告知历史已清理） */
      onSessionPruned: (callback: (data: AgentSessionPrunedPayload) => void) => (() => void)
      /** 主进程推送：待送达消息送达（清待插入徽标 / 物化为消息气泡）与主进程侧移除（清退待送达状态） */
      onPendingDelivered: (callback: (data: PendingDeliveredPayload) => void) => (() => void)
      onPendingCancelled: (callback: (data: PendingCancelledPayload) => void) => (() => void)
      /** 官方问答工具（dsh-tool-ask-user）宿主桥：提问推送 / 作答回填 / 终态收口 */
      onQuestionAsked: (callback: (data: QuestionAskedPayload) => void) => (() => void)
      answerQuestion: (data: QuestionAnswerRequest) => Promise<{ success: boolean }>
      cancelQuestion: (data: { requestId: string }) => Promise<{ success: boolean }>
      onQuestionSettled: (callback: (data: QuestionSettledPayload) => void) => (() => void)
    }
    status: {
      set: (data: StatusSetRequest) => Promise<StatusSetResponse>
      syncDelete: (data: { filePath: string }) => Promise<{ filePath: string; removed: boolean }>
      syncRename: (data: { oldPath: string; newPath: string }) => Promise<{ oldPath: string; newPath: string; migrated: boolean }>
      syncMove: (data: { oldPath: string; newPath: string }) => Promise<{ oldPath: string; newPath: string; migrated: boolean }>
    }
    approval: {
      /** 读审批模式（manual / auto / full） */
      get: () => Promise<{ mode: ApprovalMode }>
      /** 切换审批模式（跨窗口广播 approvalMode） */
      set: (data: { mode: ApprovalMode }) => Promise<{ success: boolean; mode: ApprovalMode }>
      /** 主进程推送：有副作用的工具调用等待批准 */
      onAsked: (callback: (data: ApprovalAskedPayload) => void) => (() => void)
      /** 主进程推送：审批请求作废（轮次中止 / 关窗） */
      onSettled: (callback: (data: ApprovalSettledPayload) => void) => (() => void)
      /** 作答：allow = 仅本次放行，reject = 拒绝本次调用 */
      respond: (data: { requestId: string; decision: ApprovalDecision }) => Promise<{ success: boolean }>
    }
    workflow: {
      list: (data: WorkflowListRequest) => Promise<WorkflowListResponse>
      create: (data: WorkflowCreateRequest) => Promise<WorkflowCreateResponse>
      update: (data: WorkflowUpdateRequest) => Promise<WorkflowUpdateResponse>
      delete: (data: WorkflowDeleteRequest) => Promise<WorkflowDeleteResponse>
      run: (data: WorkflowRunRequest) => Promise<WorkflowRunResponse>
      abort: (data: WorkflowAbortRequest) => Promise<WorkflowAbortResponse>
      runs: (data: WorkflowRunsListRequest) => Promise<WorkflowRunsListResponse>
      runDetail: (data: WorkflowRunDetailRequest) => Promise<WorkflowRunDetailResponse>
      attempt: (data: WorkflowAttemptRequest) => Promise<WorkflowAttemptResponse>
      /** 自定义节点模板（工作空间级）：列出 / 保存 / 删除 */
      nodeTemplates: (data?: WorkflowNodeTemplateListRequest) => Promise<WorkflowNodeTemplateListResponse>
      saveNodeTemplate: (data: WorkflowNodeTemplateSaveRequest) => Promise<WorkflowNodeTemplateSaveResponse>
      deleteNodeTemplate: (data: WorkflowNodeTemplateDeleteRequest) => Promise<WorkflowNodeTemplateDeleteResponse>
      onNodeStart: (callback: (data: WorkflowNodeStartPayload) => void) => (() => void)
      onNodeProgress: (callback: (data: WorkflowNodeProgressPayload) => void) => (() => void)
      onNodeSettled: (callback: (data: WorkflowNodeSettledPayload) => void) => (() => void)
      onTransition: (callback: (data: WorkflowTransitionPayload) => void) => (() => void)
      onComplete: (callback: (data: WorkflowCompletePayload) => void) => (() => void)
    }
    writing: {
      batchGenerate: (data: BatchGenerateRequest) => Promise<BatchGenerateResponse>
      onBatchProgress: (callback: (data: BatchProgressPayload) => void) => (() => void)
      articleRewrite: (data: ArticleRewriteRequest) => Promise<AgentTurnResponse>
    }
    /** 上下文压缩摘要模型（官方 dsh-compaction-basic 的 summarization 对）：
     *  空对 = 跟随会话路由；save 后运行时已驻留则热重载压缩引擎 */
    compaction: {
      get: () => Promise<CompactionSettingsResponse>
      save: (data: CompactionSettingsSaveRequest) => Promise<CompactionSettingsResponse & { reloaded: boolean }>
    }
    settings: {
      providerList: () => Promise<Provider[]>
      providerSave: (data: ProviderFormData) => Promise<{ success: boolean; id: string }>
      providerDelete: (data: { id: string }) => Promise<{ success: boolean; customAgentsCleared: number }>
      /** 供应商停用开关（models.json enabled 字段；停用 = 配置保留但不挂载、模型不出现在选择处） */
      providerEnabledSet: (data: { id: string; enabled: boolean }) => Promise<{ success: boolean; enabled: boolean }>
      /** 官方目录供应商清单（设置页选择器；pi-ai 内置目录实时读取） */
      providerCatalog: () => Promise<{ providers: CatalogProviderOption[] }>
      modelDiscover: (data: { providerId: string }) => Promise<{ models: Model[] }>
      /** 对单个已保存模型发起一次最小对话请求（不是拉取 /models 清单）；结果存主进程本次运行期内存 */
      modelTest: (data: { providerId: string; modelId: string }) => Promise<{ success: boolean; text?: string; reason?: string }>
      modelList: () => Promise<{ models: Model[] }>
      modelSave: (data: { providerId: string; models: Model[]; replace?: boolean }) => Promise<{ success: boolean }>
      bindingGet: () => Promise<{ defaultModelId?: string | null; defaultThinkingLevel?: string; bindings: AgentModelBinding[] }>
      bindingSave: (data: { defaultModelId?: string | null; defaultThinkingLevel?: string | null; bindings: AgentModelBinding[] }) => Promise<{ success: boolean }>
      /** 工具绑定：工具目录（本次运行注册表）+ 各代理出厂绑定与生效勾选 */
      toolBindingsGet: () => Promise<ToolBindingsResponse>
      /** 工具绑定保存：按代理整表覆盖勾选清单（出厂清单之外的项忽略） */
      toolBindingsSave: (data: ToolBindingsSaveRequest) => Promise<{ success: boolean }>
      /** 代理作用域矩阵（scope-matrix.json 真源；list/novel/both 三态） */
      scopesGet: () => Promise<ScopeMatrixResponse>
      scopesSave: (data: { rows: ScopeMatrixRow[] }) => Promise<{ success: boolean; warnings?: string[] }>
      /** safeStorage 可用性（false 时拒绝保存新 API Key，供应商面板展示安全警示） */
      apiKeyStatus: () => Promise<{ storageAvailable: boolean }>
      /** 托盘（最小化到托盘）：意图读取与切换（settings.yaml 托盘段） */
      trayGet: () => Promise<{ enabled: boolean }>
      traySet: (data: { enabled: boolean }) => Promise<{ success: boolean; enabled: boolean }>
      selectionActionsGet: () => Promise<{ actions: SelectionActionConfig[] }>
      selectionActionsSave: (data: { actions: SelectionActionConfig[] }) => Promise<{ actions: SelectionActionConfig[] }>
      agentSuggestionsGet: () => Promise<{ suggestions: AgentSuggestionsMap }>
      agentSuggestionsSave: (data: { suggestions: AgentSuggestionsMap }) => Promise<{ suggestions: AgentSuggestionsMap }>
      /** 代理配置读取（agent-presets.yml 真源：全局基础 + 各代理 persona） */
      agentPresetsGet: () => Promise<AgentPresetsGetResponse>
      /** 代理配置保存（可选字段分别落盘；persona 逐字段校验） */
      agentPresetsSave: (data: AgentPresetsSaveRequest) => Promise<{ success: boolean }>
      agentDefaultsReset: () => Promise<{ success: boolean }>
      /** 出厂模板增量补齐：把出厂新增模板追加进工作空间模板文件（已有条目不动） */
      workspaceGet: () => Promise<{ path: string | null }>
      workspaceMigrate: (data: { toPath: string }) => Promise<{ success: boolean }>
      /** 打开运行日志目录（系统文件管理器）；目录不存在时先创建。失败软返回，reason 携带系统错误串 */
      openLogsDir: () => Promise<{ success: boolean; reason?: string; path?: string }>
      /** 订阅工作空间迁移完成推送（主进程迁移成功后发送，无载荷）；返回退订函数 */
      onWorkspaceChanged: (callback: () => void) => (() => void)
      themeSet: (data: { variant: 'light' | 'dark'; palette?: string }) => Promise<{ success: boolean }>
      /** 读取主进程持久化的主题（config.json 权威值）：渲染层启动对账用 */
      themeGet: () => Promise<{ variant: 'light' | 'dark'; palette: string }>
      /** 订阅其他窗口的主题切换广播（主进程转发，发送方窗口不收到）；返回退订函数 */
      onThemeChanged: (callback: (data: { variant: 'light' | 'dark'; palette: string }) => void) => (() => void)
      /** 工作空间级设置读取（工作空间根 AGENTS.md + .inkmind/settings.yaml inkmind-mcp 段） */
      globalGet: () => Promise<GlobalSettingsGetResponse>
      /** 全局设置保存：instructions/mcp 均可选 */
      globalSave: (data: GlobalSettingsSaveRequest) => Promise<{ success: boolean }>
      /** 三区域字号读取（工作空间 .inkmind/font-sizes.json；缺失/损坏回退出厂默认） */
      fontSizesGet: () => Promise<{ fontSizes: FontSizes }>
      /** 三区域字号保存：三键齐全（sidebar/editor/timeline），越界值主进程钳制后落盘并跨窗口广播 */
      fontSizesSave: (data: { fontSizes: FontSizes }) => Promise<{ success: boolean; fontSizes: FontSizes }>
      /** 订阅渲染层配置变更广播（选区快捷操作/代理建议/技能绑定保存后主进程转发，发送方窗口也收到以便自刷新）；返回退订函数 */
      onRendererConfigChanged: (callback: (data: RendererConfigChangedPayload) => void) => (() => void)
      /** 全量设置导出：工作空间 .inkmind（排除加密凭据/小说记录/种子标记）+ 根 AGENTS.md + 界面偏好 */
      exportAll: () => Promise<ExportSettingsResponse>
      /** 导出诊断包 zip（主进程本地程序化收集日志/会话/配置/环境；取消返回 canceled:true） */
      exportDiagnostics: (data?: DiagnosticsExportRequest) => Promise<DiagnosticsExportResponse>
      /** 全量设置导入：同名覆盖回写工作空间，常量层/MCP/主题随之热应用；取消返回 canceled */
      importAll: () => Promise<ImportSettingsResponse>
      /** 全局恢复出厂设置（执行段）：清盘工作空间自定义设置并重种子，保留小说产物；
       *  忙（AI 任务/工作流/导入）或关窗被取消时以中文原因拒绝 */
      factoryReset: () => Promise<{ success: boolean }>
      /** 恢复出厂设置（重启段）：渲染层清空 localStorage 与草稿脏标记后调用，延迟调度自动重启；
       *  测试会话不重启（restarted:false） */
      factoryResetRestart: () => Promise<{ success: boolean; restarted: boolean }>
    }
    skills: {
      list: () => Promise<SkillListResponse>
      install: (data: { sourceDir: string }) => Promise<SkillInstallResponse>
      uninstall: (data: { skillId: string }) => Promise<{ success: boolean }>
      bindingsSave: (data: SkillBindingsSaveRequest) => Promise<{ success: boolean }>
      /** 停用/启用单个技能：启用方向过必配凭据闸门，未配置时拒绝并抛中文原因 */
      disabledSet: (data: { skillId: string; disabled: boolean }) => Promise<{ success: boolean }>
      forAgent: (data: { agentId: string }) => Promise<{ skills: Array<{ id: string; name: string; description: string; version?: string }> }>
      /** 技能目录树（设置页左栏）：逐技能包递归出文件树（含体量与是否文本） */
      tree: () => Promise<SkillTreeResponse>
      /** 技能包内单个文本文件的只读读取（越界/链接/非文本/超限抛中文原因） */
      readFile: (data: { skillId: string; path: string }) => Promise<{ content: string }>
    }

    /** 16-global-assistant 全局助手（小说列表页对话窗）：对话经 GLOBAL_CHAT，
     *  流式事件复用 agent.on*（主进程按全局会话 ID 投递列表窗）；五类全局变更走确认卡 */
    globalAssistant: {
      chat: (data: GlobalChatRequest) => Promise<AgentTurnResponse>
      switchAgent: (data: { agentId: string; sessionId?: string }) => Promise<AgentSwitchResponse>
      /** 列表页代理清单（main 侧按作用域裁决后的可见集；渲染层不再镜像白名单） */
      listAgents: () => Promise<AgentListResponse>
      newSession: (data?: { agentId?: string; sessionId?: string }) => Promise<AgentNewSessionResponse>
      abort: (data?: { taskId?: string }) => Promise<AgentAbortResponse>
      /** 待送达消息管理（列表窗）：提升为插话 / 改为排队 / 撤回；失败经 reason 携带中文原因 */
      updatePending: (data: AgentPendingUpdateRequest) => Promise<AgentPendingUpdateResponse>
      /** 回退到已生效消息（fork atSeq）：与右栏共用同一会话内核 */
      forkSession: (data: AgentForkRequest) => Promise<AgentForkResponse>
      clearSession: (data: AgentClearSessionRequest) => Promise<AgentClearSessionResponse>
      actionList: (data: GlobalActionListRequest) => Promise<GlobalActionListResponse>
      /** 确认执行：主进程立即返回 executing 态卡片并异步跑执行器，终态经 onActionChanged 推送 */
      actionConfirm: (data: GlobalActionConfirmRequest) => Promise<GlobalActionConfirmResponse>
      actionDiscard: (data: GlobalActionDiscardRequest) => Promise<GlobalActionDiscardResponse>
      /** 导入外部小说（弹窗「确定导入」）：登记来源授权并向全局助手发起一轮对话，导入由模型在该轮内完成 */
      startImport: (data: GlobalImportStartRequest) => Promise<GlobalImportStartResponse>
      /** 确认卡状态迁移推送（创建/executing/executed/failed 全量经此频道 upsert） */
      onActionChanged: (callback: (data: GlobalActionCard) => void) => (() => void)
    }

    /** 17-image-generation 图片生成（封面图）：独立面板路径 + dsh generate_image 工具共用 image-service；
     *  未配置图像模型时工具对文本对话不可见，面板入口提示 imageGeneration.notConfiguredMessage */
    image: {
      generate: (data: ImageGenerateRequest) => Promise<ImageGenerateResponse>
      cancel: (data: ImageCancelRequest) => Promise<ImageCancelResponse>
      /** UI 路径任务注册推送（获得 taskId 后 cancel 可用）；返回退订函数 */
      onTaskRegistered: (callback: (data: ImageTaskPayload) => void) => (() => void)
      /** UI 路径任务收尾推送（成功/失败/取消均送达）；返回退订函数 */
      onTaskSettled: (callback: (data: ImageTaskPayload) => void) => (() => void)
      /** 图片落盘完成推送（工具与面板两路径）；返回退订函数 */
      onGenerated: (callback: (data: ImageGeneratedPayload) => void) => (() => void)
      providerList: () => Promise<ImageProviderListResponse>
      providerSave: (data: ImageProviderSaveRequest) => Promise<ImageProviderSaveResponse>
      providerDelete: (data: ImageProviderDeleteRequest) => Promise<ImageProviderDeleteResponse>
      test: (data: ImageTestRequest) => Promise<ImageTestResponse>
      discover: (data: ImageModelDiscoverRequest) => Promise<ImageModelDiscoverResponse>
      saveDefault: (data: ImageDefaultSaveRequest) => Promise<ImageDefaultSaveResponse>
      authorGet: () => Promise<AuthorGetResponse>
      authorSave: (data: AuthorSaveRequest) => Promise<AuthorSaveResponse>
    }

    usage: {
      query: (data: UsageQuery) => Promise<{ success: boolean; rows: Array<UsageSummary & { label?: string }> }>
    }
    rename: {
      scan: (data: RenameScanRequest) => Promise<RenameScanResponse>
      apply: (data: RenameApplyRequest) => Promise<RenameApplyResponse>
    }
    /** plan §3/§24：自定义代理 CRUD（写回 .inkmind/agents/custom-agents.json） */
    customAgents: {
      list: () => Promise<CustomAgentListResponse>
      save: (data: { agent: CustomAgentDraft; originalId?: string }) => Promise<CustomAgentSaveResponse>
      delete: (data: { id: string }) => Promise<CustomAgentDeleteResponse>
    }
    /** 对外 MCP 服务：启停、状态与令牌轮换（外部 AI 软件按官方 MCP 协议调本项目） */
    mcpServer: {
      status: () => Promise<McpServerStatus>
      setEnabled: (data: { enabled: boolean; mode?: McpServerMode; requireAuth?: boolean }) => Promise<McpServerStatus>
      rotateToken: () => Promise<McpServerStatus>
    }
    /** 内置工具（降得快 humanize_text / 朱雀检测 detect_ai_text）：开关意图与密钥（密钥内容永不回传） */
    builtinTools: {
      get: () => Promise<BuiltinToolsStatusResponse>
      save: (data: BuiltinToolsSaveRequest) => Promise<{ success: boolean; tools: BuiltinToolsStatusResponse['tools'] }>
    }
    /** 写作参数（工作空间默认，固定存 .inkmind/writing-params.json；项目级覆盖走 editor.*） */
    writingParams: {
      get: () => Promise<import('@shared/project-writing-params').GlobalWritingParamsPayload>
      save: (data: import('@shared/project-writing-params').GlobalWritingParamsSaveRequest) => Promise<import('@shared/project-writing-params').GlobalWritingParamsPayload>
    }

    notifications: {
      show: (data: { title: string; body?: string }) => Promise<{ success: boolean; reason?: string }>
    }
    /** 15-logging 渲染层日志转发：主进程统一落盘到工作空间 logs/ 目录（按天分文件）。
     *  source 为调用来源标识（console 钩子传 'console'，全局异常监听传 'global-error' 等）；
     *  非法负载不抛异常，以 { success:false, reason } 返回。 */
    log: {
      write: (level: 'debug' | 'info' | 'warn' | 'error', message: string, source?: string) => Promise<{ success: boolean; reason?: string }>
    },
    /** 窗口首屏就绪信号（白屏治理）：main.ts 首屏视图挂载后调用，结束主进程 show:false 门控显示窗口 */
    app: {
      rendererReady: () => void
      notifyCloseCancelled: () => void
      onMacMenuCommand: (callback: (command: import('./shared/mac-commands').MacCommand) => void) => () => void
      /** 当前软件版本号（设置窗展示用；主进程经 app-version 单一真源解析 package.json 版本） */
      version: () => Promise<{ version: string }>
    }
    /** 截图贴图：主应用窗口用 start；snip.html 选择层用 session/ready/confirm/cancel */
    snip: {
      start: () => Promise<SnipStartResult>
      session: () => Promise<SnipSessionInfo>
      ready: () => Promise<SnipActionResult>
      confirm: (data: SnipConfirmRequest) => Promise<SnipActionResult>
      cancel: () => Promise<SnipActionResult>
    }
    /** 贴图窗口（pin.html）：取图、上屏、聚焦、拖动、右键菜单与关闭 */
    pin: {
      state: () => Promise<PinStateResponse>
      ready: () => Promise<SnipActionResult>
      focus: () => Promise<SnipActionResult>
      move: (data: PinMoveRequest) => Promise<SnipActionResult>
      menu: () => Promise<SnipActionResult>
      close: () => Promise<SnipActionResult>
    }
  }

  interface Window {
    inkmind: InkmindApi
    /** preload 同步注入的合并常量快照（shared/app-config C() 渲染层自动填充源） */
    inkmindConstants?: AppConstants
  }
}