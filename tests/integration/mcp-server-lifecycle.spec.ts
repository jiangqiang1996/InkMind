/**
 * 对外 MCP 服务启停生命周期集成测试（真实 HTTP 监听 + 真实端口占用探测）：
 *   L1 启停意图为假（出厂缺省关闭）→ 收敛后端口无人监听，不白占端口号
 *   L2 意图为真 → 收敛后开始监听，外部客户端可握手（协议细节见 mcp-server.spec.ts）
 *   L3 模拟应用重启（停服后重新收敛）→ 意图被记住，仍按上次选择运行
 *   L4 意图转假 → 端口释放
 *
 * 与单测的分工：单测断言调用与留痕，本文件断言「端口到底有没有被占住」这个用户可见事实。
 * 边界：electron safeStorage（令牌明文存不加密兜底）、工作空间（启停意图真源）与
 * 意图 mock 成可变真源；HTTP 监听与端口探测走真实网络栈。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:http'
import net from 'node:net'

vi.mock('electron', () => ({
  safeStorage: { isEncryptionAvailable: vi.fn(() => false) },
}))

// 启停意图与模式真源是工作空间 settings.yaml；此处 mock 成可变真源（真模块行为见 unit/settings/runtime-settings.spec.ts）
const intent = vi.hoisted(() => ({ enabled: false, mode: 'internal' as 'internal' | 'external', requireAuth: true }))
vi.mock('../../src/main/settings/runtime-settings.js', () => ({
  onSettingsUpdated: vi.fn(() => () => {}),
  getMcpServerSettings: vi.fn(async () => ({ enabled: intent.enabled, mode: intent.mode, requireAuth: intent.requireAuth })),
  saveMcpServerSettings: vi.fn(async (patch: { enabled?: boolean; mode?: 'internal' | 'external'; requireAuth?: boolean }) => {
    if (patch.enabled !== undefined) intent.enabled = patch.enabled
    if (patch.mode !== undefined) intent.mode = patch.mode
    if (patch.requireAuth !== undefined) intent.requireAuth = patch.requireAuth
  }),
}))

const { setAppConstants, C } = await import('../../src/shared/app-config.js')
const { syncMcpServerEnabledWithWorkspace, stopMcpServer, mcpServerRuntime } = await import('../../src/main/mcp-server/index.js')

const baseConstants = C()

let userDataDir: string
let port = 0

/** 端口是否真的有人在监听（真实 TCP 连接探测，而非读运行态字段） */
function portAcceptsConnections(target: number): Promise<boolean> {
  return new Promise(resolve => {
    const socket = net.connect({ host: '127.0.0.1', port: target })
    const settle = (accepting: boolean) => { socket.destroy(); resolve(accepting) }
    socket.once('connect', () => settle(true))
    socket.once('error', () => settle(false))
  })
}

/** 先占一个临时端口再释放，取到当前进程大概率空闲的具体端口（port=0 无法回读实际绑定值） */
async function reserveFreePort(): Promise<number> {
  for (let attempt = 0; attempt < 10; attempt++) {
    const probe = createServer()
    await new Promise<void>(resolve => { probe.listen(0, '127.0.0.1', resolve) })
    const address = probe.address()
    const candidate = typeof address === 'object' && address ? address.port : 0
    await new Promise<void>(resolve => { probe.close(() => resolve()) })
    if (candidate > 0) return candidate
  }
  throw new Error('取不到空闲端口')
}

beforeEach(async () => {
  await stopMcpServer()
  intent.enabled = false
  userDataDir = await mkdtemp(join(tmpdir(), 'inkmind-mcp-lifecycle-'))
  port = await reserveFreePort()
  setAppConstants({ ...baseConstants, mcpServer: { ...baseConstants.mcpServer, port } })
})

describe('对外 MCP 服务启停生命周期（端口占用为用户可见事实）', () => {
  it('L1 出厂缺省关闭：收敛后端口无人监听（未手动开启过就不白占端口号）', async () => {
    const status = await syncMcpServerEnabledWithWorkspace(userDataDir)

    expect(intent.enabled).toBe(false)
    expect(status.running).toBe(false)
    expect(await portAcceptsConnections(port)).toBe(false)
  })

  it('L2 用户手动开启：收敛后开始监听（此刻才占端口）', async () => {
    intent.enabled = true

    const status = await syncMcpServerEnabledWithWorkspace(userDataDir)

    expect(status.running).toBe(true)
    expect(mcpServerRuntime().error).toBe('')
    expect(await portAcceptsConnections(port)).toBe(true)
  })

  it('L3 重启后仍按上次选择运行：停服后重新收敛，意图为真则再次监听', async () => {
    intent.enabled = true
    const first = await syncMcpServerEnabledWithWorkspace(userDataDir)
    expect(first.running).toBe(true)
    // 模拟进程退出：监听随进程消失
    await stopMcpServer()
    expect(await portAcceptsConnections(port)).toBe(false)

    // 新进程重新收敛：读同一份意图（settings.yaml），不询问用户。
    // 端口重新取一个而非复用刚关闭的那个：Windows 可能短暂持有已关闭端口（TIME_WAIT），
    // 那是操作系统时序、不是启停语义；本例要钉的是「意图被记住 → 仍然监听」。
    const restartedPort = await reserveFreePort()
    setAppConstants({ ...baseConstants, mcpServer: { ...baseConstants.mcpServer, port: restartedPort } })
    const status = await syncMcpServerEnabledWithWorkspace(userDataDir)

    expect(status.running).toBe(true)
    expect(await portAcceptsConnections(restartedPort)).toBe(true)
  })

  it('L4 用户停用：端口释放（不再对外服务）', async () => {
    intent.enabled = true
    await syncMcpServerEnabledWithWorkspace(userDataDir)

    intent.enabled = false
    const status = await syncMcpServerEnabledWithWorkspace(userDataDir)

    expect(status.running).toBe(false)
    expect(await portAcceptsConnections(port)).toBe(false)
  })

  it('L5 收敛幂等：意图不变时重复收敛不改变端口占用事实', async () => {
    intent.enabled = true
    await syncMcpServerEnabledWithWorkspace(userDataDir)
    await syncMcpServerEnabledWithWorkspace(userDataDir)

    expect(mcpServerRuntime().running).toBe(true)
    expect(await portAcceptsConnections(port)).toBe(true)
  })
})

afterEach(async () => {
  await stopMcpServer()
  setAppConstants(baseConstants)
  await rm(userDataDir, { recursive: true, force: true })
})