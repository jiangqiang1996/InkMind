// 角色卡（.md + YAML front matter）格式：schema、校验、规范化、稳定序列化与关系纯函数。
//
// 单一真源纪律：文件头部的 front matter 是唯一机器区（圆圈内固定键序序列化，保证 diff 稳定），
// 正文完全自由、内容原样保留（行尾统一归一为 LF，见 splitCharacterCardFile）；关系记录（relations）
// 落在卡自身——对称类型由调用方双写两端（同 id），有向类型只写 from 侧。分期锚点只有章号整数一种
// （故事时间的自定义刻度属于 .tl 文件，关系图不引入第二套时间体系）；解析失败一律 fail-closed 并给中文原因。
// 取值真源 constants.characterGraph（工作空间可覆盖），C() 一律在函数内惰性读取（禁止模块顶层消费）。
import YAML from 'yaml'
import { C } from './app-config.js'
import { isRecord } from './record.js'

/** 关系分期锚点：整数 = 章号（≥1）；null = 无锚点 */
type RelationAnchor = number | null

/** 关系分期段：since/until 均可缺省；type 必填；note 为可选备注 */
export interface RelationStage {
  since: RelationAnchor
  until: RelationAnchor
  type: string
  note: string
}

/** 一条关系记录（出边）：to 指向目标角色卡 id；stages 按作者顺序保存 */
export interface CharacterRelation {
  id: string
  to: string
  stages: RelationStage[]
}

/** 角色卡模型（front matter 的规范化形态） */
export interface CharacterCard {
  id: string
  name: string
  /** 性别（自由文本；出厂选项见 constants.characterGraph.genderOptions，目录树按取值着色） */
  gender: string
  aliases: string[]
  role: string
  faction: string
  tags: string[]
  /** 画布坐标（拖拽落点即真源）；null = 尚未落位（由画布初始布局摆放） */
  layout: { x: number; y: number } | null
  relations: CharacterRelation[]
}

/** 文件切分结果：frontmatter 为 null 表示没有受管元数据块；unterminated 表示有 `---` 开头但缺结束标记 */
interface CharacterCardParts {
  frontmatter: string | null
  body: string
  unterminated: boolean
}

/** 读取结论：registered=合法登记；unregistered=无元数据块（纯正文文档）；invalid=元数据块损坏（fail-closed） */
type CharacterCardRead =
  | { state: 'registered'; card: CharacterCard; warnings: string[] }
  | { state: 'unregistered' }
  | { state: 'invalid'; errors: string[] }

/** 错误清单上限：一处损坏不刷屏 */
const MAX_ERRORS = 8
/** 裸写安全字符：以字母/下划线开头、后跟字母数字与少量标点（不含首尾空白与特殊起始符） */
const PLAIN_SAFE_RE = /^[\p{L}_][\p{L}\p{N} _\-.]*$/u
/** YAML 核心 schema 保留字：裸写会被解析成布尔/空值，必须加引号 */
const RESERVED_SCALARS = new Set(['true', 'false', 'null', 'yes', 'no', 'on', 'off', 'none', 'nan', 'inf', 'y', 'n'])
/** front matter 围栏行（允许行尾空白） */
const FENCE = '---'

/** 双引号标量转义（骨架 id/name 写入与序列化共用） */
export function escapeYamlDoubleQuoted(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
}

/** 标量序列化：优先裸写，必要时回退 JSON 双引号转义（JSON 字符串是合法的 YAML 双引号标量） */
function yamlScalar(value: string): string {
  if (value === '') return '""'
  if (value.trim() !== value) return JSON.stringify(value)
  if (PLAIN_SAFE_RE.test(value) && !RESERVED_SCALARS.has(value.toLowerCase())) return value
  return JSON.stringify(value)
}

/** 数值标量（布局坐标/章号）：直写十进制（序列化只接收有限数值） */
function yamlNumber(value: number): string {
  return String(value)
}

/** 切分文件：识别的元数据块必须以 `---` 行开头、`---` 行结尾；无围栏一律按纯正文（unregistered）。
 *  围栏与正文之间允许且忽略一个空行（组装契约：front matter 与正文之间恒为一个空行）。
 *  正文行尾一律归一为 LF（三分支同口径）：CRLF 卡片经画布 CAS 写回时全文行尾统一，
 *  不会出现「围栏分支归一、纯正文分支保 CRLF」的同一文件混合行尾 */
