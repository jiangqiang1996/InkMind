// version-repository 损坏注入与守卫分支补充覆盖（配套 version-repository.spec.ts，同一套真实临时目录 +
// 真实 isomorphic-git 手法）。历史目录的各种损坏形态（目录/文件占位、循环引用、孤儿对象、索引损坏）
// 全部用真实文件系统注入；仅两处沿用既有 spec/仓内既有模式的受控注入：
// - git 方法 spy 拒绝非 Error（真实 fs/git 只会抛 Error，无法产生字符串形态故障）；
// - readdir 定向 EACCES（Windows 无法让一个已存在目录的 readdir 真实失败，junction 会被 dirent 判为链接跳过）。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type * as FsPromises from 'node:fs/promises'
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import fs from 'node:fs'
import git from 'isomorphic-git'
import { VersionRepository, getVersionRepository, releaseVersionRepository } from '../../../../src/main/agent/version-repository.js'
import { isVersionRepoPath, requireVersionId, requireVersionPath } from '../../../../src/main/agent/version-paths.js'
import { C } from '../../../../src/shared/app-config.js'
import { INKMIND_DIR } from '../../../../src/shared/protocol.js'
import { rmWithRetry } from '../../../helpers/cleanup'

// 部分成功哨兵前缀（与 version-repository.spec.ts 同源，取值直读 C()）
const WRITE_OK_HISTORY_FAILED = C().uiMessages.writeOkHistoryFailed

vi.mock('electron', () => ({ app: { getAppPath: () => process.cwd() } }))

// readdir 定向故障注入表：仅对显式登记的路径拒绝（EACCES），其余一律委托真实实现，
// 保证整个 spec 文件的文件系统行为与不 mock 时完全一致
const faults = vi.hoisted(() => ({ readdirPaths: new Set<string>() }))
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof FsPromises>()
  const readdir = ((...args: unknown[]) => {
    const target = String(args[0])
    if (faults.readdirPaths.has(target)) {
      const error = new Error(`EACCES: permission denied, scandir '${target}'`) as NodeJS.ErrnoException
      error.code = 'EACCES'
      return Promise.reject(error)
    }
    return (actual.readdir as (...a: unknown[]) => unknown)(...args)
  }) as typeof actual.readdir
  return { ...actual, readdir }
})

let cwd: string
let repository: VersionRepository
beforeEach(async () => {
  cwd = await mkdtemp(join(tmpdir(), 'inkmind-version-extra-'))
  repository = new VersionRepository(cwd, '小说')
})
afterEach(async () => {
  vi.restoreAllMocks()
  faults.readdirPaths.clear()
  await rmWithRetry(cwd)
})

/** 用真实 git 对象库直写一个提交（HEAD 指向的 main 随之建立），供提交日志损坏场景使用 */
async function rogueCommit(repository: VersionRepository, message: string): Promise<void> {
  const options = { fs, dir: repository.cwd, gitdir: repository.gitdir }
  const blob = await git.writeBlob({ ...options, blob: Buffer.from('x') })
  const tree = await git.writeTree({ ...options, tree: [{ path: 'a.txt', oid: blob, type: 'blob', mode: '100644' }] })
  await git.commit({ ...options, tree, message,
    author: { ...C().versionHistory.author, timestamp: Math.floor(Date.now() / 1000), timezoneOffset: 0 } })
}

/** 带版本标记的提交消息；metadata 覆盖到合法基线元数据上构造各损坏形态。
 *  基线元数据不含书号（当前提交形态：归属由历史目录裁决，不写进提交） */
function rogueMessage(metadata: Record<string, unknown>): string {
  return `AI写入：a.txt${C().paths.versionMarker}${JSON.stringify({
    filePath: 'a.txt', source: 'ai', operation: 'replace',
    timestamp: new Date().toISOString(), addedLines: 1, removedLines: 0,
    beforeOid: '0'.repeat(40), afterOid: '1'.repeat(40), ...metadata })}`
}

