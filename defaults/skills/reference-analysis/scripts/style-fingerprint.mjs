/**
 * style-fingerprint.mjs — 文风指纹提取与风格距离对照脚本（本技能包自带）
 *
 * 由 InkMind run_skill_script 工具以 Electron 内置 Node 运行时执行，无外部依赖。
 * 用法：
 *   node style-fingerprint.mjs <文件或目录>...                      提取指纹（多目标附 aggregate 汇总）
 *   node style-fingerprint.mjs <仿写稿...> --compare <范文...>      风格距离对照（deviation 逐维度）
 * 路径相对小说工作空间根或绝对路径；绝对路径须位于进程 cwd 允许根内；目录递归收集 .txt/.md 文件。
 * 输出：stdout 一段 JSON。
 *
 * 口径：可见字符数 = 去除全部空白字符（半角空格 / 全角空格 U+3000 / 换行 / 制表符）后的字符长度。
 * 高频实词以汉字二元组（bigram）近似分词，过滤功能词二元组——无词典依赖的启发式，
 * 结果供模型定性解读，不作为绝对判据。
 * 阈值与词表以本文件具名常量为单一来源——脚本随技能包分发、自包含，
 * 不读取应用出厂配置目录。
 */

import { readdirSync, readFileSync, existsSync, lstatSync, realpathSync } from 'node:fs'
import { join, resolve, relative, isAbsolute, sep } from 'node:path'

const SCRIPT_NAME = 'style-fingerprint.mjs'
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

// ── 阈值与词表常量 ─────────────────────────────────────────────────
// 风格距离对照的相对偏差阈值（%）：超过即 exceeded=true（候选，判定权在模型）
const DEVIATION_THRESHOLD_PERCENT = 30
// 目录递归收集的文件数上限（防病态目录撑爆内存）
const MAX_FILES = 2000
// 跳过路径回显预算：Set 去重并限制输出规模，完整数量单独计数
const MAX_SKIPPED_PATHS = MAX_FILES
// 单文件大小上限（字节）：超过跳过并记 skipped
const MAX_FILE_BYTES = 20 * 1024 * 1024
// stdout 输出预算（字节）：宿主 maxOutputBytes=262144 留余量给截断标记
const MAX_OUTPUT_BYTES = 192 * 1024
/** stdout 序列化形态：与 console.log 输出的 JSON 完全同形（缩进两格）。
 *  预算必须按此形态核算——紧凑 JSON 与缩进 JSON 的字节数差约 1.36 倍，
 *  按紧凑形态记账会让真实 stdout 越出宿主上限，宿主截断后半截 JSON 无法解析。 */
const serialize = (value) => JSON.stringify(value, null, 2)
/** 收敛到预算：按真实 stdout 字节（缩进形态）核算，回退末尾明细直至预算内。
 *  popLast 逐条丢弃可省略明细并置 truncated；无可省略项时退到最小失败信封，
 *  保证 stdout 恒在预算内且可解析——宿主按 maxOutputBytes 硬截断后无法补救。 */