export function splitCharacterCardFile(content: string): CharacterCardParts {
  const text = content.startsWith('﻿') ? content.slice(1) : content
  const normalized = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n')
  const lines = normalized.split('\n')
  if ((lines[0] ?? '').trimEnd() !== FENCE) return { frontmatter: null, body: normalized, unterminated: false }
  for (let i = 1; i < lines.length; i++) {
    if (lines[i].trimEnd() === FENCE) {
      const bodyLines = lines.slice(i + 1)
      if (bodyLines.length > 0 && bodyLines[0] === '') bodyLines.shift()
      return {
        frontmatter: lines.slice(1, i).join('\n'),
        body: bodyLines.join('\n'),
        unterminated: false,
      }
    }
  }
  return { frontmatter: null, body: normalized, unterminated: true }
}

/** 未登记/新建卡的默认形态：id 与 name 取文件名主体 */
export function defaultCharacterCard(stem: string): CharacterCard {
  const name = stem.trim() === '' ? stem : stem.trim()
  return { id: name, name, gender: '', aliases: [], role: '', faction: '', tags: [], layout: null, relations: [] }
}

/** 正文摘要（节点卡一行）：首个非空行，去 Markdown 标题前缀、压缩空白、超长截断；
 *  长度上限真源 constants.characterGraph.bodyDigestLength。正文解析层不读，这里只做展示取样 */
export function bodyDigestOf(body: string): string {
  const limit = C().characterGraph.bodyDigestLength
  for (const rawLine of body.replace(/\r\n/g, '\n').split('\n')) {
    const line = rawLine.trim().replace(/^#{1,6}\s+/, '').replace(/\s+/g, ' ')
    if (line === '') continue
    return line.length > limit ? `${line.slice(0, limit)}…` : line
  }
  return ''
}

/** 锚点规范化：整数（章号 ≥1）合法；空串 = 无锚点；其余返回 undefined（非法） */
export function normalizeAnchor(value: unknown): RelationAnchor | undefined {
  if (value === null || value === undefined) return null
  if (typeof value === 'number') {
    // 必须安全整数：超界数序列化成 YAML 后被读回字符串，下次加载即失败
    return Number.isSafeInteger(value) && value >= 1 ? value : undefined
  }
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (trimmed === '') return null
    if (!/^\d+$/.test(trimmed)) return undefined
    const numeric = Number(trimmed)
    return Number.isSafeInteger(numeric) && numeric >= 1 ? numeric : undefined
  }
  return undefined
}

function scalarToString(value: unknown): string | null {
  if (typeof value === 'string') return value
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return null
}

/** 字符串数组字段（aliases/tags）：非法条目按错误处理；超上限截断并告警 */
function readStringList(value: unknown, label: string, limit: number, errors: string[], warnings: string[]): string[] | null {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value)) {
    errors.push(`${label} 必须是数组`)
    return null
  }
  const list: string[] = []
  for (const item of value) {
    const scalar = scalarToString(item)
    if (scalar === null) {
      errors.push(`${label} 含非文本条目`)
      return null
    }
    list.push(scalar)
  }
  if (list.length > limit) {
    warnings.push(`${label} 超过 ${limit} 条，已截断`)
    return list.slice(0, limit)
  }
  return list
}

