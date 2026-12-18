#!/usr/bin/env node
// 跨平台开发启动器：Windows 先把控制台切到 UTF-8 代码页（chcp 是 cmd 内建，POSIX 不存在），
// 再以当前 Node 直接拉起 electron-vite 的 CLI（不依赖 shell / 平台特定的 .bin 包装）。
import { spawn, spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
if (process.platform === 'win32') {
  spawnSync('cmd', ['/c', 'chcp', '65001'], { stdio: 'ignore' })
}

const pkgPath = join(root, 'node_modules', 'electron-vite', 'package.json')
const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'))
const cli = join(dirname(pkgPath), pkg.bin['electron-vite'])
const child = spawn(process.execPath, [cli, 'dev', ...process.argv.slice(2)], {
  cwd: root,
  stdio: 'inherit',
  env: process.env,
})
child.once('error', error => {
  console.error(`[dev] electron-vite 启动失败：${error.message}`)
  process.exit(1)
})
child.once('exit', code => process.exit(code ?? 1))