describe('路径与标识校验', () => {
  it('isVersionRepoPath 放行工作区内正文/Markdown/JSON 与图格式文本', () => {
    expect(isVersionRepoPath('正文/一.txt')).toBe(true)
    expect(isVersionRepoPath('设定/世界观.MARKDOWN')).toBe(true)
    expect(isVersionRepoPath('资料库/a.json')).toBe(true)
    expect(isVersionRepoPath('设计/角色设计/主角.json')).toBe(true)
    // 图格式同属 JSON 存储：角色关系图必须与角色卡一起进版本仓库
    expect(isVersionRepoPath('设计/角色设计/关系图.rel')).toBe(true)
    expect(isVersionRepoPath('设计/思维导图.mind')).toBe(true)
    expect(isVersionRepoPath('设计/时间轴.tl')).toBe(true)
    expect(isVersionRepoPath('.hidden/x.txt')).toBe(false)
    expect(isVersionRepoPath('资料库/a.csv')).toBe(false)
    expect(isVersionRepoPath(join(cwd, 'a.txt'))).toBe(false)
    expect(isVersionRepoPath(42)).toBe(false)
    const maxLength = C().validation.versionPathMaxLength
    expect(isVersionRepoPath(`${'x'.repeat(maxLength - 4)}.txt`)).toBe(true)
    expect(isVersionRepoPath(`${'x'.repeat(maxLength - 3)}.txt`)).toBe(false)
  })

  it('requireVersionPath 拒绝隐藏段与控制字符并归一化分隔符', () => {
    const message = '版本历史仅支持工作区内的正文、剧本、Markdown 与 JSON 档案文本'
    expect(() => requireVersionPath('.hidden/x.txt')).toThrow(message)
    expect(() => requireVersionPath('a\rb.txt')).toThrow(message)
    expect(() => requireVersionPath('a\nb.txt')).toThrow(message)
    expect(() => requireVersionPath('资料.csv')).toThrow(message)
    expect(() => requireVersionPath('../x.txt')).toThrow('版本文件路径无效')
    expect(() => requireVersionPath('/abs.txt')).toThrow('版本文件路径无效')
    expect(requireVersionPath('资料.json')).toBe('资料.json')
    expect(requireVersionPath('正文\\一.txt')).toBe('正文/一.txt')
  })

  it('requireVersionId 仅放行 40 位十六进制版本标识', () => {
    expect(requireVersionId('0'.repeat(40))).toBe('0'.repeat(40))
    expect(() => requireVersionId('0'.repeat(39))).toThrow('版本标识无效')
    expect(() => requireVersionId('g'.repeat(40))).toThrow('版本标识无效')
    expect(() => requireVersionId(42)).toThrow('版本标识无效')
  })
})

