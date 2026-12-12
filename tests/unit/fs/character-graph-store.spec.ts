/**
 * 角色关系图读取（main/fs/character-graph-store）：真实临时工作空间上的扫描与聚合契约。
 *
 * 覆盖：登记/未登记/损坏三态分流、边聚合去重（对称双写同 id）、悬空引用、重复 id、
 * 边 id 冲突、单卡体积上限、卡片数量截断、非 md 忽略、子目录收录与自然序。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { readCharacterGraph } from '../../../src/main/fs/character-graph-store'
import { C, setAppConstants } from '../../../src/shared/app-config.js'
import type { AppConstants } from '../../../src/shared/app-constants.js'
import { rmWithRetry } from '../../helpers/cleanup'

const FACTORY = C()

let cwd: string
const DESIGN_DIR = '设计/角色设计'
const GRAPH_REL = `${DESIGN_DIR}/角色关系图.rel`

beforeEach(async () => {
  cwd = await mkdtemp(join(tmpdir(), 'cgraph-store-test-'))
  await mkdir(join(cwd, '设计', '角色设计'), { recursive: true })
  await writeFile(join(cwd, GRAPH_REL), '{ "version": 1 }\n', 'utf-8')
})

afterEach(async () => {
  setAppConstants(FACTORY)
  await rmWithRetry(cwd)
})

function relation(id: string, to: string, type = '恋人', since = 1): string {
  return `  - id: ${id}\n    to: ${to}\n    stages:\n      - since: ${since}\n        type: ${type}`
}

function cardFile(lines: string[]): string {
  return `---\n${lines.join('\n')}\n---\n正文。`
}

async function writeCard(name: string, content: string): Promise<void> {
  await writeFile(join(cwd, DESIGN_DIR, name), content, 'utf-8')
}

describe('readCharacterGraph', () => {
  it('登记/未登记/损坏三态分流：损坏不进节点集，未登记按文件名推定', async () => {
    await writeCard('甲.md', cardFile(['id: jia', 'name: 甲', 'relations:', relation('e1', 'yi')]))
    await writeCard('乙.md', cardFile(['id: yi', 'name: 乙', 'relations:', relation('e1', 'jia')]))
    await writeCard('丙.md', '无元数据块的纯正文')
    await writeCard('丁.md', cardFile(['id: []']))
    await writeFile(join(cwd, DESIGN_DIR, '忽略.txt'), '不是 md', 'utf-8')

    const result = await readCharacterGraph(cwd, GRAPH_REL)

    expect(result.dir).toBe(DESIGN_DIR)
    expect(result.truncated).toBe(false)
    expect([...result.nodes.map(node => node.path)].sort()).toEqual([
      `${DESIGN_DIR}/丙.md`,
      `${DESIGN_DIR}/甲.md`,
      `${DESIGN_DIR}/乙.md`,
    ].sort())
    expect(result.broken.map(entry => entry.path)).toEqual([`${DESIGN_DIR}/丁.md`])
    expect(result.broken[0].errors.join('')).toContain('id 必须是文本')

    const jia = result.nodes.find(node => node.path === `${DESIGN_DIR}/甲.md`)!
    expect(jia.registered).toBe(true)
    expect(jia.card.id).toBe('jia')
    expect(jia.body).toBe('正文。')
    expect(jia.warnings).toEqual([])
    expect(jia.mtimeMs).toBeGreaterThan(0)
    expect(jia.hash).not.toBe('')

    const bing = result.nodes.find(node => node.path === `${DESIGN_DIR}/丙.md`)!
    expect(bing.registered).toBe(false)
    expect(bing.card.id).toBe('丙')
    expect(bing.card.name).toBe('丙')
    expect(bing.body).toBe('无元数据块的纯正文')

    // 对称双写同 id 去重：只留一条边
    expect(result.edges).toHaveLength(1)
    expect(result.edges[0].id).toBe('e1')
    expect(result.edges[0].from).toBe('jia')
    expect(result.edges[0].to).toBe('yi')
    expect(result.unresolved).toEqual([])
  })

  it('对称关系双写但两端 id 不同：同分期签名合并，不同分期各留一条', async () => {
    await writeCard('甲.md', cardFile([
      'id: jia', 'name: 甲', 'relations:',
      relation('e-a1', 'yi', '母女', 1),
      relation('e-a2', 'yi', '姐妹', 3),
    ]))
    await writeCard('乙.md', cardFile([
      'id: yi', 'name: 乙', 'relations:',
      relation('e-b1', 'jia', '母女', 1),
      relation('e-b2', 'jia', '姐妹', 5),
    ]))
    await writeCard('丙.md', cardFile(['id: bing', 'name: 丙']))

    const result = await readCharacterGraph(cwd, GRAPH_REL)

    // 母女：两端 id 不同但 since/type 一致 → 同一条关系，只留一条
    // 姐妹：两端 since 不一致 → 视为两段不同的关系，各留一条（不掩盖数据冲突）
    expect(result.edges).toHaveLength(3)
    expect(result.edges.filter(edge => edge.stages[0]?.type === '母女')).toHaveLength(1)
    expect(result.edges.filter(edge => edge.stages[0]?.type === '姐妹')).toHaveLength(2)
  })

  it('关系类型表之外的自定义类型：两端互相指向且分期一致也按对称关系合并', async () => {
    await writeCard('甲.md', cardFile([
      'id: jia', 'name: 甲', 'relations:', relation('e-a', 'yi', '协作', 1),
    ]))
    await writeCard('乙.md', cardFile([
      'id: yi', 'name: 乙', 'relations:', relation('e-b', 'jia', '协作', 1),
    ]))

    const result = await readCharacterGraph(cwd, GRAPH_REL)
    expect(result.edges).toHaveLength(1)
    expect(result.edges[0].stages[0]?.type).toBe('协作')
  })

  it('自定义类型只有一端指向时保持一条有向边', async () => {
    await writeCard('甲.md', cardFile([
      'id: jia', 'name: 甲', 'relations:', relation('e-a', 'yi', '协作', 1),
    ]))
    await writeCard('乙.md', cardFile(['id: yi', 'name: 乙']))

    const result = await readCharacterGraph(cwd, GRAPH_REL)
    expect(result.edges).toHaveLength(1)
  })

  it('对称关系两端备注不同：签名只看 since/until/type，仍合并', async () => {
    await writeCard('甲.md', cardFile([
      'id: jia', 'name: 甲', 'relations:', `${relation('e-a', 'yi', '母女', 1)}\n        note: 甲侧备注`,
    ]))
    await writeCard('乙.md', cardFile([
      'id: yi', 'name: 乙', 'relations:', `${relation('e-b', 'jia', '母女', 1)}\n        note: 乙侧备注`,
    ]))

    const result = await readCharacterGraph(cwd, GRAPH_REL)
    expect(result.edges).toHaveLength(1)
  })

  it('对称关系两端 until 不同：视为两段不同关系，各留一条', async () => {
    await writeCard('甲.md', cardFile([
      'id: jia', 'name: 甲', 'relations:', `${relation('e-a', 'yi', '母女', 1)}\n        until: 5`,
    ]))
    await writeCard('乙.md', cardFile([
      'id: yi', 'name: 乙', 'relations:', `${relation('e-b', 'jia', '母女', 1)}\n        until: 9`,
    ]))

    const result = await readCharacterGraph(cwd, GRAPH_REL)
    expect(result.edges).toHaveLength(2)
  })

  it('同一对角色有两种对称关系：母女与亲族各保留一条', async () => {
    await writeCard('甲.md', cardFile([
      'id: jia', 'name: 甲', 'relations:',
      relation('e-a1', 'yi', '母女', 1),
      relation('e-a2', 'yi', '亲族', 1),
    ]))
    await writeCard('乙.md', cardFile([
      'id: yi', 'name: 乙', 'relations:',
      relation('e-b1', 'jia', '母女', 1),
      relation('e-b2', 'jia', '亲族', 1),
    ]))

    const result = await readCharacterGraph(cwd, GRAPH_REL)
    expect(result.edges).toHaveLength(2)
    expect(result.edges.map(edge => edge.stages[0]?.type).sort()).toEqual(['亲族', '母女'])
  })

  it('表内明确有向的类型即使两端互相指向也不合并（师徒是两条独立单向量）', async () => {
    await writeCard('甲.md', cardFile([
      'id: jia', 'name: 甲', 'relations:', relation('e-a', 'yi', '师徒', 1),
    ]))
    await writeCard('乙.md', cardFile([
      'id: yi', 'name: 乙', 'relations:', relation('e-b', 'jia', '师徒', 1),
    ]))

    const result = await readCharacterGraph(cwd, GRAPH_REL)
    expect(result.edges).toHaveLength(2)
  })

  it('对称关系同 id 双写但两端分期不一致：仍按 id 合并为一条（同一关系的两处记录）', async () => {
    await writeCard('甲.md', cardFile([
      'id: jia', 'name: 甲', 'relations:', relation('e-same', 'yi', '母女', 1),
    ]))
    await writeCard('乙.md', cardFile([
      'id: yi', 'name: 乙', 'relations:', relation('e-same', 'jia', '母女', 9),
    ]))

    const result = await readCharacterGraph(cwd, GRAPH_REL)
    expect(result.edges).toHaveLength(1)
    expect(result.edges[0].stages[0]?.since).toBe(1)
  })

  it('非对称类型（师徒）：有向边，两端各写各的不合并', async () => {
    await writeCard('甲.md', cardFile([
      'id: jia', 'name: 甲', 'relations:', relation('e-a', 'yi', '师徒', 1),
    ]))
    await writeCard('乙.md', cardFile([
      'id: yi', 'name: 乙', 'relations:', relation('e-b', 'jia', '师徒', 1),
    ]))

    const result = await readCharacterGraph(cwd, GRAPH_REL)
    // 师徒在类型表里标为非对称 → 两条有向边（不按对称合并）
    expect(result.edges).toHaveLength(2)
    expect(result.edges.map(edge => edge.id).sort()).toEqual(['e-a', 'e-b'])
  })

  it('悬空引用与重复 id 报告；边 id 异对冲突保留两条', async () => {
    await writeCard('甲.md', cardFile([
      'id: same', 'name: 甲', 'relations:',
      relation('e-same', 'bing'),
      relation('e-same', 'yi2'),
    ]))
    await writeCard('乙.md', cardFile(['id: same', 'name: 乙']))
    await writeCard('丙.md', cardFile(['id: bing', 'name: 丙', 'relations:', relation('e-ghost', '不存在的id')]))
    await writeCard('丁.md', cardFile(['id: yi2', 'name: 丁']))

    const result = await readCharacterGraph(cwd, GRAPH_REL)

    expect(result.duplicateIds).toHaveLength(1)
    expect(result.duplicateIds[0].id).toBe('same')
    expect([...result.duplicateIds[0].paths].sort()).toEqual([
      `${DESIGN_DIR}/乙.md`,
      `${DESIGN_DIR}/甲.md`,
    ].sort())
    expect(result.unresolved).toEqual([{ sourcePath: `${DESIGN_DIR}/丙.md`, relationId: 'e-ghost', to: '不存在的id' }])
    // 甲的 e-same 指向两条不同的边对 → 冲突报告；两条边都保留
    expect([...result.edgeIdConflicts[0].pairs].sort()).toEqual(['same→bing', 'same→yi2'])
    const edgeTargets = result.edges.map(edge => edge.to).sort()
    expect(edgeTargets).toEqual(['bing', 'yi2'].sort())
  })

  it('子目录收录、自然序与非法卡片内容的错误传播', async () => {
    await mkdir(join(cwd, DESIGN_DIR, '子目录'), { recursive: true })
    await writeCard('c10.md', cardFile(['id: c10', 'name: c10']))
    await writeCard('c2.md', cardFile(['id: c2', 'name: c2']))
    await writeFile(join(cwd, DESIGN_DIR, '子目录', 'c1.md'), cardFile(['id: c1', 'name: c1']), 'utf-8')
    await writeFile(join(cwd, DESIGN_DIR, '子目录', '坏.md'), '---\nid: [\n---\n', 'utf-8')

    const result = await readCharacterGraph(cwd, GRAPH_REL)

    const paths = result.nodes.map(node => node.path)
    expect(new Set(paths)).toEqual(new Set([
      `${DESIGN_DIR}/c2.md`,
      `${DESIGN_DIR}/c10.md`,
      `${DESIGN_DIR}/子目录/c1.md`,
    ]))
    // 自然序：c2 排在 c10 之前（数字段按数值比较，非字典序）
    expect(paths.indexOf(`${DESIGN_DIR}/c2.md`)).toBeLessThan(paths.indexOf(`${DESIGN_DIR}/c10.md`))
    expect(result.broken.map(entry => entry.path)).toEqual([`${DESIGN_DIR}/子目录/坏.md`])
    expect(result.broken[0].errors[0]).toContain('YAML 语法错误')
  })

  it('单卡体积上限与卡片数量截断（constants.characterGraph 覆盖；体积闸门先于读盘）', async () => {
    await writeCard('小.md', cardFile(['id: xiao', 'name: 小']))
    // 1MB 量级：闸门在 stat 阶段就拒收，不会把整份内容读进内存再判
    await writeCard('大.md', cardFile(['id: da', 'name: 大', 'role: ' + '很'.repeat(350_000)]))
    setAppConstants({
      ...FACTORY,
      characterGraph: { ...FACTORY.characterGraph, maxCardBytes: 120, maxCards: 1 },
    } as AppConstants)

    const result = await readCharacterGraph(cwd, GRAPH_REL)

    expect(result.truncated).toBe(true)
    const brokenPaths = result.broken.map(entry => entry.path)
    // 截断只取自然序第一张（大.md），小.md 不参与；大.md 命中体积上限
    expect(brokenPaths).toEqual([`${DESIGN_DIR}/大.md`])
    expect(result.broken[0].errors[0]).toContain('超过单卡体积上限')
    expect(result.nodes).toEqual([])
  })

  it('只认 .md 角色卡：其它格式（.mind/.tl/.json/.rel/.txt）一律不进节点集', async () => {
    await writeCard('甲.md', cardFile(['id: jia', 'name: 甲']))
    await writeFile(join(cwd, DESIGN_DIR, '导图.mind'), '{"version":1}', 'utf-8')
    await writeFile(join(cwd, DESIGN_DIR, '轴.tl'), '{"version":1}', 'utf-8')
    await writeFile(join(cwd, DESIGN_DIR, '数据.json'), '{"a":1}', 'utf-8')
    await writeFile(join(cwd, DESIGN_DIR, '另一张图.rel'), '{"version":1}', 'utf-8')
    await writeFile(join(cwd, DESIGN_DIR, '正文.txt'), '正文', 'utf-8')

    const result = await readCharacterGraph(cwd, GRAPH_REL)

    expect(result.nodes.map(node => node.path)).toEqual([`${DESIGN_DIR}/甲.md`])
    expect(result.broken).toEqual([])
  })

  it('图文件 exclude 过滤节点：路径相对图目录、反斜杠归一、缺失/重复项照常回报', async () => {
    await writeCard('甲.md', cardFile(['id: jia', 'name: 甲']))
    await writeCard('乙.md', cardFile(['id: yi', 'name: 乙']))
    await writeCard('人物关系网.md', '关系梳理笔记，本该被排除。')
    await writeFile(join(cwd, GRAPH_REL), JSON.stringify({
      version: 1,
      exclude: ['./人物关系网.md', '人物关系网.md', '已删除.md'],
    }), 'utf-8')

    const result = await readCharacterGraph(cwd, GRAPH_REL)

    expect(result.nodes.map(node => node.card.id).sort()).toEqual(['jia', 'yi'])
    expect(result.edges).toEqual([])
    expect(result.excluded).toEqual(['人物关系网.md', '已删除.md'])
    // 被排除的文件不进节点集，也不出现在损坏报告里
    expect(result.broken).toEqual([])
  })

  it('图文件缺失或损坏时按不排除处理（画布另有源码面报错）', async () => {
    await writeCard('甲.md', cardFile(['id: jia', 'name: 甲']))
    await writeFile(join(cwd, GRAPH_REL), '{ 坏掉的 JSON', 'utf-8')
    const brokenGraph = await readCharacterGraph(cwd, GRAPH_REL)
    expect(brokenGraph.nodes.map(node => node.card.id)).toEqual(['jia'])
    expect(brokenGraph.excluded).toEqual([])

    await rmWithRetry(join(cwd, GRAPH_REL))
    const missingGraph = await readCharacterGraph(cwd, GRAPH_REL)
    expect(missingGraph.nodes.map(node => node.card.id)).toEqual(['jia'])
    expect(missingGraph.excluded).toEqual([])
  })

  it('图文件在小说根（dir = .）时扫描整棵树的 md', async () => {
    await writeFile(join(cwd, '关系图.rel'), '{ "version": 1 }\n', 'utf-8')
    await writeCard('甲.md', cardFile(['id: jia', 'name: 甲']))
    await writeFile(join(cwd, '根级.md'), cardFile(['id: root', 'name: 根级']), 'utf-8')
    await writeFile(join(cwd, '正文.txt'), '不是 md', 'utf-8')

    const result = await readCharacterGraph(cwd, '关系图.rel')

    expect(result.dir).toBe('.')
    const ids = result.nodes.map(node => node.card.id).sort()
    expect(ids).toEqual(['jia', 'root'])
  })
})
