/**
 * name-check.mjs — 角色卡人名禁用表自查脚本（技能包自带，无外部依赖）
 *
 * 由 InkMind run_skill_script 工具以 Electron 内置 Node 运行时执行。
 * 用法：node name-check.mjs [角色设计目录]（缺省 设计/角色设计，
 *       路径相对小说工作空间根或绝对路径；绝对路径须位于进程 cwd 允许根内）
 * 输出：stdout 一段 JSON —— { note, characterDir, banned, scanned, clean, violations }。
 *
 * 扫描面只有一处：**角色卡本身的名字**。逐份 `.md` 取三类名字——
 * 文件名（去 .md）、front matter 的 `name`、front matter 的 `aliases`。
 * 正文、章纲、总纲、世界观、台账一律不读：禁用表只约束人名，正文里写「知」「清」不受影响。
 *
 * 判定口径只按字面（不做同音、换偏旁、拆字判定）：
 * - 名字任一单字命中 BANNED_CHARS → 含禁用字；
 * - 名字整名命中 BANNED_NAMES → 命中禁用全名。
 * 只报告不改写：命中项与位置交模型和作者判断，替不替名、替什么名由作者定。
 *
 * 退出码：扫描完成即 0（有命中也是 0——命中是候选结论，不是工具失败）；路径非法/不可读为 2。
 */

import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs'
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const SCRIPT_NAME = 'name-check.mjs'
const PROCESS_CWD = process.cwd()
let processRootCache

/** 角色设计目录（相对小说工作空间根） */
const CHARACTER_DIR = '设计/角色设计'
/** 单份角色卡读取上限：异常大文件直接跳过，不把无界内容读进内存 */
const MAX_CARD_BYTES = 1024 * 1024
/** 单次扫描的卡片数量上限：病态目录下仍保持输出有界 */
const MAX_CARDS = 2000
/** 命中清单回显上限：总数单独计数，绝不刷屏 */
const MAX_VIOLATIONS = 200

/** 禁用字（24 个）：角色名（姓、名、别名）任一单字命中即不可用 */
export const BANNED_CHARS = [
  '知', '清', '晚', '砚', '景', '叙', '珩', '禾', '昭', '云', '建', '文',
  '国', '华', '芳', '丽', '晓', '秀', '玉', '红', '玥', '璟', '翀', '砼',
]

/** 禁用全名（61 个）：整名命中即不可用（女频高频 30 + 男频高频 31） */
export const BANNED_NAMES = [
  '苏晚', '林知夏', '沈清辞', '温阮', '许念安', '夏栀', '顾晚晴', '云舒然', '江若瑶', '陆星眠',
  '宋知予', '季舒瑶', '苏清鸢', '楚晚宁', '白汐', '阮星晚', '叶知微', '慕柠', '唐念希', '苏念禾',
  '秦舒然', '温知予', '姜晚', '苏沐禾', '洛清妤', '苏念', '沈清欢', '林婉儿', '慕容雪', '白浅',
  '叶辰', '林轩', '楚枫', '萧炎', '苏宇', '陈枫', '顾沉渊', '陆知珩', '沈辞', '傅斯年',
  '江逾白', '谢景行', '厉承勋', '时砚', '苏慕言', '裴聿辞', '顾星辞', '陆则衍', '沈知寒', '萧烬',
  '温景然', '秦屿', '傅景深', '江叙白', '贺寻', '楚砚辞', '顾晏辰', '谢临渊', '宋时衍', '陆屿川',
  '墨渊',
]

const BANNED_CHAR_SET = new Set(BANNED_CHARS)
const BANNED_NAME_SET = new Set(BANNED_NAMES)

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

/** 逐段拒绝符号链接 / junction：允许根内也不跟着跳转（防借道逃出允许根） */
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

// ── front matter 名字提取（只取 name / aliases，正文一概不解析）──

/** 剥去 YAML 标量的成对引号（双引号内做转义还原，单引号内做 '' 还原） */
function unquoteScalar(raw) {
  const text = raw.trim()
  if (text.length >= 2 && text.startsWith('"') && text.endsWith('"')) {
    return text.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\')
  }
  if (text.length >= 2 && text.startsWith("'") && text.endsWith("'")) {
    return text.slice(1, -1).replace(/''/g, "'")
  }
  return text
}

