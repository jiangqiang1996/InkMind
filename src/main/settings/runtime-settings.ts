// 工作空间设置读写（宿主侧唯一入口）：运行期用户设置段的总读改写面（MCP 服务器配置 / 联网搜索 /
// 运行期 tunables / 审批模式 / 写作参数 / 内嵌工具开关等，段名真源 constants）
// 统一存 .inkmind/settings.yaml（根 = namespace → section 的映射），本模块是该文件唯一读写入口。
//
// dsh 0.2 起官方 ctx.settings 是 Config 表单服务（SettingsForms，按 Loader profile 条目寻址），
// 官方文件提供方（dsh-settings-file）没有 0.2 版本，因此不存在可挂载的 'settings' 服务：
// 插件各自的 Config 在 dsh-runtime 装配时由本模块读出后传入（MCP supervisor / web fiber），
// 用户改配置经本模块写回文件后由 saveXxx 广播监听者触发对应热重载——引导前后口径一致。
//
// settings.yaml 是 MCP/websearch 用户设置的唯一真源。namespace 名真源
// defaults/constants.json（mcp.settingsNamespace / websearch.settingsNamespace）。
import { join } from 'node:path'
import { readFile, stat } from 'node:fs/promises'
// YAML 解析器按需加载：它是运行时配置的次要路径，静态加载会在启动热路径上多付一次模块求值
// （settings.yaml 只在设置读写/热重载时解析）。
import { C } from '../../shared/app-config.js'
import { replacePlaceholder } from '../../shared/text-template.js'
import { INKMIND_DIR } from '../../shared/protocol.js'
import { getWorkspaceRoot } from '../fs/workspace-init.js'
import { writeTextAtomically } from '../fs/json-ops.js'
import { writeLog } from '../logger.js'
import type { McpServerMode } from '../../shared/types/mcp.js'
import type { ModelGatewaySettings } from '../../shared/types/model-gateway.js'
import { isApprovalMode, type ApprovalMode } from '../../shared/types/approval.js'
import { effectiveChapterWords, formatWordRange, parseWordRange } from '../../shared/writing-range.js'
import { effectiveScriptRanges } from '../../shared/script-format.js'

import { createSerialQueue } from '../fs/serial-queue.js'
import { describeError } from '../../shared/error-text.js'
// settings.yaml 读改写串行队列：MCP 服务器配置与内置工具开关两个保存入口并发时，无锁的
// 「读全文档→改 namespace 段→整档写回」会互相覆盖丢段（后写者以旧文档为基线）。
// 队列为本模块私有：settings.yaml 唯一写入口 writeSectionToFile（MCP 与内置工具两保存入口）；
// 注意与 settings/settings-write-queue.ts 的 withSettingsFileLock 是两条互不相干的队列
//（那把锁护 config.json 与 .inkmind 下的设置文件，本锁只护 .inkmind/settings.yaml），故此处刻意异名
const withSettingsYamlLock = createSerialQueue().run
/** MCP 服务器条目（归一前原样存 settings；mcp-config.ts 做形状校验） */
export interface McpServerEntry {
  transport?: 'stdio' | 'streamable-http'
  command?: string
  args?: string[]
  env?: Record<string, string>
  cwd?: string
  url?: string
  headers?: Record<string, string>
  disabled?: boolean
}

/** 免密搜索后端的工作空间覆盖段（free-search namespace；dsh 0.2 起经 Config 传给插件） */
export interface FreeSearchOverrides {
  provider?: string
  bingMarket?: string
  lang?: string
  searxngInstances?: string[]
}

type SettingsListener = (namespace: string) => void
const listeners = new Set<SettingsListener>()

/** MCP namespace 名（settings.yaml 用户分节键，真源 constants mcp.settingsNamespace） */
export function mcpNamespace(): string {
  return C().mcp.settingsNamespace
}

/** 内置工具启停意图段名（真源 constants builtinTools.settingsNamespace） */
export function builtinToolsNamespace(): string {
  return C().builtinTools.settingsNamespace
}

/** 通用工具变量段名（真源 constants builtinTools.variablesNamespace；writing_params 走 inkmind-writing） */
function toolVariablesNamespace(): string {
  return C().builtinTools.variablesNamespace
}

/** 读某工具的通用变量（仅非 writing_params 工具；writing_params 走 readWritingParams） */
export async function getStoredToolVariables(id: string): Promise<Record<string, string>> {
  const section = await getSection(toolVariablesNamespace())
  const raw = section[id]
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const values: Record<string, string> = {}
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof value === 'string') values[key] = value
  }
  return values
}

/** 写某工具的通用变量（整工具替换；调用方已完成变量名与取值域校验） */
export async function saveStoredToolVariables(id: string, values: Record<string, string>): Promise<void> {
  await updateSection(toolVariablesNamespace(), section => {
    section[id] = values
  })
}

