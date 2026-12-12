/**
 * 对外 MCP 写入侧的渲染层广播单测（src/main/mcp-server/broadcast.ts）。
 *
 * 钉的契约：kind 缺省为技能/工具绑定域、显式 kind 原样下发；小说列表变更走独立频道；
 * 窗口管理器未登记时两者都静默 no-op（磁盘已是权威，广播只负责「立即看到」）。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { WindowManager } from '../../../src/main/window-manager.js'
import {
  attachBroadcastWindowManager,
  broadcastConfigChanged,
  broadcastNovelsChanged,
} from '../../../src/main/mcp-server/broadcast.js'

function stubManager() {
  const manager = {
    broadcastRendererConfigChanged: vi.fn(),
    broadcastNovelsChanged: vi.fn(),
  }
  attachBroadcastWindowManager(manager as unknown as WindowManager)
  return manager
}

afterEach(() => {
  attachBroadcastWindowManager(null)
})

describe('配置变更广播', () => {
  it('缺省域为技能/工具绑定；显式 kind 按传入域广播', () => {
    const manager = stubManager()
    broadcastConfigChanged()
    broadcastConfigChanged('customAgents')
    expect(manager.broadcastRendererConfigChanged.mock.calls).toEqual([
      [{ kind: 'skillBindings' }],
      [{ kind: 'customAgents' }],
    ])
  })

  it('小说列表变更走独立频道', () => {
    const manager = stubManager()
    broadcastNovelsChanged()
    expect(manager.broadcastNovelsChanged).toHaveBeenCalledTimes(1)
    expect(manager.broadcastRendererConfigChanged).not.toHaveBeenCalled()
  })

  it('窗口管理器未登记：两者都静默 no-op', () => {
    attachBroadcastWindowManager(null)
    expect(() => {
      broadcastConfigChanged()
      broadcastNovelsChanged()
    }).not.toThrow()
  })
})
