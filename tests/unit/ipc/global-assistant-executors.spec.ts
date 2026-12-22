/**
 * 全局助手的确认卡执行器（ipc/global-assistant）单测：
 *
 * 「模型永远无法静默改全局配置」这条产品姿态的执行半边——建卡后由用户确认，
 * 执行器在确认时刻才落盘/创建/清除。本文件钉住九类变更型执行器的行为：
 *   · 参数非法 → 执行失败（failed + 中文原因），不落盘；
 *   · 执行器失败（错误原样上报，不广播刷新）；
 *   · 成功 → 落盘/创建 + 广播（技能绑定 / 模型清单）；
 *   · 忙判定（工作流在途 / 导入在途 → 恢复出厂被拒）。
 *
 * 真实 global-action-store 单例（建卡 → 确认 → 异步终态）走产品同一条链路。
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { tmpdir } from 'node:os'
import { mkdtemp, mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import type { GlobalActionCard, GlobalActionKind } from '@shared/types/global-assistant'

const h = vi.hoisted(() => ({
  root: '',
  novel: { id: 'nv-1', name: '书甲', path: '/ws/nv-1' } as { id: string; name: string; path: string } | null,
  resetReport: { removedEntries: ['a', 'b'], failures: [] } as { removedEntries: string[]; failures: Array<{ target: string; reason: string }> },
  createNovel: vi.fn(async (_root: string, args: { name?: string; kind?: 'novel' | 'screenplay'; sourceNovelId?: string }): Promise<Record<string, unknown>> => ({
    id: 'nv-new', name: args.name ?? '新书', path: '/ws/nv-new', kind: args.kind ?? 'novel',
  })),
  updateToolBindings: vi.fn(async (_dir: string, agentId: string, entries: readonly string[]) => ({
    agentId,
    label: agentId === 'novel-general' ? '通用代理' : '我的代理',
    toolNames: [...entries],
    target: 'builtin' as 'builtin' | 'custom',
  })),
  capabilities: new Map<string, { run: (args: Record<string, unknown>) => Promise<unknown> }>(),
  resetCalls: [] as string[],
  closedWindows: 0,
  reloadConstants: 0,
  invalidateSkills: 0,
}))

vi.mock('electron', () => ({
  ipcMain: { handle: vi.fn() },
  app: { isPackaged: false, getPath: vi.fn(() => '/fake/userData'), getAppPath: vi.fn(() => process.cwd()) },
}))

vi.mock('../../../src/main/fs/workspace-init.js', () => ({
  getWorkspaceRoot: vi.fn(async () => h.root),
  getAppConfigPath: vi.fn(() => '/cfg/app.json'),
  readAppConfigStrict: vi.fn(async () => ({
    workspaceRoot: h.root,
    novels: [{ id: 'nv-1', name: '书甲', path: join(h.root, 'nv-1') }],
  })),
}))

vi.mock('../../../src/main/fs/novel-ops.js', () => ({
  getNovelRecord: vi.fn(async () => h.novel),
  createNovel: h.createNovel,
  listNovels: vi.fn(async () => []),
}))





// 本文件只验确认卡执行器；跨进程内核锁由 start-lock 自己的单测负责，不在执行器用例里真实竞争。
vi.mock('../../../src/main/fs/factory-reset.js', () => ({
  resetWorkspaceToFactory: vi.fn(async (root: string) => {
    h.resetCalls.push(root)
    return h.resetReport
  }),
}))

vi.mock('../../../src/main/fs/agent-config.js', () => ({
  effectiveScopes: vi.fn(async () => ({})),
  defaultScopeFor: vi.fn(() => 'both'),
  effectiveToolBindings: vi.fn(async () => ({})),
  persistToolBindings: vi.fn(async () => undefined),
  persistSkillBindings: vi.fn(async () => undefined),
}))

vi.mock('../../../src/main/fs/tool-binding-edit.js', () => ({
  updateAgentToolBindings: h.updateToolBindings,
}))

vi.mock('../../../src/main/agent/import-staging.js', () => ({
  isImportRunning: vi.fn(() => false),
  isImportBusy: vi.fn(async () => false),
  resolveImportSources: vi.fn(async () => []),
  attachImportStagingWindowManager: vi.fn(),
}))

vi.mock('../../../src/main/active-window-manager.js', () => ({
  getActiveWindowManager: vi.fn(() => ({
    registerBackgroundCwd: vi.fn(),
    unregisterBackgroundCwd: vi.fn(),
    broadcastRendererConfigChanged: vi.fn(),
    getListWebContents: vi.fn(() => ({ send: vi.fn() })),
    getNovelWebContents: vi.fn(() => ({ send: vi.fn() })),
  })),
}))

vi.mock('../../../src/main/agent/global-capability-tools.js', () => ({
  capabilityOf: (name: string) => h.capabilities.get(name),
}))

vi.mock('../../../src/main/app-config.js', () => ({
  reloadAppConstants: vi.fn(() => { h.reloadConstants += 1 }),
  isLoaderProtectedConfigPath: vi.fn(() => false),
}))

vi.mock('../../../src/main/theme.js', () => ({ initThemeFromConfig: vi.fn(async () => undefined) }))
vi.mock('../../../src/main/skills/skill-provider.js', () => ({ invalidateSkillCatalog: vi.fn(() => { h.invalidateSkills += 1 }) }))
vi.mock('../../../src/main/logger.js', () => ({ writeLog: vi.fn() }))

import { registerGlobalAssistantIpc } from '../../../src/main/ipc/global-assistant.js'
import { clearGlobalActions, getGlobalAction, saveGlobalAction, startGlobalAction } from '../../../src/main/agent/global-action-store.js'
import type { WindowManager } from '../../../src/main/window-manager'

const mockWindowManager = {
  broadcastRendererConfigChanged: vi.fn(),
  broadcastNovelsChanged: vi.fn(),
  closeAllNovelWindows: vi.fn(async () => { h.closedWindows += 1 }),
  getWebContents: vi.fn(() => null),
  getListWebContents: vi.fn(() => ({ send: vi.fn() })),
  onNovelWindowClosed: vi.fn(),
} as unknown as WindowManager

/** 建卡 → 确认 → 等终态（真实 store 链路） */
async function confirmAndRun(kind: GlobalActionKind, params: unknown): Promise<GlobalActionCard> {
  const card = saveGlobalAction({ sessionId: 's-1', kind, params: params as never, preview: [] })
  startGlobalAction(card.id)
  for (let i = 0; i < 200; i += 1) {
    await new Promise(resolve => setTimeout(resolve, 5))
    const current = getGlobalAction(card.id)
    if (current !== null && (current.status === 'executed' || current.status === 'failed')) return current
  }
  throw new Error(`确认卡未收口：${kind}`)
}