/** 免密搜索后端覆盖段名（真源 constants websearch.freeSearch.settingsNamespace） */
function freeSearchNamespace(): string {
  return C().websearch.freeSearch.settingsNamespace
}

/** 对外 MCP 服务启停意图段名（真源 constants mcpServer.settingsNamespace） */
function mcpServerNamespace(): string {
  return C().mcpServer.settingsNamespace
}

// 注：workflow 编排工具不再有独立启停段——工具恒挂载，可见性由代理工具绑定表裁决
//（未绑定代理的官方提示段由 dsh-runtime 的 mountAgentWorkflowHint 在会话作用域遮蔽）。

/** settings.yaml 路径（工作空间 .inkmind/settings.yaml） */
export async function settingsFilePath(): Promise<string> {
  const root = await getWorkspaceRoot()
  if (!root) throw new Error('工作空间未初始化')
  return join(root, INKMIND_DIR, C().paths.settingsFile)
}

/** 订阅 settings 变更（namespace 粒度；写盘成功后由 setSection 广播，返回退订函数） */
export function onSettingsUpdated(listener: SettingsListener): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

/** 外部清空/替换 settings.yaml 后的统一通知（恢复出厂等路径）；同时丢弃整档读缓存。 */
export function notifySettingsChanged(namespace: string): void {
  documentCache = null
  for (const listener of [...listeners]) listener(namespace)
}

/** settings.yaml 损坏的错误文案（读取与写入共用一个恢复指引） */
function corruptSettingsError(): Error {
  return new Error(replacePlaceholder(C().settings.form.transactionCorrupt, '{kind}', 'settings.yaml'))
}

/** 从已解析文档取 namespace 段：段缺席 = 空段；段形状非法失败关闭（绝不把标量/数组当配置改）。 */
function sectionOfDocument(doc: Record<string, unknown>, namespace: string): Record<string, unknown> {
  const section = doc[namespace]
  if (section === undefined) return {}
  if (!section || typeof section !== 'object' || Array.isArray(section)) {
    writeLog('error', 'main', `settings.yaml namespace 形状非法，已拒绝读取 namespace=${namespace}`)
    throw corruptSettingsError()
  }
  return section as Record<string, unknown>
}

/** 直读 settings.yaml 的 namespace 段：仅 ENOENT 视为未配置，解析/形状损坏失败关闭。
 *  整档解析结果按 (path, mtime, size) 缓存：设置面板动辄连续发十几个 get，每次重读+重解析
 *  整份 YAML 是纯浪费；外部改盘会改 mtime/size，缓存自然失效。 */
let documentCache: { path: string; mtimeMs: number; size: number; doc: Record<string, unknown> } | null = null

async function readSectionFromFile(namespace: string): Promise<Record<string, unknown>> {
  const path = await settingsFilePath()
  let info
  try {
    info = await stat(path)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      if (documentCache?.path === path) documentCache = null
      return {}
    }
    throw err
  }
  if (documentCache && documentCache.path === path
    && documentCache.mtimeMs === info.mtimeMs && documentCache.size === info.size) {
    return sectionOfDocument(documentCache.doc, namespace)
  }
  let text: string
  try {
    text = await readFile(path, 'utf8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return {}
    throw err
  }
  let doc: unknown
  try {
    const YAML = await import('yaml')
    doc = YAML.parse(text) as unknown
  } catch (err) {
    writeLog('error', 'main', `settings.yaml 解析失败，已拒绝读取 namespace=${namespace}：${describeError(err)}`)
    throw corruptSettingsError()
  }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
    writeLog('error', 'main', `settings.yaml 顶层形状非法，已拒绝读取 namespace=${namespace}`)
    throw corruptSettingsError()
  }
  const record = doc as Record<string, unknown>
  // 缓存键用读前的 stat：读盘窗口期被改写时下一次 stat 失配重读（与 workspace-init 同口径）
  documentCache = { path, mtimeMs: info.mtimeMs, size: info.size, doc: record }
  return sectionOfDocument(record, namespace)
}

/** 读取整份文档（写入/读改写共用）：缺失以空文档起步；损坏先备份 .bak 再拒绝覆盖，
 *  其余 namespace 段的用户手写内容不随本次读-改-写销毁。 */
