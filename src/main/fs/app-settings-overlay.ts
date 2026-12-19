// 设置覆盖层（constants.json）update_app_settings 的统一读-校验-深合并-落盘实现：
// 全局助手确认卡执行器（ipc/global-assistant）与对外 MCP 直执行体（workspace-tools/governance-ops）
// 共用同一份校验、合并、损坏备份与热重载口径，消除两套实现漂移（一处深合并/备份/校验，另一处漏项）。
import { dirname, join } from 'node:path'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { C } from '../../shared/app-config.js'
import { CONSTANTS_FILE, INKMIND_DIR } from '../../shared/protocol.js'
import { isLoaderProtectedConfigPath, overrideValueMismatch, reloadAppConstants } from '../app-config.js'
import { writeJson } from './json-ops.js'
import { getWorkspaceRoot } from './workspace-init.js'
import { withSettingsFileLock } from '../settings/settings-write-queue.js'
import { writeLog } from '../logger.js'
import { describeError } from '../../shared/error-text.js'

/** 覆盖层写入成功后需要刷新的渲染配置域（全量刷新，无法细分实际变更域） */
export const APP_SETTINGS_BROADCAST_KINDS = [
  'selectionActions',
  'agentSuggestions',
  'skillBindings',
  'modelBindings',
  'fontSizes',
] as const

export type AppSettingsBroadcastKind = typeof APP_SETTINGS_BROADCAST_KINDS[number]

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

/** 递归巡检 patch 对象值内的所有嵌套键（含数组元素）：危险原型键与装载期安全锚点一律拒绝 */
function inspectPatchValuePaths(value: unknown, basePath: string): { kind: 'danger' | 'protected'; key: string } | null {
  if (Array.isArray(value)) {
    for (const [index, child] of value.entries()) {
      const nested = inspectPatchValuePaths(child, `${basePath}[${index}]`)
      if (nested) return nested
    }
    return null
  }
  if (!isPlainObject(value)) return null
  for (const [childKey, child] of Object.entries(value)) {
    const path = `${basePath}.${childKey}`
    if (childKey === '__proto__' || childKey === 'constructor' || childKey === 'prototype') return { kind: 'danger', key: path }
    if (isLoaderProtectedConfigPath(path)) return { kind: 'protected', key: path }
    const nested = inspectPatchValuePaths(child, path)
    if (nested) return nested
  }
  return null
}

/** 读取 patch 键的当前生效值（C() 合并快照）：点路径逐段下钻（Object.hasOwn，不走原型链） */
function readCurrentConfigValue(dottedKey: string): unknown {
  let current: unknown = C()
  for (const segment of dottedKey.split('.')) {
    if (Array.isArray(current)) throw new Error(`键路径穿过数组元素，不支持按下标修改: ${dottedKey}`)
    if (!current || typeof current !== 'object' || !Object.hasOwn(current, segment)) {
      throw new Error(`键不存在: ${dottedKey}（请核对配置键拼写；不支持新增键）`)
    }
    current = (current as Record<string, unknown>)[segment]
  }
  return current
}

/** 校验并规范化 patch（键 trim、危险段/受保护键/装载期锚点/未知键/形态不符均在建卡与执行两侧同口径拒绝） */
export function validateAppSettingsPatch(rawPatch: unknown): Record<string, unknown> {
  if (!isPlainObject(rawPatch)) throw new Error('patch 必须是 JSON 对象')
  const entries = Object.entries(rawPatch)
  if (entries.length === 0) throw new Error('patch 不能为空')
  const protectedKeys = new Set(C().globalAssistant.protectedConfigKeys)
  const normalized: Record<string, unknown> = {}
  for (const [rawKey, value] of entries) {
    const key = rawKey.trim()
    const segments = key.split('.')
    if (!key || segments.some(segment => !segment)) throw new Error(`键路径无效: ${rawKey}`)
    if (segments.some(segment => segment === '__proto__' || segment === 'constructor' || segment === 'prototype')) {
      throw new Error(`键 ${key} 含危险段（__proto__/constructor/prototype），拒绝修改`)
    }
    const top = segments[0]
    if (protectedKeys.has(top) || isLoaderProtectedConfigPath(key)) {
      throw new Error(`键 ${key} 属受保护配置，拒绝修改`)
    }
    const nestedIssue = inspectPatchValuePaths(value, key)
    if (nestedIssue?.kind === 'danger') {
      throw new Error(`键 ${nestedIssue.key} 含危险段（__proto__/constructor/prototype），拒绝修改`)
    }
    if (nestedIssue) throw new Error(`键 ${nestedIssue.key} 属受保护配置，拒绝修改`)
    const current = readCurrentConfigValue(key)
    const mismatch = overrideValueMismatch(current, value, key, { strictUnknownKeys: true })
    if (mismatch) throw new Error(`新值形态与当前配置不符（${mismatch}），请修正后重试`)
    normalized[key] = value
  }
  return normalized
}