beforeEach(async () => {
  vi.clearAllMocks()
  clearGlobalActions()
  h.root = await mkdtemp(join(tmpdir(), 'inkmind-executors-'))
  await mkdir(join(h.root, '.inkmind'), { recursive: true })
  h.novel = { id: 'nv-1', name: '书甲', path: join(h.root, 'nv-1') }
  h.updateToolBindings.mockImplementation(async (_dir: string, agentId: string, entries: readonly string[]) => ({
    agentId,
    label: agentId === 'novel-general' ? '通用代理' : '我的代理',
    toolNames: [...entries],
    target: 'builtin' as 'builtin' | 'custom',
  }))
  h.capabilities = new Map()
  h.resetCalls = []
  h.closedWindows = 0
  h.reloadConstants = 0
  h.invalidateSkills = 0
  registerGlobalAssistantIpc(mockWindowManager)
})

describe('确认卡执行器 · 工具权限（updateToolBindings）', () => {
  it('参数非法 → 失败并给中文原因（不落盘）', async () => {
    const card = await confirmAndRun('updateToolBindings', { agentId: 123 })
    expect(card.status).toBe('failed')
    expect(card.result?.message).toContain('工具权限参数无效')
  })

  it('代理 ID 无效 → 失败（不广播）', async () => {
    h.updateToolBindings.mockRejectedValueOnce(new Error('代理 ID 无效: ghost'))
    const card = await confirmAndRun('updateToolBindings', { agentId: 'ghost', toolNames: ['read'] })
    expect(card.status).toBe('failed')
    expect(card.result?.message).toContain('代理 ID 无效')
    expect(mockWindowManager.broadcastRendererConfigChanged).not.toHaveBeenCalled()
  })

  it('成功：委派统一编排器并按落点广播（绑定矩阵 ↔ 自定义代理注册表）', async () => {
    const card = await confirmAndRun('updateToolBindings', { agentId: 'novel-general', toolNames: ['read', 'write'] })
    expect(card.status).toBe('executed')
    expect(h.updateToolBindings).toHaveBeenCalledWith(join(h.root, '.inkmind'), 'novel-general', ['read', 'write'])
    expect(card.result?.message).toContain('通用代理')
    expect(mockWindowManager.broadcastRendererConfigChanged).toHaveBeenCalledWith({ kind: 'skillBindings' })
  })

  it('自定义代理：广播 customAgents（自定义代理面板据此刷新）', async () => {
    h.updateToolBindings.mockResolvedValueOnce({
      agentId: 'my-agent', label: '我的代理', toolNames: ['read'], target: 'custom',
    })
    const card = await confirmAndRun('updateToolBindings', { agentId: 'my-agent', toolNames: ['read'] })
    expect(card.status).toBe('executed')
    expect(card.result?.message).toContain('我的代理')
    expect(mockWindowManager.broadcastRendererConfigChanged).toHaveBeenCalledWith({ kind: 'customAgents' })
  })

  it('工具绑定保存失败：错误原样上报，不广播刷新', async () => {
    h.updateToolBindings.mockRejectedValueOnce(new Error('工具不存在或当前不可用: list_novels'))
    const card = await confirmAndRun('updateToolBindings', { agentId: 'novel-general', toolNames: ['list_novels'] })
    expect(card.status).toBe('failed')
    expect(card.result?.message).toContain('list_novels')
    expect(mockWindowManager.broadcastRendererConfigChanged).not.toHaveBeenCalled()
  })
})

