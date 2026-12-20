/**
 * SessionManager listAgents 作用域过滤单元测试（方案 §3.3 裁决点：小说窗 AGENT_LIST）
 *
 * 覆盖点（scope-matrix.json 真源，矩阵经工作空间 .inkmind/agents/scope-matrix.json 落盘）：
 * - 出厂默认：全部内置代理均为 scope=both（含 global），小说窗清单在场
 * - 矩阵覆盖 writer=list：writer 缺席（目录映射的代理改 list 域后同样不再出现）
 * - 矩阵覆盖 global=list：global 从小说窗清单退出
 * - 工作空间文件缺失：回退出厂默认域（与 agentScopes 读取失败回退同口径）
 *
 * mock 体系与 session-manager.spec.ts 同款（dsh 运行时桩 + WindowManager 桩）；
 * 工作空间/作用域矩阵用真实临时文件系统（effectiveScopes 走生产读取路径）。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { rmWithRetry } from '../../helpers/cleanup'
import { C } from '../../../src/shared/app-config'
import { INKMIND_DIR } from '../../../src/shared/protocol'
import type { WindowManager } from '../../../src/main/window-manager'

const { mockGetWorkspaceRoot } = vi.hoisted(() => ({
  mockGetWorkspaceRoot: vi.fn(),
}))

vi.mock('electron', () => ({
  app: { getPath: vi.fn(() => '/fake/userData') },
}))

vi.mock('../../../src/main/fs/workspace-init', () => ({
  getWorkspaceRoot: mockGetWorkspaceRoot,
  getAppConfigDir: vi.fn(() => '/fake/config'),
  getAppConfigPath: vi.fn(() => '/fake/config/config.json'),
}))

// dsh 运行时整体桩替换（不 importOriginal：listAgents 不触达会话装配，
// 真实模块的 @deepseek-ai 依赖链无需加载）
vi.mock('../../../src/main/agent/dsh-runtime', () => ({
  createDshSession: vi.fn(),
  promptWithContinuation: vi.fn(),
  prunePersistedSession: vi.fn(),
}))

const history = vi.hoisted(() => ({
  write: vi.fn(),
  listVersions: vi.fn(),
  getVersionDiff: vi.fn(),
  rollbackVersion: vi.fn(),
}))
vi.mock('../../../src/main/agent/version-repository', () => ({
  getVersionRepository: vi.fn(() => history),
}))

import { SessionManager } from '../../../src/main/agent/session-manager'

let workspaceRoot: string
let manager: SessionManager

beforeEach(async () => {
  workspaceRoot = await mkdtemp(join(tmpdir(), 'inkmind-session-scope-'))
  mockGetWorkspaceRoot.mockResolvedValue(workspaceRoot)
  // 工作空间副本缺失时 effectiveDirectoryMapping/effectiveScopes 均 warn 留痕；静音防污染
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  const wm = {
    getNovelCwd: vi.fn(() => '/fake/cwd'),
    getWebContents: vi.fn(() => ({ send: vi.fn() })),
    onNovelWindowClosed: vi.fn(() => () => {}),
    send: vi.fn(),
  }
  manager = new SessionManager(wm as unknown as WindowManager)
})

afterEach(async () => {
  vi.restoreAllMocks()
  await rmWithRetry(workspaceRoot)
})

/** 工作空间作用域矩阵落盘（.inkmind/agents/scope-matrix.json，与 persistScopes 同构的扁平形状） */
async function seedScopeMatrix(matrix: Record<string, string>): Promise<void> {
  const dir = join(workspaceRoot, INKMIND_DIR, C().paths.agentDir)
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, C().paths.scopeMatrixFile), JSON.stringify(matrix), 'utf-8')
}

describe('listAgents 作用域过滤（小说窗选择器只收 scope ∈ {novel, both}）', () => {
  it('出厂默认：小说域代理在场，list 域的 global 缺席', async () => {
    const { agents } = await manager.listAgents()
    const ids = agents.map(agent => agent.agentId)
    // 出厂矩阵：global=list（全局助手只在列表页），其余内置代理=novel
    expect(ids).not.toContain(C().globalAssistant.agentId)
    expect(ids).toContain('novel-writer')
    expect(ids).toContain('novel-general')
  })

  it('矩阵覆盖 writer=list：writer 缺席小说窗清单', async () => {
    await seedScopeMatrix({ 'novel-writer': 'list' })
    const { agents } = await manager.listAgents()
    const ids = agents.map(agent => agent.agentId)
    expect(ids).not.toContain('novel-writer')
    // 未覆盖条目不受牵连
    expect(ids).toContain('novel-general')
  })

  it('矩阵覆盖 global=both：global 进入小说窗清单', async () => {
    await seedScopeMatrix({ [C().globalAssistant.agentId]: 'both' })
    const { agents } = await manager.listAgents()
    expect(agents.map(agent => agent.agentId)).toContain(C().globalAssistant.agentId)
  })

  it('工作空间矩阵损坏（非法值条目）：该条目回退出厂默认域，不整体失效', async () => {
    // writer 非法值回退出厂 novel（在场）；global 非法值回退出厂 list（缺席）
    await seedScopeMatrix({ 'novel-writer': 'everywhere', [C().globalAssistant.agentId]: 'everywhere' })
    const { agents } = await manager.listAgents()
    const ids = agents.map(agent => agent.agentId)
    expect(ids).toContain('novel-writer')
    expect(ids).not.toContain(C().globalAssistant.agentId)
  })
})
