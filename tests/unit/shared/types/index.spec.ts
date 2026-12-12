/**
 * 共享类型定义单元测试 (shared/types/index.ts)
 *
 * 验证类型联合的合法值、接口结构符合性。
 *
 * 本套件为编译期类型契约守卫：运行时断言仅验证字面量一致性，
 * 成员删除/字段变更由 tsc 编译期捕获；联合「新增」成员不会击穿旧字面量数组，
 * 如需钉住完整联合需 expectTypeOf 双向断言。
 *
 * 05-floating-assist 的「预留契约」（SelectionContext / FloatingMessage / SelectionType / QuickActionType）
 * 已按孤儿代码纪律删除：生产实现（floatingAssistant store）实际使用 ChatMessage，预留形状从未被消费。
 *
 * 审阅提案车道退役后，待确认提案族（DiffResult / PendingFileChange* / AutoApproveState）
 * 与按代理区分路径范围的 PermissionMatrixRow 一并退场，故本文件不再覆盖它们；
 * 取代它们的授权契约（工具绑定表 ToolBinding* 系列，见 plan-features.ts）在本文件末尾补齐。
 */
import { describe, it, expect } from 'vitest'

// 仅类型导入（编译期擦除，不产生运行时引用）；类型级契约由 tsconfig 编译检查保障
import type {
  NovelItem,
  CreateNovelRequest,
  CreateNovelResponse,
  DeleteNovelsRequest,
  DeleteNovelsResponse,
  ScanNovelsResponse,
  FileTreeNodeData,
  EditorSelection,
  MessageRole,
  ChatMessage,
  FileChangeSummary,
  ToolEventSummary,
  ReasoningCard,
  ChatRetryContext,
  ChatState,
  AiInteractionMode,
  FileScopeItem,
  SupportedActionType,
  Provider,
  ProviderFormData,
  Model,
  ProviderModelTree,
  AgentModelBinding,
} from '@shared/types/index'

// 工具绑定表（授权面真源，取代已退场的权限/工具矩阵行）：plan-features.ts 承载
import type {
  ToolBindingAgentRow,
  ToolBindingMcpRow,
  ToolBindingToolRow,
  ToolBindingsResponse,
  ToolBindingsSaveRequest,
} from '@shared/types/plan-features'

// ============================================================
// 类型联合字面量验证
// ============================================================

describe('MessageRole', () => {
  it('合法值：user / assistant', () => {
    const roles: MessageRole[] = ['user', 'assistant']
    expect(roles).toEqual(['user', 'assistant'])
  })
})

describe('ChatState', () => {
  it('包含全部 6 个状态', () => {
    const states: ChatState[] = ['idle', 'sending', 'streaming', 'done', 'error', 'aborted']
    expect(states).toHaveLength(6)
  })
})

describe('AiInteractionMode', () => {
  it('包含全部 4 个模式', () => {
    const modes: AiInteractionMode[] = ['chat', 'assistant', 'batch', 'pipeline']
    expect(modes).toHaveLength(4)
  })
})

describe('SupportedActionType', () => {
  it('包含全部 4 个动作类型', () => {
    const actions: SupportedActionType[] = ['rewrite', 'analyze', 'generate', 'check']
    expect(actions).toHaveLength(4)
  })
})

// ============================================================
// 接口结构符合性验证
// ============================================================

describe('NovelItem', () => {
  it('对象结构与接口一致', () => {
    const item: NovelItem = {
      id: 'nvl-001',
      name: '测试小说',
      path: '/novels/test',
      createdAt: '2025-01-01T00:00:00Z',
      lastOpenedAt: '2025-06-01T00:00:00Z',
      chapterCount: 20,
    }
    expect(item.id).toBe('nvl-001')
    expect(item.lastOpenedAt).toBe('2025-06-01T00:00:00Z')
    expect(item.chapterCount).toBe(20)
  })
})

