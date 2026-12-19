#!/usr/bin/env node
/**
 * 番茄小说章节自动上传器
 *
 * 连接一个已登录番茄作家后台的 Chromium 内核浏览器（Edge / Chrome / Chromium，CDP），把本地正文 .txt 批量上传到指定作品：
 *   - 第 1 行是章节标题，第 2 行（空行）起之后才是正文；标题和空行不会录入正文。
 *   - 正文按段落转成 <p>…</p>，与番茄后台保存的格式一致。
 *   - 上传前读取线上章节和草稿，按「章节标题 / 章节号」双重去重：已存在的章节跳过。
 *   - 只新增，不删除任何线上章节、草稿或已上传内容。
 *   - 缺少的分卷自动创建，已有同名/同卷序分卷直接复用。
 *   - 默认立即发布；可用 --draft 只存草稿。
 *   - --overwrite 按章节号覆盖线上已有章节的标题和正文，保留原分卷，不删除。
 *   - 上传后逐章回读校验标题、发布状态和正文，并输出报告。
 *
 * 用法（在作品目录执行，或经 InkMind run_skill_script 调用）：
 *   node .inkmind/skills/fanqie-chapter-upload/scripts/upload.mjs \
 *     --book "<书名>" \
 *     --dir "<正文目录>" \
 *     --dry-run
 *
 * 详细参数见 --help 或同目录 SKILL.md。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { chromium, ensureCdp } from './cdp.mjs';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(SCRIPT_DIR, '..', '..', '..', '..');
const DEFAULT_CDP = 'http://127.0.0.1:9333';
const DEFAULT_PROFILE = path.join(PROJECT_ROOT, '.cache', 'pw-profile');
const FANQIE_HOME = 'https://fanqienovel.com/main/writer/home';
const GENERIC_DRAFT_TITLES = new Set(['', '未命名草稿', '无标题', '新章节', '新建章节']);

const HELP = `
番茄小说章节自动上传（默认新增；--overwrite 覆盖更新；不删除）

必需参数：
  --book <书名>            目标作品名（精确匹配）；也可用 --book-id
  --book-id <id>           直接指定作品 ID
  --dir <目录>             正文目录；支持子目录分卷，例如 正文/第一卷-熄灯楼/*.txt

常用参数：
  --dry-run                只扫描、对比线上状态，不创建分卷、不上传
  --from <章节号>          从指定章节号开始（含）
  --to <章节号>            到指定章节号结束（含）
  --limit <n>              本次最多处理 n 章（用于试传）
  --overwrite              覆盖更新：按章节号匹配线上章节，用本地标题+正文覆盖
  --draft                  只保存草稿，不立即发布（默认发布）
  --timer-time <时间>      定时发布：epoch 秒或 "YYYY-MM-DD HH:mm"（北京时间）
  --daily <n>              每天定时发布 n 章（需配合 --schedule-start）
  --schedule-start <时间>  首日发布时间：YYYY-MM-DD 或 "YYYY-MM-DD HH:mm"（默认 10:00）
  --delay <毫秒>           每章之间的间隔，默认 1500
  --volume <卷名>          所有章节强制归入该卷（默认按子目录名自动分卷）
  --cdp <url>              CDP 地址，默认 http://127.0.0.1:9333
  --profile <目录>         发布浏览器 profile，默认 <工作空间>/.cache/pw-profile
  --no-launch              浏览器未启动时不自动拉起，直接报错
  --json                   结束时额外输出一行机器可读 JSON
  --verbose                打印每一章的详细状态
  --help                   显示本帮助

安全约定：
  * 默认新增模式：线上已存在的章节（标题或章节号相同）一律跳过，绝不重复上传。
  * --overwrite 模式：按章节号覆盖同章节号的已有章节，不新建重复章节。
  * 章节标题严格使用源文件第 1 行原文，禁止改名；平台重名时报告冲突，不自动加后缀。
  * 上传成功的内容不会被本脚本删除；失败时保留已生成的草稿。
  * 本地正文只读：只读取，不写入、不改名、不删除、不格式化；结束时复核 SHA-256。
  * 重复执行是幂等的：中途失败后直接重跑即可。
`;

function parseArgs(argv) {
  const opts = {
    book: '',
    bookId: '',
    dir: path.join(process.cwd(), '正文'),
    dryRun: false,
    from: 0,
    to: 0,
    limit: 0,
    overwrite: false,
    draft: false,
    timerTime: 0,
    daily: 0,
    scheduleStart: 0,
    delay: 1500,
    volume: '',
    cdp: process.env.FANQIE_CDP || DEFAULT_CDP,
    profile: DEFAULT_PROFILE,
    launch: true,
    json: false,
    verbose: false,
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
      case '--book': opts.book = value(); break;
      case '--book-id': opts.bookId = value(); break;
      case '--dir': opts.dir = value(); break;
      case '--dry-run': opts.dryRun = true; break;
      case '--from': opts.from = toInt(value(), '--from'); break;
      case '--to': opts.to = toInt(value(), '--to'); break;
      case '--limit': opts.limit = toInt(value(), '--limit'); break;
      case '--overwrite':
      case '--update-existing': opts.overwrite = true; break;
      case '--draft': opts.draft = true; break;
      case '--timer-time': opts.timerTime = parseTimerTime(value()); break;
      case '--daily': opts.daily = toInt(value(), '--daily'); break;
      case '--schedule-start': opts.scheduleStart = parseScheduleStart(value()); break;
      case '--delay': opts.delay = toInt(value(), '--delay'); break;
      case '--volume': opts.volume = value(); break;
      case '--cdp': opts.cdp = value(); break;
      case '--profile': opts.profile = path.resolve(value()); break;
      case '--no-launch': opts.launch = false; break;
      case '--json': opts.json = true; break;
      case '--verbose': opts.verbose = true; break;
      case '--help':
      case '-h': opts.help = true; break;
      default:
        throw new Error(`未知参数：${arg}`);
    }
  }
  if (opts.from && opts.to && opts.from > opts.to) throw new Error('--from 不能大于 --to');
  if (opts.draft && opts.timerTime) throw new Error('--draft 不能和 --timer-time 同时使用');
  if (opts.timerTime) {
    const now = Math.floor(Date.now() / 1000);
    if (opts.timerTime <= now) throw new Error(`--timer-time 必须是将来的时间；收到 ${opts.timerTime}（${new Date(opts.timerTime * 1000).toLocaleString('zh-CN', { hour12: false })}）`);
  }
  if (opts.daily && !opts.scheduleStart) throw new Error('--daily 需要配合 --schedule-start 使用');
  if (opts.scheduleStart && !opts.daily) throw new Error('--schedule-start 需要配合 --daily 使用');
  if (opts.daily) {
    if (opts.daily <= 0) throw new Error('--daily 必须是正整数');
    if (opts.timerTime) throw new Error('--daily 不能和 --timer-time 同时使用');
    if (opts.draft) throw new Error('--daily 不能和 --draft 同时使用');
    if (opts.overwrite) throw new Error('--daily 只能用于新增/补章，不能和 --overwrite 同时使用');
    const now = Math.floor(Date.now() / 1000);
    if (opts.scheduleStart <= now) throw new Error(`--schedule-start 必须是将来的时间；收到 ${opts.scheduleStart}（${formatTimerTime(opts.scheduleStart)}）`);
  }
  return opts;
}

function parseTimerTime(value) {
  const s = String(value).trim();
  if (/^\d{10}$/.test(s)) return Number(s);
  if (/^\d{13}$/.test(s)) return Math.floor(Number(s) / 1000);
  const normalized = s.replace(' ', 'T');
  const hasZone = /(?:Z|[+-]\d{2}:?\d{2})$/.test(normalized);
  const ms = Date.parse(hasZone ? normalized : `${normalized}+08:00`);
  if (!Number.isFinite(ms)) {
    throw new Error(`--timer-time 格式不对：${value}；可用 epoch 秒或 "YYYY-MM-DD HH:mm"（北京时间）`);
  }
  return Math.floor(ms / 1000);
}

function formatTimerTime(seconds) {
  return new Date(seconds * 1000).toLocaleString('zh-CN', {
    hour12: false,
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function parseScheduleStart(value) {
  const s = String(value).trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return parseTimerTime(`${s} 10:00`);
  return parseTimerTime(s);
}

function toInt(value, name) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0) throw new Error(`${name} 需要非负整数，收到：${value}`);
  return n;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const normTitle = (s) => String(s ?? '').replace(/\s+/g, '').trim();
const normVolume = (s) => String(s ?? '').replace(/\s+/g, '').replace(/[：:]/g, '：').trim();
const escapeHtml = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

function volumePrefix(name) {
  const m = String(name ?? '').trim().match(/^(第[一二三四五六七八九十百千零〇两\d]+卷)/);
  return m ? m[1].replace(/\s+/g, '') : null;
}

function volumeNameFromDir(dirName) {
  const s = String(dirName ?? '').trim();
  if (!s) return '';
  const m = s.match(/^(第[一二三四五六七八九十百千零〇两\d]+卷)\s*[-—_–:：]?\s*(.+)$/);
  if (m) return `${m[1]}：${m[2].trim()}`;
  return s;
}

const CN_DIGITS = { 零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
const CN_UNITS = { 十: 10, 百: 100, 千: 1000 };
function cnToNumber(text) {
  let total = 0;
  let section = 0;
  let number = 0;
  for (const ch of text) {
    if (ch in CN_DIGITS) {
      number = CN_DIGITS[ch];
    } else if (ch in CN_UNITS) {
      section += (number || 1) * CN_UNITS[ch];
      number = 0;
    } else if (ch === '万') {
      total += (section + number) * 10000;
      section = 0;
      number = 0;
    } else if (/\d/.test(ch)) {
      number = number * 10 + Number(ch);
    }
  }
  return total + section + number;
}

function chapterNoFromTitle(title) {
  const t = String(title ?? '');
  let m = t.match(/^第\s*0*(\d+)\s*章/);
  if (m) return Number(m[1]);
  m = t.match(/^第\s*([一二三四五六七八九十百千零〇两]+)\s*章/);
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
  if (m) return { prefix: `${m[1]} `, subtitle: m[2].trim() };
  return { prefix: '', subtitle: text };
}

function subtitleOf(title) {
  return splitChapterTitle(title).subtitle;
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

function parseChapterFile(file, rootDir, opts) {
  // 本地正文只读：这里只读取 Buffer，后续只在内存里解析，绝不写回、改名或格式化源文件。
  const buffer = fs.readFileSync(file);
  const raw = buffer.toString('utf8').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const lines = raw.split('\n');
  // 标题必须与源文件第 1 行完全一致：只去掉行尾 \r，不 trim、不补编号、不加后缀。
  const title = (lines.shift() ?? '').replace(/\r$/, '');
  while (lines.length && !lines[0].trim()) lines.shift();
  const paras = lines
    .map((line) => line.replace(/^[\s\u3000]+/, '').trimEnd())
    .filter((line) => line.length > 0);
  const rel = path.relative(rootDir, file);
  const relParts = rel.split(path.sep);
  const volumeDir = relParts.length > 1 ? relParts[0] : '';
  const volumeName = opts.volume || volumeNameFromDir(volumeDir);
  const chapterNo = chapterNoFromTitle(title) ?? chapterNoFromFile(file);
  const html = paras.map((p) => `<p>${escapeHtml(p)}</p>`).join('');
  return {
    file,
    rel,
    title,
    originalTitle: title,
    chapterNo,
    volumeName,
    paras,
    html,
    charCount: paras.join('').length,
    sourceHash: crypto.createHash('sha256').update(buffer).digest('hex'),
    sourceSize: buffer.length,
  };
}

/**
 * 复核本地原文是否被改动。上传器不写源文件；这里用启动时的 SHA-256 做最终只读校验，
 * 任何字节变化、文件被删除或不可读都会让本次上传判定失败。
 */
