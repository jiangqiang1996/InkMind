// 封面提示词文件判定（UI 面板入口门控的单一来源）：
// 封面提示词文件 = 封面设计目录（C().imageGeneration.outputDir）下的 Markdown 文件。
// 该目录同时存放出图产物（PNG 等），故按「目录 + Markdown 扩展名」两条件收敛：
// 目录内文本文件是提示词源（同目录图片是产物），目录外任何 Markdown 都不带封面入口。
// 提示词文件正文即最终提示词（build-cover 技能产出约定：单个提示词、无额外描述），
// 故判定不依赖正文内容——面板预填直接取全文。
import { C } from './app-config.js'

/**
 * 是否封面提示词文件（工作空间相对路径，POSIX 分隔）。
 * 非字符串/空串/目录自身/非 Markdown/封面目录之外一律返回 false。
 */
export function isCoverPromptPath(path: string | null | undefined): boolean {
  if (typeof path !== 'string') return false
  const normalized = path.trim().replace(/\\/g, '/')
  if (!normalized) return false
  const ext = C().dirNames.defaultFileExt
  if (!normalized.toLowerCase().endsWith(ext)) return false
  const slash = normalized.lastIndexOf('/')
  if (slash < 0) return false
  const dir = normalized.slice(0, slash)
  const coverDir = C().imageGeneration.outputDir.replace(/\/+$/, '')
  // 封面目录自身或其任意层级子目录（技能按需分子目录存放多个提示词文件）
  return dir === coverDir || dir.startsWith(`${coverDir}/`)
}
