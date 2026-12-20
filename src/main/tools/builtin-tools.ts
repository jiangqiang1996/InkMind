// 内置工具（降得快 / 朱雀检测）：宿主自实现的官方工具，与工作空间级工具同点位注册。
//
// 与 MCP 通道的分工（一次性切净，不再有中间形态）：
//  - 内置工具 = 应用源码的一部分，经官方 @deepseek-ai/dsh-tools 的 defineTool 直注注册表，
//    工具名是裸名（humanize_text / detect_ai_text），走宿主自身的错误契约与日志；
//  - 外部 MCP = 用户配置的独立程序，经 dsh-mcp-client 挂载为 mcp__<server>__<tool>。
// 两条通道对模型侧的唯一差别是工具名前缀；可见性一律由代理工具绑定清单裁决。
//
// 可用性 = 开关意图 × 密钥已配置（与旧 MCP 形态同口径：缺密钥时挂载只会在调用时失败，
// 不如让工具整体缺席）。两者都满足才注册，任一变化（设置保存/工作空间迁移）触发重挂；
// 注册返回的 disposer 即「整体下线」的唯一实现，不存在「注册了但在调用时报错」的半成品态。
import { join } from 'node:path'
import { C } from '../../shared/app-config.js'
import type { BuiltinToolStatus, ToolVariableSpec } from '../../shared/types/plan-features.js'
import { INKMIND_DIR } from '../../shared/protocol.js'
import { getWorkspaceRoot } from '../fs/workspace-init.js'
import { loadAuthMap, saveAuthMap } from '../fs/local-credentials.js'
import { SafeStorageHelper } from '../safe-storage.js'
import { withSettingsFileLock } from '../settings/settings-write-queue.js'
import {
  builtinToolsNamespace,
  getBuiltinToolIntents,
  getStoredToolVariables,
  onSettingsUpdated,
  readWritingParams,
  saveStoredToolVariables,
  saveWritingParams,
} from '../settings/runtime-settings.js'
import { writeLog } from '../logger.js'
import { createHumanizeTextTool } from './humanize-text.js'
import { createDetectAiTextTool } from './detect-ai-text.js'
import { parseWordRange } from '../../shared/writing-range.js'

import { describeError } from '../../shared/error-text.js'
/** 内置工具声明（constants builtinTools.tools 的形状） */
interface BuiltinToolDef {
  id: string
  toolName: string
  displayName: string
  description: string
  runtime: Record<string, unknown>
  keyLabel: string
  keyPlaceholder: string
  /** false = 无密钥工具，注册不要求 auth.json 条目 */
  requiresKey?: boolean
  /** true = 仅配置项（写作参数区间），不注册为模型工具 */
  configOnly?: boolean
  /** true = 常驻工具（开关只读，不可关闭） */
  alwaysEnabled?: boolean
  /** 可配置变量声明（写作参数工具用；空/缺省 = 无变量） */
  variables?: ToolVariableSpec[]
}

/** 声明清单（真源 defaults/constants.json 的 builtinTools.tools） */
export function builtinToolDefs(): BuiltinToolDef[] {
  return C().builtinTools.tools
}

/** 单项声明（未知名返回 null） */
export function builtinToolDef(id: string): BuiltinToolDef | null {
  return builtinToolDefs().find(def => def.id === id) ?? null
}

/** auth.json 中该工具密钥的条目名（真源 constants builtinTools.keyRefPrefix） */
export function builtinToolKeyRef(id: string): string {
  return `${C().builtinTools.keyRefPrefix}${id}`
}

/** 读取某内置工具的明文密钥（未配置/解密失败返回空串；解密失败留痕但不打印内容） */
async function readBuiltinToolKey(inkmindDir: string, def: BuiltinToolDef): Promise<string> {
  const auth = await loadAuthMap(inkmindDir)
  const encrypted = auth[builtinToolKeyRef(def.id)]
  if (typeof encrypted !== 'string' || !encrypted) return ''
  try {
    return SafeStorageHelper.decrypt(encrypted) ?? ''
  } catch (error) {
    writeLog('warn', 'builtin-tools', `内置工具 ${def.id} 密钥解密失败（按未配置处理）：${describeError(error)}`)
    return ''
  }
}

/** 密钥是否已配置（设置面板状态展示用；不返回密钥内容） */
export async function builtinToolKeyConfigured(inkmindDir: string, id: string): Promise<boolean> {
  const def = builtinToolDef(id)
  if (!def) return false
  return (await readBuiltinToolKey(inkmindDir, def)).trim() !== ''
}

