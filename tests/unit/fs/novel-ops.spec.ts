/**
 * 小说 CRUD 操作单元测试
 *
 * 覆盖设计用例：
 * - 01-workspace SC2：新建小说后工作空间目录结构完整创建（TC-01-SC2-001~012）
 * - 01-workspace SC4：删除小说后列表中移除（TC-01-SC4-001~008）
 *
 * 测试 createNovel/listNovels/deleteNovel 函数
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtemp, readFile, writeFile, mkdir, rm, readdir } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join, basename } from 'node:path'
import { tmpdir } from 'node:os'
import { rmWithRetry } from '../../helpers/cleanup'
import {
  createNovel,
  listNovels,
  listNovelRecords,
  deleteNovel,
  deleteNovels,
  isNovelDirIdShape,
  mergeAdoptedNovelRecords,
  scanUnregisteredNovels,
} from '../../../src/main/fs/novel-ops'
import { createEntry } from '../../../src/main/fs/file-ops'
import { C } from '../../../src/shared/app-config'
import type { NovelItem } from '../../../src/shared/types/index'

// 文件级共享临时工作空间根：三个 describe 不再逐字重复 mkdtemp/rmWithRetry 脚手架
let workspaceRoot: string
let recordsPath: string

beforeEach(async () => {
  workspaceRoot = await mkdtemp(join(tmpdir(), 'novel-ops-test-'))
  recordsPath = join(workspaceRoot, '.inkmind', 'novels.json')
})

afterEach(async () => {
  await rmWithRetry(workspaceRoot)
})

describe('listNovelRecords', () => {
  it('只读记录清单：不扫正文/封面（chapterCount 恒 0），打开/导出等按名查询不再全量扫描', async () => {
    const novel = await createNovel(workspaceRoot, { name: '记录查询' }, recordsPath)
    await createNovel(workspaceRoot, { name: '记录查询二' }, recordsPath)
    await writeFile(join(novel.path, '正文', '0001-开端.txt'), '正文', 'utf-8')
    await mkdir(join(novel.path, '设计', '封面设计'), { recursive: true })
    await writeFile(join(novel.path, '设计', '封面设计', 'cover.png'), Buffer.from([0x89, 0x50]), 'utf-8')
    const records = await listNovelRecords(workspaceRoot, recordsPath)
    expect(records).toHaveLength(2)
    const first = records.find(record => record.id === novel.id)!
    expect(first).toMatchObject({ id: novel.id, name: '记录查询', path: novel.path, chapterCount: 0 })
    expect(first.coverFileName).toBeUndefined()
  })
})

describe('createNovel', () => {
  it('创建全部顶层初始目录（不按篇幅分支）', async () => {
    const novel = await createNovel(workspaceRoot, { name: '测试书' }, recordsPath)
    expect(novel.name).toBe('测试书')
    // 书号解耦：目录名 = 随机 ID（nv- 前缀 + 16 hex），与展示名彻底分离
    expect(novel.id).toMatch(/^nv-[0-9a-f]{16}$/)
    expect(basename(novel.path)).toBe(novel.id)
    expect(novel.lastOpenedAt).toBeNull()

    // 初始目录取自清单 autoCreate 节点（顶层六项），目录怎么搭由作者决定
    expect(existsSync(join(novel.path, '设计'))).toBe(true)
    expect(existsSync(join(novel.path, '总纲'))).toBe(true)
    expect(existsSync(join(novel.path, '卷纲'))).toBe(true)
    expect(existsSync(join(novel.path, '章纲'))).toBe(true)
    expect(existsSync(join(novel.path, '正文'))).toBe(true)
    expect(existsSync(join(novel.path, '资料库'))).toBe(true)
    // 顶层 伏笔 无 autoCreate，不自动生成
    expect(existsSync(join(novel.path, '伏笔'))).toBe(false)
    // 子目录惰性创建，不自动生成（清单无 autoCreate 的节点一律不落盘）
    expect(existsSync(join(novel.path, '设计', '世界观'))).toBe(false)
    expect(existsSync(join(novel.path, '资料库', '灵感'))).toBe(false)
  })

  it('初始目录一律为空：除 AGENTS.md 与 .inkmind 外不写入任何种子文件', async () => {
    const novel = await createNovel(workspaceRoot, { name: '空目录' }, recordsPath)
    // 顶层初始目录全部为空（无创作宪章/总纲默认文件/世界观种子等任何预写内容）
    expect(existsSync(join(novel.path, '设计', '00-创作宪章.md'))).toBe(false)
    expect(existsSync(join(novel.path, '总纲', '00-总纲.md'))).toBe(false)
    // 工作空间级代理指令是唯一的根级初始文件
    expect(existsSync(join(novel.path, 'AGENTS.md'))).toBe(true)
  })

  it('创建 .inkmind 元数据目录', async () => {
    const novel = await createNovel(workspaceRoot, { name: '元数据' }, recordsPath)
    expect(existsSync(join(novel.path, '.inkmind'))).toBe(true)
  }, 15_000)

  it('默认为小说项目：不创建剧本目录', async () => {
    const novel = await createNovel(workspaceRoot, { name: '默认类型' }, recordsPath)
    expect(novel.kind).toBe('novel')
    expect(existsSync(join(novel.path, '剧本'))).toBe(false)
  })

  it('剧本项目：与小说同构的顶层目录（顶层剧本/ 为剧本目录），不创建小说专属世界观/卷纲/章纲目录', async () => {
    const d = C().dirNames
    const novel = await createNovel(workspaceRoot, { name: '剧本项目', kind: 'screenplay' }, recordsPath)
    expect(novel.kind).toBe('screenplay')
    expect(existsSync(join(novel.path, '剧本'))).toBe(true)
    expect(existsSync(join(novel.path, '正文'))).toBe(false)
    expect(existsSync(join(novel.path, d.design, d.screenplaySettingsDir))).toBe(true)
    expect(existsSync(join(novel.path, d.design, d.characterDesign))).toBe(true)
    expect(existsSync(join(novel.path, d.design, d.screenplayVisualAssetsDir, d.screenplayVisualAssetsCharacterDir))).toBe(true)
    expect(existsSync(join(novel.path, d.design, d.screenplayVisualAssetsDir, d.screenplayVisualAssetsSceneDir))).toBe(true)
    expect(existsSync(join(novel.path, d.design, d.screenplayVisualAssetsDir, d.screenplayVisualAssetsPropDir))).toBe(true)
    expect(existsSync(join(novel.path, d.mainOutline))).toBe(true)
    expect(existsSync(join(novel.path, d.screenplayOutline))).toBe(true)
    expect(existsSync(join(novel.path, d.screenplayBody))).toBe(true)
    expect(existsSync(join(novel.path, d.foreshadow))).toBe(true)
    expect(existsSync(join(novel.path, d.material))).toBe(true)
    expect(existsSync(join(novel.path, d.design, d.screenplaySettingsDir, d.screenplaySettingsFile))).toBe(true)
    expect(existsSync(join(novel.path, d.design, d.characterDesign, d.screenplayCharacterFile))).toBe(true)
    expect(existsSync(join(novel.path, d.foreshadow, d.screenplayContinuityFile))).toBe(true)
    for (const dir of [d.worldview, d.volumeOutline, d.chapterOutline]) {
      expect(existsSync(join(novel.path, d.design, dir)), dir).toBe(false)
      expect(existsSync(join(novel.path, dir)), dir).toBe(false)
    }
  })

  it('非法作品类型直接拒绝且不创建目录或记录', async () => {
    await expect(
      createNovel(workspaceRoot, { name: '非法类型', kind: 'bogus' as never }, recordsPath),
    ).rejects.toThrow('作品类型无效')
    expect(await listNovelRecords(workspaceRoot, recordsPath)).toEqual([])
  })

  it('listNovels 返回 kind', async () => {
    const novel = await createNovel(workspaceRoot, { name: '类型列表', kind: 'screenplay' }, recordsPath)
    const list = await listNovels(workspaceRoot, recordsPath)
    const found = list.find(item => item.id === novel.id)
    expect(found?.kind).toBe('screenplay')
  })

  it('创建 status.json 使用 schemaVersion 2', async () => {
    const novel = await createNovel(workspaceRoot, { name: '测试' }, recordsPath)
    const statusPath = join(novel.path, '.inkmind', 'status.json')
    expect(existsSync(statusPath)).toBe(true)
    const raw = await readFile(statusPath, 'utf-8')
    const status = JSON.parse(raw)
    expect(status.schemaVersion).toBe(3)
    expect(status.files).toEqual({})
    expect(status.directories).toEqual({})
  })

  it('.inkmind 下不预建任何提案/审阅目录（写入一律直写，无待确认提案车道）', async () => {
    const novel = await createNovel(workspaceRoot, { name: '测试' }, recordsPath)
    const metaEntries = await readdir(join(novel.path, '.inkmind'))
    // status.json 之外不预建运行时子目录：提案车道与免审阅策略文件已退役
    expect(metaEntries).toEqual(['status.json'])
  }, 15_000)

  it('创建项目指令 AGENTS.md（与工作空间全局指令一并注入的项目记忆）', async () => {
    const novel = await createNovel(workspaceRoot, { name: '测试' }, recordsPath)
    const instructions = await readFile(join(novel.path, 'AGENTS.md'), 'utf-8')
    expect(instructions).toContain('# 测试')
    expect(instructions).toContain('本文件是这本小说项目的专属项目指令')
    expect(instructions).toContain('只有小说领域技能对本项目代理可见')
  })

  it('作者名非空时落记录，空串与缺省都不落字段（消费方回退全局默认作者名）', async () => {
    const withAuthor = await createNovel(workspaceRoot, { name: '有作者', author: '  老王  ' }, recordsPath)
    expect(withAuthor.author).toBe('老王')
    const blankAuthor = await createNovel(workspaceRoot, { name: '空作者', author: '   ' }, recordsPath)
    expect(blankAuthor.author).toBeUndefined()
    const noAuthor = await createNovel(workspaceRoot, { name: '无作者' }, recordsPath)
    expect(noAuthor.author).toBeUndefined()
  })

  it('作者名超过上限时抛出错误', async () => {
    await expect(
      createNovel(workspaceRoot, { name: '测试', author: 'a'.repeat(C().validation.authorNameMaxLength + 1) }, recordsPath),
    ).rejects.toThrow('不能超过')
  })

  it('角色设计目录按需创建且为空目录（无种子文件）', async () => {
    const novel = await createNovel(workspaceRoot, { name: '测试' }, recordsPath)
    // 自动创建时不生成角色设计子目录
    expect(existsSync(join(novel.path, '设计', '角色设计'))).toBe(false)

    // 自由创建目录：名称原样落盘，不写入任何种子文件（清单仅作预设建议）
    await createEntry(novel.path, '设计', '角色设计', 'directory')
    expect(existsSync(join(novel.path, '设计', '角色设计'))).toBe(true)
    expect(existsSync(join(novel.path, '设计', '角色设计', '00-角色关系.md'))).toBe(false)
    expect(existsSync(join(novel.path, '设计', '角色设计', '主角'))).toBe(false)
  }, 15_000)

  it('名称为空时回落占位名（创建不再要求书名，工作台内联命名）', async () => {
    const novel = await createNovel(workspaceRoot, { name: '' }, recordsPath)
    expect(novel.name).toBe(C().app.untitledNovelName)
  })

  it('名称超过 50 字符时抛出错误', async () => {
    await expect(createNovel(workspaceRoot, { name: 'a'.repeat(51) }, recordsPath)).rejects.toThrow('不能超过')
  })

  it('同名书允许共存：目录靠随机 ID 隔离，记录各自独立', async () => {
    const first = await createNovel(workspaceRoot, { name: '重复' }, recordsPath)
    const second = await createNovel(workspaceRoot, { name: '重复' }, recordsPath)
    expect(first.id).not.toBe(second.id)
    expect(existsSync(first.path)).toBe(true)
    expect(existsSync(second.path)).toBe(true)
    const novels = await listNovels(workspaceRoot, recordsPath)
    expect(novels.filter(n => n.name === '重复')).toHaveLength(2)
  })

  it('展示名不再受路径规则约束：遍历符/特殊字符/分隔符/保留名原样落记录', async () => {
    // 书号解耦：name 不进文件系统，validateNovelDisplayName 只留空值回退、\0 与长度上限
    for (const name of ['../escape', 'test<name>', 'test/name', '.inkmind']) {
      const novel = await createNovel(workspaceRoot, { name }, recordsPath)
      expect(novel.name).toBe(name)
      expect(basename(novel.path)).toMatch(/^nv-[0-9a-f]{16}$/)
    }
    // 记录条数与展示名一致：'.inkmind' 等保留名仅作为展示名存在，根目录配置区不受影响
    const novels = await listNovels(workspaceRoot, recordsPath)
    expect(novels).toHaveLength(4)
    expect(novels.every(n => basename(n.path).startsWith('nv-'))).toBe(true)
  })

  it('创建过程中失败时清理已创建的目录', async () => {
    // 创建 novels.json 为一个目录，导致 writeJson 失败，触发清理
    await mkdir(join(workspaceRoot, '.inkmind'), { recursive: true })
    await mkdir(join(workspaceRoot, '.inkmind', 'novels.json'))
    await expect(createNovel(workspaceRoot, { name: 'cleanup-fail' }, recordsPath)).rejects.toThrow('创建作品失败')
    // 清理后根下不得残留任何 nv- 小说目录（目录名已随机化，无法凭旧名断言）
    const entries = await readdir(workspaceRoot)
    expect(entries.filter(entry => entry.startsWith('nv-'))).toEqual([])
  }, 15_000)
})

describe('listNovels', () => {
  it('空工作空间返回空数组', async () => {
    const novels = await listNovels(workspaceRoot, recordsPath)
    expect(novels).toEqual([])
  })

  it('正确列出已创建小说', async () => {
    await createNovel(workspaceRoot, { name: '小说A'}, recordsPath)
    await createNovel(workspaceRoot, { name: '小说B' }, recordsPath)
    const novels = await listNovels(workspaceRoot, recordsPath)
    expect(novels).toHaveLength(2)
    const names = novels.map(n => n.name)
    expect(names).toContain('小说A')
    expect(names).toContain('小说B')
  })
  it('返回的小说包含章节数数据', async () => {
    await createNovel(workspaceRoot, { name: '进度测试'}, recordsPath)
    const novels = await listNovels(workspaceRoot, recordsPath)
    const found = novels.find(n => n.name === '进度测试')
    expect(found).toBeTruthy()
    expect(found!.chapterCount).toBe(0)
  })



  it('recordsPath 参数指定自定义路径', async () => {
    const customPath = join(workspaceRoot, 'custom', 'novels.json')
    await mkdir(join(workspaceRoot, 'custom'), { recursive: true })
    await writeFile(customPath, JSON.stringify({ novels: [] }), 'utf-8')
    const novels = await listNovels(workspaceRoot, customPath)
    expect(novels).toEqual([])
  })

  it('novels.json 结构非法时抛损坏错误', async () => {
    const recordsPath = join(workspaceRoot, '.inkmind', 'novels.json')
    await mkdir(join(workspaceRoot, '.inkmind'), { recursive: true })
    await writeFile(recordsPath, '"just a string"', 'utf-8')
    // 结构校验：novels 字段不是数组时不再静默返回空列表，而是抛「小说列表记录损坏」
    await expect(listNovels(workspaceRoot, recordsPath)).rejects.toThrow('损坏')
  })

  it('novels 数组混入 null/标量/数组元素时过滤坏条目，读改写后保留其余配置字段', async () => {
    const novel = await createNovel(workspaceRoot, { name: '正常记录' }, recordsPath)
    const raw = JSON.parse(await readFile(recordsPath, 'utf-8')) as { novels: unknown[] }
    raw.novels.push(null, 42, ['x'])
    await writeFile(recordsPath, JSON.stringify({
      ...raw,
      workspaceRoot: '/ws-root',
      uiPreferences: { themeVariant: 'dark' },
    }), 'utf-8')
    const records = await listNovelRecords(workspaceRoot, recordsPath)
    expect(records.map(item => item.id)).toEqual([novel.id])
    await deleteNovel(workspaceRoot, novel.id, false, recordsPath)
    const after = JSON.parse(await readFile(recordsPath, 'utf-8')) as {
      workspaceRoot?: string; uiPreferences?: { themeVariant?: string }; novels: unknown[]
    }
    expect(after.workspaceRoot).toBe('/ws-root')
    expect(after.uiPreferences).toEqual({ themeVariant: 'dark' })
    expect(after.novels).toEqual([])
  })

  it('混入 id 非字符串或为空的坏记录时跳过而不 crash，合法记录照常返回', async () => {
    const novel = await createNovel(workspaceRoot, { name: '正常记录' }, recordsPath)
    const raw = JSON.parse(await readFile(recordsPath, 'utf-8')) as { novels: unknown[] }
    raw.novels.push(
      { id: 123, name: '数字 ID', path: join(workspaceRoot, 'x') },
      { name: '缺 ID', path: join(workspaceRoot, 'y') },
      { id: '', name: '空 ID', path: join(workspaceRoot, 'z') },
      { id: null, name: '空值 ID', path: join(workspaceRoot, 'w') },
    )
    await writeFile(recordsPath, JSON.stringify(raw), 'utf-8')

    const records = await listNovelRecords(workspaceRoot, recordsPath)
    expect(records.map(item => item.id)).toEqual([novel.id])
    const full = await listNovels(workspaceRoot, recordsPath)
    expect(full.map(item => item.id)).toEqual([novel.id])
  })

  it.runIf(process.platform === 'win32' || process.platform === 'darwin')(
    'assertNovelPath 接受大小写变体的根/目录拼写（同一物理路径非越界）',
    async () => {
      const { assertNovelPath } = await import('../../../src/main/fs/novel-ops')
      const novel = await createNovel(workspaceRoot, { name: '大小写' }, recordsPath)
      const upperName = basename(novel.path).toUpperCase()
      expect(upperName).not.toBe(basename(novel.path))
      expect(() => assertNovelPath(workspaceRoot, join(workspaceRoot, upperName), novel.id.toUpperCase())).not.toThrow()
    },
  )
})

describe('deleteNovel', () => {
  it('deleteFiles=true 时删除整个目录', async () => {
    const novel = await createNovel(workspaceRoot, { name: '待删除'}, recordsPath)
    await deleteNovel(workspaceRoot, novel.id, true, recordsPath)
    expect(existsSync(novel.path)).toBe(false)
  })

  it('recordsPath 参数指定自定义路径', async () => {
    const customPath = join(workspaceRoot, 'custom', 'novels.json')
    await mkdir(join(workspaceRoot, 'custom'), { recursive: true })
    await writeFile(customPath, JSON.stringify({ novels: [] }), 'utf-8')
    const novel = await createNovel(workspaceRoot, { name: '自定义记录'}, customPath)
    await deleteNovel(workspaceRoot, novel.id, true, customPath)
    expect(existsSync(novel.path)).toBe(false)
  })

  it('deleteFiles=true 且目录已不存在时不抛错并清除陈旧记录', async () => {
    // 源码契约（main-fsipc 集群修复）：rm force 容忍目录缺失，避免外部删除目录后记录成为永久孤儿
    const novel = await createNovel(workspaceRoot, { name: '手动删除'}, recordsPath)
    await rm(novel.path, { recursive: true, force: true })
    await deleteNovel(workspaceRoot, novel.id, true, recordsPath)
    // 直接读记录文件断言陈旧条目已清除（listNovels 本身会跳过目录缺失的记录，不足以区分）
    const raw = await readFile(join(workspaceRoot, '.inkmind', 'novels.json'), 'utf-8')
    const config = JSON.parse(raw) as { novels: Array<{ id: string }> }
    expect(config.novels.some(n => n.id === novel.id)).toBe(false)
  })

  it('deleteFiles=false 时保留整个工作空间目录', async () => {
    const novel = await createNovel(workspaceRoot, { name: '保留文件'}, recordsPath)
    const contentPath = join(novel.path, '正文', '保留.txt')
    await writeFile(contentPath, '内容', 'utf-8')
    await deleteNovel(workspaceRoot, novel.id, false, recordsPath)
    expect(existsSync(novel.path)).toBe(true)
    expect(existsSync(join(novel.path, '.inkmind', 'status.json'))).toBe(true)
    expect(existsSync(contentPath)).toBe(true)
  })

  it('删除不存在的小说时抛出错误', async () => {
    await expect(deleteNovel(workspaceRoot, '不存在', true, recordsPath)).rejects.toThrow('不存在')
  })

  it('记录 path 指向工作空间根外时仅删除配置记录不动磁盘文件', async () => {
    // 残留记录清理路径：path 不可信（指向根外）时不执行磁盘删除也不抛错，记录仍可凭 ID 清除
    const novel = await createNovel(workspaceRoot, { name: 'path-test'}, recordsPath)
    const outsideDir = join(workspaceRoot, '..', 'novel-ops-outside-path-test')
    await mkdir(outsideDir, { recursive: true })
    await writeFile(join(outsideDir, 'marker.txt'), '残留', 'utf-8')
    const raw = await readFile(recordsPath, 'utf-8')
    const config = JSON.parse(raw) as { novels: Array<{ path: string }> }
    config.novels[0].path = outsideDir
    await writeFile(recordsPath, JSON.stringify(config), 'utf-8')
    try {
      // deleteFiles=true 也不得触碰根外路径：仅移除配置记录、不抛错
      await deleteNovel(workspaceRoot, novel.id, true, recordsPath)
      const after = JSON.parse(await readFile(recordsPath, 'utf-8')) as { novels: Array<{ id: string }> }
      expect(after.novels.some(n => n.id === novel.id)).toBe(false)
      expect(existsSync(join(outsideDir, 'marker.txt'))).toBe(true)
    } finally {
      await rmWithRetry(outsideDir)
    }
  })

  it('validateNovelId 拒绝空 ID', async () => {
    await expect(deleteNovel(workspaceRoot, '', true, recordsPath)).rejects.toThrow('无效的小说 ID')
  })

  it('validateNovelId 拒绝包含路径遍历符的 ID', async () => {
    await expect(deleteNovel(workspaceRoot, '../escape', true, recordsPath)).rejects.toThrow('无效的小说 ID')
  })

  it('deleteNovel 拒绝保留目录 .inkmind 作为小说 ID，且目录完好', async () => {
    // 回归钉住 RESERVED_ROOT_NAMES：deleteNovel(deleteFiles) 凭未注册 ID 会递归删除整个目录，
    // '.inkmind'（凭据/权限矩阵/技能）不得被当作小说删除
    await mkdir(join(workspaceRoot, '.inkmind'), { recursive: true })
    await writeFile(join(workspaceRoot, '.inkmind', 'config.json'), '{}', 'utf-8')
    await expect(deleteNovel(workspaceRoot, '.inkmind', true, recordsPath)).rejects.toThrow('无效的小说 ID')
    expect(existsSync(join(workspaceRoot, '.inkmind', 'config.json'))).toBe(true)
  })

  it('deleteNovel 拒绝保留目录 logs 作为小说 ID，且目录完好（与 .inkmind 同口径）', async () => {
    await mkdir(join(workspaceRoot, 'logs'), { recursive: true })
    await writeFile(join(workspaceRoot, 'logs', 'app.log'), '日志', 'utf-8')
    await expect(deleteNovel(workspaceRoot, 'logs', true, recordsPath)).rejects.toThrow('无效的小说 ID')
    expect(existsSync(join(workspaceRoot, 'logs', 'app.log'))).toBe(true)
  })

  it('readLocalRecords 文件损坏时抛出错误', async () => {
    await mkdir(join(workspaceRoot, '.inkmind'), { recursive: true })
    await writeFile(recordsPath, 'corrupted{{{', 'utf-8')
    await expect(deleteNovel(workspaceRoot, 'test', true, recordsPath)).rejects.toThrow('损坏')
  })
})

describe('deleteNovels（列表页多选删除：逐本隔离、单本失败不阻断其余本）', () => {
  it('批量删除多本：deleteFiles=true 时逐本删盘并摘记录', async () => {
    const first = await createNovel(workspaceRoot, { name: '批量甲' }, recordsPath)
    const second = await createNovel(workspaceRoot, { name: '批量乙' }, recordsPath)
    const keep = await createNovel(workspaceRoot, { name: '保留丙' }, recordsPath)

    const report = await deleteNovels(workspaceRoot, [first.id, second.id], true, recordsPath)

    expect(report).toEqual({ deleted: [first.id, second.id], failed: [] })
    expect(existsSync(first.path)).toBe(false)
    expect(existsSync(second.path)).toBe(false)
    // 未列入批量的书不受影响
    expect(existsSync(keep.path)).toBe(true)
    const novels = await listNovels(workspaceRoot, recordsPath)
    expect(novels.map(novel => novel.id)).toEqual([keep.id])
  })

  it('deleteFiles=false 时只摘记录、目录文件保留（扫描入口据此找回）', async () => {
    const novel = await createNovel(workspaceRoot, { name: '仅移除列表' }, recordsPath)
    await writeFile(join(novel.path, '正文', '保留章.txt'), '内容', 'utf-8')

    const report = await deleteNovels(workspaceRoot, [novel.id], false, recordsPath)

    expect(report.deleted).toEqual([novel.id])
    expect(existsSync(join(novel.path, '正文', '保留章.txt'))).toBe(true)
    expect(await listNovels(workspaceRoot, recordsPath)).toEqual([])
    // 目录仍在工作空间根下：随后的扫描收编会把它重新登记
    const adopted = await scanUnregisteredNovels(workspaceRoot, [])
    expect(adopted.map(item => item.id)).toEqual([novel.id])
  })

  it('单本失败不影响其余本：记录缺失/非法 ID 只落在该本 failed 上', async () => {
    const novel = await createNovel(workspaceRoot, { name: '部分失败' }, recordsPath)

    const report = await deleteNovels(workspaceRoot, [novel.id, '不存在的ID', '../escape'], true, recordsPath)

    expect(report.deleted).toEqual([novel.id])
    expect(report.failed.map(item => item.reason)).toEqual(['小说不存在', '无效的小说 ID'])
    expect(report.failed[1].novelId).toBe('../escape')
    expect(existsSync(novel.path)).toBe(false)
  })

  it('同一 ID 重复传入只处理一次（勾选集与对话框可能给到同一本）', async () => {
    const novel = await createNovel(workspaceRoot, { name: '重复' }, recordsPath)

    const report = await deleteNovels(workspaceRoot, [novel.id, novel.id], true, recordsPath)

    expect(report).toEqual({ deleted: [novel.id], failed: [] })
  })

  it('空批次零副作用（不读盘不写盘）', async () => {
    const novel = await createNovel(workspaceRoot, { name: '空批次' }, recordsPath)

    const report = await deleteNovels(workspaceRoot, [], true, recordsPath)

    expect(report).toEqual({ deleted: [], failed: [] })
    expect((await listNovels(workspaceRoot, recordsPath)).map(item => item.id)).toEqual([novel.id])
  })

  it('记录文件损坏时整批抛错（全局故障不伪装成逐本失败）', async () => {
    await mkdir(join(workspaceRoot, '.inkmind'), { recursive: true })
    await writeFile(recordsPath, 'corrupted{{{', 'utf-8')

    await expect(deleteNovels(workspaceRoot, ['x-1'], true, recordsPath)).rejects.toThrow('损坏')
  })
})

describe('工作空间已有小说目录收编（选择旧工作空间时直接识别，纯程序）', () => {
  /** 建一本真小说（走 createNovel，目录结构与出厂一致） */
  async function makeRealNovel(name: string): Promise<NovelItem> {
    return createNovel(workspaceRoot, { name }, recordsPath)
  }

  it('书号形态目录被收编：展示名取 AGENTS.md 一级标题，id/path 指向该目录', async () => {
    // 模拟旧工作空间：磁盘上有书、配置里无记录（createNovel 后清空记录文件模拟「登记丢失」）
    const novel = await makeRealNovel('旧工作空间的书')
    await writeFile(recordsPath, JSON.stringify({ novels: [] }), 'utf-8')

    const adopted = await scanUnregisteredNovels(workspaceRoot, [])

    expect(adopted).toHaveLength(1)
    expect(adopted[0]).toMatchObject({ id: novel.id, name: '旧工作空间的书', path: novel.path, lastOpenedAt: null })
    // createdAt 取目录创建时间（真实存在即可，不要求与建书时刻逐字相等）
    expect(Number.isNaN(Date.parse(adopted[0].createdAt))).toBe(false)
  })

  it('目录里除目录结构外一无所有（无 .inkmind/无 AGENTS.md/无 status.json）仍按书号形态收编', async () => {
    const { prefix, randomBytes } = C().app.novelDirId
    const bareId = `${prefix}${'ab'.repeat(randomBytes)}`
    await mkdir(join(workspaceRoot, bareId, C().dirNames.mainText), { recursive: true })

    const adopted = await scanUnregisteredNovels(workspaceRoot, [])

    expect(adopted).toHaveLength(1)
    expect(adopted[0].id).toBe(bareId)
    // 无 AGENTS.md → 展示名回退出厂占位名，不报错、不丢条目
    expect(adopted[0].name).toBe(C().app.untitledNovelName)
  })

  it('书号形态不符但具备小说目录结构时同样收编（按目录结构识别）', async () => {
    // 目录名被用户改过：形态不合法，但内部是小说目录结构 → 靠结构认出
    const renamed = '我的小说'
    for (const dir of [C().dirNames.design, C().dirNames.mainText, C().dirNames.material]) {
      await mkdir(join(workspaceRoot, renamed, dir), { recursive: true })
    }

    const adopted = await scanUnregisteredNovels(workspaceRoot, [])

    expect(adopted).toHaveLength(1)
    expect(adopted[0].id).toBe(renamed)
    expect(adopted[0].path).toBe(join(workspaceRoot, renamed))
  })

  it('既无书号形态又无目录结构的普通目录不收编（不把无关目录当小说）', async () => {
    await mkdir(join(workspaceRoot, '素材备份', '子目录'), { recursive: true })
    await writeFile(join(workspaceRoot, '素材备份', '说明.txt'), '随便放的文本', 'utf-8')
    await mkdir(join(workspaceRoot, C().dirNames.temp), { recursive: true })

    expect(await scanUnregisteredNovels(workspaceRoot, [])).toEqual([])
  })

  it('保留目录（.inkmind/logs/临时）即便具备目录结构也不收编', async () => {
    // logs 是保留名：它由日志重定向占用，收编成小说会让 deleteNovel(deleteFiles) 抹掉日志
    await mkdir(join(workspaceRoot, C().paths.logsDir, C().dirNames.mainText), { recursive: true })
    const tempDir = join(workspaceRoot, C().dirNames.temp)
    await mkdir(join(tempDir, C().dirNames.mainText), { recursive: true })

    const adopted = await scanUnregisteredNovels(workspaceRoot, [])

    expect(adopted.map(item => item.id)).not.toContain(C().paths.logsDir)
    expect(adopted.map(item => item.id)).not.toContain(C().dirNames.temp)
  })

  it('已登记的 id 幂等跳过（重复调用零副作用，不产生重复条目）', async () => {
    const novel = await makeRealNovel('已登记的书')
    expect(await scanUnregisteredNovels(workspaceRoot, [novel.id])).toEqual([])
  })

  it('已登记 id 按平台目录名口径比较：只改大小写的目录改名不重复收编', async () => {
    // Windows/macOS 默认大小写不敏感：`MyBook` 与已登记的 `mybook` 是同一物理目录，
    // 再收编一份会让两条记录指向同一目录（删一条并删文件，另一条成幽灵记录）
    const dirName = 'MyBook'
    await mkdir(join(workspaceRoot, dirName, C().dirNames.mainText), { recursive: true })
    const caseInsensitiveFs = process.platform === 'win32' || process.platform === 'darwin'

    const adopted = await scanUnregisteredNovels(workspaceRoot, ['mybook'])
    expect(adopted.map(item => item.id)).toEqual(caseInsensitiveFs ? [] : [dirName])
    // 与登记的目录名完全一致时两种平台都幂等
    expect(await scanUnregisteredNovels(workspaceRoot, [dirName])).toEqual([])
  })

  it('mergeAdoptedNovelRecords 无新增时原样返回入参引用（零变化信号）', () => {
    const existing: NovelItem[] = []
    expect(mergeAdoptedNovelRecords(existing, [])).toBe(existing)
    // 收编结果里已全部登记过：同样零变化
    const record: NovelItem = { id: 'nv-x', name: 'n', path: 'p', createdAt: '', lastOpenedAt: null, chapterCount: 0 }
    expect(mergeAdoptedNovelRecords([record], [record])).toHaveLength(1)
  })

  it('mergeAdoptedNovelRecords 与扫描同一口径去重（大小写不敏感平台上同名变体不追加）', () => {
    const existing: NovelItem[] = [{ id: 'MyBook', name: 'a', path: 'p', createdAt: '', lastOpenedAt: null, chapterCount: 0 }]
    const adopted: NovelItem = { id: 'mybook', name: 'a', path: 'p', createdAt: '', lastOpenedAt: null, chapterCount: 0 }
    const merged = mergeAdoptedNovelRecords(existing, [adopted])
    const caseInsensitiveFs = process.platform === 'win32' || process.platform === 'darwin'
    expect(merged).toHaveLength(caseInsensitiveFs ? 1 : 2)
    if (caseInsensitiveFs) expect(merged).toBe(existing)
  })

  it('mergeAdoptedNovelRecords 追加缺失条目且不改入参', () => {
    const existing: NovelItem[] = [{ id: 'nv-a', name: 'a', path: 'p', createdAt: '', lastOpenedAt: null, chapterCount: 0 }]
    const merged = mergeAdoptedNovelRecords(existing, [
      { id: 'nv-a', name: 'dup', path: 'p2', createdAt: '', lastOpenedAt: null, chapterCount: 0 },
      { id: 'nv-b', name: 'b', path: 'p3', createdAt: '', lastOpenedAt: null, chapterCount: 0 },
    ])
    expect(merged.map(item => item.id)).toEqual(['nv-a', 'nv-b'])
    // 既有条目原样保留（不覆盖用户改过的书名）
    expect(merged[0].name).toBe('a')
    expect(existing).toHaveLength(1)
  })

  it('工作空间根读不到时返回空数组并留痕（不抛错阻断启动）', async () => {
    const missing = join(workspaceRoot, '不存在的工作空间')
    expect(await scanUnregisteredNovels(missing, [])).toEqual([])
  })

  it('isNovelDirIdShape 严格按出厂书号形态判定', async () => {
    const { prefix, randomBytes } = C().app.novelDirId
    const hex = '0'.repeat(randomBytes * 2)
    expect(isNovelDirIdShape(`${prefix}${hex}`)).toBe(true)
    expect(isNovelDirIdShape(`${prefix}abc`)).toBe(false) // 长度不符
    expect(isNovelDirIdShape(`${prefix}${'z'.repeat(randomBytes * 2)}`)).toBe(false) // 非 hex
    expect(isNovelDirIdShape('素材')).toBe(false) // 无前缀
  })

  it('收编后可直接进列表：listNovels 认得 adopted 记录', async () => {
    const novel = await makeRealNovel('进列表的书')
    await writeFile(recordsPath, JSON.stringify({ novels: [] }), 'utf-8')
    const adopted = await scanUnregisteredNovels(workspaceRoot, [])
    await writeFile(recordsPath, JSON.stringify({ novels: adopted }), 'utf-8')

    const listed = await listNovels(workspaceRoot, recordsPath)
    expect(listed.map(item => item.id)).toContain(novel.id)
  })
})