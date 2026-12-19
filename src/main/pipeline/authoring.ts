import { createHash } from 'node:crypto'
import { open, type FileHandle } from 'node:fs/promises'
import { join } from 'node:path'
import type {
  PipelineAuthoringPhase,
  PipelineBlock,
  PipelineLoopBlock,
  PipelineRunParams,
  PipelineTaskBlock,
  PipelineUnitPlanSet,
  PipelineUnitResult,
  PipelineWorkSetSource,
} from '../../shared/types/pipeline.js'
import { C } from '../../shared/app-config.js'
import { effectiveChapterWords } from '../../shared/writing-range.js'
import { parseChapterNumber } from '../../shared/chapter-title.js'
import { hashString } from '../../shared/pipeline/fingerprint.js'
import { assembleWritePaths, hasUnresolvedPlaceholder, normalizeDeclaredPath } from '../../shared/pipeline/plan.js'
import { evaluateProgramCheck, type CheckFileSnapshot, type CheckFileTable } from '../../shared/pipeline/checks.js'
import { parseMindmap } from '../../shared/mindmap-format.js'
import { outlineFormatOf } from '../../shared/outline-formats.js'
import { parseTimeline } from '../../shared/timeline-format.js'
import { listOutlineFiles, listTextFiles } from '../fs/dir-listing.js'
import { filesystemPathKey } from '../fs/workspace-path-guard.js'
import { getChapterWordsSetting } from '../settings/runtime-settings.js'
import { compilePlan } from './compile.js'
import { readArtifactForWrite, readDeclaredArtifacts } from './checks-host.js'
import { resolveWorkSet } from './work-set-resolver.js'
import { writeLog } from '../logger.js'
import { describeError } from '../../shared/error-text.js'
import type { AuthoringDefinition } from './records.js'

const PHASE_ORDER: PipelineAuthoringPhase[] = ['worldview', 'characters', 'outline', 'body', 'review', 'publish']

interface PhaseAssessment {
  status: 'complete' | 'partial' | 'missing'
  reason: string
}

interface AssessmentReceipt {
  version: 1
  phases: Record<PipelineAuthoringPhase, PhaseAssessment>
  storyComplete: boolean
  nextAction: 'continue' | 'finish'
}

interface CompletionReceipt {
  version: 1
  complete: boolean
  unresolved: string[]
}

interface Inventory {
  paths: string[]
  files: CheckFileTable
  hash: string
  chapterOutlines: string[]
  body: Map<string, { path: string; passed: boolean; reason?: string }>
}

interface Structure {
  worldview: boolean
  characters: boolean
  outline: boolean
  body: boolean
  publish: boolean
  validBodies: number
  bodyIssues: string[]
}

export interface AuthoringPreparedGeneration {
  plan: PipelineUnitPlanSet
  selectedStages: PipelineAuthoringPhase[]
  batchIndex: number
  inventoryHash: string
  completionRequested: boolean
}

const ASSESSMENT_CONTRACT = `自动创作评估回执：先读取当前小说的实际文件与 设计/审阅报告.md（如存在），再只输出一个 JSON 代码块，不要输出其它正文。schema：
{"version":1,"phases":{"worldview":{"status":"complete|partial|missing","reason":"具体磁盘事实"},"characters":{"status":"complete|partial|missing","reason":"具体磁盘事实"},"outline":{"status":"complete|partial|missing","reason":"具体磁盘事实"},"body":{"status":"complete|partial|missing","reason":"具体磁盘事实"},"review":{"status":"complete|partial|missing","reason":"具体磁盘事实"},"publish":{"status":"complete|partial|missing","reason":"具体磁盘事实"}},"storyComplete":false,"nextAction":"continue|finish"}
status 只取 complete/partial/missing。reason 必须可核验。storyComplete 表示故事是否已经收束，不能由章节数量推断；nextAction=finish 仅当故事、正文审阅与发版准备都完时使用。`

const COMPLETION_CONTRACT = `自动创作完成核验回执：逐项读取当前磁盘上的设计、大纲、正文与发版产物，只输出一个 JSON 代码块，不要输出其它正文。schema：
{"version":1,"complete":false,"unresolved":["尚未解决的具体事项"]}
不得仅凭章节数量或文件存在宣称完成。残缺正文、未解决的关键矛盾、故事尚未收束、发版资料缺失都必须 complete=false 并写入 unresolved。`

