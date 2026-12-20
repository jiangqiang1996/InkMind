// 工作流图纯函数真源：解析/校验/配对/追加删除/视口归一
import { describe, it, expect, afterEach } from 'vitest'
import { C, setAppConstants } from '../../../src/shared/app-config.js'
import {
  appendPromptPair,
  isConditionalEdge,
  isWorkflowNodeId,
  newWorkflowUid,
  normalizeWorkflowGraph,
  normalizeWorkflowPoint,
  normalizeWorkflowViewport,
  pairedReviewNode,
  parseWorkflowGraph,
  removePromptPair,
  reviewOutgoingEdge,
  reviewedPromptNode,
  starterWorkflowGraph,
  validateWorkflowGraph,
} from '../../../src/shared/workflow/graph.js'
import type { WorkflowGraph, WorkflowPromptNode, WorkflowReviewNode } from '../../../src/shared/types/workflow.js'

const original = structuredClone(C())

afterEach(() => {
  setAppConstants(original)
})

function prompt(id: string, extra: Partial<WorkflowPromptNode> = {}): WorkflowPromptNode {
  return {
    id,
    kind: 'prompt',
    title: `执行 ${id}`,
    position: { x: 10, y: 20 },
    instruction: '完成目标',
    agentId: 'writer',
    outputMode: 'readonly',
    writes: [],
    ...extra,
  }
}

function review(id: string, extra: Partial<WorkflowReviewNode> = {}): WorkflowReviewNode {
  return {
    id,
    kind: 'review',
    title: `审查 ${id}`,
    position: { x: 300, y: 20 },
    criteria: '检查产物',
    agentId: 'general',
    ...extra,
  }
}

/** 单对执行+审查（可通过 pass 边验收成功） */
function simplePairGraph(): WorkflowGraph {
  return {
    entryNodeId: 'p-1',
    nodes: [prompt('p-1'), review('r-1')],
    edges: [{ id: 'e-1', from: 'p-1', to: 'r-1', when: 'always' }],
  }
}

/** 两对节点链条：p1 -> r1 ->(pass) p2 -> r2 */
function chainGraph(): WorkflowGraph {
  return {
    entryNodeId: 'p-1',
    nodes: [prompt('p-1'), review('r-1'), prompt('p-2'), review('r-2')],
    edges: [
      { id: 'e-1', from: 'p-1', to: 'r-1', when: 'always' },
      { id: 'e-2', from: 'r-1', to: 'p-2', when: 'pass' },
      { id: 'e-3', from: 'p-2', to: 'r-2', when: 'always' },
    ],
  }
}

describe('工作流图：基础工具', () => {
  it('newWorkflowUid / isWorkflowNodeId / point / viewport 归一', () => {
    expect(newWorkflowUid('p')).toMatch(/^p-[a-z0-9]{6,}$/)
    expect(newWorkflowUid('r')).toMatch(/^r-/)
    expect(newWorkflowUid('e')).toMatch(/^e-/)
    expect(isWorkflowNodeId('p-abc_123')).toBe(true)
    expect(isWorkflowNodeId('')).toBe(false)
    expect(isWorkflowNodeId('含空格 id')).toBe(false)
    expect(isWorkflowNodeId(123)).toBe(false)
    expect(normalizeWorkflowPoint({ x: 1, y: 2 })).toEqual({ x: 1, y: 2 })
    expect(normalizeWorkflowPoint({ x: Infinity, y: 0 })).toBeNull()
    expect(normalizeWorkflowPoint({ x: 1 })).toBeNull()
    expect(normalizeWorkflowPoint(null)).toBeNull()
    expect(normalizeWorkflowViewport({ x: 1, y: 2, zoom: 0.5 })).toEqual({ x: 1, y: 2, zoom: 0.5 })
    expect(normalizeWorkflowViewport({ x: 1, y: 2, zoom: 0 })).toBeNull()
    expect(normalizeWorkflowViewport({ x: 1, y: 2, zoom: -1 })).toBeNull()
    expect(normalizeWorkflowViewport({ x: 1, y: 2, zoom: '1' })).toBeNull()
    expect(isConditionalEdge('always')).toBe(false)
    expect(isConditionalEdge('pass')).toBe(true)
    expect(isConditionalEdge('fail')).toBe(true)
  })
})

