/**
 * 工作空间配置目录监听 —— 异常路径单测（真实 fs.watch 的替代桩）。
 *
 * 覆盖真实监听 spec（workspace-config-watch.spec.ts）无法确定性构造的防御分支：
 * - watcher.close() 抛错：停止路径只留痕，不打断调用方；
 * - watcher 'error' 事件：留痕并停止监听（watcher 已关、根已复位，可重新启动）；
 * - watch() 同步抛错：监听启动失败只留痕，watchedRoot 不落值（修复后重试可挂上）；
 * - macOS FSEvents 启动兜底检查：时间戳未变不误报，目录在检查前被移除时补报变更。
 *
 * 依赖边界：mock node:fs 的 watch（假 watcher 可编程 on/close），其余 fs 导出委托真实实现；
 * electron/workspace-init/skill-provider 与真实监听 spec 同款最小桩。
 */
import { describe, it, expect, beforeEach, afterEach, vi, type Mock } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { rmWithRetry } from '../../helpers/cleanup'

const fakeUserData = vi.hoisted(() => ({ path: '' }))
vi.mock('electron', () => ({
  app: { getPath: vi.fn(() => fakeUserData.path), getVersion: vi.fn(() => '0.0.0-test') },
  ipcMain: { handle: vi.fn() },
}))

const mockRoot = vi.hoisted(() => ({ current: '' as string | null }))
vi.mock('../../../src/main/fs/workspace-init.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../../../src/main/fs/workspace-init.js')>()
  return { ...actual, getWorkspaceRoot: vi.fn(async () => mockRoot.current) }
})

vi.mock('../../../src/main/skills/skill-provider.js', () => ({ invalidateSkillCatalog: vi.fn() }))

interface FakeWatcher {
  on: Mock
  close: Mock
}
const h = vi.hoisted(() => ({
  watch: vi.fn(),
  watchError: null as Error | null,
  closeError: null as Error | null,
  listeners: [] as Array<(event: string, filename: string | null) => void>,
  watcher: null as FakeWatcher | null,
  watchers: [] as FakeWatcher[],
  mkdirError: null as Error | null,
}))

vi.mock('node:fs', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs')>()
  return {
    ...actual,
    watch: (...args: unknown[]): unknown => {
      if (h.watchError) throw h.watchError
      h.watch(...args)
      h.listeners.push(args[2] as (event: string, filename: string | null) => void)
      const watcher: FakeWatcher = {
        on: vi.fn(),
        close: vi.fn(() => {
          if (h.closeError) throw h.closeError
        }),
      }
      h.watcher = watcher
      h.watchers.push(watcher)
      return watcher
    },
  }
})

vi.mock('node:fs/promises', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...actual,
    mkdir: async (...args: Parameters<typeof actual.mkdir>) => {
      if (h.mkdirError) {
        const error = h.mkdirError
        h.mkdirError = null
        throw error
      }
      return await actual.mkdir(...args)
    },
  }
})

import {
  restartWorkspaceConfigWatch,
  startWorkspaceConfigWatch,
  stopWorkspaceConfigWatch,
} from '../../../src/main/settings/workspace-config-watch.js'

const hooks = { onChanged: vi.fn() }

beforeEach(async () => {
  fakeUserData.path = await mkdtemp(join(tmpdir(), 'inkmind-watch-err-ud-'))
  mockRoot.current = await mkdtemp(join(tmpdir(), 'inkmind-watch-err-'))
  h.watch.mockClear()
  h.watchError = null
  h.closeError = null
  h.listeners = []
  h.watcher = null
  h.watchers = []
  h.mkdirError = null
})

afterEach(async () => {
  stopWorkspaceConfigWatch()
  await rmWithRetry(mockRoot.current ?? '')
  await rmWithRetry(fakeUserData.path)
  vi.restoreAllMocks()
})

