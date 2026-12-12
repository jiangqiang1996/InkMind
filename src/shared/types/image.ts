// 图片生成（封面图）IPC 契约类型：main（image-service / ipc/image.ts / dsh-tools）与
// 渲染层（封面生成面板 / 设置图像面板 / 聊天图片结果卡 / 编辑区图片预览）共用。
// 配置形态（ImageProviderEntry / ModelsFile.imageProviders）在 main/fs/models-config.ts；
// 常量取值真源 defaults/constants.json imageGeneration 段。

/** 生成产物条目（工作空间相对路径，POSIX 分隔符） */
export interface GeneratedImageFile {
  path: string
  mediaType: string
  bytes: number
}

/** IMAGE_GENERATE 请求（独立封面面板路径；工具路径经 dsh-tools 内部直调 image-service 同型参数） */
export interface ImageGenerateRequest {
  novelId: string
  prompt: string
  /** 书名文字渲染约束；提供时按 imageGeneration.titleInstructionTemplate 追加进提示词 */
  title?: string
  /** 作者名文字渲染约束；未提供时服务端自动解析（单本 author → 全局 defaultAuthorName） */
  author?: string
  /** 'providerId:modelId'；缺省用 defaultImageModelId */
  modelId?: string
  /** 宽x高，须在 imageGeneration.sizePresets 白名单内；缺省 defaultSize */
  size?: string
  /** 候选张数 1..imageGeneration.maxCandidates */
  n?: number
  seed?: number
  /** 参考图（图生图）：工作空间相对路径数组 */
  referencePaths?: string[]
  /** 落盘目录（工作空间相对路径）；缺省 imageGeneration.outputDir */
  outputDir?: string
}

export type ImageGenerateResponse =
  | { success: true; files: GeneratedImageFile[]; model: string; warnings: string[] }
  | { success: false; reason: string }

/** IMAGE_CANCEL 请求/响应 */
export interface ImageCancelRequest { taskId: string }
/** 取消响应与同域 IMAGE_GENERATE 契约一致：坏参/未命中以 { success:false, reason } 返回，
 *  IPC rejection 仅留给系统性故障（渲染层单一错误处理路径） */
export type ImageCancelResponse =
  | { success: true }
  | { success: false; reason: string }

/** IMAGE_TASK_REGISTERED / IMAGE_TASK_SETTLED 推送载荷（UI 路径任务生命周期，渲染层据 taskId 关联取消） */
export interface ImageTaskPayload {
  taskId: string
  novelId: string
}

/** IMAGE_GENERATED 推送载荷（工具路径与 UI 路径落盘完成后都推送；聊天图片结果卡与文件树刷新消费） */
export interface ImageGeneratedPayload {
  novelId: string
  files: GeneratedImageFile[]
  model: string
  /** 触发来源：tool=dsh generate_image 工具；panel=独立封面面板 */
  source: 'tool' | 'panel'
}

/** EDITOR_READ_IMAGE 请求/响应（编辑区图片预览 base64 通道） */
export interface ReadImageRequest { path: string }
export type ReadImageResponse =
  | { success: true; base64: string; mediaType: string; bytes: number }
  | { success: false; reason: string }

/** 列表卡片封面位：入参只有小说 id（目录由主进程按记录解析，渲染层不能构造任意路径） */
export interface ReadNovelCoverRequest { novelId: string }
export type ReadNovelCoverResponse =
  | { success: true; base64: string; mediaType: string; fileName: string; bytes: number }
  | { success: false; reason: string }

/** 供应商可选模型条目（供应商条目与保存入参共用；main 侧 ProviderModelEntry 同形状） */
interface ImageModelOption {
  id: string
  label?: string
}

/** 设置面板消费的图像供应商条目（去密文；hasKey 标记密钥存在性） */
export interface ImageProviderInfo {
  id: string
  name: string
  api: string
  baseUrl: string
  models: ImageModelOption[]
  headers?: Record<string, string>
  hasKey: boolean
}

export interface ImageProviderListResponse {
  providers: ImageProviderInfo[]
  defaultImageModelId: string | null
}

/** SETTINGS_IMAGE_PROVIDER_SAVE 入参（id 缺省=新建，服务端生成；apiKey 空串=保留既有密钥） */
export interface ImageProviderSaveRequest {
  id?: string
  name: string
  api: string
  baseUrl?: string
  apiKey?: string
  models: ImageModelOption[]
  headers?: Record<string, string>
}

export type ImageProviderSaveResponse =
  /** defaultApplied=true：保存后由主进程把唯一图像模型补位为默认（面板据此提示） */
  | { success: true; id: string; defaultApplied?: boolean }
  | { success: false; reason: string }

export interface ImageProviderDeleteRequest { id: string }
/** 失败分支携带中文原因（main 侧 catch 返回 { success:false, reason }），与 SaveResponse 同口径 */
export type ImageProviderDeleteResponse = { success: true } | { success: false; reason: string }

/** SETTINGS_IMAGE_TEST 连接测试（GET models 发现口径；google 走 listModels） */
export interface ImageTestRequest { id: string }
export type ImageTestResponse =
  | { success: true; models: Array<{ id: string; name?: string }> }
  | { success: false; reason: string }

export interface ImageDefaultSaveRequest { modelId: string | null }
/** 同上：失败分支携带中文原因（main 侧 catch 返回 { success:false, reason }） */
export type ImageDefaultSaveResponse = { success: true } | { success: false; reason: string }

/** 全局默认作者名（SETTINGS_AUTHOR_GET/SAVE） */
export interface AuthorGetResponse { authorName: string }
export interface AuthorSaveRequest { authorName: string }
/** 主进程契约恒为成功（参数非法直接抛错走 IPC rejection），失败无联合分支 */
export interface AuthorSaveResponse { success: true }
