// MCP 配置解析/序列化（official-direct 唯一模式）：服务器配置存 .inkmind/settings.yaml 的
// inkmind-mcp namespace（宿主文件通道，见 settings/runtime-settings.ts），本模块只做
// 形状校验与文本互转——设置页/全局助手工具继续编辑 JSON 文本（UI 契约不变），
// 挂载生命周期在 dsh-runtime（每服务器一个 @deepseek-ai/dsh-mcp-client 插件实例，
// 工具直注 Harness registry 为 mcp__<server>__<tool>，连接/重连/工具世代交换全部官方治理）。
//
// 支持两种传输（官方 dsh-mcp-client 同构）：
// - stdio：command + args + env + cwd（本地子进程，npx/uvx/python 等）
// - streamable-http：url + headers（远程 MCP 服务）
import { C } from '../../shared/app-config.js'
import { getMcpServers, saveMcpServers, settingsFilePath, type McpServerEntry } from '../settings/runtime-settings.js'

/** mcp 配置条目（解析后归一形状；transport 缺省 stdio） */
export type McpServerConfig = McpServerEntry & { transport: 'stdio' | 'streamable-http' }

/** 退出路径专用：等待 MCP 关停的超时上限（毫秒）。真源 defaults/constants.json mcp 段 */
export function getMcpShutdownTimeoutMs(): number {
  return C().mcp.shutdownTimeoutMs
}

/** 配置文件展示路径（设置页「文件：…」提示；official-direct 下即 settings.yaml） */
/** 当前 MCP 配置所在文件（与用户设置同一份 settings.yaml，路径真源 = runtime-settings） */
export async function mcpConfigPath(): Promise<string> {
  return settingsFilePath()
}

/** 当前 MCP 配置原文（JSON 文本，设置页回显用；无配置返回空串） */
export async function readMcpConfigText(): Promise<string> {
  const servers = await getMcpServers()
  if (Object.keys(servers).length === 0) return ''
  return `${JSON.stringify({ servers }, null, 2)}\n`
}

/** headers/env 归一：非字符串值逐个点名丢弃并留痕（静默过滤会让「保存成功」掩盖凭据字段丢失） */
function stringMapOf(serverName: string, field: string, value: unknown): Record<string, string> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
  const out: Record<string, string> = {}
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (typeof item === 'string') out[key] = item
    else console.warn(`[mcp] 服务器 ${serverName} 的 ${field}.${key} 不是字符串，已丢弃`)
  }
  return out
}

/** 单条目归一校验：stdio 需非空 command；streamable-http 需 http(s) url；不合法返回 null（剔除并 warn 留痕） */
function normalizeEntry(name: string, entry: unknown): McpServerConfig | null {  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null
  const record = entry as Record<string, unknown>
  // 未知 transport 值不再静默降级 stdio：拼写错误按 stdio 拉子进程或被剔除都会造成「配置在但不挂载」的静默失效
  let transport: 'stdio' | 'streamable-http'
  if (record.transport === 'streamable-http') transport = 'streamable-http'
  else if (record.transport === 'stdio' || record.transport === undefined) transport = 'stdio'
  else {
    console.warn(`[mcp] 服务器 ${name} transport 值非法（${String(record.transport)}），已剔除`)
    return null
  }
  // disabled 显式存在时必须是布尔：字符串 "true" 曾被静默当作启用，本应暂停的 stdio 子进程
  // 或远程连接会照常拉起。非法值整条剔除，写入入口据此点名拒绝落盘（不静默改变启停语义）
  if (record.disabled !== undefined && typeof record.disabled !== 'boolean') {
    console.warn(`[mcp] 服务器 ${name} disabled 字段必须是布尔（收到 ${String(record.disabled)}），已剔除`)
    return null
  }
  const disabled = record.disabled === true
  if (transport === 'streamable-http') {
    if (typeof record.url !== 'string' || !/^https?:\/\//i.test(record.url.trim())) {
      console.warn(`[mcp] 服务器 ${name} 为 streamable-http 但 url 缺失/非法，已剔除`)
      return null
    }
    return {
      transport,
      url: record.url.trim(),
      headers: stringMapOf(name, 'headers', record.headers),
      disabled,
    }
  }
  if (typeof record.command !== 'string' || !record.command.trim()) {
    console.warn(`[mcp] 服务器 ${name} 为 stdio 但 command 缺失/非法，已剔除`)
    return null
  }
  const rawArgs = Array.isArray(record.args) ? record.args : []
  const args = rawArgs.filter((arg): arg is string => typeof arg === 'string')
  if (args.length !== rawArgs.length) console.warn(`[mcp] 服务器 ${name} 的 args 含非字符串项，已丢弃`)
  return {
    transport,
    command: record.command.trim(),
    args,
    env: stringMapOf(name, 'env', record.env),
    ...(typeof record.cwd === 'string' && record.cwd.trim() ? { cwd: record.cwd.trim() } : {}),
    disabled,
  }
}

