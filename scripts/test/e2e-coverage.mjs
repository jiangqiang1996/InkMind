#!/usr/bin/env node
// 跨平台 E2E 主进程覆盖率运行入口：等价于 POSIX 的
//   INKMIND_COVERAGE_DIR=coverage/e2e-main playwright test -c tests/e2e/playwright.config.ts
// package.json 里不再使用 Windows 专有的 `set VAR=...&&` 语法。
import { spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = dirname(dirname(dirname(fileURLToPath(import.meta.url))))
const pkgPath = join(root, 'node_modules', '@playwright', 'test', 'package.json')
const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'))
const cli = join(dirname(pkgPath), pkg.bin.playwright)
const child = spawn(process.execPath, [cli, 'test', '-c', 'tests/e2e/playwright.config.ts', ...process.argv.slice(2)], {
  cwd: root,
  stdio: 'inherit',
  env: { ...process.env, INKMIND_COVERAGE_DIR: 'coverage/e2e-main' },
})
child.once('error', error => {
  console.error(`[e2e-coverage] Playwright 启动失败：${error.message}`)
  process.exit(1)
})
child.once('exit', code => process.exit(code ?? 1))
