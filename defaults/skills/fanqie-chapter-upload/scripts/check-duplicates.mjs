#!/usr/bin/env node
/**
 * 番茄章节编号检查器（只读）
 *
 * 检查本地正文目录和线上作品是否存在：
 *   - 重复章节编号（按标题里的「第N章」，缺失时回退文件名前缀）
 *   - 文件名章号与标题章号不一致
 *   - 重复标题主体（番茄判重会忽略「第N章」）
 *   - 1 到最大章号之间的缺号
 *   - 本地/线上章节号差异
 *
 * 不会修改本地文件，也不会修改线上章节。
 *
 * 用法：
 *   node .inkmind/skills/fanqie-chapter-upload/scripts/check-duplicates.mjs \
 *     --book "<书名>" \
 *     --dir "<正文目录>"
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, ensureCdp } from './cdp.mjs';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(SCRIPT_DIR, '..', '..', '..', '..');
const DEFAULT_CDP = 'http://127.0.0.1:9333';
const DEFAULT_PROFILE = path.join(PROJECT_ROOT, '.cache', 'pw-profile');
const FANQIE_HOME = 'https://fanqienovel.com/main/writer/home';

function parseArgs(argv) {
  const opts = {
    book: '',
    bookId: '',
    dir: path.join(process.cwd(), '正文'),
    cdp: process.env.FANQIE_CDP || DEFAULT_CDP,
    profile: DEFAULT_PROFILE,
    launch: true,
    json: false,
    strict: false,
    verbose: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const value = () => {
      const v = argv[++i];
      if (v === undefined || v.startsWith('--')) throw new Error(`参数 ${arg} 缺少值`);
      return v;
    };
    switch (arg) {
      case '--book': opts.book = value(); break;
      case '--book-id': opts.bookId = value(); break;
      case '--dir': opts.dir = value(); break;
      case '--cdp': opts.cdp = value(); break;
      case '--profile': opts.profile = path.resolve(value()); break;
      case '--no-launch': opts.launch = false; break;
      case '--json': opts.json = true; break;
      case '--strict': opts.strict = true; break;
      case '--verbose': opts.verbose = true; break;
      case '--help':
      case '-h':
        console.log(`用法：check-duplicates.mjs --book <书名> --dir <正文目录> [--book-id <id>] [--json] [--strict]`);
        process.exit(0);
        break;
      default: throw new Error(`未知参数：${arg}`);
    }
  }
  return opts;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const norm = (s) => String(s ?? '').replace(/\s+/g, '').trim();

const CN_DIGITS = { 零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
const CN_UNITS = { 十: 10, 百: 100, 千: 1000 };
function cnToNumber(text) {
  let total = 0;
  let section = 0;
  let number = 0;
  for (const ch of text) {
    if (ch in CN_DIGITS) number = CN_DIGITS[ch];
    else if (ch in CN_UNITS) { section += (number || 1) * CN_UNITS[ch]; number = 0; }
    else if (ch === '万') { total += (section + number) * 10000; section = 0; number = 0; }
  }
  return total + section + number;
}

function chapterNoFromTitle(title) {
  const text = String(title ?? '');
  let m = text.match(/^第\s*0*(\d+)\s*章/);
  if (m) return Number(m[1]);
  m = text.match(/^第\s*([一二三四五六七八九十百千零〇两]+)\s*章/);
  if (m) {
    const n = cnToNumber(m[1]);
    return n > 0 ? n : null;
  }
  return null;
}

function chapterNoFromFile(file) {
  const m = path.basename(file).match(/^(\d{1,6})(?:[\s\-_.]|$)/);
  return m ? Number(m[1]) : null;
}

function splitChapterTitle(title) {
  const text = String(title ?? '').trim();
  const m = text.match(/^(第\s*(?:\d+|[一二三四五六七八九十百千零〇两]+)\s*章)\s*(.*)$/);
  if (m) return { prefix: m[1], subtitle: m[2].trim() };
  return { prefix: '', subtitle: text };
}

function subtitleKey(title) {
  return norm(splitChapterTitle(title).subtitle);
}

function walkTxt(dir) {
  const out = [];
  const walk = (current) => {
    const entries = fs.readdirSync(current, { withFileTypes: true })
      .filter((e) => !e.name.startsWith('.'))
      .sort((a, b) => a.name.localeCompare(b.name, 'zh-CN', { numeric: true }));
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && entry.name.toLowerCase().endsWith('.txt')) out.push(full);
    }
  };
  walk(dir);
  return out;
}

function groupBy(items, keyFn) {
  const map = new Map();
  for (const item of items) {
    const key = keyFn(item);
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(item);
  }
  return map;
}

function duplicateGroups(items, keyFn) {
  const map = groupBy(items, keyFn);
  return [...map.entries()]
    .filter(([key, list]) => key && list.length > 1)
    .map(([key, list]) => ({ key, items: list }));
}

function missingNumbers(items, min = 1, max = null) {
  if (max == null) {
    max = items.reduce((m, item) => Math.max(m, item.effectiveNo ?? 0), 0);
  }
  const present = new Set(items.map((item) => item.effectiveNo).filter((n) => n != null));
  const missing = [];
  for (let i = min; i <= max; i++) if (!present.has(i)) missing.push(i);
  return missing;
}

async function connectPage(opts) {
  const browser = await chromium.connectOverCDP(opts.cdp, { timeout: 60_000 });
  const ctx = browser.contexts()[0];
  let page = ctx.pages().find((p) => p.url().includes('fanqienovel.com')) ?? (await ctx.newPage());
  if (!page.url().includes('fanqienovel.com')) {
    await page.goto(FANQIE_HOME, { waitUntil: 'domcontentloaded', timeout: 60_000 });
  }
  await page.bringToFront();
  await page.waitForTimeout(500);
  return { browser, page };
}

function createApi(page) {
  return {
    async get(url) {
      const out = await page.evaluate(async (url) => {
        const res = await fetch(url, { credentials: 'include' });
        const text = await res.text();
        let json = null;
        try { json = JSON.parse(text); } catch { /* ignore */ }
        return { status: res.status, json, text: json ? undefined : text.slice(0, 500) };
      }, url);
      if (!out.json) throw new Error(`接口返回非 JSON（HTTP ${out.status}）：${out.text || ''}`);
      if (out.json.code !== 0) throw new Error(out.json.message || `接口 code=${out.json.code}`);
      return out.json;
    },
  };
}