describe('CreateNovelRequest', () => {
  it('对象结构与接口一致（不存篇幅类型，只有名字/作者/模板）', () => {
    const req: CreateNovelRequest = { name: '新小说', author: '作者', templateId: 'blank-skeleton' }
    expect(req.name).toBe('新小说')
    expect(req.author).toBe('作者')
    expect(req.templateId).toBe('blank-skeleton')
  })

  it('name / author / templateId 均可缺省', () => {
    const req: CreateNovelRequest = {}
    expect(req.name).toBeUndefined()
    expect(req.author).toBeUndefined()
    expect(req.templateId).toBeUndefined()
  })
})

describe('CreateNovelResponse', () => {
  it('对象结构与接口一致', () => {
    const resp: CreateNovelResponse = {
      novel: {
        id: 'nvl-002',
        name: '新小说',
        path: '/novels/new',
        createdAt: '2025-01-01T00:00:00Z',
        lastOpenedAt: null,
        chapterCount: 0,
      },
    }
    expect(resp.novel.name).toBe('新小说')
    expect(resp.novel.lastOpenedAt).toBeNull()
    expect(resp.novel.chapterCount).toBe(0)
  })
})

describe('DeleteNovelsRequest / DeleteNovelsResponse', () => {
  it('单本删除即长度为 1 的批量（含 deleteFiles 标记）', () => {
    const req: DeleteNovelsRequest = { novelIds: ['nvl-001'], deleteFiles: true }
    expect(req.novelIds).toHaveLength(1)
    expect(req.deleteFiles).toBe(true)
  })

  it('deleteFiles 可为 false（仅移除列表记录，目录文件保留）', () => {
    const req: DeleteNovelsRequest = { novelIds: ['nvl-001', 'nvl-002'], deleteFiles: false }
    expect(req.deleteFiles).toBe(false)
  })

  it('响应逐本区分已删除与未删除（删除不可回滚，失败不得静默）', () => {
    const resp: DeleteNovelsResponse = {
      deleted: ['nvl-001'],
      failed: [{ novelId: 'nvl-002', reason: '小说路径必须是普通目录' }],
    }
    expect(resp.deleted).toEqual(['nvl-001'])
    expect(resp.failed[0].reason).toBe('小说路径必须是普通目录')
  })
})

describe('ScanNovelsResponse', () => {
  it('回传本次收编进列表的小说条目', () => {
    const item: NovelItem = {
      id: 'nvl-003',
      name: '找回的书',
      path: '/novels/found',
      createdAt: '2025-01-01T00:00:00Z',
      lastOpenedAt: null,
      chapterCount: 0,
    }
    const resp: ScanNovelsResponse = { adopted: [item] }
    expect(resp.adopted[0].name).toBe('找回的书')
  })

  it('零新增时为空数组', () => {
    const resp: ScanNovelsResponse = { adopted: [] }
    expect(resp.adopted).toEqual([])
  })
})

describe('FileTreeNodeData', () => {
  it('文件节点结构', () => {
    const node: FileTreeNodeData = {
      type: 'file',
      name: 'chapter-01.txt',
      path: '/正文/chapter-01.txt',
      status: 'unlocked',
      wordCount: 1024,
    }
    expect(node.type).toBe('file')
    expect(node.wordCount).toBe(1024)
  })

  it('目录节点含子节点', () => {
    const node: FileTreeNodeData = {
      type: 'directory',
      name: '正文',
      path: '/正文',
      expanded: true,
      children: [
        { type: 'file', name: 'ch01.txt', path: '/正文/ch01.txt' },
      ],
    }
    expect(node.children).toHaveLength(1)
  })

  it('虚拟节点标记', () => {
    const node: FileTreeNodeData = {
      type: 'directory',
      name: '虚拟目录',
      path: '/virtual',
      virtual: true,
    }
    expect(node.virtual).toBe(true)
  })

})

describe('EditorSelection', () => {
  it('选区结构', () => {
    const sel: EditorSelection = {
      text: '选中文本',
      startLine: 10,
      endLine: 15,
    }
    expect(sel.startLine).toBe(10)
    expect(sel.text).toBe('选中文本')
  })
})