describe('配置与历史目录守卫', () => {
  // C() 返回同一常量对象引用：临时改写 versionHistory 并在 finally 恢复，对既有常量消费无副作用
  const versionHistory = C().versionHistory
  const settingsCases: Array<[string, unknown]> = [
    ['versionHistory 缺失', undefined],
    ['author 缺失', { ...versionHistory, author: undefined }],
    ['author.name 非字符串', { ...versionHistory, author: { ...versionHistory.author, name: 42 } }],
    ['author.name 空白', { ...versionHistory, author: { ...versionHistory.author, name: '   ' } }],
    ['author.email 非字符串', { ...versionHistory, author: { ...versionHistory.author, email: 42 } }],
    ['author.email 空白', { ...versionHistory, author: { ...versionHistory.author, email: '  ' } }],
    ['pageSize 非数字', { ...versionHistory, pageSize: '20' }],
    ['pageSize 非整数', { ...versionHistory, pageSize: 1.5 }],
    ['pageSize 小于 1', { ...versionHistory, pageSize: 0 }],
    ['maxPageSize 非数字', { ...versionHistory, maxPageSize: null }],
    ['maxPageSize 非整数', { ...versionHistory, maxPageSize: 2.5 }],
    ['maxPageSize 小于 pageSize', { ...versionHistory, pageSize: versionHistory.maxPageSize, maxPageSize: versionHistory.maxPageSize - 1 }],
  ]
  it.each(settingsCases)('版本历史配置损坏（%s）时拒绝初始化', async (_label, corrupt) => {
    const constants = C() as unknown as { versionHistory: unknown }
    const original = constants.versionHistory
    constants.versionHistory = corrupt
    vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      await expect(new VersionRepository(cwd, '小说').initialize())
        .rejects.toThrow('版本历史配置无效，请检查 defaults/constants.json')
    } finally { constants.versionHistory = original }
  })

  it('.inkmind 为符号链接时拒绝初始化', async () => {
    const outside = join(cwd, 'outside')
    await mkdir(outside)
    await symlink(outside, join(cwd, INKMIND_DIR), process.platform === 'win32' ? 'junction' : 'dir')
    vi.spyOn(console, 'error').mockImplementation(() => {})
    await expect(repository.initialize()).rejects.toThrow('历史目录必须是工作区内的普通目录')
  })

  it('历史目录被普通文件占位时拒绝初始化', async () => {
    await mkdir(join(cwd, INKMIND_DIR), { recursive: true })
    await writeFile(join(cwd, INKMIND_DIR, C().paths.historyDir), '不是目录')
    vi.spyOn(console, 'error').mockImplementation(() => {})
    await expect(repository.initialize()).rejects.toThrow('历史目录必须是工作区内的普通目录')
  })

  it('HEAD 被目录占位时拒绝初始化', async () => {
    await mkdir(join(repository.gitdir, 'HEAD'), { recursive: true })
    vi.spyOn(console, 'error').mockImplementation(() => {})
    await expect(repository.initialize()).rejects.toThrow(/EISDIR/)
  })

  it('HEAD 丢失且历史目录非空时拒绝重新初始化', async () => {
    await mkdir(repository.gitdir, { recursive: true })
    await writeFile(join(repository.gitdir, 'config'), '残留')
    vi.spyOn(console, 'error').mockImplementation(() => {})
    await expect(repository.initialize()).rejects.toThrow('历史仓库 HEAD 丢失')
  })

  it('分支引用循环时按非 NotFound 故障直接上抛', async () => {
    // refs/heads/main 指回自身：isomorphic-git 抛 InternalError（非 NotFoundError），不得按「未诞生分支」放行
    await mkdir(join(repository.gitdir, 'refs', 'heads'), { recursive: true })
    await writeFile(join(repository.gitdir, 'HEAD'), 'ref: refs/heads/main\n')
    await writeFile(join(repository.gitdir, 'refs', 'heads', 'main'), 'ref: refs/heads/main\n')
    vi.spyOn(console, 'error').mockImplementation(() => {})
    await expect(repository.initialize()).rejects.toThrow(/Circular reference detected/)
  })

  it('HEAD 内容既非 main 引用也非哈希时视为损坏', async () => {
    await mkdir(repository.gitdir, { recursive: true })
    await writeFile(join(repository.gitdir, 'HEAD'), '不是引用也不是哈希\n')
    vi.spyOn(console, 'error').mockImplementation(() => {})
    await expect(repository.initialize()).rejects.toThrow('版本历史读取或初始化失败')
  })

  it('已加载实例在分支引用被删后拒绝继续', async () => {
    await repository.write({ filePath: '正文/一.txt', content: 'V1', source: 'ai' })
    await rm(join(repository.gitdir, 'refs', 'heads', 'main'))
    vi.spyOn(console, 'error').mockImplementation(() => {})
    await expect(repository.listVersions()).rejects.toThrow('版本历史读取或初始化失败')
  })

  it('加载抛出非 Error 时以字符串形态包装', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(git, 'init').mockRejectedValueOnce('字符串初始化故障' as never)
    await expect(repository.initialize()).rejects.toThrow('版本历史读取或初始化失败：字符串初始化故障')
  })
})

