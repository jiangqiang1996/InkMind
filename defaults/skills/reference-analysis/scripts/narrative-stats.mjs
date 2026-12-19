/**
 * narrative-stats.mjs — 参考作品叙事定量统计脚本（本技能包自带）
 *
 * 由 InkMind run_skill_script 工具以 Electron 内置 Node 运行时执行，无外部依赖。
 * 用法：node narrative-stats.mjs <文件或目录>...（路径相对工作空间根或绝对路径；绝对路径须位于进程 cwd 允许根内；
 *       目录递归收集 .txt/.md 文件，自然序即阅读序；直接传入的单文件目标同样限 .txt/.md 且受大小上限约束）
 * 输出：stdout 一段 JSON —— { note, perChapter: [...], aggregate, skipped?, errors?, truncated }。
 *
 * 为拆书报告提供可机械统计的定量维度（章均字数、对话密度、章节篇幅曲线、
 * 章末钩子尾句摘录），与同包的 style-fingerprint.mjs 分工：
 * 本脚本按「章」切片呈现叙事节奏，指纹脚本按整体呈现语言质感。
 * 口径：可见字符数 = 去除全部空白字符后的字符长度。
 * 章末钩子尾句为原文摘录（每章最后 2 个非空句子，供模型判定钩子类型），
 * 摘录仅供分析引用，遵守原创性边界。
 */

import { readdirSync, readFileSync, existsSync, lstatSync, realpathSync } from 'node:fs'
import { join, relative, resolve, isAbsolute, sep } from 'node:path'

const SCRIPT_NAME = 'narrative-stats.mjs'
const PROCESS_CWD = process.cwd()
let processRootCache

function logError(message) {
  console.error(`[${SCRIPT_NAME}] ${message}`)
}

function processRoot() {
  if (!processRootCache) {
    try {
      processRootCache = realpathSync(PROCESS_CWD)
    } catch (error) {
      logError(`允许根不可访问: ${pathSummary(PROCESS_CWD)}（${errorMessage(error)}）`)
      process.exit(2)
    }
  }
  return processRootCache
}

function isWithin(root, target) {
  const rel = relative(root, target)
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
}

function pathSummary(value) {
  const text = String(value)
  const rel = relative(PROCESS_CWD, text)
  if (rel && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)) return rel.split(sep).join('/')
  return text.split(/[\\/]/).pop() || text
}

function assertNoLinkComponents(target, root, label) {
  const rootPath = resolve(root)
  const targetPath = resolve(target)
  if (!isWithin(rootPath, targetPath)) throw new Error(`${label}越出允许根: ${pathSummary(targetPath)}`)
  const rel = relative(rootPath, targetPath)
  if (!rel) return
  let current = rootPath
  for (const segment of rel.split(/[\\/]+/)) {
    if (!segment) continue
    current = join(current, segment)
    if (!existsSync(current)) return
    let info
    try {
      info = lstatSync(current)
    } catch (error) {
      throw new Error(`${label}元数据读取失败: ${pathSummary(current)}（${errorMessage(error)}）`)
    }
    if (info.isSymbolicLink()) throw new Error(`${label}含符号链接或 junction: ${pathSummary(current)}`)
  }
}

function safeTarget(input, root, label, kind = 'any') {
  const lexical = resolve(root, input)
  assertNoLinkComponents(lexical, root, label)
  let info
  let canonical
  try {
    info = lstatSync(lexical)
    canonical = realpathSync(lexical)
  } catch (error) {
    throw new Error(`${label}不可访问: ${pathSummary(lexical)}（${errorMessage(error)}）`)
  }
  if (!isWithin(root, canonical)) throw new Error(`${label}realpath 越出允许根: ${pathSummary(lexical)}`)
  if (info.isSymbolicLink()) throw new Error(`${label}含符号链接或 junction: ${pathSummary(lexical)}`)
  if (kind === 'file' && !info.isFile()) throw new Error(`${label}必须是普通文件: ${pathSummary(lexical)}`)
  if (kind === 'dir' && !info.isDirectory()) throw new Error(`${label}必须是目录: ${pathSummary(lexical)}`)
  return { path: lexical, real: canonical, stat: info }
}

