import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { WindowManager } from '../../src/main/window-manager.js'
import type { FileChangeSummary } from '../../src/shared/types/index.js'
import type { RollbackVersionResponse, VersionDiffResponse, VersionListResponse } from '../../src/shared/types/version.js'
import { rmWithRetry } from '../helpers/cleanup'

const handlers = vi.hoisted(() => new Map<string, (...args: unknown[]) => unknown>())
vi.mock('electron', () => ({
  ipcMain: { handle: (channel: string, handler: (...args: unknown[]) => unknown) => handlers.set(channel, handler) },
  app: { getPath: () => 'C:/inkmind-fake-userdata', getAppPath: () => process.cwd() },
  safeStorage: { isEncryptionAvailable: () => false },
}))

import { registerAgentIpc } from '../../src/main/ipc/agent.js'
import { registerEditorIpc } from '../../src/main/ipc/editor.js'
import { writeAgentFile } from '../../src/main/agent/agent-write.js'
import { releaseVersionRepository } from '../../src/main/agent/version-repository.js'
import { C } from '../../src/shared/app-config.js'

// IPC 通道名（与被测主进程同源 defaults/constants.json ipcChannels 段）
const IPC_CHANNELS = C().ipcChannels

const novelId = '版本历史集成小说'
const filePath = '伏笔/第一章.md'
let cwd: string
const events: Array<{ channel: string; payload: FileChangeSummary }> = []
const manager = {
  getNovelIdByWebContents: () => novelId,
  getNovelCwdByEvent: () => cwd,
  getNovelCwd: () => cwd,
  getWebContents: () => ({ send: (channel: string, payload: FileChangeSummary) => events.push({ channel, payload }) }),
  onNovelWindowClosed: () => () => {},
} as unknown as WindowManager

function register() {
  handlers.clear()
  registerAgentIpc(manager)
  registerEditorIpc(manager)
}

async function invoke<T>(channel: string, data?: unknown): Promise<T> {
  const handler = handlers.get(channel)
  if (!handler) throw new Error(`未注册频道：${channel}`)
  return await handler({ sender: {} }, data) as T
}

beforeEach(async () => {
  cwd = await mkdtemp(join(tmpdir(), 'inkmind-int-version-history-'))
  await mkdir(join(cwd, '伏笔'))
  await mkdir(join(cwd, '.inkmind'))
  events.length = 0
  register()
})

afterEach(async () => {
  releaseVersionRepository(cwd, novelId)
  await rmWithRetry(cwd)
})

const list = () => invoke<VersionListResponse>(IPC_CHANNELS.AGENT_VERSION_LIST)
const save = (content: string) => invoke(IPC_CHANNELS.EDITOR_WRITE_FILE, { filePath, content })
/** AI 直写车道（写入一律直写，审阅提案车道已退役）：与对话同一条 writeAgentFile */
const agentWrite = (content: string, baseline: string | null) =>
  writeAgentFile({ cwd, novelId, relPath: filePath, content, agentId: 'novel-writer', taskId: 'ai-task', baseline })
const diff = (versionId: string) => invoke<VersionDiffResponse>(IPC_CHANNELS.AGENT_VERSION_DIFF, { versionId })
const restore = (versionId: string, force = false, content?: string) => invoke<RollbackVersionResponse>(IPC_CHANNELS.AGENT_VERSION_ROLLBACK, { versionId, force, content })

