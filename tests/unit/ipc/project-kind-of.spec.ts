// IPC 项目类型裁决：记录 kind 优先（目录清空仍保持类型），缺记录/异常回退目录事实。
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, mkdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { WindowManager } from '../../../src/main/window-manager.js'

const mocks = vi.hoisted(() => ({
  getWorkspaceRoot: vi.fn(),
  getNovelRecord: vi.fn(),
  getAppConfigPath: vi.fn(() => '/ws/config.json'),
}))

vi.mock('../../../src/main/fs/workspace-init.js', () => ({
  getWorkspaceRoot: mocks.getWorkspaceRoot,
  getAppConfigPath: mocks.getAppConfigPath,
}))
vi.mock('../../../src/main/fs/novel-ops.js', () => ({ getNovelRecord: mocks.getNovelRecord }))

const { projectKindOfEvent } = await import('../../../src/main/ipc/project-kind-of.js')

const sender = { id: 1 }
let cwd = ''
const windowManager = { getNovelIdByWebContents: vi.fn(() => 'nv-1') } as unknown as WindowManager

beforeEach(async () => {
  vi.clearAllMocks()
  mocks.getWorkspaceRoot.mockResolvedValue('/ws')
  mocks.getNovelRecord.mockResolvedValue({ kind: 'screenplay' })
  cwd = await mkdtemp(join(tmpdir(), 'inkmind-project-kind-of-'))
})

describe('projectKindOfEvent', () => {
  it('记录 kind 优先：即使目录被清空仍返回固化类型', async () => {
    const event = { sender }
    expect(await projectKindOfEvent(windowManager, event, cwd)).toBe('screenplay')
    expect(mocks.getNovelRecord).toHaveBeenCalledWith('/ws', 'nv-1', '/ws/config.json')

    mocks.getNovelRecord.mockResolvedValueOnce({ kind: 'novel' })
    expect(await projectKindOfEvent(windowManager, event, cwd)).toBe('novel')
  })

  it('无 sender / 非作品窗口 / 记录缺失：回退目录事实', async () => {
    await mkdir(join(cwd, '设计', '剧本设定'), { recursive: true })
    expect(await projectKindOfEvent(windowManager, null, cwd)).toBe('screenplay')
    expect(await projectKindOfEvent(windowManager, { sender }, cwd)).toBe('screenplay')

    mocks.getWorkspaceRoot.mockResolvedValueOnce(null)
    expect(await projectKindOfEvent(windowManager, { sender }, cwd)).toBe('screenplay')

    mocks.getWorkspaceRoot.mockResolvedValueOnce('/ws')
    mocks.getNovelRecord.mockResolvedValueOnce(null)
    expect(await projectKindOfEvent(windowManager, { sender }, cwd)).toBe('screenplay')
  })

  it('记录读取异常与根读取异常均不抛出，回退出厂缺省小说', async () => {
    mocks.getNovelRecord.mockRejectedValueOnce(new Error('损坏'))
    expect(await projectKindOfEvent(windowManager, { sender }, cwd)).toBe('novel')
    mocks.getWorkspaceRoot.mockRejectedValueOnce(new Error('未就绪'))
    expect(await projectKindOfEvent(windowManager, { sender }, cwd)).toBe('novel')
    await rm(cwd, { recursive: true, force: true })
  })
})