/** 写入/清除某内置工具的密钥（空串 = 清除）；读-改-写整档 auth.json，必须持文件锁 */
export async function saveBuiltinToolKey(inkmindDir: string, id: string, apiKey: string): Promise<void> {
  const def = builtinToolDef(id)
  if (!def) throw new Error('未知的内置工具')
  const ref = builtinToolKeyRef(id)
  await withSettingsFileLock(async () => {
    const auth = await loadAuthMap(inkmindDir)
    const trimmed = apiKey.trim()
    if (trimmed === '') {
      if (Object.hasOwn(auth, ref)) {
        delete auth[ref]
        await saveAuthMap(inkmindDir, auth)
        writeLog('info', 'builtin-tools', `内置工具 ${id} 的密钥已清除`)
      }
      return
    }
    auth[ref] = SafeStorageHelper.encrypt(trimmed)
    await saveAuthMap(inkmindDir, auth)
    writeLog('info', 'builtin-tools', `内置工具 ${id} 的密钥已更新`)
  })
}

/** 设置面板数据源：内置工具清单 + 当前开关意图与密钥状态（类型真源 shared/types/plan-features） */
export type { BuiltinToolStatus } from '../../shared/types/plan-features.js'

export async function builtinToolStatuses(): Promise<BuiltinToolStatus[]> {
  const root = await getWorkspaceRoot()
  const intents = await getBuiltinToolIntents().catch(() => ({} as Record<string, boolean>))
  const inkmindDir = root ? join(root, INKMIND_DIR) : undefined
  const statuses: BuiltinToolStatus[] = []
  for (const def of builtinToolDefs()) {
    statuses.push({
      id: def.id,
      toolName: def.toolName,
      name: def.displayName,
      description: def.description,
      enabled: def.configOnly === true || def.alwaysEnabled === true ? true : intents[def.id] ?? C().builtinTools.defaultEnabled,
      hasKey: def.requiresKey === false ? false : inkmindDir ? await builtinToolKeyConfigured(inkmindDir, def.id) : false,
      variables: await builtinToolVariablesOf(def),
    })
  }
  return statuses
}

/** 变量声明里的出厂默认值（读盘失败时的兜底，保证设置面永远可渲染） */
function defaultVariablesOf(def: BuiltinToolDef): Record<string, string> {
  const values: Record<string, string> = {}
  for (const spec of def.variables ?? []) values[spec.key] = spec.default ?? ''
  return values
}

/** 当前工具变量值（writing_params 读 inkmind-writing；其它工具读通用变量段；无声明返回空对象）。
 *  工作空间未就绪/设置文件损坏时回退出厂默认值，状态面不因读盘失败整体抛错。 */
async function builtinToolVariablesOf(def: BuiltinToolDef): Promise<Record<string, string>> {
  if (!def.variables || def.variables.length === 0) return {}
  try {
    if (def.id === 'writing_params') {
      const params = await readWritingParams()
      return {
        chapterWords: params.chapterWords,
        episodeSeconds: params.screenplay.seconds,
        episodeWords: params.screenplay.words,
        sceneCount: params.screenplay.scenes,
      }
    }
    const stored = await getStoredToolVariables(def.id)
    const values: Record<string, string> = {}
    for (const spec of def.variables) values[spec.key] = stored[spec.key] ?? spec.default ?? ''
    return values
  } catch {
    return defaultVariablesOf(def)
  }
}

/** 校验并归一工具变量（不落盘）：设置页保存前可先校验，避免「密钥已写、变量被拒」的半保存 */
function normalizeBuiltinToolVariables(id: string, variables: Record<string, unknown>): { def: NonNullable<ReturnType<typeof builtinToolDef>>; next: Record<string, string> } {
  const def = builtinToolDef(id)
  if (!def) throw new Error('未知的内置工具')
  const specs = def.variables ?? []
  const specByKey = new Map(specs.map(spec => [spec.key, spec]))
  const unknown = Object.keys(variables).filter(key => !specByKey.has(key))
  if (unknown.length > 0) throw new Error(`工具「${def.displayName}」不支持变量 ${unknown.join('、')}`)
  const next: Record<string, string> = {}
  for (const spec of specs) {
    const raw = variables[spec.key]
    if (raw === undefined) continue
    const value = typeof raw === 'string' ? raw.trim() : String(raw)
    if (spec.kind === 'range') {
      const parsed = parseWordRange(value)
      if (parsed === null) throw new Error(`${spec.label}必须是「下限-上限」形式的区间（如 ${spec.default ?? '3000-5000'}）`)
      next[spec.key] = `${parsed.min}-${parsed.max}`
    } else if (spec.kind === 'number') {
      const num = Number(value)
      if (!Number.isFinite(num)) throw new Error(`${spec.label}必须是数字`)
      if (spec.min !== undefined && num < spec.min) throw new Error(`${spec.label}不能小于 ${spec.min}`)
      if (spec.max !== undefined && num > spec.max) throw new Error(`${spec.label}不能大于 ${spec.max}`)
      next[spec.key] = String(num)
    } else if (spec.kind === 'boolean') {
      if (value !== 'true' && value !== 'false') throw new Error(`${spec.label}必须是 true 或 false`)
      next[spec.key] = value
    } else {
      next[spec.key] = value
    }
  }
  return { def, next }
}