function checkSourceSnapshot(chapters) {
  const changed = [];
  const missing = [];
  for (const chapter of chapters) {
    try {
      const buffer = fs.readFileSync(chapter.file);
      const hash = crypto.createHash('sha256').update(buffer).digest('hex');
      if (hash !== chapter.sourceHash || buffer.length !== chapter.sourceSize) {
        changed.push(chapter.rel);
      }
    } catch {
      missing.push(chapter.rel);
    }
  }
  return { ok: changed.length === 0 && missing.length === 0, changed, missing };
}

function isInside(parent, child) {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function scanChapters(opts) {
  const dir = path.resolve(opts.dir);
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
    throw new Error(`正文目录不存在：${dir}`);
  }
  const files = walkTxt(dir);
  if (!files.length) throw new Error(`目录里没有 .txt 文件：${dir}`);

  const chapters = files.map((file) => parseChapterFile(file, dir, opts));
  const problems = [];
  const byNo = new Map();
  const byTitle = new Map();

  for (const ch of chapters) {
    if (!ch.title) {
      problems.push(`${ch.rel}：第一行为空，读不到章节标题`);
      continue;
    }
    if (ch.title !== ch.title.trim()) {
      problems.push(`${ch.rel}：标题行首尾有空白，无法保证与原文完全一致；请先在源文件中去掉空白`);
      continue;
    }
    if (!ch.paras.length) problems.push(`${ch.rel}：标题之后没有正文段落`);
    const t = normTitle(ch.title);
    if (byTitle.has(t)) problems.push(`章节标题重复：${byTitle.get(t).rel} 与 ${ch.rel}（${ch.title}）`);
    else byTitle.set(t, ch);
    if (ch.chapterNo != null) {
      if (byNo.has(ch.chapterNo)) problems.push(`章节号重复：${byNo.get(ch.chapterNo).rel} 与 ${ch.rel}（第 ${ch.chapterNo} 章）`);
      else byNo.set(ch.chapterNo, ch);
    }
  }

  if (problems.length) {
    throw new Error(`源目录校验失败，未上传任何内容：\n- ${problems.join('\n- ')}`);
  }

  chapters.sort((a, b) => {
    const an = a.chapterNo ?? Number.MAX_SAFE_INTEGER;
    const bn = b.chapterNo ?? Number.MAX_SAFE_INTEGER;
    if (an !== bn) return an - bn;
    return a.rel.localeCompare(b.rel, 'zh-CN', { numeric: true });
  });
  return { dir, chapters };
}