describe('索引与对象库损坏恢复', () => {
  it('索引保存的 head 仍合法而分支引用丢失时拒绝加载', async () => {
    await repository.write({ filePath: '正文/一.txt', content: 'V1', source: 'ai' })
    await rm(join(repository.gitdir, 'refs', 'heads', 'main'))
    vi.spyOn(console, 'error').mockImplementation(() => {})
    await expect(new VersionRepository(cwd, '小说').initialize()).rejects.toThrow('历史分支引用丢失')
  })

  it('索引被目录占位时降级为无持久索引并从日志重建（不阻断加载）', async () => {
    await repository.write({ filePath: '正文/一.txt', content: 'V1', source: 'ai' })
    const indexPath = join(repository.gitdir, C().paths.versionsIndexFile)
    await rm(indexPath)
    await mkdir(indexPath)
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    // 提交日志是权威数据：索引不可读（EISDIR）按无持久索引降级，历史从 git 日志重建
    const reopened = new VersionRepository(cwd, '小说')
    await reopened.initialize()
    expect((await reopened.listVersions()).items.map(item => item.filePath)).toEqual(['正文/一.txt'])
  })

  it('索引内容损坏且对象库无提交时按空历史重建', async () => {
    // 手工历史目录：HEAD 正常、无分支引用、索引为损坏 JSON、松散对象为垃圾（解压失败须跳过）
    const gitdir = repository.gitdir
    await mkdir(join(gitdir, 'objects', 'ab'), { recursive: true })
    await writeFile(join(gitdir, 'HEAD'), 'ref: refs/heads/main\n')
    await writeFile(join(gitdir, C().paths.versionsIndexFile), '{损坏')
    await writeFile(join(gitdir, 'objects', 'ab', 'cd'), '不是 zlib 数据')
    await repository.initialize()
    expect((await repository.listVersions()).items).toEqual([])
  })

  it('对象库目录整体缺失时按空历史重建', async () => {
    const gitdir = repository.gitdir
    await mkdir(gitdir, { recursive: true })
    await writeFile(join(gitdir, 'HEAD'), 'ref: refs/heads/main\n')
    await repository.initialize()
    expect((await repository.listVersions()).items).toEqual([])
  })

  it('pack 路径被普通文件占位时按空 pack 处理', async () => {
    const gitdir = repository.gitdir
    await mkdir(join(gitdir, 'objects'), { recursive: true })
    await writeFile(join(gitdir, 'HEAD'), 'ref: refs/heads/main\n')
    await writeFile(join(gitdir, 'objects', 'pack'), '不是目录')
    await repository.initialize()
    expect((await repository.listVersions()).items).toEqual([])
  })

  it('对象库出现 pack 文件即视为历史存在并拒绝静默清空', async () => {
    const gitdir = repository.gitdir
    await mkdir(join(gitdir, 'objects', 'pack'), { recursive: true })
    await writeFile(join(gitdir, 'HEAD'), 'ref: refs/heads/main\n')
    await writeFile(join(gitdir, 'objects', 'pack', 'x.pack'), 'pack')
    vi.spyOn(console, 'error').mockImplementation(() => {})
    await expect(repository.initialize()).rejects.toThrow('历史索引与分支引用已丢失但提交对象仍在')
  })

  it('索引 head 非法而松散提交对象仍在时拒绝加载', async () => {
    await repository.write({ filePath: '正文/一.txt', content: 'V1', source: 'ai' })
    const gitdir = repository.gitdir
    await rm(join(gitdir, 'refs', 'heads', 'main'))
    await writeFile(join(gitdir, C().paths.versionsIndexFile), '{"head":"不是哈希"}')
    // pack 目录含非 .pack 文件：包扫描不命中，仍须由松散对象扫描发现提交
    await writeFile(join(gitdir, 'objects', 'pack', 'x.idx'), 'index')
    vi.spyOn(console, 'error').mockImplementation(() => {})
    await expect(new VersionRepository(cwd, '小说').initialize())
      .rejects.toThrow('历史索引与分支引用已丢失但提交对象仍在')
  })

  it('失败提交遗留的孤儿 blob 不阻止重新初始化', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(git, 'commit').mockRejectedValueOnce(new Error('对象写入失败'))
    await expect(repository.write({ filePath: '正文/一.txt', content: 'V1', source: 'ai' }))
      .rejects.toThrow(WRITE_OK_HISTORY_FAILED)
    expect(await readFile(join(cwd, '正文/一.txt'), 'utf-8')).toBe('第1章 V1\n\n')
    const second = new VersionRepository(cwd, '小说')
    await second.initialize()
    expect((await second.listVersions()).items).toEqual([])
    const change = await second.write({ filePath: '正文/一.txt', content: '重写', source: 'ai' })
    expect(change).toBeDefined()
  })

  it('松散对象目录不可读时跳过该目录继续扫描', async () => {
    const change = await repository.write({ filePath: '正文/一.txt', content: 'V1', source: 'ai' })
    const gitdir = repository.gitdir
    await rm(join(gitdir, 'refs', 'heads', 'main'))
    await rm(join(gitdir, C().paths.versionsIndexFile))
    // 提交对象所在目录不可读：扫描将其视为空目录 → 判定无提交对象 → 放行按空历史重建
    // （对照组「索引 head 非法而松散提交对象仍在」证明同一损坏形态在目录可读时是拒绝加载）
    faults.readdirPaths.add(join(gitdir, 'objects', change!.versionId.slice(0, 2)))
    const second = new VersionRepository(cwd, '小说')
    await second.initialize()
    expect((await second.listVersions()).items).toEqual([])
  })
})