describe('ChatMessage', () => {
  it('完整消息结构', () => {
    const msg: ChatMessage = {
      id: 'msg-001',
      role: 'user',
      content: '你好',
      timestamp: '2025-01-01T00:00:00Z',
      streamState: 'done',
    }
    expect(msg.role).toBe('user')
    expect(msg.streamState).toBe('done')
  })

  it('含 toolEvents 与 reasoning', () => {
    const msg: ChatMessage = {
      id: 'msg-002',
      role: 'assistant',
      content: '结果',
      timestamp: '2025-01-01T00:00:00Z',
      streamState: 'done',
      toolEvents: [
        {
          id: 'te-001',
          tool: 'read',
          phase: 'start',
          paramsSummary: 'file.txt',
          loading: false,
        },
      ],
      reasoning: {
        content: '思考过程',
        loading: false,
      },
    }
    expect(msg.toolEvents).toHaveLength(1)
    expect(msg.reasoning!.content).toBe('思考过程')
  })

  it('含 fileChanges', () => {
    const msg: ChatMessage = {
      id: 'msg-004',
      role: 'assistant',
      content: '修改完成',
      timestamp: '2025-01-01T00:00:00Z',
      streamState: 'done',
      fileChanges: [
        {
          versionId: 'version-001',
          filePath: '/test.txt',
          addedLines: 2,
          removedLines: 1,
          lineChanges: 3,
          operation: 'replace',
        },
      ],
    }
    expect(msg.fileChanges).toHaveLength(1)
    expect(msg.fileChanges![0].operation).toBe('replace')
  })

  it('错误状态含 failureReason', () => {
    const msg: ChatMessage = {
      id: 'msg-005',
      role: 'assistant',
      content: '',
      timestamp: '2025-01-01T00:00:00Z',
      streamState: 'error',
      failureReason: '网络超时',
    }
    expect(msg.failureReason).toBe('网络超时')
  })
})

describe('FileChangeSummary', () => {
  it('replace 操作', () => {
    const fc: FileChangeSummary = {
      versionId: 'version-001',
      filePath: '/test.txt',
      addedLines: 4,
      removedLines: 2,
      lineChanges: 5,
      operation: 'replace',
    }
    expect(fc.operation).toBe('replace')
  })

  it('append 操作', () => {
    const fc: FileChangeSummary = {
      versionId: 'version-002',
      filePath: '/test.txt',
      addedLines: 1,
      removedLines: 0,
      lineChanges: 1,
      operation: 'append',
    }
    expect(fc.operation).toBe('append')
  })

  it('rollback 操作', () => {
    const fc: FileChangeSummary = {
      versionId: 'version-003',
      filePath: '/test.txt',
      addedLines: 0,
      removedLines: 0,
      lineChanges: 0,
      operation: 'rollback',
      restoredFromVersionId: 'version-001',
    }
    expect(fc.operation).toBe('rollback')
  })
})

describe('ToolEventSummary', () => {
  it('start 阶段 loading 为 true', () => {
    const te: ToolEventSummary = {
      id: 'te-001',
      tool: 'write',
      phase: 'start',
      loading: true,
    }
    expect(te.loading).toBe(true)
  })

  it('end 阶段含 resultSummary', () => {
    const te: ToolEventSummary = {
      id: 'te-002',
      tool: 'write',
      phase: 'end',
      resultSummary: '修改 3 行',
      loading: false,
      success: true,
    }
    expect(te.success).toBe(true)
  })
})

describe('ReasoningCard', () => {
  it('只承载思考正文与加载态（来源字段已随生产者删除）', () => {
    const rc: ReasoningCard = {
      content: '原始思考',
      loading: false,
    }
    expect(rc.content).toBe('原始思考')
    expect(rc.loading).toBe(false)
    expect(Object.keys(rc).sort()).toEqual(['content', 'loading'])
  })
})

describe('ChatRetryContext', () => {
  it('完整重试上下文', () => {
    const ctx: ChatRetryContext = {
      text: '重新生成',
      agentId: 'writer',
      sessionId: 'sess-001',
      fileScope: [
        {
          path: '/test.txt',
          source: 'workspace',
          kind: 'file',
          label: 'test.txt',
          size: 1024,
        },
      ],
      options: {
        actionType: 'rewrite',
        sourcePath: '/test.txt',
        selectedText: '原文',
        selectionRange: { startLine: 1, endLine: 10 },
      },
    }
    expect(ctx.agentId).toBe('writer')
    expect(ctx.fileScope).toHaveLength(1)
  })
})