async function connectPage(opts) {
  const browser = await chromium.connectOverCDP(opts.cdp, { timeout: 60_000 });
  const ctx = browser.contexts()[0];
  if (!ctx) throw new Error('CDP 已连接，但没有浏览器上下文。');
  let page = ctx.pages().find((p) => p.url().includes('fanqienovel.com'));
  if (!page) {
    page = await ctx.newPage();
    await page.goto(FANQIE_HOME, { waitUntil: 'domcontentloaded', timeout: 60_000 });
  } else if (!page.url().includes('fanqienovel.com')) {
    await page.goto(FANQIE_HOME, { waitUntil: 'domcontentloaded', timeout: 60_000 });
  }
  await page.bringToFront();
  await page.waitForTimeout(1000);
  return { browser, page };
}

class ApiError extends Error {
  constructor(message, extra = {}) {
    super(message);
    this.name = 'ApiError';
    Object.assign(this, extra);
  }
}

function createApi(page) {
  async function request(method, url, data) {
    let lastError = null;
    for (let attempt = 1; attempt <= 3; attempt++) {
      let out;
      try {
        out = await page.evaluate(async ({ method, url, data }) => {
          const init = { method, credentials: 'include' };
          if (data !== undefined) {
            init.headers = { 'content-type': 'application/x-www-form-urlencoded;charset=UTF-8' };
            const body = new URLSearchParams();
            for (const [key, value] of Object.entries(data)) body.set(key, value == null ? '' : String(value));
            init.body = body.toString();
          }
          const res = await fetch(url, init);
          const text = await res.text();
          let json = null;
          try { json = JSON.parse(text); } catch { /* keep text */ }
          return { status: res.status, json, text: json ? undefined : text.slice(0, 800) };
        }, { method, url, data });
      } catch (error) {
        lastError = error;
        if (attempt < 3) { await sleep(1000 * attempt); continue; }
        throw error;
      }

      if (out.status === 429 || out.status >= 500) {
        lastError = new ApiError(`HTTP ${out.status}：${out.text || ''}`, { status: out.status });
        if (attempt < 3) { await sleep(3000 * attempt); continue; }
        throw lastError;
      }
      if (!out.json) {
        throw new ApiError(`接口返回的不是 JSON（HTTP ${out.status}）：${out.text || ''}`, { status: out.status });
      }
      if (out.json.code !== 0) {
        throw new ApiError(out.json.message || `接口返回 code=${out.json.code}`, {
          code: out.json.code,
          logId: out.json.log_id,
          status: out.status,
        });
      }
      return out.json;
    }
    throw lastError ?? new Error('请求失败');
  }

  const get = (url) => request('GET', url);
  const post = (url, data) => {
    const sep = url.includes('?') ? '&' : '?';
    return request('POST', `${url}${sep}aid=2503&app_name=muye_novel`, data);
  };
  return { get, post };
}

async function getBookList(api) {
  const json = await api.get('/api/author/book/book_list/v0/?page_index=0&page_count=50&image_fmt_list=270x480');
  return json?.data?.book_list ?? [];
}

async function getVolumes(api, bookId) {
  const json = await api.get(`/api/author/volume/volume_list/v1?book_id=${encodeURIComponent(bookId)}`);
  return json?.data?.volume_list ?? [];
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
    const id = item.item_id ?? item.draft_id ?? JSON.stringify(item);
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  });
}

async function getChaptersInVolume(api, bookId, volumeId) {
  return getPagedList(
    api,
    '/api/author/chapter/chapter_list/v1',
    { book_id: bookId, volume_id: volumeId, sort: '' },
    'item_list',
  );
}

async function getChapters(api, bookId, knownVolumes) {
  // 番茄的 chapter_list 接口在多分卷作品上有一个坑：不传 volume_id 时可能返回 0 条，
  // 但分卷里的 item_count 又是真实的。所以这里逐卷拉取，避免误判“线上没有章节”而重复上传。
  const volumes = knownVolumes ?? await getVolumes(api, bookId);
  const all = [];
  if (volumes.length) {
    for (const volume of volumes) {
      all.push(...await getChaptersInVolume(api, bookId, volume.volume_id));
    }
  } else {
    all.push(...await getPagedList(api, '/api/author/chapter/chapter_list/v1', { book_id: bookId, sort: '' }, 'item_list'));
  }
  const seen = new Set();
  return all.filter((item) => {
    if (!item?.item_id || seen.has(item.item_id)) return false;
    seen.add(item.item_id);
    return true;
  });
}

async function getDrafts(api, bookId) {
  return getPagedList(api, '/api/author/chapter/draft_list/v1', { book_id: bookId }, 'draft_list');
}

function indexExisting(chapters, drafts) {
  const publishedByTitle = new Map();
  const publishedByNo = new Map();
  for (const chapter of chapters) {
    const title = normTitle(chapter.title);
    if (title) publishedByTitle.set(title, chapter);
    const no = chapterNoFromTitle(chapter.title);
    if (no != null) publishedByNo.set(no, chapter);
  }

  const draftsByTitle = new Map();
  const draftsByNo = new Map();
  const reusableDrafts = [];
  for (const draft of drafts) {
    const title = normTitle(draft.title);
    const no = chapterNoFromTitle(draft.title);
    const wordNumber = Number(draft.word_number ?? 0);
    if (title && !GENERIC_DRAFT_TITLES.has(title)) draftsByTitle.set(title, draft);
    if (no != null) draftsByNo.set(no, draft);
    if ((!title || GENERIC_DRAFT_TITLES.has(title)) && wordNumber === 0) reusableDrafts.push(draft);
  }
  return { publishedByTitle, publishedByNo, draftsByTitle, draftsByNo, reusableDrafts };
}

