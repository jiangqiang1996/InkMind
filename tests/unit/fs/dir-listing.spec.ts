/**
 * 目录清单读取（镜像 src/main/fs/dir-listing.ts）：
 * 写作上下文四件推导、任务结束建议、一致性检查范围枚举共用的唯一读盘出口。
 * 覆盖递归下探、自然序、二进制素材过滤、符号链接/junction 不入清单、
 * 围栏拒绝与目录缺失的降级，以及一层条目名的两种形态。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, mkdir, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { listEntryNames, listOutlineEntryStems, listOutlineFiles, listScriptFiles, listTextFiles } from '../../../src/main/fs/dir-listing'
import { C } from '../../../src/shared/app-config'
import { rmWithRetry } from '../../helpers/cleanup'

const dirs = C().dirNames

let cwd: string

beforeEach(async () => {
  cwd = await mkdtemp(join(tmpdir(), 'inkmind-dir-listing-'))
})

afterEach(async () => {
  vi.restoreAllMocks()
  await rmWithRetry(cwd)
})

async function write(relPath: string, content = 'x'): Promise<void> {
  const abs = join(cwd, relPath)
  await mkdir(join(abs, '..'), { recursive: true })
  await writeFile(abs, content, 'utf-8')
}

describe('listScriptFiles', () => {
  it('只列 .script，按自然序；误传普通文件路径降级为空清单', async () => {
    const body = `${dirs.screenplayBody}`
    await write(`${body}/0010-十.script`)
    await write(`${body}/0002-二.script`)
    await write(`${body}/0001-一.txt`)
    expect(await listScriptFiles(cwd, body)).toEqual([
      `${body}/0002-二.script`,
      `${body}/0010-十.script`,
    ])
    await write('资料库/普通文件.txt')
    expect(await listScriptFiles(cwd, '资料库/普通文件.txt')).toEqual([])
    // 围栏拒绝（上溯越界）走 catch 降级为空清单
    expect(await listScriptFiles(cwd, '../outside')).toEqual([])
  })
})

describe('listTextFiles', () => {
  it('递归列出子树文本文件，相对小说根的 POSIX 路径，按自然序排序', async () => {
    await write(`${dirs.mainText}/第一卷/第10章-十.txt`)
    await write(`${dirs.mainText}/第一卷/第2章-二.txt`)
    await write(`${dirs.mainText}/0001-开端.txt`)
    await write(`${dirs.mainText}/第一卷/第9章-九.txt`)
    // 自然序：第2章 排在 第9章 之前、第10章 之后（纯字典序会把 第10章 排到 第2章 之前）
    expect(await listTextFiles(cwd, dirs.mainText)).toEqual([
      `${dirs.mainText}/0001-开端.txt`,
      `${dirs.mainText}/第一卷/第2章-二.txt`,
      `${dirs.mainText}/第一卷/第9章-九.txt`,
      `${dirs.mainText}/第一卷/第10章-十.txt`,
    ])
  })

  it('dir 传 "." 时列整棵小说根（含顶层与嵌套）', async () => {
    await write(`${dirs.mainText}/0001-开端.txt`)
    await write(`${dirs.mainOutline}/主线.md`)
    const files = await listTextFiles(cwd, '.')
    expect(files).toContain(`${dirs.mainText}/0001-开端.txt`)
    expect(files).toContain(`${dirs.mainOutline}/主线.md`)
  })

  it('二进制素材不进清单（validation.contextTextFilePattern 口径）', async () => {
    await write(`${dirs.mainText}/0001-开端.txt`)
    await write(`${dirs.mainText}/配图.png`, 'PNG')
    await write(`${dirs.mainText}/设定.pdf`, '%PDF')
    expect(await listTextFiles(cwd, dirs.mainText)).toEqual([`${dirs.mainText}/0001-开端.txt`])
  })

  it('目录不存在 / 围栏拒绝（../）：返回空数组并留痕，不抛错', async () => {
    expect(await listTextFiles(cwd, `${dirs.mainText}`)).toEqual([])
    expect(await listTextFiles(cwd, '../..')).toEqual([])
  })

  it('指向工作空间外的目录 junction 不进清单', async () => {
    const external = await mkdtemp(join(tmpdir(), 'inkmind-dir-listing-ext-'))
    try {
      await writeFile(join(external, 'secret.md'), '外部机密', 'utf-8')
      await mkdir(join(cwd, dirs.mainOutline), { recursive: true })
      await symlink(external, join(cwd, dirs.mainOutline, 'escape'), 'junction')
      expect(await listTextFiles(cwd, dirs.mainOutline)).toEqual([])
      // 围栏对同一目录直接裁决：canonicalRel 解析出根外路径即抛错 → 空清单
      expect(await listTextFiles(cwd, `${dirs.mainOutline}/escape`)).toEqual([])
    } finally {
      await rmWithRetry(external)
    }
  })

  it('子树内的符号链接目录不下钻（真实 symlink，POSIX 与 Windows 通用语义）', async () => {
    if (process.platform === 'win32') return // Windows 创建 symlink 需特权，junction 形态由上一用例覆盖
    await write(`${dirs.mainOutline}/主线.md`)
    await mkdir(join(cwd, dirs.material), { recursive: true })
    await symlink(join(cwd, dirs.material), join(cwd, dirs.mainOutline, 'link'), 'dir')
    expect(await listTextFiles(cwd, dirs.mainOutline)).toEqual([`${dirs.mainOutline}/主线.md`])
  })
})

describe('listOutlineFiles', () => {
  it('只列 .md/.mind/.tl，递归、自然序、过滤二进制素材', async () => {
    await write(`${dirs.mainOutline}/a.md`)
    await write(`${dirs.mainOutline}/b.mind`)
    await write(`${dirs.mainOutline}/c.tl`)
    await write(`${dirs.mainOutline}/z.png`, 'PNG')
    expect(await listOutlineFiles(cwd, dirs.mainOutline)).toEqual([
      `${dirs.mainOutline}/a.md`,
      `${dirs.mainOutline}/b.mind`,
      `${dirs.mainOutline}/c.tl`,
    ])
    expect(await listOutlineFiles(cwd, '../..')).toEqual([])
  })
})

describe('listEntryNames', () => {
  it('一层原始条目名：文件保留扩展名、目录取目录名，同 stem 不同扩展名不折叠', async () => {
    await writeFile(join(cwd, 'AGENTS.md'), 'x', 'utf-8')
    await writeFile(join(cwd, '0001-开端.txt'), 'x', 'utf-8')
    await writeFile(join(cwd, '0001-开端.md'), 'x', 'utf-8')
    await mkdir(join(cwd, '设计'), { recursive: true })
    expect((await listEntryNames(cwd, '.')).sort()).toEqual(['0001-开端.md', '0001-开端.txt', 'AGENTS.md', '设计'].sort())
  })

  it('目录不存在 / 围栏拒绝：返回空数组（缺省即缺省）', async () => {
    expect(await listEntryNames(cwd, '不存在')).toEqual([])
    expect(await listEntryNames(cwd, '../..')).toEqual([])
  })
})

describe('listOutlineEntryStems', () => {
  it('卷纲匹配名：目录取目录名、文件取去扩展名的 stem', async () => {
    await write(`${dirs.volumeOutline}/第一卷.md`)
    await write(`${dirs.volumeOutline}/第二卷/结构.md`)
    await write(`${dirs.volumeOutline}/无扩展名`)
    const names = await listOutlineEntryStems(cwd, dirs.volumeOutline)
    expect(names).toHaveLength(3)
    expect(new Set(names)).toEqual(new Set(['第一卷', '第二卷', '无扩展名']))
  })

  it('目录不存在 / 围栏拒绝：返回空数组（缺省即缺省）', async () => {
    expect(await listOutlineEntryStems(cwd, dirs.volumeOutline)).toEqual([])
    expect(await listOutlineEntryStems(cwd, '../..')).toEqual([])
  })
})
