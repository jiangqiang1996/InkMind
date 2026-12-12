// 对外 MCP 服务端接入令牌（userData 下 SafeStorage 加密；缺失首次生成）
//
// 设计：外部 AI 软件经本机 HTTP 调用墨灵能力，令牌是默认凭据（可在设置面板显式关闭认证）。生成用 CSPRNG，
// 落盘走 safeStorage（不可用时明文降级并留痕，与其它敏感凭据同款取舍），
// 读侧解密失败按「无有效令牌」处理并重新生成——坏令牌静默沿用会让外部接入持续 401 且无从排查。
import { randomBytes, randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { readFile, writeFile, rename, unlink } from 'node:fs/promises'
import { C } from '../../shared/app-config.js'
import { SafeStorageHelper } from '../safe-storage.js'
import { writeLog } from '../logger.js'

/** 令牌文件路径（userData 下，文件名真源 constants.mcpServer.tokenFileName） */
export function mcpTokenPath(userDataDir: string): string {
  return join(userDataDir, C().mcpServer.tokenFileName)
}

async function writeTokenFile(path: string, token: string): Promise<void> {
  const stored = SafeStorageHelper.isAvailable() ? SafeStorageHelper.encrypt(token) : token
  if (!SafeStorageHelper.isAvailable()) {
    writeLog('warn', 'mcp-server', `safeStorage 不可用，令牌以明文落盘：${path}`)
  }
  // 原子替换：断电/崩溃不留半截令牌文件（下次启动读失败即重新生成，故不至于锁死外部接入）。
  // 临时名必须唯一：固定 `.tmp` 在并发 ensure/rotate 时会互相覆盖，让内存返回值与磁盘令牌分叉。
  const temp = `${path}.${randomUUID()}.tmp`
  await writeFile(temp, stored, { encoding: 'utf-8', flag: 'wx' })
  try {
    await rename(temp, path)
  } catch (error) {
    await unlink(temp).catch(() => undefined)
    throw error
  }
}

/**
 * 读取令牌；缺失或解密失败即重新生成并落盘。
 * 返回明文令牌（仅本进程内用于比对 Bearer 头）。
 */
export async function ensureMcpToken(userDataDir: string): Promise<string> {
  const path = mcpTokenPath(userDataDir)
  let token: string | null = null
  try {
    const raw = (await readFile(path, 'utf-8')).trim()
    if (raw) token = SafeStorageHelper.isAvailable() ? SafeStorageHelper.decrypt(raw) : raw
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code !== 'ENOENT') {
      writeLog('warn', 'mcp-server', `令牌文件不可读，已重新生成：${code ?? 'unknown'}`)
    }
    token = null
  }
  if (token && token.trim()) return token.trim()
  const fresh = randomBytes(C().mcpServer.tokenBytes).toString('base64url')
  await writeTokenFile(path, fresh)
  writeLog('info', 'mcp-server', `已生成新的接入令牌：${path}`)
  return fresh
}

/** 轮换令牌（旧令牌立即失效，外部 AI 软件需重新填入） */
export async function rotateMcpToken(userDataDir: string): Promise<string> {
  const token = randomBytes(C().mcpServer.tokenBytes).toString('base64url')
  await writeTokenFile(mcpTokenPath(userDataDir), token)
  writeLog('info', 'mcp-server', '接入令牌已轮换')
  return token
}