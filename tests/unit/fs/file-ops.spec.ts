/**
 * 文件系统操作单元测试
 *
 * 覆盖设计用例：
 * - 02-editor SC1：文件树展示
 *   - 工作空间根起的完整真实树（IDEA 同构，无虚拟顶层）
 *   - .inkmind 隐藏目录过滤
 *   - 目录优先排序、文本标记与文件类型徽章
 * - 02-editor SC2：文件树操作
 *   - 新建文件/目录（任意层级、任意扩展名，名称原样落盘）
 *   - 重命名/删除/移动/复制
 * - 02-editor SC7：实时自动保存（含锁定文件写保护拒绝）
 *
 * 测试 readTree/readFile/writeFile/createEntry/renameEntry/deleteEntry/moveEntry/copyEntry
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtemp, mkdir, readdir, writeFile } from 'node:fs/promises'
import type * as FsPromises from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  readTree,
  readFile,
  writeFile as writeFileOp,
  createEntry,
  renameEntry,
  deleteEntry,
  moveEntry,
  copyEntry,
  importExternalEntries,
  resolveEntryAbsPath,
  evictWordCountCache,
} from '../../../src/main/fs/file-ops'
import { rmWithRetry } from '../../helpers/cleanup'
import { C } from '../../../src/shared/app-config.js'
import { StatusStore } from '../../../src/main/fs/status-store.js'

// 字数统计缓存测试需要观测底层文件读取次数：
// 包装 node:fs/promises 的 readFile（其余导出保持真实实现）。
// failPath/failCode：CAS 比较的「读盘失败 fail-closed」分支需要确定性构造的 IO 故障
// （真实盘上构造 EACCES 需改 ACL、有环境副作用），故按路径后缀注入指定 errno。
const readFileCalls = vi.hoisted(() => ({
  count: 0,
  failPath: null as string | null,
  failCode: 'EACCES' as string,
}))
// lstatCalls.failPath：条目操作的「预检通过 → lstat 身份复核」TOCTOU 窗口构造
// （条目在 existsSync/守卫与 lstat 之间被外部删除），按路径后缀注入 ENOENT。
const lstatCalls = vi.hoisted(() => ({
  failPath: null as string | null,
}))

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof FsPromises>()
  const readFile = ((...args: Parameters<typeof actual.readFile>) => {
    readFileCalls.count++
    const target = String(args[0])
    if (readFileCalls.failPath && target.endsWith(readFileCalls.failPath)) {
      const failure = new Error(`mock read failure: ${readFileCalls.failCode}`) as NodeJS.ErrnoException
      failure.code = readFileCalls.failCode
      throw failure
    }
    return actual.readFile(...args)
  }) as typeof actual.readFile
  const lstat = ((...args: Parameters<typeof actual.lstat>) => {
    const target = String(args[0])
    if (lstatCalls.failPath && target.endsWith(lstatCalls.failPath)) {
      // 真实 lstat 是异步 reject：同步 throw 会在调用方 .catch 挂上之前就逃逸，形态失真
      return Promise.reject(Object.assign(new Error(`ENOENT: no such file or directory, lstat '${target}'`), { code: 'ENOENT' }))
    }
    return actual.lstat(...args)
  }) as typeof actual.lstat
  return { ...actual, readFile, lstat }
})

// 文件级共享临时目录夹具：每个用例独享 cwd，统一创建与清理（裸 rmWithRetry 保证零残留）
let cwd: string

beforeEach(async () => {
  cwd = await mkdtemp(join(tmpdir(), 'file-ops-test-'))
  // 底层 readFile/lstat 计数与故障注入每个用例前统一清零（字数统计缓存断言依赖）
  readFileCalls.count = 0
  readFileCalls.failPath = null
  lstatCalls.failPath = null
})

afterEach(async () => {
  await rmWithRetry(cwd)
})

describe('readTree 剧本节点标记', () => {
  it('剧本 下的 .script 标记 screenplay（目录树图标与打开路由同源）', async () => {
    await mkdir(join(cwd, '剧本'), { recursive: true })
    await writeFile(join(cwd, '剧本', '0001-夜雨.script'), '〔集〕第1集 夜雨\n\n场1 内景 房间 夜\n△ 甲。\n', 'utf-8')
    const tree = await readTree(cwd)
    const bodyDir = tree.find(node => node.name === '剧本')
    const script = bodyDir?.children?.find(node => node.name === '0001-夜雨.script')
    expect(script?.outlineKind).toBe('screenplay')
    expect(script?.text).toBe(true)
  })
})

describe('readTree', () => {
  it('正确读取目录树结构', async () => {
    await mkdir(join(cwd, '设计', '世界观'), { recursive: true })
    await writeFile(join(cwd, '设计', '世界观', 'map.md'), '# 地图', 'utf-8')
    await mkdir(join(cwd, '正文'), { recursive: true })
    await writeFile(join(cwd, '正文', '第一章.txt'), '内容', 'utf-8')

    const tree = await readTree(cwd)
    const names = tree.map(n => n.name)
    // 完整真实树：磁盘存在的顶层条目全部展示（目录优先、自然序），不存在的目录不补空节点
    expect(names).toEqual(['设计', '正文'])
    const design = tree.find(n => n.name === '设计')!
    const worldview = design.children!.find(n => n.name === '世界观')
    expect(worldview).toBeTruthy()
    expect(worldview!.children!.map(n => n.name)).toContain('map.md')
    const body = tree.find(n => n.name === '正文')!
    expect(body.children!.map(n => n.name)).toContain('第一章.txt')
  })

  it('清单外顶层条目同样展示（IDEA 同构全量树）', async () => {
    await mkdir(join(cwd, '随手笔记'), { recursive: true })
    await writeFile(join(cwd, '随手笔记', 'idea.md'), '灵感', 'utf-8')
    await writeFile(join(cwd, 'README.md'), '说明', 'utf-8')

    const tree = await readTree(cwd)
    const names = tree.map(n => n.name)
    expect(names).toContain('随手笔记')
    expect(names).toContain('README.md')
  })

  it('大纲图格式与角色关系图的树标记（outlineKind：mind / timeline / characterGraph）', async () => {
    await writeFile(join(cwd, '导图.mind'), '{"version":1}', 'utf-8')
    await writeFile(join(cwd, '轴.tl'), '{"version":1}', 'utf-8')
    await writeFile(join(cwd, '关系图.rel'), '{"version":1}', 'utf-8')
    await writeFile(join(cwd, '普通.md'), '正文', 'utf-8')

    const tree = await readTree(cwd)
    const byName = (name: string) => tree.find(n => n.name === name)
    expect(byName('导图.mind')?.outlineKind).toBe('mind')
    expect(byName('轴.tl')?.outlineKind).toBe('timeline')
    expect(byName('关系图.rel')?.outlineKind).toBe('characterGraph')
    expect(byName('普通.md')?.outlineKind).toBeUndefined()
  })

  it('角色设计域的 .md 从 front matter 取性别（目录树色点数据），其它目录不取', async () => {
    await mkdir(join(cwd, '设计', '角色设计', '子目录'), { recursive: true })
    await writeFile(join(cwd, '设计', '角色设计', '男角.md'), '---\nid: male\nname: 男角\ngender: 男\n---\n正文', 'utf-8')
    await writeFile(join(cwd, '设计', '角色设计', '子目录', '女角.md'), '---\nid: female\nname: 女角\ngender: "女"\n---\n正文', 'utf-8')
    await writeFile(join(cwd, '设计', '角色设计', '未写.md'), '---\nid: none\nname: 未写\n---\n正文', 'utf-8')
    await writeFile(join(cwd, '设计', '角色设计', '坏卡.md'), '---\ngender: [\n---\n', 'utf-8')
    await mkdir(join(cwd, '资料库'), { recursive: true })
    await writeFile(join(cwd, '资料库', '笔记.md'), '---\ngender: 女\n---\n不在角色设计域', 'utf-8')

    const tree = await readTree(cwd)
    const roleDir = tree.find(n => n.name === '设计')!.children!.find(n => n.name === '角色设计')!
    const byName = (name: string) => roleDir.children!.find(n => n.name === name)
    expect(byName('男角.md')?.gender).toBe('男')
    expect(byName('子目录')?.children!.find(n => n.name === '女角.md')?.gender).toBe('女')
    expect(byName('未写.md')?.gender).toBeUndefined()
    expect(byName('坏卡.md')?.gender).toBeUndefined()
    const notes = tree.find(n => n.name === '资料库')!.children!.find(n => n.name === '笔记.md')
    expect(notes?.gender).toBeUndefined()

    // 字数缓存的命中路径同样保留性别（同一 mtime 不重读也能出标记）
    const again = await readTree(cwd)
    const againDir = again.find(n => n.name === '设计')!.children!.find(n => n.name === '角色设计')!
    expect(againDir.children!.find(n => n.name === '男角.md')?.gender).toBe('男')
  })

  it('.inkmind 目录被过滤不展示', async () => {
    await mkdir(join(cwd, '.inkmind'), { recursive: true })
    await writeFile(join(cwd, '.inkmind', 'status.json'), '{}', 'utf-8')
    await writeFile(join(cwd, '可见文件.md'), '内容', 'utf-8')

    const tree = await readTree(cwd)
    const names = tree.map(n => n.name)
    expect(names).toContain('可见文件.md')
    expect(names).not.toContain('.inkmind')
  })

  it('目录优先排序，目录间按名称排序', async () => {
    await mkdir(join(cwd, 'zzz'), { recursive: true })
    await mkdir(join(cwd, 'aaa'), { recursive: true })
    await writeFile(join(cwd, 'mid.txt'), '内容', 'utf-8')

    const tree = await readTree(cwd)
    // 目录优先
    expect(tree[0].type).toBe('directory')
    // 目录间按名称排序
    const dirs = tree.filter(n => n.type === 'directory').map(n => n.name)
    expect(dirs).toEqual(['aaa', 'zzz'])
  })

  it('目录按产出顺序排列：预设目录 → 自建目录 → 资料库 → 文件', async () => {
    // 乱序创建：磁盘 readdir 序与产出顺序相反，验证排序由作品类型与目录顺序驱动
    for (const dir of ['资料库', '自定义', '伏笔', '正文', 'aaa', '设计', '总纲']) {
      await mkdir(join(cwd, dir), { recursive: true })
    }
    await writeFile(join(cwd, '根笔记.md'), '内容', 'utf-8')
    const tree = await readTree(cwd, { projectKind: 'novel' })
    const names = tree.map(n => n.name)
    // 小说：设计 → 总纲 → 正文 → 伏笔 → 自建目录（自然序）→ 资料库 → 文件
    expect(names.slice(0, 4)).toEqual(['设计', '总纲', '正文', '伏笔'])
    expect(new Set(names.slice(4, 6))).toEqual(new Set(['aaa', '自定义']))
    expect(names[6]).toBe('资料库')
    expect(names[7]).toBe('根笔记.md')
  })

  it('剧本项目按剧本产出顺序排列（集纲在资料库前，自定义目录也在资料库前）', async () => {
    for (const dir of ['资料库', '自定义', '伏笔', '剧本', '正文', '集纲', '设计', '总纲']) {
      await mkdir(join(cwd, dir), { recursive: true })
    }
    await writeFile(join(cwd, '剧本', '0001-夜雨.script'), '〔集〕第1集 夜雨\n', 'utf-8')
    await writeFile(join(cwd, '根笔记.md'), '内容', 'utf-8')
    const tree = await readTree(cwd, { projectKind: 'screenplay' })
    const names = tree.map(n => n.name)
    // 剧本：设计 → 总纲 → 集纲 → 剧本 → 伏笔 → 自定义目录 → 资料库 → 文件；旧 正文 目录按自定义目录自然序
    expect(names.slice(0, 5)).toEqual(['设计', '总纲', '集纲', '剧本', '伏笔'])
    expect(names[names.length - 1]).toBe('根笔记.md')
    expect(names[names.length - 2]).toBe('资料库')
    expect(names.indexOf('正文')).toBeLessThan(names.indexOf('资料库'))
    expect(names.indexOf('正文')).toBeGreaterThanOrEqual(5)
  })

  it('子目录产出顺序：设计按预设序，规范/自定义目录自然序，资料库最后', async () => {
    await mkdir(join(cwd, '设计', '发版介绍'), { recursive: true })
    await mkdir(join(cwd, '设计', '自定义'), { recursive: true })
    await mkdir(join(cwd, '设计', '资料库'), { recursive: true })
    await mkdir(join(cwd, '设计', '世界观'), { recursive: true })
    await mkdir(join(cwd, '设计', '角色设计'), { recursive: true })
    const tree = await readTree(cwd, { projectKind: 'novel' })
    const design = tree.find(n => n.name === '设计')!
    expect(design.children!.map(n => n.name)).toEqual(['世界观', '角色设计', '发版介绍', '自定义', '资料库'])
  })

  it('章节文件按中文数字数值排序（第十二章排在第三章后）', async () => {
    await mkdir(join(cwd, '正文'), { recursive: true })
    for (const name of ['第十二章.txt', '第一章.txt', '第三章.txt', '第二章.txt', '第十章.txt']) {
      await writeFile(join(cwd, '正文', name), '内容', 'utf-8')
    }

    const tree = await readTree(cwd)
    const names = tree.find(n => n.name === '正文')!.children!.map(n => n.name)
    expect(names).toEqual(['第一章.txt', '第二章.txt', '第三章.txt', '第十章.txt', '第十二章.txt'])
  })

  it('子目录递归读取', async () => {
    await mkdir(join(cwd, '设计', '世界观', '地理'), { recursive: true })
    await writeFile(join(cwd, '设计', '世界观', '地理', 'map.md'), '地图', 'utf-8')

    const tree = await readTree(cwd)
    const design = tree.find(n => n.name === '设计')
    expect(design).toBeTruthy()
    const worldview = design!.children!.find(n => n.name === '世界观')
    expect(worldview).toBeTruthy()
    const geography = worldview!.children!.find(n => n.name === '地理')
    expect(geography).toBeTruthy()
    expect(geography!.children!.map(n => n.name)).toContain('map.md')
  })

  it('目录节点不带 leaf 字段（真实树无叶目录语义）', async () => {
    await mkdir(join(cwd, '设计', '角色设计', '自定义'), { recursive: true })
    await writeFile(join(cwd, '设计', '角色设计', '自定义', 'file.md'), 'test', 'utf-8')

    const tree = await readTree(cwd)
    const design = tree.find(n => n.name === '设计')
    const charDesign = design!.children!.find(n => n.name === '角色设计')
    const custom = charDesign!.children!.find(n => n.name === '自定义')
    expect(custom!.type).toBe('directory')
    expect('leaf' in custom!).toBe(false)
  })

  it('文件节点带 text 标记：文本为 true、二进制为 false', async () => {
    await writeFile(join(cwd, 'note.md'), '文本', 'utf-8')
    await writeFile(join(cwd, 'cover.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]))
    await writeFile(join(cwd, 'LICENSE'), '无扩展名按文本处理', 'utf-8')

    const tree = await readTree(cwd)
    const byName = new Map(tree.map(n => [n.name, n]))
    expect(byName.get('note.md')!.text).toBe(true)
    expect(byName.get('cover.png')!.text).toBe(false)
    expect(byName.get('LICENSE')!.text).toBe(true)
  })

  it('文件节点 fileType 徽章：.txt→txt、.md→markdown、.json→json，其余不设', async () => {
    await writeFile(join(cwd, '第一章.txt'), '正文', 'utf-8')
    await writeFile(join(cwd, '第二章.TXT'), '正文', 'utf-8')
    await writeFile(join(cwd, 'note.md'), '文档', 'utf-8')
    await writeFile(join(cwd, 'data.json'), '{}', 'utf-8')
    await writeFile(join(cwd, 'rows.csv'), 'a,b', 'utf-8')
    evictWordCountCache(cwd)

    const tree = await readTree(cwd)
    const byName = new Map(tree.map(n => [n.name, n]))
    expect(byName.get('第一章.txt')!.fileType).toBe('txt')
    // 大小写归一：Windows 上 .TXT 与编辑模式（editorFileModeOf 已 lowercase）同口径出徽章
    expect(byName.get('第二章.TXT')!.fileType).toBe('txt')
    expect(byName.get('note.md')!.fileType).toBe('markdown')
    expect(byName.get('data.json')!.fileType).toBe('json')
    expect(byName.get('rows.csv')!.fileType).toBeUndefined()
  })

  it('skipWordCount 跳过字数统计且不读取文件内容', async () => {
    await writeFile(join(cwd, 'test.md'), 'hello world', 'utf-8')
    evictWordCountCache(cwd)

    const tree = await readTree(cwd, { skipWordCount: true })
    const file = tree.find(n => n.name === 'test.md')!
    expect(file.wordCount).toBeUndefined()
    expect(readFileCalls.count).toBe(0)
  })

  it('超过读取上限的文本文件不整份读入统计字数（避免主进程大内存与停顿）', async () => {
    const huge = Buffer.alloc(C().limits.readMaxBytes + 1, 0x61)
    await writeFile(join(cwd, 'huge.md'), huge)
    evictWordCountCache(cwd)
    const tree = await readTree(cwd)
    expect(tree.find(n => n.name === 'huge.md')!.wordCount).toBeUndefined()
    expect(readFileCalls.count).toBe(0)
  })

  it('字数统计缓存命中时不重复读取文件', async () => {
    await mkdir(join(cwd, '设计'), { recursive: true })
    await writeFile(join(cwd, '设计', 'test.md'), 'hello world', 'utf-8')
    evictWordCountCache(cwd)

    // 第一次读取：计算字数并建立缓存
    const tree1 = await readTree(cwd)
    const file1 = tree1.find(n => n.name === '设计')!.children!.find(n => n.name === 'test.md')!
    expect(file1.wordCount).toBe(2)
    expect(readFileCalls.count).toBe(1)

    // 第二次读取：缓存命中，文件内容不再被读取
    const tree2 = await readTree(cwd)
    const file2 = tree2.find(n => n.name === '设计')!.children!.find(n => n.name === 'test.md')!
    expect(file2.wordCount).toBe(2)
    expect(readFileCalls.count).toBe(1)
  })

  it('evictWordCountCache 清空缓存后重新读取文件', async () => {
    await mkdir(join(cwd, '设计'), { recursive: true })
    await writeFile(join(cwd, '设计', 'test.md'), 'hello world', 'utf-8')
    evictWordCountCache(cwd)

    await readTree(cwd)
    expect(readFileCalls.count).toBe(1)

    // 清空缓存后即使文件内容未变化也必须重新读取
    evictWordCountCache(cwd)
    const tree = await readTree(cwd)
    const file = tree.find(n => n.name === '设计')!.children!.find(n => n.name === 'test.md')!
    expect(file.wordCount).toBe(2)
    expect(readFileCalls.count).toBe(2)
  })
})

describe('readFile', () => {
  it('正常读取文件内容', async () => {
    await writeFile(join(cwd, 'test.md'), '内容', 'utf-8')
    const content = await readFile(cwd, 'test.md')
    expect(content).toBe('内容')
  })

  it('路径越界时抛出错误', async () => {
    await expect(readFile(cwd, '../escape.md')).rejects.toThrow('路径越界')
  })

  it('非文本文件名拒绝预览', async () => {
    await writeFile(join(cwd, 'cover.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]))
    await expect(readFile(cwd, 'cover.png')).rejects.toThrow('仅支持文本文件格式的预览')
  })

  it('文件不存在时归一为中文错误（保留 ENOENT code）', async () => {
    await expect(readFile(cwd, 'missing.md')).rejects.toThrow('文件不存在或已被移动')
    await expect(readFile(cwd, 'missing.md')).rejects.toMatchObject({ code: 'ENOENT' })
  })
})

describe('writeFile', () => {
  it('正常写入文件内容', async () => {
    await writeFileOp(cwd, 'out.md', '新内容')
    const content = await readFile(cwd, 'out.md')
    expect(content).toBe('新内容')
  })

  it('新建章纲与其它卷同名标题：中文拒绝且不创建目标文件', async () => {
    const existing = `${C().dirNames.chapterOutline}/第一卷/0001-起风.md`
    const target = `${C().dirNames.chapterOutline}/第二卷/0012-第十二章 起风.tl`
    await mkdir(join(cwd, C().dirNames.chapterOutline, '第一卷'), { recursive: true })
    await writeFile(join(cwd, existing), '既有章纲', 'utf-8')

    await expect(writeFileOp(cwd, target, '新章纲')).rejects.toThrow('章节标题「起风」已存在')
    expect(existsSync(join(cwd, target))).toBe(false)
    expect(await readFile(cwd, existing)).toBe('既有章纲')
  })

  it('同文件自身保存不触发标题重复', async () => {
    const path = `${C().dirNames.chapterOutline}/0001-起风.md`
    await mkdir(join(cwd, C().dirNames.chapterOutline), { recursive: true })
    await writeFile(join(cwd, path), '旧内容', 'utf-8')
    await writeFileOp(cwd, path, '新内容')
    expect(await readFile(cwd, path)).toBe('新内容')
  })

  it('目标目录不存在时自动创建', async () => {
    await writeFileOp(cwd, 'sub/deep/file.md', '深层')
    const content = await readFile(cwd, 'sub/deep/file.md')
    expect(content).toBe('深层')
  })

  it('路径越界时抛出错误', async () => {
    await expect(writeFileOp(cwd, '../escape.md', '内容')).rejects.toThrow('路径越界')
  })

  it('锁定文件写入被拒绝', async () => {
    // 锁定态经 cwd/.inkmind/status.json（真实 StatusStore）生效：写保护属安全关键行为
    await mkdir(join(cwd, '.inkmind'), { recursive: true })
    await writeFile(join(cwd, '.inkmind', 'status.json'), JSON.stringify({
      schemaVersion: 3,
      files: { '正文/ch1.txt': { status: 'locked', updatedAt: new Date().toISOString() } },
    }), 'utf-8')
    await mkdir(join(cwd, '正文'), { recursive: true })
    await writeFile(join(cwd, '正文', 'ch1.txt'), '原内容', 'utf-8')

    await expect(writeFileOp(cwd, '正文/ch1.txt', '新内容')).rejects.toThrow('该文件已锁定')
    // 写保护生效：磁盘内容保持原样
    const content = await readFile(cwd, '正文/ch1.txt')
    expect(content).toBe('原内容')
  })

  it('等锁期间被锁定：写锁内复核同样拒绝（检查与落盘之间不写锁定文件）', async () => {
    await writeFile(join(cwd, 'race.md'), '原内容', 'utf-8')
    let loads = 0
    const spy = vi.spyOn(StatusStore, 'loadForRead').mockImplementation(async () => {
      loads += 1
      // 第一次（锁外预检）未锁定，第二次（写锁内）已被用户锁定
      const locked = loads > 1
      return {
        lockSourceOf: () => locked ? 'self' : null,
        isLocked: () => locked,
        hasLockedUnder: () => locked,
      } as unknown as Awaited<ReturnType<typeof StatusStore.load>>
    })
    try {
      await expect(writeFileOp(cwd, 'race.md', '新内容')).rejects.toThrow('该文件已锁定')
      expect(loads).toBeGreaterThanOrEqual(2)
      expect(await readFile(cwd, 'race.md')).toBe('原内容')
    } finally {
      spy.mockRestore()
    }
  })

  it('非规范路径（反斜杠/./ 前缀）不能绕过锁定检查', async () => {
    await mkdir(join(cwd, '.inkmind'), { recursive: true })
    await writeFile(join(cwd, '.inkmind', 'status.json'), JSON.stringify({
      schemaVersion: 3,
      files: { '正文/ch1.txt': { status: 'locked', updatedAt: new Date().toISOString() } },
    }), 'utf-8')
    await mkdir(join(cwd, '正文'), { recursive: true })
    await writeFile(join(cwd, '正文', 'ch1.txt'), '原内容', 'utf-8')

    // 锁定键为归一化 POSIX 相对路径：反斜杠分隔与 './' 前缀均不得绕过写保护。
    // Windows 专属语义：normalize 仅在 win32 将 '\' 视为分隔符；POSIX 上 '正文\ch1.txt'
    // 归一化后为含反斜杠的另一文件名（不命中锁定键、也不改动被锁文件），本断言不成立
    if (process.platform === 'win32') {
      await expect(writeFileOp(cwd, '正文\\ch1.txt', '新内容')).rejects.toThrow('该文件已锁定')
    }
    await expect(writeFileOp(cwd, './正文/ch1.txt', '新内容')).rejects.toThrow('该文件已锁定')
    const content = await readFile(cwd, '正文/ch1.txt')
    expect(content).toBe('原内容')
  })

  it('目录锁定：后代写入拒绝，且禁止新建、删除与移动', async () => {
    await mkdir(join(cwd, '.inkmind'), { recursive: true })
    await mkdir(join(cwd, '设计', '世界观'), { recursive: true })
    await writeFile(join(cwd, '设计', '世界观', '规则.md'), '原内容', 'utf-8')
    await writeFile(join(cwd, '.inkmind', 'status.json'), JSON.stringify({
      schemaVersion: 3,
      files: {},
      directories: { '设计': { status: 'locked', updatedAt: new Date().toISOString() } },
    }), 'utf-8')

    await expect(writeFileOp(cwd, '设计/世界观/规则.md', '新内容')).rejects.toThrow('所在目录已锁定')
    await expect(createEntry(cwd, '设计/世界观', '新规则.md', 'file')).rejects.toThrow('所在目录已锁定，禁止新建')
    await expect(deleteEntry(cwd, '设计/世界观/规则.md')).rejects.toThrow('所在目录已锁定，禁止删除')
    await expect(renameEntry(cwd, '设计/世界观/规则.md', '改名.md')).rejects.toThrow('所在目录已锁定')
    await expect(moveEntry(cwd, '设计/世界观/规则.md', '资料库')).rejects.toThrow('所在目录已锁定')
    // 目录整体删除同样被锁定条目阻止
    await expect(deleteEntry(cwd, '设计')).rejects.toThrow('已锁定')
    expect(await readFile(cwd, '设计/世界观/规则.md')).toBe('原内容')
  })

  it('目录内含锁定文件时禁止整体删除/移动（避免一次目录操作带走受保护内容）', async () => {
    await mkdir(join(cwd, '.inkmind'), { recursive: true })
    await mkdir(join(cwd, '设计', '世界观'), { recursive: true })
    await writeFile(join(cwd, '设计', '世界观', '规则.md'), '原内容', 'utf-8')
    await writeFile(join(cwd, '.inkmind', 'status.json'), JSON.stringify({
      schemaVersion: 3,
      files: { '设计/世界观/规则.md': { status: 'locked', updatedAt: new Date().toISOString() } },
      directories: {},
    }), 'utf-8')
    await mkdir(join(cwd, '归档'), { recursive: true })

    await expect(deleteEntry(cwd, '设计')).rejects.toThrow('目录内含已锁定条目')
    await expect(moveEntry(cwd, '设计', '归档')).rejects.toThrow('目录内含已锁定条目')
    expect(await readFile(cwd, '设计/世界观/规则.md')).toBe('原内容')
  })

  it('目录锁定：向锁定目录粘贴被拒绝（复制源本身不受影响）', async () => {
    await mkdir(join(cwd, '.inkmind'), { recursive: true })
    await mkdir(join(cwd, '资料库'), { recursive: true })
    await mkdir(join(cwd, '设计'), { recursive: true })
    await writeFile(join(cwd, '资料库', '素材.md'), '素材', 'utf-8')
    await writeFile(join(cwd, '.inkmind', 'status.json'), JSON.stringify({
      schemaVersion: 3,
      files: {},
      directories: { '设计': { status: 'locked', updatedAt: new Date().toISOString() } },
    }), 'utf-8')

    await expect(copyEntry(cwd, '资料库/素材.md', '设计')).rejects.toThrow('目标目录已锁定')
  })
})

/**
 * 写前比较并交换（CAS）：自动保存的防抖窗口里，外部工具改了同一文件时，
 * 旧缓冲不得把外部的新内容写回去（写前比较不一致 → 拒写，磁盘保留外部版本）。
 */
