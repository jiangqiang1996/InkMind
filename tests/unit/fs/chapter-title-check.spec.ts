import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdir, mkdtemp, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { assertUniqueChapterOutlineTitle, assertUniqueChapterOutlineTransfer, checkChapterTitles, scanChapterTitleFiles } from '../../../src/main/fs/chapter-title-check.js'
import { C } from '../../../src/shared/app-config.js'
import { rmWithRetry } from '../../helpers/cleanup.js'

const outline = C().dirNames.chapterOutline
const body = C().dirNames.mainText
let cwd: string

async function put(path: string): Promise<void> {
  await mkdir(join(cwd, path, '..'), { recursive: true })
  await writeFile(join(cwd, path), '内容', 'utf-8')
}

beforeEach(async () => {
  cwd = await mkdtemp(join(tmpdir(), 'inkmind-chapter-title-check-'))
})

afterEach(async () => {
  await rmWithRetry(cwd)
})

describe('scanChapterTitles', () => {
  it('目录缺失时返回空清单与零统计', async () => {
    expect(await scanChapterTitleFiles(cwd, 'all')).toEqual([])
    expect(await checkChapterTitles(cwd, 'all')).toEqual({
      scope: 'all', total: 0, unique: 0, hasDuplicates: false, duplicates: [],
    })
  })

  it('递归卷目录并支持三种章纲格式，非章节文件与错误扩展名不入清单', async () => {
    await put(`${outline}/0001-开端.md`)
    await put(`${outline}/第一卷/0002-转折.mind`)
    await put(`${outline}/第二卷/0011-归乡.tl`)
    await put(`${outline}/说明.md`)
    await put(`${outline}/0012-忽略.txt`)
    await put(`${body}/0001-开端.txt`)

    expect(await scanChapterTitleFiles(cwd, 'outline')).toEqual([
      `${outline}/0001-开端.md`,
      `${outline}/第一卷/0002-转折.mind`,
      `${outline}/第二卷/0011-归乡.tl`,
    ])
  })

  it('正文只递归统计 .txt，跨卷同名返回重复组', async () => {
    await put(`${body}/0001-雨夜.txt`)
    await put(`${body}/第一卷/0008-第八章 雨夜.txt`)
    await put(`${body}/第二卷/0012-晴天.txt`)
    await put(`${body}/0013-忽略.md`)
    await put(`${outline}/0001-雨夜.md`)

    expect(await checkChapterTitles(cwd, 'body')).toEqual({
      scope: 'body',
      total: 3,
      unique: 2,
      hasDuplicates: true,
      duplicates: [{ title: '雨夜', paths: [`${body}/0001-雨夜.txt`, `${body}/第一卷/0008-第八章 雨夜.txt`] }],
    })
  })

  it('符号链接文件与链接目录跳过，不进入递归扫描', async () => {
    await put(`${outline}/0001-起点.md`)
    await put('参考/0009-同名.md')
    await symlink(join(cwd, '参考', '0009-同名.md'), join(cwd, outline, '0010-同名.md'), 'file')
    await symlink(join(cwd, '参考'), join(cwd, outline, '链接卷'), 'junction')

    expect(await scanChapterTitleFiles(cwd, 'outline')).toEqual([`${outline}/0001-起点.md`])
  })

  it('all 汇总两域，空标题忽略，章纲与正文同名不跨域误报', async () => {
    await put(`${outline}/0001-开端.md`)
    await put(`${outline}/0002-.mind`)
    await put(`${body}/0001-开端.txt`)
    expect(await checkChapterTitles(cwd, 'all')).toEqual({
      scope: 'all', total: 2, unique: 2, hasDuplicates: false, duplicates: [],
    })
  })
})

