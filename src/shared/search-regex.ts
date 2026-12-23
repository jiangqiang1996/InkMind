// 搜索正则构建（主进程 search-ops 与渲染端 CM6 面板共用单一语义源）
//
// 匹配模型：全文档正则（flags g/m/u），支持跨行命中（IDEA 同款，^/$ 按行语义）。
// 非正则模式将 query 转义后走同一条正则路径。
// 整词以 Unicode 环视实现：\b 依赖 \w（仅 ASCII），对中文恒不成立——
// 本书写场景整词必须对 CJK 成立，故用 (?<![\p{L}\p{N}_])…(?![\p{L}\p{N}_])（需 u flag）。

// 匹配选项单一来源 types/search.ts 的 SearchMatchOptions（本模块直接复用唯一定义，
// 无本地副本；SearchInFiles/ReplaceInFiles 入参经 extends 继承同一形状）
import type { SearchMatchOptions } from './types/search.js'
import { C } from './app-config.js'

export function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** 整词环视包装：body 已是最终正则片段（正则模式原样，纯文本模式已转义） */
export function wrapWholeWord(body: string): string {
  return `(?<![\\p{L}\\p{N}_])(?:${body})(?![\\p{L}\\p{N}_])`
}

/** 灾难性回溯防护：以下三类形态在输入不匹配时会产生指数级回溯，主进程事件循环被单次
 *  exec 挂死（JS 正则无法从外部打断同一次 exec，只能在表达式入口拦下）：
 *  ① 量化组内部再带量词：`(a+)+`、`(.*)*`、`(a{2,}){3}`；
 *  ② 量化组内交替且分支互为前缀：`(a|aa)+`、`(foo|foobar)*`（每次失败都要重试整组）；
 *  ③ 同一原子相邻量词：`a*a*`、`.*.*`、`\w+\w*`（多项式回溯，长度一大多重）。
 *  宁可给用户一条明确的改写原因，也不在匹配阶段赌运气。 */