/** 严格读取 constants 覆盖层：仅 ENOENT 视为空配置，JSON/形状损坏先备份 .bak 再拒绝覆盖 */
async function readOverlayStrict(filePath: string): Promise<Record<string, unknown>> {
  let raw: string
  try {
    raw = await readFile(filePath, 'utf8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return {}
    throw new Error(`${C().globalAssistant.settingsOverlayCorrupt}：${describeError(err)}`)
  }
  // 空文件/纯空白视作无覆盖（手工清空或初始化占位，无既有数据可保留）
  if (!raw.trim()) return {}
  let parsed: unknown
  try {
    parsed = JSON.parse(raw) as unknown
  } catch (err) {
    try {
      await mkdir(dirname(filePath), { recursive: true })
      await writeFile(`${filePath}.bak`, raw, 'utf8')
      writeLog('warn', 'main', `设置覆盖层 JSON 损坏，已备份至 ${filePath}.bak，拒绝覆盖`)
    } catch (backupError) {
      writeLog('error', 'main', `设置覆盖层 JSON 损坏且备份失败，拒绝覆盖：${String(backupError)}`)
      throw new Error(C().globalAssistant.settingsOverlayBackupFailed)
    }
    throw new Error(`${C().globalAssistant.settingsOverlayCorrupt}：${describeError(err)}`)
  }
  if (!isPlainObject(parsed)) {
    try {
      await mkdir(dirname(filePath), { recursive: true })
      await writeFile(`${filePath}.bak`, raw, 'utf8')
      writeLog('warn', 'main', `设置覆盖层形状非法，已备份至 ${filePath}.bak，拒绝覆盖`)
    } catch (backupError) {
      writeLog('error', 'main', `设置覆盖层形状非法且备份失败，拒绝覆盖：${String(backupError)}`)
      throw new Error(C().globalAssistant.settingsOverlayBackupFailed)
    }
    throw new Error(C().globalAssistant.settingsOverlayShapeInvalid)
  }
  return parsed
}

/** 对象值按同层键深合并（保留覆盖层既有兄弟键），避免 patch 子对象时把先前保存的兄弟覆盖丢掉 */
function mergeObjectPatch(target: Record<string, unknown>, patch: Record<string, unknown>): void {
  for (const [key, value] of Object.entries(patch)) {
    const existing = target[key]
    if (isPlainObject(existing) && isPlainObject(value)) mergeObjectPatch(existing, value)
    else target[key] = value
  }
}

/** 点路径逐段下钻写入（中间段非对象即抛，防止 patch 破坏既有结构） */
function deepSetPatch(target: Record<string, unknown>, patch: Record<string, unknown>): void {
  for (const [key, value] of Object.entries(patch)) {
    const segments = key.split('.')
    let node = target
    for (const segment of segments.slice(0, -1)) {
      const next = node[segment]
      if (next === undefined) node[segment] = {}
      else if (!isPlainObject(next)) throw new Error(`设置键路径冲突（${segment} 不是对象）: ${key}`)
      node = node[segment] as Record<string, unknown>
    }
    const leaf = segments[segments.length - 1]
    const existing = node[leaf]
    if (isPlainObject(existing) && isPlainObject(value)) mergeObjectPatch(existing, value)
    else node[leaf] = value
  }
}

/** 统一执行 update_app_settings：校验 → 设置文件写锁内严格读覆盖层 → 深合并 → 原子写 → 重载常量 */
export async function applyAppSettingsOverlay(rawPatch: unknown): Promise<{ keys: string[]; patch: Record<string, unknown>; overlayPath: string }> {
  const patch = validateAppSettingsPatch(rawPatch)
  const keys = Object.keys(patch)
  return withSettingsFileLock(async () => {
    const root = await getWorkspaceRoot()
    if (!root) throw new Error(C().uiMessages.workspaceNotReady)
    const overlayPath = join(root, INKMIND_DIR, CONSTANTS_FILE)
    const overlay = await readOverlayStrict(overlayPath)
    deepSetPatch(overlay, patch)
    await writeJson(overlayPath, overlay)
    reloadAppConstants()
    return { keys, patch, overlayPath }
  })
}
