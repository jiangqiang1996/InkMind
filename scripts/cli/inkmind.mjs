#!/usr/bin/env node
/**
 * ink-mind CLI 启动器（仓库/开发态用）：以 Electron 二进制加载桌面应用并转发 `--cli` 命令。
 * 打包产物无需本脚本：直接用应用二进制调用即可（`墨灵 --cli <命令>`）。
 *
 * 为什么经 Electron 而不是纯 Node：CLI 与 GUI 共用同一套主进程模块（工作空间解析、
 * safeStorage 凭据、dsh 运行时、许可证台账），这些能力以 Electron 为载体。
 * 注意：需先 `npm run build`（应用入口 out/main/index.js 由 electron-vite 产出）。
 */
import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
let electronPath = null
try {
  electronPath = require('electron')
} catch {
  electronPath = null
}
if (!electronPath || typeof electronPath !== 'string') {
  process.stderr.write('未找到 Electron 运行时：请先在 apps/desktop 执行 npm install 后重试\n')
  process.exit(1)
}

const appRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
// 交互终端（无命令参数且父进程 stdin 是 TTY）：显式标记交互模式。Electron 是 GUI 子系统进程，
// 自己探测 stdin.isTTY 在部分宿主下不可靠；标记后主进程才为 REPL 建行读取器。
const interactive = process.stdin.isTTY === true
const child = spawn(electronPath, [appRoot, '--cli', ...process.argv.slice(2)], {
  stdio: 'inherit',
  env: interactive ? { ...process.env, INKMIND_CLI_INTERACTIVE: '1' } : process.env,
})
child.on('error', error => {
  process.stderr.write(`CLI 启动失败：${error.message}\n`)
  process.exit(1)
})
child.on('exit', code => process.exit(code ?? 1))