describe('writeFile · 写前比较并交换（CAS）', () => {
  it('基准与磁盘一致 → 正常写入', async () => {
    await writeFileOp(cwd, 'cas.md', '原内容')
    await expect(writeFileOp(cwd, 'cas.md', '新内容', '原内容')).resolves.toBeUndefined()
    expect(await readFile(cwd, 'cas.md')).toBe('新内容')
  })

  it('基准与磁盘不一致（外部已改）→ 拒写，磁盘保留外部版本', async () => {
    await writeFileOp(cwd, 'cas.md', '原内容')
    await writeFileOp(cwd, 'cas.md', '外部工具改的内容')
    await expect(writeFileOp(cwd, 'cas.md', '旧缓冲', '原内容')).rejects.toThrow(C().uiMessages.writeConflictDetected)
    expect(await readFile(cwd, 'cas.md')).toBe('外部工具改的内容')
  })

  it('不带基准 → 不做比较（磁盘内容未知时不阻塞写入）', async () => {
    await expect(writeFileOp(cwd, 'unknown.md', '内容')).resolves.toBeUndefined()
    expect(await readFile(cwd, 'unknown.md')).toBe('内容')
  })

  it('磁盘文件不存在 + 基准为空串 → 拒写（空文件与「被删除」不是同一事实）', async () => {
    await expect(writeFileOp(cwd, 'fresh.md', '内容', '')).rejects.toThrow(C().uiMessages.writeConflictDetected)
    expect(existsSync(join(cwd, 'fresh.md'))).toBe(false)
  })

  it('显式 expectMissing：目标不存在才创建，已存在（哪怕是空文件）即拒写', async () => {
    await expect(writeFileOp(cwd, 'fresh.md', '内容', { expectMissing: true })).resolves.toBeUndefined()
    expect(await readFile(cwd, 'fresh.md')).toBe('内容')
    await expect(writeFileOp(cwd, 'fresh.md', '覆盖', { expectMissing: true }))
      .rejects.toThrow(C().uiMessages.writeConflictDetected)
    expect(await readFile(cwd, 'fresh.md')).toBe('内容')
  })

  it('磁盘文件不存在 + 基准非空 → 拒写（文件已被删，不得凭空重建）', async () => {
    await expect(writeFileOp(cwd, 'gone.md', '内容', '曾经的内容')).rejects.toThrow(C().uiMessages.writeConflictDetected)
    expect(existsSync(join(cwd, 'gone.md'))).toBe(false)
  })

  it('比较时读盘失败（IO 故障）→ fail-closed 拒写（读不到就不写，不当作「已变更」）', async () => {
    // 读失败与「内容不一致」是两回事：前者不得伪装成冲突，也不得放行写入
    readFileCalls.failPath = 'io-denied.md'
    try {
      await expect(writeFileOp(cwd, 'io-denied.md', '内容', '基准')).rejects.toThrow(
        C().uiMessages.entryOpErrors.EACCES,
      )
    } finally {
      readFileCalls.failPath = null
    }
    expect(existsSync(join(cwd, 'io-denied.md'))).toBe(false)
  })
})

