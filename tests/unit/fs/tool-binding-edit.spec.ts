// 工具绑定归一/写入入口（fs/tool-binding-edit）单测：
// 钉住「取数 + 归一 + 落盘」这一层的组装口径——运行时注册表、内置工具名、已知/已连通 MCP 服务器、
// 存量条目（内置代理读绑定矩阵、自定义代理读注册表记录）与平台双名如何汇成归一上下文；
// 以及写入编排的落点分权（内置代理写矩阵、自定义代理写记录）。归一规则本身由
// normalizeToolBindingEntries 的行为覆盖。
import { describe, it, expect, beforeEach, vi } from 'vitest'

const h = vi.hoisted(() => ({
  runtimeToolNames: ['read', 'write', 'mcp__srv__tool', 'bash'],
  builtinToolNames: ['humanize_text', 'detect_ai_text'],
  mcpServers: { srv: { command: 'x' } } as Record<string, unknown>,
  existing: {} as Record<string, string[]>,
  bindings: {} as Record<string, string[]>,
  scopes: {} as Record<string, 'list' | 'novel' | 'both'>,
  persistBindings: vi.fn(async (_dir: string, next: Record<string, string[]>) => { h.bindings = next }),
  updateCustomTools: vi.fn(async (_dir: string, _id: string, _tools: readonly string[]) => ({})),
}))

vi.mock('electron', () => ({
  app: { getPath: vi.fn(() => '/fake/userData'), getAppPath: vi.fn(() => process.cwd()) },
}))

vi.mock('../../../src/main/agent/dsh-runtime.js', () => ({
  runtimeToolNames: vi.fn(() => h.runtimeToolNames),
}))

vi.mock('../../../src/main/tools/builtin-tools.js', () => ({
  builtinToolDefs: vi.fn(() => h.builtinToolNames.map(toolName => ({ toolName }))),
}))

vi.mock('../../../src/main/settings/runtime-settings.js', () => ({
  // 公开段名单（capabilities 模块求值期消费的常量导出：全量工厂 mock 必须逐一补齐）
  PUBLIC_SETTINGS_SECTION_NAMES: ['writing', 'websearch', 'builtin-tools', 'mcp'] as const,
  getMcpServers: vi.fn(async () => h.mcpServers),
}))

vi.mock('../../../src/main/agent/tool-binding.js', () => ({
  loadAgentToolBindings: vi.fn(async (_dir: string, agentId: string) => h.existing[agentId] ?? []),
}))

vi.mock('../../../src/main/fs/agent-config.js', () => ({
  effectiveToolBindings: vi.fn(async () => h.bindings),
  persistToolBindings: h.persistBindings,
  effectiveScopes: vi.fn(async () => h.scopes),
  defaultScopeFor: vi.fn(() => 'both'),
}))

vi.mock('../../../src/main/fs/agent-labels.js', () => ({
  resolveAgentLabel: vi.fn(async (_dir: string, id: string) => (
    id === 'novel-general' ? '通用代理' : id === 'my-agent' ? '我的代理' : null
  )),
}))

vi.mock('../../../src/main/fs/custom-agent-store.js', () => ({
  updateCustomAgentTools: h.updateCustomTools,
}))

vi.mock('../../../src/main/settings/settings-write-queue.js', () => ({
  withSettingsFileLock: vi.fn(async (task: () => Promise<unknown>) => task()),
}))

import { normalizeAgentToolBindings, updateAgentToolBindings } from '../../../src/main/fs/tool-binding-edit.js'

