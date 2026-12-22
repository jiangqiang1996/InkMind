/**
 * 工作流自由图模型纯函数单测（src/shared/workflow/graph.ts / templates.ts / presets.ts）。
 * 覆盖：节点/边解析校验、自由判断真假分支、循环体/完成出口、不限循环次数、模板与预设按领域隔离。
 */
import { describe, it, expect } from 'vitest'
import { C } from '../../../src/shared/app-config.js'
import {
  autoLayoutWorkflowGraph,
  cloneWorkflowNode,
  hasWorkflowItemPlaceholder,
  isConditionalEdge,
  isWorkflowNodeId,
  newWorkflowUid,
  nodeKindLabel,
  normalizeArtifactTemplatePath,
  normalizeWorkflowGraph,
  normalizeWorkflowPoint,
  normalizeWorkflowViewport,
  outgoingEdge,
  outgoingEdges,
  incomingEdges,
  parseWorkflowGraph,
  removeWorkflowEdges,
  removeWorkflowNodes,
  resolveWorkflowItemTemplate,
  starterWorkflowGraph,
  validateWorkflowGraph,
  workflowDefaultAgentId,
} from '../../../src/shared/workflow/graph.js'
import { WORKFLOW_TEMPLATES, buildWorkflowTemplateGraph, getWorkflowTemplate, listWorkflowTemplates } from '../../../src/shared/workflow/templates.js'
import {
  WORKFLOW_NODE_PRESETS,
  createWorkflowNodeFromPreset,
  getWorkflowNodePreset,
  listWorkflowNodePresets,
} from '../../../src/shared/workflow/presets.js'
import { WORKFLOW_ITEM_PLACEHOLDER, type WorkflowGraph, type WorkflowPromptNode } from '../../../src/shared/types/workflow.js'
import { normalizeWorkflowParameters, resolveWorkflowParameterValues, resolveWorkflowTemplateValues } from '../../../src/shared/workflow/parameters.js'
import { agentDomainOf } from '../../../src/shared/work-kind.js'

const prompt = (overrides: Partial<WorkflowPromptNode> = {}): WorkflowPromptNode => ({
  id: 'p-1',
  kind: 'prompt',
  title: '执行节点',
  position: { x: 10, y: 20 },
  instruction: '完成任务',
  agentId: 'novel-general',
  outputMode: 'readonly',
  writes: [],
  ...overrides,
})

function graph(partial: Partial<WorkflowGraph> = {}): WorkflowGraph {
  return {
    entryNodeId: 'p-1',
    nodes: [prompt()],
    edges: [],
    ...partial,
  }
}

describe('基础构造与工具函数', () => {
  it('UID / 节点 ID / 坐标 / 视口 / 模板替换', () => {
    expect(newWorkflowUid('p')).toMatch(/^p-[a-z0-9]+$/)
    expect(isWorkflowNodeId('p-abc_1')).toBe(true)
    expect(isWorkflowNodeId('')).toBe(false)
    expect(isWorkflowNodeId('bad id')).toBe(false)
    expect(normalizeWorkflowPoint({ x: 1, y: -2 })).toEqual({ x: 1, y: -2 })
    expect(normalizeWorkflowPoint({ x: 1, y: Number.NaN })).toBeNull()
    expect(normalizeWorkflowPoint(null)).toBeNull()
    expect(normalizeWorkflowViewport({ x: 0, y: 0, zoom: 1 })).toEqual({ x: 0, y: 0, zoom: 1 })
    expect(normalizeWorkflowViewport({ x: 0, y: 0, zoom: 0 })).toBeNull()
    expect(normalizeWorkflowViewport({ x: 0, y: 0, zoom: -1 })).toBeNull()
    expect(normalizeWorkflowViewport('x')).toBeNull()
    expect(hasWorkflowItemPlaceholder(`a${WORKFLOW_ITEM_PLACEHOLDER}b`)).toBe(true)
    expect(hasWorkflowItemPlaceholder('plain')).toBe(false)
    expect(resolveWorkflowItemTemplate('写 {{item}} 与 {{item}} $&', '$&')).toBe('写 $& 与 $& $&')
    expect(isConditionalEdge('pass')).toBe(true)
    expect(isConditionalEdge('fail')).toBe(true)
    expect(isConditionalEdge('always')).toBe(false)
    expect(nodeKindLabel('prompt')).toBe('执行')
    expect(nodeKindLabel('decision')).toBe('判断')
    expect(nodeKindLabel('loop')).toBe('循环')
    expect(workflowDefaultAgentId('novel')).toBe(C().agents.novelGeneralId)
    expect(workflowDefaultAgentId('screenplay')).toBe(C().agents.screenplayGeneralId)
  })

  it('写入路径模板校验：允许 {{item}}，拒绝越界/配置目录/过长/空', () => {
    expect(normalizeArtifactTemplatePath('正文/{{item}}.txt')).toEqual({ path: '正文/{{item}}.txt' })
    expect(normalizeArtifactTemplatePath('a\\b.md')).toEqual({ path: 'a/b.md' })
    // 目录级声明：以 / 结尾表示该目录下运行期才确定文件名（仍拒绝越界与配置目录）
    expect(normalizeArtifactTemplatePath('集纲/')).toEqual({ path: '集纲/' })
    expect(normalizeArtifactTemplatePath('集纲/{{item}}/')).toEqual({ path: '集纲/{{item}}/' })
    expect(normalizeArtifactTemplatePath('../escape/')).toMatchObject({ error: expect.any(String) })
    expect(normalizeArtifactTemplatePath('.inkmind/')).toMatchObject({ error: expect.any(String) })
    expect(normalizeArtifactTemplatePath('/')).toMatchObject({ error: expect.any(String) })
    expect(normalizeArtifactTemplatePath('')).toMatchObject({ error: expect.any(String) })
    expect(normalizeArtifactTemplatePath('a\0b')).toMatchObject({ error: expect.any(String) })
    expect(normalizeArtifactTemplatePath('../escape.md')).toMatchObject({ error: expect.any(String) })
    expect(normalizeArtifactTemplatePath('.inkmind/x.md')).toMatchObject({ error: expect.any(String) })
    expect(normalizeArtifactTemplatePath(`${'a'.repeat(C().workflow.pathMaxLength)}.md`)).toMatchObject({ error: '路径过长' })
  })
})

