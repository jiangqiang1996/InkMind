#!/usr/bin/env node
/**
 * 番茄短故事（短篇小说）自动发布器
 *
 * 适用于「短故事」后台（/publish-short/...），不是长篇小说的章节上传流程。
 * 功能：
 *   - 读取作品目录下的 正文/*.txt、设计/发版介绍/发版资料.md、设计/封面设计/ 下的封面图（默认取最新一张）
 *   - 按发版资料严格解析书名、主分类、标签、试读比例/断点、是否使用 AI、发布协议
 *   - 章节标题严格取源文件第 1 行原文，在短故事编辑器里写成 h1「章节标题」分章节点
 *   - 一个自然段一个 <p>，去掉行首缩进；试读断点插入 <div data-fanqie-type="pay_tag"></div>
 *   - 封面按 3:4 校验，超过 5MB 时在项目 .cache/ 生成压缩副本（绝不改动源文件）
 *   - 支持分步执行（cover / draft / publish）与 --auto 全自动提交
 *   - 全程只读本地原文，结束复核 SHA-256
 *
 * 用法（在作品目录执行，或经 InkMind run_skill_script 调用）：
 *   node .inkmind/skills/fanqie-chapter-upload/scripts/short-story.mjs --work "<作品目录>" --dry-run
 *   node ... --work "<作品目录>" --step cover
 *   node ... --work "<作品目录>" --step draft --item-id <短故事item_id>
 *   node ... --work "<作品目录>" --step publish --item-id <短故事item_id>
 *   node ... --work "<作品目录>" --verify --item-id <短故事item_id>
 *   node ... --work "<作品目录>" --auto
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { chromium, ensureCdp } from './cdp.mjs';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(SCRIPT_DIR, '..', '..', '..', '..');
const CACHE_DIR = path.join(PROJECT_ROOT, '.cache');
const DEFAULT_CDP = process.env.FANQIE_CDP || 'http://127.0.0.1:9333';
const DEFAULT_PROFILE = path.join(PROJECT_ROOT, '.cache', 'pw-profile');
const FANQIE_HOME = 'https://fanqienovel.com/main/writer/home';
const MAX_COVER_BYTES = 5 * 1024 * 1024;

const HELP = `
番茄短故事（短篇小说）发布器

输入：
  --work <目录>          作品根目录（包含 正文/、设计/ 等）
  --dir <目录>           正文目录，默认 <work>/正文
  --meta <文件>          发版资料，默认 <work>/设计/发版介绍/发版资料.md
  --cover <文件>         封面图，默认取 <work>/设计/封面设计/ 内最新一张 png/jpg（重新出图后推荐显式传入）
  --item-id <id>         已有的短故事草稿 item_id
  --cover-uri <uri>      已上传的封面 pic_uri（可代替 --step cover）
  --trial-chapter <n>    试读断点章号（默认按发版资料解析，缺省为 2）
  --allow-draft-rename   作者已确认改名后，允许用新书名/新封面覆盖同一未发布草稿

执行模式（不传 --step / --auto 时只做只读预检，不写入线上）：
  --dry-run              只读预检，输出计划、预览 HTML 与报告
  --step cover           上传封面（结构化写操作，仅上传封面）
  --step draft           保存/更新短故事草稿（标题、正文、分类、封面）
  --step publish         校验草稿并正式提交发布
  --verify               只读核对线上短故事与本地计划
  --auto                 自动完成 cover → draft → publish → verify（未来常规发布）

其他：
  --cdp <url>            CDP 地址，默认 http://127.0.0.1:9333
  --profile <目录>       浏览器 profile，默认 <工作空间>/.cache/pw-profile
  --no-launch            浏览器未启动时不自动拉起
  --state <文件>         状态文件，默认 <工作空间>/.cache/short-story-state.json
  --json                 结束时输出一行机器可读 JSON
  --verbose              输出更多细节
  --help                 显示本帮助

安全约定：
  * 只读取本地原文与发版资料，绝不修改/改名/删除源文件；结束复核 SHA-256。
  * 封面超过 5MB 或比例不符时，只把压缩副本写到项目 .cache/。
  * 书名、章节标题、分类、试读断点、AI 选项全部按发版资料与正文原文。
  * 正文若出现 AI 痕迹词（AI、人工智能、助手、以下是等）直接拒绝。
  * 平台已存在同名短故事、标题预检命中或发布返回 code=-3053 时立即停止并报「书名被占用」，
    由技能流程提供候选书名给用户选择，再改本地书名与封面提示词、重新出图后重跑。
  * 平台已存在同名短故事或线上草稿与本地计划不一致时拒绝覆盖。
`;

// ---------------------------------------------------------------------------
// 基础工具
// ---------------------------------------------------------------------------

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function toInt(value, name) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0) throw new Error(`${name} 需要非负整数，收到：${value}`);
  return n;
}

function parseArgs(argv) {
  const opts = {
    work: '',
    dir: '',
    meta: '',
    cover: '',
    itemId: '',
    coverUri: '',
    trialChapter: 0,
    step: '',
    dryRun: false,
    verify: false,
    auto: false,
    allowDraftRename: false,
    cdp: DEFAULT_CDP,
    profile: DEFAULT_PROFILE,
    launch: true,
    state: path.join(CACHE_DIR, 'short-story-state.json'),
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
      case '--work': opts.work = value(); break;
      case '--dir': opts.dir = value(); break;
      case '--meta': opts.meta = value(); break;
      case '--cover': opts.cover = value(); break;
      case '--item-id': opts.itemId = value(); break;
      case '--cover-uri': opts.coverUri = value(); break;
      case '--trial-chapter': opts.trialChapter = toInt(value(), '--trial-chapter'); break;
      case '--step': opts.step = value(); break;
      case '--dry-run': opts.dryRun = true; break;
      case '--verify': opts.verify = true; break;
      case '--auto': opts.auto = true; break;
      case '--allow-draft-rename': opts.allowDraftRename = true; break;
      case '--cdp': opts.cdp = value(); break;
      case '--profile': opts.profile = path.resolve(value()); break;
      case '--no-launch': opts.launch = false; break;
      case '--state': opts.state = path.resolve(value()); break;
      case '--json': opts.json = true; break;
      case '--verbose': opts.verbose = true; break;
      case '--help':
      case '-h': opts.help = true; break;
      default:
        throw new Error(`未知参数：${arg}`);
    }
  }
  if (opts.step && !['cover', 'draft', 'publish', 'plan'].includes(opts.step)) {
    throw new Error(`--step 只能是 cover / draft / publish / plan，收到：${opts.step}`);
  }
  if (opts.step === 'plan') opts.dryRun = true;
  if (opts.auto && (opts.step || opts.verify)) throw new Error('--auto 不能和 --step / --verify 同时使用');
  if (opts.dryRun && (opts.step || opts.auto)) throw new Error('--dry-run 只能单独使用');
  return opts;
}

function escapeHtml(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

// 与番茄短故事前端 tu() 相同的清理逻辑（发布时前端会对 getHTML() 结果执行）
function cleanPublishHtml(html) {
  return String(html || '')
    .replace(/<small id=".+?" data-source=".+?"( data-reason=".+?")?>/g, '')
    .replace(/<\/small>/g, '')
    .replace(/<p class="">/g, '<p>')
    .replace(/&lt;/g, '＜')
    .replace(/&gt;/g, '＞')
    .replace(/&amp;/g, '&')
    .replace(/&nbsp;/g, ' ');
}

// 番茄短故事前端 tU() 的字数口径（用于试读比例与正文字数）
const COUNT_RE = /[^一-龥’!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~|A-Za-z0-9。？！，、；：“”‘’（）《》〈〉【】『』「」﹃﹄〔〕…—～﹏￥]/gi;
function countStoryText(s) {
  return String(s || '').replace(COUNT_RE, '').length;
}

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function fileSha256(file) {
  return sha256(fs.readFileSync(file));
}

const normTitle = (s) => String(s ?? '').replace(/\s+/g, '').trim();
const normHtml = (s) => String(s ?? '')
  .replace(/<p class="">/g, '<p>')
  .replace(/<div[^>]*data-fanqie-type=["']pay_tag["'][^>]*>\s*<\/div>/gi, '<div data-fanqie-type="pay_tag"></div>')
  .replace(/(<div data-fanqie-type="pay_tag"><\/div>)<p><\/p>$/i, '$1')
  .replace(/<p><\/p>$/i, '')
  .trim();

function splitList(value) {
  return String(value || '')
    .split(/[、，,/；;]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function isInside(parent, child) {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

// ---------------------------------------------------------------------------
// 发版资料解析
// ---------------------------------------------------------------------------

function resolveWorkPaths(opts) {
  let work = opts.work ? path.resolve(opts.work) : '';
  let dir = opts.dir ? path.resolve(opts.dir) : '';
  if (!work && dir) work = path.dirname(dir);
  if (!work) throw new Error('需要 --work <作品目录> 或 --dir <正文目录>');
  if (!fs.existsSync(work) || !fs.statSync(work).isDirectory()) throw new Error(`作品目录不存在：${work}`);
  if (!dir) dir = path.join(work, '正文');
  let meta = opts.meta ? path.resolve(opts.meta) : path.join(work, '设计', '发版介绍', '发版资料.md');
  if (!opts.meta && !fs.existsSync(meta)) {
    const dirMeta = path.join(work, '设计', '发版介绍');
    if (fs.existsSync(dirMeta)) {
      const found = fs.readdirSync(dirMeta).filter((f) => f.toLowerCase().endsWith('.md')).sort()[0];
      if (found) meta = path.join(dirMeta, found);
    }
  }
  const dirCover = path.join(work, '设计', '封面设计');
  let cover = opts.cover ? path.resolve(opts.cover) : '';
  if (!cover && fs.existsSync(dirCover)) {
    // 默认取目录内最新的一张封面图（generate_image 产物是带时间戳的新文件）
    const images = fs.readdirSync(dirCover)
      .filter((f) => /\.(png|jpe?g)$/i.test(f))
      .map((f) => {
        const full = path.join(dirCover, f);
        let mtime = 0;
        try { mtime = fs.statSync(full).mtimeMs; } catch { /* ignore */ }
        return { full, name: f, mtime };
      })
      .sort((a, b) => (b.mtime - a.mtime) || (a.name === 'cover.png' ? -1 : b.name === 'cover.png' ? 1 : a.name.localeCompare(b.name)));
    if (images.length) cover = images[0].full;
  }
  if (!cover) cover = path.join(dirCover, 'cover.png');
  return { work, dir, meta, cover };
}