async function readDocumentForWrite(path: string): Promise<Record<string, unknown>> {
  const raw = await readFile(path, 'utf8').catch((err: unknown): string | null => {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw err
  })
  if (raw === null) return {}
  try {
    const YAML = await import('yaml')
    const existing = YAML.parse(raw) as unknown
    if (!existing || typeof existing !== 'object' || Array.isArray(existing)) throw new Error('顶层形状非法')
    return existing as Record<string, unknown>
  } catch (err) {
    try {
      // 备份同样原子落盘：崩在备份中途留下截断的 .bak 会毁掉唯一可恢复副本
      await writeTextAtomically(`${path}.bak`, raw)
      writeLog('error', 'main', `settings.yaml 解析失败，已备份至 ${path}.bak，拒绝覆盖：${describeError(err)}`)
    } catch (backupError) {
      writeLog('error', 'main', `settings.yaml 解析失败且备份失败，拒绝覆盖：${String(backupError)}`)
      throw new Error(replacePlaceholder(C().settings.form.transactionBackupFailed, '{kind}', 'settings.yaml'))
    }
    throw corruptSettingsError()
  }
}

/** 直写 settings.yaml 的 namespace 段（保留其他 namespace）：整段读改写经模块级写队列串行化，
 *  落盘走 writeTextAtomically（tmp+rename 原子替换——裸 writeFile 中途崩溃会留截断 YAML，
 *  致 MCP 与搜索配置读取归零）。本函数是「已持锁」的写段实现，调用方须自行套 withSettingsYamlLock。 */
async function writeSectionToFileUnlocked(namespace: string, section: Record<string, unknown>): Promise<void> {
  const path = await settingsFilePath()
  // 文件缺失（全新安装/首次保存）以空文档起步；解析失败（YAML 损坏）不得静默整档覆盖——
  // 其余 namespace 段的用户手写内容会随本次读-改-写销毁，readDocumentForWrite 先备份 .bak 并留痕
  const doc = await readDocumentForWrite(path)
  doc[namespace] = section
  const YAML = await import('yaml')
  await writeTextAtomically(path, YAML.stringify(doc))
  // 写入后失效缓存：下一次读按新 mtime 重解析（不在这里手算缓存，避免与原子替换的 mtime 竞态）
  if (documentCache?.path === path) documentCache = null
}

/** 直写 settings.yaml 的 namespace 段（保留其他 namespace）：整段读改写经模块级写队列串行化 */
function writeSectionToFile(namespace: string, section: Record<string, unknown>): Promise<void> {
  return withSettingsYamlLock(() => writeSectionToFileUnlocked(namespace, section))
}

/** 读 namespace 段（直读文件；返回值恒为浅拷贝，调用方原地修改不会污染下一次读取）。
 *  对外 MCP 自服务面（get_settings）经 getPublicSettingsSection 读同一段：外部软件与设置页看到
 *  同一份配置。本函数是模块内各具名读取口的公共底座，导出面仅供单测直调（浅拷贝缓存契约的
 *  断言面），生产代码不得 import 裸段。 */
export async function getSection(namespace: string): Promise<Record<string, unknown>> {
  // 浅拷贝兑现文档承诺：调用方对返回段做顶层键增删不得污染 (path, mtime, size) 缓存里的整档快照。
  // 嵌套对象仍共享（各读取面都只读消费）；需要改写的路径一律走 updateSection（锁内读改写）。
  return { ...(await readSectionFromFile(namespace)) }
}

/** 写 namespace 段（直写文件后广播监听者，触发 MCP / 联网搜索热重载）。
 *  对外 MCP 自服务面（set_setting）写同一段：外部软件改配置与设置页改配置等价。 */
async function setSection(namespace: string, section: Record<string, unknown>): Promise<void> {
  await writeSectionToFile(namespace, section)
  for (const listener of [...listeners]) listener(namespace)
}

/** 读改写 namespace 段（整段读-改-写在同一把 yaml 写队列内完成：并发写不互相覆盖）。
 *  同段多键共存时必须走这里——分两次 getSection/setSection 的读改写会让后写者以旧文档为基线、丢掉对方的键。
 *  读与写共用同一次文档解析：损坏档同样先备份 .bak 再拒绝覆盖（与 setSection 的写入错误面一致）。
 *  mutate 返回 false 表示本次没有实际改动（例如轮次令牌已过期）：跳过写盘与监听广播——
 *  否则被取代的后台任务仍会改 mtime、失效读缓存并触发一次无意义的热重载。 */
async function updateSection(namespace: string, mutate: (section: Record<string, unknown>) => boolean | void): Promise<void> {
  let changed = false
  await withSettingsYamlLock(async () => {
    const path = await settingsFilePath()
    const doc = await readDocumentForWrite(path)
    const section = sectionOfDocument(doc, namespace)
    const outcome = mutate(section)
    if (outcome === false) return
    changed = true
    doc[namespace] = section
    const YAML = await import('yaml')
    await writeTextAtomically(path, YAML.stringify(doc))
    // 与 writeSectionToFileUnlocked 同口径：写入后失效缓存，下一次读按新 mtime 重解析。
    // 漏掉这一步时，原子替换若产出相同 (mtimeMs, size)（同长内容 + 粗粒度时间源）会让
    // getSection 返回写前快照——网关/通道开关等意图写入被静默吞掉。
    if (documentCache?.path === path) documentCache = null
  })
  if (changed) for (const listener of [...listeners]) listener(namespace)
}