describe('parseWorkflowGraph / validateWorkflowGraph', () => {
  it('接受合法 prompt / decision(任意连边) / loop 图，允许判断真假回环且不限制访问次数', () => {
    const raw: WorkflowGraph = {
      entryNodeId: 'p-start',
      nodes: [
        prompt({ id: 'p-start', outputMode: 'write', writes: ['总纲/{{item}}.md', '总纲/{{item}}.md'] }),
        { id: 'l-1', kind: 'loop', title: '循环', position: { x: 0, y: 0 }, items: ['0001', '0002'] },
        { id: 'd-1', kind: 'decision', title: '判断', position: { x: 0, y: 0 }, instruction: '检查产出' },
        prompt({ id: 'p-2', title: '完成', outputMode: 'readonly' }),
      ],
      edges: [
        { id: 'e1', from: 'p-start', to: 'l-1', when: 'always' },
        { id: 'e2', from: 'l-1', to: 'd-1', when: 'always' },
        { id: 'e3', from: 'd-1', to: 'l-1', when: 'fail' },
        { id: 'e4', from: 'd-1', to: 'p-2', when: 'pass' },
      ],
    }
    const parsed = parseWorkflowGraph(raw)
    expect(parsed.errors).toEqual([])
    expect(parsed.graph?.nodes[0]).toMatchObject({ writes: ['总纲/{{item}}.md'] })
    expect(parsed.graph?.nodes[2]).toMatchObject({ kind: 'decision', instruction: '检查产出' })
    expect(parsed.graph?.edges).toHaveLength(4)
  })

  it('拒绝空/非对象图与节点/边形态错误并聚合错误', () => {
    expect(parseWorkflowGraph(null).errors).toEqual(['工作流图结构无效'])
    expect(parseWorkflowGraph({ nodes: [], edges: [] }).errors).toEqual(expect.arrayContaining(['工作流至少需要一个节点', '入口节点无效']))
    expect(parseWorkflowGraph({}).errors).toEqual(expect.arrayContaining(['节点列表无效', '连边列表无效']))
    const parsed = parseWorkflowGraph({
      entryNodeId: 'p-1',
      nodes: [
        null,
        { id: 'bad id', kind: 'prompt' },
        { id: 'p-1', kind: 'prompt', title: '', position: { x: 0, y: 0 } },
        { id: 'p-2', kind: 'prompt', title: 'T', position: { x: 0, y: 0 }, instruction: '', agentId: 'bad id', outputMode: 'write', writes: [] },
        { id: 'p-3', kind: 'prompt', title: 'T', position: { x: 0, y: 0 }, instruction: 'x', agentId: 'novel-general', outputMode: 'readonly', writes: ['a.md'] },
        { id: 'p-4', kind: 'prompt', title: 'T', position: { x: 0, y: 0 }, instruction: 'x', agentId: 'novel-general', outputMode: 'write', writes: ['../x.md'] },
        { id: 'p-5', kind: 'prompt', title: 'T', position: null, instruction: 'x', agentId: 'novel-general', outputMode: 'readonly' },
        { id: 'd-1', kind: 'decision', title: 'D', position: { x: 0, y: 0 }, instruction: '', agentId: 'bad id' },
        { id: 'd-2', kind: 'decision', title: 'D', position: { x: 0, y: 0 }, instruction: 'ok', agentId: null },
        { id: 'l-1', kind: 'loop', title: 'L', position: { x: 0, y: 0 }, items: [] },
        { id: 'l-2', kind: 'loop', title: 'L', position: { x: 0, y: 0 }, items: [1, 'ok', 'bad{{x}}', 'line\nbreak', 'a'.repeat(C().workflow.loopItemMaxLength + 1)] },
        { id: 'x-1', kind: 'other', title: 'X' },
      ],
      edges: [
        null,
        { id: 'bad id', from: 'p-1', to: 'p-2', when: 'always' },
        { id: 'e-ok', from: 'p-1', to: 'missing', when: 'always' },
        { id: 'e-bad-when', from: 'p-1', to: 'p-2', when: 'sometimes' },
        { id: 'e-bad-end', from: 1, to: 'p-2', when: 'always' },
      ],
    })
    expect(parsed.graph).toBeNull()
    expect(parsed.errors.length).toBeGreaterThan(10)
    expect(parsed.errors.join('\n')).toContain('指令无效')
    expect(parsed.errors.join('\n')).toContain('产出文件路径无效')
    expect(parsed.errors.join('\n')).toContain('只读节点不得声明产出文件')
  })

  it('节点/边数量上限与重复 ID 拒绝', () => {
    const tooMany = Array.from({ length: C().workflow.nodesMaxLength + 1 }, (_, i) => prompt({ id: `p-${i}` }))
    expect(parseWorkflowGraph({ entryNodeId: 'p-0', nodes: tooMany, edges: [] }).errors).toContain(`节点数量不能超过 ${C().workflow.nodesMaxLength}`)
    const dup = parseWorkflowGraph({ entryNodeId: 'p-1', nodes: [prompt(), prompt()], edges: [] })
    expect(dup.errors).toContain('节点 ID 重复：p-1')
    const dupEdge = parseWorkflowGraph({
      ...graph(),
      edges: [
        { id: 'e1', from: 'p-1', to: 'p-1', when: 'always' },
        { id: 'e1', from: 'p-1', to: 'p-1', when: 'always' },
      ],
    })
    expect(dupEdge.errors.join('\n')).toContain('ID 无效或重复')
  })

  it('结构规则：执行节点唯一无条件出边、判断节点无 always/分支唯一、循环节点必须一条循环体且无 fail', () => {
    const g = graph({
      nodes: [
        prompt(),
        prompt({ id: 'p-2' }),
        { id: 'd-1', kind: 'decision', title: '判断', position: { x: 0, y: 0 }, instruction: '判断' },
        { id: 'l-1', kind: 'loop', title: '循环', position: { x: 0, y: 0 }, items: ['1'] },
      ],
      edges: [
        { id: 'e1', from: 'p-1', to: 'p-2', when: 'always' },
        { id: 'e2', from: 'p-1', to: 'p-2', when: 'always' },
        { id: 'e3', from: 'p-1', to: 'p-2', when: 'pass' },
        { id: 'e4', from: 'p-2', to: 'p-1', when: 'always' },
        { id: 'e5', from: 'd-1', to: 'p-1', when: 'always' },
        { id: 'e6', from: 'd-1', to: 'p-1', when: 'pass' },
        { id: 'e7', from: 'd-1', to: 'p-2', when: 'pass' },
        { id: 'e8', from: 'd-1', to: 'p-1', when: 'fail' },
        { id: 'e9', from: 'd-1', to: 'p-2', when: 'fail' },
        { id: 'e10', from: 'l-1', to: 'p-1', when: 'fail' },
        { id: 'e11', from: 'l-1', to: 'p-1', when: 'pass' },
        { id: 'e12', from: 'l-1', to: 'p-2', when: 'pass' },
        { id: 'e13', from: 'p-2', to: 'p-2', when: 'always' },
      ],
    })
    const errors = validateWorkflowGraph(g).join('\n')
    expect(errors).toContain('最多只能有一条出边')
    expect(errors).toContain('出边必须是无条件边')
    expect(errors).toContain('不能使用无条件边')
    expect(errors).toContain('最多只能有一条真分支')
    expect(errors).toContain('最多只能有一条假分支')
    expect(errors).toContain('必须且只能连接一条循环体边')
    expect(errors).toContain('不能使用假分支边')
    expect(errors).toContain('最多只能有一条完成出口')
    expect(errors).toContain('不能连接到自身')
  })

  it('可达性/成功终点/入口/未知代理检查', () => {
    const unreachable = graph({
      nodes: [prompt(), prompt({ id: 'p-2' })],
      edges: [],
    })
    expect(validateWorkflowGraph(unreachable)).toContain('节点「执行节点」从入口不可达')
    const noExit = graph({
      nodes: [prompt(), { id: 'd-1', kind: 'decision', title: '判断', position: { x: 0, y: 0 }, instruction: '判断' }],
      edges: [{ id: 'e1', from: 'p-1', to: 'd-1', when: 'always' }, { id: 'e2', from: 'd-1', to: 'p-1', when: 'pass' }],
    })
    expect(validateWorkflowGraph(noExit).join('\n')).toContain('没有可达的成功终点')
    const badEntry = graph({ entryNodeId: 'missing' })
    expect(validateWorkflowGraph(badEntry)).toContain('入口节点无效')
    const badAgent = graph({ nodes: [prompt({ agentId: 'bad id!' })] })
    expect(validateWorkflowGraph(badAgent).join('\n')).toContain('代理无效')
    const badEdge = graph({ edges: [{ id: 'e1', from: 'missing', to: 'p-1', when: 'always' }] })
    expect(validateWorkflowGraph(badEdge)).toContain('连边指向不存在的节点')
    expect(validateWorkflowGraph(graph({ nodes: [] }))).toEqual(['工作流至少需要一个节点'])
  })

  it('normalizeWorkflowGraph 成功返回规范化图，失败抛首个错误', () => {
    expect(normalizeWorkflowGraph(graph()).entryNodeId).toBe('p-1')
    expect(() => normalizeWorkflowGraph(null)).toThrow('工作流图结构无效')
  })
})