function isShortStoryMeta(md) {
  return /短故事|短篇|试读比例|短故事发布事项/.test(md);
}

function normMetaKey(value) {
  return String(value || '').replace(/[`*_]/g, '').replace(/\s+/g, '').trim();
}

function parseMeta(md) {
  const fields = {};
  const sections = {};
  let section = '';
  let sectionValues = [];
  let title = '';
  const flushSection = () => {
    const key = normMetaKey(section);
    if (key && sectionValues.length && !(key in sections)) sections[key] = sectionValues.join('、');
  };
  for (const rawLine of md.split(/\r?\n/)) {
    const line = rawLine.replace(/\r$/, '');
    const heading = line.match(/^\s{0,3}#{1,6}\s+(.+?)\s*$/);
    if (heading) {
      flushSection();
      section = heading[1].replace(/[`*_]/g, '').trim();
      sectionValues = [];
      continue;
    }
    const m = line.match(/^\s*(?:[-*+]\s*)?([^：:|]{1,40}?)\s*[：:]\s*(.+?)\s*$/);
    let fieldKey = '';
    if (m && !/^https?$/.test(m[1])) {
      fieldKey = normMetaKey(m[1].replace(/^\s*[-*+]\s*/, ''));
      if (fieldKey && !(fieldKey in fields)) fields[fieldKey] = m[2].trim();
    }
    const content = line.replace(/^\s*[-*+]\s*/, '').replace(/^[`*_]+|[`*_]+$/g, '').trim();
    if (normMetaKey(section) === '书名' && !title && line.trim()) {
      if (content && (fieldKey === '书名' || !fieldKey)) {
        title = fieldKey === '书名' ? fields['书名'] : content;
      }
    } else if (content && !fieldKey) {
      sectionValues.push(content);
    }
  }
  flushSection();
  if (!title) title = fields['书名'] || sections['书名'] || '';
  const pick = (...keys) => {
    for (const key of keys) {
      const normalized = normMetaKey(key);
      if (fields[normalized] != null) return fields[normalized];
    }
    for (const key of keys) {
      const normalized = normMetaKey(key);
      if (sections[normalized] != null) return sections[normalized];
    }
    return '';
  };
  const trialRaw = pick('试读比例', '免试读比例', '试读');
  const targetPercentMatch = trialRaw.match(/(\d+(?:\.\d+)?)\s*%/);
  const trialChapterMatch = trialRaw.match(/第\s*(\d+)\s*章\s*末?/);
  const useAiRaw = pick('是否使用 AI', '是否使用AI', 'AI 使用', 'AI使用', 'AI声明').trim();
  let useAi = null;
  if (!useAiRaw) {
    // 规则：发版资料没有填「是否使用 AI」时一律勾选「是」
    useAi = 1;
  } else if (/^(是|true|1|yes|y)(?:$|[\s，,。.;；:：])/i.test(useAiRaw)) useAi = 1;
  else if (/^(否|false|0|no|n|2)(?:$|[\s，,。.;；:：])/i.test(useAiRaw)) useAi = 2;
  else useAi = 1;
  return {
    title,
    mainCategoryName: pick('作品分类主分类', '主分类', '短篇作品分类', '短篇分类').replace(/[（(].*$/, '').trim(),
    optionalCategoryNames: splitList(pick('可选作品分类', '可选分类')),
    plotNames: splitList(pick('情节标签候选', '情节标签')),
    emotionNames: splitList(pick('情绪标签候选', '情绪标签')),
    backgroundNames: splitList(pick('背景标签候选', '背景标签')),
    trialRaw,
    targetPercent: targetPercentMatch ? Number(targetPercentMatch[1]) : null,
    trialChapter: trialChapterMatch ? Number(trialChapterMatch[1]) : null,
    useAi,
    useAiRaw,
    publishAgreement: pick('发布协议', '发布协议提示', '短故事发布事项'),
    shortSummary: pick('短简介'),
    formalSummary: pick('正式简介'),
    rawFields: fields,
  };
}

// ---------------------------------------------------------------------------
// 正文扫描
// ---------------------------------------------------------------------------

const AI_MARKER_PATTERNS = [
  { re: /\bAI\b/i, label: 'AI' },
  { re: /人工智能/, label: '人工智能' },
  { re: /大模型/, label: '大模型' },
  { re: /ChatGPT/i, label: 'ChatGPT' },
  { re: /\bGPT\b/i, label: 'GPT' },
  { re: /Claude/i, label: 'Claude' },
  { re: /DeepSeek/i, label: 'DeepSeek' },
  { re: /文心一言|通义千问|Kimi|豆包/, label: '大模型产品名' },
  { re: /语言模型/, label: '语言模型' },
  { re: /作为(?:一个)?(?:AI|人工智能|语言模型|助手)/, label: 'AI 自称' },
  { re: /以下是|希望对你有帮助|希望这对你有所帮助/, label: '助手话术' },
  { re: /内容由\s*AI|AI\s*生成|由\s*AI\s*辅助/, label: 'AI 生成标识' },
  { re: /^(?:Assistant|User|System)\s*[:：]/m, label: '对话角色标记' },
];

function scanAiMarkers(text) {
  const hits = [];
  for (const { re, label } of AI_MARKER_PATTERNS) {
    const flags = re.flags.includes('g') ? re.flags : `${re.flags}g`;
    const regex = new RegExp(re.source, flags);
    let m;
    while ((m = regex.exec(text)) !== null) {
      hits.push({ label, text: m[0], index: m.index });
      if (m[0].length === 0) regex.lastIndex++;
    }
  }
  return hits;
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

function chapterNoFromTitle(title) {
  const m = String(title ?? '').match(/^第\s*0*(\d+)\s*章/);
  return m ? Number(m[1]) : null;
}

function chapterNoFromFile(file) {
  const m = path.basename(file).match(/^(\d{1,6})(?:[\s\-_.]|$)/);
  return m ? Number(m[1]) : null;
}

function subtitleOf(title) {
  return String(title ?? '').trim().replace(/^第\s*(?:\d+|[一二三四五六七八九十百千零〇两]+)\s*章\s*/, '').trim();
}

function parseChapterFile(file, rootDir) {
  const buffer = fs.readFileSync(file);
  const raw = buffer.toString('utf8').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const lines = raw.split('\n');
  const title = lines[0] ?? '';
  const paras = [];
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i].replace(/^[\s\u3000]+/, '').trimEnd();
    if (line.length > 0) paras.push(line);
  }
  const rel = path.relative(rootDir, file);
  const text = `${title}${paras.join('')}`;
  return {
    file,
    rel,
    title,
    chapterNo: chapterNoFromTitle(title) ?? chapterNoFromFile(file),
    titleChapterNo: chapterNoFromTitle(title),
    fileChapterNo: chapterNoFromFile(file),
    paras,
    charCount: countStoryText(text),
    aiHits: scanAiMarkers(text).map((h) => ({ ...h, file: rel, snippet: text.slice(Math.max(0, h.index - 20), h.index + h.label.length + 20) })),
    sourceHash: sha256(buffer),
    sourceSize: buffer.length,
  };
}

function scanChapters(dir) {
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) throw new Error(`正文目录不存在：${dir}`);
  const files = walkTxt(dir);
  if (!files.length) throw new Error(`正文目录里没有 .txt 文件：${dir}`);
  const chapters = files.map((file) => parseChapterFile(file, dir));
  const errors = [];
  const warnings = [];
  for (const c of chapters) {
    if (!c.title) errors.push(`${c.rel}：第 1 行章节标题为空`);
    if (c.title !== c.title.trim()) errors.push(`${c.rel}：章节标题行首/行尾有空白（${JSON.stringify(c.title)}），拒绝自动修改，请先修源文件`);
    if (c.paras.length === 0) errors.push(`${c.rel}：正文为空`);
    if (c.titleChapterNo != null && c.fileChapterNo != null && c.titleChapterNo !== c.fileChapterNo) {
      errors.push(`${c.rel}：文件名章号 ${c.fileChapterNo} 与标题章号 ${c.titleChapterNo} 不一致`);
    }
    if (c.aiHits.length) {
      errors.push(`${c.rel}：正文命中 AI 痕迹词 ${c.aiHits.map((h) => `「${h.label}」`).join('、')}，禁止上传`);
    }
  }
  const byNo = new Map();
  const bySub = new Map();
  for (const c of chapters) {
    if (c.chapterNo != null) {
      if (byNo.has(c.chapterNo)) errors.push(`重复章节号：第${c.chapterNo}章（${byNo.get(c.chapterNo).rel} 与 ${c.rel}）`);
      else byNo.set(c.chapterNo, c);
    }
    const sub = normTitle(subtitleOf(c.title));
    if (sub) {
      if (bySub.has(sub)) errors.push(`重复章节标题主体「${sub}」：${bySub.get(sub).rel} 与 ${c.rel}`);
      else bySub.set(sub, c);
    }
  }
  const nos = [...byNo.keys()].sort((a, b) => a - b);
  if (nos.length) {
    const missing = [];
    for (let n = 1; n <= nos[nos.length - 1]; n++) if (!byNo.has(n)) missing.push(n);
    if (missing.length) errors.push(`章节号缺号：${missing.join(', ')}`);
  }
  chapters.sort((a, b) => {
    const an = a.chapterNo ?? Number.MAX_SAFE_INTEGER;
    const bn = b.chapterNo ?? Number.MAX_SAFE_INTEGER;
    if (an !== bn) return an - bn;
    return a.rel.localeCompare(b.rel, 'zh-CN', { numeric: true });
  });
  return { chapters, errors, warnings };
}

