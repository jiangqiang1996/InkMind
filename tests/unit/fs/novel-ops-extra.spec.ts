/**
 * novel-ops 补充覆盖（-extra，不改动既有 novel-ops.spec.ts）
 *
 * 补充覆盖点：
 * - listNovels：坏记录（path 非字符串、目录名与 id 不一致）跳过留痕、记录目录缺失静默跳过、
 *   lastOpenedAt 字符串透传、author 字符串 trim 透传、排序键双 nullish 回退空串
 * - touchNovelOpened：命中记录刷新 lastOpenedAt（默认与显式 recordsPath 双形态）、
 *   记录缺失静默返回不写盘、记录损坏时留痕不阻断（尽力而为语义）、
 *   出厂结构收敛抛错时留痕不阻断开窗（记录刷新已完成，不被收敛失败牵连）
 * - createNovel：名称 '.' 拒绝、内嵌 \0 拒绝、author 字符串 trim 后落记录
 * - deleteNovel：ID '.' 拒绝（validateNovelId 单点对称守卫）
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtemp, mkdir, writeFile, readFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join, basename } from 'node:path'
import { tmpdir } from 'node:os'
import { createNovel, listNovels, deleteNovel, touchNovelOpened, isValidNovelId } from '../../../src/main/fs/novel-ops.js'
import { rmWithRetry } from '../../helpers/cleanup'
import type * as LoggerModule from '../../../src/main/logger.js'

// writeLog spy：坏记录/路径不可信跳过留痕已从 console.warn 迁移到 writeLog 落盘
// （与文件内其余关键动作同口径），importOriginal 展开保留其余真实导出
const { mockWriteLog } = vi.hoisted(() => ({ mockWriteLog: vi.fn() }))
vi.mock('../../../src/main/logger.js', async (importOriginal) => {
  const actual = await importOriginal<typeof LoggerModule>()
  return { ...actual, writeLog: mockWriteLog }
})

let workspaceRoot: string
let recordsPath: string

beforeEach(async () => {
  workspaceRoot = await mkdtemp(join(tmpdir(), 'novel-ops-extra-'))
  recordsPath = join(workspaceRoot, '.inkmind', 'novels.json')
})

afterEach(async () => {
  await rmWithRetry(workspaceRoot)
})

/** 写一份自定义 novels.json 记录文件并返回路径 */
async function writeRecords(novels: unknown[]): Promise<string> {
  const recordsPath = join(workspaceRoot, 'custom-records.json')
  await writeFile(recordsPath, JSON.stringify({ novels }), 'utf-8')
  return recordsPath
}