describe('starterWorkflowGraph 与配对辅助', () => {
  it('初始图为一个执行节点 + 配套审查节点 + 未通过回环', () => {
    const graph = starterWorkflowGraph()
    expect(validateWorkflowGraph(graph)).toEqual([])
    const prompts = graph.nodes.filter(node => node.kind === 'prompt')
    const reviews = graph.nodes.filter(node => node.kind === 'review')
    expect(prompts).toHaveLength(1)
    expect(reviews).toHaveLength(1)
    expect(graph.entryNodeId).toBe(prompts[0]!.id)
    expect(pairedReviewNode(graph, prompts[0]!.id)?.id).toBe(reviews[0]!.id)
    expect(reviewedPromptNode(graph, reviews[0]!.id)?.id).toBe(prompts[0]!.id)
    expect(reviewOutgoingEdge(graph, reviews[0]!.id, 'fail')?.to).toBe(prompts[0]!.id)
    expect(reviewOutgoingEdge(graph, reviews[0]!.id, 'pass')).toBeUndefined()
    expect(prompts[0]).toMatchObject({ outputMode: 'readonly', writes: [], agentId: C().workflow.defaultAgentId })
    expect(reviews[0]).toMatchObject({ agentId: C().workflow.defaultReviewerAgentId })
  })

  it('appendPromptPair 自动接在尾部审查节点的通过边上并设标题', () => {
    const graph = starterWorkflowGraph()
    const tailReview = graph.nodes.find(node => node.kind === 'review')!.id
    const appended = appendPromptPair(graph, {
      title: '执行节点 2',
      instruction: '继续推进',
      agentId: 'writer',
      criteria: '继续审查',
      reviewerAgentId: 'general',
      position: { x: 600, y: 40 },
      tailReviewId: tailReview,
    })
    expect(appended.graph.nodes).toHaveLength(4)
    expect(appended.graph.edges.some(edge => edge.from === tailReview && edge.to === appended.promptId && edge.when === 'pass')).toBe(true)
    expect(appended.graph.nodes.find(node => node.id === appended.reviewId)).toMatchObject({
      title: '执行节点 2 · 审查',
      position: { x: 980, y: 40 },
    })
    expect(validateWorkflowGraph(appended.graph)).toEqual([])
    // 选中已有通过边的审查节点：新节点插入其后，原后继不被孤立
    const second = appendPromptPair(appended.graph, {
      title: '执行节点 3', instruction: '三', agentId: 'writer', criteria: '三审',
      position: { x: 1200, y: 200 }, tailReviewId: tailReview,
    })
    const passEdgesFromTail = second.graph.edges.filter(edge => edge.from === tailReview && edge.when === 'pass')
    expect(passEdgesFromTail).toHaveLength(1)
    expect(passEdgesFromTail[0]!.to).toBe(second.promptId)
    expect(second.graph.edges).toContainEqual(expect.objectContaining({
      from: second.reviewId, to: appended.promptId, when: 'pass',
    }))
    expect(validateWorkflowGraph(second.graph)).toEqual([])
  })

  it('appendPromptPair 对空入口图设置入口；无审查代理时不写 agentId', () => {
    const empty: WorkflowGraph = { entryNodeId: '', nodes: [], edges: [] }
    const appended = appendPromptPair(empty, {
      title: '首节点', instruction: '做', agentId: 'writer', criteria: '审', position: { x: 0, y: 0 },
    })
    expect(appended.graph.entryNodeId).toBe(appended.promptId)
    const createdReview = appended.graph.nodes.find(node => node.id === appended.reviewId)!
    expect('agentId' in createdReview).toBe(false)
  })

  it('removePromptPair 删除一对节点和相连连边，并在入口被删时改选剩余执行节点', () => {
    const graph = chainGraph()
    const removed = removePromptPair(graph, 'p-1')
    expect(removed.nodes.map(node => node.id)).toEqual(['p-2', 'r-2'])
    expect(removed.edges.map(edge => edge.id)).toEqual(['e-3'])
    expect(removed.entryNodeId).toBe('p-2')
    const all = removePromptPair(
      { entryNodeId: 'p-1', nodes: [prompt('p-1'), review('r-1')], edges: [{ id: 'e-1', from: 'p-1', to: 'r-1', when: 'always' }] },
      'p-1',
    )
    expect(all.nodes).toEqual([])
    expect(all.edges).toEqual([])
    expect(all.entryNodeId).toBe('')
    // 删除链中间一对：上游条件边改接原通过后继，图保持可达可运行
    const middle = chainGraph()
    middle.nodes.push(prompt('p-3'), review('r-3'))
    middle.edges.push(
      { id: 'e-4', from: 'r-2', to: 'p-3', when: 'pass' },
      { id: 'e-5', from: 'p-3', to: 'r-3', when: 'always' },
    )
    const stitched = removePromptPair(middle, 'p-2')
    expect(stitched.nodes.map(node => node.id)).toEqual(['p-1', 'r-1', 'p-3', 'r-3'])
    expect(stitched.edges).toContainEqual({ id: 'e-2', from: 'r-1', to: 'p-3', when: 'pass' })
    expect(validateWorkflowGraph(stitched)).toEqual([])
  })
})