describe('createEntry', () => {
  it('名称原样落盘：任意扩展名不做收敛', async () => {
    await mkdir(join(cwd, '正文'), { recursive: true })
    await createEntry(cwd, '正文', '新章节.docx', 'file')
    expect(existsSync(join(cwd, '正文', '新章节.docx'))).toBe(true)
  })

  it('无扩展名文件原样落盘', async () => {
    await mkdir(join(cwd, '资料库'), { recursive: true })
    await createEntry(cwd, '资料库', 'LICENSE', 'file')
    expect(existsSync(join(cwd, '资料库', 'LICENSE'))).toBe(true)
  })

  it('根级别（parentPath 为空）可创建', async () => {
    await createEntry(cwd, '', '顶层笔记.md', 'file')
    expect(existsSync(join(cwd, '顶层笔记.md'))).toBe(true)
  })

  it('根级别（parentPath 为 .）可创建目录', async () => {
    await createEntry(cwd, '.', '顶层目录', 'directory')
    expect(existsSync(join(cwd, '顶层目录'))).toBe(true)
  })

  it('根级别（parentPath 为 /）可创建', async () => {
    await createEntry(cwd, '/', '另一笔记.md', 'file')
    expect(existsSync(join(cwd, '另一笔记.md'))).toBe(true)
  })

  it('新建目录（清单预设名）', async () => {
    await mkdir(join(cwd, '设计'), { recursive: true })
    await createEntry(cwd, '设计', '角色设计', 'directory')
    expect(existsSync(join(cwd, '设计', '角色设计'))).toBe(true)
  })

  it('创建目录不写入任何种子文件（清单仅作预设建议）', async () => {
    await mkdir(join(cwd, '设计'), { recursive: true })
    await createEntry(cwd, '设计', '角色设计', 'directory')
    const dir = join(cwd, '设计', '角色设计')
    expect(existsSync(dir)).toBe(true)
    expect(existsSync(join(dir, '00-角色关系.md'))).toBe(false)
  })

  it('新建目录允许自定义名称', async () => {
    await mkdir(join(cwd, '设计'), { recursive: true })
    await createEntry(cwd, '设计', '随便命名', 'directory')
    expect(existsSync(join(cwd, '设计', '随便命名'))).toBe(true)
  })

  it('叶目录语义已删除：清单叶目录下可新建子目录', async () => {
    await mkdir(join(cwd, '设计', '角色设计', '自定义'), { recursive: true })
    await createEntry(cwd, '设计/角色设计/自定义', '子目录', 'directory')
    expect(existsSync(join(cwd, '设计', '角色设计', '自定义', '子目录'))).toBe(true)
  })

  it('新建文件不受目录清单限制', async () => {
    await mkdir(join(cwd, '设计'), { recursive: true })
    await createEntry(cwd, '设计', '任意名称.md', 'file')
    expect(existsSync(join(cwd, '设计', '任意名称.md'))).toBe(true)
  })

  it('同名文件已存在时抛出错误', async () => {
    await mkdir(join(cwd, '正文'), { recursive: true })
    await createEntry(cwd, '正文', 'dup.txt', 'file')
    await expect(createEntry(cwd, '正文', 'dup.txt', 'file')).rejects.toThrow('已存在')
  })

  it('新建章纲与其它卷标题同名：拒绝且磁盘零新增', async () => {
    const existing = `${C().dirNames.chapterOutline}/第一卷/0001-同名.md`
    await mkdir(join(cwd, C().dirNames.chapterOutline, '第一卷'), { recursive: true })
    await mkdir(join(cwd, C().dirNames.chapterOutline, '第二卷'), { recursive: true })
    await writeFile(join(cwd, existing), '既有章纲', 'utf-8')

    await expect(createEntry(cwd, `${C().dirNames.chapterOutline}/第二卷`, '0012-第十二章 同名.tl', 'file'))
      .rejects.toThrow('章节标题「同名」已存在')
    expect(existsSync(join(cwd, C().dirNames.chapterOutline, '第二卷', '0012-第十二章 同名.tl'))).toBe(false)
    expect(await readFile(cwd, existing)).toBe('既有章纲')
  })

  it('并发新建同名章纲只放行一个，另一个在落盘前拒绝', async () => {
    await mkdir(join(cwd, C().dirNames.chapterOutline), { recursive: true })
    const results = await Promise.allSettled([
      createEntry(cwd, C().dirNames.chapterOutline, '0001-同名.md', 'file'),
      createEntry(cwd, C().dirNames.chapterOutline, '0002-第二章 同名.mind', 'file'),
    ])
    expect(results.filter(item => item.status === 'fulfilled')).toHaveLength(1)
    expect(results.filter(item => item.status === 'rejected')).toHaveLength(1)
    const files = await readdir(join(cwd, C().dirNames.chapterOutline))
    expect(files).toHaveLength(1)
  })

  it('parentPath 含 .. 段时被条目路径守卫拒绝', async () => {
    // assertValidEntryPath 先于 assertInsideCwd 拒绝含 '..' 段路径，文案为「路径无效」
    await expect(createEntry(cwd, '../escape', 'file', 'file')).rejects.toThrow('路径无效')
  })

  it('.inkmind 路径被结构拒绝', async () => {
    await expect(createEntry(cwd, '.inkmind', 'hack.json', 'file')).rejects.toThrow('.inkmind')
    await expect(createEntry(cwd, '', '.inkmind', 'directory')).rejects.toThrow('.inkmind')
  })

  it('父目录不存在时抛出错误', async () => {
    await expect(createEntry(cwd, '不存在', 'a.md', 'file')).rejects.toThrow('父目录不存在')
  })

  it('名称含非法字符时抛出错误', async () => {
    await expect(createEntry(cwd, '', 'a<b>.md', 'file')).rejects.toThrow('不支持的字符')
    await expect(createEntry(cwd, '', '../escape', 'file')).rejects.toThrow('路径分隔符')
  })
})