describe('listNovels（坏记录与字段归一）', () => {
  it('坏记录跳过留痕、目录缺失跳过，其余小说正常展示', async () => {
    // 真实存在的小说目录
    await mkdir(join(workspaceRoot, '有效小说'), { recursive: true })
    const recordsPath = await writeRecords([
      // path 非字符串：canonical 守卫入口即拒（中文错误，不落英文 TypeError）→ 单条跳过并留痕
      { id: 'broken', name: '坏记录', path: 123, createdAt: '2024-01-01T00:00:00.000Z' },
      // path 合法、目录名与 id 一致但目录不存在：校验通过后静默跳过（不留痕）
      { id: '不存在的目录', name: '幽灵', path: join(workspaceRoot, '不存在的目录'), createdAt: '2024-01-02T00:00:00.000Z' },
      // 目录名与 id 不一致：canonical 守卫的目录名-身份一致性裁决拒绝 → 留痕跳过
      { id: '别名ID', name: '别名', path: join(workspaceRoot, '有效小说'), createdAt: '2024-01-04T00:00:00.000Z' },
      { id: '有效小说', name: '有效小说', path: join(workspaceRoot, '有效小说'), createdAt: '2024-01-03T00:00:00.000Z' },
    ])
    mockWriteLog.mockReset()
    const novels = await listNovels(workspaceRoot, recordsPath)
    expect(novels.map(n => n.id)).toEqual(['有效小说'])
    // 坏记录留痕（可通过删除同名记录清理）：writeLog warn 落盘（path 非字符串 + 目录名与 id 不一致各一条）
    expect(mockWriteLog).toHaveBeenCalledTimes(2)
    expect(mockWriteLog).toHaveBeenCalledWith('warn', 'novel-ops', expect.stringContaining('小说记录无效，已跳过'))
    expect(mockWriteLog).toHaveBeenCalledWith('warn', 'novel-ops', expect.stringContaining('小说工作空间路径与小说 ID 不一致'))
  })

  it('lastOpenedAt 字符串透传、author trim 透传、排序键 nullish 回退空串', async () => {
    for (const name of ['甲', '乙', '丙', '丁']) {
      await mkdir(join(workspaceRoot, name), { recursive: true })
    }
    const recordsPath = await writeRecords([
      // 无 lastOpenedAt/createdAt：排序键两侧 ?? 均落到空串兜底
      { id: '乙', name: '乙', path: join(workspaceRoot, '乙') },
      // lastOpenedAt 字符串原样透传；author 前后空白 trim
      { id: '甲', name: '甲', path: join(workspaceRoot, '甲'), lastOpenedAt: '2024-05-01T00:00:00.000Z', author: '  张三  ' },
      // 仅 createdAt：排序回退创建时间
      { id: '丙', name: '丙', path: join(workspaceRoot, '丙'), createdAt: '2023-01-01T00:00:00.000Z' },
      // 第二条双缺失记录：排序比较器两侧的 '' 兜底（a/b 双形态）均可达
      { id: '丁', name: '丁', path: join(workspaceRoot, '丁') },
    ])
    const novels = await listNovels(workspaceRoot, recordsPath)
    // 最近打开优先 → 创建时间垫底 → 双 nullish 记录按输入稳定序排最后
    expect(novels.map(n => n.id)).toEqual(['甲', '丙', '乙', '丁'])
    const jia = novels.find(n => n.id === '甲')!
    expect(jia.lastOpenedAt).toBe('2024-05-01T00:00:00.000Z')
    expect(jia.author).toBe('张三')
    // 字段缺失归一：lastOpenedAt null、author 不落字段
    const yi = novels.find(n => n.id === '乙')!
    expect(yi.lastOpenedAt).toBeNull()
    expect('author' in yi).toBe(false)
  })
})

