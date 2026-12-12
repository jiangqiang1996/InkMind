// 角色关系图读取（单一入口）：图文件（.rel）所在目录的角色卡扫描 → front matter 解析 → 节点/边聚合。
//
// 图文件不承载数据：节点 = 目录（含子目录）下 .md 角色卡，边 = 各卡 relations 聚合去重（同 id 双写只算一条）。
// 图文件自身只提供两件事：画布取景（渲染层用）与排除清单 exclude（读侧在这里过滤，被排除的文件不进节点集）。
// 新增/修改关系永远改角色卡 front matter，不写 .rel。
// 读侧只做 IO 与聚合，不写盘；回写走 OUTLINE_APPLY 的单文件 CAS（mtime + sha256），本模块只负责读。
// 扫描上限/解析上限真源 constants.characterGraph；路径枚举经 dir-listing 的围栏与形态复核（安全相对路径）。
import { stat } from 'node:fs/promises'
import { basename, resolve } from 'node:path'
import { C } from '../../shared/app-config.js'
import { defaultCharacterCard, isSymmetricRelationType, readCharacterCard, relationTypeNames, splitCharacterCardFile } from '../../shared/character-card-format.js'
import { parseCharacterGraph } from '../../shared/character-graph-format.js'
import type {
  CharacterGraphBrokenEntry,
  CharacterGraphCardNode,
  CharacterGraphEdgeRecord,
  CharacterGraphReadResult,
  CharacterGraphUnresolvedEntry,
} from '../../shared/types/character-graph.js'
import { listTextFiles } from './dir-listing.js'
import { readOutline } from './outline-store.js'
import { filesystemPathKey } from './workspace-path-guard.js'
import { describeError } from '../../shared/error-text.js'

/** 读取关系图：扫描 graphPath 同级目录（含子目录）的全部 .md 角色卡并聚合投影。
 *  图文件的 exclude 清单在此过滤：路径相对图文件所在目录，大小写归一走
 *  filesystemPathKey 单一真源（Windows 与 macOS 默认文件系统都大小写不敏感）。 */
