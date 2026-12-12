/**
 * ledger-check.mjs — 线索台账对账脚本（技能包自带副本；两份必须逐字节一致）
 *
 * 由 InkMind run_skill_script 工具以 Electron 内置 Node 运行时执行，无外部依赖。
 * 用法：node ledger-check.mjs [台账路径]（默认 伏笔/伏笔台账.md，
 *       路径相对小说工作空间根或绝对路径；绝对路径须位于进程 cwd 允许根内）
 * 输出：stdout 一段 JSON —— { note, ledgerPath, latestChapter, stats, issues }。
 *
 * 台账形态：单文件 Markdown 严格结构——`## 伏笔` / `## 钩子` 两个二级节，
 * 条目为三级节标题（标题即主键，台账内唯一），字段为 `- 键：值` 平铺行。
 * 本脚本按节段与字段行解析，绝不按内容语义猜测。
 *
 * 对账维度：
 * - schema：节结构 / 条目标题（缺失、重复）/ 字段与枚举值（error）
 * - overdue-foreshadow：计划回收章 ≤ 最新正文章仍未回收（warn）
 * - overdue-hook：钩子章节 + 宽限章数 ≤ 最新正文章仍待兑现（warn）
 * - hook-repeat：同类型钩子在真实连续章节号上连续 ≥ 阈值章（info，轮换规则见 SKILL.md）
 * - status-gap：已回收缺实际回收章 / 已兑现缺兑现章 / 废弃缺原因（info）
 *
 * issues 全部是候选线索，判定权在模型（计划回收章可能合理顺延）。
 * 台账不存在属新书正常状态：note 说明后正常退出（exit 0）。
 * 阈值以本文件具名常量为单一来源——脚本随技能包分发、自包含，
 * 不读取应用出厂配置目录。
 */

import { existsSync, readdirSync, readFileSync, lstatSync, realpathSync } from 'node:fs'
import { basename, dirname, join, relative, resolve, isAbsolute, sep } from 'node:path'

const SCRIPT_NAME = 'ledger-check.mjs'
const PROCESS_CWD = process.cwd()
let processRootCache

function logError(message) {
  console.error(`[${SCRIPT_NAME}] ${message}`)
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error)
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

function safeExistingPath(input, root, label, kind = 'any') {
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
  if (kind === 'dir' && !info.isDirectory()) throw new Error(`${label}必须是普通目录: ${pathSummary(lexical)}`)
  return { path: lexical, real: canonical, stat: info }
}

function safeLedgerTarget(input) {
  const root = processRoot()
  const lexical = resolve(root, input)
  if (!isWithin(root, lexical)) throw new Error(`台账路径越出允许根: ${pathSummary(lexical)}`)
  assertNoLinkComponents(lexical, root, '台账')
  if (!existsSync(lexical)) return { path: lexical, real: null, stat: null }
  const checked = safeExistingPath(lexical, root, '台账', 'file')
  if (checked.stat.size > MAX_LEDGER_BYTES) throw new Error(`台账文件超过大小上限 ${MAX_LEDGER_BYTES} 字节: ${pathSummary(checked.path)}`)
  return checked
}

const DEFAULT_LEDGER_PATH = '伏笔/伏笔台账.md'
const MAIN_TEXT_DIR = '正文'
// 钩子兑现宽限章数：章末钩子应在 1-3 章内兑现或推进，超过章节+宽限仍「待兑现」即候选逾期
const HOOK_GRACE_CHAPTERS = 3
// 台账字节上限：异常大文件直接拒绝解析，避免把无界文件读入模型上下文
const MAX_LEDGER_BYTES = 8 * 1024 * 1024
// 正文扫描错误回显上限：完整数量单独计数，目录异常风暴下仍保持输出有界
const MAX_BODY_SCAN_ERRORS = 1000
// 同类型钩子连续出现章数阈值：达到即提示轮换（SKILL.md 规则为连续 3 章不得同型）
const HOOK_REPEAT_MAX = 3
// 台账不存在的提示（新书正常状态）
const NO_LEDGER_NOTE = '台账文件不存在：新书属正常状态，首次埋设伏笔或章末钩子时按 SKILL.md 结构创建'
// stdout 输出预算（字节）：宿主 maxOutputBytes=262144 留余量给截断标记；
// 病态台账（大量非法行）与正文扫描错误风暴都可能超过上限，超限后宿主硬截断会让 JSON 不可解析。
const MAX_OUTPUT_BYTES = 192 * 1024
const serialize = (value) => JSON.stringify(value, null, 2)