// ── 对外自服务（全局助手 / 对外 MCP 的 get_settings / set_setting） ─────────────
// 公开名是对作者/模型的可读标签；真实落盘键由 constants 的 namespace 配置决定。
// 两者之间必须经本节的映射层，不能把公开标签直接当 YAML 键写——那会写出没有任何消费方的
// 影子段（读回 {}、写入报成功但设置页与运行时都看不到）。

/** 公开设置段名单（get_settings/set_setting 的参数枚举与全量读取循环共用单一实现；
 *  成员 = publicSettingsNamespace 映射覆盖的标签集，新增段两处随映射同步一处名单即可） */
export const PUBLIC_SETTINGS_SECTION_NAMES = ['writing', 'websearch', 'builtin-tools', 'mcp'] as const

/** 公开标签 → settings.yaml 真实 namespace（单一映射点） */
function publicSettingsNamespace(label: string): string {
  switch (label) {
    case 'writing': return writingNamespace()
    case 'websearch': return freeSearchNamespace()
    case 'builtin-tools': return builtinToolsNamespace()
    case 'mcp': return mcpNamespace()
    default: throw new Error(`未知设置段：${label}`)
  }
}

/** 读取设置段（对外自服务单一入口）：返回真实落盘内容。 */
export async function getPublicSettingsSection(label: string): Promise<Record<string, unknown>> {
  return getSection(publicSettingsNamespace(label))
}

/** websearch 段的字符串公开键（allowedSectionKeys 白名单与 readFreeSearchSettings 逐键读取共用；
 *  searxngInstances 是数组形态，单独处理不入本表——白名单与读取两处各写一份会在增删键时漂移） */
const FREE_SEARCH_PUBLIC_KEYS = ['provider', 'bingMarket', 'lang'] as const

/** 设置段允许的键（整段替换前先拒绝未知键：静默写没人读的键等于欺骗调用方） */
function allowedSectionKeys(label: string): string[] {
  if (label === 'writing') {
    const cfg = C().writing
    return [
      cfg.chapterWordsKey,
      cfg.screenplay.episodeSecondsKey,
      cfg.screenplay.episodeWordsKey,
      cfg.screenplay.sceneCountKey,
    ]
  }
  if (label === 'websearch') return [...FREE_SEARCH_PUBLIC_KEYS, 'searxngInstances']
  if (label === 'builtin-tools') return ['enabled']
  return ['servers']
}

/** 写入设置段（对外自服务单一入口）：逐段校验后走与设置页相同的落盘与热重载链路。 */
export async function savePublicSettingsSection(label: string, section: Record<string, unknown>): Promise<void> {
  // 先过映射层：未知标签在此抛出，后续分支不可能落到别的段
  publicSettingsNamespace(label)
  const allowed = new Set(allowedSectionKeys(label))
  const unknown = Object.keys(section).filter(key => !allowed.has(key))
  if (unknown.length > 0) {
    throw new Error(`设置段「${label}」不支持键 ${unknown.join('、')}（可用键：${[...allowed].join('、')}）`)
  }
  if (label === 'writing') {
    const cfg = C().writing
    /** 段内提供哪一项就校验/写哪一项（缺省不改）：与设置页的「只改一个变量」同口径 */
    const readable = (key: string, fallback: string): string | undefined => {
      const raw = section[key]
      if (raw === undefined) return undefined
      const parsed = typeof raw === 'string' ? parseWordRange(raw) : null
      if (parsed === null) throw new Error(`写作参数 ${key} 必须是「下限-上限」形式的区间（如 ${fallback}）`)
      return formatWordRange(parsed)
    }
    const chapterWords = readable(cfg.chapterWordsKey, cfg.defaultChapterWords)
    const seconds = readable(cfg.screenplay.episodeSecondsKey, cfg.screenplay.defaultEpisodeSeconds)
    const words = readable(cfg.screenplay.episodeWordsKey, cfg.screenplay.defaultEpisodeWords)
    const scenes = readable(cfg.screenplay.sceneCountKey, cfg.screenplay.defaultSceneCount)
    await saveWritingParams({
      ...(chapterWords !== undefined ? { chapterWords } : {}),
      ...(seconds !== undefined ? { seconds } : {}),
      ...(words !== undefined ? { words } : {}),
      ...(scenes !== undefined ? { scenes } : {}),
    })
    return
  }
  if (label === 'builtin-tools') {
    const enabled = section.enabled
    if (!enabled || typeof enabled !== 'object' || Array.isArray(enabled)) throw new Error('内置工具设置段必须包含 enabled 对象（工具 id → 布尔开关）')
    for (const [id, value] of Object.entries(enabled as Record<string, unknown>)) {
      if (typeof value !== 'boolean') throw new Error(`内置工具开关必须是布尔值：${id}`)
    }
    await updateSection(builtinToolsNamespace(), target => {
      const current = target.enabled && typeof target.enabled === 'object' && !Array.isArray(target.enabled)
        ? target.enabled as Record<string, unknown>
        : {}
      target.enabled = { ...current, ...(enabled as Record<string, boolean>) }
    })
    return
  }
  if (label === 'websearch') {
    const next: Record<string, unknown> = {}
    for (const key of ['provider', 'bingMarket', 'lang'] as const) {
      const value = section[key]
      if (value === undefined) continue
      if (typeof value !== 'string' || !value.trim()) throw new Error(`联网搜索设置 ${key} 必须是非空字符串`)
      next[key] = value.trim()
    }
    if (section.searxngInstances !== undefined) {
      if (!Array.isArray(section.searxngInstances) || section.searxngInstances.some(item => typeof item !== 'string' || !item.trim())) {
        throw new Error('联网搜索设置 searxngInstances 必须是字符串数组')
      }
      next.searxngInstances = (section.searxngInstances as string[]).map(item => item.trim())
    }
    await setSection(freeSearchNamespace(), next)
    return
  }
  // mcp：servers 由 parseMcpConfig 做与设置页同源的条目级校验；被剔除的条目点名拒绝落盘
  const servers = section.servers
  if (!servers || typeof servers !== 'object' || Array.isArray(servers)) throw new Error('MCP 设置段必须包含 servers 对象')
  const { parseMcpConfig } = await import('../mcp/mcp-config.js')
  const accepted = parseMcpConfig(JSON.stringify({ servers }))
  const dropped = Object.keys(servers as Record<string, unknown>).filter(name => !Object.hasOwn(accepted, name))
  if (dropped.length > 0) {
    throw new Error(`MCP 服务器 ${dropped.join('、')} 配置无效：stdio 型须含非空 command，streamable-http 型须含 http(s) url，disabled 须为布尔`)
  }
  await saveMcpServers(accepted)
}

