/**
 * 代理类型定义单元测试 (shared/types/agent.ts)
 *
 * 验证 AgentId 枚举、agentLabels() 映射、AgentErrorCode 枚举和接口结构。
 *
 * 本套件为编译期类型契约守卫：运行时断言仅验证字面量一致性，
 * 类型漂移（联合成员增删、接口字段变更）由 tsc 编译期捕获。
 */
import { describe, it, expect } from 'vitest'
import { agentLabels } from '@shared/types/agent'
import type {
  AgentId,
  AgentMeta,
  AgentErrorCode,
  AgentError,
  AgentChatRequest,
  AgentTurnResponse,
  AgentSwitchRequest,
  AgentSwitchResponse,
  AgentNewSessionRequest,
  AgentNewSessionResponse,
  AgentAbortRequest,
  AgentAbortResponse,
  AgentClearSessionRequest,
  AgentClearSessionResponse,
  ResolveByPathRequest,
  ResolveByPathResponse,
  AgentListResponse,
  TextDeltaPayload,
  ReasoningPayload,
  DonePayload,
  ToolEventPayload,
  ContextUsagePayload,
  SubSessionEventPayload,
  AgentErrorPayload,
} from '@shared/types/agent'

// 标签映射真源 defaults/constants.json agents.labels（agentLabels() 惰性直读；setup 已填充出厂常量）
const AGENT_LABELS = agentLabels()
// ============================================================
// AgentId 与 AGENT_LABELS
// ============================================================

describe('AgentId', () => {
  const allAgentIds: AgentId[] = [
    'novel-general',
    'novel-worldview',
    'novel-character',
    'novel-outline',
    'novel-writer',
    'novel-research',
    'novel-publish',
    'screenplay-general',
    'screenplay-setting',
    'screenplay-character',
    'screenplay-assets',
    'screenplay-outline',
    'screenplay-writer',
    'screenplay-research',
    'screenplay-publish',
    'global',
  ]

  it('全部 16 个代理 ID（小说 7 + 剧本 8 + 全局 1）', () => {
    expect(allAgentIds).toHaveLength(16)
  })

  it('AGENT_LABELS 涵盖全部 AgentId', () => {
    for (const id of allAgentIds) {
      expect(AGENT_LABELS[id]).toBeDefined()
      expect(typeof AGENT_LABELS[id]).toBe('string')
    }
  })

  it('AGENT_LABELS 无多余键', () => {
    expect(Object.keys(AGENT_LABELS).sort()).toEqual([...allAgentIds].sort())
  })
})

describe('AGENT_LABELS', () => {
  it('小说与剧本代理标签按领域成对命名（除前两个字外完全一致）', () => {
    expect(AGENT_LABELS['novel-general']).toBe('小说通用代理')
    expect(AGENT_LABELS['novel-worldview']).toBe('小说设定')
    expect(AGENT_LABELS['novel-character']).toBe('小说角色设计')
    expect(AGENT_LABELS['novel-outline']).toBe('小说大纲')
    expect(AGENT_LABELS['novel-writer']).toBe('小说正文')
    expect(AGENT_LABELS['novel-research']).toBe('小说研究')
    expect(AGENT_LABELS['novel-publish']).toBe('小说发版与封面')
    expect(AGENT_LABELS['screenplay-general']).toBe('剧本通用代理')
    expect(AGENT_LABELS['screenplay-setting']).toBe('剧本设定')
    expect(AGENT_LABELS['screenplay-character']).toBe('剧本角色设计')
    expect(AGENT_LABELS['screenplay-assets']).toBe('视觉资产')
    expect(AGENT_LABELS['screenplay-outline']).toBe('剧本大纲')
    expect(AGENT_LABELS['screenplay-writer']).toBe('剧本正文')
    expect(AGENT_LABELS['screenplay-research']).toBe('剧本研究')
    expect(AGENT_LABELS['screenplay-publish']).toBe('剧本发版与封面')
    expect(AGENT_LABELS.global).toBe('全局助手')
  })

  it('小说代理统一以小说开头、剧本代理统一以剧本开头，成对后缀一致', () => {
    const pairs: Array<[AgentId, AgentId]> = [
      ['novel-general', 'screenplay-general'],
      ['novel-worldview', 'screenplay-setting'],
      ['novel-character', 'screenplay-character'],
      ['novel-outline', 'screenplay-outline'],
      ['novel-writer', 'screenplay-writer'],
      ['novel-research', 'screenplay-research'],
      ['novel-publish', 'screenplay-publish'],
    ]
    for (const [novelId, screenplayId] of pairs) {
      expect(AGENT_LABELS[novelId].startsWith('小说')).toBe(true)
      expect(AGENT_LABELS[screenplayId].startsWith('剧本')).toBe(true)
      expect(AGENT_LABELS[novelId].slice(2)).toBe(AGENT_LABELS[screenplayId].slice(2))
    }
    // 视觉资产是剧本领域独有代理（小说领域无对应视觉设定代理）
    expect(AGENT_LABELS['screenplay-assets']).toBe('视觉资产')
  })
})