const SECTION_FORESHADOW = '伏笔'
const SECTION_HOOK = '钩子'

const FORESHADOW_STATUS = new Set(['未回收', '部分回收', '已回收', '废弃'])
const FORESHADOW_TYPE = new Set(['短线', '中线', '长线'])
const HOOK_STATUS = new Set(['待兑现', '已兑现', '已废弃'])
const HOOK_TYPE = new Set(['悬念', '危机', '反转', '期待', '情感', '谜团'])

// ── 章节号解析（正文文件命名支持 NNN-标题.txt 与 第一章.txt / 第10章-标题.txt）──

const CN_DIGITS = { 零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 }
const CN_UNITS = { 十: 10, 百: 100, 千: 1000 }

function safeChapterNumber(value) {
  return Number.isSafeInteger(value) && value > 0 ? value : null
}

/** 中文数字串 → 整数（支持 十/百/千 组合，如 十二、一百零八）；无法解析返回 null */
function parseCnNumber(text) {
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
  return safeChapterNumber(total)
}

/** 从文件名解析章节号：优先文件开头的阿拉伯数字串，其次「第N章」（阿拉伯或中文数字）；
 *  超长数字或溢出值一律返回 null，禁止 Infinity/非 safe integer 参与最新章与宽限比较。 */
function parseChapterNumber(fileName) {
  const leading = fileName.match(/^(\d+)/)
  if (leading) return safeChapterNumber(Number.parseInt(leading[1], 10))
  const titled = fileName.match(/第([0-9]+|[零一二两三四五六七八九十百千〇]+)章/)
  if (!titled) return null
  return /^[0-9]+$/.test(titled[1]) ? safeChapterNumber(Number.parseInt(titled[1], 10)) : parseCnNumber(titled[1])
}

function bodyPath(cwd, file) {
  const rel = relative(cwd, file)
  return rel && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel) ? rel.split(sep).join('/') : pathSummary(file)
}

function recordScanError(result, file, message) {
  result.errorCount += 1
  if (result.errors.length < MAX_BODY_SCAN_ERRORS) result.errors.push({ file: bodyPath(processRoot(), file), error: message })
  logError(`${message}: ${pathSummary(file)}`)
}

function scanTextTree(dir, root, result, visited = new Set()) {
  let checkedDir
  try {
    checkedDir = safeExistingPath(dir, root, '正文目录', 'dir')
  } catch (error) {
    const message = `正文目录不可读：${errorMessage(error)}`
    recordScanError(result, dir, message)
    return
  }
  if (visited.has(checkedDir.real)) return
  visited.add(checkedDir.real)

  let entries
  try {
    entries = readdirSync(checkedDir.path, { withFileTypes: true })
  } catch (error) {
    const message = `正文目录读取失败：${errorMessage(error)}`
    recordScanError(result, checkedDir.path, message)
    return
  }
  for (const entry of entries) {
    const full = join(checkedDir.path, entry.name)
    let info
    try {
      info = lstatSync(full)
    } catch (error) {
      const message = `正文条目元数据读取失败：${errorMessage(error)}`
      recordScanError(result, full, message)
      continue
    }
    if (info.isSymbolicLink()) {
      const message = '跳过符号链接或 junction 条目'
      recordScanError(result, full, message)
      continue
    }
    if (info.isDirectory()) {
      if (!entry.name.startsWith('.')) scanTextTree(full, root, result, visited)
    } else if (info.isFile() && entry.name.toLowerCase().endsWith('.txt')) {
      const stem = entry.name.replace(/\.txt$/i, '')
      const parsed = parseChapterNumber(stem)
      if (parsed !== null) {
        if (parsed > result.latest) result.latest = parsed
      } else if (/^\d|^第[0-9零〇一二两三四五六七八九十百千]+章/.test(stem)) {
        const message = '章节号超出安全整数范围或格式非法，已忽略该文件'
        recordScanError(result, full, message)
      }
    }
  }
}

