// 自定义代理存储（.inkmind/agents/custom-agents.json，工作空间即真源）。
// 用户可自定义注册代理、增删改自己的代理；系统预设（内置 agentLabels 键集）恒不可删除、不可占用其 ID。
// 校验上限全部经 C().customAgent 读取，禁止硬编码；写入串行化防并发 IPC 交错覆盖。
import { join } from 'node:path'
import { readFile } from 'node:fs/promises'
import { readJson, writeJson } from './json-ops.js'
import { readModelsFile } from './models-config.js'
import { createSerialQueue } from './serial-queue.js'
import { assertCanonicalPathWithinRoot } from './workspace-path-guard.js'
import { C, compiledRegex } from '../../shared/app-config.js'
import { normalizeAgentTemperature, temperatureRangeForApi } from '../../shared/model-temperature.js'
import { resolveModelApi } from '../../shared/model-endpoint.js'
import { isBindableToolName } from '../../shared/tool-catalog.js'
import { agentIds, isAgentScope, type AgentScope } from '../../shared/types/agent.js'
import { normalizeWorkDomain, type WorkDomain } from '../../shared/work-kind.js'
import { replacePlaceholder } from '../../shared/text-template.js'
import type { CustomAgentDraft, CustomAgentRecord } from '../../shared/types/plan-features.js'
import { writeLog } from '../logger.js'

/** 作用域非法/缺省时的回退值（normalizeRecord 与 validateDraft 两处共用单一来源） */
const DEFAULT_SCOPE: AgentScope = 'novel'

/** 写侧严格读取与草稿校验的产出：scope 恒已归一为具体作用域（记录类型里它是可选字段） */
type StoredCustomAgentRecord = CustomAgentRecord & { scope: AgentScope; domain: WorkDomain }

function normalizeDomain(value: unknown, scope: AgentScope): WorkDomain {
  return normalizeWorkDomain(value) ?? (scope === 'list' ? 'global' : 'novel')
}


/** custom-agents.json 文件结构（工作空间 .inkmind/agents/ 下） */
interface CustomAgentsFile {
  agents?: unknown
}

/** 自定义代理注册文件路径（键名真源 paths.customAgentsFile） */
export function customAgentsPath(inkmindDir: string): string {
  return join(inkmindDir, C().paths.agentDir, C().paths.customAgentsFile)
}

function messages(): CustomAgentMessages {
  return C().customAgent.messages as unknown as CustomAgentMessages
}
/** customAgent.messages 的具名视图（Record<string,string> 的类型收窄，键缺失时由配置真源保证） */
interface CustomAgentMessages {
  invalidId: string
  duplicateId: string
  invalidName: string
  invalidInstructions: string
  invalidTemperature: string
  tooMany: string
  notFound: string
  invalidInput: string
  saved: string
  deleted: string
  builtinDeleteRejected: string
}

// 写串行化队列：save/delete 均为读-改-写整文件，并发 IPC 会互相覆盖丢写入
// （共享小件见 fs/serial-queue；rejection 语义原样交还调用方）
const withWriteLock = createSerialQueue().run

function idPattern(): RegExp {
  return compiledRegex(C().customAgent.idPattern)
}

function strings(value: unknown, max: number): string[] {
  if (!Array.isArray(value)) return []
  const out: string[] = []
  for (const item of value) {
    if (typeof item !== 'string') continue
    const trimmed = item.trim()
    if (trimmed && !out.includes(trimmed)) out.push(trimmed)
    if (out.length >= max) break
  }
  return out
}

/** 宽容读取自定义代理清单：文件缺失/损坏按空处理（读取侧不抛，写入侧才校验）。
 *  逐条归一为合法 CustomAgentRecord，畸形条目跳过——手工改坏的单条不得让整份清单失效。 */