// ============================================================
// AgentErrorCode
// ============================================================

describe('AgentErrorCode', () => {
  // 错误码集合在 src 无运行时常量，此处做类型层面双向校验：
  // 数组注解保证每个字面量都是合法成员；Record 字面量必须穷举全部成员
  // （缺失或多余键都会编译报错）。双份字面量互为镜像（合并为单一来源会
  // 丢失 Record 穷举的编译期守卫），仅防护本测试文件自身编辑漂移。
  const allCodes: AgentErrorCode[] = [
    'EAGENT_PERM',
    'EAGENT_MODEL',
    'EAGENT_AUTH',
    'EAGENT_TIMEOUT',
    'EAGENT_PATH',
    'EAGENT_SESSION',
    'EAGENT_CONFIG',
    'EAGENT_ABORT',
    'EAGENT_NO_KEY',
    'EAGENT_BUDGET',
  ]
  const allMembers: Record<AgentErrorCode, true> = {
    EAGENT_PERM: true,
    EAGENT_MODEL: true,
    EAGENT_AUTH: true,
    EAGENT_TIMEOUT: true,
    EAGENT_PATH: true,
    EAGENT_SESSION: true,
    EAGENT_CONFIG: true,
    EAGENT_ABORT: true,
    EAGENT_NO_KEY: true,
    EAGENT_BUDGET: true,
  }

  it('错误码枚举与联合类型成员双向一致', () => {
    expect(Object.keys(allMembers).sort()).toEqual([...allCodes].sort())
  })
})

// ============================================================
// 接口结构符合性
// ============================================================

describe('AgentMeta', () => {
  it('auto 触发', () => {
    const meta: AgentMeta = {
      agentId: 'novel-worldview',
      label: '小说设定代理',
      directory: '设计/世界观',
      trigger: 'auto',
      kind: 'builtin',
      domain: 'novel',
    }
    expect(meta.trigger).toBe('auto')
  })

  it('manual 触发无绑定目录', () => {
    const meta: AgentMeta = {
      agentId: 'novel-writer',
      label: '写作代理',
      directory: null,
      trigger: 'manual',
      kind: 'builtin',
      domain: 'novel',
    }
    expect(meta.directory).toBeNull()
    expect(meta.trigger).toBe('manual')
  })
})

describe('AgentError', () => {
  it('基本错误', () => {
    const err: AgentError = {
      code: 'EAGENT_TIMEOUT',
      message: '请求超时',
    }
    expect(err.code).toBe('EAGENT_TIMEOUT')
  })

  it('含 details', () => {
    const err: AgentError = {
      code: 'EAGENT_PERM',
      message: '权限不足',
      details: {
        path: '/正文/ch01.txt',
        agentId: 'novel-writer',
        tool: 'write',
      },
    }
    expect(err.details!.path).toBe('/正文/ch01.txt')
    expect(err.details!.agentId).toBe('novel-writer')
  })
})