describe('FileScopeItem', () => {
  it('workspace 来源', () => {
    const item: FileScopeItem = {
      path: '/test.txt',
      source: 'workspace',
      kind: 'file',
      label: 'test.txt',
    }
    expect(item.source).toBe('workspace')
  })

  it('external 来源', () => {
    const item: FileScopeItem = {
      path: '/ext/file.txt',
      source: 'external',
      kind: 'file',
      label: '外部文件',
    }
    expect(item.source).toBe('external')
  })

  it('目录形态挂载：kind=directory 且 label 只取末段名', () => {
    const item: FileScopeItem = {
      path: '/ext/参考稿',
      source: 'external',
      kind: 'directory',
      label: '参考稿',
    }
    expect(item.kind).toBe('directory')
    expect(item.label).toBe('参考稿')
  })

  it('skipped 文件含 skipReason', () => {
    const item: FileScopeItem = {
      path: '/big.txt',
      source: 'workspace',
      kind: 'file',
      label: 'big.txt',
      skipped: true,
      skipReason: 'size_exceed',
    }
    expect(item.skipped).toBe(true)
    expect(item.skipReason).toBe('size_exceed')
  })
})

describe('Provider', () => {
  it('最小结构', () => {
    const p: Provider = {
      id: 'openai',
      name: 'OpenAI',
      baseUrl: 'https://api.openai.com',
      hasApiKey: true,
    }
    expect(p.id).toBe('openai')
  })

  it('含可选字段', () => {
    const p: Provider = {
      id: 'custom',
      name: '自定义',
      baseUrl: 'https://api.example.com',
      hasApiKey: false,
      api: 'openai',
      headers: { 'X-Custom': 'value' },
      compat: { key: 'val' },
      modelOverrides: { 'gpt-4': { maxTokens: 4096 } },
    }
    expect(p.api).toBe('openai')
  })
})

describe('ProviderFormData', () => {
  it('含 apiKey', () => {
    const fd: ProviderFormData = {
      name: 'OpenAI',
      apiKey: 'sk-xxx',
      baseUrl: 'https://api.openai.com',
    }
    expect(fd.apiKey).toBe('sk-xxx')
  })
})

describe('Model', () => {
  it('最小结构', () => {
    const m: Model = {
      id: 'gpt-4',
      providerId: 'openai',
      label: 'GPT-4',
    }
    expect(m.id).toBe('gpt-4')
  })

  // A27：main 侧 toProfile 从不消费 thinkingLevelMap/input/cost/samplingParams，已从接口删除；
  // 模型级 headers 同为无消费方字段（供应商级 headers 才有 pi-ai 注入点），一并删除；
  // contextWindow/maxTokens 保留（toProfile 直接消费，provider.modelOverrides 优先）
  it('含容量与变体声明字段（能力在模型条目，选择在绑定条目）', () => {
    const m: Model = {
      id: 'gpt-4',
      providerId: 'openai',
      label: 'GPT-4',
      // 能力声明（该模型支持哪些变体）：来自目录派生或用户声明；选择是代理绑定的事
      reasoningEfforts: { off: null, high: 'high' },
      contextWindow: 128000,
      maxTokens: 4096,
      compat: { thinkingFormat: 'qwen' },
    }
    expect(m.contextWindow).toBe(128000)
    expect(m.maxTokens).toBe(4096)
    expect(m.reasoningEfforts).toEqual({ off: null, high: 'high' })
  })
})

describe('ProviderModelTree', () => {
  it('含模型列表', () => {
    const tree: ProviderModelTree = {
      providerId: 'openai',
      providerName: 'OpenAI',
      models: [
        { id: 'gpt-4', providerId: 'openai', label: 'GPT-4' },
        { id: 'gpt-3.5', providerId: 'openai', label: 'GPT-3.5' },
      ],
    }
    expect(tree.models).toHaveLength(2)
  })
})