/** 只校验不落盘（settings 保存入口在写密钥前调用，保证整次保存原子性语义） */
export function validateBuiltinToolVariables(id: string, variables: Record<string, unknown>): void {
  normalizeBuiltinToolVariables(id, variables)
}

/** 校验并落盘工具变量（单工具整组替换；未知变量/非法值点名拒绝，不静默丢弃） */
export async function saveBuiltinToolVariables(id: string, variables: Record<string, unknown>): Promise<void> {
  const { def, next } = normalizeBuiltinToolVariables(id, variables)
  if (def.id === 'writing_params') {
    await saveWritingParams({
      ...(next.chapterWords !== undefined ? { chapterWords: next.chapterWords } : {}),
      ...(next.episodeSeconds !== undefined ? { seconds: next.episodeSeconds } : {}),
      ...(next.episodeWords !== undefined ? { words: next.episodeWords } : {}),
      ...(next.sceneCount !== undefined ? { scenes: next.sceneCount } : {}),
    })
    return
  }
  const merged = { ...(await builtinToolVariablesOf(def)), ...next }
  await saveStoredToolVariables(def.id, merged)
}

// ────────────────────────────────────────────────────────────────────────────
// 注册生命周期：attach（引导期拿到官方 register）→ sync（按可用性 diff 注册/注销）
// ────────────────────────────────────────────────────────────────────────────

type RegisterFn = (definition: never) => () => void

/** 工具构造表（id → 工厂）：新增内置工具只在此登记一处。
 *  密钥在构造时注入（注册前已校验存在），工具体内不再回读 auth.json——密钥变更会触发重挂 */
const factories: Record<string, (apiKey: string) => unknown> = {
  jiang_de_kuai: key => createHumanizeTextTool(key),
  zhuque: key => createDetectAiTextTool(key),
}

let registerFn: RegisterFn | null = null
/** 已注册工具（toolName → disposer + 注册签名）：密钥轮换后签名不同即重挂，不能沿用旧闭包密钥 */
const live = new Map<string, { dispose: () => void; signature: string }>()
let unsubscribe: (() => void) | null = null
/** 并发同步串行化链：设置保存与工作空间迁移可能同时触发 sync，交错会双重注册同名工具 */
let syncChain: Promise<void> = Promise.resolve()
let generation = 0

/** 当前应注册的工具（可用性：开关意图 × 密钥已配置） */
async function wantedTools(): Promise<Array<{ def: BuiltinToolDef; key: string }>> {
  const root = await getWorkspaceRoot()
  if (!root) return []
  const inkmindDir = join(root, INKMIND_DIR)
  const intents = await getBuiltinToolIntents().catch(error => {
    writeLog('warn', 'builtin-tools', `内置工具开关读取失败（按出厂缺省处理）：${describeError(error)}`)
    return {} as Record<string, boolean>
  })
  const wanted: Array<{ def: BuiltinToolDef; key: string }> = []
  for (const def of builtinToolDefs()) {
    // 仅配置项（写作参数）不注册为模型工具：区间由 count_words、章节事务、script（action=inspect）等具体工具直接读取校验
    if (def.configOnly === true) continue
    const enabled = def.alwaysEnabled === true ? true : intents[def.id] ?? C().builtinTools.defaultEnabled
    if (!enabled) continue
    if (def.requiresKey === false) {
      wanted.push({ def, key: '' })
      continue
    }
    const key = await readBuiltinToolKey(inkmindDir, def)
    if (!key.trim()) continue
    wanted.push({ def, key })
  }
  return wanted
}