const MAX_FILES = 2000
const MAX_FILE_BYTES = 20 * 1024 * 1024
// 跳过路径回显预算：Set 去重并限制输出规模，完整数量单独计数
const MAX_SKIPPED_PATHS = MAX_FILES
// 章末钩子尾句摘录：取章末最后 N 个句子，整组共享 100 字预算
const TAIL_SENTENCES = 2
const TAIL_TOTAL_MAX = 100
const TEXT_FILE_RE = /\.(txt|md)$/i
// 章节标题规则：必须是行首的「第N章」，可带空白与标题文字，避免把「第三章内容」误切为章节。
const CHAPTER_HEADING_RE = /^第(\d+|[零〇一二两三四五六七八九十百千]+)章(?:[ \u3000]+\S.*)?$/
const CN_DIGITS = { 零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 }
const CN_UNITS = { 十: 10, 百: 100, 千: 1000 }

function countVisible(text) {
  return text.replace(/[\s\u3000]/g, '').length
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error)
}

function displayPath(cwd, file) {
  const rel = relative(cwd, file)
  return rel && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel) ? rel.split(sep).join('/') : pathSummary(file)
}

function compareNaturalName(a, b) {
  return a.localeCompare(b, 'zh-Hans-CN', { numeric: true, sensitivity: 'base' })
}

/** 收集状态跨多个 target 共享：文件预算、seen 集合、跳过与截断回显均为全局口径。 */
function createCollectionState() {
  return {
    files: [],
    seen: new Set(),
    skipped: new Set(),
    skippedCount: 0,
    errors: [],
    errorCount: 0,
    omitted: new Set(),
    omittedCount: 0,
    truncated: false,
    collectionStopped: false,
  }
}

function recordError(state, file, error) {
  const message = error instanceof Error ? error.message : String(error)
  state.errorCount += 1
  if (state.errors.length < MAX_FILES) state.errors.push({ file: displayPath(processRoot(), file), error: message })
  logError(`路径处理失败: ${pathSummary(file)}（${message}）`)
}

function recordSkipped(state, file) {
  state.skippedCount += 1
  if (state.skipped.size < MAX_SKIPPED_PATHS) state.skipped.add(displayPath(processRoot(), file))
  else state.truncated = true
}

function addCandidate(file, state, cwd) {
  if (state.seen.size > MAX_FILES) {
    state.truncated = true
    state.collectionStopped = true
    return
  }
  let checked
  try {
    checked = safeTarget(file, cwd, '候选文件', 'file')
  } catch (error) {
    recordError(state, file, error)
    return
  }
  const canonical = checked.real
  if (state.seen.has(canonical)) return
  state.seen.add(canonical)

  if (checked.stat.size > MAX_FILE_BYTES) {
    recordSkipped(state, checked.path)
    return
  }
  if (state.files.length >= MAX_FILES) {
    state.truncated = true
    state.omittedCount += 1
    // 目录可能远超预算；只回显有限数量的路径，同时用 omittedCount 保留完整计数。
    if (state.omitted.size < MAX_FILES) state.omitted.add(displayPath(cwd, checked.path))
    state.collectionStopped = true
    return
  }
  state.files.push(checked.path)
}

function collectFiles(target, state, cwd) {
  if (state.collectionStopped) return
  let checked
  try {
    checked = safeTarget(target, cwd, '目标', 'any')
  } catch (error) {
    recordError(state, target, error)
    return
  }
  if (!checked.stat.isDirectory()) {
    addCandidate(checked.path, state, cwd)
    return
  }

  let entries
  try {
    entries = readdirSync(checked.path, { withFileTypes: true })
  } catch (error) {
    recordError(state, checked.path, new Error(`读取目录失败：${errorMessage(error)}`))
    return
  }
  for (const entry of entries.sort((a, b) => compareNaturalName(a.name, b.name))) {
    if (state.collectionStopped) return
    const full = join(checked.path, entry.name)
    let info
    try {
      info = lstatSync(full)
    } catch (error) {
      recordError(state, full, error)
      continue
    }
    if (info.isSymbolicLink()) {
      recordError(state, full, new Error('目录项含符号链接或 junction'))
      continue
    }
    if (info.isDirectory()) {
      if (!entry.name.startsWith('.')) collectFiles(full, state, cwd)
    } else if (info.isFile() && TEXT_FILE_RE.test(entry.name)) {
      addCandidate(full, state, cwd)
    }
  }
}

