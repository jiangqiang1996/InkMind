// 宿主读围栏：词法拒绝、实体复核、符号链接拒绝、大小上限、错误分类、glob 语义
//
// 三条边界任一环节失败即抛固定分类错误，错误文本不携带宿主绝对路径、条目名或文件内容。
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  PipelineHostReadError,
  listDirectoryEntries,
  readHostText,
  resolveDirectoryBoundary,
} from '../../../src/main/pipeline/security.js'
import { globToRegExp } from '../../../src/shared/glob-match.js'

let cwd: string

beforeEach(async () => {
  cwd = await mkdtemp(join(tmpdir(), 'inkmind-sec-'))
})

afterEach(async () => {
  await rm(cwd, { recursive: true, force: true })
})

describe('错误分类', () => {
  it('自定义错误带 code 字段', () => {
    const error = new PipelineHostReadError('boundary', '测试')
    expect(error.code).toBe('boundary')
  })
})

describe('globToRegExp', () => {
  it('锚定整串（不隐式前缀匹配）', () => {
    expect(globToRegExp('*.md').test('00-总纲.md')).toBe(true)
    expect(globToRegExp('*.md').test('00-总纲.md.bak')).toBe(false)
    expect(globToRegExp('0001*').test('章纲0001-开端.md')).toBe(false)
  })

  it('* 跨分隔符（*.txt 命中深层文件）', () => {
    expect(globToRegExp('*.txt').test('第一卷/0001-开端.txt')).toBe(true)
  })

  it('? 匹配单字符', () => {
    expect(globToRegExp('章?').test('章一')).toBe(true)
    expect(globToRegExp('章?').test('章十一')).toBe(false)
  })

  it('? 不跨分隔符（单字符的字面语义；与编辑器搜索 File mask 同一份实现）', () => {
    expect(globToRegExp('章?').test('章/一')).toBe(false)
    expect(globToRegExp('第一卷/00?1-开端.txt').test('第一卷/0001-开端.txt')).toBe(true)
    expect(globToRegExp('00?1-开端.txt').test('第一卷/0001-开端.txt')).toBe(false)
  })

  it('正则元字符按字面转义（不当作模式）', () => {
    expect(globToRegExp('a+b.md').test('a+b.md')).toBe(true)
    expect(globToRegExp('a+b.md').test('aab.md')).toBe(false)
    expect(globToRegExp('(x).md').test('(x).md')).toBe(true)
  })

  it('空匹配式只命中空串', () => {
    expect(globToRegExp('').test('')).toBe(true)
    expect(globToRegExp('').test('x')).toBe(false)
  })
})

describe('readHostText 词法边界', () => {
  beforeEach(async () => {
    await mkdir(join(cwd, '章纲'), { recursive: true })
    await writeFile(join(cwd, '章纲', '0001-开端.md'), '章纲内容', 'utf-8')
  })

  it('读到内容', async () => {
    await expect(readHostText(cwd, '章纲/0001-开端.md')).resolves.toBe('章纲内容')
  })

  it('反斜杠归一为正斜杠', async () => {
    await expect(readHostText(cwd, '章纲\\0001-开端.md')).resolves.toBe('章纲内容')
  })

  it('绝对路径、上溯、NUL、空路径一律拒绝（boundary）', async () => {
    for (const path of ['/etc/passwd', '../越界.md', '章纲/\0x.md', '']) {
      await expect(readHostText(cwd, path)).rejects.toMatchObject({ code: 'boundary' })
    }
  })

  it('盘符形态拒绝', async () => {
    await expect(readHostText(cwd, 'C:\\Windows\\x.md')).rejects.toMatchObject({ code: 'boundary' })
  })

  it('.inkmind 配置目录拒绝（声明输入不得读配置/会话内容）', async () => {
    await expect(readHostText(cwd, '.inkmind/sessions/a.jsonl')).rejects.toMatchObject({ code: 'boundary' })
  })

  it('目录路径当文件读即拒绝（boundary）', async () => {
    await expect(readHostText(cwd, '章纲')).rejects.toMatchObject({ code: 'boundary' })
  })

  it('文件不存在归 missing（与围栏拒绝可区分）', async () => {
    await expect(readHostText(cwd, '章纲/不存在.md')).rejects.toMatchObject({ code: 'missing' })
  })

  it('超大小上限即拒绝（不截断注入半个世界）', async () => {
    await expect(readHostText(cwd, '章纲/0001-开端.md', { maxBytes: 2 })).rejects.toThrow()
  })

  it('错误文本不携带宿主绝对路径', async () => {
    const message = await readHostText(cwd, '章纲/不存在.md').then(
    () => '',
    (error: Error) => error.message,
  )
    expect(message).not.toContain(cwd)
    expect(message).not.toContain('Temp')
  })

  it('自定义 label 出现在错误文本里', async () => {
    const message = await readHostText(cwd, '章纲/不存在.md', { label: '章节清单' }).then(
      () => '',
      (error: Error) => error.message,
    )
    expect(message).toContain('章节清单')
  })
})

