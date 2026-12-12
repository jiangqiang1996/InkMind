/**
 * IPC 通道常量单元测试
 *
 * 覆盖设计用例：
 * - 03-agent-engine SC1：IPC 通道命名约定验证
 * - 06-status-tracking：状态读写与文件系统同步通道名验证（constants 中该模块共 5 个通道，全部断言）
 *
 * 验证 C().ipcChannels 与设计契约（03 api.md §1, 06 api.md）一致
 */
import { describe, it, expect } from 'vitest'
import { C } from '../../../src/shared/app-config'

// IPC 通道名（真源 defaults/constants.json ipcChannels 段；setup 已填充出厂常量）
const IPC_CHANNELS = C().ipcChannels

describe('IPC_CHANNELS 常量', () => {
  describe('03-agent-engine 通道（EP-001~017）', () => {
    it('代理调度类通道命名正确', () => {
      expect(IPC_CHANNELS.AGENT_CHAT).toBe('agent:chat')
      expect(IPC_CHANNELS.AGENT_SWITCH).toBe('agent:switch')
      expect(IPC_CHANNELS.AGENT_ABORT).toBe('agent:abort')
    })

    it('目录映射类通道命名正确', () => {
      expect(IPC_CHANNELS.AGENT_RESOLVE_BY_PATH).toBe('agent:resolve-by-path')
    })

    it('流式输出类通道命名正确', () => {
      expect(IPC_CHANNELS.AGENT_TEXT_DELTA).toBe('agent:text-delta')
      expect(IPC_CHANNELS.AGENT_DONE).toBe('agent:done')
      expect(IPC_CHANNELS.AGENT_ERROR).toBe('agent:error')
      expect(IPC_CHANNELS.AGENT_TOOL_EVENT).toBe('agent:tool-event')
    })

    it('代理列表通道命名正确', () => {
      expect(IPC_CHANNELS.AGENT_LIST).toBe('agent:list')
    })

    it('上下文用量类通道命名正确', () => {
      expect(IPC_CHANNELS.AGENT_CONTEXT_USAGE).toBe('agent:context-usage')
    })
  })

  describe('06-status-tracking 通道（4 个：写入 + 删除/重命名/移动同步）', () => {
    it('状态写入通道命名正确', () => {
      expect(IPC_CHANNELS.STATUS_SET).toBe('status:set')
    })

    it('文件系统同步通道命名正确', () => {
      expect(IPC_CHANNELS.STATUS_SYNC_DELETE).toBe('status:sync-delete')
      expect(IPC_CHANNELS.STATUS_SYNC_RENAME).toBe('status:sync-rename')
      expect(IPC_CHANNELS.STATUS_SYNC_MOVE).toBe('status:sync-move')
    })
  })

  describe('01-workspace 通道', () => {
    it('工作空间管理通道命名正确', () => {
      expect(IPC_CHANNELS.WORKSPACE_LIST_NOVELS).toBe('workspace:list-novels')
      expect(IPC_CHANNELS.WORKSPACE_CREATE_NOVEL).toBe('workspace:create-novel')
      expect(IPC_CHANNELS.WORKSPACE_DELETE_NOVELS).toBe('workspace:delete-novels')
      expect(IPC_CHANNELS.WORKSPACE_SCAN_NOVELS).toBe('workspace:scan-novels')
      expect(IPC_CHANNELS.WORKSPACE_OPEN_NOVEL).toBe('workspace:open-novel')
      expect(IPC_CHANNELS.WORKSPACE_SHOW_LIST).toBe('workspace:show-list')
    })
  })

  describe('02-editor 通道', () => {
    it('文件系统操作通道命名正确', () => {
      expect(IPC_CHANNELS.EDITOR_READ_TREE).toBe('editor:read-tree')
      expect(IPC_CHANNELS.EDITOR_READ_FILE).toBe('editor:read-file')
      expect(IPC_CHANNELS.EDITOR_WRITE_FILE).toBe('editor:write-file')
      expect(IPC_CHANNELS.EDITOR_RESOLVE_ABS_PATH).toBe('editor:resolve-abs-path')
    })
  })

  describe('07-settings 通道', () => {
    it('供应商配置通道命名正确', () => {
      expect(IPC_CHANNELS.SETTINGS_PROVIDER_LIST).toBe('settings:provider:list')
      expect(IPC_CHANNELS.SETTINGS_PROVIDER_SAVE).toBe('settings:provider:save')
      expect(IPC_CHANNELS.SETTINGS_PROVIDER_DELETE).toBe('settings:provider:delete')
    })

    it('模型配置通道命名正确', () => {
      expect(IPC_CHANNELS.SETTINGS_MODEL_DISCOVER).toBe('settings:model:discover')
      expect(IPC_CHANNELS.SETTINGS_MODEL_SAVE).toBe('settings:model:save')
    })

    it('工具绑定通道命名正确', () => {
      expect(IPC_CHANNELS.SETTINGS_TOOLBINDINGS_GET).toBe('settings:tool-bindings:get')
      expect(IPC_CHANNELS.SETTINGS_TOOLBINDINGS_SAVE).toBe('settings:tool-bindings:save')
    })
    it('对外 MCP 服务通道命名正确', () => {
      expect(IPC_CHANNELS.MCP_SERVER_STATUS).toBe('mcp:server-status')
      expect(IPC_CHANNELS.MCP_SERVER_SET_ENABLED).toBe('mcp:server-set-enabled')
      expect(IPC_CHANNELS.MCP_SERVER_ROTATE_TOKEN).toBe('mcp:server-rotate-token')
    })
  })

  describe('通道命名约定一致性', () => {
    it('所有通道遵循 模块:动作 命名约定', () => {
      const values = Object.values(IPC_CHANNELS)
      for (const v of values) {
        expect(v).toMatch(/^[a-z]+:[a-zA-Z-]+(:[a-zA-Z-]+)*$/)
      }
    })

    it('通道名唯一性', () => {
      const values = Object.values(IPC_CHANNELS)
      const unique = new Set(values)
      expect(unique.size).toBe(values.length)
    })
  })
})