const NESTED_QUANTIFIER = /\((?:[^()\\]|\\.)*[*+{](?:[^()\\]|\\.)*\)\s*[*+{]/

/** 相邻量词：同一原子（字面字符 / 转义类 / 字符类）连续两次被量词修饰 */
const ADJACENT_QUANTIFIER = /((?:\\[a-zA-Z]+|\[[^\]]*\]|[^\\()[\]{}|]))(?:[*+]|\{\d+,\})\1(?:[*+]|\{\d+,\})/

/** 顶层交替分支（忽略转义、字符类与嵌套组内的 `|`） */
function topLevelAlternatives(body: string): string[] {
  const parts: string[] = []
  let depth = 0
  let inClass = false
  let current = ''
  for (let i = 0; i < body.length; i++) {
    const ch = body[i]!
    if (ch === '\\') {
      current += ch + (body[i + 1] ?? '')
      i++
      continue
    }
    if (inClass) {
      current += ch
      if (ch === ']') inClass = false
      continue
    }
    if (ch === '[') {
      inClass = true
      current += ch
      continue
    }
    if (ch === '(') depth++
    else if (ch === ')') depth = Math.max(0, depth - 1)
    if (ch === '|' && depth === 0) {
      parts.push(current)
      current = ''
      continue
    }
    current += ch
  }
  parts.push(current)
  return parts
}

/** 去掉组前缀（`?:` / `?=` / `?!` / `?<name>`），返回真正的分支体 */
function stripGroupPrefix(body: string): string {
  return body.replace(/^\?(?::|=|!|<[^>]*>)/, '')
}

/** 分支互为前缀（任一分支是另一分支的前缀）：量化后每轮失败都要回到组入口重试 */
function hasPrefixOverlap(branches: readonly string[]): boolean {
  return branches.some((a, i) => a.length > 0 && branches.some((b, j) => i !== j && b.startsWith(a)))
}

/** 被量词修饰的组的内部表达式（配对右括号，忽略转义与字符类） */
function quantifiedGroupBodies(query: string): string[] {
  const bodies: string[] = []
  for (let i = 0; i < query.length; i++) {
    if (query[i] !== '(') continue
    let depth = 0
    let inClass = false
    let end = -1
    for (let j = i; j < query.length; j++) {
      const ch = query[j]!
      if (ch === '\\') {
        j++
        continue
      }
      if (inClass) {
        if (ch === ']') inClass = false
        continue
      }
      if (ch === '[') {
        inClass = true
        continue
      }
      if (ch === '(') depth++
      else if (ch === ')') {
        depth--
        if (depth === 0) {
          end = j
          break
        }
      }
    }
    if (end < 0) continue
    if (!/^\s*(?:[*+]|\{\d+(?:,\d*)?\})/.test(query.slice(end + 1))) continue
    bodies.push(query.slice(i + 1, end))
  }
  return bodies
}

/** 表达式是否含已知的灾难性回溯形态（共享入口：主进程搜索与渲染端面板同一判定） */
export function hasCatastrophicBacktrackingShape(query: string): boolean {
  if (NESTED_QUANTIFIER.test(query) || ADJACENT_QUANTIFIER.test(query)) return true
  return quantifiedGroupBodies(query).some(body => {
    const branches = topLevelAlternatives(stripGroupPrefix(body))
    return branches.length > 1 && hasPrefixOverlap(branches)
  })
}

/** 构建正则源串（不含 flags）：CM6 SearchQuery 以 regexp 模式消费同一源串，两端匹配语义一致。
 *  表达式长度与嵌套量词两道防护在此统一生效（主进程全局搜索与渲染端面板共用本函数） */
export function buildSearchSource(query: string, options: SearchMatchOptions): string {
  const maxLength = C().search.maxQueryLength
  if (query.length > maxLength) throw new Error(`搜索表达式过长（上限 ${maxLength} 字符）`)
  if (options.regex && hasCatastrophicBacktrackingShape(query)) throw new Error('正则表达式含高风险回溯形态（嵌套量词 / 重叠交替 / 相邻量词），请改写表达式')
  const body = options.regex ? query : escapeRegExp(query)
  return options.wholeWord ? wrapWholeWord(body) : body
}

/** 空匹配后的手动前进（exec 对空匹配不会自行推进）：跳过完整代理对，
 *  否则 lastIndex 落在代理对中间时 V8 会把匹配回退到对首并重置 lastIndex，循环原地打转。
 *  主进程搜索与渲染端计数共用本函数，两端口径一致。 */
export function advanceAfterEmptyMatch(content: string, index: number): number {
  const high = content.charCodeAt(index)
  const low = content.charCodeAt(index + 1)
  const isPair = high >= 0xD800 && high <= 0xDBFF && low >= 0xDC00 && low <= 0xDFFF
  return isPair ? index + 2 : index + 1
}

/**
 * 构建全文档匹配正则：flags 恒含 g/m/u，大小写不敏感时追加 i。
 * 非法正则抛中文错误（IPC 层原样上抛；渲染端捕获后红框提示）。
 */
export function buildSearchRegExp(query: string, options: SearchMatchOptions): RegExp {
  try {
    return new RegExp(buildSearchSource(query, options), 'gmu' + (options.caseSensitive ? '' : 'i'))
  } catch (error) {
    const detail = error instanceof Error ? error.message : '未知错误'
    throw new Error(`正则表达式无效：${detail}`)
  }
}

/** 命中计数（CM6 面板 n/N 显示）：total 为全文档命中数，current 为包含 head 偏移命中的 1 基序号（无则 0）。
 *  空匹配手动前进防死循环；total 达 cap 即停（显示 cap+ 防大文档病态成本；缺省真源 defaults/constants.json search.countMatchesCap）。
 *  queryRe 须带 g flag：非全局正则的 exec 忽略 lastIndex 恒返回首个命中会死循环，
 *  入口自动补 g 兜底（复用传入对象的 lastIndex 状态语义不变） */
export function countMatches(content: string, queryReIn: RegExp, head: number, cap = C().search.countMatchesCap): { total: number; current: number; capped: boolean } {
  const queryRe = queryReIn.global ? queryReIn : new RegExp(queryReIn.source, queryReIn.flags + 'g')
  let total = 0
  let current = 0
  let capped = false
  queryRe.lastIndex = 0
  let m: RegExpExecArray | null
  while ((m = queryRe.exec(content)) !== null) {
    total++
    if (current === 0 && m.index <= head && head <= m.index + m[0].length) current = total
    if (m[0] === '') queryRe.lastIndex = advanceAfterEmptyMatch(content, queryRe.lastIndex)
    if (total >= cap) {
      capped = true
      break
    }
  }
  // cap 截断/空匹配前进都会遗留非零 lastIndex：调用方复用同一正则对象前必须归零，统一在此复位
  queryRe.lastIndex = 0
  return { total, current, capped }
}