describe('真实工作区版本历史 IPC 闭环', () => {
  it('用户保存与 AI 直写在重新注册后仍可预览与恢复，空保存保持历史不变', async () => {
    await save('第一行\n原稿\n最后一行\n')
    await agentWrite('第一行\nAI 改稿\n最后一行\n', '第一行\n原稿\n最后一行\n')
    const beforeRestart = (await list()).items
    expect(beforeRestart.map(item => item.source)).toEqual(['ai', 'user'])
    const versionId = beforeRestart[0].versionId
    await save('第一行\nAI 改稿\n最后一行\n')
    expect((await list()).items.map(item => item.versionId)).toEqual(beforeRestart.map(item => item.versionId))

    releaseVersionRepository(cwd, novelId)
    register()
    expect((await list()).items.map(item => item.versionId)).toEqual(beforeRestart.map(item => item.versionId))
    const change = await diff(versionId)
    expect(change.beforeContent).toBe('第一行\n原稿\n最后一行\n')
    expect(change.afterContent).toBe('第一行\nAI 改稿\n最后一行\n')
    expect([change.addedLines, change.removedLines]).toEqual([1, 1])
    const result = await restore(versionId)
    expect(result.success).toBe(true)
    expect(await readFile(join(cwd, filePath), 'utf8')).toBe(change.beforeContent)
    expect((await list()).items.map(item => item.source)).toEqual(['rollback', 'ai', 'user'])
    // 变更推送序列（编辑器与回滚两处入口）：writeAgentFile 自身不推送，
    // AI 直写的 AGENT_FILE_CHANGE 由会话层发出（agent-flow.spec.ts 同款断言）
    expect(events.filter(event => event.channel === IPC_CHANNELS.AGENT_FILE_CHANGE).map(event => event.payload.operation)).toEqual(['replace', 'rollback'])
    if (result.success) expect(result.fileChange.versionId).not.toBe(versionId)
  })

  it('漂移拒绝保留磁盘内容，强制恢复保留保护版本且回滚节点可再次恢复', async () => {
    await save('原稿')
    await save('已保存修改')
    const target = (await list()).items[0].versionId
    await writeFile(join(cwd, filePath), '外部编辑器的重要修改', 'utf8')
    const conflict = await restore(target)
    expect(conflict).toEqual({ success: false, reason: 'working-tree-changed', currentContent: '外部编辑器的重要修改', targetContent: '原稿', baseContent: '已保存修改' })
    expect(await readFile(join(cwd, filePath), 'utf8')).toBe('外部编辑器的重要修改')
    expect((await list()).items).toHaveLength(2)
    const forced = await restore(target, true)
    expect(forced.success).toBe(true)
    expect(await readFile(join(cwd, filePath), 'utf8')).toBe('原稿')
    const versions = (await list()).items
    expect(versions.map(item => item.source)).toEqual(['rollback', 'user', 'user', 'user'])
    expect((await diff(versions[1].versionId)).afterContent).toBe('外部编辑器的重要修改')
    releaseVersionRepository(cwd, novelId)
    register()
    expect((await restore(versions[0].versionId)).success).toBe(true)
    expect(await readFile(join(cwd, filePath), 'utf8')).toBe('外部编辑器的重要修改')
  })

  it('恢复目标可编辑后落盘为回滚版本，非字符串内容在 IPC 边界拒绝', async () => {
    await save('原稿\n尾行\n')
    await save('AI 改稿\n尾行\n')
    const target = (await list()).items[0].versionId
    await expect(restore(target, false, 42 as unknown as string)).rejects.toThrow('恢复内容参数无效')
    expect(await readFile(join(cwd, filePath), 'utf8')).toBe('AI 改稿\n尾行\n')
    const result = await restore(target, false, '原稿\n尾行\n人工补段\n')
    expect(result.success).toBe(true)
    expect(await readFile(join(cwd, filePath), 'utf8')).toBe('原稿\n尾行\n人工补段\n')
    const versions = (await list()).items
    expect(versions.map(item => item.source)).toEqual(['rollback', 'user', 'user'])
    const rolled = await diff(versions[0].versionId)
    expect(rolled.beforeContent).toBe('AI 改稿\n尾行\n')
    expect(rolled.afterContent).toBe('原稿\n尾行\n人工补段\n')
  })

  it('路径穿越、畸形哈希与非布尔强制参数均在 IPC 边界拒绝', async () => {
    await save('保持原稿')
    const versionId = (await list()).items[0].versionId
    await expect(invoke(IPC_CHANNELS.AGENT_VERSION_LIST, { filePath: '../越界.txt' })).rejects.toThrow()
    await expect(invoke(IPC_CHANNELS.AGENT_VERSION_DIFF, { versionId: '../HEAD' })).rejects.toThrow()
    await expect(invoke(IPC_CHANNELS.AGENT_VERSION_ROLLBACK, { versionId, force: 'true' })).rejects.toThrow()
    expect(await readFile(join(cwd, filePath), 'utf8')).toBe('保持原稿')
    expect((await list()).items.map(item => item.versionId)).toEqual([versionId])
  })
})