describe('提交日志元数据校验', () => {
  it('提交缺少版本标记时拒绝加载', async () => {
    await repository.initialize()
    await rogueCommit(repository, 'AI写入：a.txt')
    vi.spyOn(console, 'error').mockImplementation(() => {})
    await expect(new VersionRepository(cwd, '小说').initialize()).rejects.toThrow('历史提交缺少元数据')
  })

  const metadataCases: Array<[string, Record<string, unknown>]> = [
    ['source 非法', { source: 'system' }],
    ['operation 非法', { operation: 'merge' }],
    ['timestamp 不可解析', { timestamp: '昨天' }],
    ['addedLines 非安全整数', { addedLines: 1.5 }],
    ['addedLines 为负', { addedLines: -1 }],
    ['removedLines 为负', { removedLines: -2 }],
    ['agentId 非字符串', { agentId: 42 }],
    ['taskId 非字符串', { taskId: {} }],
  ]
  it.each(metadataCases)('提交元数据损坏（%s）时拒绝加载', async (_label, override) => {
    await repository.initialize()
    await rogueCommit(repository, rogueMessage(override))
    vi.spyOn(console, 'error').mockImplementation(() => {})
    await expect(new VersionRepository(cwd, '小说').initialize()).rejects.toThrow('历史提交元数据无效')
  })

  it('提交元数据带往期书号（导出→导入换新书号的存量形态）时照常加载', async () => {
    // 归属判据是「历史目录即归属」，不是提交里的书号：导入必然换新书号，以书号归属会让
    // 导入后的整条历史拒载（连带保存/AI 写入/正文落盘全部报错）
    await repository.initialize()
    await rogueCommit(repository, rogueMessage({ novelId: '别的书' }))
    const second = new VersionRepository(cwd, '小说')
    expect((await second.listVersions()).items).toHaveLength(1)
  })

  it('agentId 与 taskId 为字符串的提交元数据通过校验', async () => {
    await repository.write({ filePath: '正文/一.txt', content: 'V1', source: 'ai', agentId: 'agent-1', taskId: 'task-1' })
    const second = new VersionRepository(cwd, '小说')
    expect((await second.listVersions()).items[0]).toMatchObject({ agentId: 'agent-1', taskId: 'task-1' })
  })
})