export async function listCustomAgents(inkmindDir: string): Promise<CustomAgentRecord[]> {
  const filePath = customAgentsPath(inkmindDir)
  assertCanonicalPathWithinRoot(inkmindDir, filePath, { allowMissing: true, blockConfig: false })
  const file = await readJson<CustomAgentsFile | null>(filePath, null)
  const rows = file && typeof file === 'object' && !Array.isArray(file) && Array.isArray(file.agents)
    ? file.agents
    : []
  const out: CustomAgentRecord[] = []
  const seen = new Set<string>()
  for (const row of rows) {
    const record = normalizeRecord(row)
    if (!record || seen.has(record.id)) {
      // 该文件是用户可手工编辑的真源：条目凭空消失必须留日志线索。
      // 内置 ID 撞名已在 normalizeRecord 单点拒绝，此处只剩「畸形 / 重复」两种可能。
      // console.warn 经 logger.installConsoleHook 落盘，无需另接日志设施
      const raw: unknown = row
      const rawId = raw && typeof raw === 'object' && 'id' in raw ? raw.id : undefined
      console.warn('[custom-agent] 条目已跳过（畸形/重复）:', typeof rawId === 'string' ? rawId : '(无 id)')
      continue
    }
    seen.add(record.id)
    out.push(record)
  }
  if (out.length > C().customAgent.maxCount) {
    writeLog('warn', 'main', `[custom-agent] 注册表记录数超出上限，已隔离尾部记录: total=${out.length} limit=${C().customAgent.maxCount}`)
    out.splice(C().customAgent.maxCount)
  }
  return out
}

/** 单条记录归一（读取宽容层）：必填字段/ID/长度越界或重复时跳过；可选列表按白名单过滤，
 *  其余缺省字段按注册表契约补齐。写侧另用严格读取，任何畸形记录都拒绝整份覆盖。 */
function normalizeRecord(raw: unknown): CustomAgentRecord | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const r = raw as Record<string, unknown>
  const id = typeof r.id === 'string' ? r.id.trim() : ''
  const name = typeof r.name === 'string' ? r.name.trim() : ''
  const instructions = typeof r.instructions === 'string' ? r.instructions : ''
  const cfg = C().customAgent
  if (!id || id.length > cfg.maxIdLength || !idPattern().test(id) || agentIds().has(id)) return null
  if (!name || name.length > cfg.maxNameLength || !instructions.trim() || Buffer.byteLength(instructions, 'utf-8') > cfg.maxInstructionsBytes) return null
  const model = r.model && typeof r.model === 'object' && !Array.isArray(r.model) ? r.model as { id?: unknown } : {}
  // 采样温度与 model.id 并列（代理级模型调用配置的两个维度），位于记录顶层而非 model 内
  const temperature = normalizeAgentTemperature(r.temperature)
  const tools = strings(r.tools, cfg.maxTools).filter(isBindableToolName)
  const meta = r.metadata && typeof r.metadata === 'object' && !Array.isArray(r.metadata) ? r.metadata as { createdAt?: unknown; updatedAt?: unknown } : {}
  const now = new Date().toISOString()
  const scope: AgentScope = isAgentScope(r.scope) ? r.scope : DEFAULT_SCOPE
  return {
    id,
    name,
    description: typeof r.description === 'string' ? r.description.slice(0, cfg.maxDescriptionLength) : '',
    instructions,
    tools,
    skills: strings(r.skills, cfg.maxSkills),
    model: { id: typeof model.id === 'string' && model.id.trim() ? model.id.trim() : null },
    ...(temperature === undefined ? {} : { temperature }),
    scope,
    domain: normalizeDomain(r.domain, scope),
    metadata: {
      createdAt: typeof meta.createdAt === 'string' ? meta.createdAt : now,
      updatedAt: typeof meta.updatedAt === 'string' ? meta.updatedAt : now,
    },
  }
}

function malformedStoredRecord(message: string): never {
  writeLog('error', 'main', `[custom-agent] 自定义代理注册表损坏：${message}`)
  throw new Error(`自定义代理注册表损坏：${message}`)
}

function storedStringList(value: unknown, field: string, max: number): string[] {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.some(item => typeof item !== 'string')) malformedStoredRecord(`${field} 必须是字符串数组`)
  const values = value as string[]
  if (values.length > max) malformedStoredRecord(`${field} 超出长度上限`)
  return values.map(item => item.trim()).filter(Boolean)
}

