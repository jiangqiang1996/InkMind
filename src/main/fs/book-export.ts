// 整书导出（单 txt）的文件侧实现：列正文目录 .txt、逐章解析、装配并写入目标路径。
// 章节枚举（自然序、含卷子目录）在此单源完成，IPC 层（editor:export-book）只负责
// 入口守卫、取书名、保存对话框与空书前置校验。
// 目标路径来自弹出式保存对话框（用户自选、不落工作空间内），故直写 node:fs。
import { C } from '../../shared/app-config.js'
import { isBodyPath } from '../../shared/body-format.js'
import { assembleBookText, parseChapterContent, type BookExportChapter } from '../../shared/book-export.js'
import { listTextFiles } from './dir-listing.js'
import { readFile } from './file-ops.js'
import { writeTextAtomically } from './json-ops.js'

/**
 * 收集待导出章节：正文目录（含卷子目录）下全部 .txt 按自然序解析成书。
 * 全空白章节文件不产出内容，整条跳过（不进导出结果）。
 */
export async function collectBookChapters(cwd: string): Promise<BookExportChapter[]> {
  const chapters: BookExportChapter[] = []
  for (const relPath of (await listTextFiles(cwd, C().dirNames.mainText)).filter(isBodyPath)) {
    const chapter = parseChapterContent(await readFile(cwd, relPath))
    if (chapter.name !== '' || chapter.body !== '') chapters.push(chapter)
  }
  return chapters
}

/** 装配整书文本并写入目标路径（utf-8，LF 换行、单个尾随换行）。
 *  原子写（临时文件 + rename 替换）：覆盖既有导出时，写盘中途失败不再把用户选定的旧文件截断成半截 */
export async function writeBookTxt(targetPath: string, bookName: string, chapters: BookExportChapter[]): Promise<void> {
  await writeTextAtomically(targetPath, assembleBookText(bookName, chapters))
}