describe('写入守卫与部分成功口径', () => {
  it('目标路径被目录占位时读盘故障上抛', async () => {
    // readFile(目录) → EISDIR：disk() 的非 ENOENT 重抛分支（真实文件系统注入）。
    // 错误上抛时文案已归一为中文（uiMessages.entryOpErrors），但 code 原样保留，
    // 调用方按 code 分支而非匹配消息文本
    await mkdir(join(cwd, '正文', '一.txt'), { recursive: true })
    const failure = await repository.write({ filePath: '正文/一.txt', content: 'x', source: 'ai' })
      .then(() => null, (error: NodeJS.ErrnoException) => error)
    expect(failure).not.toBeNull()
    expect(failure?.code).toBe('EISDIR')
  })

  it('非字符串或含 NUL 的内容拒绝写入', async () => {
    await expect(repository.write({ filePath: '正文/一.txt', content: undefined as never, source: 'ai' }))
      .rejects.toThrow('版本内容必须是文本')
    await expect(repository.write({ filePath: '正文/一.txt', content: 'a\0b', source: 'ai' }))
      .rejects.toThrow('版本内容必须是文本')
  })

  it('expectMissing 与磁盘现存文件冲突时阻止写入，缺失时正常放行', async () => {
    // 冲突文案真源 uiMessages.writeConflictDetected（直写车道的漂移拒绝与提案时期同一条）
    await mkdir(join(cwd, '正文'))
    await writeFile(join(cwd, '正文', '一.txt'), '旧稿')
    await expect(repository.write({ filePath: '正文/一.txt', content: '新稿', source: 'ai', expectMissing: true }))
      .rejects.toThrow(C().uiMessages.writeConflictDetected)
    const change = await repository.write({ filePath: '正文/二.txt', content: '新章', source: 'ai', expectMissing: true })
    expect(change).toBeDefined()
    // 序号取文件名的章号：`二.txt` = 第2章（老实现无条件补「第1章」，每章都写成第1章）
    expect(await readFile(join(cwd, '正文', '二.txt'), 'utf-8')).toBe('第2章 新章\n\n')
  })

  it('同名文件改为目录后嵌套路径写入成功（历史树允许 blob→tree 换型）', async () => {
    await repository.write({ filePath: 'a.txt', content: '文件', source: 'ai' })
    await rm(join(cwd, 'a.txt'))
    await mkdir(join(cwd, 'a.txt'))
    const change = await repository.write({ filePath: 'a.txt/b.txt', content: '嵌套', source: 'ai' })
    expect(change?.filePath).toBe('a.txt/b.txt')
    expect(await readFile(join(cwd, 'a.txt', 'b.txt'), 'utf-8')).toBe('嵌套')
    // 旧文件历史仍可查询，最新树不再包含旧 blob 路径
    const versions = await repository.listVersions({ filePath: 'a.txt/b.txt' })
    expect(versions.items.some(item => item.versionId === change?.versionId)).toBe(true)
  })

  it('提交抛出非 Error 时哨兵消息以字符串形态包装', async () => {
    await repository.initialize()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(git, 'commit').mockRejectedValueOnce('字符串提交故障' as never)
    await expect(repository.write({ filePath: '正文/一.txt', content: 'V1', source: 'ai' }))
      .rejects.toThrow(`${WRITE_OK_HISTORY_FAILED}：字符串提交故障`)
    expect(await readFile(join(cwd, '正文/一.txt'), 'utf-8')).toBe('第1章 V1\n\n')
  })

  it('beforeContent 提供时版本条目 before 为显式基线且回滚恢复旧内容（写后钩子补录场景）', async () => {
    await mkdir(join(cwd, '设计', '角色设计'), { recursive: true })
    // 钩子场景：文件已由写路径落盘为新内容，随后补录历史（磁盘推断只会产零差异提交）
    await writeFile(join(cwd, '设计/角色设计/主角.json'), '{"name":"新"}')
    const change = await repository.write({ filePath: '设计/角色设计/主角.json', content: '{"name":"新"}', source: 'user', beforeContent: '{"name":"旧"}' })
    expect(change).toBeDefined()
    expect(await repository.getVersionDiff(change!.versionId)).toMatchObject({ beforeContent: '{"name":"旧"}', afterContent: '{"name":"新"}' })
    const result = await repository.rollbackVersion(change!.versionId)
    expect(result.success).toBe(true)
    expect(await readFile(join(cwd, '设计/角色设计/主角.json'), 'utf-8')).toBe('{"name":"旧"}')
  })

  it('beforeContent 等于 content 时 user 零变更短路返回 undefined', async () => {
    await repository.write({ filePath: '正文/一.txt', content: 'V1', source: 'ai' })
    expect(await repository.write({ filePath: '正文/一.txt', content: '第1章 V1\n\n', source: 'user', beforeContent: '第1章 V1\n\n' })).toBeUndefined()
    // 缺省行为不变：不传 beforeContent 时与最新版本 blob 对比
    expect(await repository.write({ filePath: '正文/一.txt', content: '第1章 V1\n\n', source: 'user' })).toBeUndefined()
  })
})

