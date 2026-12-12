import { describe, expect, it, vi, beforeEach } from 'vitest'

const h = vi.hoisted(() => ({
  releaseRuntime: vi.fn(async () => undefined),
  stopModelGateway: vi.fn(async () => undefined),
  stopMcpServer: vi.fn(async () => undefined),
  disposeMcpSupervisor: vi.fn(async () => undefined),
  writeLog: vi.fn(),
  failRuntimeLoad: false,
}))

vi.mock('../../../src/main/logger.js', () => ({ writeLog: h.writeLog }))
vi.mock('../../../src/main/agent/dsh-runtime-loader.js', () => ({
  loadDshRuntime: async () => {
    if (h.failRuntimeLoad) throw new Error('运行时模块加载失败')
    return { releaseDshRuntimeForWorkspaceChange: h.releaseRuntime }
  },
}))
vi.mock('../../../src/main/mcp-server/index.js', () => ({ stopMcpServer: h.stopMcpServer }))
vi.mock('../../../src/main/agent/model-gateway.js', () => ({ stopModelGateway: h.stopModelGateway }))
vi.mock('../../../src/main/mcp/mcp-supervisor.js', () => ({ disposeMcpSupervisor: h.disposeMcpSupervisor }))

const { releaseWorkspaceBoundServices } = await import('../../../src/main/workspace-teardown.js')

describe('releaseWorkspaceBoundServices：恢复出厂前的绑定服务收口', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    h.releaseRuntime.mockResolvedValue(undefined)
    h.stopModelGateway.mockResolvedValue(undefined)
    h.stopMcpServer.mockResolvedValue(undefined)
    h.disposeMcpSupervisor.mockResolvedValue(undefined)
    h.failRuntimeLoad = false
  })

  it('依次释放常驻运行时并停止对外 MCP（意图文档清盘后不再有旧配置继续服务）', async () => {
    await releaseWorkspaceBoundServices('factory-reset')
    expect(h.releaseRuntime).toHaveBeenCalledTimes(1)
    expect(h.stopModelGateway).toHaveBeenCalledTimes(1)
    expect(h.stopMcpServer).toHaveBeenCalledTimes(1)
    expect(h.disposeMcpSupervisor).toHaveBeenCalledTimes(1)
  })

  it('单项失败只留痕，不阻断后续收口', async () => {
    h.releaseRuntime.mockRejectedValueOnce(new Error('运行时释放失败'))
    await expect(releaseWorkspaceBoundServices('factory-reset')).resolves.toBeUndefined()
    expect(h.stopMcpServer).toHaveBeenCalledTimes(1)
    expect(h.writeLog).toHaveBeenCalledWith('warn', 'main', expect.stringContaining('常驻运行时释放失败'))
  })

  it('模型网关停止失败只留痕，不阻断后续收口', async () => {
    h.stopModelGateway.mockRejectedValueOnce(new Error('模型网关停服失败'))
    await expect(releaseWorkspaceBoundServices('factory-reset')).resolves.toBeUndefined()
    expect(h.writeLog).toHaveBeenCalledWith('warn', 'main', expect.stringContaining('模型网关停止失败'))
    expect(h.stopMcpServer).toHaveBeenCalledTimes(1)
    expect(h.disposeMcpSupervisor).toHaveBeenCalledTimes(1)
  })

  it('运行时模块加载失败与 MCP 停止失败同样只留痕（不阻断清盘）', async () => {
    h.failRuntimeLoad = true
    h.stopMcpServer.mockRejectedValueOnce(new Error('MCP 停服失败'))
    h.disposeMcpSupervisor.mockRejectedValueOnce(new Error('MCP 子进程收口失败'))
    await expect(releaseWorkspaceBoundServices('factory-reset')).resolves.toBeUndefined()
    expect(h.writeLog).toHaveBeenCalledWith('warn', 'main', expect.stringContaining('常驻运行时释放失败'))
    expect(h.writeLog).toHaveBeenCalledWith('warn', 'main', expect.stringContaining('对外 MCP 服务停止失败'))
    expect(h.writeLog).toHaveBeenCalledWith('warn', 'main', expect.stringContaining('外部 MCP 子进程收口失败'))
  })
})