describe('符号链接与实体复核', () => {
  it('文件符号链接拒绝读（防逃逸到工作空间外）', async () => {
    const outside = await mkdtemp(join(tmpdir(), 'inkmind-outside-'))
    await writeFile(join(outside, 'secret.txt'), '外部机密', 'utf-8')
    await mkdir(join(cwd, '正文'), { recursive: true })
    await symlink(join(outside, 'secret.txt'), join(cwd, '正文', '链接.txt'))
    await expect(readHostText(cwd, '正文/链接.txt')).rejects.toMatchObject({ code: 'boundary' })
    await rm(outside, { recursive: true, force: true })
  })

  it('工作空间内的符号链接同样拒绝（不因「指向内部」而放行）', async () => {
    await mkdir(join(cwd, '正文'), { recursive: true })
    await writeFile(join(cwd, '真实.txt'), '内容', 'utf-8')
    await symlink(join(cwd, '真实.txt'), join(cwd, '正文', '链接.txt'))
    await expect(readHostText(cwd, '正文/链接.txt')).rejects.toMatchObject({ code: 'boundary' })
  })
})

describe('resolveDirectoryBoundary', () => {
  it('目录在场返回相对/绝对/真实三条路径', async () => {
    await mkdir(join(cwd, '正文'), { recursive: true })
    const boundary = await resolveDirectoryBoundary(cwd, '正文', '正文目录')
    expect(boundary?.relativePath).toBe('正文')
    expect(boundary?.absolutePath).toContain('正文')
    expect(boundary?.realPath.length).toBeGreaterThan(0)
  })

  it('目录不存在返回 null（缺省即缺省，不抛错）', async () => {
    expect(await resolveDirectoryBoundary(cwd, '不存在', '章纲目录')).toBeNull()
  })

  it('文件当目录用即拒绝（boundary）', async () => {
    await writeFile(join(cwd, 'a.md'), 'x', 'utf-8')
    await expect(resolveDirectoryBoundary(cwd, 'a.md', '章纲目录')).rejects.toMatchObject({ code: 'boundary' })
  })

  it('目录符号链接即拒绝', async () => {
    await mkdir(join(cwd, '真实目录'), { recursive: true })
    await symlink(join(cwd, '真实目录'), join(cwd, '链接目录'))
    await expect(resolveDirectoryBoundary(cwd, '链接目录', '章纲目录')).rejects.toMatchObject({ code: 'boundary' })
  })

  it('越界目录即拒绝', async () => {
    await expect(resolveDirectoryBoundary(cwd, '..', '章纲目录')).rejects.toMatchObject({ code: 'boundary' })
  })
})

describe('listDirectoryEntries', () => {
  beforeEach(async () => {
    await mkdir(join(cwd, '正文', '第一卷'), { recursive: true })
    await writeFile(join(cwd, '正文', '0001-开端.txt'), '甲', 'utf-8')
    await writeFile(join(cwd, '正文', '第一卷', '0002-承接.txt'), '乙', 'utf-8')
    await writeFile(join(cwd, '正文', '备注.md'), '非正文', 'utf-8')
  })

  it('按匹配式枚举，缺省递归含子目录文件（自然序）', async () => {
    expect(await listDirectoryEntries(cwd, '正文', '*.txt', '正文目录')).toEqual([
      '0001-开端.txt',
      '第一卷/0002-承接.txt',
    ])
  })

  it('非递归只取一层条目名（目录名本身也计入）', async () => {
    expect(await listDirectoryEntries(cwd, '正文', undefined, '正文目录', { recursive: false })).toEqual([
      '0001-开端.txt',
      '备注.md',
      '第一卷',
    ])
  })

  it('匹配式零命中得空数组', async () => {
    expect(await listDirectoryEntries(cwd, '正文', '*.json', '正文目录')).toEqual([])
  })

  it('目录不存在得空数组（缺省即缺省）', async () => {
    expect(await listDirectoryEntries(cwd, '章纲', '*.md', '章纲目录')).toEqual([])
  })

  it('符号链接条目被跳过（不跟随出工作空间）', async () => {
    await symlink(join(cwd, '备注.md'), join(cwd, '正文', '链接.txt'))
    const entries = await listDirectoryEntries(cwd, '正文', '*.txt', '正文目录')
    expect(entries).not.toContain('链接.txt')
  })

  it('越界目录即拒绝（boundary）', async () => {
    await expect(listDirectoryEntries(cwd, '..', undefined, '正文目录')).rejects.toMatchObject({ code: 'boundary' })
  })
})