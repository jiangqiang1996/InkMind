// 导出/导入传输契约（小说包与设置包共用 zip 容器 + 包内清单）。
// 清单文件名/取值真源 defaults/constants.json transfer 段；本文件只定义形状。
import type { NovelItem } from './index.js'
import type { WorkKind } from '../work-kind.js'

/** 导出包类型：novel=单本小说整目录；settings=工作空间全量设置 */
export type TransferKind = 'novel' | 'settings'

/** 包内清单（zip 根第一条目）：识别本应用导出包并携带导入所需元信息 */
export interface TransferManifest {
  /** 固定 transfer.manifestApp（识别非本应用 zip） */
  app: string
  kind: TransferKind
  /** 包格式版本；高于当前应用支持的版本拒绝导入 */
  formatVersion: number
  /** 导出时刻（ISO 串） */
  exportedAt: string
  /** 导出方应用版本（排查用） */
  appVersion: string
  /** 小说包携带：导入时的展示书名、原始创建时间、作者名（author 缺省=走全局默认回退）与作品类型 */
  novel?: { name: string; createdAt: string | null; author?: string; kind?: WorkKind }
  /** 设置包携带：应用级界面偏好（外观 + 配色两轴）；导入后由主进程应用并广播 */
  uiPreferences?: { themeVariant?: string; themePalette?: string }
}

export interface ExportNovelRequest {
  novelId: string
}

/** 用户取消保存/打开对话框时返回 canceled:true（渲染端静默处理）；失败一律 throw 中文错误。
 *  skippedFiles = 因超限（单文件超 maxExportFileBytes / 累计超 maxArchiveFileBytes）跳过的文件数，0 = 无跳过 */
export type ExportNovelResponse =
  | { canceled: true }
  | { canceled?: false; success: true; path: string; fileCount: number; totalBytes: number; skippedFiles: number }

/** 整书导出（单 txt）响应：用户取消保存对话框时返回 canceled:true；失败一律 throw 中文错误 */
export type ExportBookResponse =
  | { canceled: true }
  | { canceled?: false; success: true; path: string; chapterCount: number }

export type ImportNovelResponse =
  | { canceled: true }
  | { canceled?: false; success: true; novel: NovelItem; renamedFrom: string | null }

export type ExportSettingsResponse =
  | { canceled: true }
  | { canceled?: false; success: true; path: string; fileCount: number }

export type ImportSettingsResponse =
  | { canceled: true }
  // 导入回执：写入文件数 + 跳过统计（包内非法/不安全/不在白名单的条目）+ 主进程生成的中文摘要
  | {
    canceled?: false
    success: true
    fileCount: number
    skippedCount: number
    skippedUnsafeCount: number
    skippedExcludedCount: number
    message: string
  }