function selectChapters(chapters, opts) {
  const filtered = [];
  const selected = [];
  for (const chapter of chapters) {
    const no = chapter.chapterNo ?? 0;
    if (opts.from && no < opts.from) { filtered.push({ chapter, reason: `早于 --from ${opts.from}` }); continue; }
    if (opts.to && no > opts.to) { filtered.push({ chapter, reason: `晚于 --to ${opts.to}` }); continue; }
    selected.push(chapter);
  }
  if (opts.limit > 0) {
    for (const chapter of selected.splice(opts.limit)) filtered.push({ chapter, reason: `超出 --limit ${opts.limit}` });
  }
  return { selected, filtered };
}

function planUploads(selected, existing) {
  const uploads = [];
  const skipped = [];
  const conflicts = [];
  const usedDraftIds = new Set();

  // 平台判重会忽略「第N章」，只比较标题主体。这里提前拦截，绝不靠改标题绕过。
  const usedSubtitles = new Map();
  for (const chapter of existing.publishedByTitle.values()) {
    const sub = normTitle(subtitleOf(chapter.title));
    if (sub && !usedSubtitles.has(sub)) usedSubtitles.set(sub, chapter.title);
  }

  for (const chapter of selected) {
    const title = normTitle(chapter.title);
    const originalTitle = normTitle(chapter.originalTitle ?? chapter.title);
    const published = existing.publishedByTitle.get(title)
      ?? existing.publishedByTitle.get(originalTitle)
      ?? (chapter.chapterNo != null ? existing.publishedByNo.get(chapter.chapterNo) : null);
    if (published) {
      skipped.push({
        chapter,
        reason: `线上已有「${published.title}」`,
        itemId: published.item_id,
      });
      continue;
    }

    const subtitle = normTitle(subtitleOf(chapter.originalTitle ?? chapter.title));
    if (subtitle && usedSubtitles.has(subtitle)) {
      conflicts.push({
        chapter,
        reason: `标题主体与「${usedSubtitles.get(subtitle)}」重复，平台会拒绝；标题保持原样，不修改、不上传`,
      });
      continue;
    }
    if (subtitle) usedSubtitles.set(subtitle, chapter.title);

    const draft = existing.draftsByTitle.get(title)
      ?? (originalTitle !== title ? existing.draftsByTitle.get(originalTitle) : null);
    if (draft) {
      uploads.push({ chapter, itemId: draft.item_id, reusedDraft: true });
      usedDraftIds.add(draft.item_id);
      continue;
    }

    const sameNoDraft = chapter.chapterNo != null ? existing.draftsByNo.get(chapter.chapterNo) : null;
    if (sameNoDraft) {
      conflicts.push({
        chapter,
        reason: `草稿里已有同章节号但标题不同：「${sameNoDraft.title || '(无标题)'}」`,
        itemId: sameNoDraft.item_id,
      });
      continue;
    }

    const reusable = existing.reusableDrafts.find((d) => !usedDraftIds.has(d.item_id));
    if (reusable) {
      usedDraftIds.add(reusable.item_id);
      uploads.push({ chapter, itemId: reusable.item_id, reusedDraft: true });
    } else {
      uploads.push({ chapter, itemId: null, reusedDraft: false });
    }
  }
  return { uploads, skipped, conflicts };
}

/**
 * 覆盖更新模式：本地按章节号与线上章节一一匹配，用本地标题+正文覆盖。
 * 标题严格取原文，不做任何改名；如果目标标题正被另一章占用，先更新那一章（依赖排序）。
 */
function planOverwrite(selected, published, volumes) {
  const volumeById = new Map(volumes.map((v) => [v.volume_id, v]));
  const onlineByNo = new Map();
  const currentSubtitleOwner = new Map();
  const duplicateOnlineNos = [];

  for (const chapter of published) {
    const no = chapterNoFromTitle(chapter.title);
    if (no != null) {
      if (onlineByNo.has(no)) duplicateOnlineNos.push(no);
      else onlineByNo.set(no, chapter);
    }
    const sub = normTitle(subtitleOf(chapter.title));
    if (sub && !currentSubtitleOwner.has(sub)) currentSubtitleOwner.set(sub, chapter);
  }

  const conflicts = [];
  for (const no of new Set(duplicateOnlineNos)) {
    conflicts.push({ chapter: null, reason: `线上存在重复章节号 ${no}，无法安全覆盖` });
  }

  // 同书同标题主体在平台上无法共存：先校验本地标题主体唯一。
  const desiredBySub = new Map();
  for (const chapter of selected) {
    const sub = normTitle(subtitleOf(chapter.originalTitle ?? chapter.title));
    if (!sub) continue;
    if (desiredBySub.has(sub)) {
      throw new Error(`源目录标题主体重复：「${desiredBySub.get(sub).title}」与「${chapter.title}」，平台不允许同书同标题；请先修改源文件`);
    }
    desiredBySub.set(sub, chapter);
  }

  const matchedItemIds = new Set();
  for (const chapter of selected) {
    const online = chapter.chapterNo != null ? onlineByNo.get(chapter.chapterNo) : null;
    if (online) matchedItemIds.add(online.item_id);
  }

  const items = [];
  for (const chapter of selected) {
    const online = chapter.chapterNo != null ? onlineByNo.get(chapter.chapterNo) : null;
    if (online) {
      const volume = volumeById.get(online.volume_id) ?? {
        volume_id: online.volume_id,
        volume_name: '',
      };
      items.push({ chapter, itemId: online.item_id, action: 'update', existing: online, volume });
      continue;
    }

    const sub = normTitle(subtitleOf(chapter.originalTitle ?? chapter.title));
    const owner = sub ? currentSubtitleOwner.get(sub) : null;
    if (owner && !matchedItemIds.has(owner.item_id)) {
      conflicts.push({ chapter, reason: `线上已有同标题主体但章节号不同：「${owner.title}」` });
      continue;
    }
    items.push({ chapter, itemId: null, action: 'create', existing: null, volume: null });
  }

  // 目标标题如果正被另一章占用，必须先更新那一章，否则平台会判重名。
  const updateItems = items.filter((item) => item.action === 'update');
  const updateByItem = new Map(updateItems.map((item) => [item.itemId, item]));
  const dependency = new Map();
  for (const item of updateItems) {
    const desired = normTitle(subtitleOf(item.chapter.originalTitle ?? item.chapter.title));
    const owner = desired ? currentSubtitleOwner.get(desired) : null;
    if (!owner || owner.item_id === item.itemId) continue;
    const ownerItem = updateByItem.get(owner.item_id);
    if (!ownerItem) {
      conflicts.push({ chapter: item.chapter, reason: `目标标题目前被线上「${owner.title}」占用，且该章不在本次覆盖范围内` });
      continue;
    }
    dependency.set(item.itemId, ownerItem.itemId);
  }

  const conflictSet = new Set(conflicts.map((c) => c.chapter).filter(Boolean));
  const updates = updateItems
    .filter((item) => !conflictSet.has(item.chapter))
    .sort((a, b) => (a.chapter.chapterNo ?? Infinity) - (b.chapter.chapterNo ?? Infinity));
  const creates = items.filter((item) => item.action === 'create' && !conflictSet.has(item.chapter));

  const ordered = [];
  const state = new Map();
  const visit = (item) => {
    const st = state.get(item.itemId) ?? 0;
    if (st === 2) return true;
    if (st === 1) {
      conflictSet.add(item.chapter);
      conflicts.push({ chapter: item.chapter, reason: '标题更新存在循环依赖，无法在不改名的前提下完成' });
      return false;
    }
    state.set(item.itemId, 1);
    const depId = dependency.get(item.itemId);
    if (depId) {
      const depItem = updateByItem.get(depId);
      if (depItem) {
        if (conflictSet.has(depItem.chapter) || !visit(depItem)) {
          state.set(item.itemId, 2);
          conflictSet.add(item.chapter);
          return false;
        }
      }
    }
    state.set(item.itemId, 2);
    ordered.push(item);
    return true;
  };
  for (const item of updates) {
    if (!conflictSet.has(item.chapter)) visit(item);
  }

  const extras = published.filter((chapter) => !matchedItemIds.has(chapter.item_id));
  return {
    items: [...ordered.filter((item) => !conflictSet.has(item.chapter)), ...creates.filter((item) => !conflictSet.has(item.chapter))],
    conflicts,
    extras,
  };
}

