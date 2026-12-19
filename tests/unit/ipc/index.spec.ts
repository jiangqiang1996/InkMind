/**
 * IPC 注册入口单元测试
 * 覆盖：
 * - registerAllIpcHandlers 按 modules 清单调用全部子注册函数（数量断言见下方用例）
 * - 单个模块注册失败不影响其他模块
 * - 对外 MCP 服务模块（mcp-server）同样在清单内并被调用
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import type { WindowManager } from '../../../src/main/window-manager.js'

const mockWindowManager = {} as unknown as WindowManager

// 捕获子模块注册函数
const { registeredWorkspace, registeredEditor, registeredAgent, registeredStatus, registeredWorkflow, registeredSettings, registeredSkills, registeredLogging, registeredGlobalAssistant, registeredImage, registeredUsage, registeredRename, registeredCustomAgents, registeredMcpServer, registeredAppInfo, registeredSnip } = vi.hoisted(() => ({
  registeredWorkspace: vi.fn(),
  registeredEditor: vi.fn(),
  registeredAgent: vi.fn(),
  registeredStatus: vi.fn(),
  registeredSettings: vi.fn(),
  registeredWorkflow: vi.fn(),
  registeredSkills: vi.fn(),
  registeredLogging: vi.fn(),
  registeredGlobalAssistant: vi.fn(),
  registeredImage: vi.fn(),
  registeredUsage: vi.fn(),
  registeredRename: vi.fn(),
  registeredCustomAgents: vi.fn(),
  registeredMcpServer: vi.fn(),
  registeredAppInfo: vi.fn(),
  registeredSnip: vi.fn()
}))

// logger 桩：index.ts 注册失败留痕经 writeLog 落盘；真实 logger 依赖 workspace-init→electron，
// 本文件无 electron mock，桩化隔离（writeLog 调用断言见「注册失败」用例）
const mockWriteLog = vi.hoisted(() => vi.fn())
vi.mock('../../../src/main/logger.js', () => ({
  writeLog: mockWriteLog
}))

vi.mock('../../../src/main/ipc/workspace.js', () => ({
  registerWorkspaceIpc: registeredWorkspace
}))

vi.mock('../../../src/main/ipc/editor.js', () => ({
  registerEditorIpc: registeredEditor
}))

vi.mock('../../../src/main/ipc/agent.js', () => ({
  registerAgentIpc: registeredAgent
}))

vi.mock('../../../src/main/ipc/status.js', () => ({
  registerStatusIpc: registeredStatus
}))

vi.mock('../../../src/main/ipc/settings.js', () => ({
  registerSettingsIpc: registeredSettings
}))

vi.mock('../../../src/main/ipc/workflow.js', () => ({
  registerWorkflowIpc: registeredWorkflow
}))

vi.mock('../../../src/main/ipc/skills.js', () => ({
  registerSkillsIpc: registeredSkills
}))

vi.mock('../../../src/main/ipc/logging.js', () => ({
  registerLoggingIpc: registeredLogging
}))

vi.mock('../../../src/main/ipc/global-assistant.js', () => ({
  registerGlobalAssistantIpc: registeredGlobalAssistant
}))

vi.mock('../../../src/main/ipc/usage.js', () => ({ registerUsageIpc: registeredUsage }))
vi.mock('../../../src/main/ipc/rename.js', () => ({ registerRenameIpc: registeredRename }))
vi.mock('../../../src/main/ipc/image.js', () => ({
  registerImageIpc: registeredImage
}))
vi.mock('../../../src/main/ipc/custom-agents.js', () => ({ registerCustomAgentsIpc: registeredCustomAgents }))

vi.mock('../../../src/main/ipc/mcp-server.js', () => ({ registerMcpServerIpc: registeredMcpServer }))

vi.mock('../../../src/main/ipc/app-info.js', () => ({ registerAppInfoIpc: registeredAppInfo }))

vi.mock('../../../src/main/ipc/snip.js', () => ({ registerSnipIpc: registeredSnip }))

import { registerAllIpcHandlers } from '../../../src/main/ipc/index.js'

describe('registerAllIpcHandlers', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  // 统一恢复 spy（如 console.error），避免前置断言失败时泄漏 mock 到后续用例
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('应该调用全部子模块注册函数（含对外 MCP 服务）', () => {
    registerAllIpcHandlers(mockWindowManager)

    expect(registeredWorkspace).toHaveBeenCalledWith(mockWindowManager)
    expect(registeredEditor).toHaveBeenCalledWith(mockWindowManager)
    expect(registeredAgent).toHaveBeenCalledWith(mockWindowManager)
    expect(registeredStatus).toHaveBeenCalledWith(mockWindowManager)
    expect(registeredSettings).toHaveBeenCalledWith(mockWindowManager)
    expect(registeredWorkflow).toHaveBeenCalledWith(mockWindowManager)
    expect(registeredGlobalAssistant).toHaveBeenCalledWith(mockWindowManager)
    expect(registeredLogging).toHaveBeenCalled()
    expect(registeredImage).toHaveBeenCalledWith(mockWindowManager)
    expect(registeredCustomAgents).toHaveBeenCalledWith(mockWindowManager)
    // 对外 MCP 服务不带 windowManager（服务生命周期与窗口无关）
    expect(registeredMcpServer).toHaveBeenCalledWith(expect.anything())
    // 应用信息（版本号读取）同样与窗口无关
    expect(registeredAppInfo).toHaveBeenCalled()
    expect(registeredSnip).toHaveBeenCalledWith(mockWindowManager)
  })

  it('单个模块注册失败时其他模块仍应注册', () => {
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

    registeredWorkspace.mockImplementationOnce(() => {
      throw new Error('workspace 注册失败')
    })
    registeredWorkflow.mockImplementationOnce(() => {
      throw new Error('workflow 注册失败')
    })

    registerAllIpcHandlers(mockWindowManager)

    expect(registeredWorkspace).toHaveBeenCalled()
    expect(registeredEditor).toHaveBeenCalled()
    expect(registeredAgent).toHaveBeenCalled()
    expect(registeredStatus).toHaveBeenCalled()
    expect(registeredSettings).toHaveBeenCalled()
    expect(registeredWorkflow).toHaveBeenCalled()
    expect(registeredSkills).toHaveBeenCalled()
    expect(registeredLogging).toHaveBeenCalled()
    expect(registeredGlobalAssistant).toHaveBeenCalled()
    expect(registeredImage).toHaveBeenCalled()
    expect(registeredCustomAgents).toHaveBeenCalled()
    expect(registeredMcpServer).toHaveBeenCalled()
    expect(registeredAppInfo).toHaveBeenCalled()
    expect(registeredSnip).toHaveBeenCalledWith(mockWindowManager)

    expect(consoleErrorSpy).toHaveBeenCalledTimes(2)
    // 日志文案宽松匹配（消息含模块名即可）：精确文案属实现细节，改名不应红；次数断言保留在上一行
    expect(consoleErrorSpy).toHaveBeenCalledWith(expect.stringContaining('workspace'), expect.any(Error))
    expect(consoleErrorSpy).toHaveBeenCalledWith(expect.stringContaining('workflow'), expect.any(Error))
  })

  it('所有模块都失败时不应抛出异常', () => {
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

    registeredWorkspace.mockImplementationOnce(() => { throw new Error('fail') })
    registeredEditor.mockImplementationOnce(() => { throw new Error('fail') })
    registeredAgent.mockImplementationOnce(() => { throw new Error('fail') })
    registeredStatus.mockImplementationOnce(() => { throw new Error('fail') })
    registeredSettings.mockImplementationOnce(() => { throw new Error('fail') })
    registeredWorkflow.mockImplementationOnce(() => { throw new Error('fail') })
    registeredSkills.mockImplementationOnce(() => { throw new Error('fail') })
    registeredLogging.mockImplementationOnce(() => { throw new Error('fail') })
    registeredGlobalAssistant.mockImplementationOnce(() => { throw new Error('fail') })
    registeredImage.mockImplementationOnce(() => { throw new Error('fail') })
    registeredUsage.mockImplementationOnce(() => { throw new Error('fail') })
    registeredRename.mockImplementationOnce(() => { throw new Error('fail') })
    registeredCustomAgents.mockImplementationOnce(() => { throw new Error('fail') })
    registeredMcpServer.mockImplementationOnce(() => { throw new Error('fail') })
    registeredAppInfo.mockImplementationOnce(() => { throw new Error('fail') })
    registeredSnip.mockImplementationOnce(() => { throw new Error('fail') })

    expect(() => registerAllIpcHandlers(mockWindowManager)).not.toThrow()
    // 与 index.ts modules 清单同数（16）：新增注册模块必须同步补桩，否则计数漂移
    expect(consoleErrorSpy).toHaveBeenCalledTimes(16)
    // 每个失败模块都留下可追溯的 writeLog 留痕（不只是 console.error）
    expect(mockWriteLog).toHaveBeenCalledWith('error', 'main', expect.stringContaining('IPC 模块 mcp-server 注册失败'))
    expect(mockWriteLog).toHaveBeenCalledWith('error', 'main', expect.stringContaining('IPC 模块 workspace 注册失败'))
  })
})