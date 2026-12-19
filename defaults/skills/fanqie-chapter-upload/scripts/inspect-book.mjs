#!/usr/bin/env node
/**
 * 番茄作家后台数据检查器（只读）
 *
 * 按 --book-id 或 --book 指定作品，拉取作品详情、分卷、各卷章节和草稿。
 * 不创建、不修改、不删除任何线上内容。
 *
 * 用法（在作品目录执行，或经 InkMind run_skill_script 调用）：
 *   node .inkmind/skills/fanqie-chapter-upload/scripts/inspect-book.mjs --book-id <作品ID>
 *   node .inkmind/skills/fanqie-chapter-upload/scripts/inspect-book.mjs --book "<书名>"
 *   node .inkmind/skills/fanqie-chapter-upload/scripts/inspect-book.mjs --book-id <作品ID> --out .cache/book.json
 */
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from './cdp.mjs';

const DEFAULT_CDP = process.env.FANQIE_CDP || 'http://127.0.0.1:9333';
const HOME_URL = 'https://fanqienovel.com/main/writer/home';

function printHelp() {
  console.log(`番茄作家后台数据检查器（只读）

必须提供以下之一：
  --book-id <id>   作品 ID
  --book <书名>     作品名（精确匹配）

其他选项：
  --cdp <url>      CDP 地址，默认 ${DEFAULT_CDP}
  --page-size <n>  章节/草稿每页数量，默认 100
  --out <文件>     把结果写入 JSON 文件（不传则打印到标准输出）
  --help, -h       显示本帮助`);
}

function parseArgs(argv) {
  const out = { bookId: '', book: '', cdp: DEFAULT_CDP, pageSize: 100, out: '' };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const value = () => {
      const v = argv[++i];
      if (v === undefined || v.startsWith('--')) throw new Error(`参数 ${arg} 缺少值`);
      return v;
    };
    switch (arg) {
      case '--book-id': out.bookId = value(); break;
      case '--book': out.book = value(); break;
      case '--cdp': out.cdp = value(); break;
      case '--page-size': out.pageSize = Number(value()); break;
      case '--out': out.out = value(); break;
      case '--help':
      case '-h': printHelp(); process.exit(0); break;
      default: throw new Error(`未知参数：${arg}`);
    }
  }
  if (!out.bookId && !out.book) throw new Error('需要 --book-id 或 --book 指定作品');
  if (!Number.isFinite(out.pageSize) || out.pageSize <= 0) throw new Error('--page-size 必须是正整数');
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

    let page = ctx.pages().find((p) => p.url().includes('fanqienovel.com'));
    if (!page) {
      page = await ctx.newPage();
      await page.goto(HOME_URL, { waitUntil: 'domcontentloaded' });
      await page.waitForTimeout(2500);
    } else {
      await page.bringToFront();
    }

    const result = await page.evaluate(
      async ({ bookId, bookName, pageSize }) => {
        const call = async (url) => {
          const res = await fetch(url, { credentials: 'include' });
          const text = await res.text();
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {
            /* 非 JSON 响应时保留文本前 500 字 */
          }
          return { status: res.status, json, text: json ? undefined : text.slice(0, 500) };
        };
        const enc = encodeURIComponent;

        const listRes = await call('/api/author/book/book_list/v0/?page_index=0&page_count=100&image_fmt_list=270x480');
        const books = listRes.json?.data?.book_list ?? [];
        const available = books.map((book) => ({ book_id: String(book.book_id), book_name: book.book_name }));

        const book = bookId
          ? books.find((item) => String(item.book_id) === String(bookId))
          : books.find((item) => String(item.book_name) === String(bookName));
        if (!book) {
          return { error: `没有找到作品：${bookId || bookName}`, available, bookList: listRes };
        }

        const id = String(book.book_id);
        const detail = await call(`/api/author/book/book_detail/v0/?book_id=${enc(id)}`);
        const volumes = await call(`/api/author/volume/volume_list/v1?book_id=${enc(id)}`);
        const volumeList = volumes.json?.data?.volume_list ?? [];

        const chaptersByVolume = [];
        let chapterCount = 0;
        for (const volume of volumeList) {
          const list = await call(
            `/api/author/chapter/chapter_list/v1?book_id=${enc(id)}&volume_id=${enc(volume.volume_id)}&page_index=0&page_count=${pageSize}&sort=`,
          );
          chapterCount += list.json?.data?.item_list?.length ?? 0;
          chaptersByVolume.push({
            volume_id: String(volume.volume_id),
            volume_name: volume.volume_name,
            item_count: volume.item_count,
            chapters: list,
          });
        }

        const drafts = await call(
          `/api/author/chapter/draft_list/v1?book_id=${enc(id)}&page_index=0&page_count=${pageSize}`,
        );

        return {
          bookId: id,
          bookName: book.book_name,
          book,
          detail,
          volumes,
          chaptersByVolume,
          drafts,
          summary: {
            volumes: volumeList.length,
            chapters: chapterCount,
            drafts: drafts.json?.data?.item_list?.length ?? 0,
          },
        };
      },
      { bookId: opts.bookId, bookName: opts.book, pageSize: opts.pageSize },
    );

    if (result.error) {
      console.error(`[x] ${result.error}`);
      for (const book of result.available ?? []) console.error(`  - ${book.book_name}（${book.book_id}）`);
      process.exitCode = 2;
      return;
    }

    const text = JSON.stringify(result, null, 2);
    if (opts.out) {
      const file = path.resolve(opts.out);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, `${text}\n`, 'utf8');
      console.log(
        `[i] ${result.bookName}（${result.bookId}）：${result.summary.volumes} 卷，${result.summary.chapters} 章，${result.summary.drafts} 草稿`,
      );
      console.log(`[i] saved: ${file}`);
    } else {
      console.log(text);
    }
  } finally {
    await browser.close();
  }
}

main().catch((error) => {
  console.error(`[x] ${error instanceof Error ? error.message : error}`);
  process.exit(1);
});
