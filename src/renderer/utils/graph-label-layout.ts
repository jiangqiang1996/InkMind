/**
 * 角色关系图边标签避让布局（纯函数、确定性、无随机源）。
 *
 * 背景：Vue Flow 默认把边标签放在路径中点；网格布局下大量边的中点落在同一条走廊上，
 * 标签会整片互相压字——放大只是把重合的标签等比放大，不会分开。这里给每条边找一个
 * 既不压角色卡、也不压其它标签的「标签中心」（世界坐标，随画布缩放）。
 *
 * 规则：
 *  - 锚点 = 两端手柄连线的中点（源卡右缘中点 → 目标卡左缘中点）；
 *  - 候选位置 = 沿边方向 ahead 与垂直方向 side 的组合，按离锚点距离从近到远尝试；
 *  - 先放短边（短线中点的可用空间更少），再放长边；
 *  - 找不到零重叠位置时取重叠面积最小的候选（密集图兜底，仍然全部展示）；
 *  - 偏移超过一个字高即标记 leader，由渲染层画一条虚线牵引到真实锚点。
 */
export interface GraphLabelNode {
  id: string
  x: number
  y: number
  width: number
  height: number
}

export interface GraphLabelEdge {
  id: string
  source: string
  target: string
  label: string
}

interface GraphLabelPlacement {
  /** 标签中心（世界坐标） */
  x: number
  y: number
  /** 边中点（世界坐标） */
  anchorX: number
  anchorY: number
  /** 是否需要用牵引线把标签拉回边中点 */
  leader: boolean
}

interface GraphLabelLayoutOptions {
  fontSize?: number
  height?: number
  gap?: number
  /** 候选点最大偏移半径（世界坐标） */
  maxRadius?: number
}

interface Rect {
  x: number
  y: number
  width: number
  height: number
}

interface Candidate {
  dx: number
  dy: number
  distance: number
}

const DEFAULT_FONT_SIZE = 11
// EdgeText 的背景块 = 文本 getBBox 高度（11px 中文约 13px）+ 上下 padding（默认 [2,4] 共 8px）
const DEFAULT_LABEL_HEIGHT = 22
const DEFAULT_GAP = 4
const DEFAULT_MAX_RADIUS = 96

/** 标签宽度估算：中文/全角按 1em，ASCII 按 0.6em；两端各留 6px 内边距 */
export function estimateLabelWidth(text: string, fontSize = DEFAULT_FONT_SIZE): number {
  let units = 0
  for (const char of text) units += /[\u2e80-\u9fff\uf900-\ufaff\uff00-\uffef]/.test(char) ? 1 : 0.6
  return Math.max(fontSize * 2, Math.ceil(units * fontSize + 12))
}

function centerOf(node: GraphLabelNode): { x: number; y: number } {
  return { x: node.x + node.width / 2, y: node.y + node.height / 2 }
}

/** 两端手柄中点（与角色卡节点定义一致：source 在右缘、target 在左缘） */
function anchorOf(source: GraphLabelNode, target: GraphLabelNode): { x: number; y: number } {
  return {
    x: (source.x + source.width + target.x) / 2,
    y: (source.y + source.height / 2 + target.y + target.height / 2) / 2,
  }
}

function edgeLength(source: GraphLabelNode, target: GraphLabelNode): number {
  const a = centerOf(source)
  const b = centerOf(target)
  return Math.hypot(b.x - a.x, b.y - a.y)
}

function overlapArea(a: Rect, b: Rect, gap: number): number {
  const left = Math.max(a.x, b.x - gap)
  const right = Math.min(a.x + a.width, b.x + b.width + gap)
  const top = Math.max(a.y, b.y - gap)
  const bottom = Math.min(a.y + a.height, b.y + b.height + gap)
  return left < right && top < bottom ? (right - left) * (bottom - top) : 0
}

/**
 * 候选偏移（沿边 + 垂直）。同一锚点的多条边（同对多关系、共享走廊）会优先沿垂直方向
 * 逐格错开；对角线边则沿自身法线错开，保证标签不会压回边上。
 */