function emitWithinBudget(value, popLast) {
  let payload = value
  while (Buffer.byteLength(serialize(payload), 'utf8') > MAX_OUTPUT_BYTES) {
    if (!popLast(payload)) {
      payload = { error: `明细超出 ${MAX_OUTPUT_BYTES} 字节输出预算，请分批重跑`, truncated: true }
      break
    }
  }
  console.log(serialize(payload))
}
// bigram Top 榜输出条数
const TOP_BIGRAMS = 30
// 高频副词输出条数
const TOP_ADVERBS = 10
// 短句/长句的字数界（决定 sentence.shortRatio / sentence.longRatio 两个对照维度）
const SHORT_SENTENCE_MAX_CHARS = 10
const LONG_SENTENCE_MIN_CHARS = 40
// 功能词二元组过滤表（高频但无风格信息量的 bigram）
const STOP_BIGRAMS = new Set([
  '了一', '的了', '不是', '是一', '没有', '这个', '那个', '什么', '我们', '他们',
  '她们', '自己', '知道', '现在', '时候', '一个', '就是', '还是', '但是', '因为',
  '所以', '如果', '这样', '那样', '已经', '可以', '起来', '出来', '过来', '过去',
  '下去', '的时', '着他', '着她', '着我', '不去', '不来', '的人', '我在',
])
// 高频副词候选表（叙述节奏画像）
const ADVERB_LIST = ['缓缓', '淡淡', '轻轻', '微微', '默默', '静静', '顿时', '瞬间', '竟然', '忽然', '突然', '不禁', '不由', '渐渐', '往往', '仿佛', '似乎', '大概', '几乎', '终于']
// 常见成语启发式表（成语密度按命中计数，词表为子集）
const IDIOM_LIST = [
  '不由自主', '不可思议', '不以为然', '无可奈何', '无与伦比', '小心翼翼', '心急如焚', '心如刀绞',
  '目瞪口呆', '目不忍视', '瞠目结舌', '咬牙切齿', '眉飞色舞', '眉开眼笑', '愁眉苦脸', '垂头丧气',
  '兴高采烈', '喜气洋洋', '怒不可遏', '怒火中烧', '大惊失色', '大惊小怪', '恍然大悟', '豁然开朗',
  '意味深长', '言之凿凿', '语重心长', '口若悬河', '滔滔不绝', '喋喋不休', '沉默寡言', '不苟言笑',
  '全力以赴', '竭尽全力', '千方百计', '想方设法', '义无反顾', '勇往直前', '迎难而上',
  '铺天盖地', '排山倒海', '雷霆万钧', '电闪雷鸣', '风和日丽', '万里无云', '乌云密布', '寒风刺骨',
  '人山人海', '车水马龙', '灯火通明', '万籁俱寂', '鸦雀无声', '悄无声息', '一目了然', '了如指掌',
]
// 描写句标记（感官/环境词，句子级启发式）
const DESCRIPTIVE_MARKERS = /阳光|月光|星光|天色|云朵|雾|风|雨|雪|影|声音|气息|味道|香味|臭味|冰冷|灼热|潮湿|干燥|昏暗|明亮|漆黑|苍白|金黄|通红|碧绿|街道|屋顶|墙壁|树枝|花瓣|草丛|山峰|河水|海浪|夜空|晨曦|夕阳|烛火|灯火/
// 心理独白句标记
const INNER_MARKERS = /心想|暗想|暗忖|觉得|感到|心里|心中|意识到|明白过来|寻思|琢磨着|犯嘀咕|盘算/

// ── 基础工具 ───────────────────────────────────────────────────────

function countVisible(text) {
  return text.replace(/[\s\u3000]/g, '').length
}

function isHan(ch) {
  return ch >= '\u4e00' && ch <= '\u9fff'
}

function round(value, digits = 2) {
  const factor = 10 ** digits
  return Math.round((value + Number.EPSILON) * factor) / factor
}

function per(count, base, scale) {
  return base > 0 ? round((count / base) * scale, 2) : 0
}

function displayPath(cwd, file) {
  const rel = relative(cwd, file)
  return rel && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel) ? rel.split(sep).join('/') : pathSummary(file)
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error)
}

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

function recordError(state, path, error) {
  const message = error instanceof Error ? error.message : String(error)
  state.errorCount += 1
  if (state.errors.length < MAX_FILES) state.errors.push({ path: displayPath(processRoot(), path), error: message })
  logError(`路径处理失败: ${pathSummary(path)}（${message}）`)
}

function recordSkipped(state, path) {
  state.skippedCount += 1
  if (state.skipped.size < MAX_SKIPPED_PATHS) state.skipped.add(displayPath(processRoot(), path))
  else state.truncated = true
}

/** 收集目标（文件/目录）下的 .txt/.md 文件；状态跨 target 共享，保证重叠输入只计一次。 */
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
    if (!/\.(txt|md)$/i.test(checked.path)) {
      recordError(state, checked.path, new Error('仅支持 .txt/.md 文件或目录'))
      return
    }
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
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name, 'zh-Hans-CN', { numeric: true, sensitivity: 'base' }))) {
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
    } else if (info.isFile() && /\.(txt|md)$/i.test(entry.name)) {
      addCandidate(full, state, cwd)
    }
  }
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
    if (state.omitted.size < MAX_FILES) state.omitted.add(displayPath(cwd, checked.path))
    state.collectionStopped = true
    return
  }
  state.files.push(checked.path)
}

// ── 计数器与文本切分 ───────────────────────────────────────────────