describe('renameEntry', () => {
  it('正常重命名文件并返回最终名称', async () => {
    await mkdir(join(cwd, '正文'), { recursive: true })
    await writeFile(join(cwd, '正文', 'old.txt'), '内容', 'utf-8')
    const result = await renameEntry(cwd, '正文/old.txt', 'new.txt')
    expect(result).toEqual({ finalName: 'new.txt' })
    expect(existsSync(join(cwd, '正文', 'old.txt'))).toBe(false)
    expect(existsSync(join(cwd, '正文', 'new.txt'))).toBe(true)
  })

  it('目标路径已存在时抛出错误', async () => {
    await mkdir(join(cwd, '设计'), { recursive: true })
    await writeFile(join(cwd, '设计', 'a.md'), '1', 'utf-8')
    await writeFile(join(cwd, '设计', 'b.md'), '2', 'utf-8')
    await expect(renameEntry(cwd, '设计/a.md', 'b.md')).rejects.toThrow('已存在')
  })

  it('章纲改名为其它卷同名标题：拒绝且旧文件与内容不变', async () => {
    const oldPath = `${C().dirNames.chapterOutline}/第一卷/0001-旧名.md`
    const existing = `${C().dirNames.chapterOutline}/第二卷/0009-第九章 同名.tl`
    await mkdir(join(cwd, C().dirNames.chapterOutline, '第一卷'), { recursive: true })
    await mkdir(join(cwd, C().dirNames.chapterOutline, '第二卷'), { recursive: true })
    await writeFile(join(cwd, oldPath), '待改名内容', 'utf-8')
    await writeFile(join(cwd, existing), '既有内容', 'utf-8')

    await expect(renameEntry(cwd, oldPath, '0012-第十二章 同名.mind')).rejects.toThrow('章节标题「同名」已存在')
    expect(await readFile(cwd, oldPath)).toBe('待改名内容')
    expect(await readFile(cwd, existing)).toBe('既有内容')
    expect(existsSync(join(cwd, C().dirNames.chapterOutline, '第一卷', '0012-第十二章 同名.mind'))).toBe(false)
  })

  it('章纲只改章号、标题不变：自身改名放行', async () => {
    const oldPath = `${C().dirNames.chapterOutline}/0001-同名.md`
    await mkdir(join(cwd, C().dirNames.chapterOutline), { recursive: true })
    await writeFile(join(cwd, oldPath), '内容', 'utf-8')
    await renameEntry(cwd, oldPath, '0002-同名.mind')
    expect(await readFile(cwd, `${C().dirNames.chapterOutline}/0002-同名.mind`)).toBe('内容')
    expect(existsSync(join(cwd, oldPath))).toBe(false)
  })

  it('顶层目录可重命名（虚拟顶层约束已删除）', async () => {
    await mkdir(join(cwd, '设计'), { recursive: true })
    const { finalName } = await renameEntry(cwd, '设计', '新设计')
    expect(finalName).toBe('新设计')
    expect(existsSync(join(cwd, '新设计'))).toBe(true)
  })

  it('受控/预设目录可重命名（清单约束已删除）', async () => {
    await mkdir(join(cwd, '设计', '角色设计'), { recursive: true })
    const { finalName } = await renameEntry(cwd, '设计/角色设计', '新名称')
    expect(finalName).toBe('新名称')
    expect(existsSync(join(cwd, '设计', '新名称'))).toBe(true)
  })

  it('名称原样落盘：不做扩展名收敛', async () => {
    await mkdir(join(cwd, '正文'), { recursive: true })
    await writeFile(join(cwd, '正文', 'old.txt'), '内容', 'utf-8')
    const { finalName } = await renameEntry(cwd, '正文/old.txt', 'new')
    expect(finalName).toBe('new')
    expect(existsSync(join(cwd, '正文', 'new'))).toBe(true)
    expect(existsSync(join(cwd, '正文', 'old.txt'))).toBe(false)
  })

  it('重命名为 .inkmind 被结构拒绝', async () => {
    await mkdir(join(cwd, '设计'), { recursive: true })
    await expect(renameEntry(cwd, '设计', '.inkmind')).rejects.toThrow('.inkmind')
  })

  it('源路径不存在时归一为中文错误', async () => {
    await expect(renameEntry(cwd, 'missing.md', 'new.md')).rejects.toThrow('路径不存在或不可访问')
  })

  it('TOCTOU：源条目在预检与 lstat 之间消失时归一为中文错误', async () => {
    await mkdir(join(cwd, '正文'), { recursive: true })
    await writeFile(join(cwd, '正文', 'old.txt'), '内容', 'utf-8')
    lstatCalls.failPath = 'old.txt'
    await expect(renameEntry(cwd, '正文/old.txt', 'new.txt')).rejects.toThrow('路径不存在或不可访问')
  })

  it('放行内嵌 .. 的合法文件名（契约 1：与渲染层放行策略对齐）', async () => {
    // validateEntryName 仅拒绝纯 '..' 与路径分隔符：「第1..2章合并.md」这类内嵌 '..' 的合法名称应放行
    await mkdir(join(cwd, '设计'), { recursive: true })
    await writeFile(join(cwd, '设计', 'a.md'), '1', 'utf-8')
    await renameEntry(cwd, '设计/a.md', '第1..2章合并.md')
    expect(existsSync(join(cwd, '设计', '第1..2章合并.md'))).toBe(true)
  })
})

