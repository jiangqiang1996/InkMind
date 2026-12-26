#!/usr/bin/env node
/**
 * 美团小说（蛙蛙写作 wawawriter.com）投稿辅助 / 只读巡检器
 *
 * 连接发布浏览器（CDP，默认 http://127.0.0.1:9333，与番茄共用 .cache/pw-profile），
 * 打开或复用蛙蛙写作投稿页 https://wawawriter.com/submission/create ，检测登录态，
 * 抓取表单 / 按钮 / 输入框 / 富文本编辑器结构保存到 .cache/inspect/meituan/，并按与番茄
 * 一致的只读规则解析本地章节（第 1 行标题原文、第 2 行空行、第 3 行起正文、SHA-256 复核）。
 *
 * 安全边界：本脚本只导航与读取页面、写 .cache/ 快照，不点击、不填写、不投稿、不改本地原文。
 * 最终投稿由代理在用户明确确认后，在已登录的浏览器中辅助完成；不要做无人值守自动提交。
 *
 * 用法（在作品目录或工作空间执行，或经 InkMind run_skill_script 调用）：
 *   node .inkmind/skills/chapter-upload/scripts/meituan-publish.mjs --inspect --dir "正文"
 *   node .inkmind/skills/chapter-upload/scripts/meituan-publish.mjs --inspect --goto --url "https://wawawriter.com/submission/create"
 *   node .inkmind/skills/chapter-upload/scripts/meituan-publish.mjs --list --dir "正文"
 *   node .inkmind/skills/chapter-upload/scripts/meituan-publish.mjs --inspect --no-launch
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { chromium, ensureCdp } from './cdp.mjs';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(SCRIPT_DIR, '..', '..', '..', '..');
const DEFAULT_CDP = process.env.MEITUAN_CDP || process.env.FANQIE_CDP || 'http://127.0.0.1:9333';
const DEFAULT_PROFILE = path.join(PROJECT_ROOT, '.cache', 'pw-profile');
const MEITUAN_CREATE_URL = 'https://wawawriter.com/submission/create';
const INSPECT_DIR = path.join(PROJECT_ROOT, '.cache', 'inspect', 'meituan');

function printHelp() {
  console.log(`美团/蛙蛙写作投稿巡检器（只读，不会点击或投稿）

用法：
  node .inkmind/skills/chapter-upload/scripts/meituan-publish.mjs [选项]

选项：
  --inspect            巡检投稿页并解析本地章节（默认）；只导航/读取，不填写不投稿
  --list               只解析并列出本地章节、复核 SHA-256，不连接浏览器
  --merge-out <文件>   把分章 txt 按章号顺序合并为单个投稿 txt（蛙蛙投稿要求单文件 txt/docx），不连浏览器、只读源文件
  --preflight          发版前检查：正文完整性/缺号、封面图片、发版资料文档与必填字段；缺项退出 1（只读源文件，不修改原文）
  --dir, --work <目录> 正文目录，默认 当前目录/正文
  --url <url>          投稿/列表/详情页 URL，默认 ${MEITUAN_CREATE_URL}
  --goto               强制把已打开的蛙蛙标签页导航到 --url（默认复用当前页、不刷新，避免冲掉已填内容）
  --cdp <url>          CDP 地址，默认 ${DEFAULT_CDP}
  --profile <目录>     浏览器 profile（自动拉起时使用），默认 .cache/pw-profile
  --browser <路径>     指定 Edge / Chrome / Chromium 可执行文件（默认按当前平台自动查找）
  --wait <毫秒>        打开/切换页面后等待渲染，默认 6000
  --html               兼容保留：巡检默认就把 HTML 与 JSON 一起保存到 .cache/inspect/meituan/
  --no-launch          浏览器没启动时不自动拉起，直接提示运行登录启动器
  --json               结束时额外输出一行机器可读 JSON
  --help, -h           显示本帮助

首次使用：
  经 run_skill_script 运行 scripts/open-meituan-browser.mjs（或在终端执行
  node .inkmind/skills/chapter-upload/scripts/open-meituan-browser.mjs），
  在打开的 Edge / Chrome / Chromium 窗口登录蛙蛙写作（wawawriter.com），再执行 --inspect。`);
}

function parseArgs(argv) {
  const out = {
    cdp: DEFAULT_CDP,
    profile: DEFAULT_PROFILE,
    browser: '',
    dir: '正文',
    url: MEITUAN_CREATE_URL,
    wait: 6000,
    goto: false,
    html: true,
    json: false,
    list: false,
    mergeOut: '',
    preflight: false,
    launch: true,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const value = () => {
      const v = argv[++i];
      if (v === undefined || v.startsWith('--')) throw new Error(`参数 ${arg} 缺少值`);
      return v;
    };
    switch (arg) {
      case '--dir':
      case '--work':
        out.dir = value();
        break;
      case '--url':
        out.url = value();
        break;
      case '--cdp':
        out.cdp = value();
        break;
      case '--profile':
        out.profile = value();
        break;
      case '--browser':
        out.browser = value();
        break;
      case '--wait':
        out.wait = Number(value());
        break;
      case '--goto':
        out.goto = true;
        break;
      case '--html':
        out.html = true;
        break;
      case '--json':
        out.json = true;
        break;
      case '--list':
        out.list = true;
        break;
      case '--merge-out':
        out.mergeOut = value();
        break;
      case '--preflight':
        out.preflight = true;
        break;
      case '--inspect':
        out.list = false;
        break;
      case '--no-launch':
        out.launch = false;
        break;
      case '--help':
      case '-h':
        printHelp();
        process.exit(0);
        break;
      default:
        throw new Error(`未知参数：${arg}`);
    }
  }
  if (!Number.isFinite(out.wait) || out.wait < 0) out.wait = 6000;
  return out;
}

// ---- 本地章节解析（与 upload.mjs 同一套只读规则）----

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

function parseChapterFile(file, rootDir) {
  // 本地正文只读：只读 Buffer 并在内存解析，绝不写回、改名或格式化源文件。
  const buffer = fs.readFileSync(file);
  const raw = buffer.toString('utf8').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const lines = raw.split('\n');
  // 标题严格取第 1 行原文：只去行尾 \r，不 trim、不补编号、不加后缀。
  const title = (lines.shift() ?? '').replace(/\r$/, '');
  while (lines.length && !lines[0].trim()) lines.shift();
  const paras = lines
    .map((line) => line.replace(/^[\s\u3000]+/, '').trimEnd())
    .filter((line) => line.length > 0);
  const rel = path.relative(rootDir, file);
  const chapterNo = chapterNoFromTitle(title) ?? chapterNoFromFile(file);
  return {
    file,
    rel,
    title,
    chapterNo,
    paras,
    charCount: paras.join('').length,
    sourceHash: crypto.createHash('sha256').update(buffer).digest('hex'),
    sourceSize: buffer.length,
  };
}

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

function scanChapters(opts) {
  const dir = path.resolve(opts.dir || '正文');
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
    throw new Error(`正文目录不存在：${dir}`);
  }
  const files = walkTxt(dir);
  if (!files.length) throw new Error(`目录里没有 .txt 文件：${dir}`);

  const chapters = files.map((file) => parseChapterFile(file, dir));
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
    }
    if (!ch.paras.length) problems.push(`${ch.rel}：标题之后没有正文段落`);
    if (byTitle.has(ch.title)) {
      problems.push(`章节标题重复：${byTitle.get(ch.title).rel} 与 ${ch.rel}（${ch.title}）`);
    } else {
      byTitle.set(ch.title, ch);
    }
    if (ch.chapterNo != null) {
      if (byNo.has(ch.chapterNo)) {
        problems.push(`章节号重复：${byNo.get(ch.chapterNo).rel} 与 ${ch.rel}（第 ${ch.chapterNo} 章）`);
      } else {
        byNo.set(ch.chapterNo, ch);
      }
    }
  }

  if (problems.length) {
    throw new Error(`源目录校验失败，未连接/未投稿：\n- ${problems.join('\n- ')}`);
  }

  chapters.sort((a, b) => {
    const an = a.chapterNo ?? Number.MAX_SAFE_INTEGER;
    const bn = b.chapterNo ?? Number.MAX_SAFE_INTEGER;
    if (an !== bn) return an - bn;
    return a.rel.localeCompare(b.rel, 'zh-CN', { numeric: true });
  });
  return { dir, chapters };
}

// ---- 浏览器连接（使用技能包内置跨平台 CDP 客户端与共享专用 profile）----

async function connectCDP(cdp) {
  try {
    return await chromium.connectOverCDP(cdp, { timeout: 45000 });
  } catch (e) {
    const last = e instanceof Error ? e.message.split('\n')[0] : String(e);
    throw new Error(
      `连不上发布浏览器（${cdp}）：${last}\n` +
        '请先运行技能包内 scripts/open-meituan-browser.mjs（或 scripts/open-fanqie-browser.mjs --login），在打开的窗口登录蛙蛙写作。',
    );
  }
}

async function inspectPage(page) {
  return page.evaluate(() => {
    const txt = (el) => (el instanceof HTMLElement ? el.innerText : el.textContent) ?? '';
    const vis = (el) => {
      if (!(el instanceof HTMLElement)) return false;
      const r = el.getBoundingClientRect();
      const st = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && st.visibility !== 'hidden' && st.display !== 'none';
    };

    const bodyText = document.body ? document.body.innerText ?? '' : '';

    const buttons = [...document.querySelectorAll('button, a, [role="button"], [class*="button"], [class*="btn"]')]
      .filter(vis)
      .map((el) => txt(el).replace(/\s+/g, ' ').trim())
      .filter((s) => s && s.length <= 40)
      .slice(0, 150);

    const links = [...document.querySelectorAll('a[href]')]
      .map((a) => ({
        text: txt(a).replace(/\s+/g, ' ').trim().slice(0, 40),
        href: a.href || '',
      }))
      .filter((l) => l.text || l.href)
      .slice(0, 120);

    const inputs = [...document.querySelectorAll('input, textarea')]
      .filter(vis)
      .map((el) => ({
        tag: el.tagName.toLowerCase(),
        type: el.type || '',
        name: el.name || '',
        id: el.id || '',
        placeholder: el.placeholder || '',
        ariaLabel: el.getAttribute('aria-label') || '',
        value: String(el.value ?? '').slice(0, 80),
        required: !!el.required,
      }))
      .slice(0, 120);

    const editables = [...document.querySelectorAll('[contenteditable=""], [contenteditable="true"], [role="textbox"], .ql-editor, .ProseMirror, [class*="editor"]')]
      .filter(vis)
      .map((el) => ({
        tag: el.tagName.toLowerCase(),
        role: el.getAttribute('role') || '',
        contenteditable: el.getAttribute('contenteditable') || '',
        id: el.id || '',
        className: typeof el.className === 'string' ? el.className.slice(0, 120) : '',
        placeholder: el.getAttribute('data-placeholder') || el.getAttribute('placeholder') || el.getAttribute('aria-label') || '',
        ariaLabel: el.getAttribute('aria-label') || '',
        textLen: txt(el).length,
        textPreview: txt(el).replace(/\s+/g, ' ').trim().slice(0, 200),
      }))
      .slice(0, 60);

    const forms = [...document.querySelectorAll('form')].slice(0, 20).map((f) => ({
      id: f.id || '',
      action: f.action || '',
      method: f.method || '',
      fields: f.querySelectorAll('input, textarea, select, [contenteditable]').length,
    }));

    // 隐藏的文件上传框（稿件 / 封面 / 成绩图）：file input 通常 zero-size，不能按可见性过滤。
    const fileInputs = [...document.querySelectorAll('input[type="file"]')].map((el) => {
      const item = el.closest('.el-form-item, .el-upload, .el-upload-dragger, label, .field, div');
      const labelText = item
        ? (item.innerText || item.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 140)
        : '';
      return {
        accept: el.accept || '',
        name: el.name || '',
        id: el.id || '',
        multiple: !!el.multiple,
        hidden: el.offsetParent === null,
        label: labelText,
      };
    });

    // 单选组（投稿入口 / 长篇 / 频道 / 状态）：取 value、选中态与关联标签文案。
    const radios = [...document.querySelectorAll('input[type="radio"]')].map((el) => {
      let label = '';
      if (el.id) {
        const lab = document.querySelector('label[for="' + el.id + '"]');
        if (lab) label = (lab.innerText || lab.textContent || '').replace(/\s+/g, ' ').trim();
      }
      if (!label) {
        const wrap = el.closest('label, .el-radio, .el-radio-button, .radio, .el-form-item, div');
        label = wrap
          ? (wrap.innerText || wrap.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 60)
          : '';
      }
      return { name: el.name || '', value: el.value || '', checked: !!el.checked, label };
    });

    return {
      url: location.href,
      title: document.title,
      bodyText: bodyText.slice(0, 8000),
      hasPassword: !!document.querySelector('input[type="password"]'),
      buttons,
      links,
      inputs,
      editables,
      fileInputs,
      radios,
      forms,
    };
  });
}

// ---- 页面状态 / 登录态判定 ----
function pathnameOf(u) {
  try {
    return new URL(String(u || '')).pathname || '/';
  } catch {
    return String(u || '');
  }
}

function isMarketingHomeUrl(u) {
  const p = pathnameOf(u).replace(/\/+$/, '') || '/';
  return p === '' || p === '/' || p === '/home' || p === '/index' || p === '/index.html';
}

function isAuthUrl(u) {
  return /login|passport|sso|signin|register|\/auth|\/signup/i.test(String(u || ''));
}

// 投稿 / 作家工作台等应用内录入流程；营销首页、笔记、课程、广场等不算受保护表单。
function isAppFlowUrl(u) {
  const s = String(u || '');
  if (isMarketingHomeUrl(s)) return false;
  const p = pathnameOf(s);
  return /^\/submission(\/|$)/i.test(p)
    || /^\/writer(\/|$)/i.test(p)
    || /^\/work(\/|$)/i.test(p)
    || /^\/manage(\/|$)/i.test(p)
    || /\/(create|edit|publish|draft)(\/|$)/i.test(p);
}

// 未登录时首页 / 登录弹窗常见的登录、扫码、注册入口；登录后顶栏变为头像 / 笔名，不再出现。
function detectLoggedOutCta(snap) {
  const buttons = Array.isArray(snap.buttons) ? snap.buttons : [];
  const btnHit = buttons.some((b) => {
    const t = String(b ?? '').trim();
    if (!t) return false;
    return t === '登录' || t === '登陆'
      || /微信扫码登录|手机号登录|扫码登录|验证码登录|登录\/注册/.test(t)
      || /^(免费注册|立即注册|注册|登录|登陆)/.test(t);
  });
  const textHit = /微信扫码登录|手机号登录|扫码登录|验证码登录|登录享权益|新用户注册仅|免费注册领取|登录\/注册|请先登录/.test(snap.bodyText || '');
  return btnHit || textHit;
}

// 合并稿防误拆：平台导入器会把“行首形似章节标题”的行切成新章节
// （例如正文段落以量词“第N回扑来”开头，“回”是次数而非章回标题）。
// 真正的章节标题只有每个源文件第 1 行（chapters 的 title）；其余行首命中标题模式的正文，
// 合并回上一个非空段落：仅去掉段落间换行与该段段首缩进，不删任何文字，避免导入多出假章节又不丢正文。
function deRiskMergedHeadings(text, titleSet, fixes) {
  const re = /^第\s*[0-9０-９一二三四五六七八九十百千零〇两]+\s*[章节回卷部]/;
  const out = [];
  for (const line of text.split('\n')) {
    const t = line.trim();
    const isRealTitle = titleSet.has(t);
    if (t && re.test(t) && !isRealTitle) {
      let j = out.length - 1;
      while (j >= 0 && !out[j].trim()) j--;
      if (j >= 0) {
        out[j] = out[j].replace(/\s+$/, '') + line.replace(/^\s+/, '');
        fixes.push(t.slice(0, 40));
        continue;
      }
    }
    out.push(line);
  }
  return out.join('\n');
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));

  // --list：只解析本地章节，不连浏览器、不写线上
  if (opts.list) {
    const { dir, chapters } = scanChapters(opts);
    console.log(`=== 本地章节清单（只读）${dir} ===`);
    console.log(`共 ${chapters.length} 章\n`);
    for (const ch of chapters) {
      const no = ch.chapterNo == null ? '  - ' : String(ch.chapterNo).padStart(4, ' ');
      console.log(`${no}  ${ch.title}  （${ch.paras.length} 段 / ${ch.charCount} 字 / ${ch.rel}）`);
    }
    const check = checkSourceSnapshot(chapters);
    console.log('');
    if (check.ok) {
      console.log(`[只读] 本地原文未被修改（${chapters.length} 个文件 SHA-256 一致）`);
    } else {
      console.log(`[!] 运行期间本地原文发生变化：${[...check.changed, ...check.missing].join(', ')}`);
      process.exitCode = 1;
    }
    return { ok: check.ok };
  }

  // --merge-out：把分章 txt 按章号顺序合并成单个投稿文件。
  // 蛙蛙 / 美团投稿要求上传单个 txt/docx（≤10M）；只读源文件，合并产物写到正文目录之外（建议项目 .cache/）。
  if (opts.mergeOut) {
    const { dir, chapters } = scanChapters(opts);
    const parts = [];
    let totalChars = 0;
    for (const ch of chapters) {
      const buf = fs.readFileSync(ch.file);
      let text = buf.toString('utf8').replace(/^﻿/, '').replace(/\r\n?/g, '\n');
      text = text.replace(/\s+$/, '');
      totalChars += text.replace(/\s/g, '').length;
      parts.push(text);
    }
    const mergeCheck = checkSourceSnapshot(chapters);
    if (!mergeCheck.ok) {
      throw new Error(`合并期间源文件发生变化，已中止且未写出合并稿：${[...mergeCheck.changed, ...mergeCheck.missing].join(', ')}`);
    }
    const mergedRaw = parts.join('\n\n') + '\n';
    const titleSet = new Set(chapters.map((c) => c.title.trim()));
    const mergeFixes = [];
    const merged = deRiskMergedHeadings(mergedRaw, titleSet, mergeFixes);
    const outPath = path.resolve(opts.mergeOut);
    const rel = path.relative(dir, outPath);
    const inside = rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
    const novelDir = path.basename(dir) === '正文' ? path.dirname(dir) : null;
    const relNovel = novelDir ? path.relative(novelDir, outPath) : null;
    const insideNovel = relNovel !== null && (relNovel === '' || (!relNovel.startsWith('..') && !path.isAbsolute(relNovel)));
    if (inside || insideNovel) {
      throw new Error(`拒绝把合并产物写进正文/作品目录：${outPath}；请输出到作品目录之外（如项目 .cache/）。`);
    }
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, merged, 'utf8');
    const stat = fs.statSync(outPath);
    console.log('=== 合并投稿文件（只读源文件，未修改原文）===');
    console.log(`正文目录：${dir}`);
    console.log(`章节数：${chapters.length}（${chapters[0]?.title ?? ''} … ${chapters[chapters.length - 1]?.title ?? ''}）`);
    console.log(`非空白字符数（约作品字数）：${totalChars}`);
    console.log(`防误拆归一化：${mergeFixes.length} 处${mergeFixes.length ? ' -> ' + mergeFixes.join(' | ') : '无'}`);
    console.log(`合并文件：${outPath}（${(stat.size / 1024 / 1024).toFixed(2)} MB）`);
    return { ok: true, mergePath: outPath, chapters: chapters.length, totalChars };
  }

  // --preflight：发版前只读检查——正文完整性/缺号、封面图片、发版资料文档。
  // 缺少发版必需资料或正文内容异常时退出 1，提示停止并询问用户；绝不自行补写/生成封面/改原文。
  if (opts.preflight) {
    const problems = [];
    const warnings = [];
    let chapters = [];
    let dir = path.resolve(opts.dir || '正文');
    try {
      const r = scanChapters(opts);
      dir = r.dir;
      chapters = r.chapters;
      const check = checkSourceSnapshot(chapters);
      if (!check.ok) problems.push('正文只读复核失败：' + [...check.changed, ...check.missing].join(', '));
    } catch (e) {
      problems.push('正文校验失败：' + (e instanceof Error ? e.message : String(e)).replace(/\n/g, ' / '));
    }

    // 章节号连续性（缺失章节 / 内容缺失）
    if (chapters.length) {
      const nums = chapters.map((c) => c.chapterNo).filter((n) => n != null).sort((a, b) => a - b);
      if (nums.length !== chapters.length) warnings.push(`有 ${chapters.length - nums.length} 章无法识别章号，无法自动核对连续性`);
      if (nums.length) {
        const seen = new Set(nums);
        const max = nums[nums.length - 1];
        const missing = [];
        for (let n = 1; n <= max; n++) if (!seen.has(n)) missing.push(n);
        if (missing.length) problems.push(`正文缺号（内容可能缺失）：${missing.slice(0, 60).join(', ')}${missing.length > 60 ? ' …' : ''}`);
      }
    }

    const novelRoot = path.basename(dir) === '正文' ? path.dirname(dir) : dir;
    const listFiles = (d, re) => {
      const out = [];
      const walk = (x) => {
        if (!fs.existsSync(x)) return;
        for (const e of fs.readdirSync(x, { withFileTypes: true })) {
          if (e.name.startsWith('.')) continue;
          const f = path.join(x, e.name);
          if (e.isDirectory()) walk(f);
          else if (re.test(e.name)) out.push(f);
        }
      };
      walk(d);
      return out.sort();
    };

    const releaseDir = path.join(novelRoot, '设计', '发版介绍');
    const docs = listFiles(releaseDir, /\.(md|markdown|txt)$/i);
    const releaseDoc = docs.find((f) => /发版资料|发版介绍/i.test(path.basename(f))) || docs[0] || null;
    if (!releaseDoc) problems.push('缺少发版资料：未在 设计/发版介绍 下找到发版资料文档（.md/.txt）');
    else if (!fs.readFileSync(releaseDoc, 'utf8').trim()) problems.push('发版资料为空：' + releaseDoc);

    const coverDir = path.join(novelRoot, '设计', '封面设计');
    const coverFiles = listFiles(coverDir, /\.(png|jpe?g)$/i);
    const cover = coverFiles.find((f) => /封面|cover/i.test(path.basename(f))) || coverFiles[0] || null;
    if (!cover) problems.push('缺少封面图片：未在 设计/封面设计 下找到 png/jpg 封面（如 封面.png / cover.png）');
    else {
      const coverMb = fs.statSync(cover).size / 1048576;
      if (coverMb > 5) problems.push(`封面超过平台限制 5MB：${path.basename(cover)}（${coverMb.toFixed(2)} MB）`);
    }

    const fieldChecks = [
      { label: '作品名称/书名', pattern: /作品名称|书名/ },
      { label: '笔名', pattern: /笔名/ },
      { label: '简介', pattern: /简介/ },
      { label: '频道/男频/女频', pattern: /频道|男频|女频|目标读者/ },
      { label: '连载/完结/状态', pattern: /连载|完结|状态/ },
      { label: '分类/类目/题材', pattern: /分类|类目|题材/ },
      { label: '标签', pattern: /标签/ },
    ];
    const fieldHits = [];
    if (releaseDoc && fs.existsSync(releaseDoc)) {
      const t = fs.readFileSync(releaseDoc, 'utf8');
      for (const field of fieldChecks) {
        const hit = field.pattern.test(t);
        fieldHits.push(`${field.label}：${hit ? '有' : '未发现'}`);
        if (!hit) problems.push(`发版资料缺少平台必填字段：${field.label}`);
      }
    }

    console.log('=== 美团发版前检查（只读，缺项即停，不修改原文）===');
    console.log(`作品目录：${novelRoot}`);
    console.log(`正文：${chapters.length ? `${chapters.length} 章（${chapters[0]?.title ?? ''} … ${chapters[chapters.length - 1]?.title ?? ''}）` : '未通过'}`);
    console.log(`发版资料：${releaseDoc ?? '(未找到)'}`);
    console.log(`封面：${cover ? `${cover}（${(fs.statSync(cover).size / 1048576).toFixed(2)} MB）` : '(未找到)'}`);
    if (fieldHits.length) console.log(`发版资料字段速览（仍需逐项核对）：${fieldHits.join('；')}`);
    for (const w of warnings) console.log('[!] ' + w);
    for (const p of problems) console.log('[x] ' + p);
    const ok = problems.length === 0;
    if (!ok) {
      console.log('');
      console.log('STOP：缺少发版必需资料或正文内容异常。禁止自行补写简介/标签/类目、生成或更换封面、猜测笔名/状态或其他取值，也禁止修改小说原文。');
      console.log('请停止执行，把以上缺项告知用户，并询问用户如何处理（补充资料 / 指定取值 / 授权处理方式）后再继续。');
    } else {
      console.log('');
      console.log('[i] 结构检查通过。仍需逐项确认平台必填项（书名/笔名/简介/频道/状态/类目/标签等）均来自发版资料或用户明确确认；任一缺失同样停止并询问用户。');
    }
    return { ok, problems, warnings, cover, releaseDoc, chapters: chapters.length };
  }

  // --inspect（默认）：本地解析 best-effort，不阻塞页面巡检
  const scan = { chapters: [], scanError: null, dir: path.resolve(opts.dir || '正文') };
  try {
    const result = scanChapters(opts);
    scan.chapters = result.chapters;
    scan.dir = result.dir;
  } catch (e) {
    scan.scanError = e instanceof Error ? e.message : String(e);
  }

  await ensureCdp({
    cdp: opts.cdp,
    profile: opts.profile,
    launch: opts.launch,
    browser: opts.browser,
    home: opts.url || MEITUAN_CREATE_URL,
    openScript: 'scripts/open-meituan-browser.mjs',
  });
  const browser = await connectCDP(opts.cdp);
  const ctx = browser.contexts()[0];
  if (!ctx) throw new Error('CDP 已连接，但没有浏览器上下文。');

  const pages = ctx.pages();
  let page = pages.find((p) => p.url().includes('wawawriter.com'));
  if (!page) {
    page = await ctx.newPage();
    await page.goto(opts.url, { waitUntil: 'domcontentloaded', timeout: 60000 });
  } else {
    await page.bringToFront();
    const current = page.url();
    const inApp = isAppFlowUrl(current) && !isMarketingHomeUrl(current);
    // 已在投稿 / 编辑等应用内页面时默认不刷新，避免冲掉已填内容；
    // 停留在营销首页、登录注册页或笔记 / 广场等非录入页时自动进入投稿目标
    // （覆盖未登录被重定向到首页、登录后重跑这两种情况）；--goto 始终强制导航。
    if (opts.goto || !inApp) {
      await page.goto(opts.url, { waitUntil: 'domcontentloaded', timeout: 60000 });
    }
  }
  await page.waitForTimeout(opts.wait);

  const snap = await inspectPage(page);
  const finalUrl = page.url();

  // 页面状态 / 登录态判定：以路由为主、登录入口为辅；
  // 营销首页的 AI 快捷创作组件（quick-draft-panel 等）不算投稿表单，避免假阴性。
  const onMarketing = isMarketingHomeUrl(finalUrl);
  const authUrl = isAuthUrl(finalUrl);
  const hasPassword = !!snap.hasPassword;
  const loggedOutCta = detectLoggedOutCta(snap);
  const targetIsSubmission = /\/submission\/create/i.test(opts.url);
  const redirectedToMarketing = targetIsSubmission && onMarketing;
  const inAppFlow = isAppFlowUrl(finalUrl) && !onMarketing;

  let state;
  const reasons = [];
  if (authUrl || hasPassword) {
    state = 'needs_login';
    if (authUrl) reasons.push('URL 像登录 / 鉴权页');
    if (hasPassword) reasons.push('页面存在密码输入框');
  } else if (inAppFlow) {
    state = 'submission_area';
  } else if (onMarketing) {
    if (loggedOutCta || redirectedToMarketing) {
      state = 'needs_login';
      if (redirectedToMarketing) reasons.push('访问投稿页被重定向到首页（未登录或登录失效）');
      if (loggedOutCta) reasons.push('页面存在 登录 / 扫码登录 / 注册 入口');
    } else {
      state = 'marketing_home';
      reasons.push('停留在营销首页，自动进入投稿页未成功');
    }
  } else if (loggedOutCta) {
    state = 'needs_login';
    reasons.push('页面存在 登录 / 扫码登录 / 注册 入口');
  } else {
    state = 'unknown';
    reasons.push('未识别的页面状态，以快照 JSON / HTML 为准');
  }

  const loginLikely = state === 'needs_login';
  const reachedForm = state === 'submission_area';

  const sourceCheck = scan.chapters.length
    ? checkSourceSnapshot(scan.chapters)
    : { ok: true, changed: [], missing: [] };

  fs.mkdirSync(INSPECT_DIR, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const jsonPath = path.join(INSPECT_DIR, `${stamp}.json`);
  const htmlPath = path.join(INSPECT_DIR, `${stamp}.html`);

  const record = {
    fetchedAt: new Date().toISOString(),
    platform: 'meituan',
    cdp: opts.cdp,
    requestedUrl: opts.url,
    finalUrl,
    state,
    reachedForm,
    loginLikely,
    loginReasons: reasons,
    chapterCount: scan.chapters.length,
    scanError: scan.scanError,
    sourceOk: sourceCheck.ok,
    sourceChanged: sourceCheck.changed,
    sourceMissing: sourceCheck.missing,
    snapshotJson: jsonPath,
    snapshotHtml: htmlPath,
    ...snap,
  };
  fs.writeFileSync(jsonPath, JSON.stringify(record, null, 2), 'utf8');
  const html = await page.content();
  fs.writeFileSync(htmlPath, html, 'utf8');

  // 本地章节解析是 best-effort：解析失败不阻塞页面巡检，只由 sourceCheck 拦截运行期间源文件被改动
  const ready = reachedForm && sourceCheck.ok;

  console.log('=== 美团/蛙蛙写作 投稿巡检（只读，不会点击或投稿）===');
  console.log(`页面：${finalUrl}`);
  console.log(`标题：${snap.title || '(unknown)'}`);
  console.log(`状态：${state}${reasons.length ? `（${reasons.join('；')}）` : ''}`);
  if (state === 'needs_login') {
    console.log('[!] 未登录或登录已失效：访问投稿页被重定向到首页/登录，或页面存在登录、扫码、注册入口。');
    console.log('    请在已打开的 Edge / Chrome / Chromium 窗口完成蛙蛙写作登录（微信扫码 / 手机号验证码），登录后直接重跑本巡检；');
    console.log('    脚本会自动从首页进入投稿页，不要在脚本里填写账号密码，也不要绕过验证码或滑块。');
    console.log('    也可运行技能包内 scripts/open-meituan-browser.mjs 打开登录窗口。');
  } else if (reachedForm) {
    console.log('[i] 已进入美团投稿 / 创作区域；本脚本只巡检、保存快照，不填写、不投稿。');
  } else {
    console.log(`[!] 尚未进入投稿表单（state=${state}）：${reasons.join('；') || '请查看快照确认页面状态'}`);
    console.log('    确认已登录后可加 --goto 强制打开投稿页，或在浏览器手动进入投稿 / 创建页后重跑。');
  }
  console.log(`页面元素：按钮 ${snap.buttons.length}、输入框 ${snap.inputs.length}、富文本/编辑区 ${snap.editables.length}、链接 ${snap.links.length}`);
  if (scan.scanError) {
    console.log(`[!] 本地章节解析：${scan.scanError}`);
  } else if (scan.chapters.length) {
    const first = scan.chapters[0];
    console.log(`本地章节：${scan.chapters.length} 章；首章：${first.title}（${first.paras.length} 段 / ${first.charCount} 字）`);
    console.log(sourceCheck.ok
      ? `[只读] 本地原文未被修改（${scan.chapters.length} 个文件 SHA-256 一致）`
      : `[!] 本地原文运行期间发生变化：${[...sourceCheck.changed, ...sourceCheck.missing].join(', ')}`);
  } else {
    console.log('本地章节：未找到可用正文目录（仅巡检页面）；可用 --dir 指定，或用 --list 单独检查。');
  }
  console.log(`快照 JSON：${jsonPath}`);
  console.log(`快照 HTML：${htmlPath}`);
  if (reachedForm) {
    console.log('[i] 下一步：代理按最新快照映射书名 / 正文 / 分类等字段并在登录页面辅助录入；');
    console.log('    最终「投稿 / 发布 / 提交」前必须向用户展示摘要并取得明确确认，不要无人值守自动提交。');
  }

  if (opts.json) {
    console.log(JSON.stringify({
      platform: 'meituan',
      ok: ready,
      state,
      reachedForm,
      loginLikely,
      loginReasons: reasons,
      finalUrl,
      chapterCount: scan.chapters.length,
      scanError: scan.scanError,
      sourceOk: sourceCheck.ok,
      jsonPath,
      htmlPath,
    }));
  }

  return { ok: ready };
}

main()
  .then((result) => {
    process.exitCode = result && result.ok === false ? 1 : 0;
    // 不调用 browser.close()：直接退出进程只会断开 CDP 连接，
    // 保留用户的 Edge 窗口、标签页与已填内容（登录态在 .cache/pw-profile）。
    setTimeout(() => process.exit(process.exitCode || 0), 120);
  })
  .catch((error) => {
    console.error(`[x] ${error instanceof Error ? error.message : error}`);
    setTimeout(() => process.exit(1), 120);
  });