describe('确认卡执行器 · 建作品（createNovel / createScreenplay）', () => {
  beforeEach(() => {
    h.createNovel.mockClear()
    h.createNovel.mockImplementation(async (_root, args) => ({
      id: args.kind === 'screenplay' ? 'sp-new' : 'nv-new',
      name: args.name ?? '新书',
      path: args.kind === 'screenplay' ? '/ws/sp-new' : '/ws/nv-new',
      kind: args.kind ?? 'novel',
    }))
  })

  it('createNovel 保持小说类型与既有回执文案', async () => {
    const card = await confirmAndRun('createNovel', { name: '新书', drafts: [] })
    expect(card.status).toBe('executed')
    expect(h.createNovel).toHaveBeenCalledWith(h.root, { name: '新书' }, '/cfg/app.json')
    expect(card.result?.message).toContain('小说「新书」已创建')
    expect(mockWindowManager.broadcastNovelsChanged).toHaveBeenCalledTimes(1)
  })

  it('createScreenplay：按剧本类型建项目，并透传 sourceNovelId（基于已有小说转换）', async () => {
    h.createNovel.mockResolvedValueOnce({
      id: 'sp-new', name: '改编剧本', path: '/ws/sp-new', kind: 'screenplay',
      derivedFrom: { id: 'nv-1', name: '书甲', kind: 'novel' },
    })
    const card = await confirmAndRun('createScreenplay', {
      name: '改编剧本', kind: 'screenplay', sourceNovelId: 'nv-1', drafts: [],
    })
    expect(card.status).toBe('executed')
    expect(h.createNovel).toHaveBeenCalledWith(
      h.root,
      { name: '改编剧本', kind: 'screenplay', sourceNovelId: 'nv-1' },
      '/cfg/app.json',
    )
    expect(card.result?.message).toContain('剧本「改编剧本」已创建')
    expect(card.result?.message).toContain('来源小说《书甲》参考已复制到 资料库/来源参考/')
    expect(mockWindowManager.broadcastNovelsChanged).toHaveBeenCalledTimes(1)
    expect(mockWindowManager.broadcastRendererConfigChanged).not.toHaveBeenCalled()
  })

  it('create_novel + kind=screenplay 同样按剧本类型执行；sourceNovelId 非字符串在执行期拒绝', async () => {
    const viaNovelKind = await confirmAndRun('createNovel', { name: '短剧', kind: 'screenplay', drafts: [] })
    expect(viaNovelKind.status).toBe('executed')
    expect(h.createNovel).toHaveBeenCalledWith(h.root, { name: '短剧', kind: 'screenplay' }, '/cfg/app.json')
    const invalid = await confirmAndRun('createScreenplay', { name: '坏参数', sourceNovelId: 123, drafts: [] })
    expect(invalid.status).toBe('failed')
    expect(invalid.result?.message).toContain('来源作品参数无效')
  })
})