describe('deleteEntry', () => {
  it('正常删除文件', async () => {
    await mkdir(join(cwd, '正文'), { recursive: true })
    await writeFile(join(cwd, '正文', 'del.txt'), '内容', 'utf-8')
    await deleteEntry(cwd, '正文/del.txt')
    expect(existsSync(join(cwd, '正文', 'del.txt'))).toBe(false)
  })

  it('递归删除子目录', async () => {
    await mkdir(join(cwd, '设计', '子目录'), { recursive: true })
    await writeFile(join(cwd, '设计', '子目录', 'file.md'), '内容', 'utf-8')
    await deleteEntry(cwd, '设计/子目录')
    expect(existsSync(join(cwd, '设计', '子目录'))).toBe(false)
  })

  it('顶层目录可删除（虚拟顶层约束已删除）', async () => {
    await mkdir(join(cwd, '设计'), { recursive: true })
    await deleteEntry(cwd, '设计')
    expect(existsSync(join(cwd, '设计'))).toBe(false)
  })

  it('.inkmind 路径被结构拒绝', async () => {
    await mkdir(join(cwd, '.inkmind'), { recursive: true })
    await expect(deleteEntry(cwd, '.inkmind')).rejects.toThrow('.inkmind')
    expect(existsSync(join(cwd, '.inkmind'))).toBe(true)
  })

  it('不存在的条目返回明确错误而非静默成功', async () => {
    await expect(deleteEntry(cwd, '正文/missing.txt')).rejects.toThrow('路径不存在或不可访问')
  })

  it('TOCTOU：条目在预检与 lstat 之间消失时归一为中文错误', async () => {
    await mkdir(join(cwd, '正文'), { recursive: true })
    await writeFile(join(cwd, '正文', 'del.txt'), '内容', 'utf-8')
    lstatCalls.failPath = 'del.txt'
    await expect(deleteEntry(cwd, '正文/del.txt')).rejects.toThrow('路径不存在或不可访问')
  })
})

