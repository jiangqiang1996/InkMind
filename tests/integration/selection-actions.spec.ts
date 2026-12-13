/**
 * 集成测试：选区快捷操作配置 IPC（registerSettingsIpc + 真实 fs）
 *
 * 验证：get 返回默认/持久化配置、save 归一化后落盘、无工作空间降级、
 * 非法输入拒绝。与 tool-matrix/permission 同款真实文件系统模式。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtemp, mkdir, writeFile, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { rmWithRetry } from '../helpers/cleanup'

// vi.hoisted：vi.mock 工厂被提升到文件顶部，handlers/mockRoot 必须提前声明（项目约定，消除对求值顺序的隐式依赖）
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

const mockWindowManager = {
  getNovelIdByWebContents: vi.fn(),
  getWebContents: vi.fn(() => ({ send: vi.fn() })),
  broadcastRendererConfigChanged: vi.fn(),
} as unknown as import('../../src/main/window-manager.js').WindowManager

beforeEach(async () => {
  handlers.clear()
  root = await mkdtemp(join(tmpdir(), 'inkmind-int-actions-'))
  mockRoot.current = root
  await mkdir(join(root, '.inkmind'), { recursive: true })
  const mod = await import('../../src/main/ipc/settings.js')
  mod.registerSettingsIpc(mockWindowManager)
  // registerSettingsIpc 为同步函数，返回时 get/save 两个通道均已注册；
  // 同步断言即可（原轮询等待与超时分支为不可达死代码，且依赖 Node 22+ 的 Promise.withResolvers）
  expect(handlers.has('settings:selection-actions:get') && handlers.has('settings:selection-actions:save')).toBe(true)
})

afterEach(async () => {
  await rmWithRetry(root)
})

describe('选区快捷操作 IPC', () => {
  it('未配置时 get 返回默认快捷操作', async () => {
    const get = handlers.get('settings:selection-actions:get')!
    const result = await get() as { actions: Array<{ id: string; label: string }> }
    expect(result.actions.length).toBeGreaterThanOrEqual(5)
    expect(result.actions.some(a => a.label === '润色')).toBe(true)
    expect(result.actions.some(a => a.label === '缩句')).toBe(true)
  })

  it('save 持久化后 get 返回保存的配置（改名/改提示词/排序）', async () => {
    const save = handlers.get('settings:selection-actions:save')!
    const get = handlers.get('settings:selection-actions:get')!
    const saved = await save(null, {
      actions: [
        { id: 'custom-1', label: '武侠化', prompt: '先调用 get_selection，再用武侠风格改写。' },
        { id: 'builtin-condense', label: '极度精简', prompt: '先调用 get_selection，再极限压缩。' },
      ],
    }) as { success: boolean }
    expect(saved.success).toBe(true)

    const result = await get() as { actions: Array<{ id: string; label: string }> }
    expect(result.actions).toHaveLength(2)
    expect(result.actions[0]).toMatchObject({ id: 'custom-1', label: '武侠化' })
    expect(result.actions[1]).toMatchObject({ id: 'builtin-condense', label: '极度精简' })

    // 真实落盘验证
    const onDisk = JSON.parse(await readFile(join(root, '.inkmind', 'selection-actions.json'), 'utf-8'))
    expect(onDisk).toHaveLength(2)
    expect(onDisk[0].prompt).toBe('先调用 get_selection，再用武侠风格改写。')
  })

  it('save 过滤空字段项并归一化（提示词不再要求占位符）', async () => {
    const save = handlers.get('settings:selection-actions:save')!
    const result = await save(null, {
      actions: [
        { id: 'ok', label: '有效', prompt: '先调用 get_selection，再改写。' },
        { id: 'bad', label: '', prompt: '没有名称' },
      ],
    }) as { actions: Array<{ id: string }> }
    expect(result.actions).toHaveLength(1)
    expect(result.actions[0].id).toBe('ok')
  })

  it('save 全部非法时回退默认配置', async () => {
    const save = handlers.get('settings:selection-actions:save')!
    const result = await save(null, { actions: [{ label: '', prompt: '' }] }) as { actions: Array<{ label: string }> }
    expect(result.actions.some(a => a.label === '润色')).toBe(true)
  })

  it('save 参数无效时抛错', async () => {
    const save = handlers.get('settings:selection-actions:save')!
    await expect(save(null, null)).rejects.toThrow('快捷操作参数无效')
    await expect(save(null, { notActions: true })).rejects.toThrow('快捷操作参数无效')
  })

  it('配置文件损坏时 get 回退默认（自愈）', async () => {
    await writeFile(join(root, '.inkmind', 'selection-actions.json'), 'not-json{{', 'utf-8')
    const get = handlers.get('settings:selection-actions:get')!
    const result = await get() as { actions: Array<{ label: string }> }
    expect(result.actions.some(a => a.label === '润色')).toBe(true)
  })

  it('无工作空间时 get 与 save 均抛错（口径统一，避免可编辑不可保存的死路）', async () => {
    mockRoot.current = ''
    const get = handlers.get('settings:selection-actions:get')!
    const save = handlers.get('settings:selection-actions:save')!
    await expect(get()).rejects.toThrow('工作空间未初始化')
    await expect(save(null, { actions: [] })).rejects.toThrow('工作空间未初始化')
  })
})