function roundDecimal(value, digits) {
  const factor = 10 ** digits
  return Math.round((value + Number.EPSILON) * factor) / factor
}

/** 中位数（偶数样本取两中值均值，与字段名「中位」同口径；1 位小数与章均口径一致） */
function median(sorted) {
  if (sorted.length === 0) return 0
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1 ? sorted[mid] : roundDecimal((sorted[mid - 1] + sorted[mid]) / 2, 1)
}

function parseChineseNumber(text) {
  if (!text) return null
  let total = 0
  let section = 0
  let digit = null
  for (const ch of text) {
    if (ch in CN_DIGITS) {
      digit = CN_DIGITS[ch]
    } else if (ch in CN_UNITS) {
      section += (digit ?? 1) * CN_UNITS[ch]
      digit = null
    } else {
      return null
    }
  }
  total += section + (digit ?? 0)
  return Number.isSafeInteger(total) && total > 0 ? total : null
}

function parseChapterHeading(line) {
  const match = line.match(CHAPTER_HEADING_RE)
  if (!match) return null
  const number = /^\d+$/.test(match[1]) ? Number.parseInt(match[1], 10) : parseChineseNumber(match[1])
  if (!Number.isSafeInteger(number) || number <= 0) return null
  return { number, title: line }
}

/** 单文件出现两个及以上明确章节标题时按标题切段；单个标题或无标题保持文件一章。 */
function splitChapterText(text) {
  const lines = text.split(/\r?\n/)
  const headings = []
  for (let index = 0; index < lines.length; index += 1) {
    const heading = parseChapterHeading(lines[index])
    if (heading) headings.push({ index, ...heading })
  }
  if (headings.length < 2) return [{ text, meta: null }]

  const chapters = []
  const prelude = lines.slice(0, headings[0].index).join('\n')
  if (prelude.trim()) {
    // 首个章标题之前的书名/作者/简介等前置文字也是可见文本：不能静默丢弃，
    // 否则章节数、总字数、对话占比与句长统计都少一段（参考作品通常在正文前带书名页）。
    chapters.push({ text: prelude, meta: null })
  }
  const total = headings.length + (chapters.length > 0 ? 1 : 0)
  for (let index = 0; index < headings.length; index += 1) {
    const heading = headings[index]
    const end = index + 1 < headings.length ? headings[index + 1].index : lines.length
    chapters.push({
      text: lines.slice(heading.index, end).join('\n'),
      meta: { number: heading.number, title: heading.title, part: index + 1, total },
    })
  }
  return chapters
}

/** 按句末标点切句（与 style-fingerprint 同口径） */
function splitSentences(text) {
  const sentences = []
  let current = ''
  // 纯标点/引号碎片不成句（对话跨行时闭引号会单独成段，直接丢弃）
  const flush = () => {
    const trimmed = current.trim()
    if (trimmed && /[0-9A-Za-z\u4e00-\u9fff]/.test(trimmed)) sentences.push(trimmed)
    current = ''
  }
  for (const ch of text) {
    if ('。！？…'.includes(ch) || ch === '\n') {
      flush()
    } else {
      current += ch
    }
  }
  flush()
  return sentences
}

function extractDialogueChars(paragraph) {
  let chars = 0
  let inside = false
  for (const ch of paragraph) {
    if (ch === '“') inside = true
    else if (ch === '”') inside = false
    else if (inside && !/[\s\u3000]/.test(ch)) chars += 1
  }
  return chars
}

function unicodeLength(text) {
  return Array.from(text).length
}

function truncateUnicode(text, budget) {
  const chars = Array.from(text)
  if (chars.length <= budget) return { text, truncated: false }
  const keep = Math.max(0, budget - 1)
  return { text: `${chars.slice(0, keep).join('')}…`, truncated: true }
}

