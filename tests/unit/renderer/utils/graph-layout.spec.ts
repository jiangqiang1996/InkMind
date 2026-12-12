// 角色关系图自动布局（renderer/utils/graph-layout）：环形/网格/力导向的确定性输出。
import { describe, it, expect } from 'vitest'
import { forceLayout, gridLayout, orderByAdjacency, ringLayout, type GraphLayoutEdge, type GraphLayoutNode } from '../../../../src/renderer/utils/graph-layout'

const NODES: GraphLayoutNode[] = [{ id: 'a' }, { id: 'b' }, { id: 'c' }, { id: 'd' }]

function distance(a: { x: number; y: number }, b: { x: number; y: number }): number {
  return Math.hypot(a.x - b.x, a.y - b.y)
}

describe('ringLayout', () => {
  it('空输入空表；单节点居中；多节点均分圆周且半径随规模增长', () => {
    expect(ringLayout([]).size).toBe(0)
    expect(ringLayout([{ id: 'only' }]).get('only')).toEqual({ x: 0, y: 0 })
    const ring = ringLayout(NODES)
    expect(ring.size).toBe(4)
    const radius = Math.max(160, 46 * 4)
    expect(ring.get('a')).toEqual({ x: Math.round(radius), y: 0 })
    expect(ring.get('c')).toEqual({ x: Math.round(-radius), y: 0 })
  })
})

describe('gridLayout', () => {
  it('近方形铺排，行列间距固定', () => {
    expect(gridLayout([]).size).toBe(0)
    const grid = gridLayout(NODES)
    expect(grid.get('a')).toEqual({ x: 0, y: 0 })
    expect(grid.get('b')).toEqual({ x: 260, y: 0 })
    expect(grid.get('c')).toEqual({ x: 0, y: 160 })
    expect(grid.get('d')).toEqual({ x: 260, y: 160 })
  })
})

describe('forceLayout', () => {
  it('确定性：相同输入相同输出且全部为有限整数', () => {
    const edges: GraphLayoutEdge[] = [{ from: 'a', to: 'b' }, { from: 'c', to: 'd' }]
    const first = forceLayout(NODES, edges)
    const second = forceLayout(NODES, edges)
    expect(first.size).toBe(4)
    for (const [id, point] of first) {
      expect(second.get(id)).toEqual(point)
      expect(Number.isInteger(point.x)).toBe(true)
      expect(Number.isInteger(point.y)).toBe(true)
      expect(Number.isFinite(point.x)).toBe(true)
      expect(Number.isFinite(point.y)).toBe(true)
    }
  })

  it('边两端比无关系节点更近（弹簧吸引生效）', () => {
    const edges: GraphLayoutEdge[] = [{ from: 'a', to: 'b' }]
    const layout = forceLayout(NODES, edges)
    const linked = distance(layout.get('a')!, layout.get('b')!)
    const unlinked = distance(layout.get('a')!, layout.get('c')!)
    expect(linked).toBeLessThan(unlinked)
  })

  it('空节点表；已给坐标作初值；重合节点与自环边不抛错', () => {
    expect(forceLayout([], []).size).toBe(0)
    const seeded = forceLayout([{ id: 'a', x: 1000, y: 0 }, { id: 'b', x: 0, y: 0 }], [{ from: 'a', to: 'b' }])
    expect(seeded.get('a')!.x).toBeLessThan(1000)
    const overlapping = forceLayout([{ id: 'x' }, { id: 'y' }, { id: 'z' }], [{ from: 'x', to: 'x' }, { from: 'y', to: 'z' }, { from: 'ghost', to: 'x' }])
    expect(overlapping.size).toBe(3)
    expect(distance(overlapping.get('x')!, overlapping.get('y')!)).toBeGreaterThan(0)
  })

  it('完全重合的初值被确定性分离（不产生 NaN 与重合终点）', () => {
    const stacked = forceLayout([{ id: 's1', x: 0, y: 0 }, { id: 's2', x: 0, y: 0 }, { id: 's3', x: 0, y: 0 }], [])
    const points = [stacked.get('s1')!, stacked.get('s2')!, stacked.get('s3')!]
    for (const point of points) {
      expect(Number.isFinite(point.x)).toBe(true)
      expect(Number.isFinite(point.y)).toBe(true)
    }
    expect(distance(points[0], points[1])).toBeGreaterThan(0)
    expect(distance(points[0], points[2])).toBeGreaterThan(0)
  })
})

/** 环形走线的交叉数（判定度量）：把节点按给定顺序铺在圆周上，统计两两弦的交叉对数。
 *  共享端点的两条边「在节点处相接」不算交叉；同一条边两端相同（自环）不计。 */