function createCounters() {
  return {
    visibleChars: 0,
    hanChars: 0,
    sentences: { count: 0, lenSum: 0, short: 0, long: 0, descriptive: 0, inner: 0 },
    paragraphs: { count: 0, lenSum: 0, sentSum: 0, singleSentence: 0 },
    dialogue: { chars: 0, paras: 0, runCount: 0, runLenSum: 0 },
    punctuation: { comma: 0, period: 0, exclaim: 0, question: 0, ellipsis: 0, dash: 0, quote: 0 },
    adverbs: new Map(),
    idioms: 0,
    bigrams: new Map(),
  }
}

/** 按句末标点切句：。！？… 为终止符，连续终止符合并为一个边界 */
function splitSentences(paragraph) {
  const sentences = []
  let current = ''
  for (const ch of paragraph) {
    if ('。！？…'.includes(ch)) {
      if (current.trim()) sentences.push(current)
      current = ''
    } else {
      current += ch
    }
  }
  if (current.trim()) sentences.push(current)
  return sentences
}

/** 提取中文引号内文本（“…”）：统计中文引号内可见字符数并返回该数值；未闭合引号按到段尾处理 */
function extractDialogue(paragraph) {
  let chars = 0
  let inside = false
  for (const ch of paragraph) {
    if (ch === '“') {
      inside = true
    } else if (ch === '”') {
      inside = false
    } else if (inside && !/[\s\u3000]/.test(ch)) {
      chars += 1
    }
  }
  return chars
}

/** 连续对话段（段内含引号即对话段）的平均轮次统计 */
function feedDialogueRuns(counters, paragraphFlags) {
  let run = 0
  const flush = () => {
    if (run > 0) {
      counters.dialogue.runCount += 1
      counters.dialogue.runLenSum += run
      run = 0
    }
  }
  for (const flag of paragraphFlags) {
    if (flag) run += 1
    else flush()
  }
  flush()
}

function feedText(counters, text) {
  const paragraphs = text.split(/\r?\n/).map(line => line.replace(/^[\s\u3000]+/, '')).filter(line => line.length > 0)
  const dialogueFlags = []
  for (const paragraph of paragraphs) {
    const visible = countVisible(paragraph)
    counters.visibleChars += visible
    counters.paragraphs.count += 1
    counters.paragraphs.lenSum += visible

    const sentences = splitSentences(paragraph)
    counters.paragraphs.sentSum += sentences.length
    if (sentences.length === 1) counters.paragraphs.singleSentence += 1
    for (const sentence of sentences) {
      const len = countVisible(sentence)
      counters.sentences.count += 1
      counters.sentences.lenSum += len
      if (len <= SHORT_SENTENCE_MAX_CHARS) counters.sentences.short += 1
      if (len >= LONG_SENTENCE_MIN_CHARS) counters.sentences.long += 1
      if (DESCRIPTIVE_MARKERS.test(sentence)) counters.sentences.descriptive += 1
      if (INNER_MARKERS.test(sentence)) counters.sentences.inner += 1
    }

    const dialogueChars = extractDialogue(paragraph)
    if (dialogueChars > 0) counters.dialogue.paras += 1
    counters.dialogue.chars += dialogueChars
    dialogueFlags.push(dialogueChars > 0)

    for (const ch of paragraph) {
      if (isHan(ch)) counters.hanChars += 1
      switch (ch) {
        case '，': counters.punctuation.comma += 1; break
        case '。': counters.punctuation.period += 1; break
        case '！': counters.punctuation.exclaim += 1; break
        case '？': counters.punctuation.question += 1; break
        case '…': counters.punctuation.ellipsis += 1; break
        case '—': counters.punctuation.dash += 1; break
        case '“': case '”': counters.punctuation.quote += 1; break
        default: break
      }
    }

    for (const word of ADVERB_LIST) {
      let from = 0
      for (;;) {
        const idx = paragraph.indexOf(word, from)
        if (idx === -1) break
        counters.adverbs.set(word, (counters.adverbs.get(word) ?? 0) + 1)
        from = idx + word.length
      }
    }
    for (const idiom of IDIOM_LIST) {
      let from = 0
      for (;;) {
        const index = paragraph.indexOf(idiom, from)
        if (index === -1) break
        counters.idioms += 1
        from = index + idiom.length
      }
    }

    // 汉字 bigram（跨标点断开，段内滑窗）
    const hanRun = paragraph.replace(/[^\u4e00-\u9fff]+/g, '\u0000').split('\u0000')
    for (const segment of hanRun) {
      for (let i = 0; i + 1 < segment.length; i++) {
        const bigram = segment.slice(i, i + 2)
        if (STOP_BIGRAMS.has(bigram)) continue
        counters.bigrams.set(bigram, (counters.bigrams.get(bigram) ?? 0) + 1)
      }
    }
  }
  feedDialogueRuns(counters, dialogueFlags)
}

