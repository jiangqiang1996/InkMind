/**
 * 集成测试：会话卡片事件载荷（深度思考 / 工具调用 / 子代理调用）
 *
 * 验证主进程 dsh 会话层 → IPC 的载荷丰富化：
 * - tool_start/tool_end 携带 callId + paramsSummary/resultSummary + success
 * - 子代理内部事件（reasoning/delta/tool）经 onEvent 接收器以 sub_session 事件转发
 * - 子代理 done/error 终态分别携带 summary/error（写入产物经版本历史呈现，事件不再带提案路径）
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest'
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { rmWithRetry } from '../helpers/cleanup'

const mockSdk = vi.hoisted(() => ({
  createDshSession: vi.fn(),
}))

// vi.hoisted：vi.mock 工厂被提升到文件顶部，handlers 必须提前声明（项目约定，消除对求值顺序的隐式依赖）
const handlers = vi.hoisted(() => new Map<string, (...args: unknown[]) => unknown>())
vi.mock('electron', () => ({
  ipcMain: { handle: vi.fn((channel: string, fn: (...args: unknown[]) => unknown) => handlers.set(channel, fn)) },
  app: { getPath: vi.fn(() => 'C:/inkmind-fake-userdata') },
  safeStorage: { isEncryptionAvailable: vi.fn(() => false) },
}))

vi.mock('../../src/main/agent/dsh-runtime', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/agent/dsh-runtime')>()
  return { ...actual, createDshSession: mockSdk.createDshSession }
})

const mockRoot = vi.hoisted(() => ({ current: '' }))
vi.mock('../../src/main/fs/workspace-init', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/fs/workspace-init')>()
  return { ...actual, getWorkspaceRoot: vi.fn(async () => mockRoot.current) }
})

// 预热 dsh-runtime 模块图（真实模块冷加载在满 worker 并发下可达十余秒）：放进 hook 计时，
// 避免计入首个用例 15 秒 waitDone 预算导致误判终态缺失。
beforeAll(async () => {
  await import('../../src/main/agent/dsh-runtime')
}, 120_000)

import { registerAgentIpc } from '../../src/main/ipc/agent.js'
import { C } from '../../src/shared/app-config.js'
import type { DshSessionEvent } from '../../src/main/agent/dsh-stream.js'

// IPC 通道名（与被测主进程同源 defaults/constants.json ipcChannels 段）
const IPC_CHANNELS = C().ipcChannels

let root: string
let novelDir: string
const sent: Array<{ channel: string; payload: unknown }> = []

const mockWindowManager = {
  getNovelIdByWebContents: vi.fn(() => '小说A'),
  getNovelCwd: vi.fn(() => novelDir),
  getWebContents: vi.fn(() => ({ send: (channel: string, payload: unknown) => sent.push({ channel, payload }) })),
  onNovelWindowClosed: vi.fn(),
} as unknown as import('../../src/main/window-manager.js').WindowManager

const sender = { sender: {} }

/** IPC 处理器返回 unknown：通道未注册时显式抛错指明缺失通道（editor-flow.spec.ts 同款 h() 模式，避免退化为不可定位的 "not a function" TypeError） */
function h(channel: string): (...args: unknown[]) => Promise<unknown> {
  const fn = handlers.get(channel)
  if (!fn) throw new Error(`handler missing: ${channel}`)
  return fn as (...args: unknown[]) => Promise<unknown>
}

/** 等待 DONE/ERROR 终态；15 秒内未到达则报错（避免终态事件缺失时用尽用例超时，报错不可定位）。
 *  预算须盖过 dsh-runtime 模块图的一次性求值（dsh-runtime-loader 头注释：实测冷启动 1.5–2.5 秒，
 *  本机实测高负载下可到 3 秒级）——3 秒预算会在冷求值撞线上偶发超时（终态迟到 ≠ 终态缺失）。 */
function waitDone(): Promise<void> {
  const { promise, resolve, reject } = Promise.withResolvers<void>()
  const deadline = Date.now() + 15_000
  const check = () => {
    if (sent.some(s => s.channel === IPC_CHANNELS.AGENT_DONE || s.channel === IPC_CHANNELS.AGENT_ERROR)) resolve()
    else if (Date.now() > deadline) reject(new Error('等待 AGENT_DONE/AGENT_ERROR 终态超时：终态事件未发出'))
    else setTimeout(check, 10)
  }
  check()
  return promise
}