/** 递归扫描指定小说根下的正文目录取最新章节号：只认 .txt 文件；目录缺失/无可解析文件返回 0。 */
function resolveLatestChapter(novelRoot) {
  const result = { latest: 0, errors: [], errorCount: 0 }
  const root = processRoot()
  const dir = join(novelRoot, MAIN_TEXT_DIR)
  if (!existsSync(dir)) return result
  try {
    safeExistingPath(dir, root, '正文目录', 'dir')
  } catch (error) {
    const message = `正文路径读取失败：${errorMessage(error)}`
    recordScanError(result, dir, message)
    return result
  }
  scanTextTree(dir, root, result)
  return result
}

// ── 台账 Markdown 解析 ──

/** 字段行拆分为 [键, 值]：分隔符取全角冒号（防呆方言），兼容半角冒号；无分隔符返回 null */
function splitFieldLine(line) {
  const match = line.match(/^-\s*([^：:]+)[：:]\s*(.*)$/)
  if (!match) return null
  const key = match[1].trim()
  if (!key) return null
  return { key, value: match[2].trim() }
}

/**
 * 解析台账 Markdown：
 * - `## 伏笔` / `## 钩子` 为两个固定二级节；其它二级节与节外条目报 schema error；
 * - `### 标题` 开启一个条目（标题即主键）；
 * - `- 键：值` 为字段行，选填字段省略即缺失；未知键不消费、不报错（容错读取）。
 * 返回 { sections, entries, issues }：entries 为 { kind, title, fields, line }。
 */
function parseLedgerMarkdown(text) {
  const lines = text.replace(/^\uFEFF/, '').split(/\r\n|\r|\n/)
  const sections = new Set()
  const entries = []
  const issues = []
  let section = null
  let entry = null
  const seen = new Map()

  const closeEntry = () => {
    if (entry) {
      entries.push(entry)
      entry = null
    }
  }

  lines.forEach((raw, index) => {
    const line = raw.trimEnd()
    const lineNumber = index + 1
    if (!line.trim()) return
    if (line.startsWith('### ')) {
      closeEntry()
      const title = line.slice(4).trim()
      if (!section) {
        issues.push({ level: 'error', kind: 'schema', line: lineNumber, message: `条目「${title || '（空标题）'}」不在任何二级节内（必须位于「## ${SECTION_FORESHADOW}」或「## ${SECTION_HOOK}」之下）` })
        section = null
        entry = null
        return
      }
      if (!title) {
        issues.push({ level: 'error', kind: 'schema', line: lineNumber, message: `${SECTION_FORESHADOW === section ? '伏笔' : '钩子'}节存在空标题条目（### 后必须写条目标题，标题即主键）` })
        entry = null
        return
      }
      const previous = seen.get(title)
      if (previous) {
        issues.push({
          level: 'error',
          kind: 'schema',
          title,
          line: lineNumber,
          previousLine: previous,
          message: `条目标题「${title}」重复（第 ${previous} 行与第 ${lineNumber} 行）：标题是全台账主键，重名请改名或合并条目`,
        })
      } else {
        seen.set(title, lineNumber)
      }
      entry = { kind: section === SECTION_FORESHADOW ? 'foreshadowing' : 'hooks', title, fields: {}, line: lineNumber }
      return
    }
    if (line.startsWith('## ')) {
      closeEntry()
      const heading = line.slice(3).trim()
      if (heading === SECTION_FORESHADOW || heading === SECTION_HOOK) {
        sections.add(heading)
        section = heading
      } else {
        issues.push({ level: 'error', kind: 'schema', line: lineNumber, message: `未知二级节「## ${heading}」：台账只允许「## ${SECTION_FORESHADOW}」与「## ${SECTION_HOOK}」两个节` })
        section = null
      }
      entry = null
      return
    }
    if (line.startsWith('# ')) return // 文件标题行，不消费
    if (entry) {
      const field = splitFieldLine(line)
      if (field) {
        entry.fields[field.key] = field.value
        return
      }
      issues.push({ level: 'error', kind: 'schema', line: lineNumber, title: entry.title, message: `条目「${entry.title}」第 ${lineNumber} 行不是字段行（必须形如「- 键：值」），也不是新条目或新节` })
      return
    }
    // 条目之外的自由行：忽略，不报错（容错读取，作者可写说明）
  })
  closeEntry()
  return { sections, entries, issues }
}