describe('AgentChatRequest', () => {
  it('最小请求', () => {
    const req: AgentChatRequest = {
      agentId: 'novel-writer',
      text: '写一章',
    }
    expect(req.agentId).toBe('novel-writer')
  })

  it('完整请求含选区', () => {
    const req: AgentChatRequest = {
      agentId: 'novel-writer',
      text: '改写这段',
      sessionId: 'sess-001',
      selectionId: 'selection-001',
      selectedText: '原文内容',
      actionType: 'rewrite',
      sourcePath: '/正文/ch01.txt',
      selectionRange: { startLine: 1, endLine: 10 },
    }
    expect(req.sessionId).toBe('sess-001')
    expect(req.selectionId).toBe('selection-001')
    expect(req.selectionRange!.startLine).toBe(1)
  })
})

describe('AgentTurnResponse（可判别联合：主进程声明本轮实际做了什么）', () => {
  it('普通对话形态', () => {
    const resp: AgentTurnResponse = { kind: 'chat', taskId: 'task-001', accepted: true }
    expect(resp.accepted).toBe(true)
    expect(resp.kind).toBe('chat')
  })

  it('待送达形态带投递方式（插话/排队）', () => {
    const steer: AgentTurnResponse = { kind: 'chat', taskId: 'pending-001', accepted: true, pending: 'steer' }
    if (steer.kind !== 'chat') throw new Error('形态收窄失败')
    expect(steer.pending).toBe('steer')
    const queue: AgentTurnResponse = { kind: 'chat', taskId: 'pending-002', accepted: true, pending: 'queue' }
    if (queue.kind !== 'chat') throw new Error('形态收窄失败')
    expect(queue.pending).toBe('queue')
  })
})

describe('AgentSwitchRequest', () => {
  it('切换代理', () => {
    const req: AgentSwitchRequest = { agentId: 'novel-character' }
    expect(req.agentId).toBe('novel-character')
  })
})

describe('AgentSwitchResponse', () => {
  it('切换成功', () => {
    const resp: AgentSwitchResponse = {
      agentId: 'novel-character',
      switched: true,
    }
    expect(resp.switched).toBe(true)
  })

  it('切换失败只含唯一可恢复原因 task_running（校验类拒绝在校验阶段抛错）', () => {
    const resp: AgentSwitchResponse = {
      agentId: 'novel-writer',
      switched: false,
      reason: 'task_running',
    }
    expect(resp.reason).toBe('task_running')
  })
})

describe('AgentNewSessionRequest', () => {
  it('指定代理新建会话', () => {
    const req: AgentNewSessionRequest = { agentId: 'novel-writer' }
    expect(req.agentId).toBe('novel-writer')
  })

  it('不指定代理', () => {
    const req: AgentNewSessionRequest = {}
    expect(req.agentId).toBeUndefined()
  })
})

describe('AgentNewSessionResponse', () => {
  it('新建成功', () => {
    const resp: AgentNewSessionResponse = {
      agentId: 'novel-writer',
      rotated: true,
    }
    expect(resp.rotated).toBe(true)
  })

  it('任务在途拒绝轮换', () => {
    const resp: AgentNewSessionResponse = {
      agentId: null,
      rotated: false,
      reason: 'task_running',
    }
    expect(resp.agentId).toBeNull()
  })
})

describe('AgentAbortRequest', () => {
  it('指定 taskId', () => {
    const req: AgentAbortRequest = { taskId: 'task-001' }
    expect(req.taskId).toBe('task-001')
  })

  it('不指定 taskId', () => {
    const req: AgentAbortRequest = {}
    expect(req.taskId).toBeUndefined()
  })
})

