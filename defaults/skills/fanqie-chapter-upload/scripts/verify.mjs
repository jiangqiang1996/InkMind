#!/usr/bin/env node
/**
 * 番茄章节上传结果核对器
 *
 * 只读：扫描本地正文目录，逐章对照线上章节列表与 edit_article 正文，
 * 检查是否缺章、章节号重复、标题、发布状态和正文是否一致。不会修改任何线上内容。
 *
 * 用法：
 *   node .inkmind/skills/fanqie-chapter-upload/scripts/verify.mjs \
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
      case '--verbose': opts.verbose = true; break;
      case '--help':
      case '-h':
        console.log('用法：verify.mjs --book <书名> --dir <正文目录> [--book-id <id>] [--cdp <url>] [--verbose]');
        process.exit(0);
        break;
      default: throw new Error(`未知参数：${arg}`);
    }
  }
  return opts;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const normTitle = (s) => String(s ?? '').replace(/\s+/g, '').trim();
const escapeHtml = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

const CN_DIGITS = { 零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
const CN_UNITS = { 十: 10, 百: 100, 千: 1000 };
function cnToNumber(text) {
  let total = 0; let section = 0; let number = 0;
  for (const ch of text) {
    if (ch in CN_DIGITS) number = CN_DIGITS[ch];
    else if (ch in CN_UNITS) { section += (number || 1) * CN_UNITS[ch]; number = 0; }
    else if (ch === '万') { total += (section + number) * 10000; section = 0; number = 0; }
  }
  return total + section + number;
}
function chapterNoFromTitle(title) {
  const t = String(title ?? '');
  let m = t.match(/^第\s*0*(\d+)\s*章/);
  if (m) return Number(m[1]);
  m = t.match(/^第\s*([一二三四五六七八九十百千零〇两]+)\s*章/);
  if (m) { const n = cnToNumber(m[1]); return n > 0 ? n : null; }
  return null;
}

function walkTxt(dir) {
  const out = [];
  const walk = (current) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true }).filter((e) => !e.name.startsWith('.'))) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && entry.name.toLowerCase().endsWith('.txt')) out.push(full);
    }
  };
  walk(dir);
  return out;
}

function readChapter(file) {
  const raw = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const lines = raw.split('\n');
  const title = (lines.shift() ?? '').trim();
  while (lines.length && !lines[0].trim()) lines.shift();
  const paras = lines.map((line) => line.replace(/^[\s\u3000]+/, '').trimEnd()).filter(Boolean);
  return {
    file,
    title,
    chapterNo: chapterNoFromTitle(title),
    html: paras.map((p) => `<p>${escapeHtml(p)}</p>`).join(''),
  };
}

async function connectPage(opts) {
  const browser = await chromium.connectOverCDP(opts.cdp, { timeout: 60_000 });
  const ctx = browser.contexts()[0];
  let page = ctx.pages().find((p) => p.url().includes('fanqienovel.com')) ?? (await ctx.newPage());
  if (!page.url().includes('fanqienovel.com')) {
    await page.goto(FANQIE_HOME, { waitUntil: 'domcontentloaded', timeout: 60_000 });
  }
  await page.bringToFront();
  await page.waitForTimeout(800);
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
    async post(url, data) {
      const out = await page.evaluate(async ({ url, data }) => {
        const body = new URLSearchParams();
        for (const [k, v] of Object.entries(data)) body.set(k, String(v ?? ''));
        const res = await fetch(url, {
          method: 'POST',
          credentials: 'include',
          headers: { 'content-type': 'application/x-www-form-urlencoded;charset=UTF-8' },
          body: body.toString(),
        });
        const text = await res.text();
        let json = null;
        try { json = JSON.parse(text); } catch { /* ignore */ }
        return { status: res.status, json, text: json ? undefined : text.slice(0, 500) };
      }, { url, data });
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

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const dir = path.resolve(opts.dir);
  if (!fs.existsSync(dir)) throw new Error(`正文目录不存在：${dir}`);
  const files = walkTxt(dir);
  const local = files.map(readChapter);
  console.log(`[i] 本地正文：${local.length} 章（${dir}）`);

  await ensureCdp(opts);
  const { browser, page } = await connectPage(opts);
  const api = createApi(page);
  try {
    let bookId = opts.bookId;
    let bookName = opts.book;
    if (!bookId) {
      const json = await api.get('/api/author/book/book_list/v0/?page_index=0&page_count=50&image_fmt_list=270x480');
      const books = json?.data?.book_list ?? [];
      const found = books.find((b) => b.book_name === bookName);
      if (!found) throw new Error(`找不到作品「${bookName}」`);
      bookId = found.book_id;
      bookName = found.book_name;
    }
    const volumesJson = await api.get(`/api/author/volume/volume_list/v1?book_id=${bookId}`);
    const volumes = volumesJson?.data?.volume_list ?? [];
    const online = [];
    for (const volume of volumes) {
      online.push(...await getPagedList(api, '/api/author/chapter/chapter_list/v1', {
        book_id: bookId,
        volume_id: volume.volume_id,
        sort: '',
      }, 'item_list'));
    }
    console.log(`[i] 线上作品：${bookName}（${bookId}），${online.length} 章，${volumes.length} 卷`);

    const byNo = new Map();
    const byTitle = new Map();
    const duplicateNos = [];
    const duplicateTitles = [];
    for (const chapter of online) {
      const no = chapterNoFromTitle(chapter.title);
      if (no != null) {
        if (byNo.has(no)) duplicateNos.push(no);
        byNo.set(no, chapter);
      }
      const t = normTitle(chapter.title);
      if (byTitle.has(t)) duplicateTitles.push(chapter.title);
      byTitle.set(t, chapter);
    }

    const missing = [];
    const titleMismatch = [];
    const contentMismatch = [];
    const statusIssues = [];
    const readErrors = [];
    let checked = 0;

    for (const chapter of local) {
      const found = (chapter.chapterNo != null ? byNo.get(chapter.chapterNo) : null)
        ?? byTitle.get(normTitle(chapter.title));
      if (!found) {
        missing.push({ chapterNo: chapter.chapterNo, title: chapter.title, file: chapter.file });
        continue;
      }
      checked++;
      // 标题必须与本地第 1 行完全一致；不接受加后缀、改标点或任何理由的改名。
      if (found.title !== chapter.title) {
        titleMismatch.push({ chapterNo: chapter.chapterNo, local: chapter.title, online: found.title });
      }
      try {
        const json = await api.get(`/api/author/edit_article/v0/?book_id=${bookId}&item_id=${found.item_id}&from_source=2`);
        const data = json?.data ?? {};
        if (Number(data.publish_status) !== 1) {
          statusIssues.push({ chapterNo: chapter.chapterNo, title: found.title, publishStatus: data.publish_status });
        }
        if (String(data.content ?? '') !== chapter.html) {
          contentMismatch.push({
            chapterNo: chapter.chapterNo,
            title: found.title,
            localLen: chapter.html.length,
            onlineLen: String(data.content ?? '').length,
          });
        }
      } catch (error) {
        readErrors.push({ chapterNo: chapter.chapterNo, title: found.title, error: error.message });
      }
      if (opts.verbose) console.log(`  ✓ ${chapter.chapterNo ?? '?'} ${found.title}`);
    }

    const duplicates = [
      ...duplicateNos.map((no) => ({ type: '章节号', value: no })),
      ...duplicateTitles.map((title) => ({ type: '标题', value: title })),
    ];

    console.log('\n=== 核对结果 ===');
    console.log(`本地章节：${local.length} 章`);
    console.log(`线上章节：${online.length} 章`);
    console.log(`匹配并回读：${checked} 章`);
    console.log(`缺章：${missing.length} 章`);
    console.log(`线上重复：${duplicates.length} 项`);
    console.log(`标题不一致：${titleMismatch.length} 章`);
    console.log(`正文不一致：${contentMismatch.length} 章`);
    console.log(`发布状态异常：${statusIssues.length} 章`);
    console.log(`回读失败：${readErrors.length} 章`);
    if (missing.length) for (const m of missing) console.log(`- 缺章 ${m.chapterNo ?? '?'}：${m.title}`);
    if (duplicates.length) for (const d of duplicates) console.log(`- 线上重复${d.type}：${d.value}`);
    if (titleMismatch.length) for (const m of titleMismatch) console.log(`- 标题不一致 ${m.chapterNo}：${m.local} / ${m.online}`);
    if (contentMismatch.length) for (const m of contentMismatch) console.log(`- 正文不一致 ${m.chapterNo} ${m.title}：本地 ${m.localLen} 字 / 线上 ${m.onlineLen} 字`);
    if (statusIssues.length) for (const s of statusIssues) console.log(`- 状态异常 ${s.chapterNo} ${s.title}：publish_status=${s.publishStatus}`);
    if (readErrors.length) for (const e of readErrors) console.log(`- 回读失败 ${e.chapterNo} ${e.title}：${e.error}`);

    const ok = missing.length === 0 && duplicates.length === 0 && titleMismatch.length === 0
      && contentMismatch.length === 0 && statusIssues.length === 0;
    console.log(`\n${ok ? '✓ 全部章节已完整上传，正文与本地一致。' : '✗ 核对未通过，请查看上面的明细。'}`);
    if (!ok) process.exitCode = 1;
  } finally {
    await browser.close().catch(() => {});
  }
}

main().catch((error) => {
  console.error(`\n[FAIL] ${error.message}`);
  process.exitCode = 1;
});