function checkSourceSnapshot(chapters) {
  const changed = [];
  const missing = [];
  for (const chapter of chapters) {
    try {
      const buffer = fs.readFileSync(chapter.file);
      if (sha256(buffer) !== chapter.sourceHash || buffer.length !== chapter.sourceSize) changed.push(chapter.rel);
    } catch {
      missing.push(chapter.rel);
    }
  }
  return { ok: changed.length === 0 && missing.length === 0, changed, missing };
}

// ---------------------------------------------------------------------------
// 封面处理
// ---------------------------------------------------------------------------

function imageInfoFromBuffer(buffer) {
  // PNG
  if (buffer.length >= 24 && buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) {
    return { format: 'png', mime: 'image/png', width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
  }
  // JPEG
  if (buffer.length >= 4 && buffer[0] === 0xff && buffer[1] === 0xd8) {
    let offset = 2;
    while (offset + 9 < buffer.length) {
      if (buffer[offset] !== 0xff) { offset++; continue; }
      const marker = buffer[offset + 1];
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        return { format: 'jpeg', mime: 'image/jpeg', height: buffer.readUInt16BE(offset + 5), width: buffer.readUInt16BE(offset + 7) };
      }
      if (marker >= 0xd0 && marker <= 0xd9) { offset += 2; continue; }
      const len = buffer.readUInt16BE(offset + 2);
      if (len < 2) break;
      offset += 2 + len;
    }
    return { format: 'jpeg', mime: 'image/jpeg', width: 0, height: 0 };
  }
  return { format: 'unknown', mime: 'application/octet-stream', width: 0, height: 0 };
}

async function prepareCover(page, paths, workKey) {
  if (!fs.existsSync(paths.cover)) throw new Error(`封面文件不存在：${paths.cover}`);
  const sourceBuf = fs.readFileSync(paths.cover);
  const sourceHash = sha256(sourceBuf);
  const info = imageInfoFromBuffer(sourceBuf);
  const ratio = info.width && info.height ? info.width / info.height : 0;
  const formatOk = ['png', 'jpeg'].includes(info.format);
  const sizeOk = sourceBuf.length <= MAX_COVER_BYTES;
  const ratioOk = ratio > 0 && Math.abs(ratio - 0.75) <= 0.015;
  const result = {
    sourcePath: paths.cover,
    sourceHash,
    sourceSize: sourceBuf.length,
    sourceWidth: info.width,
    sourceHeight: info.height,
    sourceFormat: info.format,
    sourceRatio: ratio,
    processed: false,
    uploadPath: paths.cover,
    uploadMime: info.mime,
    uploadSize: sourceBuf.length,
    uploadWidth: info.width,
    uploadHeight: info.height,
    uploadHash: sourceHash,
    notes: [],
  };
  if (formatOk && sizeOk && ratioOk) return result;

  if (!formatOk) result.notes.push(`封面格式 ${info.format} 不在 png/jpg/jpeg 内`);
  if (!sizeOk) result.notes.push(`封面 ${(sourceBuf.length / 1024 / 1024).toFixed(2)}MB 超过 5MB 限制`);
  if (!ratioOk && info.width) result.notes.push(`封面比例 ${info.width}:${info.height}（${ratio.toFixed(3)}）不是 3:4`);

  // 生成 3:4 JPEG 副本到项目 .cache/，不改动源文件
  const mime = info.mime === 'image/png' ? 'image/png' : 'image/jpeg';
  const dataUrl = `data:${mime};base64,${sourceBuf.toString('base64')}`;
  const outFile = path.join(CACHE_DIR, `short-story-cover-${workKey}.jpg`);
  fs.mkdirSync(CACHE_DIR, { recursive: true });
  let outDataUrl = '';
  let dims = null;
  for (const attempt of [{ w: 1200, h: 1600, q: 0.88 }, { w: 900, h: 1200, q: 0.82 }, { w: 600, h: 800, q: 0.8 }]) {
    outDataUrl = await page.evaluate(async ({ dataUrl, w, h, q }) => {
      const img = new Image();
      img.src = dataUrl;
      await img.decode();
      const canvas = document.createElement('canvas');
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, w, h);
      const sRatio = img.naturalWidth / img.naturalHeight;
      const tRatio = w / h;
      let sw, sh, sx, sy;
      if (sRatio > tRatio) {
        sh = img.naturalHeight;
        sw = sh * tRatio;
        sx = (img.naturalWidth - sw) / 2;
        sy = 0;
      } else {
        sw = img.naturalWidth;
        sh = sw / tRatio;
        sx = 0;
        sy = (img.naturalHeight - sh) / 2;
      }
      ctx.drawImage(img, sx, sy, sw, sh, 0, 0, w, h);
      return canvas.toDataURL('image/jpeg', q);
    }, { dataUrl, ...attempt });
    dims = attempt;
    if (Buffer.byteLength(outDataUrl.split(',')[1] || '', 'base64') <= MAX_COVER_BYTES) break;
  }
  const base64 = outDataUrl.split(',')[1] || '';
  const outBuf = Buffer.from(base64, 'base64');
  if (!outBuf.length) throw new Error('封面压缩失败：未生成有效图片');
  if (outBuf.length > MAX_COVER_BYTES) throw new Error(`封面压缩后仍超过 5MB（${outBuf.length} bytes）`);
  fs.writeFileSync(outFile, outBuf);
  result.processed = true;
  result.uploadPath = outFile;
  result.uploadMime = 'image/jpeg';
  result.uploadSize = outBuf.length;
  result.uploadWidth = dims.w;
  result.uploadHeight = dims.h;
  result.uploadHash = sha256(outBuf);
  result.notes.push(`已生成上传用压缩副本 ${path.relative(PROJECT_ROOT, outFile)}（${dims.w}x${dims.h} JPEG，${(outBuf.length / 1024).toFixed(1)}KB）`);
  return result;
}

// ---------------------------------------------------------------------------
// 浏览器 / API
// ---------------------------------------------------------------------------