function groupVolumes(uploads, existingVolumes, opts) {
  const groups = new Map();
  for (const upload of uploads) {
    const name = upload.chapter.volumeName || opts.volume || '';
    const key = name ? normVolume(name) : '__default__';
    if (!groups.has(key)) groups.set(key, { name, chapters: [] });
    groups.get(key).chapters.push(upload);
  }
  const byName = new Map();
  const byPrefix = new Map();
  for (const volume of existingVolumes) {
    byName.set(normVolume(volume.volume_name), volume);
    const prefix = volumePrefix(volume.volume_name);
    if (prefix && !byPrefix.has(prefix)) byPrefix.set(prefix, volume);
  }
  for (const group of groups.values()) {
    let volume = group.name ? byName.get(normVolume(group.name)) : null;
    if (!volume && group.name) {
      const prefix = volumePrefix(group.name);
      if (prefix) volume = byPrefix.get(prefix) ?? null;
    }
    if (!volume && !group.name) {
      volume = existingVolumes[0] ?? null;
    }
    group.volume = volume;
    for (const upload of group.chapters) upload.volumeGroup = group;
  }
  return [...groups.values()];
}

function findVolume(volumes, name) {
  return volumes.find((v) => normVolume(v.volume_name) === normVolume(name))
    ?? volumes.find((v) => volumePrefix(v.volume_name) === volumePrefix(name))
    ?? null;
}

async function waitForVolume(api, bookId, name, attempts = 6) {
  for (let i = 0; i < attempts; i++) {
    const volumes = await getVolumes(api, bookId).catch(() => []);
    const found = findVolume(volumes, name);
    if (found) return found;
    await sleep(700);
  }
  return null;
}

async function createVolume(api, bookId, name) {
  for (let attempt = 1; attempt <= 4; attempt++) {
    console.log(`[卷] 创建分卷：${name}${attempt > 1 ? `（重试 ${attempt}/4）` : ''}`);
    try {
      await api.post('/api/author/volume/add_volume/v0/', { book_id: bookId, volume_name: name });
      const found = await waitForVolume(api, bookId, name);
      if (found) return found;
      throw new Error(`分卷「${name}」创建后没有在分卷列表里找到`);
    } catch (error) {
      const message = String(error.message ?? '');
      console.log(`    ! 建卷接口报错：${message}`);
      // 接口报错不代表没建成；先回查，避免重复建卷。
      const found = await waitForVolume(api, bookId, name, 2);
      if (found) return found;
      const retryable = /服务器开小差|请稍后再试|系统繁忙|系统开小差|频繁|稍后|稍候|超时|timeout|network/i.test(message);
      if (!retryable || attempt === 4) throw error;
      const wait = 5000 * attempt;
      console.log(`    ! ${wait / 1000} 秒后重试建卷`);
      await sleep(wait);
    }
  }
  throw new Error(`分卷「${name}」创建失败`);
}

async function readArticle(api, bookId, itemId) {
  const json = await api.get(`/api/author/edit_article/v0/?book_id=${encodeURIComponent(bookId)}&item_id=${encodeURIComponent(itemId)}&from_source=2`);
  return json?.data ?? null;
}

async function verifyArticle(api, bookId, itemId, chapter, opts, volumeId) {
  const expectedStatus = opts.draft ? 0 : 1;
  const expectedTimer = opts.timerTime ? String(opts.timerTime) : '';
  let last = null;
  let lastRead = null;
  for (let attempt = 1; attempt <= 6; attempt++) {
    try {
      // 优先用章节列表/草稿列表确认存在：作品信息审核期间 edit_article 会返回
      // “作品信息审核中，请勿重复提交”，但章节实际上已经发布成功。
      if (opts.draft) {
        const drafts = await getDrafts(api, bookId);
        const found = drafts.find((d) => d.item_id === itemId)
          ?? drafts.find((d) => normTitle(d.title) === normTitle(chapter.title));
        if (found) {
          return {
            ok: true,
            contentOk: null,
            wordNumber: Number(found.word_number ?? 0),
            publishStatus: 0,
            verifiedBy: 'draft_list',
          };
        }
      } else if (volumeId) {
        const items = await getChaptersInVolume(api, bookId, volumeId);
        const found = items.find((c) => c.item_id === itemId)
          ?? items.find((c) => c.title === chapter.title);
        if (found) {
          const foundTimer = String(found.timer_time ?? '');
          if (expectedTimer && foundTimer !== expectedTimer) {
            last = { timerMismatch: true, expectedTimer, actualTimer: foundTimer };
            await sleep(1500);
            continue;
          }
          let contentOk = null;
          let wordNumber = Number(found.word_number ?? 0);
          try {
            // 列表只能确认章节存在；覆盖更新还要逐字确认标题和正文已经换成新内容。
            const data = await readArticle(api, bookId, itemId);
            lastRead = data;
            if (data) {
              wordNumber = Number(data.word_number ?? wordNumber);
              const titleOk = data.title === chapter.title;
              contentOk = String(data.content ?? '') === chapter.html;
              if (!titleOk || !contentOk) {
                last = {
                  titleMismatch: !titleOk,
                  contentMismatch: !contentOk,
                  onlineTitle: data.title,
                  expectedLength: chapter.html.length,
                  actualLength: String(data.content ?? '').length,
                };
                await sleep(1500);
                continue;
              }
            }
          } catch (error) {
            // 审核期间 edit_article 可能暂时拒绝读取；列表标题一致时可以先放行。
            last = { error: error.message };
            if (found.title !== chapter.title) {
              await sleep(1500);
              continue;
            }
          }
          return {
            ok: true,
            contentOk,
            wordNumber,
            publishStatus: Number(found.article_status ?? 1),
            timerStatus: expectedTimer ? 1 : 0,
            timerTime: foundTimer || null,
            verifiedBy: contentOk === null ? 'chapter_list' : 'edit_article',
          };
        }
        last = { chapterCount: items.length };
      }

      const data = await readArticle(api, bookId, itemId);
      lastRead = data;
      if (data) {
        const statusOk = Number(data.publish_status) === expectedStatus;
        const titleOk = data.title === chapter.title;
        const timerOk = !expectedTimer || (Number(data.timer_status) === 1 && String(data.timer_time) === expectedTimer);
        if (statusOk && titleOk && timerOk) {
          const content = String(data.content ?? '');
          return {
            ok: true,
            contentOk: content === chapter.html,
            wordNumber: Number(data.word_number ?? 0),
            publishStatus: Number(data.publish_status),
            timerStatus: Number(data.timer_status ?? 0),
            timerTime: String(data.timer_time ?? ''),
            contentLength: content.length,
            verifiedBy: 'edit_article',
          };
        }
        last = data;
      }
    } catch (error) {
      last = { error: error.message };
    }
    await sleep(1500);
  }
  return {
    ok: false,
    detail: lastRead ?? last,
  };
}