/** 解析磁盘内容：无元数据块 = unregistered；有则校验并规范化，任一结构错误 = invalid（≤8 条中文原因） */
export function readCharacterCard(content: string, stem: string): CharacterCardRead {
  const parts = splitCharacterCardFile(content)
  if (parts.unterminated) return { state: 'invalid', errors: ['元数据块缺少结束标记 ---'] }
  if (parts.frontmatter === null) return { state: 'unregistered' }
  const limits = C().characterGraph
  let parsed: unknown
  try {
    parsed = YAML.parse(parts.frontmatter)
  } catch (error) {
    const message = error instanceof Error ? error.message.split('\n')[0] : String(error)
    return { state: 'invalid', errors: [`元数据块 YAML 语法错误：${message}`] }
  }
  const errors: string[] = []
  const warnings: string[] = []
  let source: Record<string, unknown> = {}
  if (parsed === null || parsed === undefined) {
    warnings.push('元数据块为空，已按文件名推定 id 与 name')
  } else if (isRecord(parsed)) {
    source = parsed
  } else {
    return { state: 'invalid', errors: ['元数据块根必须是映射（key: value 列表）'] }
  }

  const card = defaultCharacterCard(stem)
  const rawId = source.id
  if (rawId === undefined || rawId === null || rawId === '') {
    warnings.push('id 缺失，已按文件名推定')
  } else {
    const id = scalarToString(rawId)
    if (id === null || id.trim() === '') errors.push('id 必须是文本')
    else if (id.length > limits.maxIdLength) errors.push(`id 超过 ${limits.maxIdLength} 字符上限`)
    else card.id = id
  }
  const rawName = source.name
  if (rawName !== undefined && rawName !== null && rawName !== '') {
    const name = scalarToString(rawName)
    if (name === null || name.trim() === '') errors.push('name 必须是文本')
    else if (name.length > limits.maxNameLength) errors.push(`name 超过 ${limits.maxNameLength} 字符上限`)
    else card.name = name
  }
  const aliases = readStringList(source.aliases, 'aliases', limits.maxAliases, errors, warnings)
  if (aliases !== null) card.aliases = aliases
  if (source.gender !== undefined && source.gender !== null) {
    const gender = scalarToString(source.gender)
    const trimmed = gender === null ? null : gender.trim()
    if (trimmed === null) errors.push('gender 必须是文本')
    else if (trimmed.length > limits.maxGenderLength) errors.push(`gender 超过 ${limits.maxGenderLength} 字符上限`)
    else card.gender = trimmed
  }
  const role = source.role === undefined || source.role === null ? '' : scalarToString(source.role)
  if (role === null) errors.push('role 必须是文本')
  else card.role = role
  const faction = source.faction === undefined || source.faction === null ? '' : scalarToString(source.faction)
  if (faction === null) errors.push('faction 必须是文本')
  else card.faction = faction
  const tags = readStringList(source.tags, 'tags', limits.maxTags, errors, warnings)
  if (tags !== null) card.tags = tags
  if (source.layout !== undefined && source.layout !== null) {
    if (!isRecord(source.layout) || typeof source.layout.x !== 'number' || typeof source.layout.y !== 'number'
      || !Number.isFinite(source.layout.x) || !Number.isFinite(source.layout.y)) {
      errors.push('layout 必须是 { x: 数字, y: 数字 }')
    } else {
      card.layout = { x: source.layout.x, y: source.layout.y }
    }
  }
  const rawRelations = source.relations
  if (rawRelations !== undefined && rawRelations !== null) {
    if (!Array.isArray(rawRelations)) {
      errors.push('relations 必须是数组')
    } else {
      const relations: CharacterRelation[] = []
      for (let index = 0; index < rawRelations.length; index++) {
        const relation = readRelation(rawRelations[index], index, errors, warnings)
        if (relation !== null) relations.push(relation)
      }
      if (relations.length > limits.maxRelationsPerCard) {
        warnings.push(`relations 超过 ${limits.maxRelationsPerCard} 条，已截断`)
        card.relations = relations.slice(0, limits.maxRelationsPerCard)
      } else {
        card.relations = relations
      }
    }
  }

  if (errors.length > 0) return { state: 'invalid', errors: errors.slice(0, MAX_ERRORS) }
  return { state: 'registered', card, warnings }
}

/**
 * 轻量性别取样（目录树色点用）：只切出 front matter 并取 gender 标量，不做整卡校验与关系解析。
 * 展示层口径：任何解析失败一律返回空串——坏卡拉不出色点，但绝不能让整棵树读取失败。
 */
export function readCharacterCardGender(content: string): string {
  const parts = splitCharacterCardFile(content)
  if (parts.frontmatter === null) return ''
  let parsed: unknown
  try {
    parsed = YAML.parse(parts.frontmatter)
  } catch {
    return ''
  }
  if (!isRecord(parsed)) return ''
  const gender = scalarToString(parsed.gender)
  if (gender === null) return ''
  const trimmed = gender.trim()
  const limit = C().characterGraph.maxGenderLength
  return trimmed.length > limit ? trimmed.slice(0, limit) : trimmed
}

