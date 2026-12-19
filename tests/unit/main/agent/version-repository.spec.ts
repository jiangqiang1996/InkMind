import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, readFile, writeFile, mkdir, unlink, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import fs from 'node:fs'
import git from 'isomorphic-git'
import { VersionRepository } from '../../../../src/main/agent/version-repository.js'
import { StatusStore } from '../../../../src/main/fs/status-store.js'
import { C } from '../../../../src/shared/app-config.js'
import { rmWithRetry } from '../../../helpers/cleanup'

// 部分成功哨兵前缀（与 version-repository 抛错同源 defaults/constants.json uiMessages.writeOkHistoryFailed）
const WRITE_OK_HISTORY_FAILED = C().uiMessages.writeOkHistoryFailed

vi.mock('electron', () => ({ app: { getAppPath: () => process.cwd() } }))

let cwd: string
let repository: VersionRepository
beforeEach(async () => {
  cwd = await mkdtemp(join(tmpdir(), 'inkmind-version-'))
  repository = new VersionRepository(cwd, '小说')
})
afterEach(async () => {
  vi.restoreAllMocks()
  await rmWithRetry(cwd)
})

describe('持久化版本仓库', () => {
  it('初始化为空，重建服务后保留真实行级差异与安全回滚', async () => {
    await repository.initialize()
    expect((await repository.listVersions()).items).toEqual([])
    await mkdir(join(cwd, '正文'))
    await writeFile(join(cwd, '正文/第一章.txt'), '旧句\n相同行\n')
    const change = await repository.write({ filePath: '正文/第一章.txt', content: '新句\n相同行\n', source: 'ai', taskId: 'task' })
    repository = new VersionRepository(cwd, '小说')
    // source='ai' 写入正文经装配器施加标题行/唯一空行/全角缩进（落盘 chokepoint，见 shared/body-format），
    // 故行级差异按装配后的 3 行正文计
    expect((await repository.listVersions()).items).toMatchObject([{ versionId: change!.versionId, addedLines: 3, removedLines: 2, isCurrent: true }])
    expect(await repository.getVersionDiff(change!.versionId)).toMatchObject({ beforeContent: '旧句\n相同行\n', afterContent: '新句\n\n　　相同行\n' })
    const result = await repository.rollbackVersion(change!.versionId)
    expect(result.success).toBe(true)
    expect(await readFile(join(cwd, '正文/第一章.txt'), 'utf-8')).toBe('旧句\n相同行\n')
    expect((await repository.listVersions()).items.map(item => item.source)).toEqual(['rollback', 'ai'])
  })

  it('漂移时保留磁盘，强制回滚前保护手动改动', async () => {
    const change = await repository.write({ filePath: '正文/第一章.txt', content: 'AI', source: 'ai' })
    await writeFile(join(cwd, '正文/第一章.txt'), '手动')
    // 文件名解析不出章号（`第一章.txt` 不是约定文件名）→ 标题行不补序号，模型首行原样作标题
    expect(await repository.rollbackVersion(change!.versionId)).toEqual({ success: false, reason: 'working-tree-changed', currentContent: '手动', targetContent: '', baseContent: 'AI\n\n' })
    expect(await readFile(join(cwd, '正文/第一章.txt'), 'utf-8')).toBe('手动')
    await repository.rollbackVersion(change!.versionId, true)
    const versions = (await repository.listVersions()).items
    expect(versions.map(item => item.source)).toEqual(['rollback', 'user', 'ai'])
    expect((await repository.getVersionDiff(versions[1].versionId)).afterContent).toBe('手动')
    await repository.rollbackVersion(versions[0].versionId)
    expect(await readFile(join(cwd, '正文/第一章.txt'), 'utf-8')).toBe('手动')
  })

  it('跨实例串行并发写入，空保存跳过且分页无重复', async () => {
    const second = new VersionRepository(cwd, '小说')
    await Promise.all([
      repository.write({ filePath: '正文/一.txt', content: '一', source: 'user' }),
      second.write({ filePath: '正文/二.txt', content: '二', source: 'ai' }),
      repository.write({ filePath: '正文/一.txt', content: '三', source: 'user' }),
    ])
    expect(await repository.write({ filePath: '正文/一.txt', content: '三', source: 'user' })).toBeUndefined()
    const first = await repository.listVersions({ limit: 2 })
    const last = await second.listVersions({ limit: 2, cursor: first.nextCursor })
    expect([...first.items, ...last.items].map(item => item.filePath)).toEqual(['正文/一.txt', '正文/二.txt', '正文/一.txt'])
    expect(last.nextCursor).toBeUndefined()
    expect(await readFile(join(cwd, '正文/一.txt'), 'utf-8')).toBe('三')
  })

  it('队列按物理仓库键控：不同工作区互不排队，同目录异书号共用一把锁', async () => {
    const otherCwd = await mkdtemp(join(tmpdir(), 'inkmind-version-other-'))
    try {
      // 不同工作区 + 同一书号：两个 gitdir 各自独立，并发写不得互相排队或串账
      const other = new VersionRepository(otherCwd, '小说')
      await Promise.all([
        repository.write({ filePath: '正文/本地.txt', content: '本地', source: 'user' }),
        other.write({ filePath: '正文/外部.txt', content: '外部', source: 'user' }),
      ])
      expect((await repository.listVersions()).items.map(item => item.filePath)).toEqual(['正文/本地.txt'])
      expect((await other.listVersions()).items.map(item => item.filePath)).toEqual(['正文/外部.txt'])

      // 同一目录 + 不同书号：两者共用同一 gitdir，必须串行落在同一条提交链上
      // （并发 init 写 HEAD 与 commit 读 HEAD 交错会让提交读到 null 而失败）
      const alias = new VersionRepository(cwd, '别名')
      await Promise.all([
        alias.write({ filePath: '正文/别名.txt', content: '别名', source: 'user' }),
        repository.write({ filePath: '正文/共享.txt', content: '共享', source: 'user' }),
      ])
      // 共享 gitdir 的两条写入落在同一条提交链上（含本用例前半段在 cwd 内的本地写入）
      expect(new Set((await repository.listVersions()).items.map(item => item.filePath)))
        .toEqual(new Set(['正文/本地.txt', '正文/别名.txt', '正文/共享.txt']))
      expect(await readFile(join(cwd, '正文/别名.txt'), 'utf-8')).toBe('别名')
    } finally {
      await rmWithRetry(otherCwd)
    }
  })

  it('仅追踪正文路径并使用固定本地作者，拒绝超出分页上限', async () => {
    await mkdir(join(cwd, 'models'), { recursive: true })
    await writeFile(join(cwd, 'models', 'secret.json'), '{"token":"do-not-track"}')
    const change = await repository.write({ filePath: '正文/作者.txt', content: '内容', source: 'ai' })
    const options = { fs, dir: cwd, gitdir: repository.gitdir }
    const commit = await git.readCommit({ ...options, oid: change!.versionId })
    expect(commit.commit.author).toMatchObject({ name: 'InkMind', email: 'inkmind@local' })
    expect(commit.commit.message.split('\n')[0]).toBe('AI写入：正文/作者.txt')
    expect(await git.listFiles({ ...options, ref: 'HEAD' })).toEqual(['正文/作者.txt'])
    await expect(repository.listVersions({ limit: 100000 })).rejects.toThrow()
  })

  it('目标文件删除后仍可恢复，并创建新的回滚节点', async () => {
    await mkdir(join(cwd, '正文'))
    await writeFile(join(cwd, '正文/删除.txt'), '原始内容')
    const change = await repository.write({ filePath: '正文/删除.txt', content: '', source: 'ai' })
    await unlink(join(cwd, '正文/删除.txt'))
    await rm(join(cwd, '正文'), { recursive: true })
    const result = await repository.rollbackVersion(change!.versionId)
    expect(result.success).toBe(true)
    expect(await readFile(join(cwd, '正文/删除.txt'), 'utf-8')).toBe('原始内容')
    expect((await repository.listVersions()).items[0].source).toBe('rollback')
  })

  it('按文件过滤保留当前节点，游标仅在所属文件列表中有效', async () => {
    const first = await repository.write({ filePath: '正文/一.txt', content: '初稿', source: 'ai' })
    const second = await repository.write({ filePath: '正文/一.txt', content: '初稿\n续写', source: 'ai', operation: 'append' })
    await repository.write({ filePath: '正文/二.txt', content: '另一章', source: 'user' })
    const page = await repository.listVersions({ filePath: '正文/一.txt', limit: 1 })
    expect(page.items).toMatchObject([{ versionId: second!.versionId, isCurrent: true, operation: 'append' }])
    const next = await repository.listVersions({ filePath: '正文/一.txt', cursor: page.nextCursor, limit: 1 })
    expect(next.items).toMatchObject([{ versionId: first!.versionId, isCurrent: false }])
    await expect(repository.listVersions({ filePath: '正文/二.txt', cursor: first!.versionId })).rejects.toThrow()
    await repository.rollbackVersion(second!.versionId)
    // 回滚 second 即回到 first 的装配态（rollbackVersion 撤销的是该版本本身）
    expect(await readFile(join(cwd, '正文/一.txt'), 'utf-8')).toBe('第1章 初稿\n\n')
  })

  it('来源筛选服务端过滤，文件统计忽略 filePath 过滤并随来源收窄', async () => {
    const aiFirst = await repository.write({ filePath: '正文/一.txt', content: 'AI 初稿', source: 'ai', taskId: 't1' })
    await repository.write({ filePath: '正文/二.txt', content: '另一章', source: 'user' })
    const aiSecond = await repository.write({ filePath: '正文/一.txt', content: 'AI 初稿\n续写', source: 'ai', taskId: 't1' })
    const aiOnly = await repository.listVersions({ source: 'ai' })
    expect(aiOnly.items.map(item => item.versionId)).toEqual([aiSecond!.versionId, aiFirst!.versionId])
    // 文件统计忽略 filePath 过滤：选中单文件后左栏仍列出全部候选，最新变更文件在前
    const scoped = await repository.listVersions({ filePath: '正文/一.txt' })
    expect(scoped.items).toHaveLength(2)
    expect(scoped.files.map(stat => [stat.filePath, stat.count])).toEqual([['正文/一.txt', 2], ['正文/二.txt', 1]])
    expect(scoped.files[0].latestTimestamp).toBe(scoped.items[0].timestamp)
    // 来源筛选下统计口径同步收窄：ai 筛选时只有 user 版本的 二.txt 不进统计
    const aiScoped = await repository.listVersions({ source: 'ai', filePath: '正文/一.txt' })
    expect(aiScoped.files).toEqual([{ filePath: '正文/一.txt', count: 2, latestTimestamp: aiScoped.items[0].timestamp }])
  })

  it('索引损坏或写入失败时提交保留，重建服务从日志恢复完整历史', async () => {
    await repository.write({ filePath: '正文/一.txt', content: '版本一', source: 'ai' })
    const indexPath = join(repository.gitdir, 'versions.json')
    await writeFile(indexPath, '{损坏')
    repository = new VersionRepository(cwd, '小说')
    expect((await repository.listVersions()).items).toMatchObject([{ source: 'ai', filePath: '正文/一.txt' }])
    await unlink(indexPath)
    await mkdir(indexPath)
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const second = await repository.write({ filePath: '正文/一.txt', content: '版本二', source: 'user' })
    repository = new VersionRepository(cwd, '小说')
    expect((await repository.listVersions()).items.map(item => item.source)).toEqual(['user', 'ai'])
    expect((await repository.getVersionDiff(second!.versionId)).afterContent).toBe('版本二')
  })

  it('对象损坏或版本不存在时回滚保留当前磁盘内容', async () => {
    const change = await repository.write({ filePath: '正文/一.txt', content: '保留正文', source: 'ai' })
    await expect(repository.rollbackVersion('0'.repeat(40))).rejects.toThrow()
    const { commit } = await git.readCommit({ fs, dir: cwd, gitdir: repository.gitdir, oid: change!.versionId })
    await writeFile(join(repository.gitdir, 'objects', commit.tree.slice(0, 2), commit.tree.slice(2)), '对象损坏')
    await expect(repository.rollbackVersion(change!.versionId)).rejects.toThrow()
    expect(await readFile(join(cwd, '正文/一.txt'), 'utf-8')).toBe('第1章 保留正文\n\n')
  })

  it('历史提交失败仍保留已写正文，后续文件提交包含自身变更', async () => {
    await repository.initialize()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(git, 'commit').mockRejectedValueOnce(new Error('对象写入失败'))
    await expect(repository.write({ filePath: '正文/失败.txt', content: '已写入', source: 'ai' })).rejects.toThrow(WRITE_OK_HISTORY_FAILED)
    expect(await readFile(join(cwd, '正文/失败.txt'), 'utf-8')).toBe('已写入\n\n')
    await repository.write({ filePath: '正文/成功.txt', content: '正常版本', source: 'ai' })
    expect(await git.listFiles({ fs, dir: cwd, gitdir: repository.gitdir, ref: 'HEAD' })).toEqual(['正文/成功.txt'])
    expect((await repository.listVersions()).items.map(item => item.filePath)).toEqual(['正文/成功.txt'])
  })

  it('强制回滚的保护提交失败时保留外部编辑', async () => {
    const change = await repository.write({ filePath: '正文/一.txt', content: 'AI', source: 'ai' })
    await writeFile(join(cwd, '正文/一.txt'), '外部编辑')
    vi.spyOn(git, 'commit').mockRejectedValueOnce(new Error('保护版本写入失败'))
    await expect(repository.rollbackVersion(change!.versionId, true)).rejects.toThrow()
    expect(await readFile(join(cwd, '正文/一.txt'), 'utf-8')).toBe('外部编辑')
    expect((await repository.listVersions()).items.map(item => item.source)).toEqual(['ai'])
  })

  it('失败基线检查释放队列，后续合法写入继续执行', async () => {
    await repository.write({ filePath: '正文/一.txt', content: '当前', source: 'ai' })
    const results = await Promise.allSettled([
      repository.write({ filePath: '正文/一.txt', content: '陈旧覆盖', expectedContent: '旧稿', source: 'ai' }),
      new VersionRepository(cwd, '小说').write({ filePath: '正文/一.txt', content: '合法续写', expectedContent: '第1章 当前\n\n', source: 'ai' }),
    ])
    expect(results.map(result => result.status)).toEqual(['rejected', 'fulfilled'])
    expect(await readFile(join(cwd, '正文/一.txt'), 'utf-8')).toBe('第1章 合法续写\n\n')
    expect((await repository.listVersions()).items).toHaveLength(2)
  })

  it('锁定文件拒绝写入与恢复版本，解锁后恢复', async () => {
    await repository.write({ filePath: '正文/锁定.txt', content: '初稿', source: 'ai' })
    const second = await repository.write({ filePath: '正文/锁定.txt', content: '改稿', source: 'ai' })
    const store = await StatusStore.load(cwd)
    store.setStatus('正文/锁定.txt', 'file', 'locked')
    await store.save(cwd)
    await expect(repository.write({ filePath: '正文/锁定.txt', content: '覆盖', source: 'ai' })).rejects.toThrow(C().uiMessages.entryLocked)
    // force 同样被拒：锁定优先于漂移确认，也不得产生保护提交
    await expect(repository.rollbackVersion(second!.versionId, true)).rejects.toThrow(C().uiMessages.entryLocked)
    expect(await readFile(join(cwd, '正文/锁定.txt'), 'utf-8')).toBe('改稿\n\n')
    expect((await repository.listVersions()).items).toHaveLength(2)
    store.setStatus('正文/锁定.txt', 'file', 'unlocked')
    await store.save(cwd)
    expect(await repository.rollbackVersion(second!.versionId)).toMatchObject({ success: true })
    expect(await readFile(join(cwd, '正文/锁定.txt'), 'utf-8')).toBe('初稿\n\n')
    expect(await repository.write({ filePath: '正文/锁定.txt', content: '再改', source: 'ai' })).toBeDefined()
    expect(await readFile(join(cwd, '正文/锁定.txt'), 'utf-8')).toBe('再改\n\n')
  })

  it('工作流写入车道（source=ai）同样过章纲标题查重闸门：重复标题拒收且磁盘零新增', async () => {
    const outline = C().dirNames.chapterOutline
    const existing = `${outline}/第一卷/0001-起风.md`
    await mkdir(join(cwd, outline, '第一卷'), { recursive: true })
    await writeFile(join(cwd, existing), '已有章纲', 'utf-8')
    const duplicate = `${outline}/第二卷/0012-第十二章 起风.tl`
    // 工作流 writeArtifact 走 versionRepository.write(source='ai') → file-ops.writeFile → 章纲查重闸门。
    await expect(repository.write({ filePath: duplicate, content: '重复标题章纲', source: 'ai', taskId: 'workflow-unit' }))
      .rejects.toThrow('章节标题「起风」已存在')
    // 被拒文件未落盘，也未产生版本记录
    expect(await readFile(join(cwd, duplicate), 'utf-8').catch(() => null)).toBeNull()
    expect((await repository.listVersions()).items).toEqual([])
    // 不同标题的章纲经同一写入车道正常落盘
    expect(await repository.write({ filePath: `${outline}/第二卷/0013-落雨.tl`, content: '新章纲', source: 'ai', taskId: 'workflow-unit' })).toBeDefined()
  })
})