describe('parseWorkflowGraph：形态校验', () => {
  it('合法图原样归一（去标题/指令首尾空白、writes 去重）', () => {
    const raw = {
      entryNodeId: 'p-1',
      nodes: [
        { ...prompt('p-1', { title: '  写作  ', instruction: '  写一章  ', outputMode: 'write', writes: ['正文/1.txt', '正文\\1.txt'] }), extra: true },
        review('r-1', { criteria: '  检查  ' }),
      ],
      edges: [{ id: 'e-1', from: 'p-1', to: 'r-1', when: 'always' }],
    }
    const parsed = parseWorkflowGraph(raw)
    expect(parsed.errors).toEqual([])
    expect(parsed.graph?.nodes[0]).toMatchObject({ title: '写作', instruction: '写一章', writes: ['正文/1.txt'] })
    expect(parsed.graph?.nodes[1]).toMatchObject({ criteria: '检查' })
    expect('extra' in (parsed.graph!.nodes[0] as unknown as Record<string, unknown>)).toBe(false)
  })

  it('合法 maxVisits（边界 1 与上限）被解析并保留在执行节点上', () => {
    for (const maxVisits of [1, C().workflow.maxVisitsLimit]) {
      const parsed = parseWorkflowGraph({
        entryNodeId: 'p-1',
        nodes: [prompt('p-1', { maxVisits }), review('r-1')],
        edges: [{ id: 'e-1', from: 'p-1', to: 'r-1', when: 'always' }],
      })
      expect(parsed.errors).toEqual([])
      expect(parsed.graph?.nodes[0]).toMatchObject({ maxVisits })
      expect(parsed.graph?.nodes[0]).toHaveProperty('maxVisits', maxVisits)
    }
  })

  it('非对象/缺数组/空图/超过上限均报错且不返回图', () => {
    expect(parseWorkflowGraph(null)).toEqual({ graph: null, errors: ['工作流图结构无效'] })
    expect(parseWorkflowGraph({ nodes: 'x', edges: 'y' }).errors).toEqual(expect.arrayContaining(['节点列表无效', '连边列表无效']))
    expect(parseWorkflowGraph({ nodes: [], edges: [], entryNodeId: '' }).errors).toContain('工作流至少需要一个执行节点')
    const many: unknown[] = []
    const nodesMax = C().workflow.nodesMaxLength
    for (let i = 0; i < nodesMax + 1; i += 1) many.push(prompt(`p-${i}`))
    expect(parseWorkflowGraph({ entryNodeId: 'p-0', nodes: many, edges: [] }).errors).toContain(`节点数量不能超过 ${nodesMax}`)
    const edges = Array.from({ length: C().workflow.edgesMaxLength + 1 }, (_, i) => ({ id: `e-${i}`, from: 'p-1', to: 'r-1', when: 'always' }))
    expect(parseWorkflowGraph({ entryNodeId: 'p-1', nodes: [prompt('p-1')], edges }).errors).toContain(`连边数量不能超过 ${C().workflow.edgesMaxLength}`)
  })

  it('节点字段错误聚合：无效节点/重复 ID/标题/坐标/执行字段/写入路径/只读声明/访问上限/未知形态', () => {
    const parsed = parseWorkflowGraph({
      entryNodeId: 'p-1',
      nodes: [
        'bad',
        { id: 'bad id', kind: 'prompt' },
        prompt('p-1'),
        prompt('p-1'),
        prompt('p-2', { title: '   ' }),
        prompt('p-3', { position: { x: NaN, y: 0 } }),
        prompt('p-4', { instruction: ' ' }),
        prompt('p-5', { agentId: '' }),
        { id: 'p-6', kind: 'prompt', title: 'x', position: { x: 0, y: 0 }, instruction: 'i', agentId: 'writer', outputMode: 'bad' },
        prompt('p-7', { outputMode: 'write', writes: [] }),
        prompt('p-8', { outputMode: 'write', writes: ['../escape.txt'] }),
        prompt('p-9', { outputMode: 'write', writes: ['.inkmind/x.json'] }),
        prompt('p-10', { outputMode: 'readonly', writes: ['正文/a.txt'] }),
        prompt('p-11', { maxVisits: 0 }),
        prompt('p-12', { maxVisits: C().workflow.maxVisitsLimit + 1 }),
        prompt('p-13', { maxVisits: 1.5 }),
        review('r-1', { criteria: '' }),
        review('r-2', { agentId: 'bad agent' }),
        { id: 'x-1', kind: 'unknown', title: 'x', position: { x: 0, y: 0 } },
      ],
      edges: [],
    })
    const joined = parsed.errors.join('\n')
    expect(parsed.graph).toBeNull()
    for (const expected of [
      '节点[1]结构无效', '节点[2] ID 无效', '节点 ID 重复：p-1', '节点[5]名称无效', '节点[6]坐标无效',
      '节点[7]指令无效', '节点[8]执行代理无效', '节点[9]输出模式无效', '节点[10]产出文件路径无效',
      '节点[11]产出文件路径无效', '节点[12]产出文件路径无效', '节点[13]只读节点不得声明产出文件',
      '节点[14]访问次数上限无效', '节点[15]访问次数上限无效', '节点[16]访问次数上限无效',
      '节点[17]审查标准无效', '节点[18]审查代理无效', '节点[19]形态无效',
    ]) {
      expect(joined, expected).toContain(expected)
    }
  })

  it('写入路径按 POSIX 归一，反斜杠/大小写变体的配置目录仍被拒绝', () => {
    const node = prompt('p-1', { outputMode: 'write', writes: ['.inkmind\\x.json', '.INKMIND/y.json'] })
    const parsed = parseWorkflowGraph({
      entryNodeId: 'p-1', nodes: [node, review('r-1')], edges: [{ id: 'e-1', from: 'p-1', to: 'r-1', when: 'always' }],
    })
    expect(parsed.graph).toBeNull()
    expect(parsed.errors.join('\n')).toContain('.inkmind\\x.json')
    expect(parsed.errors.join('\n')).toContain('.INKMIND/y.json')
  })

  it('连边与入口校验：重复/未知端点/条件无效/入口不存在', () => {
    const parsed = parseWorkflowGraph({
      entryNodeId: 'p-missing',
      nodes: [prompt('p-1'), review('r-1')],
      edges: [
        'bad',
        { id: 'bad id', from: 'p-1', to: 'r-1', when: 'always' },
        { id: 'e-1', from: 'p-1', to: 'nope', when: 'always' },
        { id: 'e-1', from: 'p-1', to: 'r-1', when: 'always' },
        { id: 'e-1', from: 'p-1', to: 'r-1', when: 'always' },
        { id: 'e-2', from: 'p-1', to: 'r-1', when: 'sometimes' },
      ],
    })
    const joined = parsed.errors.join('\n')
    expect(joined).toContain('连边[1]结构无效')
    expect(joined).toContain('连边[2] ID 无效或重复')
    expect(joined).toContain('连边[3]指向不存在的节点')
    expect(joined).toContain('连边[5] ID 无效或重复')
    expect(joined).toContain('连边[6]条件无效')
    expect(joined).toContain('入口节点无效')
  })
})

