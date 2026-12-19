// 角色关系图（.rel）引用文件格式：schema、校验、稳定序列化。
//
// 图文件不承载节点数据——节点与关系来自同目录（含子目录）的角色卡（.md 的 front matter），
// 引用文件只记录画布取景与排除清单（exclude：不参与本图的文档，路径相对图文件所在目录）。
// 新增/修改关系 = 改对应角色卡的 front matter，绝不往 .rel 里写节点或边。
// 扩展名判定（isCharacterGraphFileName）是打开路由、文本/JSON 白名单兜底、新建向导三处共用的
// 唯一读取面；序列化固定键序（version → view → exclude），保证文件 diff 稳定、AI 可预期。
// 取值真源 constants.outlineFormats.characterGraph / constants.characterGraph（惰性读取）。
import { C } from './app-config.js'
import { fileExtension } from './file-name.js'
import { parseJsonSource } from './json-source.js'
import { isRecord } from './record.js'
import { isSafePathSegment } from './rel-path.js'

/** 画布取景（平移 + 缩放） */
interface CharacterGraphView {
  x: number
  y: number
  zoom: number
}

/** 关系图引用文件模型 */
export interface CharacterGraphDocument {
  version: 1
  view: CharacterGraphView | null
  /** 排除清单：不纳入本图的文档路径（相对图文件所在目录、POSIX 分隔）；空数组 = 全量收录 */
  exclude: string[]
}

/** 解析结果：成功携带规范化文档，失败携带中文错误清单 */
type CharacterGraphParseResult =
  | { ok: true; doc: CharacterGraphDocument }
  | { ok: false; errors: string[] }

/** 新建空文档（无取景、无排除） */
export function createCharacterGraphDocument(): CharacterGraphDocument {
  return { version: 1, view: null, exclude: [] }
}

/** 是否角色关系图文件（扩展名真源 constants.outlineFormats.characterGraph.ext） */
export function isCharacterGraphFileName(fileName: string): boolean {
  return fileExtension(fileName) === C().outlineFormats.characterGraph.ext
}

/**
 * 排除路径规范化：只接受关系图目录内的相对路径。
 * 反斜杠归一为 `/`、去掉前导 `./`、拒绝绝对路径/盘符与超长路径；
 * 每段复用 isSafePathSegment（空段/`.`/`..`、控制字符、Windows 非法字符、保留设备名与段尾点/空格）；
 * 任何不合法取值返回 null（解析层据此报错，写入层据此跳过）。
 */
export function normalizeGraphExcludePath(value: unknown): string | null {
  if (typeof value !== 'string') return null
  let path = value.trim().replace(/\\/g, '/')
  while (path.startsWith('./')) path = path.slice(2)
  if (path === '' || path.length > C().characterGraph.maxExcludePathLength) return null
  if (path.startsWith('/') || /^[a-z]:/i.test(path)) return null
  const segments = path.split('/')
  if (segments.some(segment => !isSafePathSegment(segment))) return null
  return segments.join('/')
}

/** 解析磁盘内容：JSON 语法错误给行列信息；结构错误给字段名（未知字段静默忽略，保存时丢弃） */
export function parseCharacterGraph(content: string): CharacterGraphParseResult {
  const parsed = parseJsonSource(content)
  if (!parsed.ok) return { ok: false, errors: [parsed.message] }
  if (!isRecord(parsed.value)) return { ok: false, errors: ['根必须是 JSON 对象'] }
  const errors: string[] = []
  if (parsed.value.version !== 1) errors.push('version 必须为 1')
  const doc = createCharacterGraphDocument()
  const rawView = parsed.value.view
  if (rawView !== undefined && rawView !== null) {
    if (!isRecord(rawView) || !isFiniteNumber(rawView.x) || !isFiniteNumber(rawView.y) || !isFiniteNumber(rawView.zoom)) {
      errors.push('view 必须是 { x: 数字, y: 数字, zoom: 数字 }')
    } else {
      doc.view = { x: rawView.x, y: rawView.y, zoom: rawView.zoom }
    }
  }
  const rawExclude = parsed.value.exclude
  if (rawExclude !== undefined && rawExclude !== null) {
    const limits = C().characterGraph
    if (!Array.isArray(rawExclude)) {
      errors.push('exclude 必须是数组')
    } else if (rawExclude.length > limits.maxGraphExcludes) {
      errors.push(`exclude 超过 ${limits.maxGraphExcludes} 条上限`)
    } else {
      const seen = new Set<string>()
      for (let index = 0; index < rawExclude.length; index++) {
        const normalized = normalizeGraphExcludePath(rawExclude[index])
        if (normalized === null) {
          errors.push(`exclude 第 ${index + 1} 项必须是关系图目录内的相对路径`)
          continue
        }
        if (seen.has(normalized)) continue
        seen.add(normalized)
        doc.exclude.push(normalized)
      }
    }
  }
  if (errors.length > 0) return { ok: false, errors }
  return { ok: true, doc }
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

/** 稳定序列化：固定键序（version → view → exclude）与 2 空格缩进；无取景/无排除项时省略对应键 */
export function serializeCharacterGraph(doc: CharacterGraphDocument): string {
  const output: Record<string, unknown> = { version: 1 }
  if (doc.view !== null) output.view = { x: doc.view.x, y: doc.view.y, zoom: doc.view.zoom }
  if (doc.exclude.length > 0) output.exclude = [...doc.exclude]
  return JSON.stringify(output, null, 2) + '\n'
}

/** 更新取景（写入前校验数值有限） */
export function setCharacterGraphView(doc: CharacterGraphDocument, view: CharacterGraphView | null): void {
  doc.view = view !== null && isFiniteNumber(view.x) && isFiniteNumber(view.y) && isFiniteNumber(view.zoom)
    ? { x: view.x, y: view.y, zoom: view.zoom }
    : null
}

/** 全量替换排除清单：逐项规范化、去重、按上限截断（非法项静默跳过，不把坏路径写进文件） */
export function setCharacterGraphExcludes(doc: CharacterGraphDocument, excludes: readonly string[]): void {
  const limits = C().characterGraph
  const next: string[] = []
  const seen = new Set<string>()
  for (const raw of excludes) {
    const normalized = normalizeGraphExcludePath(raw)
    if (normalized === null || seen.has(normalized)) continue
    if (next.length >= limits.maxGraphExcludes) break
    seen.add(normalized)
    next.push(normalized)
  }
  doc.exclude = next
}