describe('图操作与默认图', () => {
  it('starterWorkflowGraph 按领域选择默认代理且为无出边成功终点', () => {
    const novel = starterWorkflowGraph('novel')
    expect(novel.nodes[0]).toMatchObject({ kind: 'prompt', agentId: 'novel-general', outputMode: 'readonly' })
    expect(validateWorkflowGraph(novel)).toEqual([])
    const screenplay = starterWorkflowGraph('screenplay')
    expect(screenplay.nodes[0]).toMatchObject({ agentId: 'screenplay-general' })
  })

  it('outgoing/incoming/remove 节点与边', () => {
    const g: WorkflowGraph = {
      entryNodeId: 'p-1',
      nodes: [prompt(), prompt({ id: 'p-2' })],
      edges: [
        { id: 'e1', from: 'p-1', to: 'p-2', when: 'always' },
        { id: 'e2', from: 'p-2', to: 'p-1', when: 'always' },
      ],
    }
    expect(outgoingEdges(g, 'p-1').map(e => e.id)).toEqual(['e1'])
    expect(incomingEdges(g, 'p-1').map(e => e.id)).toEqual(['e2'])
    expect(outgoingEdge(g, 'p-1', 'always')?.id).toBe('e1')
    expect(outgoingEdge(g, 'p-1', 'pass')).toBeUndefined()
    const removedEdge = removeWorkflowEdges(g, ['e1'])
    expect(removedEdge.edges.map(e => e.id)).toEqual(['e2'])
    const removedNode = removeWorkflowNodes(g, ['p-1'])
    expect(removedNode.entryNodeId).toBe('p-2')
    expect(removedNode.edges).toEqual([])
    const empty = removeWorkflowNodes(graph(), ['p-1'])
    expect(empty.entryNodeId).toBe('')
  })

  it('cloneWorkflowNode 支持三类节点并生成新 ID/偏移', () => {
    const p = cloneWorkflowNode(prompt({ outputMode: 'write', writes: ['a.md'] }), { x: 5, y: 6 })
    expect(p.id).not.toBe('p-1')
    expect(p.position).toEqual({ x: 15, y: 26 })
    expect((p as WorkflowPromptNode).writes).toEqual(['a.md'])
    const d = cloneWorkflowNode({ id: 'd-1', kind: 'decision', title: 'D', position: { x: 0, y: 0 }, instruction: 'x', agentId: 'novel-general' })
    expect(d.kind).toBe('decision')
    expect(d.id).toMatch(/^d-/)
    const l = cloneWorkflowNode({ id: 'l-1', kind: 'loop', title: 'L', position: { x: 0, y: 0 }, items: ['a'] })
    expect(l.kind).toBe('loop')
    expect(l.id).toMatch(/^l-/)
    expect((l as { items: string[] }).items).toEqual(['a'])
  })

  it('autoLayout 按层深排布（循环完成出口额外一层）并安置不可达节点', () => {
    const g: WorkflowGraph = {
      entryNodeId: 'l-1',
      nodes: [
        { id: 'l-1', kind: 'loop', title: '循环', position: { x: 0, y: 0 }, items: ['a'] },
        prompt({ id: 'p-body', position: { x: 999, y: 999 } }),
        prompt({ id: 'p-exit' }),
        prompt({ id: 'p-orphan' }),
      ],
      edges: [
        { id: 'e1', from: 'l-1', to: 'p-body', when: 'always' },
        { id: 'e2', from: 'l-1', to: 'p-exit', when: 'pass' },
      ],
    }
    const laid = autoLayoutWorkflowGraph(g)
    const pos = Object.fromEntries(laid.nodes.map(n => [n.id, n.position]))
    expect(pos['l-1']).toEqual({ x: 80, y: 80 })
    expect(pos['p-body']!.x).toBe(400)
    expect(pos['p-exit']!.x).toBe(720)
    expect(pos['p-orphan']!.x).toBeGreaterThan(pos['p-exit']!.x)
  })
})