/** 当前 MCP 服务器配置（原样段；形状校验在 mcp-config.ts） */
export async function getMcpServers(): Promise<Record<string, McpServerEntry>> {
  const section = await getSection(mcpNamespace())
  const servers = section.servers
  return servers && typeof servers === 'object' && !Array.isArray(servers) ? (servers as Record<string, McpServerEntry>) : {}
}

/** 写 MCP 服务器配置（整段替换 servers 键，段内其它键原样保留） */
export async function saveMcpServers(servers: Record<string, McpServerEntry>): Promise<void> {
  await updateSection(mcpNamespace(), section => {
    section.servers = servers
  })
}

/** 读取免密搜索后端的工作空间覆盖段（逐键形状校验，非法键值丢弃；段缺失返回空覆盖） */
export async function readFreeSearchSettings(): Promise<FreeSearchOverrides> {
  const section = await getSection(freeSearchNamespace())
  const overrides: FreeSearchOverrides = {}
  for (const key of FREE_SEARCH_PUBLIC_KEYS) {
    const value = section[key]
    if (typeof value === 'string' && value) overrides[key] = value
    else if (value !== undefined) writeLog('error', 'main', `settings.yaml ${key} 形状非法，已按未配置处理：namespace=${freeSearchNamespace()}`)
  }
  const instances = section.searxngInstances
  if (Array.isArray(instances)) {
    const valid = instances.filter((item): item is string => typeof item === 'string' && item.length > 0)
    if (valid.length) overrides.searxngInstances = valid
  } else if (instances !== undefined) {
    writeLog('error', 'main', `settings.yaml searxngInstances 形状非法，已按未配置处理：namespace=${freeSearchNamespace()}`)
  }
  return overrides
}

/** 段落里的开关映射（内置工具等共享读取；形状非法时调用方按出厂缺省处理并留痕） */
function readChannelIntentMap(section: Record<string, unknown>, label: string, namespace: string, key = 'enabled'): { enabled: Record<string, boolean> } {
  const raw = section[key]
  if (raw === undefined) return { enabled: {} }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    writeLog('error', 'main', `settings.yaml ${label}开关映射形状非法，已按出厂缺省处理：namespace=${namespace} key=${key}`)
    return { enabled: {} }
  }
  const enabled: Record<string, boolean> = {}
  for (const [entryKey, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof value === 'boolean') enabled[entryKey] = value
  }
  return { enabled }
}

/** 读取内置工具（降得快 / 朱雀检测）的启停意图（用户真源；出厂缺省全部开启；段缺失/键缺失都按开启处理） */
export async function getBuiltinToolIntents(): Promise<Record<string, boolean>> {
  const section = await getSection(builtinToolsNamespace())
  return readChannelIntentMap(section, '内置工具', builtinToolsNamespace()).enabled
}