describe('validateWorkflowGraph：配对 / 连边规则 / 可达性 / 终点', () => {
  it('合法链与合法回环均通过', () => {
    expect(validateWorkflowGraph(simplePairGraph())).toEqual([])
    expect(validateWorkflowGraph(chainGraph())).toEqual([])
    const rollback: WorkflowGraph = {
      entryNodeId: 'p-1',
      nodes: [prompt('p-1'), review('r-1'), prompt('p-2'), review('r-2')],
      edges: [
        { id: 'e-1', from: 'p-1', to: 'r-1', when: 'always' },
        { id: 'e-2', from: 'r-1', to: 'p-2', when: 'pass' },
        { id: 'e-3', from: 'p-2', to: 'r-2', when: 'always' },
        { id: 'e-4', from: 'r-2', to: 'p-1', when: 'fail' },
      ],
    }
    expect(validateWorkflowGraph(rollback)).toEqual([])
  })

  it('入口必须存在且为执行节点；无节点报错；未知代理/自定义代理形态判定', () => {
    expect(validateWorkflowGraph({ entryNodeId: 'p-1', nodes: [], edges: [] })).toContain('工作流至少需要一个执行节点')
    expect(validateWorkflowGraph(simplePairGraph()).length).toBe(0)
    const reviewEntry = simplePairGraph()
    reviewEntry.entryNodeId = 'r-1'
    expect(validateWorkflowGraph(reviewEntry)).toContain('入口节点必须是执行节点')
    const armed = simplePairGraph()
    armed.nodes[0] = prompt('p-1', { agentId: '1bad' })
    expect(validateWorkflowGraph(armed).join('\n')).toContain('的代理无效：1bad')
    const custom = simplePairGraph()
    custom.nodes[0] = prompt('p-1', { agentId: 'my-custom' })
    expect(validateWorkflowGraph(custom)).toEqual([])
  })

  it('执行节点只能且必须有一条无条件边连向审查节点', () => {
    const graph = simplePairGraph()
    graph.edges = [{ id: 'e-1', from: 'p-1', to: 'r-1', when: 'pass' }]
    expect(validateWorkflowGraph(graph).join('\n')).toContain('执行节点「执行 p-1」只能以无条件边连到审查节点')
    const missing = simplePairGraph()
    missing.edges = []
    expect(validateWorkflowGraph(missing).join('\n')).toContain('必须且只能连接一个审查节点')
    const duplicate = simplePairGraph()
    duplicate.nodes.push(review('r-2'))
    duplicate.edges.push({ id: 'e-2', from: 'p-1', to: 'r-2', when: 'always' })
    expect(validateWorkflowGraph(duplicate).join('\n')).toContain('必须且只能连接一个审查节点')
  })

  it('审查节点只能接收唯一执行节点的无条件入边，且只能发出通过/未通过边到执行节点', () => {
    const wrongIncoming = simplePairGraph()
    wrongIncoming.edges = [{ id: 'e-1', from: 'p-1', to: 'r-1', when: 'pass' }]
    expect(validateWorkflowGraph(wrongIncoming).join('\n')).toContain('审查节点「审查 r-1」必须只接收配套执行节点的无条件边')

    const twoIncoming = simplePairGraph()
    twoIncoming.nodes.push(review('r-2'))
    twoIncoming.edges = [
      { id: 'e-1', from: 'p-1', to: 'r-1', when: 'always' },
      { id: 'e-2', from: 'r-1', to: 'r-1', when: 'pass' },
      { id: 'e-3', from: 'p-1', to: 'r-2', when: 'always' },
    ]
    expect(validateWorkflowGraph(twoIncoming).join('\n')).toContain('审查节点「审查 r-1」必须且只能审查一个执行节点')

    const wrongOutgoing = simplePairGraph()
    wrongOutgoing.edges = [
      { id: 'e-1', from: 'p-1', to: 'r-1', when: 'always' },
      { id: 'e-2', from: 'r-1', to: 'p-1', when: 'always' },
    ]
    expect(validateWorkflowGraph(wrongOutgoing).join('\n')).toContain('只能使用通过/未通过条件边')

    const toReview = simplePairGraph()
    toReview.nodes.push(review('r-2'))
    toReview.edges = [
      { id: 'e-1', from: 'p-1', to: 'r-1', when: 'always' },
      { id: 'e-2', from: 'r-1', to: 'r-2', when: 'pass' },
      { id: 'e-3', from: 'p-1', to: 'r-2', when: 'always' },
    ]
    expect(validateWorkflowGraph(toReview).join('\n')).toContain('条件边只能指向执行节点')

    const twoPass = simplePairGraph()
    twoPass.nodes.push(prompt('p-2'), review('r-2'))
    twoPass.edges = [
      { id: 'e-1', from: 'p-1', to: 'r-1', when: 'always' },
      { id: 'e-2', from: 'p-2', to: 'r-2', when: 'always' },
      { id: 'e-3', from: 'r-1', to: 'p-2', when: 'pass' },
      { id: 'e-4', from: 'r-1', to: 'p-1', when: 'pass' },
    ]
    expect(validateWorkflowGraph(twoPass).join('\n')).toContain('最多只能有一条通过边')

    const twoFail = simplePairGraph()
    twoFail.edges = [
      { id: 'e-1', from: 'p-1', to: 'r-1', when: 'always' },
      { id: 'e-2', from: 'r-1', to: 'p-1', when: 'fail' },
      { id: 'e-3', from: 'r-1', to: 'p-1', when: 'fail' },
    ]
    expect(validateWorkflowGraph(twoFail).join('\n')).toContain('最多只能有一条未通过边')
  })

  it('执行节点只能由审查节点的条件边进入', () => {
    const graph: WorkflowGraph = {
      entryNodeId: 'p-1',
      nodes: [prompt('p-1'), review('r-1')],
      edges: [
        { id: 'e-1', from: 'p-1', to: 'r-1', when: 'always' },
        { id: 'e-2', from: 'p-1', to: 'p-1', when: 'pass' },
      ],
    }
    expect(validateWorkflowGraph(graph).join('\n')).toContain('只能由审查节点的通过/未通过边进入')
  })

  it('所有节点必须从入口可达；必须存在可达成功终点；纯通过环不算成功终点', () => {
    const unreachable = chainGraph()
    unreachable.nodes.push(prompt('p-9'), review('r-9'))
    unreachable.edges.push({ id: 'e-9', from: 'p-9', to: 'r-9', when: 'always' })
    expect(validateWorkflowGraph(unreachable).join('\n')).toContain('节点「执行 p-9」从入口不可达')

    const loopOnly: WorkflowGraph = {
      entryNodeId: 'p-1',
      nodes: [prompt('p-1'), review('r-1')],
      edges: [
        { id: 'e-1', from: 'p-1', to: 'r-1', when: 'always' },
        { id: 'e-2', from: 'r-1', to: 'p-1', when: 'pass' },
      ],
    }
    expect(validateWorkflowGraph(loopOnly).join('\n')).toContain('工作流没有可达的成功终点')
  })

  it('normalizeWorkflowGraph 返回图或抛首个错误', () => {
    expect(normalizeWorkflowGraph(simplePairGraph()).entryNodeId).toBe('p-1')
    expect(() => normalizeWorkflowGraph({ nodes: [], edges: [] })).toThrow('工作流至少需要一个执行节点')
  })
})
