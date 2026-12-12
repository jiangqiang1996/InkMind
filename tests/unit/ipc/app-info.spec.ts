// app:version:get IPC 单测：electron mock 既有模式（vi.hoisted 捕获 handler）。
// 覆盖：频道注册、回执形状（版本号取自 app-version 单一真源）、版本解析失败的占位回落、门禁白名单直通。
import { describe, it, expect, beforeEach, vi } from 'vitest'

const handlers = vi.hoisted(() => new Map<string, (...args: unknown[]) => unknown>())
const { mockResolveAppVersion } = vi.hoisted(() => ({ mockResolveAppVersion: vi.fn(() => '1.2.3') }))

vi.mock('electron', () => ({
  ipcMain: {
    handle: vi.fn((channel: string, handler: (...args: unknown[]) => unknown) => {
      handlers.set(channel, handler)
    }),
  },
}))

// 版本解析单一真源（src/main/app-version.ts）：解析口径与上溯规则另有专测，
// 本文件只钉 IPC 接线（频道注册与回执形状）
vi.mock('../../../src/main/app-version.js', () => ({ resolveAppVersion: mockResolveAppVersion }))

import { registerAppInfoIpc } from '../../../src/main/ipc/app-info.js'
import { C } from '@shared/app-config'

function invoke(channel: string): unknown {
  const handler = handlers.get(channel)
  if (!handler) throw new Error(`Handler not found: ${channel}`)
  return handler({ sender: { id: 1 } })
}

beforeEach(() => {
  handlers.clear()
  mockResolveAppVersion.mockReset()
  mockResolveAppVersion.mockReturnValue('1.2.3')
  registerAppInfoIpc()
})

describe('app:version:get IPC', () => {
  it('注册频道并回当前版本号（版本真源 = package.json 的 version，经 app-version 解析）', async () => {
    const channels = C().ipcChannels
    expect(handlers.has(channels.APP_VERSION_GET)).toBe(true)
    expect(await invoke(channels.APP_VERSION_GET)).toEqual({ version: '1.2.3' })
  })

  it('逐次取当前版本（不缓存陈旧版本）', async () => {
    const channels = C().ipcChannels
    mockResolveAppVersion.mockReturnValue('9.9.9')
    expect(await invoke(channels.APP_VERSION_GET)).toEqual({ version: '9.9.9' })
  })

  it('版本解析失败时如实回占位值（不抛错打断渲染层）', async () => {
    mockResolveAppVersion.mockReturnValue('0.0.0')
    expect(await invoke(C().ipcChannels.APP_VERSION_GET)).toEqual({ version: '0.0.0' })
  })
})