describe('目录监听异常路径', () => {
  it('引导前（未注册钩子）重启为 no-op：不建监听', async () => {
    await expect(restartWorkspaceConfigWatch()).resolves.toBeUndefined()
    expect(h.watch).not.toHaveBeenCalled()
  })

  it('close 抛错只留痕：停止/重挂路径照常完成（watchedRoot 已复位）', async () => {
    await startWorkspaceConfigWatch(hooks)
    const first = h.watcher!
    h.closeError = new Error('句柄已失效')
    stopWorkspaceConfigWatch()
    expect(first.close).toHaveBeenCalledTimes(1)

    // 停止已复位 watchedRoot：再次启动重新创建监听（技能 + 代理两个域目录）
    await startWorkspaceConfigWatch(hooks)
    expect(h.watch).toHaveBeenCalledTimes(4)
  })

  it("watcher 'error' 事件：只停失效域，健康域继续，之后可补挂", async () => {
    await startWorkspaceConfigWatch(hooks)
    // 两个域各一个监听：watchers[0]=skills，watchers[1]=agents（arm 顺序）
    const [skillsWatcher, agentsWatcher] = h.watchers
    const errorHandler = agentsWatcher!.on.mock.calls.find(call => call[0] === 'error')?.[1] as (error: Error) => void
    expect(typeof errorHandler).toBe('function')

    errorHandler(new Error('监听失败'))
    // 只收失效的 agents 域：skills 句柄保持打开（此前会连带关掉健康域，热更新整体停摆）
    expect(agentsWatcher!.close).toHaveBeenCalledTimes(1)
    expect(skillsWatcher!.close).not.toHaveBeenCalled()

    // 同根再次启动只补挂缺失的 agents 域（不是重建两个）
    await startWorkspaceConfigWatch(hooks)
    expect(h.watch).toHaveBeenCalledTimes(3)
  })

  it('watch() 抛错：启动失败只留痕且不落 watchedRoot，修复后同根重试可挂上', async () => {
    h.watchError = new Error('EPERM: recursive 不受支持')
    await expect(startWorkspaceConfigWatch(hooks)).resolves.toBeUndefined()
    expect(h.watch).not.toHaveBeenCalled()

    h.watchError = null
    await startWorkspaceConfigWatch(hooks)
    expect(h.watch).toHaveBeenCalledTimes(2)
  })

  it('仅剩一个域时该域失效：watchedRoot 复位，后续启动重建两个域', async () => {
    // 首次 skills 域挂载失败、agents 成功：此时只剩一个监听
    h.watch.mockImplementationOnce(() => { throw new Error('EPERM: skills 不可监听') })
    await startWorkspaceConfigWatch(hooks)
    expect(h.watchers).toHaveLength(1)

    const errorHandler = h.watchers[0]!.on.mock.calls.find(call => call[0] === 'error')?.[1] as (error: Error) => void
    errorHandler(new Error('监听失败'))
    // 唯一监听失效 → watchedRoot 复位，下一次启动按两个域重建（首次失败的 watch 调用也计入计数）
    await startWorkspaceConfigWatch(hooks)
    expect(h.watch).toHaveBeenCalledTimes(4)
  })

  it('前置建目录失败只跳过该域，另一个域照常监听（下次启动补挂）', async () => {
    h.mkdirError = new Error('EPERM: mkdir 被拒')
    await startWorkspaceConfigWatch(hooks)
    // skills 建目录失败被跳过，agents 照常挂上
    expect(h.watch).toHaveBeenCalledTimes(1)

    // 同根再次启动补挂 skills
    await startWorkspaceConfigWatch(hooks)
    expect(h.watch).toHaveBeenCalledTimes(2)
  })

  it('macOS FSEvents 启动窗口：目录时间戳未变时不误报变更，启动后删除目录则补报变更', async () => {
    const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform')
    const withDarwin = async <T>(run: () => Promise<T>): Promise<T> => {
      Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true })
      try {
        return await run()
      } finally {
        if (originalPlatform) Object.defineProperty(process, 'platform', originalPlatform)
        else delete (process as { platform?: string }).platform
      }
    }
    try {
      // 首次启动：初始时间戳与检查时一致（无事件）→ 不补报
      const stable = vi.fn()
      await withDarwin(() => startWorkspaceConfigWatch({ onChanged: stable }))
      await new Promise(resolve => setTimeout(resolve, 500))
      expect(stable).not.toHaveBeenCalled()
      stopWorkspaceConfigWatch()

      // 启动后、检查定时器触发前目录被删除：stat 失败按「启动中移除」补报该域
      const removed = vi.fn()
      await withDarwin(() => startWorkspaceConfigWatch({ onChanged: removed }))
      await rm(join(mockRoot.current!, '.inkmind', 'skills'), { recursive: true, force: true })
      await vi.waitFor(() => expect(removed).toHaveBeenCalledWith('skills'), { timeout: 2_000 })
    } finally {
      stopWorkspaceConfigWatch()
    }
  })
})