describe('工具绑定归一入口（取数 + 归一）', () => {
  beforeEach(() => {
    h.runtimeToolNames = ['read', 'write', 'mcp__srv__tool', 'bash']
    h.builtinToolNames = ['humanize_text', 'detect_ai_text']
    h.mcpServers = { srv: { command: 'x' } }
    h.existing = {}
    h.bindings = {}
    h.scopes = {}
    h.persistBindings.mockClear()
    h.updateCustomTools.mockClear()
  })

  it('注册表内的普通工具原样保留', async () => {
    const normalized = await normalizeAgentToolBindings('/tmp/agent-dir', 'novel-general', ['read', 'write'])
    expect(normalized).toEqual(['read', 'write'])
  })

  it('内置工具未注册时照常保存（宿主自实现，意图不因未注册而丢）', async () => {
    const normalized = await normalizeAgentToolBindings('/tmp/agent-dir', 'novel-general', ['humanize_text'])
    expect(normalized).toEqual(['humanize_text'])
  })

  it('MCP 精确条目：服务器已连通时须命中注册表；未连通时按拼写放行', async () => {
    const normalized = await normalizeAgentToolBindings('/tmp/agent-dir', 'novel-general', ['mcp__srv__tool'])
    expect(normalized).toEqual(['mcp__srv__tool'])
  })

  it('MCP 整台通配：服务器须在已知清单内', async () => {
    const normalized = await normalizeAgentToolBindings('/tmp/agent-dir', 'novel-general', ['mcp__srv__*'])
    expect(normalized).toEqual(['mcp__srv__*'])
    await expect(normalizeAgentToolBindings('/tmp/agent-dir', 'novel-general', ['mcp__nope__*']))
      .rejects.toThrow('MCP 服务器不存在')
  })

  it('MCP 配置名含非法字符：已知清单按归一命名空间匹配，原名条目视为未知服务器', async () => {
    h.mcpServers = { 'My Server.v2': { command: 'x' } }
    h.runtimeToolNames = ['read', 'mcp__My_Server_v2__tool']
    await expect(normalizeAgentToolBindings('/tmp/agent-dir', 'novel-general', ['mcp__My_Server_v2__*', 'mcp__My_Server_v2__tool']))
      .resolves.toEqual(['mcp__My_Server_v2__*', 'mcp__My_Server_v2__tool'])
    await expect(normalizeAgentToolBindings('/tmp/agent-dir', 'novel-general', ['mcp__My Server.v2__*']))
      .rejects.toThrow('MCP 服务器不存在')
  })

  it('未知工具：既不在注册表也不在存量 → 拒绝（中文原因）', async () => {
    await expect(normalizeAgentToolBindings('/tmp/agent-dir', 'novel-general', ['nope_tool']))
      .rejects.toThrow('工具不存在或当前不可用')
  })

  it('注册表可用时未注册的存量条目静默剔除（服务器下线 / 工具退役都不阻断整行保存）', async () => {
    h.existing = { 'novel-general': ['mcp__gone__tool', 'retired_tool'] }
    const normalized = await normalizeAgentToolBindings('/tmp/agent-dir', 'novel-general', ['mcp__gone__tool', 'retired_tool'])
    expect(normalized).toEqual([])
  })

  it('运行时未引导（注册表为空）时保留存量条目，不清空用户绑定', async () => {
    // 设置页可能先于运行时引导打开：注册表为空不等于工具退役。
    // 归一化若把它们当「未知」丢弃，保存一次 prompt 就会让代理失去 read/write/chapter_* 全部能力。
    h.runtimeToolNames = []
    h.existing = { 'novel-general': ['read', 'write', 'retired_tool', 'mcp__srv__tool'] }
    const entries = ['read', 'write', 'retired_tool', 'mcp__srv__tool']
    const normalized = await normalizeAgentToolBindings('/tmp/agent-dir', 'novel-general', entries)
    expect(normalized).toEqual(entries)
    // 新出现的未知条目仍拒绝（注册表不可用时不能凭空授予不存在的工具）
    await expect(normalizeAgentToolBindings('/tmp/agent-dir', 'novel-general', ['read', 'nope_tool']))
      .rejects.toThrow('工具不存在或当前不可用')
  })

  it('自定义代理的存量条目取自注册表记录（矩阵里没有它的行）', async () => {
    h.runtimeToolNames = []
    h.existing = { 'my-agent': ['retired_tool'] }
    const normalized = await normalizeAgentToolBindings('/tmp/agent-dir', 'my-agent', ['retired_tool'])
    expect(normalized).toEqual(['retired_tool'])
  })
})

describe('工具绑定写入编排（落点分权）', () => {
  beforeEach(() => {
    h.runtimeToolNames = ['read', 'write', 'bash']
    h.existing = {}
    h.bindings = {}
    h.scopes = {}
    h.persistBindings.mockClear()
    h.updateCustomTools.mockClear()
  })

  it('内置代理：归一后写绑定矩阵并返回真实展示名', async () => {
    const updated = await updateAgentToolBindings('/tmp/agent-dir', 'novel-general', ['read', 'write'])
    expect(updated).toEqual({
      agentId: 'novel-general',
      label: '通用代理',
      toolNames: ['read', 'write'],
      target: 'builtin',
    })
    expect(h.persistBindings).toHaveBeenCalledWith('/tmp/agent-dir', { 'novel-general': ['read', 'write'] })
    expect(h.updateCustomTools).not.toHaveBeenCalled()
  })

  it('内置代理：保存时不做领域裁剪，列表页专用工具原样落盘（运行时按领域过滤）', async () => {
    h.runtimeToolNames = ['read', 'create_novel']
    const updated = await updateAgentToolBindings('/tmp/agent-dir', 'novel-general', ['read', 'create_novel'])
    expect(updated.toolNames).toEqual(['read', 'create_novel'])
    expect(h.persistBindings).toHaveBeenCalledWith('/tmp/agent-dir', { 'novel-general': ['read', 'create_novel'] })
  })

  it('自定义代理：写注册表记录（tools），不碰绑定矩阵', async () => {
    const updated = await updateAgentToolBindings('/tmp/agent-dir', 'my-agent', ['read'])
    expect(updated).toEqual({
      agentId: 'my-agent',
      label: '我的代理',
      toolNames: ['read'],
      target: 'custom',
    })
    expect(h.updateCustomTools).toHaveBeenCalledWith('/tmp/agent-dir', 'my-agent', ['read'])
    expect(h.persistBindings).not.toHaveBeenCalled()
  })

  it('未知代理：中文拒绝且零写入', async () => {
    await expect(updateAgentToolBindings('/tmp/agent-dir', 'ghost', ['read']))
      .rejects.toThrow('代理 ID 无效')
    expect(h.persistBindings).not.toHaveBeenCalled()
    expect(h.updateCustomTools).not.toHaveBeenCalled()
  })

  it('代理 ID 首尾空白按 trim 归一（不得写得进却查不到）', async () => {
    const updated = await updateAgentToolBindings('/tmp/agent-dir', '  my-agent  ', ['read'])
    expect(updated.agentId).toBe('my-agent')
    expect(h.updateCustomTools).toHaveBeenCalledWith('/tmp/agent-dir', 'my-agent', ['read'])
  })
})