describe('AgentAbortResponse', () => {
  it('成功中止', () => {
    const resp: AgentAbortResponse = {
      aborted: true,
      taskIds: ['task-001'],
    }
    expect(resp.aborted).toBe(true)
    expect(resp.taskIds).toHaveLength(1)
  })

  it('无任务可中止', () => {
    const resp: AgentAbortResponse = {
      aborted: false,
      taskIds: [],
    }
    expect(resp.aborted).toBe(false)
  })
})

describe('AgentClearSessionRequest', () => {
  it('按 sessionId 销毁', () => {
    const req: AgentClearSessionRequest = { sessionId: 'sess-001' }
    expect(req.sessionId).toBe('sess-001')
  })

  it('按 sessionIds 批量销毁', () => {
    const req: AgentClearSessionRequest = { sessionIds: ['sess-001', 'sess-002'] }
    expect(req.sessionIds).toHaveLength(2)
  })
})

describe('AgentClearSessionResponse', () => {
  it('已销毁', () => {
    const resp: AgentClearSessionResponse = { discarded: ['sess-001'] }
    expect(resp.discarded).toEqual(['sess-001'])
  })

  it('任务在途零销毁', () => {
    const resp: AgentClearSessionResponse = { discarded: [] }
    expect(resp.discarded).toEqual([])
  })
})

describe('ResolveByPathRequest', () => {
  it('按路径解析', () => {
    const req: ResolveByPathRequest = { path: '/正文/ch01.txt' }
    expect(req.path).toBe('/正文/ch01.txt')
  })
})

describe('ResolveByPathResponse', () => {
  it('匹配成功', () => {
    const resp: ResolveByPathResponse = {
      agentId: 'novel-writer',
      matchedPrefix: '/正文',
    }
    expect(resp.agentId).toBe('novel-writer')
  })

  it('匹配失败', () => {
    const resp: ResolveByPathResponse = {
      agentId: null,
      matchedPrefix: null,
    }
    expect(resp.agentId).toBeNull()
  })
})

describe('AgentListResponse', () => {
  it('代理列表', () => {
    const resp: AgentListResponse = {
      agents: [
        { agentId: 'novel-writer', label: '写作代理', directory: '/正文', trigger: 'manual', kind: 'builtin', domain: 'novel' },
        { agentId: 'my-helper', label: '自定义助手', directory: null, trigger: 'manual', kind: 'custom', domain: 'novel' },
      ],
    }
    expect(resp.agents).toHaveLength(2)
  })
})

// ============================================================
// 流式输出事件载荷
// ============================================================

describe('TextDeltaPayload', () => {
  it('文本增量', () => {
    const p: TextDeltaPayload = {
      taskId: 'task-001',
      delta: '新增文本',
      cumulativeOffset: 42,
    }
    expect(p.delta).toBe('新增文本')
    expect(p.cumulativeOffset).toBe(42)
  })
})

describe('ReasoningPayload', () => {
  it('只承载任务与增量（来源字段已随生产者删除）', () => {
    const p: ReasoningPayload = {
      taskId: 'task-001',
      delta: '思考',
    }
    expect(p.taskId).toBe('task-001')
    expect(p.delta).toBe('思考')
    expect(Object.keys(p).sort()).toEqual(['delta', 'taskId'])
  })
})

describe('DonePayload', () => {
  it('stop 完成', () => {
    const p: DonePayload = {
      taskId: 'task-001',
      finishReason: 'stop',
    }
    expect(p.finishReason).toBe('stop')
  })

  it('不带任何审阅载荷（写入直写，DONE 不再携带 diff）', () => {
    const p: DonePayload = {
      taskId: 'task-001',
      finishReason: 'stop',
    }
    expect(Object.keys(p).sort()).toEqual(['finishReason', 'taskId'])
  })

  it('aborted 完成', () => {
    const p: DonePayload = {
      taskId: 'task-001',
      finishReason: 'aborted',
    }
    expect(p.finishReason).toBe('aborted')
  })

  it('截断以 truncated 标记而非 finishReason=length', () => {
    const p: DonePayload = {
      taskId: 'task-001',
      finishReason: 'stop',
      truncated: true,
    }
    expect(p.truncated).toBe(true)
  })
})

