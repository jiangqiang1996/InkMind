// 导入容器格式转换（docx / epub）：zip 解包 + 最小 XML 扫描 → 纯文本。
// 规则全文见仓库根 AGENTS.md §3 的「外部小说导入」段。
// 依赖 fflate（transfer.ts 已在用，零新增依赖）。转换产物作为 L2 字符级原件留在 文本/，
// 与原始二进制同时记录 sha256，转换链可复现。
// PDF / mobi / azw3 等排版或专有格式明确拒绝（提取有损，与保真承诺冲突），见 import-collect。

import { unzipSync, strFromU8 } from 'fflate'
import { C } from '../../shared/app-config.js'
import type { ImportContainerFormatsConfig } from '../../shared/app-constants.js'

export type ContainerKind = 'docx' | 'epub'

/** 单次容器转换/探测的解压预算：按选定部件原尺寸累计占用，超限即拒绝（zip 炸弹防线） */
interface ExtractionBudget {
  remaining: number
}

function createExtractionBudget(): ExtractionBudget {
  return { remaining: C().novelImport.limits.maxFileBytes }
}

/** 只在预算内解压命中部件的条目：fflate filter 在 inflate 之前按中央目录尺寸拦截，
 *  解压后再按实际字节复核，避免谎报尺寸/流式包绕过。 */
function extractSelected(
  bytes: Uint8Array,
  select: (name: string) => boolean,
  budget: ExtractionBudget,
): Record<string, Uint8Array> {
  let reserved = 0
  const files = unzipSync(bytes, {
    filter: file => {
      if (!select(file.name)) return false
      const size = file.originalSize
      if (!Number.isFinite(size) || size < 0 || size > budget.remaining - reserved) {
        throw new Error(`压缩包解压后内容超过大小上限（${C().novelImport.limits.maxFileBytes} 字节）`)
      }
      reserved += size
      return true
    },
  })
  let actual = 0
  for (const data of Object.values(files)) actual += data.byteLength
  if (actual > budget.remaining) {
    throw new Error(`压缩包解压后内容超过大小上限（${C().novelImport.limits.maxFileBytes} 字节）`)
  }
  budget.remaining -= actual
  return files
}

interface ContainerConvertResult {
  kind: ContainerKind
  text: string
  /** 参与正文的部件路径（报告用） */
  parts: string[]
}

/** 容器格式判定：扩展名优先，magic 探测兜底（无扩展名文件）。 */
export function detectContainerKind(
  name: string,
  bytes: Uint8Array,
  config: ImportContainerFormatsConfig,
): ContainerKind | 'rejected' | null {
  const lower = name.toLowerCase()
  if (config.docxExtensions.some(ext => lower.endsWith(ext))) return 'docx'
  if (config.epubExtensions.some(ext => lower.endsWith(ext))) return 'epub'
  if (config.rejectedExtensions.some(ext => lower.endsWith(ext))) return 'rejected'
  // magic 探测：PK\x03\x04 → zip 容器（docx / epub 试解）；%PDF → 排版格式
  if (bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04) {
    return peekZipKind(bytes)
  }
  if (bytes.length >= 5 && bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46) {
    return 'rejected'
  }
  return null
}

/**
 * zip 容器归类：只解包判定所需的最小部件。
 * fflate 的 filter 在解压环节裁剪，不把整包内容膨胀进内存——原实现用无过滤 unzipSync
 * 只为看文件名，一本插图 epub 会把全部图片解出来再丢掉。
 * docx 认 word/document.xml；epub 认 META-INF/container.xml（转换的实际入口），
 * 或根级 mimetype 且内容确为 application/epub+zip（不按前缀匹配，`mimetypefoo` 不是 EPUB）。
 */
function peekZipKind(bytes: Uint8Array): ContainerKind | null {
  try {
    const budget = createExtractionBudget()
    const core = extractSelected(
      bytes,
      name => name === 'word/document.xml' || name === 'META-INF/container.xml',
      budget,
    )
    const names = Object.keys(core)
    if (names.includes('word/document.xml')) return 'docx'
    if (names.includes('META-INF/container.xml')) return 'epub'
    // 两级探测：mimetype 只在两个关键部件都缺席时才需要读内容，常规 zip 不必为它多解一次
    const meta = extractSelected(bytes, name => name === 'mimetype', budget)
    const mimetype = meta['mimetype']
    if (mimetype && strFromU8(mimetype).trim() === 'application/epub+zip') return 'epub'
    return null
  } catch {
    return null
  }
}

