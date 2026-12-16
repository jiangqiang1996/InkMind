/**
 * 集成测试：小说生命周期（workspace-init → novel-ops → file-ops → status-store）
 * 真实文件系统；仅 Electron app.getPath 指向临时目录。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtemp, mkdir, writeFile, readFile, readdir } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join, relative, resolve, sep } from 'node:path'

// appState 仅承载被 mock 工厂捕获的可变路径（非 vi.fn mock），故不带 mock 前缀
const appState = vi.hoisted(() => ({ path: '' }))
vi.mock('electron', () => ({
  app: { getPath: vi.fn(() => appState.path), requestSingleInstanceLock: vi.fn(() => true) },
}))

import { initWorkspace, readAppConfig, writeAppConfig, migrateWorkspace, getAppConfigPath } from '../../src/main/fs/workspace-init.js'
import { seedMarkerPath } from '../../src/main/fs/workspace-seed.js'
import { createNovel, deleteNovel, listNovels, updateNovelMeta, getNovelRecord } from '../../src/main/fs/novel-ops.js'
import { readTree, createEntry, renameEntry, deleteEntry, moveEntry, readFile as readEntryFile } from '../../src/main/fs/file-ops.js'
import { StatusStore } from '../../src/main/fs/status-store.js'
import { Context } from '@deepseek-ai/cordis'
import { JsonlSessionPersistence } from '@deepseek-ai/dsh-session-persistence-jsonl'
import { SESSION_FORMAT_VERSION, SessionId, SessionSeq, type SessionEvent, type SessionHeader } from '@deepseek-ai/dsh-session'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { C } from '../../src/shared/app-config.js'
import { rmWithRetry } from '../helpers/cleanup'

let userData: string
let workspaceTmpRoot: string
let workspaceRoot: string

beforeEach(async () => {
  userData = await mkdtemp(join(tmpdir(), 'inkmind-int-user-'))
  // 单独保存 mkdtemp 临时父目录，清理时直接删除，避免 join(.., '..') 路径体操
  workspaceTmpRoot = await mkdtemp(join(tmpdir(), 'inkmind-int-ws-'))
  workspaceRoot = join(workspaceTmpRoot, 'ws')
  appState.path = userData
  // 各用例共同的三行前置统一提取到 beforeEach（原 5 处重复）
  await mkdir(workspaceRoot, { recursive: true })
  await writeAppConfig({ workspaceRoot, novels: [], uiPreferences: {} })
})

afterEach(async () => {
  await rmWithRetry(userData)
  await rmWithRetry(workspaceTmpRoot)
})

describe('工作空间初始化 → 小说创建 → 文件操作 → 状态跟踪 集成', () => {
  it('初始化工作空间后创建小说并验证目录契约', async () => {
    await initWorkspace()

    // 新契约：initWorkspace → ensureWorkspaceStructure → seedWorkspaceDefaults 一次性出厂种子，
    // 工作空间副本即运行时真源（目录骨架 + 全量配置文件 + 出厂技能 + 工作空间根 AGENTS.md）
    expect(existsSync(join(workspaceRoot, '.inkmind', 'agents'))).toBe(true)
    expect(existsSync(join(workspaceRoot, '.inkmind', 'skills'))).toBe(true)
    expect(existsSync(join(workspaceRoot, '.inkmind', 'local'))).toBe(true)
    // 出厂初始数据已种子进工作空间（缺失时运行时回退出厂捆绑，种子后即以副本为真源）
    expect(existsSync(join(workspaceRoot, '.inkmind', 'agent-presets.yml'))).toBe(true)
    expect(existsSync(join(workspaceRoot, '.inkmind', 'agents', 'tool-bindings.json'))).toBe(true)
    // 出厂技能种子为普通 workspace 技能（与用户自装同权）
    expect(existsSync(join(workspaceRoot, '.inkmind', 'skills', 'write-body'))).toBe(true)
    // AGENTS.md 种子到工作空间根（代理指令插件的项目根基线），不在 .inkmind/ 内
    expect(existsSync(join(workspaceRoot, 'AGENTS.md'))).toBe(true)
    expect(existsSync(join(workspaceRoot, '.inkmind', 'AGENTS.md'))).toBe(false)
    // 种子标记：一次性种子完成，重启（再次 initWorkspace）不复活用户已删内容
    expect(existsSync(seedMarkerPath(join(workspaceRoot, '.inkmind')))).toBe(true)

    const created = await createNovel(workspaceRoot, { name: '测试书' }, getAppConfigPath())
    // 书号解耦：目录名=随机 ID，初始目录断言以创建回传路径为准（目录初始为空，仅 AGENTS.md 种子）
    expect(existsSync(join(created.path, '总纲'))).toBe(true)
    expect(existsSync(join(created.path, '卷纲'))).toBe(true)
    expect(existsSync(join(created.path, '.inkmind', 'status.json'))).toBe(true)

    const config = await readAppConfig()
    expect(config.novels.some(n => n.name === '测试书')).toBe(true)

    const novels = await listNovels(workspaceRoot, getAppConfigPath())
    const listed = novels.find(n => n.name === '测试书')
    expect(listed).toBeDefined()
    // 契约：id 为随机目录 ID（nv- 前缀 + hex），与展示名分离且终身不变
    expect(listed!.id).toBe(created.id)
    expect(listed!.id).toMatch(/^nv-[0-9a-f]{16}$/)

    // 文件树：顶层目录原样展示；总纲目录存在且初始为空
    const tree = await readTree(created.path)
    const zonggang = tree.find(n => n.path === '总纲')
    expect(zonggang).toBeDefined()
    expect(zonggang?.children ?? []).toHaveLength(0)
  })

  it('卷纲等规划层一律建出，文件树顶层目录固定（软件不按篇幅分支）', async () => {
    const novel = await createNovel(workspaceRoot, { name: '规划层书' }, getAppConfigPath())
    for (const dir of ['设计', '总纲', '卷纲', '章纲', '正文', '资料库']) {
      expect(existsSync(join(novel.path, dir))).toBe(true)
    }
    // readTree 无类型过滤：目录建出即树中有该节点
    const tree = await readTree(novel.path)
    expect(tree.some(n => n.path === '卷纲')).toBe(true)
  })

  it('同名书允许共存且展示名不受路径规则约束', async () => {
    // 书号解耦：目录=随机 ID 天然隔离；name 不进文件系统，'a/b' 等仅作展示名原样落记录
    const first = await createNovel(workspaceRoot, { name: '重复书' }, getAppConfigPath())
    const second = await createNovel(workspaceRoot, { name: '重复书' }, getAppConfigPath())
    expect(first.id).not.toBe(second.id)
    const slash = await createNovel(workspaceRoot, { name: 'a/b' }, getAppConfigPath())
    expect(slash.name).toBe('a/b')
  })

  it('createEntry → rename → move → delete 全流程并同步 status.json', async () => {
    const flowNovel = await createNovel(workspaceRoot, { name: '流程书' }, getAppConfigPath())
    const cwd = flowNovel.path

    await createEntry(cwd, '正文', '第一章.txt', 'file')
    expect(existsSync(join(cwd, '正文', '第一章.txt'))).toBe(true)

    const status = await StatusStore.load(cwd)
    // setStatus/getStatus/syncRename/syncMove/syncDelete 均为同步方法（返回普通对象），不加 await
    status.setStatus('正文/第一章.txt', 'file', 'locked')
    expect(status.getStatus('正文/第一章.txt', 'file').status).toBe('locked')
    // 锁定条目禁止改名（file-ops 执法）；解锁后路径编排恢复正常
    await expect(renameEntry(cwd, '正文/第一章.txt', '第一章改.txt')).rejects.toThrow('已锁定')
    status.setStatus('正文/第一章.txt', 'file', 'unlocked')

    await renameEntry(cwd, '正文/第一章.txt', '第一章改.txt')
    expect(existsSync(join(cwd, '正文', '第一章改.txt'))).toBe(true)
    status.syncRename('正文/第一章.txt', '正文/第一章改.txt')
    expect(status.getStatus('正文/第一章改.txt', 'file').status).toBe('unlocked')

    const bodyDir = join(cwd, '正文')
    await mkdir(join(bodyDir, '卷一'), { recursive: true })
    await moveEntry(cwd, '正文/第一章改.txt', '正文/卷一')
    expect(existsSync(join(cwd, '正文', '卷一', '第一章改.txt'))).toBe(true)
    status.syncMove('正文/第一章改.txt', '正文/卷一/第一章改.txt')
    // 移动后重新锁定，验证状态条目随路径迁移且落盘
    status.setStatus('正文/卷一/第一章改.txt', 'file', 'locked')
    await status.save(cwd)
    const reloaded = await StatusStore.load(cwd)
    expect(reloaded.getStatus('正文/卷一/第一章改.txt', 'file').status).toBe('locked')

    await expect(deleteEntry(cwd, '正文/卷一/第一章改.txt')).rejects.toThrow('已锁定')
    status.setStatus('正文/卷一/第一章改.txt', 'file', 'unlocked')
    await deleteEntry(cwd, '正文/卷一/第一章改.txt')
    expect(existsSync(join(cwd, '正文', '卷一', '第一章改.txt'))).toBe(false)
    // deleteEntry 不联动状态同步（由 IPC 层编排）；显式调用使全流程闭环
    const removed = status.syncDelete('正文/卷一/第一章改.txt')
    expect(removed.removed).toBe(true)
    // 删除同步同样落盘验证：重载后该条目不复存在
    await status.save(cwd)
    const afterDelete = await StatusStore.load(cwd)
    expect(afterDelete.getAllEntries().files['正文/卷一/第一章改.txt']).toBeUndefined()
  })

  it('readFile 读取中文内容无损', async () => {
    const contentNovel = await createNovel(workspaceRoot, { name: '内容书' }, getAppConfigPath())
    const cwd = contentNovel.path
    await writeFile(join(cwd, '总纲', '00-总纲.md'), '# 总纲\n\n林昭始终记得那个雨夜。', 'utf-8')
    // file-ops 的 readFile（区别于 node:fs/promises）：带工作空间边界校验
    const content = await readEntryFile(cwd, '总纲/00-总纲.md')
    expect(content).toContain('林昭始终记得那个雨夜。')
  })
})

describe('工作空间迁移集成', () => {
  it('迁移小说目录并更新配置', async () => {
    const migrated = await createNovel(workspaceRoot, { name: '迁移书' }, getAppConfigPath())

    const newTmpRoot = await mkdtemp(join(tmpdir(), 'inkmind-int-new-'))
    const newRoot = join(newTmpRoot, 'newws')
    try {
      await migrateWorkspace(workspaceRoot, newRoot)
      // 目录名=随机 ID 原样迁移：回传 path 的 basename 在新根下复现
      expect(existsSync(join(newRoot, migrated.id, '总纲'))).toBe(true)
      const config = await readAppConfig()
      expect(config.workspaceRoot).toBe(newRoot)
    } finally {
      await rmWithRetry(newTmpRoot)
    }
  })

  it('迁移到已存在目标小说目录时失败并回滚', async () => {
    const rollbackNovel = await createNovel(workspaceRoot, { name: '回滚书' }, getAppConfigPath())
    const newTmpRoot = await mkdtemp(join(tmpdir(), 'inkmind-int-conflict-'))
    const newRoot = join(newTmpRoot, 'newws')
    try {
      // 冲突以目录 ID 计：预建与小说随机目录同名的目录触发迁移中止
      await mkdir(join(newRoot, rollbackNovel.id), { recursive: true })
      await expect(migrateWorkspace(workspaceRoot, newRoot)).rejects.toThrow('已存在')
      // 回滚：原目录仍在
      expect(existsSync(rollbackNovel.path)).toBe(true)
    } finally {
      await rmWithRetry(newTmpRoot)
    }
  })
})

describe('deleteNovel', () => {
  it('删除登记与磁盘目录', async () => {
    const deleted = await createNovel(workspaceRoot, { name: '删除书' }, getAppConfigPath())
    await deleteNovel(workspaceRoot, deleted.id, true, getAppConfigPath())
    expect(existsSync(deleted.path)).toBe(false)
    const config = await readAppConfig()
    expect(config.novels.some(n => n.name === '删除书')).toBe(false)
  })
})

// sessions 产物树快照（相对路径、'/' 分隔、排序）：改名前后清单口径对比用
async function walkRelative(dir: string): Promise<string[]> {
  const out: string[] = []
  const walk = async (current: string): Promise<void> => {
    for (const entry of await readdir(current, { withFileTypes: true })) {
      const abs = join(current, entry.name)
      if (entry.isDirectory()) await walk(abs)
      else out.push(relative(dir, abs).split(sep).join('/'))
    }
  }
  await walk(dir)
  return out.sort()
}

describe('updateNovelMeta（书号解耦：改名/改作者名只动记录）', () => {
  it('改名+改作者名后 sessions 持久产物按旧 id 锚定零迁移且仍可 resume，目录名不变', async () => {
    const novel = await createNovel(workspaceRoot, { name: '旧书名', author: '旧作者' }, getAppConfigPath())
    expect(novel.author).toBe('旧作者')

    // 模拟持久会话产物：root = 工作空间 .inkmind/sessions（与 dsh-runtime JsonlSessionPersistence 挂载同源），
    // 会话 ID = `inkmind:${novelId}::${historyKey}`（session-manager persistentSessionId 单一来源的契约口径，
    // 此处按字面值钉住——unit/ipc/agent.spec.ts 同款做法）；产物由 JSONL 后端 encodeSegment 编码落盘，
    // 目录段原样携带 novelId，与展示名无关
    const sessionsRoot = join(workspaceRoot, '.inkmind', C().paths.sessionsDir)
    const sessionId = SessionId(`inkmind:${novel.id}::agent:writer`)
    const ctx = new Context()
    try {
      const persistence = new JsonlSessionPersistence(ctx, { root: sessionsRoot, compression: C().dsh.sessionPersistence.compression })
      const header: SessionHeader = { version: SESSION_FORMAT_VERSION, id: sessionId, createdAt: Date.now(), cwd: novel.path, isSeeded: false }
      const handle = await persistence.create(header)
      try {
        const event: SessionEvent = {
          type: 'user/message',
          seq: SessionSeq(0),
          time: Date.now(),
          data: createUserMessage({ content: [{ type: 'text', text: '你好' }], source: { kind: 'user' } }),
          surfaceOp: 'append',
        }
        await handle.append([event])
      } finally {
        await handle.close()
      }
    } finally {
      await ctx.fiber.dispose().catch(() => undefined)
    }

    const artifactsBefore = await walkRelative(sessionsRoot)
    expect(artifactsBefore.length).toBeGreaterThan(0)
    // 产物路径锚定随机目录 id（编码段原样含 novelId），不含任何展示名成分
    expect(artifactsBefore.some(p => p.includes(novel.id))).toBe(true)

    const updated = await updateNovelMeta(workspaceRoot, novel.id, { name: '新书名', author: '新作者' }, getAppConfigPath())
    expect(updated.name).toBe('新书名')
    expect(updated.author).toBe('新作者')

    // sessions 产物树零迁移：文件清单与改名前完全一致（无重命名/移动/重写）
    expect(await walkRelative(sessionsRoot)).toEqual(artifactsBefore)
    // 按旧 id 仍可 resume：原持久会话 ID 打开读句柄，事件与 cwd 完整读回
    const resumeCtx = new Context()
    try {
      const persistence = new JsonlSessionPersistence(resumeCtx, { root: sessionsRoot, compression: C().dsh.sessionPersistence.compression })
      const handle = await persistence.open(sessionId, 'read')
      try {
        const result = await handle.read()
        expect(result.events).toHaveLength(1)
        expect(handle.header.cwd).toBe(resolve(novel.path))
      } finally {
        await handle.close()
      }
    } finally {
      await resumeCtx.fiber.dispose().catch(() => undefined)
    }

    // 记录展示字段更新：listNovels 与 getNovelRecord 均见新书名/新作者，path 不变
    const listed = (await listNovels(workspaceRoot, getAppConfigPath())).find(n => n.id === novel.id)
    expect(listed?.name).toBe('新书名')
    expect(listed?.author).toBe('新作者')
    const record = await getNovelRecord(workspaceRoot, novel.id, getAppConfigPath())
    expect(record?.name).toBe('新书名')
    expect(record?.author).toBe('新作者')
    expect(record?.path).toBe(novel.path)

    // 目录名不变：仍为随机 id；AGENTS.md 标题不随改名回写（用户文件所有权归用户）
    expect(basename(novel.path)).toBe(novel.id)
    expect(existsSync(novel.path)).toBe(true)
    const agents = await readFile(join(novel.path, C().paths.workspaceInstructionsFile), 'utf-8')
    expect(agents).toContain('# 旧书名')
    expect(agents).not.toContain('新书名')
  }, 30_000)
})
