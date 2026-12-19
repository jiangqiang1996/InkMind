import { describe, expect, it } from 'vitest'
import {
  estimateLabelWidth,
  layoutGraphLabels,
  type GraphLabelEdge,
  type GraphLabelNode,
} from '@renderer/utils/graph-label-layout'

const FONT = 11
const HEIGHT = 22
const GAP = 4

function rectOf(placement: { x: number; y: number }, label: string): { x: number; y: number; width: number; height: number } {
  const width = estimateLabelWidth(label, FONT)
  return { x: placement.x - width / 2, y: placement.y - HEIGHT / 2, width, height: HEIGHT }
}

function overlaps(a: { x: number; y: number; width: number; height: number }, b: { x: number; y: number; width: number; height: number }, gap = GAP): boolean {
  return !(
    a.x + a.width + gap <= b.x ||
    b.x + b.width + gap <= a.x ||
    a.y + a.height + gap <= b.y ||
    b.y + b.height + gap <= a.y
  )
}

function gridNodes(columns = 5, rows = 5): GraphLabelNode[] {
  const nodes: GraphLabelNode[] = []
  for (let row = 0; row < rows; row += 1) {
    for (let column = 0; column < columns; column += 1) {
      nodes.push({
        id: `n${row}-${column}`,
        x: column * 280,
        y: row * 180,
        width: 180,
        height: 80,
      })
    }
  }
  return nodes
}

function gridEdges(_nodes: GraphLabelNode[]): GraphLabelEdge[] {
  const edges: GraphLabelEdge[] = []
  for (let row = 0; row < 5; row += 1) {
    for (let column = 0; column < 4; column += 1) {
      edges.push({ id: `h${row}-${column}`, source: `n${row}-${column}`, target: `n${row}-${column + 1}`, label: '母女' })
    }
  }
  for (let column = 0; column < 5; column += 1) {
    for (let row = 0; row < 4; row += 1) {
      edges.push({ id: `v${row}-${column}`, source: `n${row}-${column}`, target: `n${row + 1}-${column}`, label: '君臣' })
    }
  }
  // 几条跨行跨列的长边：模拟真实小说里的祖孙/姻亲
  edges.push({ id: 'x1', source: 'n0-0', target: 'n4-4', label: '祖孙' })
  edges.push({ id: 'x2', source: 'n0-4', target: 'n4-0', label: '姻亲' })
  edges.push({ id: 'x3', source: 'n2-0', target: 'n2-4', label: '政敌' })
  return edges
}

describe('estimateLabelWidth', () => {
  it('中文按全角、ASCII 按 0.6 字宽估算，并留两端内边距', () => {
    expect(estimateLabelWidth('母女')).toBeGreaterThan(estimateLabelWidth('ab'))
    expect(estimateLabelWidth('')).toBe(FONT * 2)
    expect(estimateLabelWidth('ab')).toBe(Math.max(FONT * 2, Math.ceil(1.2 * FONT + 12)))
  })
})