async function uploadOne(api, bookId, upload, opts) {
  const { chapter } = upload;
  let itemId = upload.itemId;

  if (!itemId) {
    const created = await api.post('/api/author/article/new_article/v0/', { book_id: bookId, need_reuse: 0 });
    itemId = created?.data?.item_id ?? created?.data?.id ?? null;
    if (!itemId) throw new Error(`创建章节失败，接口没有返回 item_id：${JSON.stringify(created?.data ?? created)}`);
  } else if (opts.verbose) {
    console.log(upload.action === 'update' ? `    ↳ 覆盖已有章节 ${itemId}` : `    ↳ 复用已有草稿 ${itemId}`);
  }

  // 标题只读硬约束：上传前再次确认内存中的标题没有被任何逻辑改过。
  if (!chapter.originalTitle || chapter.title !== chapter.originalTitle) {
    throw new Error(`章节标题被修改，拒绝上传：原文「${chapter.originalTitle}」，当前「${chapter.title}」`);
  }

  const payload = {
    item_id: itemId,
    book_id: bookId,
    content: chapter.html,
    timer_status: opts.timerTime ? 1 : 0,
    timer_time: opts.timerTime ? String(opts.timerTime) : '',
    need_pay: 0,
    volume_name: upload.volume?.volume_name ?? chapter.volumeName ?? '',
    volume_id: upload.volume?.volume_id ?? '',
    title: chapter.originalTitle,
    publish_status: opts.draft ? 0 : 1,
    device_platform: 'pc',
  };

  let lastError = null;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      await api.post('/api/author/publish_article/v0/', payload);
      lastError = null;
      break;
    } catch (error) {
      lastError = error;
      const message = String(error.message ?? '');
      const retryable = error.status === 429 || /服务器开小差|请稍后再试|频繁|稍后|稍候|繁忙|超时|timeout|network/i.test(message);
      if (!retryable || attempt === 3) throw error;
      const wait = 4000 * attempt;
      console.log(`    ! 发布失败（${message}），${wait / 1000} 秒后重试 ${attempt + 1}/3`);
      await sleep(wait);
    }
  }
  if (lastError) {
    // 接口报错不一定代表没发出去：先按章节列表/草稿列表回查一次，确认真的失败了再抛错。
    const verified = await verifyArticle(api, bookId, itemId, chapter, opts, upload.volume?.volume_id);
    if (verified.ok) {
      return {
        itemId,
        wordNumber: verified.wordNumber,
        contentOk: verified.contentOk,
        timerStatus: verified.timerStatus,
        timerTime: verified.timerTime,
        reusedDraft: upload.reusedDraft,
      };
    }
    throw lastError;
  }

  await sleep(900);
  const verified = await verifyArticle(api, bookId, itemId, chapter, opts, upload.volume?.volume_id);
  if (!verified.ok) {
    const detail = verified.detail?.error ?? verified.detail?.message ?? JSON.stringify(verified.detail ?? {});
    throw new Error(`发布后回查未通过：${detail}`);
  }
  if (verified.contentOk === false) {
    if (opts.overwrite) {
      throw new Error(`正文回读不一致：线上 ${verified.contentLength} 字 / 本地 ${chapter.html.length} 字`);
    }
    console.log(`    ! 回读正文与源文件不完全一致（接口 ${verified.contentLength} 字 / 本地 ${chapter.html.length} 字），但章节已存在`);
  }

  return {
    itemId,
    wordNumber: verified.wordNumber,
    contentOk: verified.contentOk,
    timerStatus: verified.timerStatus,
    timerTime: verified.timerTime,
    reusedDraft: upload.reusedDraft,
  };
}

