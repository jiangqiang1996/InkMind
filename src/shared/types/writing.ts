// 批量文件生成与内联打字机 - 类型定义

// ============================================================
// 批量文件生成
// ============================================================

/** 批量生成请求中的单个文件目标 */
export interface BatchFileTarget {
  path: string
  /** 可选的文件描述，帮助 AI 理解要生成什么 */
  description?: string
}

/** 批量生成请求 */
export interface BatchGenerateRequest {
  agentId: string
  /** 用户指令/提示词 */
  instruction: string
  /** 目标文件列表 */
  targets: BatchFileTarget[]
  /** 主进程签发的一次性选择票据；请求不携带裸文件路径。 */
  selectionId?: string
}

/** 批量生成响应：受理成功（taskId + accepted）。
 *  main 侧 handler 直接透传 sessionManager.chat 的返回值。 */
export type BatchGenerateResponse = { taskId: string; accepted: true }

/** 单个文件的批量生成结果 */
interface BatchFileResult {
  path: string
  status: 'pending' | 'done' | 'error'
}

/** 批量生成进度推送 */
export interface BatchProgressPayload {
  taskId: string
  totalFiles: number
  completedFiles: number
  currentFile?: string
  results: BatchFileResult[]
  /** 任务已终态（完成/失败/中止）：渲染层据此结束运行态，不再等待后续进度 */
  settled?: boolean
}

// ============================================================
// 全文重写（article-rewrite）
// ============================================================
/** 文章重写选项 */
export interface ArticleRewriteOptions {
  /** 重写风格：保持原意 / 华丽 / 简洁 / 现代 / 古典 */
  style: 'preserve' | 'ornate' | 'concise' | 'modern' | 'classic'
  /** 视角：保持 / 第一人称 / 第三人称 / 全知 */
  perspective: 'preserve' | 'first-person' | 'third-person' | 'omniscient'
  /** 时态：保持 / 现在 / 过去 */
  tense: 'preserve' | 'present' | 'past'
  /** 长度控制：保持 / 缩短(50%) / 扩展(150%) / 自定义。为 'custom' 时 customLengthPercent 可选，缺省视为 100；IPC 层（main AGENT_ARTICLE_REWRITE handler）对任何取值都校验 50~200 范围（与 UI 滑块域一致），仅 'custom' 时该值进入重写指令 */
  lengthControl: 'preserve' | 'shorten' | 'expand' | 'custom'
  /** 自定义长度百分比（仅 lengthControl 为 'custom' 时生效） */
  customLengthPercent?: number
}

/** 文章重写请求 */
export interface ArticleRewriteRequest {
  agentId: string
  sourcePath: string
  options: ArticleRewriteOptions
  /** 主进程签发的一次性选择票据；请求不携带裸文件路径。 */
  selectionId?: string
}