export async function readCharacterGraph(cwd: string, graphPath: string): Promise<CharacterGraphReadResult> {
  const limits = C().characterGraph
  const posix = graphPath.replace(/\\/g, '/')
  const slash = posix.lastIndexOf('/')
  const dir = slash === -1 ? '.' : posix.slice(0, slash)
  // 排除清单来自图文件自身。图文件缺失/损坏时按「不排除任何文件」处理：
  // 画布对损坏的 .rel 会切到源码面报错，读侧不因清单解析失败让整张图不可读。
  let excluded: string[] = []
  try {
    const graphRead = await readOutline(cwd, posix)
    const parsedGraph = parseCharacterGraph(graphRead.content)
    if (parsedGraph.ok) excluded = parsedGraph.doc.exclude
  } catch {
    excluded = []
  }
  const keyOf = filesystemPathKey
  const excludedKeys = new Set(excluded.map(keyOf))
  const graphRelative = (rel: string): string => {
    if (dir === '.') return rel
    const prefix = `${dir}/`
    return rel.startsWith(prefix) ? rel.slice(prefix.length) : rel
  }
  const files = (await listTextFiles(cwd, dir))
    .filter(rel => rel.toLowerCase().endsWith('.md'))
    .filter(rel => !excludedKeys.has(keyOf(graphRelative(rel))))
  const selected = files.slice(0, limits.maxCards)
  const truncated = files.length > selected.length

  const nodes: CharacterGraphCardNode[] = []
  const broken: CharacterGraphBrokenEntry[] = []
  const oversizeError = `超过单卡体积上限（${limits.maxCardBytes} 字节）`
  for (const rel of selected) {
    let content = ''
    let mtimeMs = 0
    let hash = ''
    try {
      // 体积闸门必须先于读盘：扫目录时逐张读整份文件，读回来再判上限意味着一个超大 .md
      // 已经整份进内存（角色设计目录放一份大文件即可拖垮画布加载），闸门形同虚设。
      // 磁盘字节数即 content 的 utf8 字节数，stat 判定与内容判定等价。
      if ((await stat(resolve(cwd, rel))).size > limits.maxCardBytes) {
        broken.push({ path: rel, errors: [oversizeError] })
        continue
      }
      const read = await readOutline(cwd, rel)
      content = read.content
      mtimeMs = read.mtimeMs
      hash = read.hash
    } catch (error) {
      broken.push({ path: rel, errors: [describeError(error)] })
      continue
    }
    const stem = basename(rel).replace(/\.[^.]+$/, '')
    const parsed = readCharacterCard(content, stem)
    if (parsed.state === 'invalid') {
      broken.push({ path: rel, errors: parsed.errors })
      continue
    }
    if (parsed.state === 'unregistered') {
      nodes.push({ path: rel, registered: false, card: defaultCharacterCard(stem), body: content, mtimeMs, hash, warnings: [] })
      continue
    }
    const parts = splitCharacterCardFile(content)
    nodes.push({ path: rel, registered: true, card: parsed.card, body: parts.body, mtimeMs, hash, warnings: parsed.warnings })
  }

  // 卡片 id 索引（重复 id 报告：投影以首个路径为准）
  const idToPaths = new Map<string, string[]>()
  for (const node of nodes) {
    const paths = idToPaths.get(node.card.id) ?? []
    paths.push(node.path)
    idToPaths.set(node.card.id, paths)
  }
  const duplicateIds = [...idToPaths.entries()]
    .filter(([, paths]) => paths.length > 1)
    .map(([id, paths]) => ({ id, paths }))
  const idSet = new Set(idToPaths.keys())

  // 边聚合：同 id 同对去重；对称类型（任一阶段为对称类型）双写两端按无序对合并；
  // 同 id 真异对记冲突（保留两条，渲染层按后缀区分）。
  //
  // 对称关系额外按「分期签名」合并：两端各自写一条同类型关系、但 id 不同（AI 生成的角色卡
  // 常见）时，按 id 去重会漏掉，画布上同一对角色出现两条完全重合的边与两份重复标签。
  // 签名只取 since/until/type（备注允许两端不同步），同签名即同一段关系。
  // 另：关系类型表之外的自定义类型（协作/提防/政敌…）如果两端互相指向且签名一致，
  // 也按对称关系合并——否则用户自定义的常见关系会一直画成两条重叠边。
  const stageSignature = (stages: readonly { since: number | null; until: number | null; type: string }[]): string =>
    stages
      .map(stage => `${stage.since ?? ''}~${stage.until ?? ''}~${stage.type}`)
      .sort()
      .join('|')
  const registeredTypes = new Set(relationTypeNames())
  const outgoingSignatures = new Map<string, string[]>()
  for (const node of nodes) {
    for (const relation of node.card.relations) {
      const key = `${node.card.id}→${relation.to}`
      const signatures = outgoingSignatures.get(key) ?? []
      signatures.push(stageSignature(relation.stages))
      outgoingSignatures.set(key, signatures)
    }
  }
  const hasReciprocalSignature = (from: string, to: string, signature: string): boolean =>
    outgoingSignatures.get(`${to}→${from}`)?.includes(signature) === true

  const edges: CharacterGraphEdgeRecord[] = []
  const edgeKeyToIndex = new Map<string, number>()
  const symmetricPairSignatures = new Map<string, Array<{ id: string; signature: string }>>()
  const edgeIdToPairs = new Map<string, Map<string, string>>()
  const unresolved: CharacterGraphUnresolvedEntry[] = []
  for (const node of nodes) {
    for (const relation of node.card.relations) {
      const signature = stageSignature(relation.stages)
      const stageTypes = relation.stages.map(stage => stage.type)
      // 互指推断只对「关系类型表之外的自定义类型」生效：师徒等表内明确有向的类型
      // 即使两端互相指向也仍是两条独立的单向关系，不能被合并掉。
      const symmetricKnown = stageTypes.some(type => isSymmetricRelationType(type))
      const hasKnownDirected = stageTypes.some(type => registeredTypes.has(type) && !isSymmetricRelationType(type))
      const hasUnknown = stageTypes.some(type => !registeredTypes.has(type))
      const symmetric = symmetricKnown ||
        (hasUnknown && !hasKnownDirected && hasReciprocalSignature(node.card.id, relation.to, signature))
      const displayPair = `${node.card.id}→${relation.to}`
      const pairKey = symmetric ? [node.card.id, relation.to].sort().join('⇄') : displayPair
      const pairs = edgeIdToPairs.get(relation.id) ?? new Map<string, string>()
      if (!pairs.has(pairKey)) pairs.set(pairKey, displayPair)
      edgeIdToPairs.set(relation.id, pairs)
      if (!idSet.has(relation.to)) {
        unresolved.push({ sourcePath: node.path, relationId: relation.id, to: relation.to })
        continue
      }
      if (symmetric) {
        const seen = symmetricPairSignatures.get(pairKey) ?? []
        if (seen.some(entry => entry.id === relation.id || entry.signature === signature)) continue
        seen.push({ id: relation.id, signature })
        symmetricPairSignatures.set(pairKey, seen)
      } else {
        const dedupeKey = `${relation.id}::${pairKey}`
        if (edgeKeyToIndex.has(dedupeKey)) continue
        edgeKeyToIndex.set(dedupeKey, edges.length)
      }
      edges.push({ id: relation.id, from: node.card.id, to: relation.to, stages: relation.stages, sourcePath: node.path })
    }
  }
  const edgeIdConflicts = [...edgeIdToPairs.entries()]
    .filter(([, pairs]) => pairs.size > 1)
    .map(([id, pairs]) => ({ id, pairs: [...pairs.values()] }))

  return { graphPath: posix, dir, nodes, edges, broken, unresolved, duplicateIds, edgeIdConflicts, excluded, truncated }
}
