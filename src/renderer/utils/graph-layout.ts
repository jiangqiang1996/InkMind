// 角色关系图自动布局纯函数（确定性，无随机源）：环形 / 网格 / 力导向。
// 输入为节点 id 与可选边（id 对），输出 id → 画布坐标；调用方负责写回角色卡 layout。
// 力导向为自研简化版（斥力 + 弹簧 + 向心，固定迭代与降温），不引入额外依赖；
// 输出全部取整，保证相同输入得到相同结果（e2e 与单测可钉死）。
export interface GraphLayoutNode {
  id: string
  x?: number
  y?: number
}

export interface GraphLayoutEdge {
  from: string
  to: string
}

interface GraphPoint {
  x: number
  y: number
}

/** 布局间距常量（画布世界坐标口径；与画布缩放无关） */
const RING_RADIUS_PER_NODE = 46
const GRID_GAP_X = 260
const GRID_GAP_Y = 160
const FORCE_IDEAL_DISTANCE = 240
const FORCE_ITERATIONS = 320
const FORCE_INITIAL_STEP = 36

/** 环形布局：按输入顺序均分圆周（1 个节点落在圆心） */
export function ringLayout(nodes: readonly GraphLayoutNode[]): Map<string, GraphPoint> {
  const result = new Map<string, GraphPoint>()
  const total = nodes.length
  if (total === 0) return result
  if (total === 1) {
    result.set(nodes[0].id, { x: 0, y: 0 })
    return result
  }
  const radius = Math.max(160, RING_RADIUS_PER_NODE * total)
  nodes.forEach((node, index) => {
    const angle = (index / total) * Math.PI * 2
    result.set(node.id, { x: Math.round(Math.cos(angle) * radius), y: Math.round(Math.sin(angle) * radius) })
  })
  return result
}

/** 网格布局：近方形铺排，行内按输入顺序 */
export function gridLayout(nodes: readonly GraphLayoutNode[]): Map<string, GraphPoint> {
  const result = new Map<string, GraphPoint>()
  const total = nodes.length
  if (total === 0) return result
  const columns = Math.max(1, Math.ceil(Math.sqrt(total)))
  nodes.forEach((node, index) => {
    result.set(node.id, { x: (index % columns) * GRID_GAP_X, y: Math.floor(index / columns) * GRID_GAP_Y })
  })
  return result
}

/**
 * 邻接排序（减少连线交叉）：把有关系的节点挪到一起，再交给环形/网格铺排。
 * 为什么需要：环形/网格按输入顺序（目录投影序）铺排时，有关系的两点可能相距半圈，
 * 这条长弦必然与其它边交叉（「十字交叉」的来源之一）；先按图结构重排可显著降低交叉数。
 * 规则（纯函数、确定性，禁止随机源）：
 *  ①自环、悬空（指向不存在的 id）的边不参与排序；
 *  ②按连通分量成段（同一分量的节点连续排布，不互相穿插；无边节点各自成段）；
 *  ③分量内从度数最大者出发做 BFS（并列取输入序在前），邻点按输入序访问；
 *  ④未涉及的节点保持输入序排在最后。
 */
export function orderByAdjacency(nodes: readonly GraphLayoutNode[], edges: readonly GraphLayoutEdge[]): GraphLayoutNode[] {
  const total = nodes.length
  if (total <= 1) return [...nodes]
  const indexOf = new Map(nodes.map((node, index) => [node.id, index]))
  const neighbors = new Map<string, string[]>()
  for (const node of nodes) neighbors.set(node.id, [])
  for (const edge of edges) {
    if (edge.from === edge.to) continue
    if (!indexOf.has(edge.from) || !indexOf.has(edge.to)) continue
    neighbors.get(edge.from)!.push(edge.to)
    neighbors.get(edge.to)!.push(edge.from)
  }
  // 邻接去重并按输入序固定访问顺序（保确定性）
  for (const [id, list] of neighbors) {
    const unique = [...new Set(list)].sort((a, b) => indexOf.get(a)! - indexOf.get(b)!)
    neighbors.set(id, unique)
  }
  const seeds = [...nodes].sort((a, b) =>
    (neighbors.get(b.id)!.length - neighbors.get(a.id)!.length) || (indexOf.get(a.id)! - indexOf.get(b.id)!))
  const visited = new Set<string>()
  const ordered: GraphLayoutNode[] = []
  for (const seed of seeds) {
    if (visited.has(seed.id)) continue
    const queue: string[] = [seed.id]
    visited.add(seed.id)
    while (queue.length > 0) {
      const id = queue.shift()!
      ordered.push(nodes[indexOf.get(id)!])
      for (const next of neighbors.get(id)!) {
        if (visited.has(next)) continue
        visited.add(next)
        queue.push(next)
      }
    }
  }
  return ordered
}