function buildTailSentences(sentences) {
  const tail = []
  let remaining = TAIL_TOTAL_MAX
  for (const sentence of sentences.slice(-TAIL_SENTENCES)) {
    if (remaining <= 0) break
    const cleaned = sentence.replace(/^[“”‘’]+/, '')
    if (!cleaned) continue
    if (unicodeLength(cleaned) <= remaining) {
      tail.push(cleaned)
      remaining -= unicodeLength(cleaned)
      continue
    }
    const truncated = truncateUnicode(cleaned, remaining)
    tail.push(truncated.text)
    remaining -= unicodeLength(truncated.text)
    break
  }
  return tail
}

function analyzeChapter(rel, text, meta = null) {
  const paragraphs = text.split(/\r?\n/).map(line => line.replace(/^[\s\u3000]+/, '')).filter(line => line.length > 0)
  const visibleChars = countVisible(text)
  let dialogueChars = 0
  let dialogueParas = 0
  const lengths = []
  for (const paragraph of paragraphs) {
    const len = countVisible(paragraph)
    lengths.push(len)
    const d = extractDialogueChars(paragraph)
    dialogueChars += d
    if (d > 0) dialogueParas += 1
  }
  const sentences = splitSentences(text)
  // 摘录前剥离句首悬空引号（对话跨行切句时 ” 会残留在下句句首）
  const tail = buildTailSentences(sentences)
  const sorted = [...lengths].sort((a, b) => a - b)
  return {
    file: rel,
    ...(meta ? { chapter: meta.number, chapterTitle: meta.title, chapterPart: meta.part, chapterParts: meta.total } : {}),
    visibleChars,
    paragraphCount: paragraphs.length,
    paragraphAvgLen: paragraphs.length > 0 ? roundDecimal(visibleChars / paragraphs.length, 1) : 0,
    paragraphMedianLen: median(sorted),
    dialogueChars,
    dialogueCharRatio: visibleChars > 0 ? roundDecimal(dialogueChars / visibleChars, 2) : 0,
    dialogueParaRatio: paragraphs.length > 0 ? roundDecimal(dialogueParas / paragraphs.length, 2) : 0,
    tailSentences: tail,
  }
}

const cwd = processRoot()
const targets = process.argv.slice(2)
if (targets.length === 0) {
  logError('用法：narrative-stats.mjs <文件或目录>...')
  process.exit(2)
}

const state = createCollectionState()
for (const target of targets) {
  if (state.collectionStopped) break
  let checked
  try {
    checked = safeTarget(target, cwd, '目标', 'any')
  } catch (error) {
    recordError(state, target, error)
    continue
  }
  if (!checked.stat.isDirectory() && !TEXT_FILE_RE.test(checked.path)) {
    recordError(state, checked.path, new Error('仅支持 .txt/.md 文件或目录'))
    continue
  }
  collectFiles(checked.path, state, cwd)
}
state.files.sort((a, b) => compareNaturalName(a, b))
const skippedPaths = [...state.skipped].sort(compareNaturalName)
const omittedPaths = [...state.omitted].sort(compareNaturalName)

const perChapter = []
let splitFiles = 0
for (const file of state.files) {
  const rel = displayPath(cwd, file)
  try {
    const checked = safeTarget(file, cwd, '文件', 'file')
    const text = readFileSync(checked.path, 'utf-8').replace(/^\uFEFF/, '')
    const chapters = splitChapterText(text)
    if (chapters.some(chapter => chapter.meta)) splitFiles += 1
    for (const chapter of chapters) perChapter.push(analyzeChapter(rel, chapter.text, chapter.meta))
  } catch (error) {
    const message = `读取失败：${errorMessage(error)}`
    perChapter.push({ file: rel, error: message })
    state.errorCount += 1
    if (state.errors.length < MAX_FILES) state.errors.push({ file: rel, error: message })
    logError(`文件读取失败: ${rel}（${message}）`)
  }
}