/** 计数器 → 指标（所有派生值集中于此，单目标与 aggregate 共用） */
function deriveMetrics(counters) {
  const v = counters.visibleChars
  const s = counters.sentences
  const p = counters.paragraphs
  const topBigrams = [...counters.bigrams.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, TOP_BIGRAMS)
    .map(([word, count]) => ({ word, count, per10k: per(count, counters.hanChars, 10000) }))
  const topAdverbs = [...counters.adverbs.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, TOP_ADVERBS)
    .map(([word, count]) => ({ word, count, per10k: per(count, v, 10000) }))
  return {
    visibleChars: v,
    sentence: {
      avgLen: s.count > 0 ? round(s.lenSum / s.count, 1) : 0,
      shortRatio: per(s.short, s.count, 100),
      longRatio: per(s.long, s.count, 100),
    },
    paragraph: {
      avgLen: p.count > 0 ? round(p.lenSum / p.count, 1) : 0,
      avgSentences: p.count > 0 ? round(p.sentSum / p.count, 1) : 0,
      singleSentenceRatio: per(p.singleSentence, p.count, 100),
    },
    dialogue: {
      charRatio: per(counters.dialogue.chars, v, 100),
      paraRatio: per(counters.dialogue.paras, p.count, 100),
      avgRunLen: counters.dialogue.runCount > 0 ? round(counters.dialogue.runLenSum / counters.dialogue.runCount, 1) : 0,
    },
    punctuation: {
      commaPer100: per(counters.punctuation.comma, v, 100),
      periodPer100: per(counters.punctuation.period, v, 100),
      exclaimPer1k: per(counters.punctuation.exclaim, v, 1000),
      questionPer1k: per(counters.punctuation.question, v, 1000),
      ellipsisPer1k: per(counters.punctuation.ellipsis, v, 1000),
      dashPer1k: per(counters.punctuation.dash, v, 1000),
      quotePer1k: per(counters.punctuation.quote, v, 1000),
    },
    diction: {
      topBigrams,
      topAdverbs,
      adverbTotal: [...counters.adverbs.values()].reduce((a, b) => a + b, 0),
      adverbPer10k: per([...counters.adverbs.values()].reduce((a, b) => a + b, 0), v, 10000),
      idiomPer10k: per(counters.idioms, v, 10000),
    },
    narration: {
      descriptiveRatio: per(s.descriptive, s.count, 100),
      innerRatio: per(s.inner, s.count, 100),
    },
  }
}

function mergeCounters(target, source) {
  target.visibleChars += source.visibleChars
  target.hanChars += source.hanChars
  for (const key of ['count', 'lenSum', 'short', 'long', 'descriptive', 'inner']) target.sentences[key] += source.sentences[key]
  for (const key of ['count', 'lenSum', 'sentSum', 'singleSentence']) target.paragraphs[key] += source.paragraphs[key]
  for (const key of ['chars', 'paras', 'runCount', 'runLenSum']) target.dialogue[key] += source.dialogue[key]
  for (const key of Object.keys(target.punctuation)) target.punctuation[key] += source.punctuation[key]
  target.idioms += source.idioms
  for (const [word, count] of source.adverbs) target.adverbs.set(word, (target.adverbs.get(word) ?? 0) + count)
  for (const [word, count] of source.bigrams) target.bigrams.set(word, (target.bigrams.get(word) ?? 0) + count)
}

