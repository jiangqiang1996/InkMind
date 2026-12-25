#!/usr/bin/env node
/**
 * 跨平台打开番茄作家后台浏览器（Windows / macOS / Linux 通用）。
 *
 * 使用独立的浏览器 profile 启动 Edge / Chrome / Chromium 并开放 CDP 端口：
 *   - 默认 CDP：http://127.0.0.1:9333
 *   - 默认 profile：<工作空间>/.cache/pw-profile
 *   - 首次使用加 --login 打开登录页，在该浏览器窗口登录一次即可（登录态保存在 profile 中）
 *
 * 用法：
 *   node .inkmind/skills/chapter-upload/scripts/open-fanqie-browser.mjs --login
 *   node .inkmind/skills/chapter-upload/scripts/open-fanqie-browser.mjs --port 9333
 *   node .inkmind/skills/chapter-upload/scripts/open-fanqie-browser.mjs --browser "/path/to/chrome"
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { cdpAlive, findBrowserExecutable } from './cdp.mjs';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(SCRIPT_DIR, '..', '..', '..', '..');
const LOGIN_URL = 'https://fanqienovel.com/main/writer/login';
const HOME_URL = 'https://fanqienovel.com/main/writer/home';
const MEITUAN_CREATE_URL = 'https://wawawriter.com/submission/create';

const HELP = `跨平台打开小说发布浏览器（CDP，Windows / macOS / Linux 通用）

用法：
  node scripts/open-fanqie-browser.mjs [选项]

选项：
  --port <n>         CDP 端口，默认 9333（也可用环境变量 FANQIE_CDP 指定完整地址）
  --profile <目录>   浏览器 profile 目录，默认 <工作空间>/.cache/pw-profile
  --browser <路径>   显式指定 Edge / Chrome / Chromium 可执行文件路径
  --login            打开番茄作家后台登录页
  --platform <p>     平台：fanqie（默认）/ meituan / both；美团打开蛙蛙写作投稿创建页
  --cdp <url>        直接指定 CDP 地址（默认 http://127.0.0.1:9333）
  --help, -h         显示本帮助
`;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function parseArgs(argv) {
  const opts = {
    port: 9333,
    cdp: '',
    profile: path.join(PROJECT_ROOT, '.cache', 'pw-profile'),
    browser: '',
    login: false,
    platform: 'fanqie',
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const value = () => {
      const v = argv[++i];
      if (v === undefined || v.startsWith('--')) throw new Error(`参数 ${arg} 缺少值`);
      return v;
    };
    switch (arg) {
      case '--port': opts.port = Number(value()); break;
      case '--cdp': opts.cdp = value(); break;
      case '--profile': opts.profile = path.resolve(value()); break;
      case '--browser': opts.browser = value(); break;
      case '--login': opts.login = true; break;
      case '--platform':
        opts.platform = String(value()).toLowerCase();
        if (!['fanqie', 'meituan', 'both'].includes(opts.platform)) {
          throw new Error(`--platform 只支持 fanqie / meituan / both，收到：${opts.platform}`);
        }
        break;
      case '--help':
      case '-h': opts.help = true; break;
      default: throw new Error(`未知参数：${arg}`);
    }
  }
  if (!Number.isInteger(opts.port) || opts.port <= 0 || opts.port > 65535) {
    throw new Error(`--port 必须是 1-65535 的整数，收到：${opts.port}`);
  }
  if (!opts.cdp) opts.cdp = process.env.FANQIE_CDP || `http://127.0.0.1:${opts.port}`;
  return opts;
}

async function openTab(cdp, url) {
  const base = cdp.replace(/\/$/, '');
  try {
    const res = await fetch(`${base}/json/new?${encodeURIComponent(url)}`, { method: 'PUT', signal: AbortSignal.timeout(10_000) });
    if (res.ok) return true;
  } catch { /* fallback */ }
  try {
    const res = await fetch(`${base}/json/new?${encodeURIComponent(url)}`, { method: 'GET', signal: AbortSignal.timeout(10_000) });
    return res.ok;
  } catch {
    return false;
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(HELP.trim());
    return;
  }
  const fanqieTarget = opts.login ? LOGIN_URL : HOME_URL;
  const targets = opts.platform === 'meituan'
    ? [MEITUAN_CREATE_URL]
    : opts.platform === 'both'
      ? [fanqieTarget, MEITUAN_CREATE_URL]
      : [fanqieTarget];
  const cdp = opts.cdp.replace(/\/$/, '');
  let alive = await cdpAlive(cdp);
  let launched = false;

  if (!alive) {
    const browser = opts.browser
      ? opts.browser
      : findBrowserExecutable();
    if (!browser || !fs.existsSync(browser)) {
      console.error('[FAIL] 找不到可用的 Chromium 内核浏览器（Edge / Chrome / Chromium）。');
      console.error('       请安装浏览器，或用 --browser <可执行文件路径> / 环境变量 BROWSER_PATH 显式指定。');
      process.exitCode = 1;
      return;
    }
    fs.mkdirSync(opts.profile, { recursive: true });
    const args = [
      `--user-data-dir=${opts.profile}`,
      `--remote-debugging-port=${new URL(cdp).port || '9333'}`,
      '--remote-allow-origins=*',
      '--no-first-run',
      '--no-default-browser-check',
    ];
    if (process.platform === 'linux' && typeof process.getuid === 'function' && process.getuid() === 0) args.push('--no-sandbox');
    args.push(...targets);
    console.log(`[INFO] browser : ${browser}`);
    console.log(`[INFO] profile : ${opts.profile}`);
    console.log(`[INFO] cdp     : ${cdp}`);
    for (const target of targets) console.log(`[INFO] page    : ${target}`);
    const child = spawn(browser, args, { detached: true, stdio: 'ignore' });
    child.unref();
    launched = true;
    for (let i = 0; i < 60; i++) {
      await sleep(500);
      if (await cdpAlive(cdp)) {
        alive = true;
        break;
      }
    }
  } else {
    console.log(`[INFO] CDP 已在运行：${cdp}`);
    console.log(`[INFO] profile : ${opts.profile}`);
    for (const target of targets) {
      console.log(`[INFO] page    : ${target}`);
      await openTab(cdp, target);
    }
  }

  if (!alive) {
    console.error(`[FAIL] ${cdp} 在 30 秒内没有就绪。端口可能被占用，请关闭占用该端口的浏览器或换 --port。`);
    process.exitCode = 3;
    return;
  }

  if (launched) console.log(`[ OK ] CDP ready: ${cdp}`);
  console.log('');
  if (opts.platform === 'meituan') {
    console.log('首次使用请在这个浏览器窗口登录蛙蛙写作（美团小说投稿）：');
    console.log(`  ${MEITUAN_CREATE_URL}`);
  } else if (opts.platform === 'both') {
    console.log('首次使用请在这个浏览器窗口分别登录：');
    console.log(`  番茄小说：${LOGIN_URL}`);
    console.log(`  美团 / 蛙蛙写作：${MEITUAN_CREATE_URL}`);
  } else {
    console.log('首次使用请在这个浏览器窗口登录番茄作家后台：');
    console.log(`  ${LOGIN_URL}`);
  }
  console.log('');
  console.log('登录态保存在 profile（两个平台可共用同一 profile 共存）：');
  console.log(`  ${opts.profile}`);
  console.log('');
  console.log('验证（新终端或经 run_skill_script 调用）：');
  console.log(opts.platform === 'meituan' ? '  scripts/meituan-publish.mjs --inspect' : '  scripts/check-env.mjs');
}

main().catch((error) => {
  console.error(`[FAIL] ${error instanceof Error ? error.message : error}`);
  process.exitCode = 1;
});