describe('moveEntry', () => {
  it('正常移动文件到新目录', async () => {
    await mkdir(join(cwd, '源'), { recursive: true })
    await mkdir(join(cwd, '目标'), { recursive: true })
    await writeFile(join(cwd, '源', 'file.md'), '内容', 'utf-8')
    await moveEntry(cwd, '源/file.md', '目标')
    expect(existsSync(join(cwd, '源', 'file.md'))).toBe(false)
    expect(existsSync(join(cwd, '目标', 'file.md'))).toBe(true)
  })

  it('移动到工作空间根（destDirPath 为空）', async () => {
    await mkdir(join(cwd, '源'), { recursive: true })
    await writeFile(join(cwd, '源', 'file.md'), '内容', 'utf-8')
    await moveEntry(cwd, '源/file.md', '')
    expect(existsSync(join(cwd, '源', 'file.md'))).toBe(false)
    expect(existsSync(join(cwd, 'file.md'))).toBe(true)
  })

  it('移动到工作空间根（destDirPath 为 .）', async () => {
    await mkdir(join(cwd, '源'), { recursive: true })
    await writeFile(join(cwd, '源', 'file.md'), '内容', 'utf-8')
    await moveEntry(cwd, '源/file.md', '.')
    expect(existsSync(join(cwd, 'file.md'))).toBe(true)
  })

  it('顶层目录可移动（虚拟顶层约束已删除）', async () => {
    await mkdir(join(cwd, '设计'), { recursive: true })
    await mkdir(join(cwd, '资料库'), { recursive: true })
    await moveEntry(cwd, '设计', '资料库')
    expect(existsSync(join(cwd, '设计'))).toBe(false)
    expect(existsSync(join(cwd, '资料库', '设计'))).toBe(true)
  })

  it('受控/预设目录可移动（清单约束已删除）', async () => {
    await mkdir(join(cwd, '设计', '角色设计'), { recursive: true })
    await mkdir(join(cwd, '资料库'), { recursive: true })
    await moveEntry(cwd, '设计/角色设计', '资料库')
    expect(existsSync(join(cwd, '资料库', '角色设计'))).toBe(true)
  })

  it('不能将目录移动到自身或其子目录内', async () => {
    await mkdir(join(cwd, '设计', 'testdir'), { recursive: true })
    await expect(moveEntry(cwd, '设计/testdir', '设计/testdir')).rejects.toThrow('不能将目录移动到自身或其子目录内')
  })

  it('目标路径已存在同名文件时抛出错误', async () => {
    await mkdir(join(cwd, '源'), { recursive: true })
    await mkdir(join(cwd, '目标'), { recursive: true })
    await writeFile(join(cwd, '源', 'file.md'), '内容1', 'utf-8')
    await writeFile(join(cwd, '目标', 'file.md'), '内容2', 'utf-8')
    await expect(moveEntry(cwd, '源/file.md', '目标')).rejects.toThrow('目标路径已存在同名文件/目录')
  })

  it('目标目录不存在时抛出错误', async () => {
    await mkdir(join(cwd, '源'), { recursive: true })
    await writeFile(join(cwd, '源', 'file.md'), '内容', 'utf-8')
    await expect(moveEntry(cwd, '源/file.md', '不存在')).rejects.toThrow('目标目录不存在')
  })

  it('路径越界时抛出错误', async () => {
    await expect(moveEntry(cwd, '源/file.md', '../escape')).rejects.toThrow('路径越界')
  })

  it('.inkmind 目标被结构拒绝', async () => {
    await mkdir(join(cwd, '源'), { recursive: true })
    await writeFile(join(cwd, '源', 'file.md'), '内容', 'utf-8')
    await expect(moveEntry(cwd, '源/file.md', '.inkmind')).rejects.toThrow('.inkmind')
  })

  it('TOCTOU：源条目在预检与 lstat 之间消失时归一为中文错误', async () => {
    await mkdir(join(cwd, '源'), { recursive: true })
    await mkdir(join(cwd, '目标'), { recursive: true })
    await writeFile(join(cwd, '源', 'file.md'), '内容', 'utf-8')
    lstatCalls.failPath = 'file.md'
    await expect(moveEntry(cwd, '源/file.md', '目标')).rejects.toThrow('路径不存在或不可访问')
  })

  it('TOCTOU：目标目录在预检与 lstat 之间消失时归一为中文错误', async () => {
    await mkdir(join(cwd, '源'), { recursive: true })
    await mkdir(join(cwd, '目标'), { recursive: true })
    await writeFile(join(cwd, '源', 'file.md'), '内容', 'utf-8')
    lstatCalls.failPath = '目标'
    await expect(moveEntry(cwd, '源/file.md', '目标')).rejects.toThrow('目标目录不存在')
  })

  it('移入章纲：标题与既有章纲重名时拒绝且不移动文件', async () => {
    await mkdir(join(cwd, '章纲'), { recursive: true })
    await mkdir(join(cwd, '资料库'), { recursive: true })
    await writeFile(join(cwd, '章纲', '0001-起风.md'), '甲', 'utf-8')
    await writeFile(join(cwd, '资料库', '0002-起风.md'), '乙', 'utf-8')
    await expect(moveEntry(cwd, '资料库/0002-起风.md', '章纲')).rejects.toThrow('章节标题「起风」已存在')
    expect(existsSync(join(cwd, '资料库', '0002-起风.md'))).toBe(true)
    expect(existsSync(join(cwd, '章纲', '0002-起风.md'))).toBe(false)
  })
})

