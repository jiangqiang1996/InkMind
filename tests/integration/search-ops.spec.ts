/**
 * 集成测试：全局查找/替换（search-ops + 真实临时文件系统）
 *
 * 覆盖设计契约：
 * - 作用域单一事实源 = readTree 展平（.inkmind/、符号链接、非 md/txt 不可达；根目录文件可达）
 * - File mask include/exclude/伪造串不扩界
 * - 正则：跨行命中、m flag、非法正则中文错误、空匹配防死循环
 * - 整词：Unicode 环视（中文整词成立）
 * - 替换：$1 反向引用、excludes 按 index 剔除、锁定 skipped、交集外路径拒绝、newContent 与磁盘一致
 * - 替换版本 CAS：必须回传搜索发布的 revisions；缺版本/版本漂移整文件拒绝，写入缝按 expectedContent 复核
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtemp, mkdir, writeFile, readFile, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { rmWithRetry } from '../helpers/cleanup'

vi.mock('electron', () => ({
  ipcMain: { handle: vi.fn() },
  app: { getPath: vi.fn(() => 'C:/inkmind-fake-userdata') },
  safeStorage: { isEncryptionAvailable: vi.fn(() => false) },
}))

import { searchInFiles, replaceInFiles } from '../../src/main/fs/search-ops.js'
import { writeFile as writeWorkspaceFile } from '../../src/main/fs/file-ops.js'
import type { ReplaceInFilesInput, SearchFileRevision } from '../../src/shared/types/search.js'

/** 替换落盘缝：测试以真实 file-ops.writeFile 承接，并按 expectedContent 复核
 *  （生产链路为版本仓库 write 的内容 CAS，此处同构保留漂移拒绝语义） */
const write = async (filePath: string, content: string, expectedContent: string): Promise<void> => {
  const onDisk = await readFile(join(cwd, filePath), 'utf-8').catch(() => null)
  if (onDisk !== expectedContent) throw new Error('文件已被外部修改，版本 CAS 拒绝')
  await writeWorkspaceFile(cwd, filePath, content)
}

let root: string
let cwd: string

/** 按真实搜索取回版本快照（渲染端回传 revisions 的同构来源） */
async function revisionsOf(
  paths: string[],
  input: Partial<ReplaceInFilesInput> = {},
): Promise<Array<{ path: string; revision: SearchFileRevision }>> {
  const result = await searchInFiles(cwd, {
    query: input.query ?? '目标词',
    mode: 'replace',
    replacement: input.replacement ?? '新词',
    ...(input.mask === undefined ? {} : { mask: input.mask }),
    ...(input.regex === undefined ? {} : { regex: input.regex }),
  })
  const revisions: Array<{ path: string; revision: SearchFileRevision }> = []
  for (const path of paths) {
    const file = result.files.find(item => item.path === path)
    if (file) revisions.push({ path, revision: file.revision })
  }
  return revisions
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'inkmind-int-search-'))
  cwd = join(root, '小说A')
  for (const dir of ['正文', '总纲', '卷纲', '章纲', '设计', '资料库', '.inkmind']) {
    await mkdir(join(cwd, dir), { recursive: true })
  }
})

afterEach(async () => {
  await rmWithRetry(root).catch(() => {
    console.warn(`[search-ops] 临时目录清理失败，泄漏路径: ${root}`)
  })
})

/** 写入 status.json 锁定指定文件（StatusStore.load 真实读取） */
async function lockFiles(paths: string[]): Promise<void> {
  const files: Record<string, { status: string; updatedAt: string }> = {}
  for (const path of paths) files[path] = { status: 'locked', updatedAt: new Date().toISOString() }
  await writeFile(join(cwd, '.inkmind', 'status.json'), JSON.stringify({ schemaVersion: 3, files }), 'utf-8')
}

