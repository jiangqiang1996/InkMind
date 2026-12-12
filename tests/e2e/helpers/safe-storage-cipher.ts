/**
 * API Key 密文生成（e2e 凭据夹具）。
 *
 * auth.json 的读写契约在 SafeStorageHelper：密文 = safeStorage.encryptString(明文).toString('base64')，
 * 读取侧不识别任何明文前缀（`plain:xxx` 形态一律判「密文格式无效」）。Playwright 测试进程是纯
 * Node，拿不到 Electron safeStorage，故起一个一次性 Electron 主进程把明文加密成同形态密文回传。
 *
 * 密文与 profile 绑定（Electron 43 的 safeStorage 按 userData 目录的 Local State 派生密钥）：
 * 同一台机器同一用户下，换一个 --user-data-dir 加密的密文在目标目录解不开（实测 DPAPI 密文
 * 头部同为 v10 但解密报「密文不像是加密过的」）。故 userDataDir 必填，且必须是待测会话的同一
 * userData 目录（launchElectronSession 的 configBase/.inkmind），由调用方先建目录再加密。
 *
 * 系统加密存储不可用时（无 keyring 的 Linux 宿主）返回 null，由调用方整组跳过并给出中文原因。
 */
import { execFile } from 'node:child_process'
import { createRequire } from 'node:module'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { projectRoot } from './electron-session'

/** 一次性 Electron 启动上限：云桌面瞬态（回环握手挂死）需有界化，超时按不可用处理 */
const ENCRYPT_TIMEOUT_MS = 60_000

/** 一次性 Electron 主进程脚本：app ready 后按 safeStorage 可用性输出 CIPHER:<base64> */
const ENCRYPT_MAIN = [
  "const { app, safeStorage } = require('electron')",
  'app.whenReady().then(() => {',
  '  try {',
  "    process.stdout.write(safeStorage.isEncryptionAvailable()",
  "      ? 'CIPHER:' + safeStorage.encryptString(process.argv[2]).toString('base64')",
  "      : 'CIPHER:UNAVAILABLE')",
  '  } catch (error) {',
  "    process.stdout.write('CIPHER:UNAVAILABLE:' + (error && error.message ? error.message : String(error)))",
  '  }',
  '  app.quit()',
  '})',
  '',
].join('\n')

/**
 * 生成 auth.json 可解的 API Key 密文。
 *
 * @param plain 明文 API Key（不落盘，仅进 argv）
 * @param userDataDir 待测会话的 userData 目录：密文按该 profile 派生密钥，跨目录解不开
 * @returns base64 密文；系统加密存储不可用或启动失败返回 null
 */
export async function encryptApiKey(plain: string, userDataDir: string): Promise<string | null> {
  const require = createRequire(join(projectRoot, 'package.json'))
  const electronPath = require('electron') as string
  const dir = await mkdtemp(join(tmpdir(), 'inkmind-e2e-cipher-'))
  const mainJs = join(dir, 'main.js')
  await writeFile(mainJs, ENCRYPT_MAIN, 'utf-8')
  try {
    const stdout = await new Promise<string>((resolve, reject) => {
      execFile(electronPath, [mainJs, plain, `--user-data-dir=${userDataDir}`], { timeout: ENCRYPT_TIMEOUT_MS, windowsHide: true }, (error, out) => {
        if (error) reject(error)
        else resolve(out)
      })
    })
    const cipher = stdout.slice(stdout.indexOf('CIPHER:') + 'CIPHER:'.length).match(/^[A-Za-z0-9+/]+={0,2}/)?.[0]
    return cipher ?? null
  } catch {
    return null
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
}