async function connectPage(opts) {
  await ensureCdp({ ...opts, home: FANQIE_HOME });
  const browser = await chromium.connectOverCDP(opts.cdp, { timeout: 60_000 });
  const ctx = browser.contexts()[0];
  if (!ctx) throw new Error('CDP 已连接，但没有浏览器上下文。');
  let page = ctx.pages().find((p) => p.url().includes('fanqienovel.com'));
  if (!page) {
    page = await ctx.newPage();
    await page.goto(FANQIE_HOME, { waitUntil: 'domcontentloaded', timeout: 60_000 });
  }
  await page.bringToFront();
  await page.waitForTimeout(800);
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
      if (!out.json) throw new ApiError(`接口返回的不是 JSON（HTTP ${out.status}）：${out.text || ''}`, { status: out.status });
      if (out.json.code !== 0) {
        throw new ApiError(out.json.message || `接口返回 code=${out.json.code}`, {
          code: out.json.code,
          logId: out.json.log_id,
          status: out.status,
          data: out.json.data,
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

async function getCategoryList(api) {
  const json = await api.get('/api/author/short_article/get_category_list/v1/');
  return json?.data?.category_list ?? [];
}

async function getShortList(api) {
  const json = await api.get('/api/author/short_article/list/v0/?page_index=0&page_count=100');
  return json?.data?.item_list ?? [];
}

async function getShortDrafts(api) {
  const json = await api.get('/api/author/short_article/draft_list/v0/?page_index=0&page_count=100');
  return json?.data?.item_list ?? [];
}

async function getShortEdit(api, itemId) {
  const q = new URLSearchParams({ item_id: String(itemId), image_fmt_list: '270x480', book_image_fmt_list: '', view: 'false' });
  const json = await api.get(`/api/author/short_article/edit/v1/?${q.toString()}`);
  return json?.data ?? {};
}

// 平台对已保存草稿的 edit/v1 仍可能返回 item_id:"0"，但内容/标题/字数已是该草稿的真实数据；
// 空草稿才会返回 content:""、multi_title:[]、word_number:0。
function hasRemoteStoryData(remote, itemId) {
  if (!remote || typeof remote !== 'object') return false;
  if (String(remote.item_id || '0') === String(itemId)) return true;
  return Boolean(
    (remote.content && String(remote.content).trim().length) ||
    (Array.isArray(remote.multi_title) && remote.multi_title.length) ||
    Number(remote.word_number || 0) > 0,
  );
}

// 与前端 handleClickPublish 一致的标题预检
async function checkPre(api, itemId, title) {
  const json = await api.post('/api/author/short_article/check_pre/v0/', { item_id: itemId, book_name: title });
  return json?.data ?? {};
}

// ---------------------------------------------------------------------------
// 状态文件
// ---------------------------------------------------------------------------

function readState(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return { works: {} };
  }
}

function writeState(file, state) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
}

function workKeyOf(work) {
  return crypto.createHash('sha1').update(path.resolve(work)).digest('hex').slice(0, 12);
}

// ---------------------------------------------------------------------------
// 计划构建
// ---------------------------------------------------------------------------

function resolveCategories(catList, meta, maxCount) {
  const errors = [];
  const notes = [];
  const labels = [];
  for (const c of catList) if (!labels.includes(c.label)) labels.push(c.label);
  const mainLabel = labels[0] || '主分类';
  const selected = [];

  const findExact = (name, label) => catList.find((c) => c.name === name && c.label === label);
  const findAny = (name) => catList.filter((c) => c.name === name);

  const addCat = (cat, source) => {
    if (!cat) return;
    if (selected.some((s) => s.id === cat.category_id)) return;
    selected.push({ id: cat.category_id, name: cat.name, label: cat.label, source });
  };

  // 主分类
  if (!meta.mainCategoryName) {
    errors.push('发版资料缺少「作品分类主分类」/「主分类」');
  } else {
    const mainCat = findExact(meta.mainCategoryName, mainLabel) || findAny(meta.mainCategoryName)[0];
    if (!mainCat) errors.push(`发版资料主分类「${meta.mainCategoryName}」在平台分类列表中不存在`);
    else if (mainCat.label !== mainLabel) errors.push(`发版资料主分类「${meta.mainCategoryName}」在平台属于「${mainCat.label}」，不是「${mainLabel}」`);
    else addCat(mainCat, '主分类');
  }

  // 可选作品分类：平台「主分类」标签只能选 1 个，同标签的忽略并记录说明
  for (const name of meta.optionalCategoryNames) {
    if (name === meta.mainCategoryName) continue;
    const matches = findAny(name);
    if (!matches.length) {
      notes.push(`可选作品分类「${name}」在平台分类列表中不存在，已忽略`);
      continue;
    }
    const cat = matches.find((c) => c.label === mainLabel) || matches[0];
    if (cat.label === mainLabel) {
      notes.push(`可选作品分类「${name}」与主分类同属平台「${mainLabel}」标签；平台只允许选择 1 个主分类（已选「${meta.mainCategoryName}」），按发版资料主分类优先，不追加`);
    } else if (selected.length >= maxCount) {
      errors.push(`可选作品分类「${name}」加入后超过平台分类上限 ${maxCount} 个`);
    } else {
      addCat(cat, '可选作品分类');
    }
  }

  const addGroup = (names, label, title) => {
    for (const name of names) {
      const cat = findExact(name, label) || findAny(name).find((c) => c.label !== mainLabel) || findAny(name)[0];
      if (!cat) errors.push(`${title}「${name}」在平台分类列表中不存在`);
      else if (cat.label === mainLabel) errors.push(`${title}「${name}」在平台属于主分类标签「${mainLabel}」，不能作为「${label}」标签`);
      else addCat(cat, title);
    }
  };
  addGroup(meta.plotNames, '情节', '情节标签');
  addGroup(meta.emotionNames, '情绪', '情绪标签');
  addGroup(meta.backgroundNames, '背景', '背景标签');

  if (!selected.length) errors.push('未解析出任何作品分类');
  if (!selected.some((s) => s.label === mainLabel)) errors.push(`缺少平台主分类「${mainLabel}」`);
  if (selected.length > maxCount) errors.push(`作品分类共 ${selected.length} 个，超过平台上限 ${maxCount} 个`);

  const labelOrder = (label) => {
    const idx = labels.indexOf(label);
    return idx < 0 ? 999 : idx;
  };
  // 与前端一致：按标签顺序稳定排序
  selected.sort((a, b) => labelOrder(a.label) - labelOrder(b.label));
  return { selected, mainLabel, errors, notes };
}

function buildContentHtml(chapters, trialChapter) {
  const parts = [];
  for (let i = 0; i < chapters.length; i++) {
    const c = chapters[i];
    parts.push(`<h1>${escapeHtml(c.title)}</h1>`);
    for (const p of c.paras) parts.push(`<p>${escapeHtml(p)}</p>`);
    if (i + 1 === trialChapter) parts.push('<div data-fanqie-type="pay_tag"></div>');
  }
  return parts.join('');
}

async function buildPlan(opts, api, page) {
  const paths = resolveWorkPaths(opts);
  const workKey = workKeyOf(paths.work);
  const errors = [];
  const warnings = [];
  const notes = [];

  if (!fs.existsSync(paths.meta)) throw new Error(`发版资料不存在：${paths.meta}`);
  const metaText = fs.readFileSync(paths.meta, 'utf8');
  const meta = parseMeta(metaText);
  const isShort = isShortStoryMeta(metaText);
  if (!isShort) {
    errors.push('发版资料中没有短故事/短篇字段（如试读比例、短故事发布事项），请确认是否应走长篇章节上传流程（upload.mjs）');
  }
  if (!meta.title) errors.push('发版资料缺少书名');
  if (meta.title && /\s/.test(meta.title)) errors.push(`书名包含空格：${JSON.stringify(meta.title)}`);
  if (meta.title && (meta.title.length < 5 || meta.title.length > 25)) errors.push(`书名长度需在 5-25 字之间，当前 ${meta.title.length} 字`);
  if (meta.title && /[《》]/.test(meta.title)) warnings.push('书名包含书名号，平台提示会影响签约');
  if (meta.useAi == null) errors.push('「是否使用 AI」解析异常');
  if (meta.useAiRaw === '') notes.push('发版资料未填写「是否使用 AI」，按技能规则默认勾选「是」（use_ai=1）');

  const scan = scanChapters(paths.dir);
  errors.push(...scan.errors);
  warnings.push(...scan.warnings);
  const { chapters } = scan;
  if (chapters.length < 2) warnings.push(`正文只有 ${chapters.length} 章`);

  let trialChapter = opts.trialChapter || meta.trialChapter || 2;
  if (trialChapter < 1) trialChapter = 1;
  if (trialChapter >= chapters.length && chapters.length > 0) {
    errors.push(`试读断点章号 ${trialChapter} 无效：必须小于总章数 ${chapters.length}（否则试读比例=100%）`);
  }
  const totalChars = chapters.reduce((a, c) => a + c.charCount, 0);
  const beforeChars = chapters.slice(0, trialChapter).reduce((a, c) => a + c.charCount, 0);
  const ratio = totalChars > 0 ? beforeChars / totalChars : 0;
  if (totalChars < 200) errors.push(`正文太短：${totalChars} 字（平台要求至少 200 字才能设置试读比例）`);
  if (chapters.reduce((a, c) => a + c.paras.length, 0) < 3) errors.push('正文段落少于 3 段（平台要求至少 3 段）');
  if (ratio < 0.3) errors.push(`试读比例 ${(ratio * 100).toFixed(2)}% 低于平台下限 30%`);
  if (ratio >= 1) errors.push(`试读比例 ${(ratio * 100).toFixed(2)}% 不能为 100%`);
  if (meta.targetPercent != null && Math.abs(ratio * 100 - meta.targetPercent) > 5) {
    warnings.push(`实际试读比例 ${(ratio * 100).toFixed(2)}% 与发版资料目标 ${meta.targetPercent}% 偏差超过 5 个百分点`);
  }

  // 分类
  let catList = [];
  try {
    catList = await getCategoryList(api);
  } catch (e) {
    errors.push(`获取平台短故事分类失败：${e.message}`);
  }
  let maxCategories = 8;
  // 线上检查
  let itemId = opts.itemId || '';
  let remoteEdit = null;
  let drafts = [];
  let published = [];
  try {
    drafts = await getShortDrafts(api);
    published = await getShortList(api);
  } catch (e) {
    warnings.push(`读取线上短故事列表失败：${e.message}`);
  }
  if (!itemId) {
    const st = readState(opts.state);
    const ws = st.works?.[workKey];
    if (ws?.itemId) itemId = ws.itemId;
  }
  if (itemId) {
    try {
      remoteEdit = await getShortEdit(api, itemId);
      if (Number(remoteEdit?.category_max_count) > 0) maxCategories = Number(remoteEdit.category_max_count);
    } catch (e) {
      warnings.push(`读取线上短故事 ${itemId} 详情失败：${e.message}`);
    }
  }
  const catResult = resolveCategories(catList, meta, maxCategories);
  errors.push(...catResult.errors);
  notes.push(...catResult.notes);
  if (meta.optionalCategoryNames.length) {
    const mainLabel = catResult.mainLabel;
    notes.push(`发版资料「可选作品分类」：${meta.optionalCategoryNames.join('、')}（平台当前仅允许单选「${mainLabel}」，详见上方处理说明）`);
  }

  // 同名检查（线上已发布）
  const titleNorm = normTitle(meta.title);
  const duplicatePublished = published.filter((x) => {
    const titles = Array.isArray(x.multi_title) ? x.multi_title : [];
    return titles.some((t) => normTitle(t) === titleNorm) && String(x.item_id) !== String(itemId);
  });
  if (duplicatePublished.length) {
    errors.push(`书名被占用：线上已存在同名短故事：${duplicatePublished.map((x) => `${x.multi_title?.[0] || '(无标题)'}（item_id=${x.item_id}）`).join('、')}`);
  }
  const duplicateDraft = drafts.filter((x) => {
    const titles = Array.isArray(x.multi_title) ? x.multi_title : [];
    return titles.length && titles.some((t) => normTitle(t) === titleNorm) && String(x.item_id) !== String(itemId);
  });
  if (duplicateDraft.length) {
    errors.push(`书名被占用：草稿箱已存在同名短故事：${duplicateDraft.map((x) => `item_id=${x.item_id}`).join('、')}`);
  }
  const itemInDrafts = itemId ? drafts.some((x) => String(x.item_id) === String(itemId)) : false;
  const itemInPublished = itemId ? published.some((x) => String(x.item_id) === String(itemId)) : false;
  const remoteReal = hasRemoteStoryData(remoteEdit, itemId);
  if (remoteReal) {
    if (remoteEdit.publish_status === 1 || remoteEdit.display_status === 1) {
      warnings.push(`item_id=${itemId} 在线上已是已发布/审核状态（publish_status=${remoteEdit.publish_status}, display_status=${remoteEdit.display_status}）`);
    }
    const remoteTitle = remoteEdit.multi_title?.[0] || '';
    if (remoteTitle && normTitle(remoteTitle) !== titleNorm) {
      const isDraftOnly = Number(remoteEdit.publish_status || 0) === 0 && Number(remoteEdit.display_status || 0) === 0 && !itemInPublished;
      if (opts.allowDraftRename && isDraftOnly) {
        notes.push(`已确认按用户改名覆盖草稿标题：「${remoteTitle}」→「${meta.title}」（草稿未发布，publish_status=0）`);
      } else if (isDraftOnly) {
        errors.push(`item_id=${itemId} 线上已有内容且标题为「${remoteTitle}」，与发版资料书名「${meta.title}」不一致；如作者已确认改名，请加 --allow-draft-rename 再更新草稿（不得覆盖已发布作品）`);
      } else {
        errors.push(`item_id=${itemId} 线上已是已发布/审核状态（publish_status=${remoteEdit.publish_status}, display_status=${remoteEdit.display_status}）且标题为「${remoteTitle}」，与发版资料书名「${meta.title}」不一致，拒绝覆盖已发布作品`);
      }
    }
  }
  const reusableDrafts = drafts.filter((x) => !x.multi_title?.length && Number(x.word_number || 0) === 0).map((x) => String(x.item_id));

  // 封面
  const cover = await prepareCover(page, paths, workKey);
  const stForNote = readState(opts.state);
  const wsForNote = stForNote.works?.[workKey] || {};
  if (wsForNote.coverTitle && wsForNote.coverTitle !== meta.title) {
    notes.push(`书名较上次上传封面时已变更：「${wsForNote.coverTitle}」→「${meta.title}」；按规则 draft/publish 前必须重新执行 --step cover 上传与新书名匹配的新封面`);
  } else if (wsForNote.coverSourceSha && wsForNote.coverSourceSha !== cover.sourceHash) {
    notes.push('封面源文件已变化：按规则 draft/publish 前必须重新执行 --step cover 上传新封面');
  }

  // 正文 HTML
  const contentHtml = buildContentHtml(chapters, trialChapter);
  const publishHtml = cleanPublishHtml(contentHtml);
  const draftHtml = `${contentHtml}<p></p>`;

  const plan = {
    workKey,
    work: paths.work,
    dir: paths.dir,
    metaPath: paths.meta,
    coverPath: paths.cover,
    title: meta.title,
    meta,
    chapters: chapters.map((c) => ({
      file: c.rel,
      title: c.title,
      chapterNo: c.chapterNo,
      paras: c.paras.length,
      chars: c.charCount,
      sourceHash: c.sourceHash,
      sourceSize: c.sourceSize,
    })),
    sourceFiles: chapters.map((c) => ({ file: c.file, rel: c.rel, hash: c.sourceHash, size: c.sourceSize })),
    totalChars,
    totalParas: chapters.reduce((a, c) => a + c.paras.length, 0),
    trialChapter,
    trialTargetPercent: meta.targetPercent,
    trialRatio: ratio,
    trialPercent: Number((ratio * 100).toFixed(2)),
    breakdown: chapters.map((c) => {
      const before = countStoryText(c.title + c.paras.join(''));
      return { title: c.title, fileTitle: c.rel, paras: c.paras.length, chars: c.charCount, aiHits: c.aiHits };
    }),
    categories: catResult.selected,
    categoryIds: catResult.selected.map((c) => c.id),
    categoryString: catResult.selected.map((c) => c.id).join(','),
    categoryMax: maxCategories,
    mainLabel: catResult.mainLabel,
    useAi: meta.useAi,
    contentHtml,
    publishHtml,
    draftHtml,
    cover,
    itemId,
    itemInDrafts,
    itemInPublished,
    remoteReal,
    remote: remoteReal ? {
      item_id: remoteEdit.item_id,
      book_id: remoteEdit.book_id,
      publish_status: remoteEdit.publish_status,
      display_status: remoteEdit.display_status,
      word_number: remoteEdit.word_number,
      multi_title: remoteEdit.multi_title,
      category: remoteEdit.category,
      book_thumb_uri: remoteEdit.book_thumb_uri,
      thumb_uri: remoteEdit.thumb_uri,
      story_origin_divided_chapters: remoteEdit.story_origin_divided_chapters,
    } : null,
    remoteEdit,
    draftsCount: drafts.length,
    publishedCount: published.length,
    reusableDrafts,
    notes,
    warnings,
    errors,
  };
  return plan;
}

// ---------------------------------------------------------------------------
// 输出
// ---------------------------------------------------------------------------

function printPlan(plan) {
  const line = (s = '') => console.log(s);
  line('=== 短故事发布预检 ===');
  line(`作品目录：${plan.work}`);
  line(`发版资料：${plan.metaPath}`);
  line(`正文目录：${plan.dir}`);
  line(`发布类型：短故事 / 短篇小说（${plan.chapters.length} 章，${plan.totalChars} 字，${plan.totalParas} 段）`);
  line(`书名：${plan.title}（${plan.title.length} 字）`);
  line('');
  line(`章节分割（正文编辑器 h1「章节标题」节点 ${plan.chapters.length} 个）：`);
  plan.chapters.forEach((c, i) => {
    const mark = i + 1 === plan.trialChapter ? '  ← 试读断点在此章末（插入 pay_tag）' : '';
    line(`  ${String(i + 1).padStart(2)}. <h1>${c.title}</h1>  [${c.paras} 段 / ${c.chars} 字]${mark}`);
  });
  line(`试读比例：断点第 ${plan.trialChapter} 章末；计算比例 ${plan.trialPercent}%` +
    (plan.trialTargetPercent != null ? `（发版资料目标约 ${plan.trialTargetPercent}%）` : ''));
  line(`是否使用 AI：${plan.useAi === 1 ? '是（use_ai=1）' : '否（use_ai=2）'}`);
  line(`作品分类（${plan.categories.length}/${plan.categoryMax}）：`);
  for (const c of plan.categories) line(`  - [${c.label}] ${c.name}（${c.id}）`);
  line(`分类参数：category=${plan.categoryString}`);
  line('');
  line('封面：');
  line(`  源文件：${plan.cover.sourcePath}（${plan.cover.sourceWidth}x${plan.cover.sourceHeight}，${(plan.cover.sourceSize / 1024 / 1024).toFixed(2)}MB，${plan.cover.sourceFormat}）`);
  if (plan.cover.processed) line(`  上传用副本：${plan.cover.uploadPath}（${plan.cover.uploadWidth}x${plan.cover.uploadHeight}，${(plan.cover.uploadSize / 1024).toFixed(1)}KB）`);
  else line('  直接使用源文件上传（大小/比例/格式均符合要求）');
  for (const n of plan.cover.notes) line(`  说明：${n}`);
  if (plan.cover.processed) line('  说明：源封面未被修改，压缩副本只写入项目 .cache/');
  line('');
  line('发布协议：');
  line(`  ${plan.meta.publishAgreement || '发版资料未写发布协议行；平台发布需阅读并同意《短故事发布事项》'}`);
  if (plan.meta.shortSummary) line(`  短简介（短故事后台无简介输入框，仅作记录）：${plan.meta.shortSummary}`);
  line('');
  line('线上状态：');
  if (plan.itemId) line(`  目标 item_id：${plan.itemId}${plan.itemInDrafts ? '（草稿箱中）' : ''}${plan.itemInPublished ? '（已发布列表）' : ''}`);
  else line('  未指定 item_id（draft/publish 步骤需要 --item-id）');
  if (plan.remoteReal) line(`  线上草稿：标题=${JSON.stringify(plan.remote.multi_title?.[0] || '')}，字数=${plan.remote.word_number}，状态 publish_status=${plan.remote.publish_status}/display_status=${plan.remote.display_status}`);
  else if (plan.itemId) line('  线上草稿：空草稿或暂未读取到已保存内容');
  if (plan.reusableDrafts.length) line(`  草稿箱空草稿：${plan.reusableDrafts.length} 个（${plan.reusableDrafts.slice(0, 8).join(', ')}${plan.reusableDrafts.length > 8 ? ' …' : ''}）`);
  line(`  已发布短故事 ${plan.publishedCount} 篇；同名冲突：${plan.errors.some((e) => /同名/.test(e)) ? '有' : '无'}`);
  line('');
  line(`正文 AI 痕迹扫描：${plan.breakdown.some((c) => c.aiHits.length) ? '未通过' : '通过（0 处命中；书名/元数据中的「是否使用AI：是」按平台要求如实声明）'}`);
  line('');
  if (plan.notes.length) {
    line('说明：');
    for (const n of plan.notes) line(`  - ${n}`);
    line('');
  }
  if (plan.warnings.length) {
    line('警告：');
    for (const w of plan.warnings) line(`  - ${w}`);
    line('');
  }
  if (plan.errors.length) {
    line('阻塞问题：');
    for (const e of plan.errors) line(`  - ${e}`);
    line('');
    if (plan.errors.some((e) => e.includes('书名被占用'))) {
      line('提示：书名被占用。请按技能流程向用户提供 3-5 个候选书名供其选择；用户选定后更新 设计/发版介绍/发版资料.md 的书名与 设计/封面设计/封面提示词.md，调用 generate_image（title 显式传新书名）重新生成封面图片，再用新封面路径并带 --allow-draft-rename 重新执行 short-story.mjs。');
    }
  } else {
    line('预检通过：没有阻塞问题。');
  }
}

function writePlanArtifacts(plan) {
  fs.mkdirSync(CACHE_DIR, { recursive: true });
  const reportPath = path.join(CACHE_DIR, `short-story-plan-${plan.workKey}.json`);
  const report = { ...plan };
  delete report.remoteEdit;
  fs.writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  const previewPath = path.join(CACHE_DIR, `short-story-preview-${plan.workKey}.html`);
  const preview = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>短故事预览 - ${escapeHtml(plan.title)}</title>
<style>
  body { max-width: 760px; margin: 24px auto; padding: 0 20px 60px; font-family: "Microsoft YaHei", "PingFang SC", sans-serif; line-height: 1.8; color: #222; background: #fafafa; }
  .meta { background: #fff; border: 1px solid #e5e5e5; border-radius: 8px; padding: 12px 16px; margin-bottom: 20px; font-size: 13px; color: #555; white-space: pre-wrap; }
  h1 { font-size: 22px; margin: 28px 0 12px; padding-bottom: 6px; border-bottom: 1px solid #eee; }
  p { margin: 0 0 12px; text-indent: 2em; }
  .paytag { margin: 20px 0; padding: 8px 12px; border: 1px dashed #d33; border-radius: 6px; color: #b22; font-size: 13px; text-align: center; background: #fff5f5; }
</style>
</head>
<body>
<div class="meta">书名：${escapeHtml(plan.title)}
章节：${plan.chapters.length} 章 / ${plan.totalChars} 字 / ${plan.totalParas} 段
试读断点：第 ${plan.trialChapter} 章末（${plan.trialPercent}%）
分类：${plan.categories.map((c) => `[${c.label}]${c.name}`).join('、')}
AI 声明：${plan.useAi === 1 ? '是' : '否'}</div>
${plan.contentHtml.replace(/<div data-fanqie-type="pay_tag"><\/div>/g, '<div class="paytag">↑ 试读断点 pay_tag（约 ' + plan.trialPercent + '%）↑</div>')}
</body>
</html>
`;
  fs.writeFileSync(previewPath, preview, 'utf8');
  return { reportPath, previewPath };
}

function verifySource(plan) {
  const res = checkSourceSnapshot(plan.sourceFiles.map((s) => ({
    file: s.file, rel: s.rel, sourceHash: s.hash, sourceSize: s.size,
  })));
  if (!res.ok) {
    throw new Error(`本地原文在运行期间或之前被修改：变化 [${res.changed.join(', ')}] 丢失 [${res.missing.join(', ')}]`);
  }
  const coverChanged = fileSha256(plan.coverPath) !== plan.cover.sourceHash;
  if (coverChanged) throw new Error('封面源文件在运行期间被修改');
}

// ---------------------------------------------------------------------------
// 写操作步骤
// ---------------------------------------------------------------------------

async function uploadCover(page, plan) {
  const buf = fs.readFileSync(plan.cover.uploadPath);
  const base64 = buf.toString('base64');
  const filename = path.basename(plan.cover.uploadPath);
  const out = await page.evaluate(async ({ base64, filename, mime }) => {
    const bin = atob(base64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const tryUpload = async (field) => {
      const blob = new Blob([bytes], { type: mime });
      const fd = new FormData();
      fd.append(field, blob, filename);
      const res = await fetch('/api/author/data/upload_pic_v1/v0?aid=2503&app_name=muye_novel', {
        method: 'POST',
        credentials: 'include',
        body: fd,
      });
      const text = await res.text();
      let json = null;
      try { json = JSON.parse(text); } catch { /* keep text */ }
      return { status: res.status, json, text: json ? undefined : text.slice(0, 800) };
    };
    let out = await tryUpload('file');
    if (!(out.status === 200 && out.json?.code === 0 && out.json?.data?.pic_uri)) {
      const second = await tryUpload('upfile');
      if (second.status === 200 && second.json?.code === 0 && second.json?.data?.pic_uri) out = second;
    }
    return out;
  }, { base64, filename, mime: plan.cover.uploadMime });
  if (out.status !== 200 || !out.json) throw new ApiError(`封面上传失败（HTTP ${out.status}）：${out.text || ''}`);
  if (out.json.code !== 0) throw new ApiError(out.json.message || `封面上传返回 code=${out.json.code}`, { code: out.json.code, logId: out.json.log_id });
  const data = out.json.data || {};
  if (!data.pic_uri) throw new ApiError(`封面上传接口没有返回 pic_uri：${JSON.stringify(out.json).slice(0, 500)}`);
  return { uri: data.pic_uri, url: data.pic_url || '', raw: data };
}

async function resolveItemId(opts, plan, api, state, workKey, allowCreate) {
  let itemId = opts.itemId || plan.itemId || '';
  if (itemId) return String(itemId);
  if (!allowCreate) throw new Error('缺少 --item-id（或先运行 draft 步骤创建/绑定草稿）');
  const json = await api.post('/api/author/short_article/new/v0/', {});
  const id = json?.data?.item_id;
  if (!id) throw new ApiError(`创建短故事草稿失败：${JSON.stringify(json).slice(0, 500)}`);
  return String(id);
}

function saveWorkState(opts, plan, patch) {
  const state = readState(opts.state);
  const cur = state.works[plan.workKey] || {};
  const next = { ...cur, work: plan.work, title: plan.title, updatedAt: new Date().toISOString(), ...patch };
  state.works[plan.workKey] = next;
  writeState(opts.state, state);
  return next;
}

async function stepCover(opts, api, page) {
  const plan = await buildPlan(opts, api, page);
  verifySource(plan);
  if (plan.errors.length) throw new Error(`预检未通过，未上传封面：\n- ${plan.errors.join('\n- ')}`);
  const uploaded = await uploadCover(page, plan);
  const patch = {
    coverSource: plan.cover.sourcePath,
    coverSourceSha: plan.cover.sourceHash,
    coverUploadPath: plan.cover.uploadPath,
    coverUploadSha: plan.cover.uploadHash,
    coverTitle: plan.title,
    coverUri: uploaded.uri,
    coverUrl: uploaded.url,
    coverUploadedAt: new Date().toISOString(),
  };
  if (plan.itemId) patch.itemId = plan.itemId;
  saveWorkState(opts, plan, patch);
  verifySource(plan);
  console.log(`[OK] 封面已上传：pic_uri=${uploaded.uri}`);
  if (uploaded.url) console.log(`     pic_url=${uploaded.url}`);
  console.log(`     使用文件：${plan.cover.uploadPath}（${plan.cover.uploadWidth}x${plan.cover.uploadHeight}，${(plan.cover.uploadSize / 1024).toFixed(1)}KB）`);
  console.log('[只读] 本地原文与封面源文件未被修改');
  return { step: 'cover', coverUri: uploaded.uri, coverUrl: uploaded.url, plan };
}

async function stepDraft(opts, api, page) {
  const plan = await buildPlan(opts, api, page);
  verifySource(plan);
  if (plan.errors.length) throw new Error(`预检未通过，未保存草稿：\n- ${plan.errors.join('\n- ')}`);
  const state = readState(opts.state);
  const ws = state.works?.[plan.workKey] || {};
  const itemId = await resolveItemId(opts, plan, api, state, plan.workKey, true);
  plan.itemId = itemId;

  // 安全检查：不覆盖标题不同的已有内容；不修改已发布作品
  if (plan.remoteReal) {
    if (plan.remote.publish_status === 1 || plan.remote.display_status === 1) {
      throw new Error(`item_id=${itemId} 已是发布/审核状态，拒绝按草稿覆盖；本工具只负责新建草稿并发布。`);
    }
    const remoteTitle = plan.remote.multi_title?.[0] || '';
    if (remoteTitle && remoteTitle !== plan.title) {
      if (!(opts.allowDraftRename && Number(plan.remote.publish_status || 0) === 0 && Number(plan.remote.display_status || 0) === 0)) {
        throw new Error(`item_id=${itemId} 线上标题为「${remoteTitle}」，与发版资料书名「${plan.title}」不一致；如作者已确认改名，请加 --allow-draft-rename 更新草稿。`);
      }
      console.log(`[i] 作者已确认改名，将草稿标题「${remoteTitle}」更新为「${plan.title}」`);
    }
    if (String(plan.remote.book_thumb_uri || '') && String(plan.remote.book_thumb_uri) !== String(opts.coverUri || ws.coverUri || '')) {
      // 封面稍后会一起更新，不算错误
    }
  }
  const coverUri = opts.coverUri || ws.coverUri || '';
  if (!coverUri) {
    throw new Error('缺少封面 pic_uri：请先运行 --step cover 并确认结果，或传入 --cover-uri。');
  }
  // 硬约束：每次改名都必须重新上传/提交与书名匹配的封面，禁止复用旧封面
  if (!opts.coverUri) {
    if (!ws.coverTitle || ws.coverTitle !== plan.title) {
      throw new Error(`书名已从「${ws.coverTitle || '(未记录)'}」变为「${plan.title}」：按规则每次改名都必须重新上传封面，请先运行 --step cover 上传新封面后再执行 draft。`);
    }
    if (ws.coverSourceSha && ws.coverSourceSha !== plan.cover.sourceHash) {
      throw new Error('封面源文件已变化：按规则必须重新上传封面，请先运行 --step cover 后再执行 draft。');
    }
  }
  const params = {
    item_id: itemId,
    content: plan.draftHtml,
    thumb_uri: '',
    book_thumb_uri: coverUri,
    item_version: -1,
    multi_title: JSON.stringify([plan.title]),
    category: plan.categoryString,
    sign_type: 1,
    activity_flag: 0,
  };
  const json = await api.post('/api/author/short_article/cover/v0/', params);
  console.log(`[OK] 草稿保存请求成功（item_id=${itemId}）${json.message ? `：${json.message}` : ''}`);

  // 保存后回读
  let readback = null;
  try {
    readback = await getShortEdit(api, itemId);
  } catch (e) {
    console.log(`[WARN] 回读短故事详情失败：${e.message}`);
  }
  const readbackReal = hasRemoteStoryData(readback, itemId);
  if (readbackReal) {
    console.log(`[回读] 标题=${JSON.stringify(readback.multi_title?.[0] || '')} 字数=${readback.word_number} publish_status=${readback.publish_status} display_status=${readback.display_status}`);
    console.log(`[回读] 封面 book_thumb_uri=${readback.book_thumb_uri || ''}`);
    console.log(`[回读] 分类=${(readback.category || []).map((c) => c.name).join('、')}`);
    const issues = [];
    if ((readback.multi_title?.[0] || '') !== plan.title) issues.push(`标题不一致：${JSON.stringify(readback.multi_title?.[0])}`);
    if (normHtml(readback.content || '') !== normHtml(plan.draftHtml)) issues.push('正文 HTML 与本地计划不一致');
    const h1s = [...String(readback.content || '').matchAll(/<h1[^>]*>(.*?)<\/h1>/g)].map((m) => m[1]);
    if (h1s.length !== plan.chapters.length) issues.push(`章节点数量 ${h1s.length} != ${plan.chapters.length}`);
    if (issues.length) console.log(`[WARN] 草稿回读有差异：${issues.join('；')}`);
    else console.log('[回读] 标题、正文章节点与内容一致');
  } else {
    console.log('[WARN] 回读接口未返回该草稿（新草稿可能延迟生效）；请在草稿箱核对。');
    try {
      const drafts = await getShortDrafts(api);
      const found = drafts.find((d) => String(d.item_id) === String(itemId));
      if (found) console.log(`[回读] 草稿箱条目：标题=${JSON.stringify(found.multi_title?.[0] || '')} 字数=${found.word_number} 分类数=${found.category?.length || 0} 封面=${found.book_thumb_uri || ''}`);
      else console.log('[WARN] 草稿箱中未找到该 item_id');
    } catch { /* ignore */ }
  }
  saveWorkState(opts, plan, {
    itemId,
    coverUri,
    contentHash: sha256(Buffer.from(plan.draftHtml)),
    draftSavedAt: new Date().toISOString(),
  });
  verifySource(plan);
  console.log('[只读] 本地原文未被修改');
  return { step: 'draft', itemId, coverUri, readback: readbackReal ? {
    title: readback.multi_title?.[0],
    word_number: readback.word_number,
    publish_status: readback.publish_status,
    display_status: readback.display_status,
    category: readback.category,
    book_thumb_uri: readback.book_thumb_uri,
  } : null, plan };
}

async function stepPublish(opts, api, page) {
  const plan = await buildPlan(opts, api, page);
  verifySource(plan);
  if (plan.errors.length) throw new Error(`预检未通过，未发布：\n- ${plan.errors.join('\n- ')}`);
  const state = readState(opts.state);
  const ws = state.works?.[plan.workKey] || {};
  const itemId = await resolveItemId(opts, plan, api, state, plan.workKey, false);
  const coverUri = opts.coverUri || ws.coverUri || '';
  if (!coverUri) throw new Error('缺少封面 pic_uri：请先执行 --step cover，或传入 --cover-uri。');
  if (!opts.coverUri) {
    if (!ws.coverTitle || ws.coverTitle !== plan.title) {
      throw new Error(`书名已从「${ws.coverTitle || '(未记录)'}」变为「${plan.title}」：按规则每次改名都必须重新上传封面，请先运行 --step cover 后再执行 publish。`);
    }
    if (ws.coverSourceSha && ws.coverSourceSha !== plan.cover.sourceHash) {
      throw new Error('封面源文件已变化：按规则必须重新上传封面，请先运行 --step cover 后再执行 publish。');
    }
  }
  plan.itemId = itemId;

  // 1) 确认草稿已保存且与计划一致
  let remote = null;
  try { remote = await getShortEdit(api, itemId); } catch (e) { throw new Error(`读取线上草稿失败，未发布：${e.message}`); }
  const remoteReal = hasRemoteStoryData(remote, itemId);
  if (remoteReal) {
    if (remote.publish_status === 1 || remote.display_status === 1) {
      throw new Error(`item_id=${itemId} 已发布或审核中（publish_status=${remote.publish_status}, display_status=${remote.display_status}），未重复提交。`);
    }
    const remoteTitle = remote.multi_title?.[0] || '';
    if (remoteTitle !== plan.title) throw new Error(`线上草稿标题「${remoteTitle}」与发版资料「${plan.title}」不一致，未发布。`);
    if (normHtml(remote.content || '') !== normHtml(plan.publishHtml)) {
      throw new Error('线上草稿正文与本地计划不一致，请先重新执行 --step draft 后再发布。');
    }
    const remoteCatIds = (remote.category || []).map((c) => Number(c.category_id)).sort((a, b) => a - b).join(',');
    const planCatIds = [...plan.categoryIds].map(Number).sort((a, b) => a - b).join(',');
    if (remoteCatIds !== planCatIds) {
      console.log(`[WARN] 线上草稿分类（${remoteCatIds}）与计划（${planCatIds}）不同；发布请求会使用计划分类。`);
    }
    if (String(remote.book_thumb_uri || '') !== String(coverUri)) {
      console.log(`[WARN] 线上草稿封面（${remote.book_thumb_uri || ''}）与 coverUri（${coverUri}）不同；发布请求会使用 coverUri。`);
    }
  } else {
    if (!plan.itemInDrafts) throw new Error(`找不到 item_id=${itemId} 的草稿；请先执行 --step draft。`);
    console.log('[WARN] edit 接口未返回该新草稿详情，按草稿箱存在继续；发布前会再做标题预检。');
  }

  // 2) 标题预检（与前端点击「下一步」时一致）
  let precheck = null;
  try {
    precheck = await checkPre(api, itemId, plan.title);
    const list = Array.isArray(precheck.check_resp_list) ? precheck.check_resp_list : [];
    const titleHit = list.find((x) => Number(x.check_type) === 1 && x.is_hit);
    if (titleHit) throw new Error(`书名被占用：标题预检未通过（${titleHit.hit_message || '标题命中平台审核规则'}）。已停止且未发布；请按技能流程提供多个候选书名给用户选择，更新发版资料书名与封面提示词、用新书名重新生成封面图片后，带上 --cover <新封面路径> 与 --allow-draft-rename 重新执行发布流程。`);
    for (const hit of list.filter((x) => x.is_hit)) console.log(`[WARN] 标题预检提示（type=${hit.check_type}）：${hit.hit_message || JSON.stringify(hit)}`);
  } catch (e) {
    if (/标题预检未通过/.test(e.message)) throw e;
    throw new Error(`标题预检请求失败，未发布：${e.message}`);
  }

  // 3) 发布（与前端 handlePublish 的 payload 一致）
  const params = {
    content: plan.publishHtml,
    item_id: itemId,
    multi_title: JSON.stringify([plan.title]),
    thumb_uri: '',
    book_thumb_uri: coverUri,
    category: plan.categoryString,
    sign_type: 1,
    activity_flag: 0,
    story_origin_divided_chapters: 0,
    use_ai: plan.useAi,
  };
  const json = await api.post('/api/author/short_article/publish/v0/', params);
  console.log(`[OK] 发布请求已提交（item_id=${itemId}）${json.message ? `：${json.message}` : ''}`);
  console.log('     平台审核工作时间 7:00-24:00；提交后请留意审核结果。');
  saveWorkState(opts, plan, {
    itemId,
    coverUri,
    contentHash: sha256(Buffer.from(plan.publishHtml)),
    publishResponse: json.data || {},
    publishedAt: new Date().toISOString(),
  });
  await sleep(1500);
  verifySource(plan);
  // 4) 提交后只读核对
  let after = null;
  try { after = await getShortEdit(api, itemId); } catch { /* ignore */ }
  let listEntry = null;
  try {
    const pubList = await getShortList(api);
    listEntry = pubList.find((x) => String(x.item_id) === String(itemId)) || null;
  } catch { /* ignore */ }
  if (after && hasRemoteStoryData(after, itemId)) {
    console.log(`[回读] 发布状态：publish_status=${after.publish_status} display_status=${after.display_status} 字数=${after.word_number} 标题=${JSON.stringify(after.multi_title?.[0] || '')}`);
  } else if (listEntry) {
    console.log(`[回读] 已出现在短故事列表：标题=${JSON.stringify(listEntry.multi_title?.[0] || '')} 字数=${listEntry.word_number} display_status=${listEntry.display_status}`);
  } else {
    console.log('[WARN] 提交后详情接口暂未返回结果，可能仍在审核/缓存中；稍后运行 --verify 复核。');
  }
  console.log('[只读] 本地原文未被修改');
  return { step: 'publish', itemId, response: json.data || null, after: after && hasRemoteStoryData(after, itemId) ? {
    title: after.multi_title?.[0],
    publish_status: after.publish_status,
    display_status: after.display_status,
    word_number: after.word_number,
    category: after.category,
    book_thumb_uri: after.book_thumb_uri,
  } : null, listEntry: listEntry ? { title: listEntry.multi_title?.[0], word_number: listEntry.word_number, display_status: listEntry.display_status } : null };
}

async function verifyOnline(opts, api) {
  const plan = await buildPlan(opts, api, pageGlobal);
  verifySource(plan);
  const itemId = opts.itemId || plan.itemId;
  if (!itemId) throw new Error('--verify 需要 --item-id');
  const remote = await getShortEdit(api, itemId);
  const real = hasRemoteStoryData(remote, itemId);
  const checks = [];
  const add = (name, ok, detail) => checks.push({ name, ok, detail });
  if (!real) {
    add('线上数据可读', false, `edit 接口返回 item_id=${remote.item_id || '0'}（空草稿或尚未保存）`);
  } else {
    add('线上数据可读', true, `item_id=${itemId}`);
    const title = remote.multi_title?.[0] || '';
    add('书名一致', title === plan.title, `线上=${JSON.stringify(title)} 期望=${JSON.stringify(plan.title)}`);
    const html = String(remote.content || '');
    const h1s = [...html.matchAll(/<h1[^>]*>(.*?)<\/h1>/g)].map((m) => m[1]);
    const expectedH1 = plan.chapters.map((c) => escapeHtml(c.title));
    add('章节标题按原文分章', JSON.stringify(h1s) === JSON.stringify(expectedH1),
      `线上 ${h1s.length} 个 h1：${h1s.map((s) => JSON.stringify(s)).join(' / ')}`);
    const payCount = (html.match(/data-fanqie-type=["']pay_tag["']/g) || []).length;
    add('试读断点 pay_tag 存在且唯一', payCount === 1, `线上 pay_tag 数量=${payCount}`);
    if (real && remote.publish_status === 1) {
      add('正文与本地计划一致', normHtml(html) === normHtml(plan.publishHtml),
        normHtml(html) === normHtml(plan.publishHtml) ? '逐字一致（规范化后）' : '存在差异');
    } else {
      add('正文与本地计划一致', normHtml(html) === normHtml(plan.draftHtml) || normHtml(html) === normHtml(plan.publishHtml),
        normHtml(html) === normHtml(plan.draftHtml) ? '与草稿版本一致' : normHtml(html) === normHtml(plan.publishHtml) ? '与发布版本一致' : '存在差异');
    }
    const catNames = (remote.category || []).map((c) => c.name);
    const expNames = plan.categories.map((c) => c.name);
    add('作品分类一致', JSON.stringify([...catNames].sort()) === JSON.stringify([...expNames].sort()), `线上=${catNames.join('、')} 期望=${expNames.join('、')}`);
    const coverUri = opts.coverUri || readState(opts.state).works?.[plan.workKey]?.coverUri || '';
    if (coverUri) add('封面一致', String(remote.book_thumb_uri || '') === String(coverUri), `线上=${remote.book_thumb_uri} 期望=${coverUri}`);
    const pubList = await getShortList(api).catch(() => []);
    const draftList = await getShortDrafts(api).catch(() => []);
    const inPublished = pubList.some((x) => String(x.item_id) === String(itemId));
    const inDrafts = draftList.some((x) => String(x.item_id) === String(itemId));
    const publishedOk = remote.publish_status === 1 || inPublished || !inDrafts;
    add('发布状态', publishedOk, `publish_status=${remote.publish_status} display_status=${remote.display_status} word_number=${remote.word_number}${inPublished ? '（已在短故事列表）' : ''}${inDrafts ? '（仍在草稿箱）' : ''}`);
  }
  console.log('=== 短故事线上核对 ===');
  for (const c of checks) console.log(`${c.ok ? '[ OK ]' : '[FAIL]'} ${c.name}：${c.detail}`);
  const allOk = checks.every((c) => c.ok);
  console.log(allOk ? '✓ 全部核对通过。' : '✗ 存在未通过项。');
  fs.mkdirSync(CACHE_DIR, { recursive: true });
  fs.writeFileSync(path.join(CACHE_DIR, `short-story-verify-${itemId}.json`), `${JSON.stringify({ itemId, allOk, checks, remote: real ? {
    title: remote.multi_title, publish_status: remote.publish_status, display_status: remote.display_status,
    word_number: remote.word_number, category: remote.category, book_thumb_uri: remote.book_thumb_uri,
  } : null }, null, 2)}\n`, 'utf8');
  return { allOk, itemId, checks, plan };
}

// ---------------------------------------------------------------------------
// 入口
// ---------------------------------------------------------------------------

let pageGlobal = null;

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) { console.log(HELP); return; }
  const { browser, page } = await connectPage(opts);
  pageGlobal = page;
  const api = createApi(page);
  try {
    let result;
    if (opts.verify) {
      result = await verifyOnline(opts, api);
      if (!result.allOk) process.exitCode = 1;
    } else if (opts.auto) {
      const plan = await buildPlan(opts, api, page);
      verifySource(plan);
      if (plan.errors.length) throw new Error(`预检未通过：\n- ${plan.errors.join('\n- ')}`);
      if (!plan.itemId) {
        // 优先复用空草稿，避免新建多余草稿
        const state = readState(opts.state);
        const reusable = state.works?.[plan.workKey]?.itemId || plan.reusableDrafts[0];
        if (reusable) plan.itemId = String(reusable);
        else {
          const json = await api.post('/api/author/short_article/new/v0/', {});
          plan.itemId = String(json?.data?.item_id || '');
          if (!plan.itemId) throw new ApiError('创建短故事草稿失败：未返回 item_id');
        }
        console.log(`[i] 使用短故事草稿 item_id=${plan.itemId}`);
      }
      const state = readState(opts.state);
      const ws = state.works?.[plan.workKey] || {};
      const coverUri = opts.coverUri || (ws.coverUri && ws.coverTitle === plan.title && ws.coverSourceSha === plan.cover.sourceHash && ws.coverUploadSha === plan.cover.uploadHash ? ws.coverUri : '');
      let finalCoverUri = coverUri;
      if (!finalCoverUri) {
        const uploaded = await uploadCover(page, plan);
        finalCoverUri = uploaded.uri;
        saveWorkState(opts, plan, {
          itemId: plan.itemId,
          coverSource: plan.cover.sourcePath, coverSourceSha: plan.cover.sourceHash,
          coverUploadPath: plan.cover.uploadPath, coverUploadSha: plan.cover.uploadHash,
          coverTitle: plan.title,
          coverUri: uploaded.uri, coverUrl: uploaded.url, coverUploadedAt: new Date().toISOString(),
        });
        console.log(`[OK] 封面已上传：pic_uri=${uploaded.uri}`);
      }
      const draftResult = await stepDraft({ ...opts, itemId: plan.itemId, coverUri: finalCoverUri }, api, page);
      const pubResult = await stepPublish({ ...opts, itemId: plan.itemId, coverUri: finalCoverUri }, api, page);
      const verifyResult = await verifyOnline({ ...opts, itemId: plan.itemId, coverUri: finalCoverUri }, api);
      result = { auto: true, itemId: plan.itemId, coverUri: finalCoverUri, draft: draftResult, publish: pubResult, verify: verifyResult };
      if (!verifyResult.allOk) process.exitCode = 1;
    } else if (!opts.step && !opts.step) {
      // 默认 / --dry-run：只读预检
      const plan = await buildPlan(opts, api, page);
      printPlan(plan);
      const artifacts = writePlanArtifacts(plan);
      console.log(`报告：${artifacts.reportPath}`);
      console.log(`预览：${artifacts.previewPath}`);
      verifySource(plan);
      console.log('[只读] 本地原文与封面源文件未被修改；未向平台提交任何写操作。');
      if (plan.errors.length) process.exitCode = 1;
      result = { dryRun: true, errors: plan.errors, warnings: plan.warnings, notes: plan.notes, title: plan.title, itemId: plan.itemId,
        chapters: plan.chapters, trialChapter: plan.trialChapter, trialPercent: plan.trialPercent,
        categories: plan.categories, useAi: plan.useAi, cover: plan.cover, artifacts, ...(opts.json ? { json: true } : {}) };
    } else {
      if (opts.step === 'cover') result = await stepCover(opts, api, page);
      else if (opts.step === 'draft') result = await stepDraft(opts, api, page);
      else if (opts.step === 'publish') result = await stepPublish(opts, api, page);
    }
    if (opts.json && result) {
      const slim = { ...result };
      if (slim.plan) {
        slim.plan = {
          workKey: slim.plan.workKey, work: slim.plan.work, title: slim.plan.title, itemId: slim.plan.itemId,
          chapters: slim.plan.chapters.map((c) => ({ file: c.file, title: c.title, paras: c.paras, chars: c.chars })),
          totalChars: slim.plan.totalChars, totalParas: slim.plan.totalParas,
          trialChapter: slim.plan.trialChapter, trialPercent: slim.plan.trialPercent, trialRatio: slim.plan.trialRatio,
          categories: slim.plan.categories, categoryString: slim.plan.categoryString, useAi: slim.plan.useAi,
          cover: slim.plan.cover, notes: slim.plan.notes, warnings: slim.plan.warnings, errors: slim.plan.errors,
        };
      }
      console.log(`\n__JSON__${JSON.stringify(slim)}`);
    }
  } finally {
    await browser.close();
  }
}

main().catch((error) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`[x] ${message}`);
  const isTitleConflict = error?.code === -3053 || /标题已存在|请修改标题|书名被占用/.test(message);
  if (isTitleConflict) {
    console.error('[!] 书名被占用：请停止写操作，向用户提供多个候选书名供其选择；用户选定后更新 设计/发版介绍/发版资料.md 的书名与 设计/封面设计/封面提示词.md，调用 generate_image（title 显式传新书名）重新生成封面图片，再用新封面路径并带 --allow-draft-rename 重新执行 short-story.mjs。');
  }
  if (/登录|login|未登录/i.test(message)) console.error('请在发布浏览器里登录番茄作家后台后重试。');
  process.exitCode = 1;
});