describe('copyEntry', () => {
  it('复制文件并返回最终相对路径', async () => {
    await mkdir(join(cwd, '源'), { recursive: true })
    await mkdir(join(cwd, '目标'), { recursive: true })
    await writeFile(join(cwd, '源', 'file.md'), '内容', 'utf-8')
    const result = await copyEntry(cwd, '源/file.md', '目标')
    expect(result).toEqual({ finalPath: '目标/file.md' })
    // 源文件保留（复制而非移动）
    expect(existsSync(join(cwd, '源', 'file.md'))).toBe(true)
    expect(existsSync(join(cwd, '目标', 'file.md'))).toBe(true)
  })

  it('复制到工作空间根（destDirPath 为空）返回不带前缀的相对路径', async () => {
    await mkdir(join(cwd, '源'), { recursive: true })
    await writeFile(join(cwd, '源', 'file.md'), '内容', 'utf-8')
    const result = await copyEntry(cwd, '源/file.md', '')
    expect(result).toEqual({ finalPath: 'file.md' })
    expect(existsSync(join(cwd, 'file.md'))).toBe(true)
  })

  it('递归复制目录', async () => {
    await mkdir(join(cwd, '源', '子目录'), { recursive: true })
    await writeFile(join(cwd, '源', '子目录', 'a.md'), '内容', 'utf-8')
    await mkdir(join(cwd, '目标'), { recursive: true })
    const result = await copyEntry(cwd, '源', '目标')
    expect(result).toEqual({ finalPath: '目标/源' })
    expect(existsSync(join(cwd, '目标', '源', '子目录', 'a.md'))).toBe(true)
  })

  it('同名冲突自动派生副本名（扩展名保留在副本后缀之后）', async () => {
    await mkdir(join(cwd, '源'), { recursive: true })
    await mkdir(join(cwd, '目标'), { recursive: true })
    await writeFile(join(cwd, '源', '第二章.txt'), '源内容', 'utf-8')
    await writeFile(join(cwd, '目标', '第二章.txt'), '既有内容', 'utf-8')
    const result = await copyEntry(cwd, '源/第二章.txt', '目标')
    expect(result).toEqual({ finalPath: '目标/第二章 - 副本.txt' })
    // 既有文件不被覆盖
    expect(existsSync(join(cwd, '目标', '第二章.txt'))).toBe(true)
  })

  it('多次复制派生递增副本名', async () => {
    await mkdir(join(cwd, '源'), { recursive: true })
    await writeFile(join(cwd, '源', 'a.md'), '内容', 'utf-8')
    const first = await copyEntry(cwd, '源/a.md', '')
    expect(first).toEqual({ finalPath: 'a.md' })
    const second = await copyEntry(cwd, '源/a.md', '')
    expect(second).toEqual({ finalPath: 'a - 副本.md' })
    const third = await copyEntry(cwd, '源/a.md', '')
    expect(third).toEqual({ finalPath: 'a - 副本 2.md' })
  })

  it('.inkmind 源路径被结构拒绝', async () => {
    await mkdir(join(cwd, '.inkmind'), { recursive: true })
    await expect(copyEntry(cwd, '.inkmind/status.json', '')).rejects.toThrow('.inkmind')
  })

  it('目录不得复制进自身子树', async () => {
    await mkdir(join(cwd, '源', '子目录'), { recursive: true })
    await expect(copyEntry(cwd, '源', '源/子目录')).rejects.toThrow('不能将目录复制到自身或其子目录内')
  })

  it('源路径不存在时归一为中文错误', async () => {
    await expect(copyEntry(cwd, 'missing.md', '')).rejects.toThrow('路径不存在或不可访问')
  })

  it('TOCTOU：源条目在预检与 lstat 之间消失时归一为中文错误', async () => {
    await mkdir(join(cwd, '源'), { recursive: true })
    await mkdir(join(cwd, '目标'), { recursive: true })
    await writeFile(join(cwd, '源', 'file.md'), '内容', 'utf-8')
    lstatCalls.failPath = 'file.md'
    await expect(copyEntry(cwd, '源/file.md', '目标')).rejects.toThrow('路径不存在或不可访问')
  })

  it('TOCTOU：目标目录在预检与 lstat 之间消失时归一为中文错误', async () => {
    await mkdir(join(cwd, '源'), { recursive: true })
    await mkdir(join(cwd, '目标'), { recursive: true })
    await writeFile(join(cwd, '源', 'file.md'), '内容', 'utf-8')
    lstatCalls.failPath = '目标'
    await expect(copyEntry(cwd, '源/file.md', '目标')).rejects.toThrow('目标目录不存在')
  })

  it('TOCTOU：源树内子条目在逐段检查与 lstat 之间消失时归一为中文错误', async () => {
    await mkdir(join(cwd, '源'), { recursive: true })
    await mkdir(join(cwd, '目标'), { recursive: true })
    await writeFile(join(cwd, '源', 'a.md'), '内容', 'utf-8')
    lstatCalls.failPath = 'a.md'
    await expect(copyEntry(cwd, '源', '目标')).rejects.toThrow('路径不存在或不可访问')
  })

  it('复制进章纲：标题与既有章纲重名时拒绝且不落盘副本', async () => {
    await mkdir(join(cwd, '章纲'), { recursive: true })
    await mkdir(join(cwd, '设计'), { recursive: true })
    await writeFile(join(cwd, '章纲', '0001-起风.md'), '甲', 'utf-8')
    await writeFile(join(cwd, '设计', '0002-起风.md'), '乙', 'utf-8')
    await expect(copyEntry(cwd, '设计/0002-起风.md', '章纲')).rejects.toThrow('章节标题「起风」已存在')
    expect(existsSync(join(cwd, '章纲', '0002-起风.md'))).toBe(false)
  })
})

describe('resolveEntryAbsPath', () => {
  it('普通条目返回工作空间绝对路径', async () => {
    await mkdir(join(cwd, '正文'), { recursive: true })
    await writeFile(join(cwd, '正文', '第一章.md'), '内容', 'utf-8')
    expect(resolveEntryAbsPath(cwd, '正文/第一章.md')).toEqual({ absPath: join(cwd, '正文', '第一章.md') })
  })

  it('根路径归一为工作空间根自身', () => {
    expect(resolveEntryAbsPath(cwd, '.')).toEqual({ absPath: cwd })
  })

  it('尾斜杠与反斜杠变体归一同一路径', async () => {
    await mkdir(join(cwd, '设计'), { recursive: true })
    expect(resolveEntryAbsPath(cwd, '设计/')).toEqual({ absPath: join(cwd, '设计') })
  })

  it('.inkmind 路径被结构拒绝', async () => {
    await mkdir(join(cwd, '.inkmind'), { recursive: true })
    expect(() => resolveEntryAbsPath(cwd, '.inkmind/status.json')).toThrow('.inkmind')
  })

  it('越界路径被拒绝', () => {
    expect(() => resolveEntryAbsPath(cwd, '../outside.md')).toThrow('路径无效')
  })
})

describe('moveEntry/copyEntry 自嵌套大小写不敏感判定', () => {
  it('大小写变体指向同一目录/子目录时拒绝（不区分大小写文件系统口径）', async () => {
    const descriptor = Object.getOwnPropertyDescriptor(process, 'platform')
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true })
    try {
      await mkdir(join(cwd, 'Src', 'sub'), { recursive: true })
      await expect(moveEntry(cwd, 'Src', 'src')).rejects.toThrow('不能将目录移动到自身或其子目录内')
      await expect(moveEntry(cwd, 'Src', 'SRC/sub')).rejects.toThrow('不能将目录移动到自身或其子目录内')
      await expect(copyEntry(cwd, 'Src', 'src')).rejects.toThrow('不能将目录复制到自身或其子目录内')
      await expect(copyEntry(cwd, 'Src', 'Src/SUB')).rejects.toThrow('不能将目录复制到自身或其子目录内')
      // 仅前缀相似的同级目录不是子树，放行
      await mkdir(join(cwd, 'Src2'), { recursive: true })
      await mkdir(join(cwd, 'Src3'), { recursive: true })
      await copyEntry(cwd, 'Src', 'Src2')
      expect(existsSync(join(cwd, 'Src2', 'Src', 'sub'))).toBe(true)
      await moveEntry(cwd, 'Src', 'Src3')
      expect(existsSync(join(cwd, 'Src3', 'Src'))).toBe(true)
    } finally {
      if (descriptor) Object.defineProperty(process, 'platform', descriptor)
    }
  })
})