/** 组装 dsh 会话 mock 的样板字段（对齐 session-manager 消费契约）；用例只提供差异化的 subscribe/prompt */
function makeMockSession(
  subscribe: (cb: (event: DshSessionEvent) => void) => () => void,
  prompt: () => Promise<{ text: string; interrupted: boolean }>,
) {
  return {
    subscribe,
    prompt,
    abort: vi.fn(),
    // 待送达投递面（会话门面契约）：本套件不消费投递，仅保证 runChat 建会话后的对账不中断
    steer: vi.fn((text: string) => `dsh-steer-${text}`),
    followup: vi.fn((text: string) => `dsh-followup-${text}`),
    removePending: vi.fn(() => true),
    pending: vi.fn(() => ({ nextStep: [], nextTurn: [] })),
    dispose: vi.fn().mockResolvedValue(undefined),
    // session-manager 在 dispose 前读取 lastRunError：mock 必须提供该方法（源码修复后契约）
    lastRunError: vi.fn(() => undefined),
    lastTurnEndReason: vi.fn(() => 'completed'),
    // fork 回退面（会话门面契约）：runChat 建会话后取一次日志长度记任务锚点；0 = 空会话无锚点
    sessionSeq: vi.fn(() => 0),
    forkSeedThrough: vi.fn(() => []),
    anchorSeqOfUserMessage: vi.fn(() => undefined),
  }
}

beforeEach(async () => {
  handlers.clear()
  sent.length = 0
  mockSdk.createDshSession.mockReset()
  root = await mkdtemp(join(tmpdir(), 'inkmind-int-cards-'))
  mockRoot.current = root
  novelDir = join(root, '小说A')
  await mkdir(join(novelDir, '正文'), { recursive: true })
  await mkdir(join(root, '.inkmind', 'agents'), { recursive: true })
  // 凭据文件位于 .inkmind/local/（local-credentials.ts getAuthPath 新契约，无旧路径回退）
  await mkdir(join(root, '.inkmind', 'local'), { recursive: true })
  await writeFile(join(root, '.inkmind', 'model-bindings.json'), JSON.stringify({ defaultModelId: 'mock:test', bindings: [] }), 'utf-8')
  await writeFile(join(root, '.inkmind', 'models.json'), JSON.stringify({ providers: [{ id: 'mock', name: 'Mock', baseUrl: 'https://mock.local', api: 'openai-completions', models: [{ id: 'test' }] }] }), 'utf-8')
  await writeFile(join(root, '.inkmind', 'local', 'auth.json'), JSON.stringify({ mock: 'plain:key' }), 'utf-8')
  // 新契约：权限矩阵与目录映射均为出厂捆绑直读（defaults/agents/），工作空间副本已无读取方；
  // 本套件全部用例走 general 代理（能力层硬编码全权限豁免），无需定制差量
  registerAgentIpc(mockWindowManager)
})

afterEach(async () => {
  // rmWithRetry 已含 Windows EBUSY 退避重试且末次失败不再空等；仍失败仅告警泄漏路径，不掩盖用例结果
  await rmWithRetry(root).catch(() => {
    console.warn(`[chat-cards] 临时目录清理失败，泄漏路径: ${root}`)
  })
})