/** 写侧严格读取：任一字段畸形都拒绝整份文件的归一化写回。 */
function normalizeStoredRecordStrict(raw: unknown): StoredCustomAgentRecord {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) malformedStoredRecord('记录必须是对象')
  const record = raw as Record<string, unknown>
  const cfg = C().customAgent
  const id = typeof record.id === 'string' ? record.id.trim() : ''
  if (!id || id.length > cfg.maxIdLength || !idPattern().test(id) || agentIds().has(id)) malformedStoredRecord('id 无效或与内置代理冲突')
  const name = typeof record.name === 'string' ? record.name.trim() : ''
  if (!name || name.length > cfg.maxNameLength) malformedStoredRecord('name 无效')
  const instructions = typeof record.instructions === 'string' ? record.instructions : ''
  if (!instructions.trim() || Buffer.byteLength(instructions, 'utf-8') > cfg.maxInstructionsBytes) malformedStoredRecord('instructions 无效')
  if (record.description !== undefined && (typeof record.description !== 'string' || record.description.length > cfg.maxDescriptionLength)) malformedStoredRecord('description 无效')
  const toolValues = storedStringList(record.tools, 'tools', cfg.maxTools)
  if (toolValues.some(tool => !isBindableToolName(tool))) malformedStoredRecord('tools 含非法工具名')
  const skills = storedStringList(record.skills, 'skills', cfg.maxSkills)
  const modelRaw = record.model
  if (modelRaw !== undefined && (!modelRaw || typeof modelRaw !== 'object' || Array.isArray(modelRaw))) malformedStoredRecord('model 必须是对象')
  const model = (modelRaw ?? {}) as Record<string, unknown>
  if (model.id !== undefined && model.id !== null && (typeof model.id !== 'string' || !model.id.trim())) malformedStoredRecord('model.id 无效')
  // 采样温度与 model.id 并列（同属代理级模型调用配置）：非法/越界即整份文件拒写，
  // 不静默剔除——「写侧严格」是 registry 的契约，读侧宽容已经兜过一次
  const temperature = normalizeAgentTemperature(record.temperature)
  if (record.temperature !== undefined && temperature === undefined) malformedStoredRecord('temperature 无效')
  if (record.scope !== undefined && !isAgentScope(record.scope)) malformedStoredRecord('scope 无效')
  if (record.domain !== undefined && normalizeWorkDomain(record.domain) === null) malformedStoredRecord('domain 无效')
  const metadataRaw = record.metadata
  if (metadataRaw !== undefined && (!metadataRaw || typeof metadataRaw !== 'object' || Array.isArray(metadataRaw))) malformedStoredRecord('metadata 必须是对象')
  const metadata = (metadataRaw ?? {}) as Record<string, unknown>
  if (metadata.createdAt !== undefined && typeof metadata.createdAt !== 'string') malformedStoredRecord('metadata.createdAt 无效')
  if (metadata.updatedAt !== undefined && typeof metadata.updatedAt !== 'string') malformedStoredRecord('metadata.updatedAt 无效')
  const now = new Date().toISOString()
  const scope: AgentScope = isAgentScope(record.scope) ? record.scope : DEFAULT_SCOPE
  return {
    id,
    name,
    description: typeof record.description === 'string' ? record.description : '',
    instructions,
    tools: toolValues,
    skills,
    model: { id: typeof model.id === 'string' ? model.id.trim() : null },
    ...(temperature === undefined ? {} : { temperature }),
    scope,
    domain: normalizeDomain(record.domain, scope),
    metadata: {
      createdAt: typeof metadata.createdAt === 'string' ? metadata.createdAt : now,
      updatedAt: typeof metadata.updatedAt === 'string' ? metadata.updatedAt : now,
    },
  }
}