function stamp() {
  return new Date().toISOString().replace(/[:.]/g, '-');
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) { console.log(HELP.trim()); return; }

  const startedAt = new Date().toISOString();
  console.log('=== 番茄章节自动上传 ===');
  const { dir, chapters } = scanChapters(opts);
  console.log(`[i] 正文目录：${dir}`);
  console.log(`[i] 扫描到 ${chapters.length} 章`);

  // 本地正文只读：报告只能写到正文目录之外，禁止在源目录里产生任何文件。
  const reportDir = path.join(PROJECT_ROOT, '.cache');
  if (isInside(dir, reportDir)) {
    throw new Error(`报告目录位于正文目录内，违反“本地原文只读”约束：${reportDir}`);
  }

  await ensureCdp(opts);
  const { browser, page } = await connectPage(opts);
  const api = createApi(page);

  try {
    let bookId = opts.bookId;
    let bookName = opts.book;
    if (!bookId) {
      if (!bookName) throw new Error('请用 --book 指定作品名，或用 --book-id 指定作品 ID。');
      const books = await getBookList(api);
      const found = books.find((b) => b.book_name === bookName);
      if (!found) {
        throw new Error(`没有找到作品「${bookName}」。当前账号作品：\n- ${books.map((b) => `${b.book_name}（${b.book_id}）`).join('\n- ')}`);
      }
      bookId = found.book_id;
      bookName = found.book_name;
    } else {
      bookName = booksNameFallback(bookName, bookId);
    }
    console.log(`[i] 目标作品：${bookName}（${bookId}）`);
    if (opts.timerTime) console.log(`[i] 定时发布：${formatTimerTime(opts.timerTime)}（epoch ${opts.timerTime}）`);
    if (opts.daily) console.log(`[i] 定时排期：从 ${formatTimerTime(opts.scheduleStart)} 起，每天 ${opts.daily} 章`);

    const volumes = await getVolumes(api, bookId);
    const [published, drafts] = await Promise.all([
      getChapters(api, bookId, volumes),
      getDrafts(api, bookId),
    ]);
    console.log(`[i] 线上已有章节 ${published.length} 章，草稿 ${drafts.length} 个，分卷 ${volumes.length} 个`);

    const existing = indexExisting(published, drafts);
    const { selected, filtered } = selectChapters(chapters, opts);

    let uploads;
    let skipped = [];
    let conflicts = [];
    let extras = [];
    if (opts.overwrite) {
      const plan = planOverwrite(selected, published, volumes);
      uploads = plan.items;
      conflicts = plan.conflicts;
      extras = plan.extras;
    } else {
      const plan = planUploads(selected, existing);
      uploads = plan.uploads.map((item) => ({ ...item, action: 'create' }));
      skipped = plan.skipped;
      conflicts = plan.conflicts;
    }

    const newUploads = uploads.filter((item) => item.action !== 'update');
    const plannedGroups = groupVolumes(newUploads, volumes, opts);
    const willCreate = plannedGroups.filter((g) => !g.volume);
    const updateCount = uploads.filter((item) => item.action === 'update').length;
    const createCount = uploads.length - updateCount;

    if (opts.daily) {
      for (const [index, upload] of uploads.entries()) {
        upload.timerTime = opts.scheduleStart + Math.floor(index / opts.daily) * 86400;
      }
    }

    console.log(`[i] 本次范围 ${selected.length} 章；${opts.overwrite ? `覆盖更新 ${updateCount} 章、新建 ${createCount} 章` : `线上已存在跳过 ${skipped.length} 章、待上传 ${createCount} 章`}`);
    if (conflicts.length) console.log(`[!] 标题/章节号冲突 ${conflicts.length} 章（不会上传，需人工确认）`);
    if (extras.length) console.log(`[i] 线上有 ${extras.length} 章不在本次范围内，将保持原样（不删除）`);
    if (filtered.length && opts.verbose) console.log(`[i] 范围外 ${filtered.length} 章`);
    if (willCreate.length) console.log(`[卷] 将创建 ${willCreate.length} 个分卷：${willCreate.map((g) => g.name || '第一卷').join('、')}`);

    if (opts.dryRun) {
      const preview = uploads.slice(0, 20);
      for (const upload of preview) {
        const volumeName = upload.volume?.volume_name ?? upload.chapter.volumeName ?? '(默认卷)';
        const action = upload.action === 'update' ? '覆盖' : upload.itemId ? '复用草稿' : '新建';
        const timer = upload.timerTime ? ` | 定时 ${formatTimerTime(upload.timerTime)}` : '';
        console.log(`  - [${upload.chapter.chapterNo ?? '?'}] ${upload.chapter.title}  | ${volumeName} | ${upload.chapter.charCount} 字 | ${action}${timer}`);
      }
      if (uploads.length > preview.length) console.log(`  ... 其余 ${uploads.length - preview.length} 章略`);
      for (const conflict of conflicts) console.log(`  ! [${conflict.chapter?.chapterNo ?? '?'}] ${conflict.chapter?.title ?? ''}：${conflict.reason}`);
      console.log('\n[i] --dry-run：没有创建分卷，也没有上传任何内容。');
      return;
    }

    if (!uploads.length) {
      console.log('\n=== 没有需要上传的章节 ===');
      if (conflicts.length) printConflicts(conflicts);
      return;
    }

    const createdVolumes = [];
    const uploaded = [];
    const failed = [];
    let index = 0;
    for (const upload of uploads) {
      index++;
      const ch = upload.chapter;
      if (upload.action === 'update') {
        if (!upload.volume) {
          upload.volume = { volume_id: upload.existing?.volume_id ?? '', volume_name: '' };
        }
      } else {
        const group = upload.volumeGroup;
        if (!group) throw new Error(`章节「${ch.title}」没有分配到分卷`);
        // 番茄不允许同时存在多个“无章节的分卷”，所以按上传顺序懒创建：
        // 只有轮到本卷第一章时才建卷，此时上一卷已经有章节了。
        if (!group.volume) {
          group.volume = await createVolume(api, bookId, group.name || '第一卷');
          createdVolumes.push(group.volume);
        }
        upload.volume = group.volume;
      }
      const volumeName = upload.volume?.volume_name ?? '';
      const actionLabel = upload.action === 'update' ? '覆盖' : '新建';
      const timerLabel = upload.timerTime ? ` | 定时 ${formatTimerTime(upload.timerTime)}` : '';
      console.log(`[${index}/${uploads.length}] [${actionLabel}] ${ch.title}  | ${volumeName} | ${ch.charCount} 字${timerLabel}`);
      try {
        const itemOpts = upload.timerTime ? { ...opts, timerTime: upload.timerTime } : opts;
        const result = await uploadOne(api, bookId, upload, itemOpts);
        uploaded.push({
          action: upload.action ?? 'create',
          title: ch.title,
          chapterNo: ch.chapterNo,
          volume: volumeName,
          volumeId: upload.volume?.volume_id ?? '',
          itemId: result.itemId,
          wordNumber: result.wordNumber,
          contentOk: result.contentOk,
          timerStatus: result.timerStatus,
          timerTime: result.timerTime,
          reusedDraft: result.reusedDraft,
        });
        if (opts.verbose) {
          const contentNote = result.contentOk === false ? '（正文长度有差异）' : '';
          console.log(`    ✓ ${result.itemId}${contentNote}`);
        }
      } catch (error) {
        failed.push({
          title: ch.title,
          chapterNo: ch.chapterNo,
          volume: volumeName,
          itemId: upload.itemId,
          error: error.message,
        });
        console.log(`    ✗ 失败：${error.message}`);
      }
      if (index < uploads.length && opts.delay > 0) await sleep(opts.delay);
    }

    await sleep(1200);
    let after = await getChapters(api, bookId);
    let afterById = new Map(after.map((c) => [c.item_id, c]));
    let missing = [];
    for (let attempt = 1; attempt <= 5; attempt++) {
      missing = [];
      for (const item of uploaded) {
        const found = afterById.get(item.itemId) ?? after.find((c) => c.title === item.title);
        if (found && found.title === item.title) continue;
        // 章节列表可能比发布接口晚几秒更新；用 edit_article 多试几次，避免误报缺章。
        let confirmed = false;
        for (let retry = 0; retry < 3; retry++) {
          try {
            const data = await readArticle(api, bookId, item.itemId);
            if (data && data.title === item.title) { confirmed = true; break; }
          } catch { /* keep waiting */ }
          await sleep(800);
        }
        if (!confirmed) missing.push(item);
      }
      if (!missing.length) break;
      await sleep(1800);
      after = await getChapters(api, bookId);
      afterById = new Map(after.map((c) => [c.item_id, c]));
    }
    const sourceCheck = checkSourceSnapshot(chapters);

    const updated = uploaded.filter((item) => item.action === 'update');
    const created = uploaded.filter((item) => item.action === 'create');
    const result = {
      ok: failed.length === 0 && missing.length === 0 && conflicts.length === 0 && sourceCheck.ok,
      startedAt,
      finishedAt: new Date().toISOString(),
      book: { id: bookId, name: bookName },
      dir,
      mode: opts.overwrite ? 'overwrite' : opts.draft ? 'draft' : opts.daily ? 'schedule-series' : opts.timerTime ? 'schedule' : 'publish',
      overwrite: opts.overwrite,
      timerTime: opts.timerTime ? String(opts.timerTime) : '',
      timerTimeText: opts.timerTime ? formatTimerTime(opts.timerTime) : '',
      daily: opts.daily || 0,
      scheduleStart: opts.scheduleStart ? String(opts.scheduleStart) : '',
      scheduleStartText: opts.scheduleStart ? formatTimerTime(opts.scheduleStart) : '',
      sourceCount: chapters.length,
      selectedCount: selected.length,
      publishedBefore: published.length,
      skippedExisting: skipped.map((s) => ({ title: s.chapter.title, chapterNo: s.chapter.chapterNo, reason: s.reason, itemId: s.itemId })),
      filteredOut: filtered.map((f) => ({ title: f.chapter.title, chapterNo: f.chapter.chapterNo, reason: f.reason })),
      conflicts: conflicts.map((c) => ({
        title: c.chapter?.title ?? '',
        chapterNo: c.chapter?.chapterNo ?? null,
        reason: c.reason,
        itemId: c.chapter?.itemId ?? null,
      })),
      extras: extras.map((c) => ({ title: c.title, itemId: c.item_id, volumeId: c.volume_id })),
      sourceUnchanged: sourceCheck.ok,
      sourceChanged: sourceCheck.changed,
      sourceMissing: sourceCheck.missing,
      volumesCreated: createdVolumes.map((v) => ({ id: v.volume_id, name: v.volume_name })),
      updated,
      created,
      uploaded,
      failed,
      missingAfterUpload: missing.map((m) => ({ title: m.title, itemId: m.itemId })),
      chapterCountAfter: after.length,
    };

    console.log('\n=== 上传结果 ===');
    console.log(`源文件：${chapters.length} 章`);
    if (opts.timerTime) console.log(`定时发布时间：${formatTimerTime(opts.timerTime)}`);
    if (opts.daily) console.log(`定时排期：从 ${formatTimerTime(opts.scheduleStart)} 起，每天 ${opts.daily} 章`);
    if (opts.overwrite) {
      console.log(`覆盖更新：${updated.length} 章`);
      console.log(`新建：${created.length} 章`);
      console.log(`线上未匹配（保留）：${extras.length} 章`);
    } else {
      console.log(`线上已存在跳过：${skipped.length} 章`);
      console.log(`本次上传成功：${created.length} 章`);
    }
    if (failed.length) console.log(`失败：${failed.length} 章`);
    if (conflicts.length) console.log(`标题/章节号冲突未上传：${conflicts.length} 章`);
    if (missing.length) console.log(`上传后回查缺失：${missing.length} 章`);
    console.log(`作品当前章节数：${after.length} 章`);
    console.log(`新建分卷：${createdVolumes.length} 个`);
    if (opts.daily && created.length) {
      const byDay = new Map();
      for (const item of created) {
        const key = String(item.timerTime ?? '');
        if (!key) continue;
        if (!byDay.has(key)) byDay.set(key, []);
        byDay.get(key).push(item);
      }
      console.log('\n定时排期：');
      for (const [key, items] of [...byDay].sort((a, b) => Number(a[0]) - Number(b[0]))) {
        const nos = items.map((i) => i.chapterNo).filter((n) => n != null).sort((a, b) => a - b);
        const range = nos.length
          ? (nos[0] === nos[nos.length - 1] ? `第${nos[0]}章` : `第${nos[0]}-${nos[nos.length - 1]}章`)
          : '';
        console.log(`- ${formatTimerTime(Number(key))}：${range}（${items.length} 章）`);
      }
    }
    if (failed.length) {
      console.log('\n失败章节：');
      for (const f of failed) console.log(`- ${f.title}：${f.error}`);
    }
    if (conflicts.length) printConflicts(conflicts);
    if (missing.length) {
      console.log('\n回查缺失章节：');
      for (const m of missing) console.log(`- ${m.title}（${m.itemId}）`);
    }

    fs.mkdirSync(reportDir, { recursive: true });
    const reportPath = path.join(reportDir, `fanqie-upload-${stamp()}.json`);
    fs.writeFileSync(reportPath, JSON.stringify(result, null, 2), 'utf8');
    console.log(`\n[i] 报告：${reportPath}`);

    if (opts.json) console.log(`\n${JSON.stringify({ ok: result.ok, mode: result.mode, updated: updated.length, created: created.length, failed: failed.length, conflicts: conflicts.length, missing: missing.length, extras: extras.length, sourceUnchanged: result.sourceUnchanged, chapterCountAfter: after.length, reportPath })}`);

    if (!result.ok) process.exitCode = 1;
  } finally {
    const finalSourceCheck = checkSourceSnapshot(chapters);
    if (finalSourceCheck.ok) {
      console.log(`\n[只读] 本地原文未被修改（${chapters.length} 个文件 SHA-256 一致）`);
    } else {
      console.error('\n[只读] 本地原文在运行期间被修改，违反“上传禁止修改本地原文”约束：');
      for (const file of finalSourceCheck.changed) console.error(`- 内容变化：${file}`);
      for (const file of finalSourceCheck.missing) console.error(`- 文件丢失/不可读：${file}`);
      process.exitCode = 1;
    }
    await browser.close().catch(() => {});
  }
}

function booksNameFallback(name, id) {
  return name || `book-${id}`;
}

function printConflicts(conflicts) {
  console.log('\n标题/章节号冲突（未上传，避免重复章节）：');
  for (const conflict of conflicts) {
    console.log(`- ${conflict.chapter.title}：${conflict.reason}`);
  }
}

main().catch((error) => {
  console.error(`\n[FAIL] ${error.message}`);
  if (/登录|login|未登录/i.test(error.message)) {
    console.error('请在发布浏览器里登录番茄作家后台后重试。');
  }
  process.exitCode = 1;
});
