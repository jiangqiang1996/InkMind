/**
 * IPC 工作空间目录守卫单测（src/main/ipc/workspace-dir.ts）
 * 覆盖：根存在时返回根 / `<root>/.inkmind`；根缺失统一抛「工作空间未初始化」。
 * 各 IPC 模块共用本实现（此前 6 份同形实现各自维护文案）。
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { join } from 'node:path'

const state = vi.hoisted(() => ({ root: null as string | null }))
vi.mock('../../../src/main/fs/workspace-init.js', () => ({
  getWorkspaceRoot: async () => state.root,
}))

const { requireWorkspaceRoot, requireInkmindDir } = await import('../../../src/main/ipc/workspace-dir.js')
const { C } = await import('../../../src/shared/app-config.js')

beforeEach(() => {
  state.root = null
})

describe('workspace-dir', () => {
  it('根存在：requireWorkspaceRoot 返回根，requireInkmindDir 返回 <root>/.inkmind', async () => {
    state.root = '/ws'
    await expect(requireWorkspaceRoot()).resolves.toBe('/ws')
    await expect(requireInkmindDir()).resolves.toBe(join('/ws', '.inkmind'))
  })

  it('根缺失：两个入口统一抛「工作空间未初始化」', async () => {
    state.root = null
    await expect(requireWorkspaceRoot()).rejects.toThrow(C().uiMessages.workspaceNotReady)
    await expect(requireInkmindDir()).rejects.toThrow(C().uiMessages.workspaceNotReady)
  })
})