// 角色设计目录就是普通目录（字段注册表与档案保留名闸门随角色档案 JSON 一起退役）：
// createEntry/moveEntry/copyEntry 在该目录内不再有任何保留名拒绝面
describe('角色设计目录（普通目录语义，无保留名闸门）', () => {
  const characterDir = `${C().dirNames.design}/${C().dirNames.characterDesign}`
  const characterExt = C().dirNames.defaultFileExt

  beforeEach(async () => {
    await mkdir(join(cwd, ...characterDir.split('/')), { recursive: true })
  })

  it('createEntry：目录内新建角色设计 Markdown 放行（不再有 _fields.json 保留名拒绝）', async () => {
    await createEntry(cwd, characterDir, `林潜${characterExt}`, 'file')
    expect(existsSync(join(cwd, ...characterDir.split('/'), `林潜${characterExt}`))).toBe(true)
    // 索引前缀文件同样只是普通文件
    await createEntry(cwd, characterDir, `00-角色索引${characterExt}`, 'file')
    expect(existsSync(join(cwd, ...characterDir.split('/'), `00-角色索引${characterExt}`))).toBe(true)
  })

  it('moveEntry / copyEntry：任意源名移入与复制进角色设计目录一律放行', async () => {
    await mkdir(join(cwd, '资料库'), { recursive: true })
    await writeFile(join(cwd, '资料库', `林潜${characterExt}`), '# 林潜\n', 'utf-8')
    await moveEntry(cwd, `资料库/林潜${characterExt}`, characterDir)
    expect(existsSync(join(cwd, ...characterDir.split('/'), `林潜${characterExt}`))).toBe(true)
    await writeFile(join(cwd, '资料库', `林潜${characterExt}`), '# 林潜\n', 'utf-8')
    // 目标已存在 → 副本名派生（角色设计目录只是普通目录，没有保留名短路）
    const result = await copyEntry(cwd, `资料库/林潜${characterExt}`, characterDir)
    expect(result).toEqual({ finalPath: `${characterDir}/林潜 - 副本${characterExt}` })
  })
})

// 大纲图格式标记：目录树节点带 outlineKind（.mind→mind、.tl→timeline），
// 图标与打开路由共用同一映射表 shared/outline-formats；.md 为纯文本兜底，不设该字段
describe('readTree / 大纲图格式标记', () => {
  it('.mind→mind、.tl→timeline，.md 不设 outlineKind', async () => {
    await mkdir(join(cwd, '章纲'), { recursive: true })
    await mkdir(join(cwd, '卷纲'), { recursive: true })
    await writeFile(join(cwd, '章纲', '0001-开端.mind'), '# 根\n- 节点\n', 'utf-8')
    await writeFile(join(cwd, '章纲', '0002-转折.md'), '文本大纲', 'utf-8')
    await writeFile(join(cwd, '卷纲', '第二卷.tl'), '# 时间轴\n', 'utf-8')

    const tree = await readTree(cwd)
    const chapterOutline = tree.find(n => n.name === '章纲')!
    const mindNode = chapterOutline.children!.find(n => n.name === '0001-开端.mind')!
    const mdNode = chapterOutline.children!.find(n => n.name === '0002-转折.md')!
    const volumeOutline = tree.find(n => n.name === '卷纲')!
    const tlNode = volumeOutline.children!.find(n => n.name === '第二卷.tl')!

    expect(mindNode.outlineKind).toBe('mind')
    expect(tlNode.outlineKind).toBe('timeline')
    // .md 为纯文本兜底：不产出 outlineKind 字段
    expect('outlineKind' in mdNode).toBe(false)
  })
})

describe('importExternalEntries（系统外部文件/文件夹导入）', () => {
  async function withExternalDir<T>(run: (dir: string) => Promise<T>): Promise<T> {
    const dir = await mkdtemp(join(tmpdir(), 'file-ops-external-'))
    try {
      return await run(dir)
    } finally {
      await rmWithRetry(dir)
    }
  }

  it('导入外部文件与目录：保留名称，同名冲突派生副本名，返回条目与新路径', async () => {
    await withExternalDir(async external => {
      await mkdir(join(external, '选角资料', '子目录'), { recursive: true })
      await writeFile(join(external, '角色小传.md'), '外部角色小传', 'utf-8')
      await writeFile(join(external, '选角资料', '子目录', '备注.txt'), '外部备注', 'utf-8')
      await mkdir(join(cwd, '资料库'), { recursive: true })
      await writeFile(join(cwd, '资料库', '角色小传.md'), '现有内容', 'utf-8')

      const result = await importExternalEntries(cwd, '资料库', [
        join(external, '角色小传.md'),
        join(external, '选角资料'),
      ])
      expect(result.errors).toEqual([])
      expect(result.entries).toEqual([
        { sourcePath: join(external, '角色小传.md'), finalPath: '资料库/角色小传 - 副本.md', kind: 'file' },
        { sourcePath: join(external, '选角资料'), finalPath: '资料库/选角资料', kind: 'directory' },
      ])
      expect(existsSync(join(cwd, '资料库', '角色小传.md'))).toBe(true)
      expect(existsSync(join(cwd, '资料库', '角色小传 - 副本.md'))).toBe(true)
      expect(existsSync(join(cwd, '资料库', '选角资料', '子目录', '备注.txt'))).toBe(true)
      expect(existsSync(join(external, '角色小传.md'))).toBe(true)
    })
  })

  it('导入外部章纲文件命中标题唯一性校验：同标题条目拒绝且不落盘', async () => {
    await withExternalDir(async external => {
      const outlineDir = join(cwd, C().dirNames.chapterOutline)
      await mkdir(outlineDir, { recursive: true })
      await writeFile(join(outlineDir, '0001-初遇.md'), '# 初遇', 'utf-8')
      const source = join(external, '0002-初遇.md')
      await writeFile(source, '# 初遇', 'utf-8')
      const result = await importExternalEntries(cwd, C().dirNames.chapterOutline, [source])
      expect(result.entries).toEqual([])
      expect(result.errors).toHaveLength(1)
      expect(result.errors[0]!.reason).toContain('重复')
      expect(existsSync(join(outlineDir, '0002-初遇.md'))).toBe(false)
    })
  })

  it('逐条容错：非法/缺失/配置目录/相对象路径只记 errors，其余条目照常导入', async () => {
    await withExternalDir(async external => {
      await writeFile(join(external, '可导入.md'), 'ok', 'utf-8')
      await mkdir(join(cwd, '.inkmind'), { recursive: true })
      await writeFile(join(cwd, '.inkmind', 'app.json'), '{}', 'utf-8')
      const result = await importExternalEntries(cwd, '', [
        '相对路径.md',
        join(external, '不存在.md'),
        join(cwd, '.inkmind', 'app.json'),
        join(external, '可导入.md'),
      ])
      expect(result.entries).toHaveLength(1)
      expect(result.entries[0]).toMatchObject({ finalPath: '可导入.md', kind: 'file' })
      expect(result.errors).toHaveLength(3)
      expect(result.errors[0]!.sourcePath).toBe('相对路径.md')
      expect(result.errors[0]!.reason).toContain('绝对路径')
      expect(result.errors[1]!.reason).toContain('路径不存在或不可访问')
      expect(result.errors[2]!.reason).toContain('配置目录')
    })
  })

  it('目标目录缺失/非目录/配置目录、空路径列表、目录导入自身均拒绝', async () => {
    await withExternalDir(async external => {
      await writeFile(join(external, '文件.md'), 'x', 'utf-8')
      await expect(importExternalEntries(cwd, '', [])).rejects.toThrow('缺少要导入的外部路径')
      await expect(importExternalEntries(cwd, '不存在目录', [join(external, '文件.md')])).rejects.toThrow('目标目录不存在')
      await writeFile(join(cwd, '普通文件.md'), 'x', 'utf-8')
      await expect(importExternalEntries(cwd, '普通文件.md', [join(external, '文件.md')])).rejects.toThrow('目标路径不是目录')
      await mkdir(join(cwd, '.inkmind'), { recursive: true })
      await expect(importExternalEntries(cwd, '.inkmind', [join(external, '文件.md')])).rejects.toThrow()
      // 把工作空间目录本身导入其子目录：在锁外即被绝对路径同/后代判定拒绝
      await mkdir(join(cwd, '资料库'), { recursive: true })
      const self = await importExternalEntries(cwd, '资料库', [cwd])
      expect(self.entries).toEqual([])
      expect(self.errors[0]!.reason).toContain('自身或其子目录')
    })
  })
})