describe('assertUniqueChapterOutlineTitle', () => {
  it('目标与其它卷章纲同名时中文拒绝，并列出冲突文件', async () => {
    const existing = `${outline}/第一卷/0001-起风.md`
    await put(existing)
    const target = `${outline}/第二卷/0012-第十二章 起风.tl`
    await expect(assertUniqueChapterOutlineTitle(cwd, target)).rejects.toThrow('章节标题「起风」已存在')
    await expect(assertUniqueChapterOutlineTitle(cwd, target)).rejects.toThrow(existing)
  })

  it('同文件自身编辑与只改章号不算重复', async () => {
    const path = `${outline}/第一卷/0001-起风.md`
    await put(path)
    await expect(assertUniqueChapterOutlineTitle(cwd, path, path)).resolves.toBeUndefined()
    await expect(assertUniqueChapterOutlineTitle(cwd, `${outline}/第一卷/0002-起风.mind`, path)).resolves.toBeUndefined()
  })

  it('空标题与非章纲路径不参与写入拦截', async () => {
    await put(`${outline}/第一卷/0001-.md`)
    await expect(assertUniqueChapterOutlineTitle(cwd, `${outline}/第二卷/0002-.mind`)).resolves.toBeUndefined()
    await expect(assertUniqueChapterOutlineTitle(cwd, `${body}/0002-起风.txt`)).resolves.toBeUndefined()
    await expect(assertUniqueChapterOutlineTitle(cwd, `设计/0002-起风.md`)).resolves.toBeUndefined()
  })
})

describe('assertUniqueChapterOutlineTransfer', () => {
  it('目标不在章纲域时直接放行（不读来源）', async () => {
    await expect(assertUniqueChapterOutlineTransfer(cwd, '设计/0001-起风.md', '资料库/0001-起风.md', 'move')).resolves.toBeUndefined()
  })

  it('文件移动进章纲：与既有章纲同名拒绝，无冲突放行', async () => {
    await put(`${outline}/第一卷/0001-起风.md`)
    await put('资料库/0002-起风.mind')
    await expect(assertUniqueChapterOutlineTransfer(cwd, '资料库/0002-起风.mind', `${outline}/第二卷/0002-起风.mind`, 'move'))
      .rejects.toThrow('章节标题「起风」已存在')
    await put('资料库/0002-转折.md')
    await expect(assertUniqueChapterOutlineTransfer(cwd, '资料库/0002-转折.md', `${outline}/第二卷/0002-转折.md`, 'move'))
      .resolves.toBeUndefined()
  })

  it('复制保留源文件参与查重：章纲内复制同名到别卷拒绝，副本改名可放行', async () => {
    await put(`${outline}/第一卷/0001-起风.md`)
    await expect(assertUniqueChapterOutlineTransfer(cwd, `${outline}/第一卷/0001-起风.md`, `${outline}/第二卷/0001-起风.md`, 'copy'))
      .rejects.toThrow('章节标题「起风」已存在')
    await expect(assertUniqueChapterOutlineTransfer(cwd, `${outline}/第一卷/0001-起风.md`, `${outline}/第一卷/0001-起风 - 副本.md`, 'copy'))
      .resolves.toBeUndefined()
  })

  it('目录移动/复制递归映射标题：无冲突放行，冲突拒绝，move 排除自身旧路径', async () => {
    await put(`${outline}/0001-起风.md`)
    await put('资料库/卷组/子卷/0002-转折.md')
    await expect(assertUniqueChapterOutlineTransfer(cwd, '资料库/卷组', `${outline}/卷组`, 'move'))
      .resolves.toBeUndefined()
    await put('资料库/卷二/0003-起风.md')
    await expect(assertUniqueChapterOutlineTransfer(cwd, '资料库/卷二', `${outline}/卷二`, 'move'))
      .rejects.toThrow('章节标题「起风」已存在')
    await put(`${outline}/卷三/0004-归乡.md`)
    await expect(assertUniqueChapterOutlineTransfer(cwd, `${outline}/卷三`, `${outline}/卷四`, 'move'))
      .resolves.toBeUndefined()
  })
})