/** 力导向布局：已有坐标作初值（否则环形初值），迭代后返回新坐标；孤立节点被向心力收拢 */
export function forceLayout(nodes: readonly GraphLayoutNode[], edges: readonly GraphLayoutEdge[]): Map<string, GraphPoint> {
  const total = nodes.length
  if (total === 0) return new Map()
  const seeds = ringLayout(nodes)
  const positions = nodes.map(node => ({
    id: node.id,
    x: node.x ?? seeds.get(node.id)!.x,
    y: node.y ?? seeds.get(node.id)!.y,
  }))
  const index = new Map(positions.map((entry, i) => [entry.id, i]))
  const links = edges
    .filter(edge => index.has(edge.from) && index.has(edge.to) && edge.from !== edge.to)
    .map(edge => ({ a: index.get(edge.from)!, b: index.get(edge.to)! }))
  const delta = positions.map(() => ({ x: 0, y: 0 }))
  for (let iteration = 0; iteration < FORCE_ITERATIONS; iteration += 1) {
    for (let i = 0; i < total; i += 1) {
      delta[i].x = 0
      delta[i].y = 0
    }
    // 斥力（全对，O(n²) 对常规规模足够）
    for (let i = 0; i < total; i += 1) {
      for (let j = i + 1; j < total; j += 1) {
        let dx = positions[i].x - positions[j].x
        let dy = positions[i].y - positions[j].y
        let distance = Math.hypot(dx, dy)
        if (distance < 1) {
          // 重合节点按输入序微分离（确定性，不用随机；i < j 恒成立）
          dx = i - j
          dy = 1
          distance = Math.hypot(dx, dy)
        }
        const force = (FORCE_IDEAL_DISTANCE * FORCE_IDEAL_DISTANCE) / distance
        const fx = (dx / distance) * force
        const fy = (dy / distance) * force
        delta[i].x += fx
        delta[i].y += fy
        delta[j].x -= fx
        delta[j].y -= fy
      }
    }
    // 弹簧（沿边吸引）
    for (const link of links) {
      const dx = positions[link.a].x - positions[link.b].x
      const dy = positions[link.a].y - positions[link.b].y
      const distance = Math.max(1, Math.hypot(dx, dy))
      const force = (distance * distance) / FORCE_IDEAL_DISTANCE
      const fx = (dx / distance) * force
      const fy = (dy / distance) * force
      delta[link.a].x -= fx
      delta[link.a].y -= fy
      delta[link.b].x += fx
      delta[link.b].y += fy
    }
    // 向心（防孤立节点飘散）
    for (let i = 0; i < total; i += 1) {
      delta[i].x -= positions[i].x * 0.012 * FORCE_IDEAL_DISTANCE
      delta[i].y -= positions[i].y * 0.012 * FORCE_IDEAL_DISTANCE
    }
    const step = FORCE_INITIAL_STEP * (1 - iteration / FORCE_ITERATIONS)
    for (let i = 0; i < total; i += 1) {
      const magnitude = Math.max(1, Math.hypot(delta[i].x, delta[i].y))
      const limited = Math.min(step, magnitude)
      positions[i].x += (delta[i].x / magnitude) * limited
      positions[i].y += (delta[i].y / magnitude) * limited
    }
  }
  return new Map(positions.map(entry => [entry.id, { x: Math.round(entry.x), y: Math.round(entry.y) }]))
}