/** 服务器映射归一（保存校验口径与挂载 diff 口径共用的单一实现：两处接受结果必须永远一致，
 *  否则「保存通过但挂载剔除」的静默失效会再现）。Object.create(null) 承载：
 *  '__proto__' 键名条目在普通字面量上会经原型 setter 静默丢失 */
function normalizeServerMap(entries: Record<string, unknown>): Record<string, McpServerConfig> {
  const result: Record<string, McpServerConfig> = Object.create(null) as Record<string, McpServerConfig>
  for (const [name, entry] of Object.entries(entries)) {
    const normalized = normalizeEntry(name, entry)
    if (normalized) result[name] = normalized
  }
  return result
}

/** 解析设置页提交的 JSON 文本（宽容口径：非法条目剔除；缺 servers 对象按空处理并留痕） */
export function parseMcpConfig(raw: string): Record<string, McpServerConfig> {
  if (!raw.trim()) return {}
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (err) {
    console.error('[mcp] 配置解析失败（按无服务器处理）:', err)
    return {}
  }
  const servers = (parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>).servers : undefined)
  if (!servers || typeof servers !== 'object' || Array.isArray(servers)) {
    console.warn('[mcp] 配置缺少有效的 servers 对象键（按无服务器处理），请检查配置结构')
    return {}
  }
  return normalizeServerMap(servers as Record<string, unknown>)
}

/** 严格解析（保存入口唯一接受口径）：任何解析/形状/条目错误都抛出中文原因，绝不把
 *  「解析失败」折成空映射再覆盖落盘——一次手误不能清空全部 MCP 服务器配置。 */
export function parseMcpConfigStrict(raw: string): Record<string, McpServerConfig> {
  if (!raw.trim()) return {}
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    throw new Error(`MCP 配置不是合法 JSON：${error instanceof Error ? error.message : '解析失败'}`)
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('MCP 配置必须是 JSON 对象')
  const servers = (parsed as Record<string, unknown>).servers
  if (servers === undefined) throw new Error('MCP 配置缺少 servers 字段')
  if (!servers || typeof servers !== 'object' || Array.isArray(servers)) throw new Error('MCP 配置 servers 必须是对象')
  const accepted = normalizeServerMap(servers as Record<string, unknown>)
  const dropped = Object.keys(servers as Record<string, unknown>).filter(name => !Object.hasOwn(accepted, name))
  if (dropped.length) {
    throw new Error(`MCP 服务器 ${dropped.join('、')} 配置无效：stdio 型须含非空 command 字段，streamable-http 型须含 http(s) url 字段，disabled 须为布尔`)
  }
  return accepted
}

/** 校验设置页文本并落盘 settings.yaml（返回接受口径的解析结果；保存后 settings 事件驱动热重载） */
export async function saveMcpConfigText(raw: string): Promise<Record<string, McpServerConfig>> {
  const accepted = parseMcpConfigStrict(raw)
  await saveMcpServers(accepted)
  return accepted
}

/** 当前生效配置（归一形状，supervisor 挂载 diff 用）：唯一真源是用户配置（settings.yaml）。
 *  降得快 / 朱雀检测已改为宿主内置工具（src/main/tools/*），不再经本通道合成 MCP 服务器配置 */
export async function currentMcpServers(): Promise<Record<string, McpServerConfig>> {
  return normalizeServerMap(await getMcpServers())
}