async function syncInner(expectedGeneration: number): Promise<void> {
  if (expectedGeneration !== generation || !registerFn) return
  const wanted = await wantedTools()
  if (expectedGeneration !== generation) return
  const signatureOf = (item: { def: BuiltinToolDef; key: string }): string => `${item.def.id}\u0000${item.key}`
  const wantedByTool = new Map(wanted.map(item => [item.def.toolName, item]))
  for (const [toolName, entry] of [...live]) {
    const item = wantedByTool.get(toolName)
    // 仍需要且密钥/配置签名一致才保留旧注册；密钥变更必须卸载旧闭包并按新密钥重挂
    if (item && entry.signature === signatureOf(item)) continue
    try {
      entry.dispose()
      // 卸载成功才摘所有权条目（mcp-supervisor 同款姿态）：先删后卸的话，dispose 抛错会让
      // 工具仍挂在官方注册表而所有权已丢——下一轮 sync 判空后重复注册同名工具
      live.delete(toolName)
      writeLog('info', 'builtin-tools', `builtin_tool_unregistered tool=${toolName}${item ? ' reason=credentials_changed' : ''}`)
    } catch (error) {
      writeLog('error', 'builtin-tools', `builtin_tool_unregister_failed tool=${toolName} detail=${describeError(error)}（保留所有权，下一轮 sync 重试卸载）`)
    }
  }
  for (const item of wanted) {
    if (live.has(item.def.toolName)) continue
    const factory = factories[item.def.id]
    if (!factory) {
      writeLog('error', 'builtin-tools', `builtin_tool_factory_missing id=${item.def.id}`)
      continue
    }
    try {
      live.set(item.def.toolName, { dispose: registerFn(factory(item.key) as never), signature: signatureOf(item) })
      writeLog('info', 'builtin-tools', `builtin_tool_registered tool=${item.def.toolName} id=${item.def.id}`)
    } catch (error) {
      writeLog('error', 'builtin-tools', `builtin_tool_register_failed tool=${item.def.toolName} detail=${describeError(error)}`)
    }
  }
}

/** 按当前可用性对齐注册表（注册/注销）。外部只需在设置保存后调用本函数。 */
export function syncBuiltinTools(): Promise<void> {
  const expectedGeneration = generation
  const run = (): Promise<void> => syncInner(expectedGeneration)
  const next = syncChain.then(run, run)
  syncChain = next.catch(() => undefined)
  return next
}

/** 某次引导挂载的附件句柄：dispose 仅拆自己这代（已被新代接管则 no-op） */
export interface BuiltinToolsAttachment {
  dispose(): void
}

/** 当前代附件令牌（undefined = 未挂载）：旧代 dispose 晚到不得拆除新代已接管的注册 */
let currentAttachment: object | undefined

/** 注销当前代全部内置工具并解除订阅（内部共用；旧注册表条目一并摘除，防止下一次 attach 因 live 命中旧条目跳过注册） */
function disposeCurrentAttachment(): void {
  generation += 1
  registerFn = null
  unsubscribe?.()
  unsubscribe = null
  currentAttachment = undefined
  for (const [toolName, entry] of [...live]) {
    // 整体销毁语义：旧运行时注册表随 fiber 树一并销毁，所有权必须清空（否则下一次 attach
    // 会因 live 仍有同名条目而跳过注册）；单个 disposer 抛错只留痕，不影响其余注销与清表。
    live.delete(toolName)
    try {
      entry.dispose()
    } catch (error) {
      writeLog('error', 'builtin-tools', `builtin_tool_dispose_failed tool=${toolName} detail=${describeError(error)}`)
    }
  }
}

/** 引导期登记官方 register 并订阅设置热重载（重复 attach 先拆旧附件，防旧条目/订阅泄漏）。
 *  返回本代附件句柄：运行时 dispose 只调自己的句柄，新代接管后旧句柄自然失效。 */
export async function attachBuiltinTools(tools: { register: RegisterFn }): Promise<BuiltinToolsAttachment> {
  disposeCurrentAttachment()
  const token = {}
  currentAttachment = token
  registerFn = tools.register
  generation += 1
  unsubscribe = onSettingsUpdated(ns => {
    if (ns !== builtinToolsNamespace()) return
    void syncBuiltinTools().catch((error: unknown) => {
      writeLog('error', 'builtin-tools', `builtin_tool_hot_reload_failed detail=${describeError(error)}`)
    })
  })
  try {
    await syncBuiltinTools()
  } catch (error) {
    if (currentAttachment === token) disposeCurrentAttachment()
    throw error
  }
  return { dispose: () => { if (currentAttachment === token) disposeCurrentAttachment() } }
}

/** 注销当前代全部内置工具并解除订阅（进程级兜底/诊断用；运行时 dispose 优先用 attach 返回的句柄） */
export function disposeBuiltinTools(): void {
  disposeCurrentAttachment()
}

/** 已注册工具名（诊断/测试用） */
export function registeredBuiltinToolNames(): string[] {
  return [...live.keys()]
}