async function getPagedList(api, endpoint, params, key) {
  const all = [];
  let total = null;
  for (let pageIndex = 0; pageIndex < 50; pageIndex++) {
    const query = new URLSearchParams({
      ...Object.fromEntries(Object.entries(params).map(([k, v]) => [k, String(v)])),
      page_index: String(pageIndex),
      page_count: '100',
    });
    const json = await api.get(`${endpoint}?${query.toString()}`);
    const data = json?.data ?? {};
    const items = data[key] ?? [];
    if (total == null) total = Number(data.total_count ?? items.length);
    all.push(...items);
    if (all.length >= total || items.length === 0) break;
  }
  const seen = new Set();
  return all.filter((item) => {
    if (!item?.item_id || seen.has(item.item_id)) return false;
    seen.add(item.item_id);
    return true;
  });
}

async function resolveBook(api, opts) {
  const json = await api.get('/api/author/book/book_list/v0/?page_index=0&page_count=50&image_fmt_list=270x480');
  const books = json?.data?.book_list ?? [];
  if (opts.bookId) {
    const found = books.find((b) => String(b.book_id) === String(opts.bookId));
    return { id: String(opts.bookId), name: found?.book_name ?? `book-${opts.bookId}` };
  }
  if (!opts.book) throw new Error('请用 --book 或 --book-id 指定作品');
  const found = books.find((b) => b.book_name === opts.book);
  if (!found) {
    throw new Error(`没有找到作品「${opts.book}」。当前账号作品：\n- ${books.map((b) => `${b.book_name}（${b.book_id}）`).join('\n- ')}`);
  }
  return { id: found.book_id, name: found.book_name };
}

async function getOnlineChapters(api, bookId) {
  const volumesJson = await api.get(`/api/author/volume/volume_list/v1?book_id=${encodeURIComponent(bookId)}`);
  const volumes = volumesJson?.data?.volume_list ?? [];
  const all = [];
  for (const volume of volumes) {
    const items = await getPagedList(api, '/api/author/chapter/chapter_list/v1', {
      book_id: bookId,
      volume_id: volume.volume_id,
      sort: '',
    }, 'item_list');
    for (const item of items) {
      all.push({
        itemId: item.item_id,
        title: item.title,
        volumeId: volume.volume_id,
        volumeName: volume.volume_name,
        chapterNo: chapterNoFromTitle(item.title),
      });
    }
  }
  return { volumes, chapters: all };
}

function detailLocal(items) {
  return items.map((item) => `${item.file} | ${item.title}`);
}
function detailOnline(items) {
  return items.map((item) => `${item.volumeName} | ${item.title}`);
}