describe('确认卡执行器 · 恢复出厂（factoryReset）', () => {
  it('成功：清盘 + 重载常量 + 技能目录失效 + 广播', async () => {
    const card = await confirmAndRun('factoryReset', {})
    expect(card.status).toBe('executed')
    expect(h.resetCalls).toEqual([h.root])
    expect(h.closedWindows).toBe(1)
    expect(h.reloadConstants).toBe(1)
    expect(h.invalidateSkills).toBe(1)
    expect(card.result?.message).toContain('全部小说产物')
  })

  it('部分条目清除失败：卡片失败并带出失败明细（不谎报成功）', async () => {
    const original = h.resetReport
    h.resetReport = { removedEntries: ['a'], failures: [{ target: '.inkmind/skills', reason: 'EBUSY: 占用中' }] } as typeof original
    try {
      const card = await confirmAndRun('factoryReset', {})
      expect(card.status).toBe('failed')
      expect(card.result?.message).toContain('恢复出厂设置未完全完成')
      expect(card.result?.message).toContain('.inkmind/skills')
    } finally {
      h.resetReport = original
    }
  })
})


describe('确认卡执行器 · 设置段与自定义代理、插件（能力清单同一执行体）', () => {
  it('set_setting 参数非法 → 失败', async () => {
    const card = await confirmAndRun('setSetting', { namespace: 1 })
    expect(card.status).toBe('failed')
    expect(card.result?.message).toContain('设置段参数无效')
  })

  it('set_setting 成功：调能力清单同一执行体并回报已更新', async () => {
    const run = vi.fn(async () => ({ ok: true }))
    h.capabilities.set('set_setting', { run })
    const card = await confirmAndRun('setSetting', { namespace: 'writing', section: { chapterWords: { min: 2100, max: 2500 } } })
    expect(card.status).toBe('executed')
    expect(run).toHaveBeenCalledWith({ namespace: 'writing', section: { chapterWords: { min: 2100, max: 2500 } } })
    expect(card.result?.message).toContain('设置段「writing」已更新')
  })

  it('save_custom_agent：参数非法 → 失败；成功 → 回报代理名', async () => {
    expect((await confirmAndRun('saveCustomAgent', { id: 1 })).status).toBe('failed')
    h.capabilities.set('save_custom_agent', { run: vi.fn(async () => ({ id: 'c1', name: '自定义甲' })) })
    const card = await confirmAndRun('saveCustomAgent', { id: 'c1', name: '自定义甲', instructions: '做点事' })
    expect(card.status).toBe('executed')
    expect(card.result?.message).toContain('自定义甲')
  })

  it('delete_custom_agent：参数非法 → 失败；成功 → 回报已删除', async () => {
    expect((await confirmAndRun('deleteCustomAgent', {})).status).toBe('failed')
    const run = vi.fn(async () => ({ ok: true }))
    h.capabilities.set('delete_custom_agent', { run })
    const card = await confirmAndRun('deleteCustomAgent', { id: 'c1' })
    expect(card.status).toBe('executed')
    expect(run).toHaveBeenCalledWith({ id: 'c1' })
    expect(card.result?.message).toContain('已删除')
  })

  it('install_plugin：参数非法 → 失败；成功 → 回报已安装', async () => {
    expect((await confirmAndRun('installPlugin', { name: 'p' })).status).toBe('failed')
    const run = vi.fn(async () => ({ ok: true }))
    h.capabilities.set('install_plugin', { run })
    const card = await confirmAndRun('installPlugin', { name: 'demo', files: [] })
    expect(card.status).toBe('executed')
    expect(card.result?.message).toContain('已安装')
  })

  it('remove_plugin：参数非法 → 失败；成功 → 回报已移除', async () => {
    expect((await confirmAndRun('removePlugin', {})).status).toBe('failed')
    const run = vi.fn(async () => ({ ok: true }))
    h.capabilities.set('remove_plugin', { run })
    const card = await confirmAndRun('removePlugin', { name: 'demo' })
    expect(card.status).toBe('executed')
    expect(card.result?.message).toContain('已移除')
  })

  it('能力清单缺项 → 失败（不静默放行）', async () => {
    const card = await confirmAndRun('setSetting', { namespace: 'writing', section: {} })
    expect(card.status).toBe('failed')
    expect(card.result?.message).toContain('能力清单缺少 set_setting')
  })

  it('确认卡状态广播失败不掀翻落盘回执（窗口销毁竞态）', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const manager = mockWindowManager as unknown as { getListWebContents: () => { send: () => void } }
    const original = manager.getListWebContents
    manager.getListWebContents = () => ({ send: () => { throw new Error('destroyed') } })
    try {
      const card = saveGlobalAction({ sessionId: 's-1', kind: 'setSetting', params: { namespace: 'writing', section: { chapterWords: { min: 2000, max: 3000 } } } as never, preview: [] })
      expect(card.id).toBeTruthy()
      expect(warn).toHaveBeenCalled()
    } finally {
      manager.getListWebContents = original
      warn.mockRestore()
    }
  })
})

