// tar 可执行文件解析（fetch-node / fetch-native-variants 共用）：
//
// Windows 下裸 `tar` 走 PATH 解析：PATH 前部若是 Git Bash/MSYS 的 GNU tar，会把
// `C:\...` 当「远程主机:路径」——报「tar (child): Cannot connect to C: resolve failed」，
// System32 自带的 bsdtar 才认盘符。打包链路必须与环境 PATH 无关：win32 显式优先
// System32/tar.exe（缺失才回落 PATH），其余平台维持 PATH 解析。
import { existsSync } from 'node:fs'
import { win32 } from 'node:path'

/**
 * @param {{ platform?: NodeJS.Platform, env?: NodeJS.ProcessEnv, exists?: (path: string) => boolean }} [options]
 *   可注入依赖（单测覆盖 Windows System32 命中/缺失与非 Windows 分支，默认取进程真实值）
 */
export function resolveTarExecutable(options = {}) {
  const platform = options.platform ?? process.platform
  const env = options.env ?? process.env
  const exists = options.exists ?? existsSync
  if (platform === 'win32') {
    const systemTar = win32.join(env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe')
    if (exists(systemTar)) return systemTar
  }
  return 'tar'
}