describe('AgentModelBinding', () => {
  it('已绑定模型且指定思考档位', () => {
    const b: AgentModelBinding = {
      agentId: 'writer',
      agentName: '写作代理',
      modelId: 'gpt-4',
      thinkingLevel: 'high',
    }
    expect(b.modelId).toBe('gpt-4')
    expect(b.thinkingLevel).toBe('high')
  })

  it('未绑定模型且不思考', () => {
    const b: AgentModelBinding = {
      agentId: 'research',
      agentName: '创意研究代理',
      modelId: null,
      thinkingLevel: 'off',
    }
    expect(b.modelId).toBeNull()
    expect(b.thinkingLevel).toBe('off')
  })
})

describe('ToolBindingToolRow', () => {
  it('内置工具行：中文标签 + 分组 + 非 MCP', () => {
    const tool: ToolBindingToolRow = {
      name: 'write',
      label: '写入文件',
      group: 'files',
      description: '写入文件',
      mcp: false,
    }
    expect(tool.name).toBe('write')
    expect(tool.mcp).toBe(false)
    expect(tool.mcpServer).toBeUndefined()
  })

  it('MCP 工具行：带服务器段（绑定表按整台服务器通配勾选）', () => {
    const tool: ToolBindingToolRow = {
      name: 'mcp__files__read_file',
      label: 'mcp__files__read_file',
      group: 'mcp',
      description: 'MCP 注入工具',
      mcp: true,
      mcpServer: 'files',
    }
    expect(tool.mcpServer).toBe('files')
  })
})

describe('ToolBindingMcpRow', () => {
  it('未连接时工具清单为空、通配名可由服务器名推出', () => {
    const server: ToolBindingMcpRow = {
      name: 'files',
      wildcard: 'mcp__files__*',
      tools: [],
      connected: false,
    }
    expect(server.connected).toBe(false)
    expect(server.tools).toEqual([])
  })
})

describe('ToolBindingAgentRow / ToolBindingsResponse', () => {
  it('代理行同时带出厂清单与生效勾选；通用代理与其余代理同表逐项维护', () => {
    const row: ToolBindingAgentRow = {
      agentId: 'writer',
      agentName: '正文创作代理',
      factoryBindings: ['read', 'write'],
      bindings: ['read'],
      allowedTools: ['read'],
    }
    expect(row.factoryBindings).toHaveLength(2)
    // 用户缩小勾选面后运行时按交集收口（未勾选的 write 不出现）
    expect(row.allowedTools).toEqual(['read'])

    // 通用代理（general）不再有工具侧全集豁免：它与其余内置代理一样逐项维护勾选清单
    const general: ToolBindingAgentRow = {
      agentId: 'general',
      agentName: '通用代理',
      factoryBindings: ['read', 'write', 'subagent', 'fork_subagent', 'delegate_task'],
      bindings: ['read', 'subagent', 'fork_subagent', 'delegate_task'],
      allowedTools: ['read', 'subagent', 'fork_subagent', 'delegate_task'],
    }
    expect(general.bindings).toContain('delegate_task')
    // 缺省 null = 该端尚未运行，无注册表可求交
    const pending: ToolBindingAgentRow = { ...general, allowedTools: null }
    expect(pending.allowedTools).toBeNull()

    const response: ToolBindingsResponse = {
      tools: [],
      mcpServers: [],
      groups: { files: '文件读写' },
      listOnlyGroups: [],
      bindingNote: '说明',
      bindingNoteShell: '说明',
      bindingNoteListOnly: '说明',
      agents: [row, general],
    }
    expect(response.agents).toHaveLength(2)
    expect(response.listOnlyGroups).toEqual([])
  })

  it('保存请求逐行给勾选清单', () => {
    const req: ToolBindingsSaveRequest = { rows: [{ agentId: 'writer', bindings: ['read', 'mcp__files__*'] }] }
    expect(req.rows[0].bindings).toContain('mcp__files__*')
  })
})