describe('差异与回滚故障口径', () => {
  it('版本不存在时差异读取包装错误', async () => {
    await repository.initialize()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    await expect(repository.getVersionDiff('0'.repeat(40))).rejects.toThrow('读取版本差异失败：版本不存在')
  })

  it('blob 读取抛出非 Error 时差异读取以字符串形态包装', async () => {
    const change = await repository.write({ filePath: '正文/一.txt', content: 'V1', source: 'ai' })
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(git, 'readBlob').mockRejectedValueOnce('字符串blob故障' as never)
    await expect(repository.getVersionDiff(change!.versionId)).rejects.toThrow('读取版本差异失败：字符串blob故障')
  })

  it('恢复内容非法时拒绝回滚，版本标识校验先于回滚包装', async () => {
    const change = await repository.write({ filePath: '正文/一.txt', content: 'V1', source: 'ai' })
    await expect(repository.rollbackVersion(change!.versionId, false, 42 as never))
      .rejects.toThrow('回滚版本失败：恢复内容必须是文本')
    await expect(repository.rollbackVersion(change!.versionId, false, 'a\0b'))
      .rejects.toThrow('回滚版本失败：恢复内容必须是文本')
    // requireVersionId 在 serial 之前执行：不套「回滚版本失败」前缀
    await expect(repository.rollbackVersion('不是哈希')).rejects.toThrow('版本标识无效')
  })

  it('回滚内部抛出非 Error 时以字符串形态包装', async () => {
    const change = await repository.write({ filePath: '正文/一.txt', content: 'V1', source: 'ai' })
    vi.spyOn(git, 'readBlob').mockRejectedValueOnce('字符串blob故障' as never)
    await expect(repository.rollbackVersion(change!.versionId)).rejects.toThrow('回滚版本失败：字符串blob故障')
  })

  it('对象准备期间磁盘漂移时返回 working-tree-changed', async () => {
    const change = await repository.write({ filePath: '正文/一.txt', content: 'V1', source: 'ai' })
    const realWriteBlob = git.writeBlob
    // 在 prepareRecord 的首个 writeBlob 期间注入外部编辑器写入，制造「准备后漂移」竞态
    vi.spyOn(git, 'writeBlob').mockImplementationOnce(async (input) => {
      await writeFile(join(cwd, '正文/一.txt'), '外部漂移')
      return realWriteBlob(input)
    })
    expect(await repository.rollbackVersion(change!.versionId)).toEqual({
      success: false, reason: 'working-tree-changed', currentContent: '外部漂移', targetContent: '', baseContent: '第1章 V1\n\n' })
    expect(await readFile(join(cwd, '正文/一.txt'), 'utf-8')).toBe('外部漂移')
  })

  it('回滚提交失败时透传哨兵前缀且文件已恢复', async () => {
    const change = await repository.write({ filePath: '正文/一.txt', content: 'V1', source: 'ai' })
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(git, 'commit').mockRejectedValueOnce(new Error('对象写入失败'))
    const failure: unknown = await repository.rollbackVersion(change!.versionId).catch((e: unknown) => e)
    if (!(failure instanceof Error)) throw new Error('测试前提破坏：回滚应以错误告终')
    expect(failure.message.startsWith(WRITE_OK_HISTORY_FAILED)).toBe(true)
    expect(failure.message).not.toContain('回滚版本失败')
    // 文件已按目标内容落盘（部分成功语义），仅历史记录失败
    expect(await readFile(join(cwd, '正文/一.txt'), 'utf-8')).toBe('')
  })

  it('强制回滚目标与最新内容一致时跳过保护提交', async () => {
    const change = await repository.write({ filePath: '正文/一.txt', content: 'V1', source: 'ai' })
    const result = await repository.rollbackVersion(change!.versionId, true)
    expect(result).toMatchObject({ success: true, content: '' })
    // 无零变更的 user 保护提交：列表只有 rollback 与原 ai 版本
    expect((await repository.listVersions()).items.map(item => item.source)).toEqual(['rollback', 'ai'])
    expect(await readFile(join(cwd, '正文/一.txt'), 'utf-8')).toBe('')
  })
})

