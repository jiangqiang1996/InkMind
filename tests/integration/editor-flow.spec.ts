/**
 * 集成测试：编辑器 IPC 全链路（registerEditorIpc + 真实 fs + 持久化版本）
 *
 * 审阅提案车道（editor:*pending-change* / editor:*auto-approve*）已整体退役：写入一律直写，
 * 用户在版本历史里对比与回滚。本文件第二段以「直写落盘 + 版本快照 + 变更推送 + 基线 CAS」
 * 承接旧提案链路的等价断言。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtemp, mkdir, writeFile, readFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { WindowManager } from '../../src/main/window-manager.js'
import { rmWithRetry } from '../helpers/cleanup'
import { VersionRepository } from '../../src/main/agent/version-repository.js'
import { writeAgentFile } from '../../src/main/agent/agent-write.js'
import { C } from '../../src/shared/app-config.js'

// vi.hoisted：vi.mock 工厂被提升到文件顶部，handlers 必须提前声明（项目约定，消除对求值顺序的隐式依赖）
const handlers = vi.hoisted(() => new Map<string, (...args: unknown[]) => unknown>())

vi.mock('electron', () => ({
  ipcMain: { handle: vi.fn((channel: string, fn: (...args: unknown[]) => unknown) => handlers.set(channel, fn)) },
  app: { getPath: vi.fn(() => 'C:/inkmind-fake-userdata') },
  safeStorage: { isEncryptionAvailable: vi.fn(() => false) },
}))

let root: string
let novelDir: string

/** 主进程 → 渲染层推送捕获（stable 桩，跨调用同一个 send；version-history.spec.ts 同款） */
const pushed: Array<{ channel: string; payload: unknown }> = []
const webContentsStub = { send: vi.fn((channel: string, payload: unknown) => { pushed.push({ channel, payload }) }) }

const mockWindowManager = {
  getNovelIdByWebContents: vi.fn(() => '小说B'),
  getNovelCwdByEvent: vi.fn(() => novelDir),
  getNovelCwd: vi.fn(() => novelDir),
  getWebContents: vi.fn(() => webContentsStub),
}
const windowManager = mockWindowManager as unknown as WindowManager

// 真实 ipcMain.handle 总会提供 event 对象，统一用 { sender } 形态调用
const ev = { sender: {} }

beforeEach(async () => {
  handlers.clear()
  pushed.length = 0
  root = await mkdtemp(join(tmpdir(), 'inkmind-int-editor-'))
  novelDir = join(root, '小说B')
  // 直写用例的落点目录（正文由章节事务独占，write 工具不进 正文/）
  for (const dir of ['正文', '总纲', '章纲', '设计/世界观', '.inkmind']) {
    await mkdir(join(novelDir, dir), { recursive: true })
  }
  mockWindowManager.getNovelCwd.mockReturnValue(novelDir)
  mockWindowManager.getNovelCwdByEvent.mockReturnValue(novelDir)
  // 真实注册：await 动态导入，注册失败直接体现为用例失败，而非未处理 rejection
  const mod = await import('../../src/main/ipc/editor.js')
  mod.registerEditorIpc(windowManager)
})

afterEach(async () => {
  // 版本历史随临时工作区隔离（每用例新建 root），无需跨用例清理
  // 清理失败仅告警泄漏路径，不掩盖用例结果（与 chat-cards.spec.ts 守卫模式一致）
  await rmWithRetry(root).catch(() => {
    console.warn(`[editor-flow] 临时目录清理失败，泄漏路径: ${root}`)
  })
})

/** IPC 处理器返回 unknown：各调用点以 as 收窄为所消费的最小结果形状，避免 Record<string, any> 逃逸 */
function h(channel: string): (...args: unknown[]) => Promise<unknown> {
  const fn = handlers.get(channel)
  if (!fn) throw new Error(`handler missing: ${channel}`)
  return fn as (...args: unknown[]) => Promise<unknown>
}

/** 文件树节点最小形状：测试仅消费 path/name/children */
interface TreeNode { path: string; name: string; children?: TreeNode[] }