function printDuplicate(label, groups, detailFn) {
  if (!groups.length) return;
  console.log(`\n${label}：`);
  for (const group of groups) {
    console.log(`- ${group.key}`);
    for (const line of detailFn(group.items)) console.log(`  ${line}`);
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const dir = path.resolve(opts.dir);
  if (!fs.existsSync(dir)) throw new Error(`正文目录不存在：${dir}`);

  const files = walkTxt(dir);
  const local = files.map((file) => {
    const raw = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
    const title = raw.split('\n')[0].replace(/\r$/, '');
    const titleNo = chapterNoFromTitle(title);
    const fileNo = chapterNoFromFile(file);
    return {
      file: path.relative(dir, file),
      title,
      titleNo,
      fileNo,
      effectiveNo: titleNo ?? fileNo,
    };
  }).sort((a, b) => (a.effectiveNo ?? 999999) - (b.effectiveNo ?? 999999));

  await ensureCdp(opts);
  const { browser, page } = await connectPage(opts);
  const api = createApi(page);
  try {
    const book = await resolveBook(api, opts);
    const onlineResult = await getOnlineChapters(api, book.id);
    const online = onlineResult.chapters;
    for (const item of online) item.effectiveNo = item.chapterNo;

    const localDupNos = duplicateGroups(local, (item) => item.effectiveNo)
      .map((g) => ({ key: `第${g.key}章`, items: g.items }));
    const onlineDupNos = duplicateGroups(online, (item) => item.effectiveNo)
      .map((g) => ({ key: `第${g.key}章`, items: g.items }));
    const localDupTitles = duplicateGroups(local, (item) => subtitleKey(item.title));
    const onlineDupTitles = duplicateGroups(online, (item) => subtitleKey(item.title));
    const localMismatch = local.filter((item) => item.titleNo != null && item.fileNo != null && item.titleNo !== item.fileNo);
    const localMissing = missingNumbers(local);
    const onlineMissing = missingNumbers(online);
    const localNos = new Set(local.map((item) => item.effectiveNo).filter((n) => n != null));
    const onlineNos = new Set(online.map((item) => item.effectiveNo).filter((n) => n != null));
    const onlyLocal = [...localNos].filter((n) => !onlineNos.has(n)).sort((a, b) => a - b);
    const onlyOnline = [...onlineNos].filter((n) => !localNos.has(n)).sort((a, b) => a - b);

    const ok = localDupNos.length === 0
      && onlineDupNos.length === 0
      && localDupTitles.length === 0
      && onlineDupTitles.length === 0
      && localMismatch.length === 0
      && (!opts.strict || (localMissing.length === 0 && onlineMissing.length === 0 && onlyLocal.length === 0 && onlyOnline.length === 0));

    const result = {
      ok,
      book,
      dir,
      local: {
        count: local.length,
        uniqueNumbers: localNos.size,
        duplicateNumbers: localDupNos,
        filenameTitleMismatch: localMismatch.map((item) => ({ file: item.file, title: item.title, titleNo: item.titleNo, fileNo: item.fileNo })),
        duplicateTitleBodies: localDupTitles,
        missingNumbers: localMissing,
      },
      online: {
        count: online.length,
        uniqueNumbers: onlineNos.size,
        duplicateNumbers: onlineDupNos,
        duplicateTitleBodies: onlineDupTitles,
        missingNumbers: onlineMissing,
      },
      onlyLocalNumbers: onlyLocal,
      onlyOnlineNumbers: onlyOnline,
    };

    if (opts.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log('=== 章节编号检查 ===');
      console.log(`本地：${local.length} 章，唯一编号 ${localNos.size} 个，最大章号 ${Math.max(0, ...localNos)}`);
      console.log(`线上：${online.length} 章，唯一编号 ${onlineNos.size} 个，最大章号 ${Math.max(0, ...onlineNos)}`);
      printDuplicate('本地重复章节编号', localDupNos, detailLocal);
      printDuplicate('线上重复章节编号', onlineDupNos, detailOnline);
      printDuplicate('本地重复标题主体', localDupTitles, detailLocal);
      printDuplicate('线上重复标题主体', onlineDupTitles, detailOnline);
      if (localMismatch.length) {
        console.log('\n文件名章号与标题章号不一致：');
        for (const item of localMismatch) {
          console.log(`- ${item.file}：文件名 ${item.fileNo} / 标题 ${item.titleNo}（${item.title}）`);
        }
      }
      if (localMissing.length) console.log(`\n[!] 本地缺号：${localMissing.join(', ')}`);
      if (onlineMissing.length) console.log(`[!] 线上缺号：${onlineMissing.join(', ')}`);
      if (onlyLocal.length) console.log(`[!] 仅本地有：${onlyLocal.join(', ')}`);
      if (onlyOnline.length) console.log(`[!] 仅线上有：${onlyOnline.join(', ')}`);
      console.log(ok ? '\n✓ 未发现重复章节编号或重复标题主体。' : '\n✗ 发现重复/异常，请查看上面的明细。');
      if (opts.verbose) {
        console.log('\n本地章节：');
        for (const item of local) console.log(`- ${item.effectiveNo ?? '?'} | ${item.file} | ${item.title}`);
      }
    }
    if (!ok) process.exitCode = 1;
  } finally {
    await browser.close().catch(() => {});
  }
}

main().catch((error) => {
  console.error(`\n[FAIL] ${error.message}`);
  process.exitCode = 1;
});
