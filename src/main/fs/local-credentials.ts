// 本地凭据（auth.json）读写：用户环境绑定文件集中存放于 .inkmind/local/
// auth.json 由 safeStorage 加密，密文绑定当前用户环境，不可跨用户迁移；
// 因此与其他可迁移配置分离，统一放在 local/ 目录（建议加入版本控制忽略）。
import { join } from 'node:path'
import { existsSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import { writeJson, readJson } from './json-ops.js'
import { SafeStorageHelper } from '../safe-storage.js'
import { C } from '../../shared/app-config.js'
import { writeLog } from '../logger.js'

import { describeError } from '../../shared/error-text.js'
import { replacePlaceholder } from '../../shared/text-template.js'
function getLocalDir(inkmindDir: string): string {
  return join(inkmindDir, C().paths.localDir)
}

/** auth.json 路径（模块内 loadAuthMap/saveAuthMap 自用；导出供单测直调） */
export function getAuthPath(inkmindDir: string): string {
  return join(getLocalDir(inkmindDir), C().paths.authFile)
}

/** auth.json 解析结果判别联合：ok=记录形状（仅留字符串值条目）；invalid=JSON 损坏或非记录形状
 *  （null/数组/数字/字符串——数组同样命中 typeof 'object'，须显式排除）；missing=文件不存在（全新安装的常态，静默）。
 *  ok/invalid 两类失败不区分调用方留痕口径：各自走「保留原文件供手工恢复」路径（密文条目理论上可修复，删除即永久丢失） */
async function parseAuthRecord(filePath: string): Promise<{ kind: 'ok'; entries: Record<string, string> } | { kind: 'invalid' } | { kind: 'missing' }> {
  try {
    const parsed: unknown = await readJson(filePath, null)
    // readJson 对 ENOENT 与解析失败同返默认值：存在性复核区分「文件缺失（静默）」与「内容损坏（告警）」，
    // 缺失是全新安装常态不得刷告警；复核仅在解析失败时触发，正常路径零额外 IO
    if (parsed === null) return existsSync(filePath) ? { kind: 'invalid' } : { kind: 'missing' }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { kind: 'invalid' }
    return {
      kind: 'ok',
      // 仅并入字符串值条目（与 loadApiKeys 消费口径一致），手工改坏的数字/嵌套对象/数组下标不得持久化
      entries: Object.fromEntries(
        Object.entries(parsed as Record<string, unknown>)
          .filter((entry): entry is [string, string] => typeof entry[1] === 'string')
      )
    }
  } catch {
    return { kind: 'invalid' }
  }
}

/**
 * 加载 API Key 映射（只读 local/auth.json）：
 * 文件缺失或内容损坏/非法形状时返回空映射（原文件保留供手工恢复并告警，
 * 密文条目理论上可修复，删除即永久丢失）。
 */
export async function loadAuthMap(inkmindDir: string): Promise<Record<string, string>> {
  // 读取统一走 parseAuthRecord：非记录形状（数组/标量）不得以 Record<string,string> 类型谎报给调用方
  // 读取统一走 readJson（json-ops 单一 IO 入口）：ENOENT 由 parseAuthRecord 归一为 missing，
  // 不做 existsSync 前置门——前置门会让 mock 化的 readJson 不可达（单测经 json-ops 播种凭据）
  const local = await parseAuthRecord(getAuthPath(inkmindDir))
  if (local.kind === 'invalid') {
    writeLog('warn', 'main', 'local/auth.json 损坏或形状非法，保留原文件供手工恢复，本次按空凭据处理')
    return {}
  }
  return local.kind === 'ok' ? local.entries : {}
}

/** 读取并解密 API Key（providerId → 明文） */
export async function loadApiKeys(inkmindDir: string): Promise<Map<string, string>> {
  const encryptedKeys = await loadAuthMap(inkmindDir)
  const keys = new Map<string, string>()
  for (const [providerId, encrypted] of Object.entries(encryptedKeys)) {
    if (typeof encrypted !== 'string' || !encrypted) continue
    try {
      const plain = SafeStorageHelper.decrypt(encrypted)
      if (plain) keys.set(providerId, plain)
    } catch (err) {
      // 跨用户迁移的密文无法解密：跳过（用户需在设置中重新填写 API Key）；
      // 只打 providerId 留痕，绝不打印密文/Key 内容
      writeLog('warn', 'main', `API Key 解密失败 providerId=${providerId}，已跳过：${describeError(err)}`)
    }
  }
  return keys
}

/** 保存 API Key 映射（加密值由调用方提供）：整体覆盖前留痕键集合与条目数变化
 * （仅键名，绝不落密文/明文）——损坏形状先备份并拒绝覆盖，避免静默销毁其它 provider 条目。
 * 调用方 MUST 持 settings/settings-write-queue.ts 的 withSettingsFileLock（读-改-写整档覆盖，
 * 脱离该队列会静默销毁并发写入的条目）。 */
export async function saveAuthMap(inkmindDir: string, auth: Record<string, string>): Promise<void> {
  const filePath = getAuthPath(inkmindDir)
  const previous = await parseAuthRecord(filePath)
  const prevKeys = previous.kind === 'ok' ? Object.keys(previous.entries) : []
  // 损坏原文件先备份再拒绝覆盖。覆盖写会把其它供应商密文静默清空，配置事务与普通保存共用此失败关闭口径。
  if (previous.kind === 'invalid') {
    // 备份「尽力而为」但成功/失败两态都必须落进日志：读失败不得写 0 字节 .bak 冒充有效备份，
    // 写失败不得掩盖原文件仍未被覆盖的事实。
    const raw = await readFile(filePath, 'utf-8').catch((err: unknown): Error => (err instanceof Error ? err : new Error(String(err))))
    if (raw instanceof Error) {
      writeLog('error', 'main', `auth.json 损坏且原文件读取失败，拒绝覆盖：${raw.message}`)
      throw new Error(replacePlaceholder(C().settings.form.transactionCorrupt, '{kind}', 'auth.json'))
    }
    try {
      await writeFile(`${filePath}.bak`, raw, 'utf-8')
      writeLog('warn', 'main', `auth.json 损坏，已备份至 ${filePath}.bak，拒绝覆盖`)
    } catch (err) {
      writeLog('error', 'main', `auth.json 损坏且备份失败，拒绝覆盖：${describeError(err)}`)
      throw new Error(replacePlaceholder(C().settings.form.transactionBackupFailed, '{kind}', 'auth.json'))
    }
    throw new Error(replacePlaceholder(C().settings.form.transactionCorrupt, '{kind}', 'auth.json'))
  }
  await writeJson(filePath, auth)
  const removed = prevKeys.filter(key => !Object.hasOwn(auth, key))
  writeLog('info', 'main', `[local-credentials] auth.json 已覆盖写: 原状态=${previous.kind} 条目数 ${prevKeys.length}→${Object.keys(auth).length}${removed.length > 0 ? `，移除键=${removed.join(',')}` : ''}`)
}
