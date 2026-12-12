// 文本文件判定（单一来源）：目录树预览门控、编辑器打开门控、主进程 readFile 守卫共用。
// 判定口径：按扩展名白名单；无扩展名文件与点文件（.gitignore 等）按文本处理（IDEA 同口径）。
// 非文本文件（图片/压缩包/Office 文档等）在树中正常展示，但不可打开预览。
// 白名单取值真源 defaults/constants.json files.textExtensions/imageExtensions（惰性读取 + 按快照缓存，
// 禁止模块顶层 C()；工作空间覆盖重载后自动失效）
import { C } from './app-config.js'
import { isOutlineGraphFormat } from './outline-formats.js'
import { isCharacterGraphFileName } from './character-graph-format.js'
import type { EditorFileMode } from './types/index.js'

let textCache: { src: unknown; list: readonly string[] } | null = null

/** 可按文本预览的扩展名白名单（小写、含点）。新格式在 constants.json 登记即全链路生效。 */
export function textFileExtensions(): readonly string[] {
  const src = C().files.textExtensions
  if (!textCache || textCache.src !== src) textCache = { src, list: src }
  return textCache.list
}

/** 文件名是否可按文本预览：无扩展名（LICENSE）与点文件（.gitignore）视为文本。
 *  大纲格式（.mind/.tl）由图格式真源 outlineFormats 兜底识别——扩展名是格式唯一真源，
 *  登记一次即全链路生效，不依赖工作空间覆盖层 files.textExtensions 是否同步到最新（覆盖层陈旧时仍可打开）。 */
export function isTextFileName(name: string): boolean {
  const idx = name.lastIndexOf('.')
  if (idx <= 0) return true
  const ext = name.slice(idx).toLowerCase()
  return textFileExtensions().includes(ext) || isOutlineGraphFormat(name) || isCharacterGraphFileName(name)
}

let imageCache: { src: unknown; list: readonly string[] } | null = null

/** 可按图片预览的扩展名白名单（小写、含点）：目录树 image 标记、编辑区图片预览门控共用单一来源 */
function imageFileExtensions(): readonly string[] {
  const src = C().files.imageExtensions
  if (!imageCache || imageCache.src !== src) imageCache = { src, list: src }
  return imageCache.list
}

/** 文件名是否为可预览图片（无扩展名/点文件恒非图片） */
export function isImageFileName(name: string): boolean {
  const idx = name.lastIndexOf('.')
  if (idx <= 0) return false
  return imageFileExtensions().includes(name.slice(idx).toLowerCase())
}

/** 文件名是否已带「已知应用扩展名」（文本 / 图片 / 大纲图格式，且确有扩展名）：
 *  新建文件的格式选择只是补后缀的快捷方式——名字已带已知后缀时按用户输入为准，不再追加；
 *  无扩展名（如 `0001-开端`）才按所选格式补。 */
export function hasKnownFileExtension(name: string): boolean {
  const idx = name.lastIndexOf('.')
  if (idx <= 0) return false
  return isTextFileName(name) || isImageFileName(name)
}

let markdownExtCache: { src: unknown; list: readonly string[] } | null = null

/** Markdown 编辑模式扩展名白名单（小写、含点；真源 files.markdownExtensions） */
function markdownFileExtensions(): readonly string[] {
  const src = C().files.markdownExtensions
  if (!markdownExtCache || markdownExtCache.src !== src) markdownExtCache = { src, list: src }
  return markdownExtCache.list
}

let jsonExtCache: { src: unknown; list: readonly string[] } | null = null

/** JSON 编辑模式扩展名白名单（小写、含点；真源 files.jsonExtensions） */
function jsonFileExtensions(): readonly string[] {
  const src = C().files.jsonExtensions
  if (!jsonExtCache || jsonExtCache.src !== src) jsonExtCache = { src, list: src }
  return jsonExtCache.list
}

/** 文件名扩展名（小写、含点）：无扩展名/点文件返回空串 */
function fileExtensionOf(name: string): string {
  const idx = name.lastIndexOf('.')
  if (idx <= 0) return ''
  return name.slice(idx).toLowerCase()
}

/** 文件名是否为正文源扩展名（大小写归一）：目录树 fileType 徽章与 editorFileModeOf 共用同一比对，
 *  避免 Windows 上 '第一章.TXT' 被判成 txt 编辑模式却不给徽章的两处口径漂移 */
export function isBodyFileName(name: string): boolean {
  return fileExtensionOf(name) === C().dirNames.bodyFileExt.toLowerCase()
}

/** 编辑区文件模式单一裁决：正文 .txt→txt、Markdown→markdown、JSON→json、其余文本→txt（与 txt 同款编辑器）。
 *  目录树 fileType 徽章、标签页 fileType、CodeMirror 语言扩展三处共用，杜绝「json 选成 markdown 编辑器」类漂移 */
export function editorFileModeOf(name: string): EditorFileMode {
  const ext = fileExtensionOf(name)
  if (isBodyFileName(name)) return 'txt'
  if (markdownFileExtensions().includes(ext)) return 'markdown'
  // 图格式（.mind/.tl）为 JSON 存储：源码模式按 json 编辑器打开（语言高亮 + JSON 占位）。
  // isOutlineGraphFormat / isCharacterGraphFileName 兜底识别，覆盖层 files.jsonExtensions 陈旧缺项时仍按 json 模式打开
  if (jsonFileExtensions().includes(ext) || isOutlineGraphFormat(name) || isCharacterGraphFileName(name)) return 'json'
  return 'txt'
}