// ── 台账校验 ──

function whereOf(entry) {
  return `${entry.kind === 'foreshadowing' ? '伏笔' : '钩子'}「${entry.title}」（第 ${entry.line} 行）`
}

function checkEnumField(entry, field, domain, domainText, issues) {
  const value = entry.fields[field]
  if (!value) {
    issues.push({ level: 'error', kind: 'schema', title: entry.title, line: entry.line, message: `${whereOf(entry)} 缺少字段 ${field}` })
    return null
  }
  if (!domain.has(value)) {
    issues.push({ level: 'error', kind: 'schema', title: entry.title, line: entry.line, message: `${whereOf(entry)} 的 ${field} 必须为 ${domainText}，当前值「${value}」` })
    return null
  }
  return value
}

function checkChapterField(entry, field, issues, required, options = {}) {
  const value = entry.fields[field]
  if (value === undefined || value === '') {
    if (required) issues.push({ level: 'error', kind: 'schema', title: entry.title, line: entry.line, message: `${whereOf(entry)} 缺少章节号字段 ${field}` })
    return null
  }
  if (!/^\d+$/.test(value)) {
    // 计划回收章允许相对窗口文本（「第三卷内」「收束前」）：它不是绝对章号，不参与逾期判定，
    // 也不构成结构错误——SKILL.md 明确要求长线伏笔用相对窗口，误报会逼模型钉死绝对章号。
    if (options.allowWindow === true) return null
    issues.push({ level: 'error', kind: 'schema', title: entry.title, line: entry.line, message: `${whereOf(entry)} 字段 ${field} 必须为正整数章节号，当前值「${value}」` })
    return null
  }
  const parsed = safeChapterNumber(Number.parseInt(value, 10))
  if (parsed === null) {
    issues.push({ level: 'error', kind: 'schema', title: entry.title, line: entry.line, message: `${whereOf(entry)} 字段 ${field} 超出安全整数范围或非正数，当前值「${value}」` })
    return null
  }
  return parsed
}

/** 校验伏笔条目并产出该条目的对账 issues（latestChapter=0 表示正文尚未可解析，跳过逾期判定） */
function auditForeshadowing(entry, latestChapter, issues) {
  checkEnumField(entry, '类型', FORESHADOW_TYPE, '短线/中线/长线', issues)
  const status = checkEnumField(entry, '状态', FORESHADOW_STATUS, '未回收/部分回收/已回收/废弃', issues)
  const planted = checkChapterField(entry, '埋设章', issues, true)
  const planned = checkChapterField(entry, '计划回收章', issues, false, { allowWindow: true })
  const actual = checkChapterField(entry, '实际回收章', issues, false)
  if (status === '已回收' && actual === null) {
    issues.push({ level: 'info', kind: 'status-gap', title: entry.title, line: entry.line, message: `${whereOf(entry)} 状态为已回收但缺「实际回收章」，无法核对回收位置` })
  }
  if (status === '废弃' && !entry.fields['备注']) {
    issues.push({ level: 'info', kind: 'status-gap', title: entry.title, line: entry.line, message: `${whereOf(entry)} 状态为废弃但「备注」未写原因` })
  }
  if (latestChapter > 0 && planned !== null && (status === '未回收' || status === '部分回收') && planned <= latestChapter) {
    issues.push({
      level: 'warn',
      kind: 'overdue-foreshadow',
      title: entry.title,
      line: entry.line,
      message: `${whereOf(entry)} 计划第 ${planned} 章回收，正文已写到第 ${latestChapter} 章仍为「${status}」`,
      plantedChapter: planted,
      plannedPayoffChapter: planned,
      latestChapter,
    })
  }
}