/** 写入某内置工具的启停意图（用户显式开关的唯一落盘点；随工作空间记住）。
 *  整段读改写必须走 updateSection：两次保存并发时，锁外的「读→改→写」会让后写者
 *  以旧快照覆盖前者（只丢一个工具的开关），同段手写扩展键也会被整段替换抹掉。 */
export async function saveBuiltinToolIntent(id: string, enabled: boolean): Promise<void> {
  await updateSection(builtinToolsNamespace(), section => {
    const map = readChannelIntentMap(section, '内置工具', builtinToolsNamespace()).enabled
    map[id] = enabled
    section.enabled = map
  })
}

/** 写作参数段的 namespace 名（真源 constants writing.settingsNamespace） */
function writingNamespace(): string {
  return C().writing.settingsNamespace
}

/** 读取写作参数（章节字数区间）；段缺失/形状非法返回 null，由调用方按出厂缺省处理 */
export async function getChapterWordsSetting(): Promise<string | null> {
  const section = await getSection(writingNamespace())
  const raw = section[C().writing.chapterWordsKey]
  if (raw === undefined) return null
  if (typeof raw !== 'string') {
    writeLog('error', 'main', `settings.yaml 章节字数区间形状非法，已按出厂缺省处理：namespace=${writingNamespace()}`)
    return null
  }
  return raw
}

/** 写入写作参数（章节字数区间；调用方已完成取值域校验；段内其它键原样保留） */
export async function saveChapterWordsSetting(value: string): Promise<void> {
  await updateSection(writingNamespace(), section => {
    section[C().writing.chapterWordsKey] = value
  })
}

/** 剧本/短剧三区间（单集时长秒/单集字数/单集场数）：段缺失或形状非法返回 null，由调用方回退出厂缺省 */
export interface ScreenplayRangeSettings {
  seconds: string | null
  words: string | null
  scenes: string | null
}

/** 生效写作参数（工具读写单一入口）：章节字数 + 短剧三区间，规范化「下限-上限」文本 */
export interface WritingParamsValue {
  chapterWords: string
  screenplay: { seconds: string; words: string; scenes: string }
}

/** 读取当前生效写作参数：落盘缺失/非法逐项回退出厂默认值（工具与设置面共用）。 */
export async function readWritingParams(): Promise<WritingParamsValue> {
  const section = await getSection(writingNamespace())
  const cfg = C().writing
  const rawChapter = section[cfg.chapterWordsKey]
  const chapterWords = formatWordRange(effectiveChapterWords(typeof rawChapter === 'string' ? rawChapter : null))
  const screenplayCfg = cfg.screenplay
  const readRaw = (key: string): string | null => {
    const raw = section[key]
    return typeof raw === 'string' ? raw : null
  }
  const effective = effectiveScriptRanges(
    readRaw(screenplayCfg.episodeWordsKey),
    readRaw(screenplayCfg.episodeSecondsKey),
    readRaw(screenplayCfg.sceneCountKey),
  )
  const defaults = effectiveScriptRanges(null, null, null)
  const textOf = (range: { min: number; max: number } | undefined, fallback: string): string =>
    range ? formatWordRange(range) : fallback
  return {
    chapterWords,
    screenplay: {
      seconds: textOf(effective.seconds ?? defaults.seconds, '60-120'),
      words: textOf(effective.words ?? defaults.words, '300-600'),
      scenes: textOf(effective.scenes ?? defaults.scenes, '3-6'),
    },
  }
}

/** 写入写作参数（键缺省 = 不改；调用方已完成取值域校验；四键一次落盘）。 */
export async function saveWritingParams(patch: Partial<{
  chapterWords: string
  seconds: string
  words: string
  scenes: string
}>): Promise<void> {
  const cfg = C().writing
  await updateSection(writingNamespace(), section => {
    if (patch.chapterWords !== undefined) section[cfg.chapterWordsKey] = patch.chapterWords
    if (patch.seconds !== undefined) section[cfg.screenplay.episodeSecondsKey] = patch.seconds
    if (patch.words !== undefined) section[cfg.screenplay.episodeWordsKey] = patch.words
    if (patch.scenes !== undefined) section[cfg.screenplay.sceneCountKey] = patch.scenes
  })
}

export async function getScreenplayRangesSetting(): Promise<ScreenplayRangeSettings> {
  const section = await getSection(writingNamespace())
  const cfg = C().writing.screenplay
  const read = (key: string): string | null => {
    const raw = section[key]
    if (raw === undefined) return null
    if (typeof raw !== 'string') {
      writeLog('error', 'main', `settings.yaml 短剧参数形状非法，已按出厂缺省处理：namespace=${writingNamespace()} key=${key}`)
      return null
    }
    return raw
  }
  return { seconds: read(cfg.episodeSecondsKey), words: read(cfg.episodeWordsKey), scenes: read(cfg.sceneCountKey) }
}