/** 处理一组目标路径 → { counters, fileEntries, skipped, errors, truncated, omitted } */
function fingerprintTargets(targets, cwd) {
  const state = createCollectionState()
  const counters = createCounters()
  const fileEntries = []

  for (const target of targets) {
    if (state.collectionStopped) break
    collectFiles(target, state, cwd)
  }

  for (const file of state.files) {
    const rel = displayPath(cwd, file)
    try {
      const checked = safeTarget(file, cwd, '文件', 'file')
      const text = readFileSync(checked.path, 'utf-8').replace(/^\uFEFF/, '')
      const fileCounters = createCounters()
      feedText(fileCounters, text)
      mergeCounters(counters, fileCounters)
      fileEntries.push({ path: rel, metrics: deriveMetrics(fileCounters) })
    } catch (error) {
      const message = `读取失败：${errorMessage(error)}`
      fileEntries.push({ path: rel, error: message })
      state.errorCount += 1
      if (state.errors.length < MAX_FILES) state.errors.push({ path: rel, error: message })
      logError(`文件读取失败: ${rel}（${message}）`)
    }
  }

  return {
    counters,
    fileEntries,
    skipped: [...state.skipped],
    skippedCount: state.skippedCount,
    errors: state.errors,
    errorCount: state.errorCount,
    truncated: state.truncated,
    omitted: [...state.omitted],
    omittedCount: state.omittedCount,
  }
}

// ── 风格距离对照 ───────────────────────────────────────────────────

/** 参与对照的数值维度（路径 → 中文标签）；bigram/词表类为定性维度不参与数值对照 */
const COMPARE_METRICS = [
  ['sentence.avgLen', '句均字数'],
  ['sentence.shortRatio', '短句占比%'],
  ['sentence.longRatio', '长句占比%'],
  ['paragraph.avgLen', '段均字数'],
  ['paragraph.avgSentences', '段均句数'],
  ['paragraph.singleSentenceRatio', '单句成段占比%'],
  ['dialogue.charRatio', '对话字数占比%'],
  ['dialogue.paraRatio', '对话段占比%'],
  ['dialogue.avgRunLen', '连续对话轮次均值'],
  ['punctuation.commaPer100', '逗号密度/百字'],
  ['punctuation.periodPer100', '句号密度/百字'],
  ['punctuation.exclaimPer1k', '叹号密度/千字'],
  ['punctuation.questionPer1k', '问号密度/千字'],
  ['punctuation.ellipsisPer1k', '省略号密度/千字'],
  ['punctuation.dashPer1k', '破折号密度/千字'],
  ['diction.adverbPer10k', '副词密度/万字'],
  ['diction.idiomPer10k', '成语密度/万字'],
  ['narration.descriptiveRatio', '描写句占比%'],
  ['narration.innerRatio', '心理独白句占比%'],
]

function pickMetric(metrics, path) {
  return path.split('.').reduce((obj, key) => (obj === null || obj === undefined ? undefined : obj[key]), metrics)
}

function buildDeviation(targetMetrics, referenceMetrics) {
  return COMPARE_METRICS.map(([path, label]) => {
    const t = pickMetric(targetMetrics, path) ?? 0
    const r = pickMetric(referenceMetrics, path) ?? 0
    const base = Math.max(Math.abs(r), 0.01)
    const rawDeviationPercent = (Math.abs(t - r) / base) * 100
    const deviationPercent = round(rawDeviationPercent, 1)
    return {
      metric: path,
      label,
      target: t,
      reference: r,
      deviationPercent,
      threshold: DEVIATION_THRESHOLD_PERCENT,
      // 阈值按未舍入的原始偏差判定：先舍入再比较会把 30.04% 判成未超、或 29.96% 判成超阈值
      exceeded: rawDeviationPercent > DEVIATION_THRESHOLD_PERCENT,
    }
  })
}

// ── 主流程 ─────────────────────────────────────────────────────────

const cwd = processRoot()
const argv = process.argv.slice(2)
const compareIdx = argv.indexOf('--compare')
const targetArgs = compareIdx === -1 ? argv : argv.slice(0, compareIdx)
const referenceArgs = compareIdx === -1 ? [] : argv.slice(compareIdx + 1)

if (targetArgs.length === 0 || (compareIdx !== -1 && referenceArgs.length === 0)) {
  logError('用法：style-fingerprint.mjs <文件或目录>... [--compare <文件或目录>...]')
  process.exit(2)
}

const target = fingerprintTargets(targetArgs, cwd)