/** 取文件头部的受管元数据块；没有 `---` 围栏或未闭合一律返回 null（按未登记卡处理） */
function splitFrontMatter(text) {
  const lines = text.replace(/\r\n/g, '\n').split('\n')
  if (lines[0]?.trim() !== '---') return null
  for (let index = 1; index < lines.length; index++) {
    if (lines[index].trim() === '---') return lines.slice(1, index)
  }
  return null
}

/** 从元数据块取 name 与 aliases（aliases 支持行内 [a, b] 与块列表 `- a` 两种写法） */
function cardNamesFromFrontMatter(lines) {
  let name = ''
  const aliases = []
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]
    const nameMatch = line.match(/^name:\s*(.*)$/)
    if (nameMatch) {
      name = unquoteScalar(nameMatch[1])
      continue
    }
    const aliasMatch = line.match(/^aliases:\s*(.*)$/)
    if (!aliasMatch) continue
    const rest = aliasMatch[1].trim()
    if (rest.startsWith('[')) {
      for (const item of rest.replace(/^\[/, '').replace(/\]\s*$/, '').split(',')) {
        const value = unquoteScalar(item)
        if (value !== '') aliases.push(value)
      }
      continue
    }
    for (let next = index + 1; next < lines.length; next++) {
      const itemMatch = lines[next].match(/^\s*-\s+(.*)$/)
      if (!itemMatch) break
      const value = unquoteScalar(itemMatch[1])
      if (value !== '') aliases.push(value)
      index = next
    }
  }
  return { name, aliases }
}

/** 按字面判定一个名字：返回命中的禁用字清单与是否命中禁用全名 */
export function judgeName(name) {
  const chars = []
  for (const char of name) {
    if (BANNED_CHAR_SET.has(char) && !chars.includes(char)) chars.push(char)
  }
  return { bannedChars: chars, bannedName: BANNED_NAME_SET.has(name) }
}

/** 递归收集角色设计目录下的 `.md` 角色卡（跳过隐藏目录与符号链接条目） */
function collectCards(dir, root, state) {
  let checkedDir
  try {
    checkedDir = safeExistingPath(dir, root, '角色设计目录', 'dir')
  } catch (error) {
    state.errors.push({ dir: pathSummary(dir), error: errorMessage(error) })
    return
  }
  if (state.visited.has(checkedDir.real)) return
  state.visited.add(checkedDir.real)

  let entries
  try {
    entries = readdirSync(checkedDir.path, { withFileTypes: true })
  } catch (error) {
    state.errors.push({ dir: pathSummary(checkedDir.path), error: errorMessage(error) })
    return
  }
  for (const entry of entries) {
    const full = join(checkedDir.path, entry.name)
    let info
    try {
      info = lstatSync(full)
    } catch (error) {
      state.errors.push({ dir: pathSummary(full), error: errorMessage(error) })
      continue
    }
    if (info.isSymbolicLink()) {
      state.skipped.push({ file: pathSummary(full), reason: '符号链接或 junction 条目' })
      continue
    }
    if (info.isDirectory()) {
      if (!entry.name.startsWith('.')) collectCards(full, root, state)
      continue
    }
    if (!info.isFile() || !entry.name.toLowerCase().endsWith('.md')) continue
    if (info.size > MAX_CARD_BYTES) {
      state.skipped.push({ file: pathSummary(full), reason: `超过单卡上限 ${MAX_CARD_BYTES} 字节` })
      continue
    }
    if (state.cards.length >= MAX_CARDS) {
      state.skipped.push({ file: pathSummary(full), reason: `超过单次扫描上限 ${MAX_CARDS} 份` })
      continue
    }
    state.cards.push(full)
  }
}