// ---------------------------------------------------------------------------
// docx
// ---------------------------------------------------------------------------

/** 从 OpenXML 正文 XML 提取纯文本。 */
export function docxBodyToText(xml: string): string {
  const out: string[] = []
  // 段落边界：</w:p> 成行；段内 <w:br/> 与制表符按原义
  const paragraphs = xml.split(/<\/w:p\s*>/)
  for (const paragraph of paragraphs) {
    out.push(paragraphToText(paragraph))
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n').replace(/^\n+/, '')
}

function paragraphToText(paragraph: string): string {
  let text = ''
  let index = 0
  while (index < paragraph.length) {
    // 换行与制表符是独立元素，不带文本：必须在扫描到它的位置就地成字符，
    // 追加到段尾会把段内换行（诗歌、地址、清单）压成一行
    const br = paragraph.indexOf('<w:br', index)
    const tab = paragraph.indexOf('<w:tab', index)
    const special = br === -1 ? tab : tab === -1 ? br : Math.min(br, tab)
    if (special === -1 || special > index) {
      const limit = special === -1 ? paragraph.length : special
      text += extractTextNodes(paragraph, index, limit)
      index = limit
      continue
    }
    // 命中独立元素：确认它是自闭合形态，再决定写入哪个字符
    const tagEnd = paragraph.indexOf('>', special)
    if (tagEnd === -1) break
    const tag = paragraph.slice(special, tagEnd + 1)
    if (tag.endsWith('/>')) {
      text += special === br ? '\n' : '\t'
      index = tagEnd + 1
      continue
    }
    // 非自闭合（<w:br>…</w:br> 这类病态写法）：跳过起始标签，继续扫描
    index = tagEnd + 1
  }
  return text
}

/** 扫描 [from, to) 区间内的 <w:t> 文本节点并拼接（已解码 XML 实体）。 */
function extractTextNodes(paragraph: string, from: number, to: number): string {
  let text = ''
  let index = from
  while (index < to) {
    const open = paragraph.indexOf('<w:t', index)
    if (open === -1 || open >= to) break
    const openEnd = paragraph.indexOf('>', open)
    if (openEnd === -1 || openEnd >= to) break
    const tag = paragraph.slice(open, openEnd + 1)
    if (tag.endsWith('/>')) {
      index = openEnd + 1
      continue
    }
    const close = paragraph.indexOf('</w:t>', openEnd)
    if (close === -1 || close >= to) break
    text += decodeXmlEntities(paragraph.slice(openEnd + 1, close))
    index = close + 6
  }
  return text
}

/** XML 内建实体（Map：按自身键查表，正文里的 `&constructor;` 等原型属性名不会被查成函数源码）。 */
const XML_ENTITIES = new Map<string, string>([
  ['amp', '&'],
  ['lt', '<'],
  ['gt', '>'],
  ['quot', '"'],
  ['apos', "'"],
])

/** 解 XML 内建实体与数字字符引用（越界码位回落原文，不得让 fromCodePoint 抛错整本拒绝）。 */
export function decodeXmlEntities(value: string): string {
  if (!value.includes('&')) return value
  return value.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (whole, body: string) => {
    if (body.startsWith('#x') || body.startsWith('#X')) {
      const code = Number.parseInt(body.slice(2), 16)
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole
    }
    if (body.startsWith('#')) {
      const code = Number.parseInt(body.slice(1), 10)
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole
    }
    return XML_ENTITIES.get(body) ?? whole
  })
}

export function convertDocx(bytes: Uint8Array): ContainerConvertResult {
  const files = extractSelected(bytes, name => name === 'word/document.xml', createExtractionBudget())
  const doc = files['word/document.xml']
  if (!doc) throw new Error('docx 缺少 word/document.xml')
  const xml = strFromU8(doc)
  const parts = ['word/document.xml']
  return { kind: 'docx', text: docxBodyToText(xml), parts }
}

// ---------------------------------------------------------------------------
// epub
// ---------------------------------------------------------------------------

/** 从 EPUB 的 container.xml 定位 OPF 路径。 */
export function epubOpfPath(containerXml: string): string | null {
  const match = containerXml.match(/full-path\s*=\s*["']([^"']+)["']/)
  return match ? match[1] : null
}