describe('layoutGraphLabels', () => {
  it('空输入返回空表', () => {
    expect(layoutGraphLabels([], []).size).toBe(0)
  })

  it('25 节点 / 43 边的密集图：全部标签都有位置，且不压节点、不互相压字', () => {
    const nodes = gridNodes()
    const edges = gridEdges(nodes)
    const placements = layoutGraphLabels(nodes, edges, { fontSize: FONT, height: HEIGHT, gap: GAP })
    expect(placements.size).toBe(edges.length)
    for (const edge of edges) {
      const placement = placements.get(edge.id)
      expect(placement).toBeDefined()
      const rect = rectOf(placement!, edge.label)
      for (const node of nodes) {
        expect(overlaps(rect, node), `${edge.id} 压住了节点 ${node.id}`).toBe(false)
      }
    }
    const list = [...placements.entries()]
    for (let i = 0; i < list.length; i += 1) {
      for (let j = i + 1; j < list.length; j += 1) {
        const a = rectOf(list[i][1], edges.find(edge => edge.id === list[i][0])!.label)
        const b = rectOf(list[j][1], edges.find(edge => edge.id === list[j][0])!.label)
        expect(overlaps(a, b), `${list[i][0]} 与 ${list[j][0]} 标签重叠`).toBe(false)
      }
    }
  })

  it('同一对角色的多条关系：标签错开而不是叠在同一中点', () => {
    const nodes: GraphLabelNode[] = [
      { id: 'a', x: 0, y: 0, width: 180, height: 80 },
      { id: 'b', x: 500, y: 0, width: 180, height: 80 },
    ]
    const edges: GraphLabelEdge[] = [
      { id: 'e1', source: 'a', target: 'b', label: '母女' },
      { id: 'e2', source: 'a', target: 'b', label: '养母' },
      { id: 'e3', source: 'a', target: 'b', label: '仇人' },
    ]
    const placements = layoutGraphLabels(nodes, edges)
    expect(placements.size).toBe(3)
    const rects = edges.map(edge => rectOf(placements.get(edge.id)!, edge.label))
    for (let i = 0; i < rects.length; i += 1) {
      for (let j = i + 1; j < rects.length; j += 1) {
        expect(overlaps(rects[i], rects[j])).toBe(false)
      }
    }
  })

  it('锚点被角色卡占据时标签外移并标记牵引线', () => {
    const nodes: GraphLabelNode[] = [
      { id: 'a', x: 0, y: 0, width: 180, height: 80 },
      { id: 'b', x: 500, y: 0, width: 180, height: 80 },
      { id: 'block', x: 240, y: 0, width: 160, height: 120 },
    ]
    const [placement] = [...layoutGraphLabels(nodes, [{ id: 'e', source: 'a', target: 'b', label: '母女' }]).values()]
    expect(placement).toBeDefined()
    expect(placement!.leader).toBe(true)
    expect(overlaps(rectOf(placement!, '母女'), nodes[2])).toBe(false)
  })

  it('两端卡完全重合（零长度边）也给出确定位置', () => {
    const nodes: GraphLabelNode[] = [
      { id: 'a', x: 0, y: 0, width: 180, height: 80 },
      { id: 'b', x: 0, y: 0, width: 180, height: 80 },
    ]
    const placement = layoutGraphLabels(nodes, [{ id: 'e', source: 'a', target: 'b', label: '母女' }]).get('e')
    expect(placement).toBeDefined()
    expect(Number.isFinite(placement!.x)).toBe(true)
    expect(Number.isFinite(placement!.y)).toBe(true)
  })

  it('缺少端点或空标签的边不参与布局', () => {
    const nodes: GraphLabelNode[] = [
      { id: 'a', x: 0, y: 0, width: 180, height: 80 },
      { id: 'b', x: 500, y: 0, width: 180, height: 80 },
    ]
    expect(layoutGraphLabels(nodes, [{ id: 'e1', source: 'a', target: 'missing', label: '母女' }]).size).toBe(0)
    expect(layoutGraphLabels(nodes, [{ id: 'e2', source: 'a', target: 'b', label: '' }]).size).toBe(0)
  })

  it('空间充足时不画牵引线', () => {
    const nodes: GraphLabelNode[] = [
      { id: 'a', x: 0, y: 0, width: 180, height: 80 },
      { id: 'b', x: 600, y: 0, width: 180, height: 80 },
    ]
    const placement = layoutGraphLabels(nodes, [{ id: 'e', source: 'a', target: 'b', label: '母女' }]).get('e')
    expect(placement).toBeDefined()
    expect(placement!.leader).toBe(false)
  })

  it('确定性：相同输入两次得到完全相同的坐标', () => {
    const nodes = gridNodes(3, 3)
    const edges = gridEdges(nodes).slice(0, 8)
    const a = layoutGraphLabels(nodes, edges)
    const b = layoutGraphLabels(nodes, edges)
    expect([...a.entries()]).toEqual([...b.entries()])
  })
})
