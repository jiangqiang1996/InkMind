#!/usr/bin/env node
/**
 * 跨平台环境自检（Windows / macOS / Linux 通用）：
 * 检查 Node 运行时、可用的 Chromium 内核浏览器、发布浏览器 profile 与 CDP 端口。
 * 脚本自带极简 CDP 客户端，不需要安装 playwright-core。
 *
 * 用法：
 *   node .inkmind/skills/chapter-upload/scripts/check-env.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { cdpAlive, findBrowserExecutable } from './cdp.mjs';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(SCRIPT_DIR, '..', '..', '..', '..');
const CDP = process.env.MEITUAN_CDP || process.env.FANQIE_CDP || 'http://127.0.0.1:9333';

function line(name, status, note) {
  const tag = status === 'ok' ? '[ OK ]' : status === 'warn' ? '[WARN]' : '[FAIL]';
  console.log(`${tag} ${name} - ${note}`);
}

async function main() {
  console.log('=== 运行环境 ===');
  line('node', 'ok', `${process.version}（${process.platform}/${process.arch}）`);

  console.log('\n=== 浏览器 ===');
  const browser = findBrowserExecutable();
  if (browser) line('chromium browser', 'ok', browser);
  else line('chromium browser', 'fail', '未找到 Edge / Chrome / Chromium；可设置 BROWSER_PATH 或安装浏览器');

  console.log('\n=== 发布浏览器 profile ===');
  const profile = path.join(PROJECT_ROOT, '.cache', 'pw-profile');
  if (fs.existsSync(profile)) line('publish profile', 'ok', profile);
  else line('publish profile', 'warn', '尚未创建；先运行 scripts/open-fanqie-browser.mjs --login 或 scripts/open-meituan-browser.mjs 登录一次');

  console.log('\n=== CDP ===');
  if (await cdpAlive(CDP)) line('CDP', 'ok', CDP);
  else line('CDP', 'warn', `不可达（${CDP}）；先运行 scripts/open-fanqie-browser.mjs 或 scripts/open-meituan-browser.mjs`);

  console.log('');
  const ready = Boolean(browser) && (await cdpAlive(CDP));
  console.log(ready ? 'Ready.' : '存在未就绪项，请按上方提示处理。');
  if (!browser) process.exitCode = 1;
}

main().catch((error) => {
  console.error(`[FAIL] ${error instanceof Error ? error.message : error}`);
  process.exitCode = 1;
});