/** 写入剧本/短剧参数（调用方已完成区间校验；段内章节字数等其它键原样保留） */
export async function saveScreenplayRangesSetting(value: ScreenplayRangeSettings): Promise<void> {
  const cfg = C().writing.screenplay
  await updateSection(writingNamespace(), section => {
    if (value.seconds !== null) section[cfg.episodeSecondsKey] = value.seconds
    if (value.words !== null) section[cfg.episodeWordsKey] = value.words
    if (value.scenes !== null) section[cfg.sceneCountKey] = value.scenes
  })
}

/** 审批模式段的 namespace 名（真源 constants approval.settingsNamespace） */
function approvalNamespace(): string {
  return C().approval.settingsNamespace
}

/** 读取审批模式；段缺失/取值非法一律回退出厂模式 */
export async function getApprovalMode(): Promise<ApprovalMode> {
  const section = await getSection(approvalNamespace())
  const raw = section.mode
  if (isApprovalMode(raw, C().approval.modes)) return raw
  if (raw !== undefined) writeLog('error', 'main', `settings.yaml 审批模式取值非法，已按出厂缺省处理：${String(raw)}`)
  return C().approval.defaultMode as ApprovalMode
}

/** 写入审批模式（调用方传入值先过同一取值域校验；段内其它键原样保留） */
export async function saveApprovalMode(mode: ApprovalMode): Promise<void> {
  if (!isApprovalMode(mode, C().approval.modes)) throw new Error(C().approval.ui.saveFailed)
  await updateSection(approvalNamespace(), section => {
    section.mode = mode
  })
}

/** 托盘段的 namespace 名（真源 constants tray.settingsNamespace） */
function trayNamespace(): string {
  return C().tray.settingsNamespace
}

/** 托盘设置（最小化到托盘的用户意图） */
interface TraySettings {
  /** 关闭列表窗口时收进托盘而非退出：缺省关闭（既有行为不变） */
  enabled: boolean
}

/** 读取托盘设置：段缺失/形状非法按出厂缺省处理并留痕 */
export async function getTraySettings(): Promise<TraySettings> {
  const section = await getSection(trayNamespace())
  const raw = section.enabled
  if (raw === undefined) return { enabled: C().tray.defaultEnabled }
  if (typeof raw === 'boolean') return { enabled: raw }
  writeLog('error', 'main', `settings.yaml 托盘开关形状非法，已按出厂缺省处理：namespace=${trayNamespace()}`)
  return { enabled: C().tray.defaultEnabled }
}

/** 写入托盘设置（唯一落盘点；只覆盖传入的键，段内其它键原样保留） */
export async function saveTraySettings(patch: Partial<TraySettings>): Promise<void> {
  await updateSection(trayNamespace(), section => {
    if (patch.enabled !== undefined) section.enabled = patch.enabled
  })
}

/** 模型网关设置：每个工作空间独立选择外放模型与访问边界。 */
export async function getModelGatewaySettings(): Promise<ModelGatewaySettings> {
  const config = C().modelGateway
  const section = await getSection(config.settingsNamespace)
  const readBoolean = (value: unknown, fallback: boolean): boolean => {
    if (value === undefined) return fallback
    if (typeof value === 'boolean') return value
    writeLog('error', 'main', `模型网关设置形状非法，已按出厂缺省处理：namespace=${config.settingsNamespace}`)
    return fallback
  }
  const rawPort = section.port
  const port = typeof rawPort === 'number' && Number.isInteger(rawPort) && rawPort >= 1 && rawPort <= 65535
    ? rawPort
    : config.defaultPort
  return {
    enabled: readBoolean(section.enabled, config.defaultEnabled),
    providerId: typeof section.providerId === 'string' ? section.providerId : '',
    modelId: typeof section.modelId === 'string' ? section.modelId : '',
    requireAuth: readBoolean(section.requireAuth, config.defaultRequireAuth),
    lan: readBoolean(section.lan, config.defaultLan),
    port,
  }
}

export async function saveModelGatewaySettings(patch: Partial<ModelGatewaySettings>): Promise<void> {
  await updateSection(C().modelGateway.settingsNamespace, section => {
    if (patch.enabled !== undefined) section.enabled = patch.enabled
    if (patch.providerId !== undefined) section.providerId = patch.providerId
    if (patch.modelId !== undefined) section.modelId = patch.modelId
    if (patch.requireAuth !== undefined) section.requireAuth = patch.requireAuth
    if (patch.lan !== undefined) section.lan = patch.lan
    if (patch.port !== undefined) section.port = patch.port
  })
}