describe('touchNovelOpened', () => {
  it('命中记录时刷新 lastOpenedAt 并落盘（显式 recordsPath）', async () => {
    await mkdir(join(workspaceRoot, '小说A'), { recursive: true })
    const recordsPath = await writeRecords([
      { id: '小说A', name: '小说A', path: join(workspaceRoot, '小说A'), createdAt: '2024-01-01T00:00:00.000Z', lastOpenedAt: null },
    ])
    await touchNovelOpened('小说A', recordsPath)
    const after = JSON.parse(await readFile(recordsPath, 'utf-8')) as { novels: Array<{ id: string; lastOpenedAt: string | null }> }
    const record = after.novels.find(n => n.id === '小说A')!
    // 刷新为 ISO 时间串（晚于创建时间的当前时刻）
    expect(typeof record.lastOpenedAt).toBe('string')
    expect(Date.parse(record.lastOpenedAt!)).toBeGreaterThan(0)
  })

  it('记录缺失时静默返回且不写盘（尽力而为，不阻断开窗）', async () => {
    const recordsPath = await writeRecords([])
    const before = await readFile(recordsPath, 'utf-8')
    await expect(touchNovelOpened('不存在', recordsPath)).resolves.toBeUndefined()
    expect(await readFile(recordsPath, 'utf-8')).toBe(before)
  })

  it('记录文件损坏时留痕不抛出', async () => {
    const recordsPath = join(workspaceRoot, 'corrupt-records.json')
    await writeFile(recordsPath, 'not-json{{{', 'utf-8')
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    try {
      await expect(touchNovelOpened('任意', recordsPath)).resolves.toBeUndefined()
      expect(errSpy).toHaveBeenCalledTimes(1)
    } finally {
      errSpy.mockRestore()
    }
  })

  it('工作空间标准记录路径（.inkmind/novels.json）同样生效', async () => {
    // createNovel 与 touch 显式传工作空间标准路径（recordsPath 必填后的常规形态）
    const created = await createNovel(workspaceRoot, { name: '默认路径' }, recordsPath)
    await touchNovelOpened(created.id, recordsPath)
    const novels = await listNovels(workspaceRoot, recordsPath)
    const found = novels.find(n => n.id === created.id)!
    expect(typeof found.lastOpenedAt).toBe('string')
  })

  it('出厂结构收敛抛错：留痕且不阻断开窗（记录已刷新的 lastOpenedAt 保留）', async () => {
    await mkdir(join(workspaceRoot, '小说B'), { recursive: true })
    const recordsPath = await writeRecords([
      { id: '小说B', name: '小说B', path: join(workspaceRoot, '小说B'), createdAt: '2024-01-01T00:00:00.000Z', lastOpenedAt: null },
    ])
    // 收敛故障注入点 = 出厂结构收敛入口（开窗后的兜底清理，不是开窗主链）
    const convergeModule = await import('../../../src/main/fs/novel-structure-converge.js')
    const convergeSpy = vi.spyOn(convergeModule, 'convergeNovelStructure').mockRejectedValue(new Error('收敛桩故障'))
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    try {
      await expect(touchNovelOpened('小说B', recordsPath)).resolves.toBeUndefined()
      expect(convergeSpy).toHaveBeenCalledTimes(1)
      expect(errSpy).toHaveBeenCalledWith('[novel-ops] 出厂结构收敛失败（不阻断开窗）:', expect.any(Error))
    } finally {
      errSpy.mockRestore()
      convergeSpy.mockRestore()
    }
    // 记录刷新先于收敛完成：收敛失败不牵连「上次打开时间」的落盘结果
    const after = JSON.parse(await readFile(recordsPath, 'utf-8')) as { novels: Array<{ lastOpenedAt: string | null }> }
    expect(Date.parse(after.novels[0].lastOpenedAt!)).toBeGreaterThan(0)
  })
})

describe('createNovel（补充）', () => {
  it("展示名 '.' 原样落记录（书号解耦：名称不再进路径，孤儿记录守卫移入 validateNovelId）", async () => {
    const novel = await createNovel(workspaceRoot, { name: ' . ' }, recordsPath)
    expect(novel.name).toBe('.')
    expect(basename(novel.path)).toMatch(/^nv-[0-9a-f]{16}$/)
  })

  it('名称内嵌 \\0 被拒绝', async () => {
    await expect(createNovel(workspaceRoot, { name: 'a\0b' }, recordsPath)).rejects.toThrow('小说名称无效')
  })

  it('author 字符串 trim 后落记录，列表透传', async () => {
    const novel = await createNovel(workspaceRoot, { name: '带作者', author: '  李四  ' }, recordsPath)
    expect(novel.author).toBe('李四')
    const novels = await listNovels(workspaceRoot, recordsPath)
    expect(novels.find(n => n.id === novel.id)!.author).toBe('李四')
  })
})

describe('deleteNovel（补充）', () => {
  it("ID '.' 被拒绝且工作空间根完好", async () => {
    await writeFile(join(workspaceRoot, 'root-file.md'), '内容', 'utf-8')
    await expect(deleteNovel(workspaceRoot, '.', true, recordsPath)).rejects.toThrow('无效的小说 ID')
    expect(existsSync(join(workspaceRoot, 'root-file.md'))).toBe(true)
  })
})

describe('isValidNovelId（布尔形态守卫）', () => {
  it('合法 ID 返回 true；非法形态返回 false（与 validateNovelId 单一规则来源）', () => {
    expect(isValidNovelId('合法小说')).toBe(true)
    // 空串 / 单点 / 保留目录名 / 路径遍历符 / 内嵌 NUL 一律 false
    expect(isValidNovelId('')).toBe(false)
    expect(isValidNovelId('.')).toBe(false)
    expect(isValidNovelId('.inkmind')).toBe(false)
    expect(isValidNovelId('../escape')).toBe(false)
    expect(isValidNovelId('a\0b')).toBe(false)
  })
})
