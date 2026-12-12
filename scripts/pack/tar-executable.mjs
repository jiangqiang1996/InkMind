// tar 可执行文件解析（fetch-node / fetch-koffi 共用）
//
// Windows 下裸 `tar` 按 PATH 解析：PATH 前部若是 Git Bash/MSYS 的 GNU tar，会把
// `C:\...` 当「远程主机:路径」——报「tar (child): Cannot connect to C: resolve failed」，
// System32 自带的 bsdtar 才认盘符。打包链路必须与环境 PATH 无关：win32 显式优先
// System32/tar.exe（缺失才回落 PATH），其余平台维持 PATH 解析。
import { existsSync } from 'node:fs'
import { join } from 'node:path'

export function resolveTarExecutable() {
  if (process.platform === 'win32') {
    const systemTar = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe')
    if (existsSync(systemTar)) return systemTar
  }
  return 'tar'
}