/** 对外 MCP 服务的用户设置（同一端口/端点/令牌；模式决定注册哪一套工具与提示词） */
interface McpServerSettings {
  /** 启停意图：缺省关闭——未手动开启过就不监听端口、不生成接入令牌 */
  enabled: boolean
  /** 运行模式：internal = 内置模型模式；external = 外部驱动模式 */
  mode: McpServerMode
  /** 是否要求接入令牌（缺省 true = 保留身份认证）。false = 免认证模式：
   *  本机任意程序无需 Bearer 令牌即可调用端点（仍只监听回环 + 授权门禁） */
  requireAuth: boolean
}

function readMcpServerRequireAuth(raw: unknown): boolean {
  const fallback = C().mcpServer.defaultRequireAuth
  if (raw === undefined) return fallback
  if (typeof raw === 'boolean') return raw
  writeLog('error', 'main', `settings.yaml 对外 MCP 服务认证开关形状非法，已按出厂缺省处理：namespace=${mcpServerNamespace()}`)
  return fallback
}

function readMcpServerMode(raw: unknown): McpServerMode {
  const fallback = C().mcpServer.defaultMode
  if (raw === undefined) return fallback
  if (raw === 'internal' || raw === 'external') return raw
  writeLog('error', 'main', `settings.yaml 对外 MCP 服务模式形状非法，已按出厂缺省处理：namespace=${mcpServerNamespace()}`)
  return fallback
}

/**
 * 读取对外 MCP 服务的用户设置：段缺失按出厂缺省裁决，形状非法同样按缺省并留痕。
 * 读失败（settings.yaml 损坏时数据层 fail-closed 抛错）不在此收口：调用方是启动路径，
 * 抛错由启动流程留痕后按「未开启」处理，绝不因配置损坏就把端口开出去。
 */
export async function getMcpServerSettings(): Promise<McpServerSettings> {
  const section = await getSection(mcpServerNamespace())
  const enabledRaw = section.enabled
  let enabled = C().mcpServer.defaultEnabled
  if (enabledRaw !== undefined) {
    if (typeof enabledRaw === 'boolean') {
      enabled = enabledRaw
    } else {
      writeLog('error', 'main', `settings.yaml 对外 MCP 服务启停意图形状非法，已按出厂缺省处理：namespace=${mcpServerNamespace()}`)
    }
  }
  return { enabled, mode: readMcpServerMode(section.mode), requireAuth: readMcpServerRequireAuth(section.requireAuth) }
}

/** 写入对外 MCP 服务的用户设置（唯一落盘点；只覆盖传入的键，段内其它键原样保留）。
 *  启停意图、模式与认证开关同段共存，一次 updateSection 落盘，避免多次写互相覆盖。 */
export async function saveMcpServerSettings(patch: Partial<McpServerSettings>): Promise<void> {
  await updateSection(mcpServerNamespace(), section => {
    if (patch.enabled !== undefined) section.enabled = patch.enabled
    if (patch.mode !== undefined) section.mode = patch.mode
    if (patch.requireAuth !== undefined) section.requireAuth = patch.requireAuth
  })
}

/** 上下文压缩摘要目标段的 namespace 名（真源 constants compaction.settingsNamespace） */
function compactionNamespace(): string {
  return C().compaction.settingsNamespace
}

/**
 * 读取摘要模型设置（官方 dsh-compaction-basic 的 summarization 对）。
 * 优先级：settings.yaml 用户段（段存在即权威）→ 出厂/工作空间常量对 → 空对（跟随会话路由）。
 * 两项必须成对——只有一边非空的形状非法，按下一优先级处理并留痕（手改 settings.yaml 写坏时
 * 不得把半对下发进插件，否则装配期直接报错）。
 */
export async function getCompactionSummarizer(): Promise<{ provider: string; model: string }> {
  const tunables = C().dsh.compaction
  const factory = tunables.summarizationProvider !== '' && tunables.summarizationModel !== ''
    ? { provider: tunables.summarizationProvider, model: tunables.summarizationModel }
    : { provider: '', model: '' }
  const section = await getSection(compactionNamespace())
  const rawProvider = section.summarizationProvider
  const rawModel = section.summarizationModel
  if (rawProvider === undefined && rawModel === undefined) return factory
  const provider = typeof rawProvider === 'string' ? rawProvider.trim() : undefined
  const model = typeof rawModel === 'string' ? rawModel.trim() : undefined
  if (provider === undefined || model === undefined || (provider === '') !== (model === '')) {
    writeLog('error', 'main', `settings.yaml 摘要模型配置形状非法（两项必须成对），已回退常量配置：namespace=${compactionNamespace()}`)
    return factory
  }
  return { provider, model }
}

/** 写入摘要模型设置（用户显式配置的唯一落盘点；空对 = 恢复官方默认的跟随路由） */
export async function saveCompactionSummarizer(provider: string, model: string): Promise<void> {
  await updateSection(compactionNamespace(), section => {
    section.summarizationProvider = provider
    section.summarizationModel = model
  })
}