/** 单条关系记录解析：to 必填、stages 可缺省为空数组；结构错误进 errors */
function readRelation(value: unknown, index: number, errors: string[], warnings: string[]): CharacterRelation | null {
  const limits = C().characterGraph
  const label = `relations[${index + 1}]`
  if (!isRecord(value)) {
    errors.push(`${label} 必须是映射`)
    return null
  }
  const to = value.to === undefined || value.to === null ? null : scalarToString(value.to)
  if (to === null || to.trim() === '') {
    errors.push(`${label} 缺少目标 to`)
    return null
  }
  let id = ''
  if (value.id !== undefined && value.id !== null && value.id !== '') {
    const parsedId = scalarToString(value.id)
    if (parsedId === null || parsedId.trim() === '') {
      errors.push(`${label} id 必须是文本`)
      return null
    }
    if (parsedId.length > limits.maxIdLength) {
      errors.push(`${label} id 超过 ${limits.maxIdLength} 字符上限`)
      return null
    }
    id = parsedId
  } else {
    id = `e-${index + 1}-${to}`
  }
  const stages: RelationStage[] = []
  if (value.stages !== undefined && value.stages !== null) {
    if (!Array.isArray(value.stages)) {
      errors.push(`${label} stages 必须是数组`)
      return null
    }
    for (let stageIndex = 0; stageIndex < value.stages.length; stageIndex++) {
      const stage = readStage(value.stages[stageIndex], `${label}.stages[${stageIndex + 1}]`, errors, warnings)
      if (stage !== null) stages.push(stage)
    }
  }
  if (stages.length > limits.maxStagesPerRelation) {
    warnings.push(`${label}.stages 超过 ${limits.maxStagesPerRelation} 段，已截断`)
    stages.length = limits.maxStagesPerRelation
  }
  return { id, to, stages }
}

/** 单个分期段解析：type 必填；since/until 缺省为 null；note 超长截断告警 */
function readStage(value: unknown, label: string, errors: string[], warnings: string[]): RelationStage | null {
  const limits = C().characterGraph
  if (!isRecord(value)) {
    errors.push(`${label} 必须是映射`)
    return null
  }
  const type = value.type === undefined || value.type === null ? null : scalarToString(value.type)
  if (type === null || type.trim() === '') {
    errors.push(`${label} 缺少类型 type`)
    return null
  }
  const since = normalizeAnchor(value.since)
  if (since === undefined) {
    errors.push(`${label} since 值无效（章号整数）`)
    return null
  }
  const until = normalizeAnchor(value.until)
  if (until === undefined) {
    errors.push(`${label} until 值无效（章号整数）`)
    return null
  }
  let note = value.note === undefined || value.note === null ? '' : scalarToString(value.note)
  if (note === null) {
    errors.push(`${label} note 必须是文本`)
    return null
  }
  if (note.length > limits.maxNoteLength) {
    warnings.push(`${label} note 超过 ${limits.maxNoteLength} 字符上限，已截断`)
    note = note.slice(0, limits.maxNoteLength)
  }
  return { since, until, type, note }
}

/** front matter 固定键序序列化（空字段省略；键序 id → name → gender → aliases → role → faction → tags → layout → relations） */
export function serializeCharacterCardFrontMatter(card: CharacterCard): string {
  const lines: string[] = [FENCE]
  lines.push(`id: ${yamlScalar(card.id)}`)
  lines.push(`name: ${yamlScalar(card.name)}`)
  if (card.gender !== '') lines.push(`gender: ${yamlScalar(card.gender)}`)
  if (card.aliases.length > 0) lines.push(`aliases: [${card.aliases.map(yamlScalar).join(', ')}]`)
  if (card.role !== '') lines.push(`role: ${yamlScalar(card.role)}`)
  if (card.faction !== '') lines.push(`faction: ${yamlScalar(card.faction)}`)
  if (card.tags.length > 0) lines.push(`tags: [${card.tags.map(yamlScalar).join(', ')}]`)
  if (card.layout !== null) lines.push(`layout: { x: ${yamlNumber(card.layout.x)}, y: ${yamlNumber(card.layout.y)} }`)
  if (card.relations.length > 0) {
    lines.push('relations:')
    for (const relation of card.relations) {
      lines.push(`  - id: ${yamlScalar(relation.id)}`)
      lines.push(`    to: ${yamlScalar(relation.to)}`)
      if (relation.stages.length > 0) {
        lines.push('    stages:')
        for (const stage of relation.stages) {
          let head = '      - '
          if (stage.since !== null) {
            lines.push(`${head}since: ${String(stage.since)}`)
            head = '        '
          }
          if (stage.until !== null) {
            lines.push(`${head}until: ${String(stage.until)}`)
            head = '        '
          }
          lines.push(`${head}type: ${yamlScalar(stage.type)}`)
          if (stage.note !== '') lines.push(`        note: ${yamlScalar(stage.note)}`)
        }
      }
    }
  }
  lines.push(FENCE)
  return lines.join('\n') + '\n'
}