describe('ToolEventPayload', () => {
  it('start 阶段', () => {
    const p: ToolEventPayload = {
      taskId: 'task-001',
      tool: 'read',
      phase: 'start',
      paramsSummary: 'file.txt',
    }
    expect(p.phase).toBe('start')
  })

  it('end 阶段含摘要（原始 input/output 从不过 IPC，类型不携带）', () => {
    const p: ToolEventPayload = {
      taskId: 'task-001',
      tool: 'write',
      phase: 'end',
      callId: 'call-001',
      paramsSummary: 'chapter-1.md',
      resultSummary: '写入成功',
      success: true,
    }
    expect(p.success).toBe(true)
    expect(p.paramsSummary).toBe('chapter-1.md')
  })
})


describe('AgentErrorPayload', () => {
  it('错误载荷', () => {
    const p: AgentErrorPayload = {
      taskId: 'task-001',
      error: {
        code: 'EAGENT_TIMEOUT',
        message: '超时',
        details: { agentId: 'novel-writer' },
      },
    }
    expect(p.error.code).toBe('EAGENT_TIMEOUT')
  })
})

describe('ContextUsagePayload', () => {
  it('仅携带 contextWindow 的最小载荷', () => {
    const p: ContextUsagePayload = {
      taskId: 'task-001',
      contextWindow: 65536,
    }
    expect(p.contextWindow).toBe(65536)
  })

  it('完整 token accounting 载荷', () => {
    const p: ContextUsagePayload = {
      taskId: 'task-001',
      provider: 'deepseek',
      model: 'deepseek-chat',
      contextWindow: 65536,
      inputTokens: 2000,
      outputTokens: 500,
      cacheReadTokens: 800,
      cacheWriteTokens: 200,
      reasoningTokens: 100,
    }
    expect(p.inputTokens).toBe(2000)
    expect(p.reasoningTokens).toBe(100)
  })
})

describe('SubSessionEventPayload', () => {
  it('start 相位', () => {
    const p: SubSessionEventPayload = {
      taskId: 'task-001',
      subTaskId: 'sub-1',
      agentId: 'novel-writer',
      phase: 'start',
    }
    expect(p.phase).toBe('start')
  })

  it('tool 相位含调用 ID 与摘要', () => {
    const p: SubSessionEventPayload = {
      taskId: 'task-001',
      subTaskId: 'sub-1',
      agentId: 'novel-writer',
      phase: 'tool',
      tool: 'read',
      toolPhase: 'end',
      callId: 'call-1',
      paramsSummary: 'read 正文/ch01.txt',
      resultSummary: '成功',
      success: true,
    }
    expect(p.toolPhase).toBe('end')
    expect(p.success).toBe(true)
  })

  it('done 相位只带摘要（写入直写，不再回报提案路径）', () => {
    const p: SubSessionEventPayload = {
      taskId: 'task-001',
      subTaskId: 'sub-1',
      agentId: 'novel-writer',
      phase: 'done',
      summary: '已完成章节改写',
    }
    expect(p.summary).toBe('已完成章节改写')
    expect(Object.keys(p).sort()).toEqual(['agentId', 'phase', 'subTaskId', 'summary', 'taskId'])
  })

  it('error 相位含错误信息', () => {
    const p: SubSessionEventPayload = {
      taskId: 'task-001',
      subTaskId: 'sub-1',
      agentId: 'novel-writer',
      phase: 'error',
      error: '执行超时',
    }
    expect(p.error).toBe('执行超时')
  })
})