describe('searchInFiles 作用域', () => {
  it('仅搜索 readTree 可见的 md/txt：.inkmind、符号链接、其他扩展名不可达（根目录 md 可达）', async () => {
    await writeFile(join(cwd, '正文', '第一章.txt'), '目标词出现', 'utf-8')
    await writeFile(join(cwd, '.inkmind', 'status.json'), '{"schemaVersion":3,"files":{},"directories":{}}', 'utf-8')
    await writeFile(join(cwd, '.inkmind', 'notes.md'), '目标词出现', 'utf-8')
    await writeFile(join(cwd, '根目录杂项.md'), '目标词出现', 'utf-8')
    await writeFile(join(cwd, '资料库', 'image.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]), 'utf-8')
    await writeFile(join(cwd, '资料库', '目标词出现.png'), '目标词出现', 'utf-8')
    // 符号链接指向工作区外真实文件：buildSubTree 过滤，搜索不可达
    const outside = join(root, '外部文件.md')
    await writeFile(outside, '目标词出现', 'utf-8')
    await symlink(outside, join(cwd, '资料库', 'link.md'), 'file').catch(() => {
      // Windows 无符号链接权限时跳过该项（其余断言不受影响）
    })

    const result = await searchInFiles(cwd, { query: '目标词', mode: 'find' })
    expect(result.files.map(f => f.path).sort()).toEqual(['正文/第一章.txt', '根目录杂项.md'].sort())
  })

  it('卷纲目录存在时同属搜索作用域（readTree 不再按类型过滤）', async () => {
    await writeFile(join(cwd, '卷纲', '第一卷.md'), '目标词', 'utf-8')
    await writeFile(join(cwd, '正文', 'a.txt'), '目标词', 'utf-8')
    const result = await searchInFiles(cwd, { query: '目标词', mode: 'find' })
    expect(result.files.map(f => f.path).sort()).toEqual(['卷纲/第一卷.md', '正文/a.txt'])
  })
})

describe('searchInFiles File mask', () => {
  beforeEach(async () => {
    await writeFile(join(cwd, '正文', '第一章.txt'), '目标词', 'utf-8')
    await writeFile(join(cwd, '设计', '设定.md'), '目标词', 'utf-8')
    await writeFile(join(cwd, '资料库', '素材.md'), '目标词', 'utf-8')
  })

  it('exclude 优先：!资料库/ 剔除该目录', async () => {
    const result = await searchInFiles(cwd, { query: '目标词', mode: 'find', mask: '!资料库/*' })
    expect(result.files.map(f => f.path).sort()).toEqual(['正文/第一章.txt', '设计/设定.md'])
  })

  it('include 按文件名匹配：*.txt 仅收 txt', async () => {
    const result = await searchInFiles(cwd, { query: '目标词', mode: 'find', mask: '*.txt' })
    expect(result.files.map(f => f.path)).toEqual(['正文/第一章.txt'])
  })

  it('include 含 / 按全路径匹配', async () => {
    const result = await searchInFiles(cwd, { query: '目标词', mode: 'find', mask: '设计/*' })
    expect(result.files.map(f => f.path)).toEqual(['设计/设定.md'])
  })

  it('伪造 mask 不扩界：include 全指向作用域外时结果为空，.inkmind 文件绝不出现', async () => {
    await writeFile(join(cwd, '.inkmind', 'hidden.md'), '目标词', 'utf-8')
    const result = await searchInFiles(cwd, { query: '目标词', mode: 'find', mask: '../**,.inkmind/*' })
    // mask 只能收窄作用域：include 规则匹配不到任何 readTree 可见文件 → 零结果
    expect(result.files).toEqual([])
  })
})

describe('searchInFiles 匹配语义', () => {
  it('大小写敏感开关', async () => {
    await writeFile(join(cwd, '正文', 'a.txt'), 'Hello HELLO hello', 'utf-8')
    const insensitive = await searchInFiles(cwd, { query: 'hello', mode: 'find' })
    expect(insensitive.files[0].matchCount).toBe(3)
    const sensitive = await searchInFiles(cwd, { query: 'hello', mode: 'find', caseSensitive: true })
    expect(sensitive.files[0].matchCount).toBe(1)
  })

  it('整词匹配对中文成立：「眼」整词不命中「眼睛」，命中独立「眼」', async () => {
    await writeFile(join(cwd, '正文', 'a.txt'), '眼睛\n眼\n眼帘', 'utf-8')
    const result = await searchInFiles(cwd, { query: '眼', mode: 'find', wholeWord: true })
    // 中文整词环视以 \p{L} 为界：「眼睛」「眼帘」中眼后接字母被拒，独立「眼」行命中
    expect(result.files[0].matchCount).toBe(1)
  })

  it('正则跨行命中：line-endLine 换算正确，preview 换行渲染为 ⏎', async () => {
    await writeFile(join(cwd, '正文', 'a.txt'), '第一行\n闭上眼\n深吸一口气\n缓缓说道\n末行', 'utf-8')
    const result = await searchInFiles(cwd, { query: '闭上眼[\\s\\S]*?说道', mode: 'find', regex: true })
    const match = result.files[0].matches[0]
    expect(result.files[0].matchCount).toBe(1)
    expect(match.line).toBe(2)
    expect(match.endLine).toBe(4)
    expect(match.preview.match).toContain('⏎')
    expect(match.from).toBe(4)
  })

  it('正则 m flag：^ 匹配行首', async () => {
    await writeFile(join(cwd, '正文', 'a.txt'), '行一开头\n行二开头', 'utf-8')
    const result = await searchInFiles(cwd, { query: '^行.开头', mode: 'find', regex: true })
    expect(result.files[0].matchCount).toBe(2)
    expect(result.files[0].matches[1].line).toBe(2)
  })

  it('非法正则抛中文错误', async () => {
    await writeFile(join(cwd, '正文', 'a.txt'), '内容', 'utf-8')
    await expect(searchInFiles(cwd, { query: '([', mode: 'find', regex: true }))
      .rejects.toThrow('正则表达式无效')
  })

  it('空匹配正则不死循环', async () => {
    await writeFile(join(cwd, '正文', 'a.txt'), 'abc', 'utf-8')
    const result = await searchInFiles(cwd, { query: 'x*', mode: 'find', regex: true })
    // x* 在每个位置空匹配：a,b,c 前后 4 个空位
    expect(result.files[0].matchCount).toBe(4)
  })

  it('纯文本模式 query 中的正则元字符按字面匹配', async () => {
    await writeFile(join(cwd, '正文', 'a.txt'), 'a.c a+c', 'utf-8')
    const result = await searchInFiles(cwd, { query: 'a.c', mode: 'find' })
    expect(result.files[0].matchCount).toBe(1)
  })

  it('replace 模式返回逐命中替换预览（含 $1 反向引用）', async () => {
    await writeFile(join(cwd, '正文', 'a.txt'), '（甲）与（乙）', 'utf-8')
    const result = await searchInFiles(cwd, {
      query: '（(.)）', mode: 'replace', replacement: '[$1]', regex: true,
    })
    expect(result.files[0].matches.map(m => m.replacedPreview)).toEqual(['[甲]', '[乙]'])
  })

  it('锁定文件结果携带 locked 标记（查找仍展示）', async () => {
    await writeFile(join(cwd, '正文', 'a.txt'), '目标词', 'utf-8')
    await lockFiles(['正文/a.txt'])
    const result = await searchInFiles(cwd, { query: '目标词', mode: 'find' })
    expect(result.files[0].locked).toBe(true)
  })
})

describe('replaceInFiles', () => {
  it('替换落盘且 newContent 与磁盘一致；$1 反向引用展开', async () => {
    await writeFile(join(cwd, '正文', 'a.txt'), '（甲）与（乙）', 'utf-8')
    const revisions = await revisionsOf(['正文/a.txt'], { query: '（(.)）', regex: true, replacement: '[$1]' })
    const result = await replaceInFiles(cwd, {
      query: '（(.)）', regex: true, replacement: '[$1]', paths: ['正文/a.txt'], revisions,
    }, write)
    expect(result.results[0]).toMatchObject({ path: '正文/a.txt', status: 'replaced', replacements: 2, newContent: '[甲]与[乙]' })
    expect(result.results[0].revision?.contentHash).toBeTypeOf('string')
    expect(await readFile(join(cwd, '正文', 'a.txt'), 'utf-8')).toBe('[甲]与[乙]')
  })

  it('excludes 按 index 精确剔除：仅替换未排除命中', async () => {
    await writeFile(join(cwd, '正文', 'a.txt'), '眼 眼 眼', 'utf-8')
    const revisions = await revisionsOf(['正文/a.txt'], { query: '眼', replacement: '目' })
    const result = await replaceInFiles(cwd, {
      query: '眼', replacement: '目', paths: ['正文/a.txt'], revisions,
      excludes: [{ path: '正文/a.txt', index: 1 }],
    }, write)
    expect(result.results[0].replacements).toBe(2)
    expect(await readFile(join(cwd, '正文', 'a.txt'), 'utf-8')).toBe('目 眼 目')
  })

  it('锁定文件 skipped 且磁盘不变', async () => {
    await writeFile(join(cwd, '正文', 'a.txt'), '目标词', 'utf-8')
    const revisions = await revisionsOf(['正文/a.txt'])
    await lockFiles(['正文/a.txt'])
    const result = await replaceInFiles(cwd, { query: '目标词', replacement: '新词', paths: ['正文/a.txt'], revisions }, write)
    expect(result.results[0]).toEqual({ path: '正文/a.txt', status: 'skipped', reason: '锁定' })
    expect(await readFile(join(cwd, '正文', 'a.txt'), 'utf-8')).toBe('目标词')
  })

  it('交集外路径（伪造 ../、.inkmind、树外文件）skipped 且零写入', async () => {
    await writeFile(join(cwd, '.inkmind', 'status.json'), '{"schemaVersion":3,"files":{},"directories":{}}', 'utf-8')
    const result = await replaceInFiles(cwd, {
      query: 'schemaVersion', replacement: 'hacked',
      paths: ['.inkmind/status.json', '根目录杂项.md', '资料库/x.png'],
    }, write)
    expect(result.results.map(r => ({ path: r.path, status: r.status, reason: r.reason }))).toEqual([
      { path: '.inkmind/status.json', status: 'skipped', reason: '不在作用域' },
      { path: '根目录杂项.md', status: 'skipped', reason: '不在作用域' },
      { path: '资料库/x.png', status: 'skipped', reason: '不在作用域' },
    ])
    expect(await readFile(join(cwd, '.inkmind', 'status.json'), 'utf-8')).toBe('{"schemaVersion":3,"files":{},"directories":{}}')
  })

  it('已删除文件 skipped：已不存在', async () => {
    const result = await replaceInFiles(cwd, { query: 'x', replacement: 'y', paths: ['正文/幽灵.txt'] }, write)
    expect(result.results[0]).toMatchObject({ path: '正文/幽灵.txt', status: 'skipped' })
    // 作用域交集先行：磁盘无此文件时 readTree 不含它 → 不在作用域
    expect(result.results[0].reason).toBe('不在作用域')
  })

  it('替换范围被 visibleLimits 收敛为 0：skipped 无命中，不落盘', async () => {
    await writeFile(join(cwd, '正文', 'a.txt'), '目标词', 'utf-8')
    const revisions = await revisionsOf(['正文/a.txt'])
    const result = await replaceInFiles(cwd, {
      query: '目标词', replacement: '新词', paths: ['正文/a.txt'], revisions,
      visibleLimits: [{ path: '正文/a.txt', limit: 0 }],
    }, write)
    expect(result.results[0]).toMatchObject({ path: '正文/a.txt', status: 'skipped', reason: '无命中' })
    expect(await readFile(join(cwd, '正文', 'a.txt'), 'utf-8')).toBe('目标词')
  })

  it('跨行命中替换：多行区间整体替换', async () => {
    await writeFile(join(cwd, '正文', 'a.txt'), '前\n旧上\n旧下\n后', 'utf-8')
    const revisions = await revisionsOf(['正文/a.txt'], { query: '旧上\\n旧下', regex: true, replacement: '新' })
    const result = await replaceInFiles(cwd, {
      query: '旧上\\n旧下', regex: true, replacement: '新', paths: ['正文/a.txt'], revisions,
    }, write)
    expect(result.results[0].replacements).toBe(1)
    expect(await readFile(join(cwd, '正文', 'a.txt'), 'utf-8')).toBe('前\n新\n后')
  })

  it('替换后字数缓存失效：readTree 重算 wordCount', async () => {
    await writeFile(join(cwd, '正文', 'a.txt'), '一二三', 'utf-8')
    const { readTree } = await import('../../src/main/fs/file-ops.js')
    const before = await readTree(cwd)
    const bodyBefore = before.find(n => n.path === '正文')?.children?.[0]
    expect(bodyBefore?.wordCount).toBe(3)
    const revisions = await revisionsOf(['正文/a.txt'], { query: '一二三', replacement: '四五六七八' })
    await replaceInFiles(cwd, { query: '一二三', replacement: '四五六七八', paths: ['正文/a.txt'], revisions }, write)
    const after = await readTree(cwd)
    const bodyAfter = after.find(n => n.path === '正文')?.children?.[0]
    expect(bodyAfter?.wordCount).toBe(5)
  })

  it('mask 参与替换作用域：exclude 目录内文件不可替换', async () => {
    await writeFile(join(cwd, '正文', 'a.txt'), '目标词', 'utf-8')
    await writeFile(join(cwd, '资料库', 'b.md'), '目标词', 'utf-8')
    const revisions = await revisionsOf(['正文/a.txt', '资料库/b.md'], { mask: '!资料库/*' })
    const result = await replaceInFiles(cwd, {
      query: '目标词', replacement: '新词', mask: '!资料库/*',
      paths: ['正文/a.txt', '资料库/b.md'], revisions,
    }, write)
    const byPath = new Map(result.results.map(r => [r.path, r]))
    expect(byPath.get('正文/a.txt')?.status).toBe('replaced')
    expect(byPath.get('资料库/b.md')).toMatchObject({ status: 'skipped', reason: '不在作用域' })
    expect(await readFile(join(cwd, '资料库', 'b.md'), 'utf-8')).toBe('目标词')
  })

  it('缺版本快照整文件拒绝：提示重新搜索，磁盘零写入', async () => {
    await writeFile(join(cwd, '正文', 'a.txt'), '目标词', 'utf-8')
    const result = await replaceInFiles(cwd, { query: '目标词', replacement: '新词', paths: ['正文/a.txt'] }, write)
    expect(result.results[0]).toEqual({ path: '正文/a.txt', status: 'skipped', reason: '缺少文件版本，请重新搜索' })
    expect(await readFile(join(cwd, '正文', 'a.txt'), 'utf-8')).toBe('目标词')
  })

  it('搜索后文件漂移整文件拒绝：回传观察到的版本，磁盘零写入', async () => {
    await writeFile(join(cwd, '正文', 'a.txt'), '目标词', 'utf-8')
    const revisions = await revisionsOf(['正文/a.txt'])
    // 搜索后、用户确认前窗口：外部改写同长度内容（size 不变，仅 contentHash 变化）
    await writeFile(join(cwd, '正文', 'a.txt'), '目标云', 'utf-8')
    const result = await replaceInFiles(cwd, { query: '目标词', replacement: '新词', paths: ['正文/a.txt'], revisions }, write)
    expect(result.results[0]).toMatchObject({ path: '正文/a.txt', status: 'skipped', reason: '文件已变化，请重新搜索' })
    expect(result.results[0].revision?.contentHash).not.toBe(revisions[0].revision.contentHash)
    expect(await readFile(join(cwd, '正文', 'a.txt'), 'utf-8')).toBe('目标云')
  })
})