function ringCrossings(order: readonly string[], edges: readonly GraphLayoutEdge[]): number {
  const position = new Map(order.map((id, index) => [id, index]))
  const chords = edges
    .map(edge => [position.get(edge.from), position.get(edge.to)] as const)
    .filter(([from, to]) => from !== undefined && to !== undefined && from !== to)
    .map(([from, to]) => (from! < to! ? [from!, to!] as const : [to!, from!] as const))
  let crossings = 0
  for (let i = 0; i < chords.length; i += 1) {
    for (let j = i + 1; j < chords.length; j += 1) {
      const [a, b] = chords[i]
      const [c, d] = chords[j]
      if (c === a || c === b || d === a || d === b) continue
      const inside = (value: number): boolean => value > a && value < b
      if (inside(c) !== inside(d)) crossings += 1
    }
  }
  return crossings
}

describe('orderByAdjacency', () => {
  const CHAIN_EDGES: GraphLayoutEdge[] = [
    { from: 'a', to: 'b' },
    { from: 'b', to: 'c' },
    { from: 'c', to: 'd' },
    { from: 'd', to: 'e' },
    { from: 'e', to: 'f' },
  ]
  // 目录投影序（最坏情形）：把链的两端交错排开，环形铺排时长弦互相穿越
  const SHUFFLED: GraphLayoutNode[] = [{ id: 'a' }, { id: 'c' }, { id: 'e' }, { id: 'b' }, { id: 'd' }, { id: 'f' }]

  it('有关系的节点被排到相邻：环形交叉数显著下降（6 → 2）', () => {
    const before = ringCrossings(SHUFFLED.map(node => node.id), CHAIN_EDGES)
    const ordered = orderByAdjacency(SHUFFLED, CHAIN_EDGES)
    const after = ringCrossings(ordered.map(node => node.id), CHAIN_EDGES)
    expect(before).toBe(6)
    expect(after).toBe(2)
    expect(after).toBeLessThan(before)
    // 排序不丢节点、不改身份
    expect(ordered.map(node => node.id).sort()).toEqual(SHUFFLED.map(node => node.id).sort())
    // 分量内从度最大点（并列取输入序在前：c）出发做 BFS，邻点按输入序
    expect(ordered.map(node => node.id)).toEqual(['c', 'b', 'd', 'a', 'e', 'f'])
  })

  it('连通分量成段（不互相穿插），孤立点保持输入序排在段后', () => {
    const nodes: GraphLayoutNode[] = [{ id: 'x1' }, { id: 'alone1' }, { id: 'y1' }, { id: 'x2' }, { id: 'y2' }, { id: 'alone2' }]
    const edges: GraphLayoutEdge[] = [{ from: 'x1', to: 'x2' }, { from: 'y1', to: 'y2' }]
    const ordered = orderByAdjacency(nodes, edges).map(node => node.id)
    // 两个分量各自连续（同一分量的两个节点在结果里相邻）
    const position = (id: string): number => ordered.indexOf(id)
    expect(Math.abs(position('x1') - position('x2'))).toBe(1)
    expect(Math.abs(position('y1') - position('y2'))).toBe(1)
    const xRange = [position('x1'), position('x2')].sort((a, b) => a - b)
    const yRange = [position('y1'), position('y2')].sort((a, b) => a - b)
    // 两段不交叠（无穿插）
    expect(xRange[1] < yRange[0] || yRange[1] < xRange[0]).toBe(true)
    // 孤立点保持在输入序（alone1 先于 alone2），且排在有关联的节点之后
    expect(position('alone1')).toBeLessThan(position('alone2'))
    expect(position('alone1')).toBeGreaterThan(yRange[1])
  })

  it('自环与悬空边不参与排序（不新增节点、不抛错）', () => {
    const nodes: GraphLayoutNode[] = [{ id: 'p' }, { id: 'q' }, { id: 'r' }]
    const ordered = orderByAdjacency(nodes, [{ from: 'p', to: 'p' }, { from: 'ghost', to: 'q' }, { from: 'r', to: 'ghost' }])
    expect(ordered.map(node => node.id)).toEqual(['p', 'q', 'r'])
  })

  it('确定性：同输入同输出；空表与单节点原样返回（不改原数组）', () => {
    const first = orderByAdjacency(SHUFFLED, CHAIN_EDGES).map(node => node.id)
    const second = orderByAdjacency(SHUFFLED, CHAIN_EDGES).map(node => node.id)
    expect(first).toEqual(second)
    expect(orderByAdjacency([], CHAIN_EDGES)).toEqual([])
    const single: GraphLayoutNode[] = [{ id: 'only' }]
    const returned = orderByAdjacency(single, [])
    expect(returned).toEqual(single)
    expect(returned).not.toBe(single)
    expect(SHUFFLED.map(node => node.id)).toEqual(['a', 'c', 'e', 'b', 'd', 'f'])
  })
})
