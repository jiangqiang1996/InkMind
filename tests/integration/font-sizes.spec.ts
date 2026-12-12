/**
 * 集成测试：三区域字号 IPC（registerSettingsIpc + 真实 fs）
 *
 * 验证：get 缺失/损坏回退出厂默认、save 钳制越界值后落盘、非法载荷拒绝、
 * 无工作空间抛错、保存后跨窗口广播 kind='fontSizes'。与 selection-actions 同款真实文件系统模式。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtemp, mkdir, writeFile, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { rmWithRetry } from '../helpers/cleanup'
import type { WindowManager } from '../../src/main/window-manager.js'

// vi.hoisted：vi.mock 工厂被提升到文件顶部，handlers/mockRoot 必须提前声明（项目约定）
const { handlers, mockRoot } = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  mockRoot: { current: '' },
}))

vi.mock('electron', () => ({
  ipcMain: { handle: vi.fn((channel: string, fn: (...args: unknown[]) => unknown) => handlers.set(channel, fn)) },
  app: { getPath: vi.fn(() => 'C:/inkmind-fake-userdata') },
  safeStorage: { isEncryptionAvailable: vi.fn(() => false) },
}))

let root = ''

vi.mock('../../src/main/fs/workspace-init.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/fs/workspace-init')>()
  return { ...actual, getWorkspaceRoot: vi.fn(async () => mockRoot.current || null) }
})

const broadcastMock = vi.fn()
const mockWindowManager = {
  getNovelIdByWebContents: vi.fn(),
  getWebContents: vi.fn(() => ({ send: vi.fn() })),
  broadcastRendererConfigChanged: broadcastMock,
} as unknown as WindowManager

beforeEach(async () => {
  handlers.clear()
  broadcastMock.mockClear()
  root = await mkdtemp(join(tmpdir(), 'inkmind-int-fontsizes-'))
  mockRoot.current = root
  await mkdir(join(root, '.inkmind'), { recursive: true })
  const mod = await import('../../src/main/ipc/settings.js')
  mod.registerSettingsIpc(mockWindowManager)
  // registerSettingsIpc 为同步函数，返回时 get/save 两个通道均已注册
  expect(handlers.has('settings:font-sizes:get') && handlers.has('settings:font-sizes:save')).toBe(true)
})

afterEach(async () => {
  await rmWithRetry(root)
})

describe('三区域字号 IPC', () => {
  it('文件缺失时 get 返回出厂默认（删除工作空间内容 = 恢复出厂）', async () => {
    const get = handlers.get('settings:font-sizes:get')!
    const result = await get() as { fontSizes: Record<string, number> }
    expect(result.fontSizes).toEqual({ sidebar: 13, editor: 18, timeline: 12 })
  })

  it('save 持久化后 get 返回保存值，并广播 kind=fontSizes', async () => {
    const save = handlers.get('settings:font-sizes:save')!
    const get = handlers.get('settings:font-sizes:get')!
    const saved = await save(null, { fontSizes: { sidebar: 16, editor: 24, timeline: 14 } }) as { success: boolean }
    expect(saved.success).toBe(true)
    expect(broadcastMock).toHaveBeenCalledWith({ kind: 'fontSizes' })

    const disk = JSON.parse(await readFile(join(root, '.inkmind', 'font-sizes.json'), 'utf-8'))
    expect(disk).toEqual({ sidebar: 16, editor: 24, timeline: 14 })

    const result = await get() as { fontSizes: Record<string, number> }
    expect(result.fontSizes).toEqual({ sidebar: 16, editor: 24, timeline: 14 })
  })

  it('save 把越界值钳制到区域范围后再落盘', async () => {
    const save = handlers.get('settings:font-sizes:save')!
    const saved = await save(null, { fontSizes: { sidebar: 999, editor: -5, timeline: 12.6 } }) as { fontSizes: Record<string, number> }
    expect(saved.fontSizes).toEqual({ sidebar: 22, editor: 12, timeline: 13 })
  })

  it('save 拒绝缺键载荷：防止缺失区域被静默回退默认并落盘', async () => {
    const save = handlers.get('settings:font-sizes:save')!
    await expect(save(null, { fontSizes: { sidebar: 14, editor: 18 } })).rejects.toThrow('字号参数无效')
    await expect(save(null, { fontSizes: { sidebar: 14, editor: '18', timeline: 12 } })).rejects.toThrow('字号参数无效')
    await expect(save(null, {})).rejects.toThrow('字号参数无效')
    await expect(save(null, null)).rejects.toThrow('字号参数无效')
  })

  it('文件损坏时 get 回退默认（宽容自愈，不抛英文解析错误）', async () => {
    await writeFile(join(root, '.inkmind', 'font-sizes.json'), 'not-json{{', 'utf-8')
    const get = handlers.get('settings:font-sizes:get')!
    const result = await get() as { fontSizes: Record<string, number> }
    expect(result.fontSizes).toEqual({ sidebar: 13, editor: 18, timeline: 12 })
  })

  it('无工作空间时 get/save 均抛「工作空间未初始化」', async () => {
    mockRoot.current = ''
    const get = handlers.get('settings:font-sizes:get')!
    const save = handlers.get('settings:font-sizes:save')!
    await expect(get()).rejects.toThrow('工作空间未初始化')
    await expect(save(null, { fontSizes: { sidebar: 13, editor: 18, timeline: 12 } })).rejects.toThrow('工作空间未初始化')
  })
})