describe('编辑器文件操作全链路', () => {
  it('read-tree / create-entry / write-file / read-file / rename / move / delete', async () => {
    await writeFile(join(novelDir, '总纲', '00-总纲.md'), '总纲内容', 'utf-8')
    const tree = await h('editor:read-tree')(ev, '小说B') as { tree: TreeNode[] }
    const zonggang = tree.tree.find(n => n.path === '总纲')
    expect(zonggang?.children?.some(c => c.name === '00-总纲.md')).toBe(true)

    await h('editor:create-entry')(ev, { parentPath: '正文', name: '第一章.txt', type: 'file' })
    expect(existsSync(join(novelDir, '正文', '第一章.txt'))).toBe(true)

    await h('editor:write-file')(ev, { filePath: '正文/第一章.txt', content: '正文初稿' })
    const read = await h('editor:read-file')(ev, '正文/第一章.txt') as { content: string }
    expect(read.content).toBe('正文初稿')

    await h('editor:rename-entry')(ev, { oldPath: '正文/第一章.txt', newName: '第二章.txt' })
    expect(existsSync(join(novelDir, '正文', '第二章.txt'))).toBe(true)

    await mkdir(join(novelDir, '正文', '卷一'), { recursive: true })
    await h('editor:move-entry')(ev, { srcPath: '正文/第二章.txt', destDirPath: '正文/卷一' })
    expect(existsSync(join(novelDir, '正文', '卷一', '第二章.txt'))).toBe(true)

    await h('editor:delete-entry')(ev, { path: '正文/卷一/第二章.txt' })
    expect(existsSync(join(novelDir, '正文', '卷一', '第二章.txt'))).toBe(false)
  })

  it('read-tree 从 sender 而非载荷解析小说上下文', async () => {
    await writeFile(join(novelDir, '正文', '仅B可见.txt'), 'B 的内容', 'utf-8')
    mockWindowManager.getNovelCwd.mockClear()

    const tree = await h('editor:read-tree')({ sender: {} }, '小说A') as { tree: TreeNode[] }
    const body = tree.tree.find(node => node.path === '正文')

    expect(body?.children?.some(node => node.path === '正文/仅B可见.txt')).toBe(true)
    expect(mockWindowManager.getNovelCwd).toHaveBeenCalledWith('小说B')
  })

  it('catalog-children / catalog-descriptions', async () => {
    const children = await h('editor:catalog-children')(ev, { parentPath: '设计' }) as { options: Array<{ name: string }> }
    // 设计/ 预设子目录共 4 项（designCatalog 真源 defaults/constants.json）；
    // fixture 已建 世界观 → 已存在的同名兄弟目录从快捷方式中隐藏（createEntry 对重名一律拒绝）
    const names = children.options.map(o => o.name).sort()
    expect(names).toEqual(['封面设计', '角色设计', '发版介绍'].sort())

    const desc = await h('editor:catalog-descriptions')(ev) as Record<string, string>
    expect(desc['正文']).toBe('章节正文（.txt，文件名 NNNN-标题）')
    expect(desc['设计/世界观']).toBe('世界观设定目录，内部布局由作者决定')
  })

  it('目录全删后功能正常：树为空、清单全开、可手动重建、重名拒绝', async () => {
    // 逐个删除 fixture 的全部顶层目录（受控目录与普通目录同权删除）
    for (const dir of ['正文', '总纲', '章纲', '设计']) {
      await h('editor:delete-entry')(ev, { path: dir })
    }
    const empty = await h('editor:read-tree')(ev, '小说B') as { tree: TreeNode[] }
    expect(empty.tree).toEqual([])
    // 搜索作用域随空树收敛：无文件可搜且不报错
    const search = await h('editor:search-in-files')(ev, { query: '任意', mode: 'find' }) as { files: unknown[] }
    expect(search.files).toEqual([])
    // 小说项目根建议只含小说结构目录，不出现 剧本/ 分支
    const rootOptions = await h('editor:catalog-children')(ev, { parentPath: '.' }) as { options: Array<{ name: string }> }
    expect(rootOptions.options.map(o => o.name)).toEqual(['设计', '伏笔', '总纲', '卷纲', '章纲', '正文', '资料库'])
    // 手动重建：预设名与自定义名同口径落盘
    await h('editor:create-entry')(ev, { parentPath: '.', name: '正文', type: 'directory' })
    await h('editor:create-entry')(ev, { parentPath: '.', name: '自定义', type: 'directory' })
    expect(existsSync(join(novelDir, '正文'))).toBe(true)
    expect(existsSync(join(novelDir, '自定义'))).toBe(true)
    // 重名拒绝：目录与文件同名互斥（existsSync 口径）
    await expect(h('editor:create-entry')(ev, { parentPath: '.', name: '正文', type: 'directory' })).rejects.toThrow('该路径已存在同名文件/目录')
    await expect(h('editor:create-entry')(ev, { parentPath: '.', name: '正文', type: 'file' })).rejects.toThrow('该路径已存在同名文件/目录')
    // 重建后清单即时隐藏已存在项
    const after = await h('editor:catalog-children')(ev, { parentPath: '.' }) as { options: Array<{ name: string }> }
    expect(after.options.map(o => o.name)).toEqual(['设计', '伏笔', '总纲', '卷纲', '章纲', '资料库'])
  })
})