describe('卡片事件载荷集成', () => {
  it('工具事件携带 callId 与参数/结果摘要，start/end 配对', async () => {
    mockSdk.createDshSession.mockImplementation(async () => makeMockSession(
      (cb) => {
        cb({ type: 'tool_start', tool: 'read', callId: 'call-1', paramsSummary: '正文/第一章.txt' })
        cb({ type: 'tool_end', tool: 'read', callId: 'call-1', resultSummary: '文件内容', success: true })
        cb({ type: 'text_delta', delta: '已完成读取' })
        return () => {}
      },
      async () => ({ text: '已完成读取', interrupted: false }),
    ))

    await h(IPC_CHANNELS.AGENT_CHAT)(sender, { agentId: 'novel-general', text: '读取文件', sessionId: 's1' })
    await waitDone()

    const toolEvents = sent.filter(s => s.channel === IPC_CHANNELS.AGENT_TOOL_EVENT).map(s => s.payload) as Array<Record<string, unknown>>
    expect(toolEvents).toHaveLength(2)
    expect(toolEvents.find(e => e.phase === 'start')).toMatchObject({ tool: 'read', phase: 'start', callId: 'call-1', paramsSummary: '正文/第一章.txt' })
    expect(toolEvents.find(e => e.phase === 'end')).toMatchObject({ tool: 'read', phase: 'end', callId: 'call-1', resultSummary: '文件内容', success: true })
  })

  it('官方 subagent 生命周期与内部事件转发为 sub_session 相位', async () => {
    mockSdk.createDshSession.mockImplementation(async () => {
      let emit: ((event: DshSessionEvent) => void) | null = null
      return makeMockSession(
        (cb) => { emit = cb; return () => {} },
        async () => {
          emit?.({ type: 'sub_session', subTaskId: 'child-1', agentId: 'novel-general', phase: 'start' })
          emit?.({ type: 'sub_session', subTaskId: 'child-1', agentId: 'novel-general', phase: 'reasoning', delta: '分析章节结构' })
          emit?.({ type: 'sub_session', subTaskId: 'child-1', agentId: 'novel-general', phase: 'tool', tool: 'write', toolPhase: 'start', callId: 'c1', paramsSummary: '第一章.txt' })
          emit?.({ type: 'sub_session', subTaskId: 'child-1', agentId: 'novel-general', phase: 'tool', tool: 'write', toolPhase: 'end', callId: 'c1', resultSummary: '已写入', success: true })
          emit?.({ type: 'sub_session', subTaskId: 'child-1', agentId: 'novel-general', phase: 'delta', delta: '第一章草稿完成' })
          emit?.({ type: 'sub_session', subTaskId: 'child-1', agentId: 'novel-general', phase: 'done', summary: '第一章草稿完成' })
          return { text: '委派完成', interrupted: false }
        },
      )
    })

    await h(IPC_CHANNELS.AGENT_CHAT)(sender, { agentId: 'novel-general', text: '委派起草', sessionId: 's2' })
    await waitDone()

    const subEvents = sent.filter(s => s.channel === IPC_CHANNELS.AGENT_SUB_SESSION_EVENT).map(s => s.payload) as Array<Record<string, unknown>>
    // 顺序即契约：会话层按 SDK 事件到达序转发
    expect(subEvents.map(e => e.phase)).toEqual(['start', 'reasoning', 'tool', 'tool', 'delta', 'done'])
    expect(subEvents.find(e => e.phase === 'reasoning')?.delta).toBe('分析章节结构')
    expect(subEvents.find(e => e.phase === 'tool' && e.toolPhase === 'start')).toMatchObject({
      tool: 'write',
      callId: 'c1',
      paramsSummary: '第一章.txt',
    })
    // done 终态携带 summary（会话层逐字段白名单转发：写入产物不进事件，改由版本历史呈现）
    expect(subEvents.find(e => e.phase === 'done')).toMatchObject({ summary: '第一章草稿完成' })
    expect(subEvents.find(e => e.phase === 'done')).not.toHaveProperty('proposalPaths')
  })

  it('子代理 error 终态转发错误信息', async () => {
    mockSdk.createDshSession.mockImplementation(async () => {
      let emit: ((event: DshSessionEvent) => void) | null = null
      return makeMockSession(
        (cb) => { emit = cb; return () => {} },
        async () => {
          emit?.({ type: 'sub_session', subTaskId: 'child-e', agentId: 'novel-general', phase: 'start' })
          emit?.({ type: 'sub_session', subTaskId: 'child-e', agentId: 'novel-general', phase: 'error', error: '子会话结束：max_turn_requests' })
          return { text: '委派失败', interrupted: false }
        },
      )
    })

    await h(IPC_CHANNELS.AGENT_CHAT)(sender, { agentId: 'novel-general', text: '委派起草', sessionId: 's-err' })
    await waitDone()

    const subEvents = sent.filter(s => s.channel === IPC_CHANNELS.AGENT_SUB_SESSION_EVENT).map(s => s.payload) as Array<Record<string, unknown>>
    expect(subEvents.map(e => e.phase)).toEqual(['start', 'error'])
    // error 终态携带错误信息（会话层对 phase === 'error' 原样转发 error 字段）
    expect(subEvents.find(e => e.phase === 'error')).toMatchObject({ subTaskId: 'child-e', error: '子会话结束：max_turn_requests' })
  })

  it('工具失败结果标记 success=false', async () => {
    mockSdk.createDshSession.mockImplementation(async () => makeMockSession(
      (cb) => {
        cb({ type: 'tool_start', tool: 'write', callId: 'call-e', paramsSummary: '总纲/越权.md' })
        cb({ type: 'tool_end', tool: 'write', callId: 'call-e', resultSummary: 'EAGENT_PERM: 无权限写入该路径', success: false })
        cb({ type: 'text_delta', delta: '尝试失败' })
        return () => {}
      },
      async () => ({ text: '尝试失败', interrupted: false }),
    ))

    await h(IPC_CHANNELS.AGENT_CHAT)(sender, { agentId: 'novel-general', text: '写文件', sessionId: 's3' })
    await waitDone()

    const end = sent.filter(s => s.channel === IPC_CHANNELS.AGENT_TOOL_EVENT).map(s => s.payload).find(e => (e as Record<string, unknown>).phase === 'end') as Record<string, unknown> | undefined
    expect(end).toMatchObject({ tool: 'write', success: false })
    expect(end?.resultSummary).toContain('EAGENT_PERM')
  })
})