describe('确认卡执行器 · 版本回滚（rollbackVersion）', () => {
  it('参数非法与能力清单缺项：失败并给中文原因', async () => {
    const invalid = await confirmAndRun('rollbackVersion', { novelId: '', versionId: 'v1' })
    expect(invalid.status).toBe('failed')
    expect(invalid.result?.message).toContain('版本回滚参数无效')

    const missing = await confirmAndRun('rollbackVersion', { novelId: 'nv-1', versionId: 'v1' })
    expect(missing.status).toBe('failed')
    expect(missing.result?.message).toContain('能力清单缺少 rollback_version')
  })

  it('回滚未执行（目标内容已变）：失败并提示重新查看版本', async () => {
    const run = vi.fn(async () => ({ success: false, reason: 'target changed' }))
    h.capabilities.set('rollback_version', { run })
    const card = await confirmAndRun('rollbackVersion', { novelId: 'nv-1', versionId: 'v1' })
    expect(card.status).toBe('failed')
    expect(card.result?.message).toContain('回滚未执行（target changed）')
    expect(run).toHaveBeenCalledWith({ novelId: 'nv-1', versionId: 'v1' })
  })

  it('回滚成功：透传可选 content，回执附带落盘文件路径', async () => {
    const run = vi.fn(async () => ({ success: true, filePath: '正文/第一章.md' }))
    h.capabilities.set('rollback_version', { run })
    const card = await confirmAndRun('rollbackVersion', { novelId: 'nv-1', versionId: 'v1', content: '回滚后的正文' })
    expect(card.status).toBe('executed')
    expect(card.result?.message).toBe('版本已回滚：正文/第一章.md')
    expect(run).toHaveBeenCalledWith({ novelId: 'nv-1', versionId: 'v1', content: '回滚后的正文' })

    const noPath = vi.fn(async () => ({ success: true }))
    h.capabilities.set('rollback_version', { run: noPath })
    const plain = await confirmAndRun('rollbackVersion', { novelId: 'nv-1', versionId: 'v2' })
    expect(plain.status).toBe('executed')
    expect(plain.result?.message).toBe('版本已回滚')
    expect(noPath).toHaveBeenCalledWith({ novelId: 'nv-1', versionId: 'v2' })
  })
})