describe('写入 → 落盘 → 版本记录（直写车道，无提案队列）', () => {
  // 直写目标一律取 伏笔/（非正文目录）：正文（正文/ 下的 .txt）走章节事务唯一车道，
  // write 工具对该形态路径拒绝，合法直写不会落在 正文/。此处直接用 mkdir 建目录，
  // 不进全局 beforeEach 的目录清单——那份清单被「目录全删后可手动重建」用例逐项断言
  beforeEach(async () => { await mkdir(join(novelDir, '伏笔'), { recursive: true }) })

  it('AI 直写：writeAgentFile 落盘 + ai 版本记录 + 归属重键后的 filePath', async () => {
    await writeFile(join(novelDir, '伏笔', '第一章.md'), '原始', 'utf-8')
    const written = await writeAgentFile({
      cwd: novelDir, novelId: '小说B', relPath: '伏笔/第一章.md',
      content: 'AI 改写', agentId: 'novel-writer', taskId: 't1', baseline: '原始',
    })
    // 无需任何确认：落盘即最终态
    expect(await readFile(join(novelDir, '伏笔', '第一章.md'), 'utf-8')).toBe('AI 改写')
    expect(written.fileChange.filePath).toBe('伏笔/第一章.md')
    expect(written.fileChange.taskId).toBe('t1')
    // 落盘必须同步提交可回滚版本（无版本历史 = 无法回滚，直写即失去安全网）
    const versions = await new VersionRepository(novelDir, '小说B').listVersions()
    const entry = versions.items.find(s => s.filePath === '伏笔/第一章.md')
    expect(entry).toBeTruthy()
    expect(entry!.source).toBe('ai')
    expect(entry!.versionId).toBe(written.fileChange.versionId)
  })

  it('用户保存与 AI 直写共用同一条版本时间线（编辑器写入推 file-change 事件）', async () => {
    await h('editor:write-file')(ev, { filePath: '伏笔/第一章.md', content: '第一行\n原稿\n最后一行\n' })
    await writeAgentFile({
      cwd: novelDir, novelId: '小说B', relPath: '伏笔/第一章.md',
      content: '第一行\nAI 改稿\n最后一行\n', agentId: 'novel-writer', taskId: 't2',
      baseline: '第一行\n原稿\n最后一行\n',
    })
    const versions = await new VersionRepository(novelDir, '小说B').listVersions()
    expect(versions.items.map(item => item.source)).toEqual(['ai', 'user'])
    // 用户保存经 editor:write-file 推送的变更事件让渲染层文件树刷新（直写车道无需确认即刷新）
    expect(pushed.filter(frame => frame.channel === C().ipcChannels.AGENT_FILE_CHANGE)).toHaveLength(1)
    expect(pushed.find(frame => frame.channel === C().ipcChannels.AGENT_FILE_CHANGE)?.payload).toMatchObject({
      filePath: '伏笔/第一章.md', operation: 'replace',
    })
  })

  it('漂移拒绝保留磁盘内容：基线与磁盘不一致即拒写且不产生版本节点', async () => {
    await writeFile(join(novelDir, '伏笔', '第一章.md'), '原始', 'utf-8')
    const before = (await new VersionRepository(novelDir, '小说B').listVersions()).items.length
    await writeFile(join(novelDir, '伏笔', '第一章.md'), '用户手动改了', 'utf-8')
    await expect(writeAgentFile({
      cwd: novelDir, novelId: '小说B', relPath: '伏笔/第一章.md',
      content: 'AI 过期内容', agentId: 'novel-writer', taskId: 't3', baseline: '原始',
    })).rejects.toThrow(C().uiMessages.writeConflictDetected)
    expect(await readFile(join(novelDir, '伏笔', '第一章.md'), 'utf-8')).toBe('用户手动改了')
    expect((await new VersionRepository(novelDir, '小说B').listVersions()).items).toHaveLength(before)
  })

  it('并发写同一目标：共享基线只有一次落盘', async () => {
    await writeFile(join(novelDir, '伏笔', '并发.md'), '初始内容', 'utf-8')
    const results = await Promise.allSettled([
      writeAgentFile({ cwd: novelDir, novelId: '小说B', relPath: '伏笔/并发.md', content: '第一个写入', agentId: 'novel-writer', taskId: 'first', baseline: '初始内容' }),
      writeAgentFile({ cwd: novelDir, novelId: '小说B', relPath: '伏笔/并发.md', content: '第二个写入', agentId: 'novel-writer', taskId: 'second', baseline: '初始内容' }),
    ])
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1)
    expect(results.filter(result => result.status === 'rejected')).toHaveLength(1)
    expect(await readFile(join(novelDir, '伏笔', '并发.md'), 'utf-8')).toMatch(/第[一二]个写入/)
  })

  it('审阅提案与免审阅频道整体退役：待确认队列无任何注册入口', () => {
    const retired = [
      'editor:list-pending-changes', 'editor:get-pending-change', 'editor:update-pending-change',
      'editor:confirm-pending-change', 'editor:reject-pending-change',
      'editor:confirm-pending-changes-batch', 'editor:reject-pending-changes-batch',
      'editor:get-auto-approve', 'editor:set-auto-approve',
      'agent:proposal-created',
    ]
    for (const channel of retired) expect(handlers.has(channel), channel).toBe(false)
  })
})
