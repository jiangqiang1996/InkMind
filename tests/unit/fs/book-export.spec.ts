// 整书导出的宿主侧文件流程（无 Electron）：正文目录枚举、逐章解析、装配落盘。
// 用真实临时目录驱动，桩只留给日志（围栏降级留痕会写盘）。
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../../src/main/logger.js', () => ({
  writeLog: vi.fn()
}))

import { collectBookChapters, writeBookTxt } from '../../../src/main/fs/book-export'

let novelRoot: string

beforeEach(async () => {
  novelRoot = await mkdtemp(join(tmpdir(), 'inkmind-book-export-'))
})

afterEach(async () => {
  await rm(novelRoot, { recursive: true, force: true })
})

async function writeChapter(relPath: string, content: string): Promise<void> {
  const abs = join(novelRoot, relPath)
  await mkdir(join(abs, '..'), { recursive: true })
  await writeFile(abs, content, 'utf-8')
}

describe('collectBookChapters', () => {
  it('收集正文目录 .txt（自然序），章节标题行保留序号', async () => {
    await writeChapter('正文/0001-开端.txt', '第1章 开端\n\n　　第一段。\n')
    await writeChapter('正文/0002-发展.txt', '第2章 发展\n\n　　第二段。\n')
    const chapters = await collectBookChapters(novelRoot)
    expect(chapters).toEqual([
      { name: '第1章 开端', body: '　　第一段。' },
      { name: '第2章 发展', body: '　　第二段。' }
    ])
  })

  it('自然序：第10章排在第三章之后', async () => {
    await writeChapter('正文/0003-转折.txt', '第3章 转折\n\n　　段。\n')
    await writeChapter('正文/0010-高潮.txt', '第10章 高潮\n\n　　段。\n')
    await writeChapter('正文/0002-铺垫.txt', '第2章 铺垫\n\n　　段。\n')
    const chapters = await collectBookChapters(novelRoot)
    expect(chapters.map(chapter => chapter.name)).toEqual(['第2章 铺垫', '第3章 转折', '第10章 高潮'])
  })

  it('卷子目录按卷名成组（卷一在卷二前），与全书章号顺序一致', async () => {
    await writeChapter('正文/卷二/0005-再起.txt', '第5章 再起\n\n　　段。\n')
    await writeChapter('正文/卷一/0001-起航.txt', '第1章 起航\n\n　　段。\n')
    await writeChapter('正文/卷二/0006-收束.txt', '第6章 收束\n\n　　段。\n')
    const chapters = await collectBookChapters(novelRoot)
    expect(chapters.map(chapter => chapter.name)).toEqual(['第1章 起航', '第5章 再起', '第6章 收束'])
  })

  it('非 .txt 文件不进正文导出（正文目录下的 .md）', async () => {
    await writeChapter('正文/0001-开端.txt', '第1章 开端\n\n　　段。\n')
    await writeChapter('正文/0002-备注.md', '这是备注不是章节\n')
    const chapters = await collectBookChapters(novelRoot)
    expect(chapters.map(chapter => chapter.name)).toEqual(['第1章 开端'])
  })

  it('全空白章节文件整条跳过，不计入导出结果', async () => {
    await writeChapter('正文/0001-开端.txt', '第1章 开端\n\n　　段。\n')
    await writeChapter('正文/0002-空白.txt', '\n\n   \n')
    const chapters = await collectBookChapters(novelRoot)
    expect(chapters.map(chapter => chapter.name)).toEqual(['第1章 开端'])
  })

  it('正文目录不存在或为空时返回空数组（空书由调用方拦下）', async () => {
    expect(await collectBookChapters(novelRoot)).toEqual([])
    await mkdir(join(novelRoot, '正文'), { recursive: true })
    expect(await collectBookChapters(novelRoot)).toEqual([])
  })
})

describe('writeBookTxt', () => {
  it('按装配形态写入目标路径（utf-8，书名/章节标题行/正文空行分隔）', async () => {
    const target = join(await mkdtemp(join(tmpdir(), 'inkmind-book-export-out-')), '我的书.txt')
    await writeBookTxt(target, '我的书', [
      { name: '第1章 开端', body: '　　段一。\n　　段二。' },
      { name: '第2章 发展', body: '　　段三。' }
    ])
    expect(await readFile(target, 'utf-8')).toBe('我的书\n\n第1章 开端\n\n　　段一。\n　　段二。\n\n第2章 发展\n\n　　段三。\n')
    await rm(join(target, '..'), { recursive: true, force: true })
  })
})