const CONTINUATION_GOAL = `持续创作纪律：先读取目标及关联的现有文件；保留已经正确的内容，继续补完半成品，只填真实缺口。除非现有内容错误或与更高优先级产物冲突，不得整体重写或删除有效工作。`

function recordOf(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${label}不是对象`)
  return value as Record<string, unknown>
}

function parseReceiptJson(content: string): unknown {
  const fenced = [...content.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)].map(match => match[1]!.trim())
  if (fenced.length > 1) throw new Error('回执包含多个 JSON 代码块')
  const candidate = fenced[0] ?? content.trim()
  try { return JSON.parse(candidate) as unknown } catch (error) { throw new Error(`回执 JSON 损坏：${describeError(error)}`) }
}

function validateAssessment(raw: unknown): AssessmentReceipt {
  const receipt = recordOf(raw, '评估回执')
  if (receipt.version !== 1 || typeof receipt.storyComplete !== 'boolean' || (receipt.nextAction !== 'continue' && receipt.nextAction !== 'finish')) {
    throw new Error('评估回执版本或完成字段无效')
  }
  if (receipt.nextAction === 'finish' && !receipt.storyComplete) throw new Error('评估回执在故事未完成时要求结束')
  const phases = recordOf(receipt.phases, '评估回执 phases')
  const normalized = {} as Record<PipelineAuthoringPhase, PhaseAssessment>
  for (const phase of PHASE_ORDER) {
    const value = recordOf(phases[phase], `评估回执 ${phase}`)
    if ((value.status !== 'complete' && value.status !== 'partial' && value.status !== 'missing') || typeof value.reason !== 'string' || value.reason.trim() === '') {
      throw new Error(`评估回执 ${phase} 状态或原因无效`)
    }
    normalized[phase] = { status: value.status, reason: value.reason.trim() }
  }
  if (receipt.storyComplete && PHASE_ORDER.some(phase => normalized[phase].status !== 'complete')) {
    throw new Error('storyComplete=true 要求六阶段均为 complete')
  }
  return { version: 1, phases: normalized, storyComplete: receipt.storyComplete, nextAction: receipt.nextAction }
}

function validateCompletion(raw: unknown): CompletionReceipt {
  const receipt = recordOf(raw, '完成核验回执')
  if (receipt.version !== 1 || typeof receipt.complete !== 'boolean' || !Array.isArray(receipt.unresolved)
    || receipt.unresolved.length > C().pipeline.itemsMaxLength
    || receipt.unresolved.some(item => typeof item !== 'string' || item.trim() === '')) {
    throw new Error('完成核验回执版本、完成字段或未决事项无效')
  }
  const unresolved = receipt.unresolved.map(item => (item as string).trim())
  if (receipt.complete && unresolved.length > 0) throw new Error('完成核验回执同时声明完成与未决事项')
  if (!receipt.complete && unresolved.length === 0) throw new Error('完成核验回执未完成但没有未决事项')
  return { version: 1, complete: receipt.complete, unresolved }
}

function assessmentOf(value: unknown): AssessmentReceipt | undefined {
  return value === undefined || value === null ? undefined : validateAssessment(value)
}

function completionOf(value: unknown): CompletionReceipt | undefined {
  return value === undefined || value === null ? undefined : validateCompletion(value)
}

function filePasses(path: string, snapshot: CheckFileSnapshot | undefined): boolean {
  if (!snapshot?.exists) return false
  if (path.endsWith('/')) return evaluateProgramCheck({ kind: 'dir-nonempty', path }, new Map([[path, snapshot]])).passed
  const format = outlineFormatOf(path)
  if (format === 'mind' && (snapshot.content === undefined || !parseMindmap(snapshot.content).ok)) return false
  if (format === 'timeline' && (snapshot.content === undefined || !parseTimeline(snapshot.content).ok)) return false
  const table = new Map([[path, snapshot]])
  return evaluateProgramCheck({ kind: 'file-nonempty', path, minWords: 1 }, table).passed
    && evaluateProgramCheck({ kind: 'no-placeholder', path, patterns: [...C().pipeline.autoChecks.placeholderPatterns] }, table).passed
}

function bodyPathOf(outlinePath: string): string {
  const rel = outlinePath.slice(C().dirNames.chapterOutline.length + 1).replace(/\.[^./]+$/, '')
  return `${C().dirNames.mainText}/${rel}${C().dirNames.bodyFileExt}`
}

function outlineLabel(path: string): string {
  return path.slice(C().dirNames.chapterOutline.length + 1).replace(/\.[^./]+$/, '')
}

async function chapterWords() {
  try { return effectiveChapterWords(await getChapterWordsSetting()) } catch { return effectiveChapterWords(null) }
}

/** 库存指纹读取完整字节流，不能复用验收快照的 artifactReadMaxBytes 前缀。 */
async function inventoryFileDigest(cwd: string, path: string): Promise<string | null> {
  let handle: FileHandle
  try {
    handle = await open(join(cwd, path), 'r')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
  const digest = createHash('sha256')
  const chunk = Buffer.alloc(C().pipeline.artifactReadMaxBytes)
  try {
    for (;;) {
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, null)
      if (bytesRead === 0) break
      digest.update(chunk.subarray(0, bytesRead))
    }
  } finally {
    await handle.close()
  }
  return digest.digest('hex')
}

async function readInventory(cwd: string): Promise<Inventory> {
  const dirs = C().dirNames
  const [design, main, volumes, chapters, bodies, threads] = await Promise.all([
    // 设计目录同时含文本设计稿与 .mind/.tl 图格式（世界观/时间轴）：只查文本口径会漏认
    // 已产出的图格式产物，规划器反复重选世界观阶段直至 noProgressLimit。
    Promise.all([
      listTextFiles(cwd, `${dirs.design}/`),
      listOutlineFiles(cwd, `${dirs.design}/`),
    ]).then(([text, outline]) => [...new Set([...text, ...outline])].sort()),
    listOutlineFiles(cwd, `${dirs.mainOutline}/`),
    listOutlineFiles(cwd, `${dirs.volumeOutline}/`),
    listOutlineFiles(cwd, `${dirs.chapterOutline}/`),
    listTextFiles(cwd, `${dirs.mainText}/`),
    listTextFiles(cwd, `${dirs.foreshadow}/`),
  ])
  const paths = [...new Set([...design, ...main, ...volumes, ...chapters, ...bodies, ...threads])].sort()
  const artifacts = await readDeclaredArtifacts(cwd, paths)
  const files = new Map<string, CheckFileSnapshot>(artifacts)
  // 图格式的结构判定必须交给 shared schema 解析完整文档，不能解析验收读取的截断前缀。
  for (const path of paths) {
    const format = outlineFormatOf(path)
    if (format === 'mind' || format === 'timeline') files.set(path, await readArtifactForWrite(cwd, path))
  }
  const fingerprint: string[] = []
  for (const path of paths) {
    const snapshot = artifacts.get(path) ?? { exists: false }
    try {
      const digest = await inventoryFileDigest(cwd, path)
      fingerprint.push(JSON.stringify([path, snapshot.exists, snapshot.truncated === true, digest]))
    } catch (error) {
      writeLog('warn', 'pipeline', `authoring_inventory_hash_failed path=${path} detail=${describeError(error)}`)
      throw error
    }
  }
  const chapterOutlines = chapters.filter(path => parseChapterNumber(path.slice(path.lastIndexOf('/') + 1)) !== null)
  const range = await chapterWords()
  const body = new Map<string, { path: string; passed: boolean; reason?: string }>()
  for (const outline of chapterOutlines) {
    const path = bodyPathOf(outline)
    const snapshot = files.get(path) ?? { exists: false }
    const table = new Map([[path, snapshot]])
    const verdicts = [
      evaluateProgramCheck({ kind: 'file-nonempty', path, minWords: 1 }, table),
      evaluateProgramCheck({ kind: 'no-placeholder', path, patterns: [...C().pipeline.autoChecks.placeholderPatterns] }, table),
      evaluateProgramCheck({ kind: 'body-format' }, table),
      evaluateProgramCheck({ kind: 'word-count', min: range.min, max: range.max }, table),
    ]
    const failed = verdicts.find(verdict => !verdict.passed)
    body.set(outline, { path, passed: failed === undefined, ...(failed?.reason ? { reason: failed.reason } : {}) })
  }
  return { paths, files, hash: hashString(fingerprint.join('\n')), chapterOutlines, body }
}

function collectTasks(blocks: readonly PipelineBlock[]): PipelineTaskBlock[] {
  const tasks: PipelineTaskBlock[] = []
  for (const block of blocks) {
    if (block.enabled === false) continue
    if (block.kind === 'task') tasks.push(block)
    else tasks.push(...collectTasks(block.children))
  }
  return tasks
}

function fixedArtifactPaths(blocks: readonly PipelineBlock[], input?: string): string[] {
  const paths = new Set<string>()
  for (const task of collectTasks(blocks)) {
    if (task.mode === 'readonly') continue
    for (const path of assembleWritePaths(task.writes, undefined, input ?? '')) {
      if (!hasUnresolvedPlaceholder(path)) paths.add(normalizeDeclaredPath(path, '产物路径'))
    }
  }
  return [...paths]
}

function fixedArtifactsPass(blocks: readonly PipelineBlock[], inventory: Inventory, input?: string): boolean {
  return fixedArtifactPaths(blocks, input).every(path => path.endsWith('/')
    ? inventory.paths.some(candidate => candidate.startsWith(path) && filePasses(candidate, inventory.files.get(candidate)))
    : filePasses(path, inventory.files.get(path)))
}

function structureOf(definition: AuthoringDefinition, inventory: Inventory, input?: string): Structure {
  const dirs = C().dirNames
  const stageBlocks = (phase: PipelineAuthoringPhase): PipelineBlock[] => {
    const stage = definition.authoring.stages.find(item => item.phase === phase)
    if (!stage) return []
    const ids = new Set(stage.blockIds)
    const walk = (blocks: readonly PipelineBlock[]): PipelineBlock[] => blocks.flatMap(block => {
      if (block.enabled === false) return []
      if (ids.has(block.id)) return [block]
      return block.kind === 'task' ? [] : walk(block.children)
    })
    return walk(definition.blocks)
  }
  const worldviewPaths = inventory.paths.filter(path => path.startsWith(`${dirs.design}/${dirs.worldview}/`))
  const characterStage = stageBlocks('characters')
  const characterRoot = `${dirs.design}/${dirs.characterDesign}/`
  const characterIndexPath = filesystemPathKey(`${characterRoot}${dirs.characterIndexFile}`)
  const characterCards = inventory.paths.filter(path => path.startsWith(characterRoot)
    && path.toLowerCase().endsWith(dirs.defaultFileExt.toLowerCase()) && filesystemPathKey(path) !== characterIndexPath)
  const mainOutlines = inventory.paths.filter(path => path.startsWith(`${dirs.mainOutline}/`))
  const bodyIssues = [...inventory.body.values()].filter(item => !item.passed).map(item => `${item.path}：${item.reason ?? '未通过正文硬门禁'}`)
  const validBodies = [...inventory.body.values()].filter(item => item.passed).length
  return {
    worldview: worldviewPaths.some(path => filePasses(path, inventory.files.get(path))) && fixedArtifactsPass(stageBlocks('worldview'), inventory, input),
    characters: characterCards.some(path => filePasses(path, inventory.files.get(path))) && fixedArtifactsPass(characterStage, inventory, input),
    outline: mainOutlines.some(path => filePasses(path, inventory.files.get(path)))
      && inventory.chapterOutlines.length > 0
      && inventory.chapterOutlines.every(path => filePasses(path, inventory.files.get(path))),
    body: inventory.chapterOutlines.length > 0 && inventory.chapterOutlines.every(path => inventory.body.get(path)?.passed),
    publish: fixedArtifactPaths(stageBlocks('publish'), input).length > 0 && fixedArtifactsPass(stageBlocks('publish'), inventory, input),
    validBodies,
    bodyIssues,
  }
}

function stageFor(definition: AuthoringDefinition, phase: PipelineAuthoringPhase): PipelineBlock[] {
  const stage = definition.authoring.stages.find(item => item.phase === phase)
  if (!stage) throw new Error(`自动创作缺少 ${phase} 阶段配置`)
  const byId = new Map<string, PipelineBlock>()
  const walk = (blocks: readonly PipelineBlock[]): void => {
    for (const block of blocks) {
      byId.set(block.id, block)
      if (block.kind !== 'task') walk(block.children)
    }
  }
  walk(definition.blocks)
  return stage.blockIds.map(id => {
    const block = byId.get(id)
    if (!block || block.enabled === false) throw new Error(`自动创作 ${phase} 阶段区块不可用：${id}`)
    return structuredClone(block)
  })
}

function receiptTask(definition: AuthoringDefinition, role: 'assessment' | 'completion'): PipelineTaskBlock {
  const id = role === 'assessment' ? definition.authoring.assessmentBlockId : definition.authoring.completionBlockId
  const task = collectTasks(definition.blocks).find(item => item.id === id)
  if (!task) throw new Error(`自动创作回执区块不存在：${id}`)
  const context = role === 'assessment'
    ? ASSESSMENT_CONTRACT
    : COMPLETION_CONTRACT
  return { ...structuredClone(task), goal: `${task.goal}\n\n${context}` }
}

function rotate<T>(items: readonly T[], offset: number): T[] {
  if (items.length === 0) return []
  const normalized = ((offset % items.length) + items.length) % items.length
  return [...items.slice(normalized), ...items.slice(0, normalized)]
}

async function prepareStageBlocks(
  blocks: readonly PipelineBlock[],
  phase: PipelineAuthoringPhase,
  batchSize: number,
  inventory: Inventory,
  generation: number,
  semanticPartial: boolean,
  cwd: string,
  nestedLoop = false,
  scope: readonly string[] = [],
  scopeKinds: readonly PipelineWorkSetSource['kind'][] = [],
): Promise<PipelineBlock[]> {
  const incompleteOutlines = inventory.chapterOutlines.filter(path => !filePasses(path, inventory.files.get(path)))
  const incompleteBodies = inventory.chapterOutlines.filter(path => !inventory.body.get(path)?.passed)
  const selectChapters = (incomplete: readonly string[]): Array<{ label: string; path: string }> => {
    let selected = incomplete
    if (incomplete.length === 0 && semanticPartial) {
      selected = rotate(inventory.chapterOutlines, (generation - 1) * batchSize).slice(0, batchSize)
    }
    return selected.map(path => ({ label: outlineLabel(path), path }))
  }
  return Promise.all(blocks.map(async block => {
    if (block.kind === 'task') {
      if (block.mode === 'readonly') return structuredClone(block)
      return { ...structuredClone(block), goal: `${block.goal}\n\n${CONTINUATION_GOAL}` }
    }
    if (block.kind === 'group') {
      return {
        ...structuredClone(block),
        children: await prepareStageBlocks(block.children, phase, batchSize, inventory, generation, semanticPartial, cwd, nestedLoop, scope, scopeKinds),
      }
    }
    if (nestedLoop && (phase === 'body' || phase === 'outline') && block.source.kind === 'chapters' && block.source.from === 'outline') {
      throw new Error(`自动创作 ${phase} 阶段的章节循环必须位于阶段顶层，不能嵌套在其它循环中`)
    }
    const loop: PipelineLoopBlock = {
      ...structuredClone(block),
      children: await prepareStageBlocks(block.children, phase, batchSize, inventory, generation, semanticPartial, cwd, true, scope, scopeKinds),
    }
    // 作者显式写了起点（第 M 项起 / 后 N 项）：批量缩减只压数量，保留起点语义；
    // 只写 from 不给 limit 时同样以 batchSize 封顶，不能让无 limit 绕过单代批量上限。
    const authoredStart = loop.select?.from
    const authoredCount = loop.select?.limit
    loop.select = {
      ...loop.select,
      ...(authoredStart !== undefined ? { from: authoredStart } : {}),
      limit: Math.min(authoredCount ?? batchSize, batchSize),
    }
    if (loop.select.only === undefined) loop.select.only = phase === 'body' ? 'unsatisfied' : 'missing'
    if (phase === 'body' && loop.source.kind === 'chapters' && loop.source.from === 'outline') {
      loop.source = { kind: 'chapter-items', items: selectChapters(incompleteBodies) }
      loop.select = { only: 'all', limit: batchSize }
    } else if (phase === 'outline' && loop.source.kind === 'chapters' && loop.source.from === 'outline') {
      loop.source = { kind: 'chapter-items', items: selectChapters(incompleteOutlines) }
      loop.select = { only: 'all', limit: batchSize }
    } else if (semanticPartial) {
      const loopBatchSize = loop.select.limit ?? batchSize
      if (loop.source.kind === 'items') {
        loop.source = { ...loop.source, items: rotate(loop.source.items, (generation - 1) * loopBatchSize).slice(0, loopBatchSize) }
        // 轮转后的 source 已是本代切片：残留 from 会把已切片子集再次从旧起点截断（常为空集）
        delete loop.select.from
        loop.select.limit = loopBatchSize
      } else if (loop.source.kind === 'chapter-items') {
        loop.source = { ...loop.source, items: rotate(loop.source.items, (generation - 1) * loopBatchSize).slice(0, loopBatchSize) }
        delete loop.select.from
        loop.select.limit = loopBatchSize
      } else if (loop.source.kind === 'catalog') {
        const resolved = await resolveWorkSet(loop.source, { only: 'all' }, undefined, {
          cwd, scope, scopeKinds, isSatisfied: () => true,
        }, [loop.id])
        const selected = rotate(resolved.items, (generation - 1) * loopBatchSize).slice(0, loopBatchSize)
        loop.source = { kind: 'items', items: selected.map(item => item.label) }
        delete loop.select.from
        loop.select.limit = loopBatchSize
      } else {
        // 文件/清单/卷/章节源保留原 kind：轮转交给 missing/unsatisfied 的磁盘判定逐代推进，
        // 不能冻结成 chapter-items，否则会改变章节域注入与卷作用域。
        if (loop.select.only === 'all') loop.select.only = phase === 'body' ? 'unsatisfied' : 'missing'
      }
    }
    return loop
  }))
}

async function estimateUnits(blocks: readonly PipelineBlock[], cwd: string): Promise<number> {
  const count = async (nodes: readonly PipelineBlock[], scope: string[], scopeKinds: PipelineWorkSetSource['kind'][]): Promise<number> => {
    let total = 0
    for (const block of nodes) {
      if (block.enabled === false) continue
      if (block.kind === 'task') { total++; continue }
      if (block.kind === 'group') { total += await count(block.children, scope, scopeKinds); continue }
      // 与编译期同口径：不在估算侧补 unitConcurrency 默认 limit（那会让估算范围与真实编译不一致）
      const resolved = await resolveWorkSet(block.source, { ...block.select, only: 'all' }, undefined, {
        cwd,
        scope,
        scopeKinds,
        isSatisfied: () => true,
      }, [block.id])
      for (const item of resolved.items) {
        total += await count(block.children, [...scope, item.label], [...scopeKinds, block.source.kind])
        if (total > C().dsh.workflow.maxTotalAgents) return total
      }
    }
    return total
  }
  return count(blocks, [], [])
}

type PhaseSelection = PipelineAuthoringPhase[] | 'verify' | 'done'

const UNRESOLVED_PHASE_PATTERNS: Array<[PipelineAuthoringPhase, RegExp]> = [
  ['worldview', /世界观|设定|世界规则/], ['characters', /角色|人物|关系/],
  ['outline', /大纲|剧情|故事|结局|收束|伏笔/], ['body', /正文|章节|字数|格式|文本/],
  ['publish', /封面|发版|发布|出版/],
]

function phasesForUnresolved(completion: CompletionReceipt): PipelineAuthoringPhase[] {
  const selected = new Set<PipelineAuthoringPhase>()
  for (const issue of completion.unresolved) {
    const matches = UNRESOLVED_PHASE_PATTERNS.filter(([, pattern]) => pattern.test(issue)).map(([phase]) => phase)
    for (const phase of matches.length > 0 ? matches : ['review'] as const) selected.add(phase)
  }
  return PHASE_ORDER.filter(phase => selected.has(phase))
}

function selectPhase(structure: Structure, assessment: AssessmentReceipt | undefined, completion: CompletionReceipt | undefined): PhaseSelection {
  const ready = assessment?.storyComplete === true
    && assessment.phases.review.status === 'complete'
    && structure.worldview && structure.characters && structure.outline && structure.body && structure.publish
  if (completion?.complete && ready) return 'done'
  if (!structure.worldview || assessment?.phases.worldview.status !== 'complete') return ['worldview']
  if (!structure.characters || assessment?.phases.characters.status !== 'complete') return ['characters']
  if (!structure.outline) return ['outline']
  if (!structure.body) return ['body']
  if (!assessment?.storyComplete) return ['outline']
  if (assessment.phases.review.status !== 'complete') return ['review']
  if (!structure.publish) return ['publish']
  if (completion === undefined) return 'verify'
  return phasesForUnresolved(completion)
}

function prefixPlan(plan: PipelineUnitPlanSet, generation: number): PipelineUnitPlanSet {
  const prefix = `g${generation}::`
  const rename = (key: string): string => `${prefix}${key}`
  for (const unit of plan.units) unit.key = rename(unit.key)
  return {
    ...plan,
    generation,
    edges: plan.edges.map(([from, to]) => [rename(from), rename(to)]),
  }
}

function markReceipts(plan: PipelineUnitPlanSet, definition: AuthoringDefinition, completionRequested: boolean): void {
  for (const unit of plan.units) {
    if (unit.task.id === definition.authoring.assessmentBlockId) unit.authoringReceipt = 'assessment'
    if (unit.task.id === definition.authoring.completionBlockId) unit.authoringReceipt = 'completion'
    if (completionRequested && unit.authoringReceipt === 'assessment') throw new Error('完成核验代不能包含评估回执')
  }
}

function emptyGeneration(generation: number, inventoryHash: string): AuthoringPreparedGeneration {
  return {
    plan: { units: [], edges: [], warnings: [], estimate: { unitCount: 0, modelCallEstimate: 0, chapters: [] }, generation },
    selectedStages: [],
    batchIndex: 0,
    inventoryHash,
    completionRequested: false,
  }
}

export const authoringPlanner = {
  authoringUnitPrefix(generation: number): string {
    return `g${generation}::`
  },

  async authoringInventoryHash(cwd: string): Promise<string> {
    return (await readInventory(cwd)).hash
  },

  async parseAuthoringReceipt(cwd: string, result: PipelineUnitResult): Promise<unknown> {
    if (!result.reportPath) throw new Error(`回执单元缺少完整报告路径：${result.key}`)
    const snapshot = await readArtifactForWrite(cwd, result.reportPath)
    if (!snapshot.exists || snapshot.content === undefined) throw new Error(`回执报告不可读：${result.reportPath}`)
    const raw = parseReceiptJson(snapshot.content)
    try {
      const receipt = recordOf(raw, '自动创作回执')
      if (Object.hasOwn(receipt, 'phases')) return validateAssessment(receipt)
      if (Object.hasOwn(receipt, 'complete') || Object.hasOwn(receipt, 'unresolved')) return validateCompletion(receipt)
      throw new Error('无法识别回执类型')
    } catch (error) {
      throw new Error(`回执 schema 无效：${describeError(error)}`)
    }
  },

  async prepareAuthoringGeneration(
    definition: AuthoringDefinition,
    cwd: string,
    agentDir: string,
    params: PipelineRunParams,
    priorAssessment?: unknown,
    priorCompletion?: unknown,
    generation = 1,
  ): Promise<AuthoringPreparedGeneration> {
    const assessment = assessmentOf(priorAssessment)
    const completion = completionOf(priorCompletion)
    const inventory = await readInventory(cwd)
    const structure = structureOf(definition, inventory, params.input)
    const phase = selectPhase(structure, assessment, completion)
    writeLog('info', 'pipeline', `authoring_plan generation=${generation} phase=${Array.isArray(phase) ? phase.join(',') : phase} files=${inventory.paths.length} bodies=${structure.validBodies}/${inventory.chapterOutlines.length} hash=${inventory.hash}`)
    if (phase === 'done') return emptyGeneration(generation, inventory.hash)

    const verificationOnly = phase === 'verify'
    const selectedPhases = verificationOnly ? [] : phase
    const batchSizes = new Map(selectedPhases.map(item => {
      const stage = definition.authoring.stages.find(entry => entry.phase === item)
      if (!stage) throw new Error(`自动创作缺少 ${item} 阶段配置`)
      return [item, stage.batchSize]
    }))
    const completionRequested = completion !== undefined || verificationOnly
    let blocks: PipelineBlock[] = []
    for (;;) {
      const selected = (await Promise.all(selectedPhases.map(item => prepareStageBlocks(
        stageFor(definition, item), item, batchSizes.get(item)!, inventory, generation,
        assessment?.phases[item].status === 'partial' || (completion?.complete === false && (item === 'body' || item === 'outline')),
        cwd,
      )))).flat()
      if (verificationOnly) {
        blocks = [receiptTask(definition, 'completion')]
      } else if (completionRequested) {
        blocks = [...selected, receiptTask(definition, 'completion')]
      } else {
        blocks = [...selected, receiptTask(definition, 'assessment')]
      }
      const estimate = await estimateUnits(blocks, cwd)
      if (estimate <= C().dsh.workflow.maxTotalAgents) break
      const reducible = [...batchSizes].filter(([, size]) => size > 1).sort((a, b) => b[1] - a[1])[0]
      if (!reducible) throw new Error(`${selectedPhases.join('/')} 阶段即使批量为 1 也超过单轮 workflow 上限 ${C().dsh.workflow.maxTotalAgents}`)
      batchSizes.set(reducible[0], Math.floor(reducible[1] / 2))
      writeLog('warn', 'pipeline', `authoring_batch_reduced generation=${generation} phases=${selectedPhases.join(',')} batch=${reducible[0]}:${batchSizes.get(reducible[0])} estimate=${estimate}`)
    }

    const compiled = await compilePlan({
      ...definition,
      id: `${definition.id}-g${generation}`,
      blocks,
      authoring: undefined,
    }, cwd, { ...(params.input !== undefined ? { input: params.input } : {}) }, { agentDir })
    const plan = prefixPlan(compiled.plan, generation)
    markReceipts(plan, definition, completionRequested)
    const stageLabel = selectedPhases.join('/')
    const batchLabel = selectedPhases.map(item => `${item}:${batchSizes.get(item)}`).join('、')
    if (plan.units.length > C().dsh.workflow.maxTotalAgents) throw new Error(`${stageLabel} 阶段编译结果超过单轮 workflow 上限`)
    const hasWrite = plan.units.some(unit => !unit.readonly)
    if (!hasWrite && !selectedPhases.includes('review') && !verificationOnly) throw new Error(`${stageLabel} 阶段没有可写单元，无法消除当前缺口`)
    if (completionRequested && plan.units.filter(unit => unit.authoringReceipt === 'completion').length !== 1) {
      throw new Error('完成核验代缺少唯一 completion 回执单元')
    }
    if (!completionRequested && plan.units.filter(unit => unit.authoringReceipt === 'assessment').length !== 1) {
      throw new Error('自动创作代缺少唯一 assessment 回执单元')
    }
    let generationWarning: string
    if (verificationOnly) {
      generationWarning = `自动创作第 ${generation} 代：结构与故事已就绪，执行最终完成核验`
    } else if (selectedPhases.length === 1) {
      generationWarning = `自动创作第 ${generation} 代：${stageLabel} 阶段，批量 ${batchSizes.get(selectedPhases[0]!)}；完成后再读盘规划下一代`
    } else {
      generationWarning = `自动创作第 ${generation} 代：${stageLabel} 阶段，批量 ${batchLabel}；完成后再读盘规划下一代`
    }
    plan.warnings.push({ blockPath: [], message: generationWarning })
    return {
      plan,
      selectedStages: verificationOnly ? ['review'] : selectedPhases,
      batchIndex: selectedPhases.includes('body') ? structure.validBodies : 0,
      inventoryHash: inventory.hash,
      completionRequested,
    }
  },
}