async function readCustomAgentsForWrite(inkmindDir: string): Promise<StoredCustomAgentRecord[]> {
  const filePath = customAgentsPath(inkmindDir)
  assertCanonicalPathWithinRoot(inkmindDir, filePath, { allowMissing: true, blockConfig: false })
  let raw: string
  try {
    raw = await readFile(filePath, 'utf-8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw new Error(`读取自定义代理注册表失败：${(error as Error).message}`, { cause: error })
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    const message = '自定义代理注册表损坏：JSON 解析失败'
    writeLog('error', 'main', `[custom-agent] ${message} path=${filePath}`)
    throw new Error(message, { cause: error })
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || !Array.isArray((parsed as { agents?: unknown }).agents)) {
    malformedStoredRecord('agents 必须是数组')
  }
  const rows = (parsed as { agents: unknown[] }).agents
  const result: StoredCustomAgentRecord[] = []
  const seen = new Set<string>()
  for (const row of rows) {
    const record = normalizeStoredRecordStrict(row)
    if (seen.has(record.id)) malformedStoredRecord(`重复 id=${record.id}`)
    seen.add(record.id)
    result.push(record)
  }
  if (result.length > C().customAgent.maxCount) malformedStoredRecord('代理数量超出上限')
  return result
}

/** 校验保存草稿并归一为完整记录：上限全走 C().customAgent，ID 不得与内置代理或他条自定义冲突。
 *  originalId 存在 = 重命名既有代理（原名必须存在）。联网与 MCP 缺省关闭，仅显式 true 放行。抛中文错误（customAgent.messages）。 */
function validateDraft(existing: readonly CustomAgentRecord[], draft: CustomAgentDraft, originalId?: string): StoredCustomAgentRecord {
  const cfg = C().customAgent
  const msg = messages()
  if (!draft || typeof draft !== 'object') throw new Error(msg.invalidInput)

  const id = typeof draft.id === 'string' ? draft.id.trim() : ''
  if (!id || id.length > cfg.maxIdLength || !idPattern().test(id)) throw new Error(msg.invalidId)
  // 系统预设 ID 恒不可占用；重命名时新 ID 也不得撞内置
  if (agentIds().has(id)) throw new Error(msg.duplicateId)

  const name = typeof draft.name === 'string' ? draft.name.trim() : ''
  if (!name || name.length > cfg.maxNameLength) throw new Error(msg.invalidName)

  const instructions = typeof draft.instructions === 'string' ? draft.instructions : ''
  if (!instructions.trim()) throw new Error(msg.invalidInstructions)
  if (Buffer.byteLength(instructions, 'utf-8') > cfg.maxInstructionsBytes) throw new Error(msg.invalidInstructions)

  const description = typeof draft.description === 'string' ? draft.description.slice(0, cfg.maxDescriptionLength) : ''

  // 重命名：originalId 必须指向一条既有自定义代理
  let prior: CustomAgentRecord | undefined
  if (originalId !== undefined) {
    prior = existing.find(item => item.id === originalId)
    if (!prior) throw new Error(msg.notFound)
    // 改名后 ID 不得与他条（除自身）冲突
    if (id !== originalId && existing.some(item => item.id === id)) throw new Error(msg.duplicateId)
  } else {
    // 新建：ID 唯一 + 数量上限
    if (existing.some(item => item.id === id)) throw new Error(msg.duplicateId)
    if (existing.length >= cfg.maxCount) throw new Error(msg.tooMany)
  }

  const tools = strings(draft.tools, cfg.maxTools).filter(isBindableToolName)
  const skills = strings(draft.skills, cfg.maxSkills)

  const modelId = typeof draft.modelId === 'string' && draft.modelId.trim() ? draft.modelId.trim() : null
  // 采样温度：显式传值才校验（缺省/undefined = 不注入）；越界与非有限数一律中文拒绝落盘
  const rawTemperature = draft.temperature
  const temperature = normalizeAgentTemperature(rawTemperature)
  if (rawTemperature !== undefined && rawTemperature !== null && temperature === undefined) {
    throw new Error(replacePlaceholder(
      replacePlaceholder(msg.invalidTemperature, '{min}', String(C().agents.temperature.min)),
      '{max}', String(C().agents.temperature.max),
    ))
  }
  let domainInput: WorkDomain
  if (draft.domain !== undefined) {
    const normalized = normalizeWorkDomain(draft.domain)
    if (!normalized) throw new Error(msg.invalidInput)
    domainInput = normalized
  } else {
    domainInput = (isAgentScope(draft.scope) && draft.scope === 'list') ? 'global' : 'novel'
  }
  const scopeInput: AgentScope = isAgentScope(draft.scope) ? draft.scope : DEFAULT_SCOPE
  if (domainInput === 'global' && (scopeInput === 'novel' || scopeInput === 'both') && draft.scope !== undefined) {
    throw new Error(msg.invalidInput)
  }
  if (domainInput !== 'global' && scopeInput === 'list' && draft.scope !== undefined) {
    throw new Error(msg.invalidInput)
  }
  const scope: AgentScope = domainInput === 'global' ? 'list' : 'novel'
  const now = new Date().toISOString()
  return {
    id,
    name,
    description,
    instructions,
    tools,
    skills,
    model: { id: modelId },
    ...(temperature === undefined ? {} : { temperature }),
    scope,
    domain: domainInput,
    metadata: { createdAt: prior?.metadata.createdAt ?? now, updatedAt: now },
  }
}

/**
 * 协议级温度上限校验（Anthropic 只接受 ≤1）：按模型引用的生效线协议裁决，
 * 与请求装配同一实现。models.json 读取是宽容解析（缺失/损坏按未知协议 → 全局取值域），
 * 不因供应商配置问题阻断代理保存；消息复用 invalidTemperature 的 {min}/{max} 模板。
 */
async function assertTemperatureWithinApiLimit(inkmindDir: string, modelId: string | null, temperature: number | undefined): Promise<void> {
  if (temperature === undefined || modelId === null) return
  const separator = modelId.indexOf(':')
  if (separator <= 0) return
  const models = await readModelsFile(join(inkmindDir, C().paths.modelsFile))
  const provider = models.providers.find(item => item.id === modelId.slice(0, separator))
  const model = (provider?.models ?? []).find(item => item.id === modelId.slice(separator + 1))
  const api = resolveModelApi(model?.api, provider?.api, C().app.apiTypes)
  const { min, max } = temperatureRangeForApi(api)
  if (temperature <= max) return
  const msg = messages()
  throw new Error(replacePlaceholder(
    replacePlaceholder(msg.invalidTemperature, '{min}', String(min)),
    '{max}', String(max),
  ))
}

/** 保存（新建或重命名更新）自定义代理：校验通过后整份回写。返回落盘记录。
 *  用户代理数据覆盖/销毁必留痕（id/originalId） */
export async function saveCustomAgent(inkmindDir: string, draft: CustomAgentDraft, originalId?: string): Promise<CustomAgentRecord> {
  return withWriteLock(async () => {
    const current = await readCustomAgentsForWrite(inkmindDir)
    const record = validateDraft(current, draft, originalId)
    await assertTemperatureWithinApiLimit(inkmindDir, record.model.id, record.temperature)
    const next = current.filter(item => item.id !== (originalId ?? record.id))
    next.push(record)
    next.sort((a, b) => a.id.localeCompare(b.id))
    const filePath = customAgentsPath(inkmindDir)
    assertCanonicalPathWithinRoot(inkmindDir, filePath, { allowMissing: true, blockConfig: false })
    await writeJson(filePath, { agents: next })
    assertCanonicalPathWithinRoot(inkmindDir, filePath, { kind: 'file', blockConfig: false })
    writeLog('info', 'main', `[custom-agent] 保存自定义代理成功 id=${record.id}${originalId && originalId !== record.id ? `（原 id=${originalId}）` : ''} 总数=${next.length}`)
    return record
  })
}

/** 更新自定义代理的工具绑定（工具权限的唯一落点：运行时只读记录内 tools，
 *  不读工具绑定矩阵）。条目由调用方归一；本函数在写锁内按磁盘现值校验形状、可绑定名、
 *  上限与作用域，避免并发编辑被旧快照覆盖。返回更新后的记录。 */
export async function updateCustomAgentTools(
  inkmindDir: string,
  id: string,
  tools: readonly string[],
): Promise<CustomAgentRecord> {
  const msg = messages()
  const cfg = C().customAgent
  const target = typeof id === 'string' ? id.trim() : ''
  if (!target) throw new Error(msg.invalidId)
  const nextTools: string[] = []
  for (const tool of tools) {
    if (typeof tool !== 'string' || !tool.trim() || !isBindableToolName(tool) || nextTools.includes(tool)) {
      throw new Error(msg.invalidInput)
    }
    nextTools.push(tool)
  }
  if (nextTools.length > cfg.maxTools) throw new Error(msg.invalidInput)
  return withWriteLock(async () => {
    const current = await readCustomAgentsForWrite(inkmindDir)
    const index = current.findIndex(item => item.id === target)
    if (index < 0) throw new Error(msg.notFound)
    const record = current[index]
    const updated: StoredCustomAgentRecord = {
      ...record,
      tools: nextTools,
      metadata: { ...record.metadata, updatedAt: new Date().toISOString() },
    }
    const next = [...current]
    next[index] = updated
    const filePath = customAgentsPath(inkmindDir)
    assertCanonicalPathWithinRoot(inkmindDir, filePath, { allowMissing: true, blockConfig: false })
    await writeJson(filePath, { agents: next })
    assertCanonicalPathWithinRoot(inkmindDir, filePath, { kind: 'file', blockConfig: false })
    writeLog('info', 'main', `[custom-agent] 工具绑定已更新 id=${target} tools=${nextTools.length}`)
    return updated
  })
}

/** 技能卸载/下线时摘除自定义代理记录里的技能引用：写锁内重读，仅命中条目写盘。返回受影响代理数。 */
export async function removeSkillsFromCustomAgents(inkmindDir: string, skillIds: readonly string[]): Promise<number> {
  const removed = new Set(skillIds)
  if (removed.size === 0) return 0
  return withWriteLock(async () => {
    const current = await readCustomAgentsForWrite(inkmindDir)
    const updatedAt = new Date().toISOString()
    let affected = 0
    const next = current.map(record => {
      const kept = record.skills.filter(id => !removed.has(id))
      if (kept.length === record.skills.length) return record
      affected += 1
      return { ...record, skills: kept, metadata: { ...record.metadata, updatedAt } }
    })
    if (affected === 0) return 0
    const filePath = customAgentsPath(inkmindDir)
    assertCanonicalPathWithinRoot(inkmindDir, filePath, { allowMissing: true, blockConfig: false })
    await writeJson(filePath, { agents: next })
    assertCanonicalPathWithinRoot(inkmindDir, filePath, { kind: 'file', blockConfig: false })
    writeLog('info', 'main', `[custom-agent] 已摘除失效技能引用 skills=${[...removed].join(',')} 受影响代理数=${affected}`)
    return affected
  })
}

/** 清空命中条件的自定义代理自选模型引用（model.id → null）：供应商删除 / 模型删除事件共用同一实现。
 *  写锁内重读一次再改，避免用调用方的旧快照覆盖并发编辑（列表与保存之间的用户改动不得被回退）；
 *  无命中不写盘。返回受影响代理数。 */
export async function clearCustomAgentModelRefs(
  inkmindDir: string,
  shouldClear: (modelId: string) => boolean,
): Promise<number> {
  return withWriteLock(async () => {
    const current = await readCustomAgentsForWrite(inkmindDir)
    let cleared = 0
    const updatedAt = new Date().toISOString()
    const next = current.map(record => {
      const modelId = record.model.id
      if (!modelId || !shouldClear(modelId)) return record
      cleared += 1
      return { ...record, model: { ...record.model, id: null }, metadata: { ...record.metadata, updatedAt } }
    })
    if (cleared === 0) return 0
    const filePath = customAgentsPath(inkmindDir)
    assertCanonicalPathWithinRoot(inkmindDir, filePath, { allowMissing: true, blockConfig: false })
    await writeJson(filePath, { agents: next })
    assertCanonicalPathWithinRoot(inkmindDir, filePath, { kind: 'file', blockConfig: false })
    writeLog('info', 'main', `[custom-agent] 已清空悬空模型引用 受影响代理数=${cleared}`)
    return cleared
  })
}

/** 删除自定义代理：系统预设与不存在的 ID 一律拒绝（中文错误）；成功销毁用户数据必留痕 */
export async function deleteCustomAgent(inkmindDir: string, id: string): Promise<void> {
  const msg = messages()
  const target = typeof id === 'string' ? id.trim() : ''
  if (!target) throw new Error(msg.invalidId)
  if (agentIds().has(target)) throw new Error(msg.builtinDeleteRejected)
  return withWriteLock(async () => {
    const current = await readCustomAgentsForWrite(inkmindDir)
    if (!current.some(item => item.id === target)) throw new Error(msg.notFound)
    const next = current.filter(item => item.id !== target)
    const filePath = customAgentsPath(inkmindDir)
    assertCanonicalPathWithinRoot(inkmindDir, filePath, { allowMissing: true, blockConfig: false })
    await writeJson(filePath, { agents: next })
    assertCanonicalPathWithinRoot(inkmindDir, filePath, { kind: 'file', blockConfig: false })
    writeLog('info', 'main', `[custom-agent] 删除自定义代理成功 id=${target} 剩余=${next.length}`)
  })
}

/** 单个自定义代理查询（运行时消费：作用域/能力/人设解析）。缺失返回 null。
 *  查询侧与 delete 同口径 trim：含首尾空白的 id 不得删得掉查不到 */
export async function findCustomAgent(inkmindDir: string, id: string): Promise<CustomAgentRecord | null> {
  const target = typeof id === 'string' ? id.trim() : ''
  const list = await listCustomAgents(inkmindDir)
  return list.find(item => item.id === target) ?? null
}