/** 组装整份文件：front matter 与正文之间恒为一个空行；正文原样保留 */
export function composeCharacterCardFile(card: CharacterCard, body: string): string {
  return `${serializeCharacterCardFrontMatter(card)}\n${body}`
}

/** 新增或替换一条关系（按 id 命中替换，保留原顺序） */
export function upsertCharacterRelation(card: CharacterCard, relation: CharacterRelation): void {
  const index = card.relations.findIndex(item => item.id === relation.id)
  if (index >= 0) card.relations[index] = relation
  else card.relations.push(relation)
}

/** 写入画布坐标 */
export function setCharacterCardLayout(card: CharacterCard, layout: { x: number; y: number } | null): void {
  card.layout = layout
}

/** 改名（仅更新窗口字段，id 不变） */
export function renameCharacterCard(card: CharacterCard, name: string): void {
  const trimmed = name.trim()
  if (trimmed !== '') card.name = trimmed
}

/** 档案字段补丁（别名/性别/定位/阵营/标签） */
export function updateCharacterCardProfile(card: CharacterCard, patch: {
  aliases?: string[]
  gender?: string
  role?: string
  faction?: string
  tags?: string[]
}): void {
  if (patch.aliases) card.aliases = [...patch.aliases]
  if (patch.gender !== undefined) card.gender = patch.gender
  if (patch.role !== undefined) card.role = patch.role
  if (patch.faction !== undefined) card.faction = patch.faction
  if (patch.tags) card.tags = [...patch.tags]
}

/** 关系 id 生成（画布建边用；注入 random 供测试确定性） */
export function createRelationId(random: () => number = Math.random): string {
  const value = Math.floor(random() * 0x100000000)
  return `e-${value.toString(36).padStart(6, '0')}`
}

/** 关系类型是否对称类型（对称双写两端、有向只写 from 侧；词典真源 constants.characterGraph.relationTypes） */
export function isSymmetricRelationType(type: string): boolean {
  return C().characterGraph.relationTypes[type] === true
}

/** 关系类型词典名列表（新建关系选择器与画布配色序号共用：序号 = 词典顺序，越界回绕） */
export function relationTypeNames(): string[] {
  return Object.keys(C().characterGraph.relationTypes)
}

/**
 * 分期求值：返回游标章号所在阶段的下标（无匹配返回 -1）。
 * - since 含、until 含（since=1、until=10 表示第 1 章到第 10 章都生效）；
 * - since 为 null 表示起点未知（从开头生效）、until 为 null 表示无终点；
 * - 同起点取靠后的段（后写的覆盖先写的）；非数值锚点按无锚点退化处理（模型外构造的防御）。
 */
export function stageAt(relation: CharacterRelation, chapter: number | null): number {
  if (chapter === null) return -1
  let bestIndex = -1
  let bestStart = -1
  for (let index = 0; index < relation.stages.length; index++) {
    const stage = relation.stages[index]
    const since = typeof stage.since === 'number' ? stage.since : null
    const until = typeof stage.until === 'number' ? stage.until : null
    if (since !== null && since > chapter) continue
    if (until !== null && chapter > until) continue
    const start = since ?? -1
    if (bestIndex === -1 || start >= bestStart) {
      bestIndex = index
      bestStart = start
    }
  }
  return bestIndex
}
