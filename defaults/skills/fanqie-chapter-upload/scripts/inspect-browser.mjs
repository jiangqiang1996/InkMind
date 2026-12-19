#!/usr/bin/env node
/**
 * 番茄发布浏览器检查器（只读）
 *
 * 连接已登录的番茄发布浏览器（CDP），打印页面与登录态；
 * 传 --url 时抓取该页面的正文、按钮、输入框，存到项目 .cache/inspect/。
 *
 * 用法（在作品目录执行，或经 InkMind run_skill_script 调用）：
 *   node .inkmind/skills/fanqie-chapter-upload/scripts/inspect-browser.mjs
 *   node .inkmind/skills/fanqie-chapter-upload/scripts/inspect-browser.mjs --url https://fanqienovel.com/main/writer/book-manage
 *   node .inkmind/skills/fanqie-chapter-upload/scripts/inspect-browser.mjs --url ... --html
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from './cdp.mjs';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(SCRIPT_DIR, '..', '..', '..', '..');
const DEFAULT_CDP = process.env.FANQIE_CDP || 'http://127.0.0.1:9333';

function printHelp() {
  console.log(`番茄发布浏览器检查器（只读）

用法：
  node .inkmind/skills/fanqie-chapter-upload/scripts/inspect-browser.mjs [选项]

选项：
  --url <url>     打开并抓取该页面（不传则只列出现有页面与登录态）
  --html          同时保存页面 HTML
  --cdp <url>     CDP 地址，默认 ${DEFAULT_CDP}
  --wait <毫秒>   打开页面后的等待时间，默认 4000
  --help, -h      显示本帮助`);
}

function parseArgs(argv) {
  const out = { cdp: DEFAULT_CDP, url: '', html: false, wait: 4000 };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const value = () => {
      const v = argv[++i];
      if (v === undefined || v.startsWith('--')) throw new Error(`参数 ${arg} 缺少值`);
      return v;
    };
    switch (arg) {
      case '--url': out.url = value(); break;
      case '--cdp': out.cdp = value(); break;
      case '--wait': out.wait = Number(value()); break;
      case '--html': out.html = true; break;
      case '--help':
      case '-h': printHelp(); process.exit(0); break;
      default: throw new Error(`未知参数：${arg}`);
    }
  }
  return out;
}

async function connectCDP(cdp) {
  let last = '';
  for (let i = 1; i <= 3; i++) {
    try {
      return await chromium.connectOverCDP(cdp, { timeout: 45000 });
    } catch (e) {
      last = e instanceof Error ? e.message.split('\n')[0] : String(e);
      if (i < 3) {
        console.log(`[i] CDP 连接第 ${i} 次失败（${last}），等 3 秒重试`);
        await new Promise((resolve) => setTimeout(resolve, 3000));
      }
    }
  }
  throw new Error(
    `连不上发布浏览器（${cdp}）：${last}\n` +
      '先运行技能包内 scripts/open-fanqie-browser.mjs --login（跨平台脚本）启动并登录发布浏览器',
  );
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const browser = await connectCDP(opts.cdp);

  try {
    const ctx = browser.contexts()[0];
    if (!ctx) throw new Error('CDP 已连接但没有浏览器上下文');

    const pages = ctx.pages();
    console.log('=== pages ===');
    for (const page of pages) {
      console.log(`${page.url()}\n  title: ${await page.title().catch(() => '(unknown)')}`);
    }

    const cookies = await ctx.cookies('https://fanqienovel.com');
    const names = cookies.map((cookie) => cookie.name).sort();
    const authish = names.filter((name) => /session|sid|uid|token|passport|account/i.test(name));
    console.log('\n=== cookies ===');
    console.log(`count=${names.length}`);
    console.log(`auth-like: ${authish.join(', ') || '(none)'}`);

    if (!opts.url) return;

    const page = pages.find((p) => p.url().includes('fanqienovel.com')) ?? (await ctx.newPage());
    await page.bringToFront();
    await page.goto(opts.url, { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(opts.wait);

    const text = await page.evaluate(() => document.body.innerText ?? '');
    const info = {
      url: page.url(),
      title: await page.title(),
      text: text.slice(0, 6000),
      buttons: await page.evaluate(() =>
        [...document.querySelectorAll('button, a, [role="button"]')]
          .map((el) => (el instanceof HTMLElement ? el.innerText : el.textContent) ?? '')
          .map((value) => value.replace(/\s+/g, ' ').trim())
          .filter((value) => value && value.length <= 40)
          .slice(0, 120),
      ),
      inputs: await page.evaluate(() =>
        [...document.querySelectorAll('input, textarea')].map((el) => ({
          type: el.type ?? '',
          placeholder: el.placeholder ?? '',
          value: String(el.value ?? '').slice(0, 80),
        })),
      ),
    };

    const dir = path.join(PROJECT_ROOT, '.cache', 'inspect');
    fs.mkdirSync(dir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const base = path.join(dir, stamp);
    fs.writeFileSync(`${base}.json`, JSON.stringify(info, null, 2), 'utf8');
    if (opts.html) fs.writeFileSync(`${base}.html`, await page.content(), 'utf8');

    console.log('\n=== page ===');
    console.log(JSON.stringify(info, null, 2));
    console.log(`\n[i] saved: ${base}.json${opts.html ? ' + .html' : ''}`);
  } finally {
    await browser.close();
  }
}

main().catch((error) => {
  console.error(`[x] ${error instanceof Error ? error.message : error}`);
  process.exit(1);
});
