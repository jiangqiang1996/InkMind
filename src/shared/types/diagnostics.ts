// 诊断包导出请求/响应契约（设置页「工作空间」面板 → 主进程本地程序化导出）。
export type DiagnosticsExportMode = 'full' | 'minimal'

export interface DiagnosticsExportRequest {
  /** full=完整诊断（默认，含完整对话原文）；minimal=精简诊断（不含对话正文/创作内容/作者名/作品名） */
  mode?: DiagnosticsExportMode
}

export type DiagnosticsExportResponse =
  | { canceled: true }
  | {
    canceled?: false
    success: true
    path: string
    mode: DiagnosticsExportMode
    fileCount: number
    totalBytes: number
    skippedFiles: number
  }