const valid = perChapter.filter(item => !item.error)
const totalChars = valid.reduce((sum, item) => sum + item.visibleChars, 0)
const totalDialogueChars = valid.reduce((sum, item) => sum + item.dialogueChars, 0)
const chapterChars = valid.map(item => item.visibleChars).sort((a, b) => a - b)
const aggregate = {
  chapterCount: valid.length,
  totalVisibleChars: totalChars,
  chapterAvgChars: valid.length > 0 ? roundDecimal(totalChars / valid.length, 0) : 0,
  chapterMinChars: chapterChars[0] ?? 0,
  chapterMaxChars: chapterChars[chapterChars.length - 1] ?? 0,
  chapterMedianChars: median(chapterChars),
  dialogueCharRatio: totalChars > 0
    ? Math.round((totalDialogueChars / totalChars) * 10000) / 100
    : 0,
}

const publicPerChapter = perChapter.map(item => {
  if (item.error) return item
  const { dialogueChars: _dialogueChars, ...publicItem } = item
  return publicItem
})
// 输出预算：宿主 run_skill_script 按 maxOutputBytes 截断 stdout，截断后的半截 JSON 无法解析，
// 模型只看到语法错误而不知发生了什么。逐章条目计入预算，超出即停并标 truncated。
// 记账与收尾复核都按真实 stdout 形态（缩进 JSON）核算：紧凑 JSON 比缩进形态小约 1.36 倍，
// 按紧凑形态记账会让真实 stdout 越出宿主上限。
const MAX_OUTPUT_BYTES = 192 * 1024
const serialize = (value) => JSON.stringify(value, null, 2)
const output = {
  note: `定量统计供拆书报告的「情节结构与节奏」「文笔与叙事语言」维度引用；tailSentences 为章末原文摘录，整组共享 ${TAIL_TOTAL_MAX} 字预算，判定钩子类型时遵守原创性边界（单处引用不超过 50 字）。文件收集上限 ${MAX_FILES} 个；truncated=true 表示有文件因预算被省略，skipped/errors 表示未进入统计的路径。`,
  perChapter: [],
  ...(skippedPaths.length > 0 ? { skipped: skippedPaths } : {}),
  ...(state.skippedCount > skippedPaths.length ? { skippedFileCount: state.skippedCount } : {}),
  ...(state.errors.length > 0 ? { errors: state.errors } : {}),
  truncated: state.truncated,
  ...(state.truncated ? { truncatedFiles: state.files.length, omitted: omittedPaths, omittedFileCount: state.omittedCount } : {}),
  ...(splitFiles > 0 ? { chapterSplitFiles: splitFiles, chapterSplitRule: '单文件出现两个及以上「行首第N章」标题（可带空白与标题文字）时按标题切分' } : {}),
  aggregate,
}
{
  const skeleton = { ...output, perChapter: [] }
  let used = Buffer.byteLength(serialize(skeleton), 'utf8')
  for (const item of publicPerChapter) {
    const size = Buffer.byteLength(serialize(item), 'utf8') + 8
    if (used + size > MAX_OUTPUT_BYTES) { output.truncated = true; break }
    used += size
    output.perChapter.push(item)
  }
  if (output.truncated) output.note += `（输出预算 ${MAX_OUTPUT_BYTES} 字节已触顶，章节明细不完整，请分批重跑）`
  // 记账按缩进形态估，末尾再按真实 stdout 字节收敛：回退只减不增，逐轮可判定收敛
  while (output.perChapter.length > 0 && Buffer.byteLength(serialize(output), 'utf8') > MAX_OUTPUT_BYTES) {
    output.perChapter.pop()
    if (!output.note.includes('输出预算')) {
      output.note += `（输出预算 ${MAX_OUTPUT_BYTES} 字节已触顶，章节明细不完整，请分批重跑）`
    }
    output.truncated = true
  }
  // 明细之外的部分（aggregate/omitted/skipped 等）仍超预算时退到最小失败信封，保证 stdout 恒可解析
  const payload = Buffer.byteLength(serialize(output), 'utf8') > MAX_OUTPUT_BYTES
    ? { error: `明细超出 ${MAX_OUTPUT_BYTES} 字节输出预算，请分批重跑`, truncated: true }
    : output
  console.log(serialize(payload))
}