/** 校验钩子条目并产出该条目的对账 issues；返回参与轮换检测的有效钩子或 null */
function auditHook(entry, latestChapter, issues) {
  const chapter = checkChapterField(entry, '章号', issues, true)
  const type = checkEnumField(entry, '类型', HOOK_TYPE, '悬念/危机/反转/期待/情感/谜团', issues)
  const status = checkEnumField(entry, '状态', HOOK_STATUS, '待兑现/已兑现/已废弃', issues)
  const payoff = checkChapterField(entry, '兑现章', issues, false)
  if (!entry.fields['内容']) {
    issues.push({ level: 'error', kind: 'schema', title: entry.title, line: entry.line, message: `${whereOf(entry)} 缺少字段 内容` })
  }
  if (status === '已兑现' && payoff === null) {
    issues.push({ level: 'info', kind: 'status-gap', title: entry.title, line: entry.line, message: `${whereOf(entry)} 状态为已兑现但缺「兑现章」` })
  }
  if (status === '已废弃' && !entry.fields['备注']) {
    issues.push({ level: 'info', kind: 'status-gap', title: entry.title, line: entry.line, message: `${whereOf(entry)} 状态为已废弃但「备注」未写原因` })
  }
  if (latestChapter > 0 && chapter !== null && status === '待兑现' && latestChapter - chapter > HOOK_GRACE_CHAPTERS) {
    issues.push({
      level: 'warn',
      kind: 'overdue-hook',
      title: entry.title,
      line: entry.line,
      message: `${whereOf(entry)} 埋在第 ${chapter} 章，正文已写到第 ${latestChapter} 章（超过宽限 ${HOOK_GRACE_CHAPTERS} 章）仍「待兑现」`,
      chapter,
      latestChapter,
    })
  }
  return chapter !== null && type && status ? { chapter, type, status, title: entry.title } : null
}

/**
 * 同类型钩子连用检测：先按章节号去重，再只把相邻整数章节视为连续。
 * 例如第 1、3、5 章同型属于三个离散样本，不触发连续轮换提示。
 */
function detectHookRepeat(validHooks, issues) {
  const byType = new Map()
  for (const hook of validHooks) {
    if (!byType.has(hook.type)) byType.set(hook.type, new Set())
    byType.get(hook.type).add(hook.chapter)
  }
  for (const type of [...byType.keys()].sort()) {
    const chapters = [...byType.get(type)].sort((a, b) => a - b)
    let runStart = 0
    for (let index = 1; index <= chapters.length; index += 1) {
      const contiguous = index < chapters.length && chapters[index] === chapters[index - 1] + 1
      if (contiguous) continue
      const run = chapters.slice(runStart, index)
      if (run.length >= HOOK_REPEAT_MAX) {
        issues.push({
          level: 'info',
          kind: 'hook-repeat',
          message: `第 ${run[0]}-${run[run.length - 1]} 章连续 ${run.length} 章使用「${type}」钩子，建议轮换类型`,
          type,
          chapters: run,
        })
      }
      runStart = index
    }
  }
}

// ── 主流程 ──

const cwd = processRoot()

function printAndSetExit(output, hasError = false) {
  const payload = { ...output }
  if (Array.isArray(payload.issues)) payload.issues = [...payload.issues]
  let omitted = 0
  while (Buffer.byteLength(serialize(payload), 'utf8') > MAX_OUTPUT_BYTES) {
    if (Array.isArray(payload.issues) && payload.issues.length > 0) {
      payload.issues.pop()
      omitted += 1
      continue
    }
    if (payload.stats) {
      payload.stats = null
      continue
    }
    payload.truncated = true
    payload.note = `输出超过 ${MAX_OUTPUT_BYTES} 字节预算，已收敛为最小信封；请分批核对`
    break
  }
  if (omitted > 0) {
    payload.truncated = true
    payload.omittedIssues = omitted
  }
  console.log(serialize(payload))
  process.exitCode = hasError ? 1 : 0
}