/** 从 OPF 读 spine 顺序（文档 id → href 映射后按 spine 展开）。 */
export function epubSpineHrefs(opfXml: string, baseDir: string): string[] {
  const manifest = new Map<string, string>()
  const itemRe = /<item\b[^>]*id\s*=\s*["']([^"']+)["'][^>]*href\s*=\s*["']([^"']+)["']/g
  let match = itemRe.exec(opfXml)
  while (match) {
    manifest.set(match[1], match[2])
    match = itemRe.exec(opfXml)
  }
  // 兼容 href 在 id 之前的属性顺序
  const itemRe2 = /<item\b[^>]*href\s*=\s*["']([^"']+)["'][^>]*id\s*=\s*["']([^"']+)["']/g
  let match2 = itemRe2.exec(opfXml)
  while (match2) {
    if (!manifest.has(match2[2])) manifest.set(match2[2], match2[1])
    match2 = itemRe2.exec(opfXml)
  }
  const hrefs: string[] = []
  const spineRe = /<itemref\b[^>]*idref\s*=\s*["']([^"']+)["']/g
  let spine = spineRe.exec(opfXml)
  while (spine) {
    const href = manifest.get(spine[1])
    if (href) hrefs.push(joinZipPath(baseDir, href))
    spine = spineRe.exec(opfXml)
  }
  return hrefs
}

function joinZipPath(baseDir: string, href: string): string {
  const cleaned = href.split('#')[0]
  if (!baseDir) return cleaned
  return `${baseDir.replace(/\/+$/, '')}/${cleaned.replace(/^\/+/, '')}`
}

/** XHTML → 纯文本：块级标签成行，内联标签直接剥除。 */
export function xhtmlToText(xhtml: string): string {
  const withoutBlocks = xhtml
    .replace(/<head\b[\s\S]*?<\/head\s*>/gi, '')
    .replace(/<script\b[\s\S]*?<\/script\s*>/gi, '')
    .replace(/<style\b[\s\S]*?<\/style\s*>/gi, '')
    .replace(/<!--[\s\S]*?-->/g, '')
  const withBreaks = withoutBlocks
    .replace(/<\s*br\s*\/?\s*>/gi, '\n')
    .replace(/<\/\s*(p|div|h[1-6]|li|blockquote|tr|section|article)\s*>/gi, '\n')
    .replace(/<\s*(p|div|h[1-6]|li|blockquote|tr|section|article)\b[^>]*>/gi, '\n')
  const stripped = withBreaks.replace(/<[^>]+>/g, '')
  return decodeXmlEntities(stripped)
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/^\n+/, '')
}

export function convertEpub(bytes: Uint8Array): ContainerConvertResult {
  const budget = createExtractionBudget()
  const containerFiles = extractSelected(bytes, name => name === 'META-INF/container.xml', budget)
  const container = containerFiles['META-INF/container.xml']
  if (!container) throw new Error('epub 缺少 META-INF/container.xml')
  const opfPath = epubOpfPath(strFromU8(container))
  if (!opfPath) throw new Error('epub container.xml 未给出 OPF 路径')
  const opfFiles = extractSelected(bytes, name => name === opfPath, budget)
  const opf = opfFiles[opfPath]
  if (!opf) throw new Error(`epub 缺少 ${opfPath}`)
  const opfXml = strFromU8(opf)
  const baseDir = opfPath.includes('/') ? opfPath.slice(0, opfPath.lastIndexOf('/')) : ''
  const hrefs = epubSpineHrefs(opfXml, baseDir)
  if (hrefs.length === 0) throw new Error('epub spine 为空')
  const wantedHrefs = new Set(hrefs)
  const spineFiles = extractSelected(bytes, name => wantedHrefs.has(name), budget)
  const parts: string[] = []
  const chunks: string[] = []
  for (const href of hrefs) {
    const part = spineFiles[href]
    if (!part) continue
    parts.push(href)
    chunks.push(xhtmlToText(strFromU8(part)))
  }
  if (parts.length === 0) throw new Error('epub spine 引用的部件均缺失')
  return { kind: 'epub', text: chunks.join('\n\n'), parts }
}

/** 按判定结果转换；返回 null 表示「非容器格式」。 */
export function convertContainer(kind: ContainerKind, bytes: Uint8Array): ContainerConvertResult {
  return kind === 'docx' ? convertDocx(bytes) : convertEpub(bytes)
}