function candidatesFor(dx: number, dy: number, maxRadius: number): Candidate[] {
  const length = Math.hypot(dx, dy)
  const ux = length < 1e-6 ? 1 : dx / length
  const uy = length < 1e-6 ? 0 : dy / length
  const px = -uy
  const py = ux
  const alongSteps = [0, 24, -24, 48, -48, 72, -72]
  const sideSteps = [0, 14, -14, 28, -28, 42, -42, 56, -56, 70, -70]
  const result: Candidate[] = []
  for (const along of alongSteps) {
    for (const side of sideSteps) {
      const x = ux * along + px * side
      const y = uy * along + py * side
      const distance = Math.hypot(x, y)
      if (distance > maxRadius) continue
      result.push({ dx: x, dy: y, distance })
    }
  }
  // 距离相同时优先垂直错开（标签沿走廊排开），再按确定性坐标排序
  result.sort((a, b) =>
    (a.distance - b.distance) ||
    (Math.abs(b.dy) - Math.abs(a.dy)) ||
    (a.dx - b.dx) ||
    (a.dy - b.dy))
  return result
}

/**
 * 计算全部边标签的避让位置。返回边 id → 标签中心；无法确定两端节点的边不产生条目。
 * 纯函数：相同输入必得相同输出（e2e 与单测可钉死）。
 */
export function layoutGraphLabels(
  nodes: readonly GraphLabelNode[],
  edges: readonly GraphLabelEdge[],
  options: GraphLabelLayoutOptions = {},
): Map<string, GraphLabelPlacement> {
  const fontSize = options.fontSize ?? DEFAULT_FONT_SIZE
  const height = options.height ?? DEFAULT_LABEL_HEIGHT
  const gap = options.gap ?? DEFAULT_GAP
  const maxRadius = options.maxRadius ?? DEFAULT_MAX_RADIUS
  const nodeById = new Map(nodes.map(node => [node.id, node]))
  const result = new Map<string, GraphLabelPlacement>()
  const placed: Rect[] = []
  const ordered = edges
    .filter(edge => nodeById.has(edge.source) && nodeById.has(edge.target) && edge.label !== '')
    .map(edge => ({
      edge,
      source: nodeById.get(edge.source)!,
      target: nodeById.get(edge.target)!,
      length: edgeLength(nodeById.get(edge.source)!, nodeById.get(edge.target)!),
    }))
    .sort((a, b) => (a.length - b.length) || a.edge.id.localeCompare(b.edge.id))

  for (const { edge, source, target } of ordered) {
    const anchor = anchorOf(source, target)
    const width = estimateLabelWidth(edge.label, fontSize)
    const centered = centerOf(target)
    const start = centerOf(source)
    const candidates = candidatesFor(centered.x - start.x, centered.y - start.y, maxRadius)
    let best: { candidate: Candidate; overlap: number } | null = null
    for (const candidate of candidates) {
      const rect: Rect = {
        x: anchor.x + candidate.dx - width / 2,
        y: anchor.y + candidate.dy - height / 2,
        width,
        height,
      }
      let overlap = 0
      for (const node of nodes) {
        overlap += overlapArea(rect, node, gap)
        if (overlap > 0) break
      }
      if (overlap === 0) {
        for (const other of placed) {
          overlap += overlapArea(rect, other, gap)
          if (overlap > 0) break
        }
      }
      if (!best || overlap < best.overlap) best = { candidate, overlap }
      if (overlap === 0) break
    }
    // candidatesFor 至少包含 (0,0)，best 必然被赋值；这里不再保留不可达的 continue 分支
    const chosen = best!
    const x = anchor.x + chosen.candidate.dx
    const y = anchor.y + chosen.candidate.dy
    placed.push({ x: x - width / 2, y: y - height / 2, width, height })
    result.set(edge.id, {
      x,
      y,
      anchorX: anchor.x,
      anchorY: anchor.y,
      leader: chosen.candidate.distance > fontSize,
    })
  }
  return result
}