let ledgerTarget = null
let ledgerPath = ''
const ledgerInput = process.argv[2] ?? DEFAULT_LEDGER_PATH
try {
  ledgerTarget = safeLedgerTarget(ledgerInput)
  ledgerPath = ledgerTarget.path
} catch (error) {
  const message = `台账路径不可用：${errorMessage(error)}`
  logError(message)
  const bodyScan = resolveLatestChapter(cwd)
  printAndSetExit({ note: message, ledgerPath: pathSummary(ledgerInput), latestChapter: bodyScan.latest, stats: null, issues: [...bodyScan.errors.map(item => ({ level: 'error', kind: 'body-scan', ...item })), { level: 'error', kind: 'path', message }] }, true)
}

// 正文扫描根：台账位于 `<小说>/伏笔/…` 时取该小说根（列表页全局助手 cwd 是整个工作空间），
// 否则按会话 cwd（小说工作台会话即小说根）。
function novelRootOf(path) {
  const ledgerParent = dirname(path)
  return basename(ledgerParent) === '伏笔' ? dirname(ledgerParent) : cwd
}

const bodyScan = ledgerTarget ? resolveLatestChapter(novelRootOf(ledgerPath)) : { latest: 0, errors: [], errorCount: 0 }
const latestChapter = bodyScan.latest
const scanIssues = bodyScan.errors.map(item => ({ level: 'error', kind: 'body-scan', ...item }))

if (ledgerTarget) {
  if (!existsSync(ledgerTarget.path)) {
    printAndSetExit({ note: NO_LEDGER_NOTE, ledgerPath, latestChapter, stats: null, issues: scanIssues }, scanIssues.length > 0)
  } else {
    let text
    try {
      text = readFileSync(ledgerTarget.path, 'utf-8')
    } catch (error) {
      const message = `台账读取失败：${errorMessage(error)}`
      logError(`${message}（${pathSummary(ledgerTarget.path)}）`)
      printAndSetExit({
        note: '台账文件读取失败：修复后复检（结构见 SKILL.md「线索台账」）',
        ledgerPath,
        latestChapter,
        stats: null,
        issues: [...scanIssues, { level: 'error', kind: 'schema', message }],
      }, true)
      text = null
    }

    if (text !== null) {
      const issues = [...scanIssues]
      const parsed = parseLedgerMarkdown(text)
      issues.push(...parsed.issues)

      if (!parsed.sections.has(SECTION_FORESHADOW)) {
        issues.push({ level: 'error', kind: 'schema', message: `台账缺少「## ${SECTION_FORESHADOW}」节（无伏笔时保留空节）` })
      }
      if (!parsed.sections.has(SECTION_HOOK)) {
        issues.push({ level: 'error', kind: 'schema', message: `台账缺少「## ${SECTION_HOOK}」节（无钩子时保留空节）` })
      }

      const fsStats = { total: 0, byStatus: {}, byType: {} }
      const hkStats = { total: 0, byStatus: {}, byType: {} }
      const validHooks = []
      for (const entry of parsed.entries) {
        if (entry.kind === 'foreshadowing') {
          fsStats.total += 1
          const status = entry.fields['状态'] ?? '未知'
          const type = entry.fields['类型'] ?? '未知'
          fsStats.byStatus[status] = (fsStats.byStatus[status] ?? 0) + 1
          fsStats.byType[type] = (fsStats.byType[type] ?? 0) + 1
          auditForeshadowing(entry, latestChapter, issues)
        } else {
          hkStats.total += 1
          const status = entry.fields['状态'] ?? '未知'
          const type = entry.fields['类型'] ?? '未知'
          hkStats.byStatus[status] = (hkStats.byStatus[status] ?? 0) + 1
          hkStats.byType[type] = (hkStats.byType[type] ?? 0) + 1
          const valid = auditHook(entry, latestChapter, issues)
          if (valid) validHooks.push(valid)
        }
      }
      detectHookRepeat(validHooks, issues)

      const order = { error: 0, warn: 1, info: 2 }
      issues.sort((a, b) => (order[a.level] ?? 3) - (order[b.level] ?? 3))
      printAndSetExit({
        note: 'issues 全部为候选线索：逾期项可能是计划合理顺延，结合剧情判断后更新台账或安排回收，禁止为消警直接改状态',
        ledgerPath,
        latestChapter,
        stats: { foreshadowing: fsStats, hooks: hkStats },
        issues,
      }, issues.some(issue => issue.level === 'error'))
    }
  }
}