if (compareIdx === -1) {
  // 输出预算：宿主 run_skill_script 按 maxOutputBytes 截断 stdout，截断后的半截 JSON 无法解析。
  // 逐文件条目计入预算，超出即停并标 truncated（aggregate 仍按已计入条目给出）
  const output = {
    note: '文风指纹为定量画像：拆书报告的定量特征小节以本输出为准；bigram 高频词为启发式近似分词，供定性解读；truncated=true 表示文件预算或输出预算已满——aggregate 始终覆盖全部成功读取的文件，omitted 中的路径未进入 aggregate，仅 targets 明细因输出预算被裁减时不影响 aggregate',
    targets: [],
    ...(target.skipped.length > 0 ? { skipped: target.skipped } : {}),
    ...(target.skippedCount > target.skipped.length ? { skippedFileCount: target.skippedCount } : {}),
    ...(target.errors.length > 0 ? { errors: target.errors } : {}),
    truncated: target.truncated,
    ...(target.truncated ? { omitted: target.omitted, omittedFileCount: target.omittedCount } : {}),
    ...(target.fileEntries.length > 1 || targetArgs.length > 1 || target.skipped.length > 0 || target.errors.length > 0 || target.truncated ? { aggregate: deriveMetrics(target.counters) } : {}),
  }
  let used = Buffer.byteLength(serialize({ ...output, targets: [] }), 'utf8')
  for (const entry of target.fileEntries) {
    const size = Buffer.byteLength(serialize(entry), 'utf8') + 8
    if (used + size > MAX_OUTPUT_BYTES) { output.truncated = true; break }
    used += size
    output.targets.push(entry)
  }
  if (output.truncated) output.note += `（输出预算 ${MAX_OUTPUT_BYTES} 字节已触顶，文件明细不完整，请分批重跑）`
  emitWithinBudget(output, (payload) => {
    if (payload.targets.length === 0) return false
    payload.targets.pop()
    if (!payload.note.includes('输出预算')) {
      payload.note += `（输出预算 ${MAX_OUTPUT_BYTES} 字节已触顶，文件明细不完整，请分批重跑）`
    }
    payload.truncated = true
    return true
  })
} else {
  const reference = fingerprintTargets(referenceArgs, cwd)
  const deviation = buildDeviation(deriveMetrics(target.counters), deriveMetrics(reference.counters))
  // 对照两侧同样附 skipped、错误与预算省略：不存在的路径、读取失败、超 20MB 或超预算的文件
  // 均不进入 aggregate/deviation，输出保留它们供模型判断样本覆盖范围。
  // 路径清单同样计入输出预算：两侧各 2000 条路径在 192KB 预算下会被宿主截断成半截 JSON
  const side = (result) => {
    const files = []
    let used = 0
    let detailOmitted = 0
    for (const entry of result.fileEntries) {
      const size = Buffer.byteLength(serialize(entry.path), 'utf8') + 3
      if (used + size > MAX_OUTPUT_BYTES / 2) { detailOmitted += 1; continue }
      used += size
      files.push(entry.path)
    }
    return {
      files,
      aggregate: deriveMetrics(result.counters),
      skipped: result.skipped,
      ...(result.skippedCount > result.skipped.length ? { skippedFileCount: result.skippedCount } : {}),
      errors: result.errors,
      truncated: result.truncated || detailOmitted > 0,
      ...(detailOmitted > 0 ? { detailOmittedFiles: detailOmitted } : {}),
      ...(result.truncated ? { omitted: result.omitted, omittedFileCount: result.omittedCount } : {}),
    }
  }
  const comparison = {
    note: `deviation 为候选信号：相对偏差超过 ${DEVIATION_THRESHOLD_PERCENT}% 的维度标 exceeded=true，可能来自题材差异，结合语境判定后定向修改；两侧 aggregate 覆盖全部成功读取的文件，skipped/errors/omitted 为未参与对照的文件，detailOmittedFiles 表示仅路径明细因输出预算未列出（仍计入 aggregate）`,
    thresholdPercent: DEVIATION_THRESHOLD_PERCENT,
    target: side(target),
    reference: side(reference),
    deviation,
    exceededCount: deviation.filter(d => d.exceeded).length,
  }
  // 两侧路径清单与 deviation 合并后才计预算：按条目数更多的一侧回退，收敛到真实 stdout 上限内
  emitWithinBudget(comparison, (payload) => {
    const sides = [payload.target, payload.reference]
    let longest = sides[0]
    for (const item of sides) if (item.files.length > longest.files.length) longest = item
    if (longest.files.length === 0) return false
    longest.files.pop()
    longest.truncated = true
    return true
  })
}