describe('模板与节点预设按领域隔离', () => {
  it('6 套模板均通过图校验、节点代理与项目领域一致、参数合法', () => {
    expect(WORKFLOW_TEMPLATES.map(t => t.id)).toEqual([
      'novel-short', 'novel-medium', 'novel-long', 'novel-polish', 'screenplay-full', 'screenplay-single',
    ])
    for (const template of WORKFLOW_TEMPLATES) {
      const built = buildWorkflowTemplateGraph(template)
      const parsed = parseWorkflowGraph(built)
      expect(parsed.errors, template.id).toEqual([])
      expect(parsed.graph, template.id).not.toBeNull()
      for (const node of built.nodes) {
        if (node.kind === 'loop') continue
        expect(node.agentId, `${template.id}/${node.id}`).toBeTruthy()
        expect(agentDomainOf(node.agentId!), `${template.id}/${node.id}`).toBe(template.projectKind)
      }
      expect(template.buildGraph().nodes.length).toBeGreaterThan(3)
      expect(template.parameters?.length ?? 0, template.id).toBeGreaterThan(0)
      expect(normalizeWorkflowParameters(template.parameters).errors, template.id).toEqual([])
    }
    expect(listWorkflowTemplates('novel').map(t => t.id)).toEqual(['novel-short', 'novel-medium', 'novel-long', 'novel-polish'])
    expect(listWorkflowTemplates('screenplay').map(t => t.id)).toEqual(['screenplay-full', 'screenplay-single'])
    expect(listWorkflowTemplates(null)).toHaveLength(6)
    expect(getWorkflowTemplate('novel-short')?.name).toContain('短篇')
    expect(getWorkflowTemplate('nope')).toBeUndefined()
  })

  it('模板参数：选题必填、占位符单遍解析且不级联展开', () => {
    const short = getWorkflowTemplate('novel-short')!
    const topic = short.parameters?.find(parameter => parameter.key === 'topic')
    expect(topic).toMatchObject({ label: '选题', required: true })
    const values = resolveWorkflowParameterValues(short.parameters, { topic: '雨夜剑客', style: '$& 风格' })
    expect(values).toMatchObject({ topic: '雨夜剑客', style: '$& 风格', audience: '' })
    expect(() => resolveWorkflowParameterValues(short.parameters, {})).toThrow('请填写必填参数：选题')
    expect(() => resolveWorkflowParameterValues(short.parameters, { topic: 'x', unknown: 'y' })).toThrow('未知运行参数：unknown')
    expect(resolveWorkflowTemplateValues('选题 {{topic}}，风格 {{style}}，未知 {{other}}', { topic: 'A', style: '{{topic}}' }))
      .toBe('选题 A，风格 {{topic}}，未知 {{other}}')
    expect(resolveWorkflowParameterValues(undefined, {})).toBeUndefined()
    expect(() => resolveWorkflowParameterValues(undefined, { topic: 'x' })).toThrow('该工作流没有定义运行参数')
  })

  it('模板包含循环节点与判断节点（双循环模板含章纲/正文循环）', () => {
    const medium = getWorkflowTemplate('novel-medium')!.buildGraph()
    expect(medium.nodes.filter(n => n.kind === 'loop')).toHaveLength(2)
    expect(medium.nodes.filter(n => n.kind === 'decision').length).toBeGreaterThanOrEqual(4)
    const long = getWorkflowTemplate('novel-long')!.buildGraph()
    expect(long.nodes.filter(n => n.kind === 'loop')).toHaveLength(2)
    const screenplay = getWorkflowTemplate('screenplay-full')!.buildGraph()
    expect(screenplay.nodes.filter(n => n.kind === 'loop')).toHaveLength(2)
    expect(screenplay.nodes.some(n => n.kind === 'prompt' && n.writes.includes('剧本/{{item}}.script'))).toBe(true)
  })

  it('剧本模板：设定 → 角色 → 总纲 → 集纲 → 剧本 → 连续性台账 → 独立视觉资产提取，逐集审查三项且失败只修本集兼容先生成', () => {
    const template = getWorkflowTemplate('screenplay-full')!
    const graph = template.buildGraph()
    const byId = new Map(graph.nodes.map(node => [node.id, node]))
    const edge = (from: string, to: string, when: string) => graph.edges.some(item => item.from === from && item.to === to && item.when === when)
    const promptNode = (id: string) => {
      const node = byId.get(id)
      expect(node?.kind, id).toBe('prompt')
      return node as Extract<typeof node, { kind: 'prompt' }>
    }
    const decisionNode = (id: string) => {
      const node = byId.get(id)
      expect(node?.kind, id).toBe('decision')
      return node as Extract<typeof node, { kind: 'decision' }>
    }

    // 主流程：设定 → 角色 → 总纲 → 集纲循环 → 剧本循环 → 连续性台账 → 独立视觉资产提取（后置下游）
    expect(graph.entryNodeId).toBe('p-setting')
    expect(edge('d-setting-judge', 'p-characters', 'pass')).toBe(true)
    expect(edge('d-characters-judge', 'p-outline', 'pass')).toBe(true)
    expect(edge('p-outline', 'd-outline-judge', 'always')).toBe(true)
    expect(edge('d-outline-judge', 'l-outline-loop', 'pass')).toBe(true)
    expect(edge('l-script-loop', 'p-continuity', 'pass')).toBe(true)
    expect(edge('d-continuity-judge', 'p-assets', 'pass')).toBe(true)
    expect(edge('p-assets', 'd-assets-judge', 'always')).toBe(true)
    expect(edge('d-assets-judge', 'p-assets', 'fail')).toBe(true)
    const assetsNode = promptNode('p-assets')
    expect(assetsNode.agentId).toBe('screenplay-assets')
    expect(assetsNode.writes).toEqual(['设计/视觉资产/00-资产索引.md'])
    expect(assetsNode.instruction).toContain('extract-visual-assets')
    expect(assetsNode.instruction).toContain('同一个具体元素')
    expect(assetsNode.instruction).toContain('禁止情绪、性格、主观评价')
    expect(assetsNode.instruction).toContain('场景只写实际入镜视角')

    // 每一集剧本写完 → 逐集剧本审查（只读）→ 判断；不通过回退到本集剧本，通过回集纲/剧本循环推进
    expect(edge('l-script-loop', 'p-script', 'always')).toBe(true)
    expect(edge('p-script', 'p-script-review', 'always')).toBe(true)
    expect(edge('p-script-review', 'd-script-judge', 'always')).toBe(true)
    expect(edge('d-script-judge', 'p-script', 'fail')).toBe(true)
    expect(edge('d-script-judge', 'l-script-loop', 'pass')).toBe(true)
    const review = promptNode('p-script-review')
    expect(review.outputMode).toBe('readonly')
    expect(review.writes).toEqual([])
    for (const term of ['总纲、集纲一致', '与前一集剧情连贯', '去 AI 味', '后生成的产物', '先生成', '不得反向修改上游']) {
      expect(review.instruction, `逐集剧本审查应含「${term}」`).toContain(term)
    }
    expect(review.instruction).toContain('任何审查不通过时先修改下游的本集剧本')
    expect(review.instruction).toContain('与设定冲突改剧本不改设定')
    expect(review.instruction).toContain('视觉设定是最终下游产物')

    // 生成节点不把视觉资产当输入；失败分支要求修改本集兼容先生成内容
    const script = promptNode('p-script')
    expect(script.instruction).toContain('不读取也不依赖视觉资产')
    expect(script.instruction).toContain('get_writing_params')
    expect(script.instruction).toContain('若从审查失败分支返回')
    expect(script.instruction).toContain('后生成的产物')
    expect(script.instruction).toContain('先生成的设定（背景、世界观、角色表）、总纲、集纲')
    expect(script.instruction).toContain('与设定冲突改剧本不改设定')
    expect(script.instruction).toContain('与前一集冲突改本集兼容前一集')
    expect(script.instruction).toContain('单场时长只展示不设门槛，字数与场数只统计')
    expect(script.instruction).toContain('AI 短剧正文')
    expect(script.instruction).toContain('不写分镜表')
    expect(script.instruction).toContain('必要性铁律')
    expect(script.instruction).toContain('对白按需带语气')
    expect(script.instruction).toContain('形容词')
    expect(script.instruction).toContain('副词')
    expect(script.instruction).toContain('单场落点')
    expect(script.instruction).toContain('神态与肢体行为')
    expect(script.instruction).toContain('造型按跨集去重')
    expect(script.instruction).toContain('全剧首次出场')
    expect(script.instruction).toContain('只写变化项')
    expect(review.instruction).toContain('重复声明了前集已交代且未变化的造型/声线')
    expect(review.instruction).toContain('跨集已声明且无变化的造型/声线未重复声明')
    expect(script.instruction).not.toContain('总纲、角色表、视觉资产')
    const outline = promptNode('p-outline')
    expect(outline.instruction).toContain('不作为总纲输入')
    expect(outline.instruction).not.toContain('角色表与视觉资产')

    const judge = decisionNode('d-script-judge')
    for (const term of ['总纲、集纲一致', '与前一集剧情连贯', '去 AI 味', '后生成的产物', '先生成的总纲、集纲', '不得要求反向修改上游']) {
      expect(judge.instruction, `逐集判断应含「${term}」`).toContain(term)
    }
    expect(judge.instruction).toContain('与设定冲突改剧本不改设定')
    expect(judge.instruction).toContain('与前一集冲突改本集兼容前一集')
    expect(judge.instruction).toContain('单集总时长落在项目设定区间')
    expect(judge.instruction).toContain('单场时长只估算展示、不设门槛')
    expect(judge.instruction).toContain('AI 短剧正文')
    expect(judge.instruction).toContain('分镜表')
    expect(judge.instruction).toContain('必要性')
    expect(judge.instruction).toContain('对白按需带语气')
    expect(judge.instruction).toContain('形容词')
    expect(judge.instruction).toContain('副词')
    expect(judge.instruction).toContain('单场落点')
    expect(judge.instruction).toContain('跨集已声明且无变化的造型/声线未重复声明')
    expect(template.description).toContain('视觉资产提取')
    expect(template.description).toContain('独立视觉资产代理')
    expect(template.description).toContain('单集时长硬约束')
    expect(template.description).toContain('先修复下游以兼容上游')
  })

  it('上下游修复规则覆盖全流程：每一层审查失败都只修改下游以兼容上游，视觉设定冲突只改视觉设定', () => {
    const graph = getWorkflowTemplate('screenplay-full')!.buildGraph()
    const byId = new Map(graph.nodes.map(node => [node.id, node]))
    const instructionOf = (id: string): string => {
      const node = byId.get(id)
      expect(node && (node.kind === 'prompt' || node.kind === 'decision'), id).toBe(true)
      return (node as { instruction: string }).instruction
    }

    // 角色表是剧本设定的下游：冲突时改角色表，不反向改设定
    expect(instructionOf('p-characters')).toContain('只修改角色表')
    expect(instructionOf('p-characters')).toContain('不得反向修改剧本设定')
    expect(instructionOf('d-characters-judge')).toContain('只要求修改角色表')

    // 总纲是设定与角色表的下游：冲突时改总纲，不反向改上游
    expect(instructionOf('p-outline')).toContain('只修改总纲')
    expect(instructionOf('p-outline')).toContain('不得反向修改设定或角色表')
    expect(instructionOf('d-outline-judge')).toContain('只要求修改总纲')

    // 集纲按集号递进：第三集与第二集冲突时改第三集，不反向改第二集
    expect(instructionOf('p-episode-outline')).toContain('前一集集纲')
    expect(instructionOf('p-episode-outline')).toContain('只修改当前 {{item}} 集纲')
    expect(instructionOf('p-episode-outline')).toContain('不得反向修改上游文件或前一集集纲')
    expect(instructionOf('d-episode-outline-judge')).toContain('与前一集集纲冲突时改当前集')
    expect(instructionOf('d-episode-outline-judge')).toContain('不得要求反向修改上游或前一集集纲')

    // 连续性台账是剧本的下游：冲突时只改台账，不改剧本
    expect(instructionOf('p-continuity')).toContain('只修改台账以兼容上游')
    expect(instructionOf('p-continuity')).toContain('不改写剧本正文或上游文件')
    expect(instructionOf('p-continuity')).toContain('造型/声线基线')
    expect(instructionOf('d-continuity-judge')).toContain('只要求修改连续性台账')

    // 视觉资产是最终下游产物：只修改视觉资产以兼容角色设计、设定与剧本，不反向修改上游
    expect(instructionOf('p-assets')).toContain('只修改视觉资产以兼容角色设计、设定、大纲与剧本正文')
    expect(instructionOf('p-assets')).toContain('只写镜头可拍、麦克风可录的客观事实')
    expect(instructionOf('d-assets-judge')).toContain('同一个具体元素')
    expect(instructionOf('d-assets-judge')).toContain('没有情绪、性格、主观评价')
    expect(instructionOf('d-assets-judge')).toContain('场景只写实际入镜视角')
    const assets = getWorkflowNodePreset('screenplay-prompt-assets')!
    expect(assets.agentId).toBe('screenplay-assets')
    expect(assets.instruction).toContain('同一个具体元素')
    expect(assets.instruction).toContain('不写情绪、性格、主观评价')
    expect(assets.instruction).toContain('只修改视觉资产')
  })

  it('节点库按领域只返回本领域预设，并可创建对应节点', () => {
    const novelPresets = listWorkflowNodePresets('novel')
    const screenplayPresets = listWorkflowNodePresets('screenplay')
    expect(novelPresets.length).toBeGreaterThan(0)
    expect(screenplayPresets.length).toBeGreaterThan(0)
    expect(listWorkflowNodePresets(null)).toHaveLength(WORKFLOW_NODE_PRESETS.length)
    for (const preset of novelPresets) {
      expect(preset.projectKind).toBe('novel')
      const node = createWorkflowNodeFromPreset(preset, { x: 1, y: 2 })
      expect(node.position).toEqual({ x: 1, y: 2 })
      if (preset.kind === 'prompt') expect(agentDomainOf((node as WorkflowPromptNode).agentId)).toBe('novel')
      if (preset.kind === 'decision') expect(agentDomainOf((node as { agentId?: string }).agentId!)).toBe('novel')
    }
    for (const preset of screenplayPresets) {
      expect(preset.projectKind).toBe('screenplay')
      const node = createWorkflowNodeFromPreset(preset, { x: 0, y: 0 })
      if (preset.kind === 'prompt') expect(agentDomainOf((node as WorkflowPromptNode).agentId)).toBe('screenplay')
      if (preset.kind === 'decision') expect(agentDomainOf((node as { agentId?: string }).agentId!)).toBe('screenplay')
    }
    expect(getWorkflowNodePreset('novel-loop-chapter')?.kind).toBe('loop')
    expect(getWorkflowNodePreset('screenplay-loop-episode')?.items).toHaveLength(4)
    expect(getWorkflowNodePreset('nope')).toBeUndefined()
    const writePreset = getWorkflowNodePreset('novel-prompt-write')!
    expect(createWorkflowNodeFromPreset(writePreset, { x: 0, y: 0 })).toMatchObject({ outputMode: 'write', writes: ['资料库/产出.md'] })
    const screenplayWriter = getWorkflowNodePreset('screenplay-prompt-writer')!
    expect(screenplayWriter.instruction).toContain('AI 短剧')
    expect(screenplayWriter.instruction).toContain('不写分镜表')
    expect(screenplayWriter.instruction).toContain('必要性铁律')
    expect(screenplayWriter.instruction).toContain('对白按需带语气')
    expect(screenplayWriter.instruction).toContain('形容词')
    expect(screenplayWriter.instruction).toContain('副词')
    expect(screenplayWriter.instruction).toContain('单场落点')
    expect(screenplayWriter.instruction).toContain('造型跨集去重')
  })
})

describe('parseWorkflowGraph 未知节点形态', () => {
  it('未知 kind 报节点[n]形态无效', () => {
    const parsed = parseWorkflowGraph({
      entryNodeId: 'x-1',
      nodes: [{ id: 'x-1', kind: 'mystery', title: '未知', position: { x: 0, y: 0 } }],
      edges: [],
    })
    expect(parsed.graph).toBeNull()
    expect(parsed.errors).toContain('节点[1]形态无效')
  })
})
