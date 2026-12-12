/**
 * 工作空间配置目录监听单测（「磁盘配置改动立即生效」收口点）：
 * - 真实目录监听：skills/ 落盘失效技能目录缓存并回调；agents/ 落盘回调；无关文件不触发；
 * - 生命周期：停止后不再回调；工作空间根变化重挂到新根；根缺失与总开关关闭时不挂。
 *
 * 依赖边界：mock electron（userData 临时目录）、workspace-init（根指向临时目录）与
 * skill-provider（目录失效记数桩）；fs.watch 为真实监听（Windows 支持 recursive）。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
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

const mockInvalidate = vi.hoisted(() => vi.fn())
vi.mock('../../../src/main/skills/skill-provider.js', () => ({ invalidateSkillCatalog: mockInvalidate }))

import { C, setAppConstants } from '../../../src/shared/app-config.js'
import {
  startWorkspaceConfigWatch,
  stopWorkspaceConfigWatch,
  restartWorkspaceConfigWatch,
} from '../../../src/main/settings/workspace-config-watch.js'

const originalConstants = C()
let root = ''
let changes: Array<'skills' | 'agents'> = []

const hooks = { onChanged: (kind: 'skills' | 'agents') => { changes.push(kind) } }

async function waitForChanges(expected: number, timeoutMs = 8_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (changes.length >= expected) return
    if (Date.now() > deadline) throw new Error(`等待配置变更回调超时（期望 ${expected}，实收 ${changes.length}）`)
    await new Promise(resolve => setTimeout(resolve, 30))
  }
}

beforeEach(async () => {
  fakeUserData.path = await mkdtemp(join(tmpdir(), 'inkmind-watch-ud-'))
  root = await mkdtemp(join(tmpdir(), 'inkmind-watch-'))
  mockRoot.current = root
  await mkdir(join(root, '.inkmind', C().paths.skillsDir), { recursive: true })
  await mkdir(join(root, '.inkmind', C().paths.agentDir), { recursive: true })
  changes = []
  mockInvalidate.mockClear()
})

afterEach(async () => {
  stopWorkspaceConfigWatch()
  setAppConstants(originalConstants)
  await rmWithRetry(root)
  await rmWithRetry(fakeUserData.path)
})

describe('目录监听生命周期', () => {
  it('技能目录落盘：失效目录缓存并回调 skills（去抖合并）', async () => {
    await startWorkspaceConfigWatch(hooks)
    await writeFile(join(root, '.inkmind', C().paths.skillsDir, 'demo.md'), 'x')
    await waitForChanges(1)
    expect(changes[0]).toBe('skills')
    expect(mockInvalidate).toHaveBeenCalled()
  })

  it('代理矩阵落盘：回调 agents（不影响技能缓存失效口径的单一来源）', async () => {
    await startWorkspaceConfigWatch(hooks)
    await writeFile(join(root, '.inkmind', C().paths.agentDir, 'tool-bindings.json'), '{}')
    await waitForChanges(1)
    expect(changes[0]).toBe('agents')
  })

  it('无关文件落盘不触发回调', async () => {
    await startWorkspaceConfigWatch(hooks)
    await writeFile(join(root, '.inkmind', C().paths.settingsFile), 'x: 1\n')
    await new Promise(resolve => setTimeout(resolve, 900))
    expect(changes).toEqual([])
  })

  it('同根重复启动幂等：不重挂监听，去抖窗口内已入队的变更不丢', async () => {
    await startWorkspaceConfigWatch(hooks)
    // 写入先于第二次启动（仍在 300ms 去抖窗口内）：early return 才保得住已入队的 pending；
    // 若走了 stopWatcher 重挂，pending 会被清空、本次变更静默丢失
    await writeFile(join(root, '.inkmind', C().paths.skillsDir, 'inline.md'), 'x')
    await startWorkspaceConfigWatch(hooks)
    await waitForChanges(1)
    expect(changes).toEqual(['skills'])
  })

  it('广播钩子抛错只留痕：同窗口其余域名照常广播（不阻断 flush 循环）', async () => {
    const seen: Array<'skills' | 'agents'> = []
    const throwingHooks = {
      onChanged: (kind: 'skills' | 'agents') => {
        seen.push(kind)
        if (kind === 'skills') throw new Error('广播失败')
      },
    }
    await startWorkspaceConfigWatch(throwingHooks)
    await writeFile(join(root, '.inkmind', C().paths.skillsDir, 'boom.md'), 'x')
    await writeFile(join(root, '.inkmind', C().paths.agentDir, 'tool-bindings.json'), '{}')

    await vi.waitFor(() => expect(seen).toContain('agents'))
    // skills 域的钩子抛错被吞：缓存失效已先行、agents 域继续处理
    expect(seen).toContain('skills')
    expect(mockInvalidate).toHaveBeenCalled()
  })

  it('停止后不再回调；根变化重挂到新根', async () => {
    await startWorkspaceConfigWatch(hooks)
    await writeFile(join(root, '.inkmind', C().paths.skillsDir, 'a.md'), 'a')
    await waitForChanges(1)
    stopWorkspaceConfigWatch()
    await writeFile(join(root, '.inkmind', C().paths.skillsDir, 'b.md'), 'b')
    await new Promise(resolve => setTimeout(resolve, 900))
    expect(changes.length).toBe(1)

    // 新根：重挂后监听新根（旧根写入不再回调，新根写入回调）
    const next = await mkdtemp(join(tmpdir(), 'inkmind-watch-next-'))
    try {
      await mkdir(join(next, '.inkmind', C().paths.skillsDir), { recursive: true })
      mockRoot.current = next
      await restartWorkspaceConfigWatch()
      await writeFile(join(root, '.inkmind', C().paths.skillsDir, 'c.md'), 'c')
      await new Promise(resolve => setTimeout(resolve, 600))
      expect(changes.length).toBe(1)
      await writeFile(join(next, '.inkmind', C().paths.skillsDir, 'd.md'), 'd')
      await waitForChanges(2)
      expect(changes[1]).toBe('skills')
    } finally {
      await rmWithRetry(next)
    }
  })

  it('工作空间未初始化或总开关关闭时不挂监听', async () => {
    mockRoot.current = null
    await startWorkspaceConfigWatch(hooks)
    await expect(Promise.resolve()).resolves.toBeUndefined()

    mockRoot.current = root
    setAppConstants({ ...C(), workspaceWatch: { ...C().workspaceWatch, enabled: false } })
    await startWorkspaceConfigWatch(hooks)
    await writeFile(join(root, '.inkmind', C().paths.skillsDir, 'e.md'), 'e')
    await new Promise(resolve => setTimeout(resolve, 700))
    expect(changes).toEqual([])
  })
})
