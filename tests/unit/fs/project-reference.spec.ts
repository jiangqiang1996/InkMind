/**
 * 跨类型新建作品参考资料复制（src/main/fs/project-reference.ts 经 novel-ops.createNovel 入口）：
 * - 小说 → 剧本：复制 设计/总纲/卷纲/章纲/正文/伏笔 到 资料库/来源小说/，写 来源说明.md，源项目不变；
 * - 剧本 → 小说：复制剧本项目顶层设计（剧本设定/角色设计/视觉资产）、总纲、集纲、正文、伏笔到 资料库/来源剧本/，源项目不变；
 * - 同类型来源与不存在的来源拒绝，失败时新项目目录被清理。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { rmWithRetry } from '../../helpers/cleanup'
import { createNovel } from '../../../src/main/fs/novel-ops'

let workspaceRoot: string
let recordsPath: string

beforeEach(async () => {
  workspaceRoot = await mkdtemp(join(tmpdir(), 'inkmind-project-reference-'))
  recordsPath = join(workspaceRoot, '.inkmind', 'novels.json')
})

afterEach(async () => {
  await rmWithRetry(workspaceRoot)
})

describe('跨类型新建作品：复制来源作品必要产物到资料库', () => {
  it('小说 → 剧本：复制小说目录到 资料库/来源小说，写来源说明，源项目不变', async () => {
    const source = await createNovel(workspaceRoot, { name: '源小说', kind: 'novel' }, recordsPath)
    const files: Record<string, string> = {
      '设计/世界观/地理.md': '# 地理设定\n',
      '总纲/总纲.md': '# 总纲\n',
      '卷纲/卷一.md': '# 卷一\n',
      '章纲/0001-开端.md': '# 章纲\n',
      '正文/0001-开端.txt': '第1章 开端\n\n　　正文内容。\n',
      '伏笔/伏笔台账.md': '# 伏笔台账\n',
    }
    for (const [rel, content] of Object.entries(files)) {
      await mkdir(join(source.path, rel, '..'), { recursive: true })
      await writeFile(join(source.path, rel), content, 'utf-8')
    }

    const target = await createNovel(
      workspaceRoot,
      { name: '改编剧本', kind: 'screenplay', sourceNovelId: source.id },
      recordsPath,
    )
    expect(target.kind).toBe('screenplay')
    expect(target.derivedFrom).toEqual({ id: source.id, name: '源小说', kind: 'novel' })
    for (const [rel, content] of Object.entries(files)) {
      const copied = join(target.path, '资料库', '来源小说', rel)
      expect(existsSync(copied), rel).toBe(true)
      expect(await readFile(copied, 'utf-8')).toBe(content)
    }
    const note = await readFile(join(target.path, '资料库', '来源说明.md'), 'utf-8')
    expect(note).toContain('源小说')
    expect(note).toContain(source.id)
    expect(note).toContain('资料库/来源小说/')
    // 元数据目录不随参考复制；源项目保持原样
    expect(existsSync(join(target.path, '资料库', '来源小说', '.inkmind'))).toBe(false)
    expect(await readFile(join(source.path, '正文', '0001-开端.txt'), 'utf-8')).toBe(files['正文/0001-开端.txt'])
  })

  it('剧本 → 小说：复制设计（剧本设定/角色设计/视觉资产）/总纲/集纲/正文/伏笔到 资料库/来源剧本', async () => {
    const source = await createNovel(workspaceRoot, { name: '源剧本', kind: 'screenplay' }, recordsPath)
    const extra: Record<string, string> = {
      '设计/剧本设定/00-剧本设定.md': '# 剧本设定\n',
      '设计/角色设计/角色表.md': '# 剧本角色表\n',
      '设计/视觉资产/角色/沈砚.md': '# 角色：沈砚\n\n## 外形描述\n……\n\n## 音色描述\n……\n',
      '总纲/第1季-总纲.md': '# 第1季 总纲\n',
      '集纲/0001-夜雨.md': '# 0001 夜雨\n本集：一句话。\n',
      '正文/0001-夜雨.script': '〔集〕第1集 夜雨\n\n场1 内景 客栈 夜\n△ 雨打窗棂。\n',
      '伏笔/连续性台账.md': '# 连续性台账\n',
    }
    for (const [rel, content] of Object.entries(extra)) {
      await mkdir(join(source.path, rel, '..'), { recursive: true })
      await writeFile(join(source.path, rel), content, 'utf-8')
    }

    const target = await createNovel(
      workspaceRoot,
      { name: '小说化作品', kind: 'novel', sourceNovelId: source.id },
      recordsPath,
    )
    expect(target.kind).toBe('novel')
    expect(target.derivedFrom).toEqual({ id: source.id, name: '源剧本', kind: 'screenplay' })
    expect(existsSync(join(target.path, '正文'))).toBe(true)
    expect(existsSync(join(target.path, '剧本'))).toBe(false)
    for (const rel of Object.keys(extra)) {
      expect(existsSync(join(target.path, '资料库', '来源剧本', rel)), rel).toBe(true)
      expect(await readFile(join(target.path, '资料库', '来源剧本', rel), 'utf-8')).toBe(extra[rel])
    }
    expect(existsSync(join(target.path, '资料库', '来源剧本', '设计', '剧本设定', '00-剧本设定.md'))).toBe(true)
    const note = await readFile(join(target.path, '资料库', '来源说明.md'), 'utf-8')
    expect(note).toContain('源剧本')
    expect(note).toContain(source.id)
    expect(note).toContain('资料库/来源剧本/')
  })

  it('同类型来源与不存在的来源均拒绝，且失败时不留下新项目目录', async () => {
    const novel = await createNovel(workspaceRoot, { name: '小说甲', kind: 'novel' }, recordsPath)
    await expect(
      createNovel(workspaceRoot, { name: '小说乙', kind: 'novel', sourceNovelId: novel.id }, recordsPath),
    ).rejects.toThrow('与新建作品类型相同')
    await expect(
      createNovel(workspaceRoot, { name: '孤儿', kind: 'screenplay', sourceNovelId: 'ghost-id' }, recordsPath),
    ).rejects.toThrow('来源作品不存在或已从列表移除')
    // 仅原有源项目目录存在
    const { readdir } = await import('node:fs/promises')
    const entries = (await readdir(workspaceRoot)).filter(name => name.startsWith('nv-'))
    expect(entries).toEqual([novel.id])
  })
})