/** 校验一份卡：返回该卡的命中清单（无命中返回空数组） */
function checkCard(file) {
  const stem = basename(file).replace(/\.md$/i, '')
  const entries = [{ field: '文件名', name: stem }]
  let text = ''
  try {
    text = readFileSync(file, 'utf-8')
  } catch (error) {
    return [{ file: pathSummary(file), field: '文件', name: '', reasons: [`读取失败：${errorMessage(error)}`] }]
  }
  const frontMatter = splitFrontMatter(text)
  if (frontMatter) {
    const { name, aliases } = cardNamesFromFrontMatter(frontMatter)
    if (name !== '') entries.push({ field: 'name', name })
    aliases.forEach((alias, index) => entries.push({ field: `aliases[${index}]`, name: alias }))
  }

  const violations = []
  for (const entry of entries) {
    if (entry.name === '') continue
    const { bannedChars, bannedName } = judgeName(entry.name)
    if (bannedChars.length === 0 && !bannedName) continue
    const reasons = []
    if (bannedChars.length > 0) reasons.push(`含禁用字${bannedChars.map(char => `「${char}」`).join('')}`)
    if (bannedName) reasons.push('命中禁用全名')
    violations.push({ file: pathSummary(file), field: entry.field, name: entry.name, reasons })
  }
  return violations
}

const serialize = (value) => JSON.stringify(value, null, 2)

function main() {
  const root = processRoot()
  const rawInput = process.argv[2] ?? CHARACTER_DIR
  const lexical = resolve(root, rawInput)
  const failPath = (message) => {
    logError(message)
    process.stdout.write(`${serialize({
      note: message,
      characterDir: pathSummary(rawInput),
      banned: { chars: BANNED_CHARS.length, names: BANNED_NAMES.length },
      scanned: 0,
      clean: 0,
      violations: [],
    })}\n`)
    process.exit(2)
  }

  let dir
  try {
    if (!isWithin(root, lexical)) throw new Error(`越出允许根: ${pathSummary(lexical)}`)
    assertNoLinkComponents(lexical, root, '角色设计目录')
    // 目录缺省是新书正常态：先判存在，再走 lstat/realpath 校验（否则「不存在」会被当成路径非法）
    if (!existsSync(lexical)) {
      process.stdout.write(`${serialize({
        note: '角色设计目录不存在：新书属正常状态，首次建角色卡时按 SKILL.md 创建，无需处理',
        characterDir: relative(root, lexical).split(sep).join('/') || '.',
        banned: { chars: BANNED_CHARS.length, names: BANNED_NAMES.length },
        scanned: 0,
        clean: 0,
        violations: [],
      })}\n`)
      return
    }
    dir = safeExistingPath(lexical, root, '角色设计目录', 'dir').path
  } catch (error) {
    failPath(`角色设计目录路径非法：${errorMessage(error)}`)
    return
  }

  const state = { cards: [], visited: new Set(), errors: [], skipped: [] }
  collectCards(dir, root, state)

  const all = []
  for (const card of state.cards) all.push(...checkCard(card))
  const violations = all.slice(0, MAX_VIOLATIONS)
  const truncated = all.length - violations.length
  const clean = state.cards.length - new Set(all.map(item => item.file)).size

  const note = all.length === 0
    ? '未发现命中：角色名与别名均未触碰禁用字与禁用全名'
    : '命中项只报告不改写：换不换名、换成什么名由作者决定；要改走 SKILL.md「角色改名命中判断」流程'

  process.stdout.write(`${serialize({
    note,
    characterDir: relative(root, dir).split(sep).join('/') || '.',
    banned: { chars: BANNED_CHARS.length, names: BANNED_NAMES.length },
    scanned: state.cards.length,
    clean,
    violations,
    ...(truncated > 0 ? { omitted: truncated } : {}),
    ...(state.skipped.length > 0 ? { skipped: state.skipped } : {}),
    ...(state.errors.length > 0 ? { errors: state.errors } : {}),
  })}\n`)
}

/** 只在被直接执行时跑 CLI：单测需要 import 常量与判据，不得触发扫描 */
const invokedDirectly = (() => {
  try {
    const entry = process.argv[1]
    if (!entry) return false
    return realpathSync(resolve(entry)) === realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return false
  }
})()

if (invokedDirectly) main()