describe('仓库实例缓存', () => {
  it('按 cwd 与 novelId 复用实例，释放后重建', () => {
    const first = getVersionRepository(cwd, '小说')
    expect(getVersionRepository(cwd, '小说')).toBe(first)
    expect(getVersionRepository(cwd, '另一部')).not.toBe(first)
    expect(getVersionRepository(join(cwd, 'sub'), '小说')).not.toBe(first)
    releaseVersionRepository(cwd, '小说')
    expect(getVersionRepository(cwd, '小说')).not.toBe(first)
    releaseVersionRepository(cwd, '小说')
    releaseVersionRepository(cwd, '另一部')
    releaseVersionRepository(join(cwd, 'sub'), '小说')
  })
})

describe('AI 写入正文格式闸门（落盘 chokepoint）', () => {
  // write-body 技能契约的程序化执法：source='ai' 三落盘车道在 write() 收口，字符完整性先行
  // fail-closed（损坏内容不得落盘），再由装配器施加标题行/唯一空行/全角缩进/尾随换行
  it('source=ai 写正文：段落间空行与缩进由装配器统一施加', async () => {
    await repository.write({ filePath: '正文/第1章.txt', content: '第1章 起\n段一。\n\n\n段二。', source: 'ai' })
    expect(await readFile(join(cwd, '正文/第1章.txt'), 'utf-8')).toBe('第1章 起\n\n　　段一。\n　　段二。\n')
  })

  it('source=user 写正文：空行原样保留（用户手编车道不触碰门禁）', async () => {
    const text = '第1章 起\n\n　　段一。\n\n　　段二。\n'
    await repository.write({ filePath: '正文/第1章.txt', content: text, source: 'user' })
    expect(await readFile(join(cwd, '正文/第1章.txt'), 'utf-8')).toBe(text)
  })

  it('非正文路径 source=ai 不装配（闸门只辖 正文/ 下的 .txt）', async () => {
    const text = '笔记\n\n第二段\n'
    await repository.write({ filePath: '资料库/笔记.txt', content: text, source: 'ai' })
    expect(await readFile(join(cwd, '资料库/笔记.txt'), 'utf-8')).toBe(text)
  })

  it('operation=append 传完整新文：装配幂等，重复装配不叠加标题行', async () => {
    await repository.write({ filePath: '正文/第1章.txt', content: '第1章 起\n段一。', source: 'ai' })
    await repository.write({ filePath: '正文/第1章.txt', content: '第1章 起\n段一。\n段二。', source: 'ai', operation: 'append' })
    expect(await readFile(join(cwd, '正文/第1章.txt'), 'utf-8')).toBe('第1章 起\n\n　　段一。\n　　段二。\n')
  })
})

describe('AI 写入的正文闸门与重命名守卫', () => {
  it('source=ai 写正文命中字符完整性即 fail-closed：磁盘不动、不产生版本节点', async () => {
    // 装配器是落盘 chokepoint：字符级坏点（替换字符等）在写盘前被拒，模型拿回可执行坐标
    const broken = `第1章 起\n\uFFFD段一。`
    await expect(repository.write({ filePath: `正文/第1章.txt`, content: broken, source: 'ai' }))
      .rejects.toThrow(/写入被完整性闸门拒收/)
    // 磁盘上根本没有这个文件：闸门在装配阶段就拒收，写盘从未发生
    await expect(readFile(join(cwd, '正文/第1章.txt'), 'utf-8')).rejects.toThrow()
    expect((await repository.listVersions()).items).toHaveLength(0)
  })

  it('recordRename 退化入参（源=目标 / 空串）直接返回 null，不落规则', async () => {
    expect(await repository.recordRename('正文/第一章.txt', '正文/第一章.txt')).toBeNull()
    expect(await repository.recordRename('', '正文/第一章.txt')).toBeNull()
    expect(await repository.recordRename('正文/第一章.txt', '')).toBeNull()
  })
})
