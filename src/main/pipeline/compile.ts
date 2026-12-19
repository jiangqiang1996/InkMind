// 单元计划编译器（编排语义的唯一真源）
//
// 输入：区块树 + 运行参数 + 一次读盘；输出：静态单元计划（units + edges + fingerprints + estimate）。
// 三条边界：
//   1. 编排语义全在这里——合法性、依赖推导、范围控制、指纹、输入与判定的派生，跑模型之前全部完成；
//   2. 循环展开只做一次：工作项集在编译期求值并冻结，运行期不再枚举（避免边跑边变导致单元键漂移）；
//   3. 边的来源只有三条（全部来自作者意图）：顺序边、parallel 分组无边、循环 concurrency=1 相邻项成链。
//
// 派生语义（作者不配置，编译期按单元形态自动决定）：
//   - reads：章节域单元（父循环来源为 chapters/manifest/volumes，或任一产物落在 正文/）
//     自动注入写作上下文四件；
//   - acceptance：逐条产物派生硬门禁 file-exists / file-nonempty / no-placeholder（目录产物为 dir-nonempty）；
//     章节正文单元再追 body-format / word-count（写作参数区间）；风格指标 body-readability / ai-flavor
//     只记 advisory，不阻断；不再自动挂 semantic / consistency。
//
// 依赖推导的单一机制：入边不在父级补推——子树编译时把「前段/外层的 Span」作为
//   cursor.incoming 传入，叶子（compileTask）在建表时统一推入「incoming.lasts → 本键」。
// 每个子树编译后交回末键集合 Span{lasts[]}，父级按：
//   顺序 → 前段 lasts 即后段 incoming（逐段递推）；parallel → 各分支都以外层 incoming 开跑、
//   段间无边，末键取全部分支的并集（下游等所有项）；
//   循环串行 → 上一项 lasts 连下一项（滚动续写）；循环并行 → 每一项都接外层入边。
// 由此「嵌套多深」都不需要特判，也就没有「顺序边与相邻链交叉成环」的结构性可能。
import type {
  PipelineBlock,
  PipelineCheck,
  PipelineDefinition,
  PipelineGroupBlock,
  PipelineLoopBlock,
  PipelinePlanWarning,
  PipelineRunParams,
  PipelineTaskBlock,
  PipelineAcceptanceContract,
  PipelineStyleMetric,
  PipelineUnitPlan,
  PipelineUnitPlanSet,
  PipelineUnitResult,
  PipelineWorkItem,
  PipelineWorkSetSelect,
  PipelineWorkSetSource,
} from '../../shared/types/pipeline.js'
import { C, compiledRegex } from '../../shared/app-config.js'
import { scriptBodyPathForOutline } from '../../shared/script-format.js'
import { filesystemPathKey, isInkmindPathSegment } from '../fs/workspace-path-guard.js'
import { join } from 'node:path'
import { readFile } from 'node:fs/promises'
import { workflowAgentCeiling } from './workflow-script.js'
import {
  assembleGoal,
  assembleWritePaths,
  assertUniqueBlockIds,
  blockTreeDepth,
  isRelativeWorkspacePath,
  normalizeDeclaredPath,
  primaryArtifactOf,
  unitKeyOf,
} from '../../shared/pipeline/plan.js'
import { planFingerprintOf, hashString } from '../../shared/pipeline/fingerprint.js'
import { parseChapterNumber } from '../../shared/chapter-title.js'
// 硬门禁与风格指标由本文件派生；模型审阅不再是编译期判定项。
import { effectiveChapterWords, type WordRange } from '../../shared/writing-range.js'
import { toWorkItem, type WorkItemCandidate } from '../../shared/pipeline/work-sets.js'
import { writeLog } from '../logger.js'
import { declaredArtifactPaths, resolveWorkSet } from './work-set-resolver.js'
import { writePathsConflict } from './path-lock.js'
import { fingerprintInputs, resolveDeclaredInputs, type InputContext } from './inputs.js'
import { bodyCheckContext, evaluateChecks, readDeclaredArtifacts, summarizeChecks } from './checks-host.js'
import type { CheckBodyContext } from '../../shared/pipeline/checks.js'
import { getChapterWordsSetting } from '../settings/runtime-settings.js'
import { assertBlockAgentsRegistered } from './definition-store.js'

import { describeError } from '../../shared/error-text.js'

/** 声明式路径是否落在 .inkmind（按文件系统身份归一，Win32 的大小写/尾随点变体不得漏判） */
function isConfigRelativePath(path: string): boolean {
  return path.split(/[\\/]+/).some(isInkmindPathSegment)
}
/** 影响产出的配置指纹：模型绑定/供应商目录/人设/自定义代理/工具与技能绑定。
 *  这些文件任一变化都会改变单元实际用的模型与提示词，旧指纹不得复用。 */
async function configFingerprint(agentDir: string | undefined): Promise<string> {
  if (!agentDir) return ''
  const files = [
    C().paths.modelsFile,
    C().paths.modelBindingsFile,
    C().paths.agentPresetsFile,
    C().paths.customAgentsFile,
    C().paths.toolBindingsFile,
    C().paths.skillBindingsFile,
  ]
  const contents = await Promise.all(files.map(file => readFile(join(agentDir, file), 'utf-8').catch(() => '')))
  return hashString(files.map((file, index) => `${file}\n${contents[index]}`).join('\n'))
}

/** 编译产物：静态计划（声明式产物快照只服务编译期判定，不随计划传入运行期）。 */
export interface CompiledPlan {
  plan: PipelineUnitPlanSet
}

/** 子树产出的依赖推导区间：只回交末键集合。
 *  入边由子树编译时的 `cursor.incoming` 携带、叶子统一推入；parallel 结构必须交回多个
 *  末键的并集，否则「并行分组/并行循环的其余分支」会被下游提前越过。 */
interface Span {
  lasts: string[]
}

interface CompileState {
  cwd: string
  params: PipelineRunParams | undefined
  units: PipelineUnitPlan[]
  edges: [string, string][]
  warnings: PipelinePlanWarning[]
  artifacts: Map<string, { exists: boolean; content?: string }>
  /** 正文类单元的字数判定区间（写作参数生效值；读取失败回退出厂默认） */
  chapterWords: WordRange
  /** only: 'unsatisfied' 的正文判定上下文（按需装配；无 agentDir 时词库按不可用放行） */
  candidateBody: () => Promise<CheckBodyContext>
  /** 影响产出的配置指纹（模型绑定/供应商/人设/工具与技能绑定）：换模型/改人设后不得复用旧产物 */
  configHash: string
  /** 续跑来源中必须重跑的单元：其循环项即使产物已非空也不能被 only 范围过滤掉 */
  retryableUnits: readonly PipelineUnitResult[]
}

/** 编译游标：区块路径 + 外层循环项作用域 + 章节域标记 + 同循环邻项 + 入边区间。 */
interface Cursor {
  blockPath: string[]
  scope: readonly string[]
  /** 与 scope 逐层对应的循环来源（判断「当前卷」只认 volumes，不猜标签形态） */
  scopeKinds: readonly PipelineWorkSetSource['kind'][]
  item: PipelineWorkItem | undefined
  /** 产生 item 的循环来源（判断内层 chapters 是否位于 volumes 作用域） */
  itemSourceKind: PipelineWorkSetSource['kind'] | undefined
  incoming: Span | undefined
  /** 章节域标记（父循环来源为 chapters/manifest/volumes）：写作上下文注入的判据之一 */
  chapterDomain: boolean
  /** 剧本域标记（父循环来源为 scripts）：剧本上下文注入的判据之一 */
  scriptDomain: boolean
}

function warn(state: CompileState, blockPath: readonly string[], message: string): void {
  state.warnings.push({ blockPath: [...blockPath], message })
}

// ── 声明式路径校验 ──────────────────────────────────────────────────

/** 路径声明的占位符白名单（只有循环项的 name/file 能出现在路径里；目标不受此限）。
 *  文件名里出现其它占位符一定是作者笔误，干跑预览阶段就报错比运行期落盘失败更早可见。 */
const PATH_PLACEHOLDER = /\{\{[^{}]*\}\}/g

/** 占位符路径（含 `{{item.file}}` 形态）先替换再判相对路径；item 之外的占位符即声明错误。 */
function assertReadablePath(path: string, label: string): void {
  const probe = path
    .replace(/\{\{item\.file\}\}/g, 'x')
    .replace(/\{\{item\.name\}\}/g, 'x')
    // 章节序号/总数是合法循环项占位符（work-sets 的 itemPlaceholders 已提供），
    // 只用于路径探测，不参与最终路径（最终路径在运行期按真实值装配）。
    .replace(/\{\{item\.index\}\}/g, '1')
    .replace(/\{\{item\.total\}\}/g, '1')
    // 运行输入是合法占位符（全部单元可用，运行期按真实值装配并再过一次路径围栏）；
    // 编译期只做形态探测，用固定安全值代替，不能因「无法解析」在预览阶段误拒
    .replace(/\{\{input\}\}/g, 'x')
  const residual = probe.match(PATH_PLACEHOLDER)
  if (residual) throw new Error(`${label}含无法解析的占位符 ${residual[0]}：${path}`)
  const normalized = normalizeDeclaredPath(probe, label)
  if (isConfigRelativePath(normalized)) {
    throw new Error(`${label}不得指向工作空间配置目录：${path}`)
  }
}

/** 声明式输出路径的合法性（编译期硬校验：非法路径绝不允许进入运行期） */
function assertTaskPaths(task: PipelineTaskBlock): void {
  const writesLimit = C().pipeline.writesMaxLength
  if ((task.writes?.length ?? 0) > writesLimit) throw new Error(`输出声明不能超过 ${writesLimit} 条`)
  for (const path of task.writes ?? []) assertReadablePath(path, '输出声明路径')
}

// ── 判定集派生（策略表：产出路径 → 自动判定，作者不配置） ──────────

/** 按 kind + path 去重的追加器 */
function checkPusher(checks: PipelineCheck[]): (check: PipelineCheck) => void {
  const seen = new Set<string>()
  return check => {
    const key = `${check.kind}\u0000${'path' in check ? check.path : ''}`
    if (seen.has(key)) return
    seen.add(key)
    checks.push(check)
  }
}

/**
 * 验收契约派生（设计 §5）：
 *   - 文件产物硬门禁：file-exists + file-nonempty(minWords=1) + no-placeholder；
 *   - 目录产物（路径以 / 结尾）：dir-nonempty（至少一个文件）；
 *   - 任一产物是章节正文（正文/ 下且文件名可解析章号）：硬门禁追 body-format、word-count；
 *     风格指标追 body-readability 与 ai-flavor（只记 advisory）；
 *   - 成篇稿（无章号）同样只追风格指标，不套单章字数区间；
 *   - 不自动挂 semantic / consistency；审阅是显式只读任务。
 * 重叠按 kind + path 去重。
 */
function deriveAcceptance(writes: readonly string[], chapterWords: WordRange): PipelineAcceptanceContract {
  const hard: PipelineCheck[] = []
  const style: PipelineStyleMetric[] = []
  const push = checkPusher(hard)
  const placeholderPatterns = [...C().pipeline.autoChecks.placeholderPatterns]
  for (const path of writes) {
    // 目录型产物（章纲批量生成）：只要求目录内有文件；文件级内容判定由下层逐章单元负责
    if (path.endsWith('/')) {
      push({ kind: 'dir-nonempty', path, minEntries: 1 })
      // 章纲批量产出还要保证章纲标题全书唯一（生成的章纲之间标题名禁止重复）：
      // 无人值守时模型自拟标题撞名是常态，程序闸门让唯一一次修复轮拿到逐条冲突清单
      if (path === `${C().dirNames.chapterOutline}/`) push({ kind: 'chapter-title-unique', path })
      continue
    }
    push({ kind: 'file-exists', path })
    push({ kind: 'file-nonempty', path, minWords: 1 })
    push({ kind: 'no-placeholder', path, patterns: placeholderPatterns })
  }
  // 正文类判定只对「章节正文」派生：成篇稿不套单章字数区间。正文不一定在 writes 首位
  // （例如同时回填台账与写正文），按首条正文产物判定，与 unit-runner 的主产物取法同源。
  // 剧本正文：格式判定走 script-format（场次/单元/块结构），不套章节字数区间
  const scriptWrite = writes.find(path => path.startsWith(`${C().dirNames.screenplay}/${C().dirNames.screenplayBody}/`))
  if (scriptWrite !== undefined) push({ kind: 'script-format', path: scriptWrite })
  const bodyWrite = writes.find(path => path.startsWith(`${C().dirNames.mainText}/`))
  const isChapterBody = bodyWrite !== undefined
    && parseChapterNumber(bodyWrite.slice(bodyWrite.lastIndexOf('/') + 1)) !== null
  if (isChapterBody) {
    push({ kind: 'body-format' })
    push({ kind: 'word-count', min: chapterWords.min, max: chapterWords.max })
    style.push({ kind: 'body-readability' }, { kind: 'ai-flavor', lexicon: C().pipeline.aiFlavorLexiconPath })
  } else if (bodyWrite !== undefined) {
    style.push({ kind: 'body-readability' }, { kind: 'ai-flavor', lexicon: C().pipeline.aiFlavorLexiconPath })
  }
  return { hard, style, maxQualityRepairs: 1 }
}

// ── 叶子：task ──────────────────────────────────────────────────────

/** 写作上下文锚点：首条正文产物优先；章纲循环写正文时按同名章纲合成 `正文/<同构>.txt`。
 *  章纲路径可以是 `章纲/0001-开端.md` 或 `章纲/<卷>/0001-开端.md`，合成保持同一层结构。 */
function deriveBodyAnchor(writes: readonly string[], item: PipelineWorkItem | undefined): string | undefined {
  const direct = writes.find(path => path.startsWith(`${C().dirNames.mainText}/`))
  if (direct) return direct
  const itemPath = item?.path
  if (!itemPath?.startsWith(`${C().dirNames.chapterOutline}/`)) return undefined
  const rel = itemPath.slice(C().dirNames.chapterOutline.length + 1).replace(/\.[^./]+$/, '')
  return `${C().dirNames.mainText}/${rel}${C().dirNames.bodyFileExt}`
}

/** 剧本上下文锚点：首条剧本正文产物优先；剧本大纲循环写正文时按同集号映射 剧本/正文/NNNN-标题.script */
function deriveScriptAnchor(writes: readonly string[], item: PipelineWorkItem | undefined): string | undefined {
  const d = C().dirNames
  const bodyPrefix = `${d.screenplay}/${d.screenplayBody}/`
  const direct = writes.find(path => path.startsWith(bodyPrefix))
  if (direct) return direct
  const itemPath = item?.path
  if (!itemPath) return undefined
  // 剧本循环项本身就是来源：剧本正文直接用；剧本大纲映射到同名正文
  if (itemPath.startsWith(`${d.screenplay}/${d.screenplayBody}/`)) return itemPath
  const outlinePrefix = `${d.screenplay}/${d.screenplayOutline}/`
  if (!itemPath.startsWith(outlinePrefix)) return undefined
  return scriptBodyPathForOutline(itemPath) ?? undefined
}

async function compileTask(
  task: PipelineTaskBlock,
  cursor: Cursor,
  state: CompileState,
): Promise<Span> {
  // 只读任务（显式 mode:'readonly'）的 writes 会被整体忽略：路径校验（含长度上限）一并跳过——
  // 文档口径是「忽略 + 编译警告」，对将被忽略的声明再硬拒绝会让同一份 writes 呈现
  // 「合法路径走警告、非法路径走拒绝」的语义分裂（旧写作任务改 readonly 保留旧路径即被挡死）。
  // 无 writes 的写作任务降级为只读报告任务：空 writes 本就无可校验，不在此分支。
  const readonlyDeclared = task.mode === 'readonly'
  if (!readonlyDeclared) assertTaskPaths(task)
  // 旧定义可能没有 writes 或给审阅任务写了 writes：仍保持可加载。
  // 无产物的写作任务按“只读报告任务”执行（模型输出落运行报告，硬门禁查报告非空），
  // 审阅任务的 writes 被忽略并留一条编译警告；新定义应显式写 mode:'readonly'。
  let readonly = readonlyDeclared
  if (!readonly && (task.writes?.length ?? 0) === 0) {
    readonly = true
    warn(state, [...cursor.blockPath, task.id], '任务未声明产物路径，按只读报告任务执行（旧定义兼容）')
  } else if (readonly && (task.writes?.length ?? 0) > 0) {
    warn(state, [...cursor.blockPath, task.id], '只读审阅任务的 writes 已被忽略')
  }

  const goal = assembleGoal(task, cursor.item, state.params?.input ?? '')
  // 展开后的产物路径必须逐条复核且**以归一结果为准**：模板骨架合法不代表展开结果合法——清单文件的行、
  // 内联枚举项都是作者/文件内容可控的自由文本，`{{item.name}}` 里的 `..` 或盘符会随展开进入 writes，
  // 使编译期跳过预判与判定读取越出工作空间。此处是运行期写入与判定读取的共同前置，
  // 归一后的路径必须进入单元计划（反斜杠、`./` 等写法否则会带着原始形态流到下游）。
  const writes = readonly ? [] : assembleWritePaths(task.writes, cursor.item, state.params?.input ?? '')
    .map(path => normalizeDeclaredPath(path, '输出声明路径'))
  // 展开后的路径再过一次配置目录围栏：清单行/枚举项是自由文本，`{{item.name}}` 可展开出
  // `.inkmind/...`（原始模板探测不到）。判定期会经 readDeclaredArtifacts 读到配置/会话文件，
  // 缺陷摘录还会进入修复提示词；写入虽会被版本车道拒绝，但不能让它先被读出来。
  for (const path of writes) {
    if (isConfigRelativePath(path)) {
      throw new Error(`输出声明不得指向工作空间配置目录：${path}`)
    }
  }
  // 展开后的文件产物必须落在版本仓库支持的扩展名内：流水线的 AI 写入统一经版本仓库落盘，
  // `.csv`/无扩展名等目标会在运行期被拒、模型重试也无效——在烧 token 前拒绝。
  // 目录产物（尾斜杠）不受扩展名限制。
  for (const path of writes) {
    if (path.endsWith('/')) continue
    if (!compiledRegex(C().validation.versionRepositoryExtensions).test(path)) {
      throw new Error(`输出声明路径不受版本历史支持（仅正文/Markdown/JSON 档案文本）：${path}`)
    }
  }
  // 章节域判定：父循环来源为章节类，或任一产物落在 正文/（作者手写正文任务无循环也命中；
  // 正文不必是首条声明产物，例如同时回填台账与写正文）
  const chapterDomain = cursor.chapterDomain || writes.some(path => path.startsWith(`${C().dirNames.mainText}/`))
  // 剧本域：父循环来源为剧本类，或产物落在 剧本/正文/。剧本循环内的正文改写在编译期
  // 由 cursor.scriptDomain 继承（剧本小说化单元同时需要剧本上下文与小说上下文），
  // 因此这里不再按 writes 二次推断章节域。
  const scriptDomain = cursor.scriptDomain === true
    || writes.some(path => path.startsWith(`${C().dirNames.screenplay}/${C().dirNames.screenplayBody}/`))
  const reads = scriptDomain && chapterDomain
    ? [{ of: 'script-context' } as const, { of: 'writing-context' } as const]
    : scriptDomain
      ? [{ of: 'script-context' } as const]
      : chapterDomain
        ? [{ of: 'writing-context' } as const]
        : []
  // 上下文锚点与是否只读无关：只读审阅单元同样需要设定/大纲/前后集材料，
  // 否则一致性巡查只剩创作宪章（并且会为每条只读单元误报「缺少大纲」）。
  const bodyAnchor = chapterDomain ? deriveBodyAnchor(writes, cursor.item) : undefined
  const scriptAnchor = scriptDomain ? deriveScriptAnchor(writes, cursor.item) : undefined
  const acceptance = readonly
    ? { hard: [], style: [], maxQualityRepairs: 1 as const }
    : deriveAcceptance(writes, state.chapterWords)
  const context: InputContext = {
    cwd: state.cwd,
    ...(cursor.item ? { item: cursor.item } : {}),
    ...(bodyAnchor ? { bodyAnchor } : {}),
    ...(scriptAnchor ? { scriptAnchor } : {}),
  }
  // 编译期现读声明输入：既是指纹输入项，也供干跑预览展示「这一单元要读什么」
  const resolved = await resolveDeclaredInputs(reads, context)
  const inputs = fingerprintInputs(resolved)
  // 数据缺失只产生警告（不阻断）：空工作集/正文锚点缺失要让作者在计划预览里看见原因
  if (resolved.length === 0 && reads.length > 0) {
    warn(state, [...cursor.blockPath, task.id], '单元声明的参考材料当前均不存在（按缺省继续）')
  }
  if (reads.length > 0 && !bodyAnchor && !scriptAnchor
    && !(cursor.item?.path?.startsWith(`${C().dirNames.mainText}/`))
    && !(cursor.item?.path?.startsWith(`${C().dirNames.screenplay}/`))) {
    warn(state, [...cursor.blockPath, task.id], '上下文单元未能推导锚点（章纲/正文或剧本大纲/正文缺失），只含创作宪章')
  }
  const key = unitKeyOf(
    cursor.blockPath,
    [...cursor.scope, ...(cursor.item ? [cursor.item.label] : [])],
    task.id,
  )
  // 键同时是 IPC 详情入参与分片文件名：超长键会通过编译、运行，却在面板读详情时被
  // requireUnitKey 拒绝（单元详情永远打不开）。编译期 fail-fast。
  if (key.length > C().pipeline.unitKeyMaxLength) {
    throw new Error(`单元键超过 ${C().pipeline.unitKeyMaxLength} 字符上限（缩短循环项或任务 id）：${key.slice(0, 80)}…`)
  }
  const unit: PipelineUnitPlan = {
    key,
    blockPath: [...cursor.blockPath, task.id],
    ...(cursor.item ? { item: cursor.item } : {}),
    task,
    agentId: task.agentId,
    reads,
    inputs,
    acceptance,
    fingerprint: planFingerprintOf({
      goal,
      agentId: task.agentId,
      checks: [...acceptance.hard, ...acceptance.style],
      inputs,
      configHash: state.configHash,
      // 运行输入即使没进目标模板也会追加到单元提示词末尾：改输入必须让指纹变化
      ...(state.params?.input ? { runtimeInput: state.params.input } : {}),
    }),
    writes,
    ...(bodyAnchor ? { bodyAnchor } : {}),
    ...(scriptAnchor ? { scriptAnchor } : {}),
    // 只读执行随单元带下去：运行期据此给会话叠加 auditDenyToolNames
    ...(readonly ? { readonly: true } : {}),
  }
  const limit = C().pipeline.unitCountMax
  if (state.units.length + 1 > limit) throw new Error(`单元计划超过上限 ${limit}`)
  // 单元键折叠（safeSegment 把空白/分隔符折成连字符）可能让两个不同工作项撞出同一个键：
  // 撞键不会被 assertEdgesResolvable 当成循环依赖报错（那条错因会误导作者去查区块结构），
  // 故在入表这一处给出准确原因。工作项名请用不含空白与连字符混用的形态。
  if (state.units.some(existing => existing.key === key)) {
    throw new Error(`工作项折算出同一个单元键「${key}」：工作项名只差空白或连字符，单元键无法区分，请改工作项名`)
  }
  state.units.push(unit)
  if (writes.length > 1 && acceptance.hard.some(check => !('path' in check))) {
    warn(state, unit.blockPath, '本单元声明多份产物：正文类判定只作用于正文产物，其余产物做文件级门禁')
  }
  // 产物快照按需读取：普通 only=all 编译不需要把正文全文缓存在内存里。
  if (cursor.incoming) for (const from of cursor.incoming.lasts) state.edges.push([from, key])
  return { lasts: [key] }
}

// ── 循环 ────────────────────────────────────────────────────────────

/** 章节域来源（写作上下文注入的第一判据）：章节 / 清单 / 卷都按书籍结构展开，属章节域。 */
function isChapterDomainSource(loop: PipelineLoopBlock): boolean {
  return loop.source.kind === 'chapters' || loop.source.kind === 'chapter-items' || loop.source.kind === 'manifest' || loop.source.kind === 'volumes'
}

async function compileLoop(
  loop: PipelineLoopBlock,
  cursor: Cursor,
  state: CompileState,
): Promise<Span | undefined> {
  const blockPath = [...cursor.blockPath, loop.id]
  // 枚举作用域 = 外层项（不含本循环即将枚举的项）；来源类型与 scope 逐层对齐，
  // 内层 chapters 只认「直接外层是 volumes」，不会被当前循环自身的来源覆盖。
  const scope = cursor.item ? [...cursor.scope, cursor.item.label] : [...cursor.scope]
  const scopeKinds = cursor.item && cursor.itemSourceKind
    ? [...cursor.scopeKinds, cursor.itemSourceKind]
    : [...cursor.scopeKinds]
  const only = state.params?.only ?? loop.select?.only ?? 'all'
  // 运行参数的位置区间（from/limit）覆盖模板默认值：与 only 同源逐级覆盖（模板里显式写的起点同样让位）
  const rangeSelect: PipelineWorkSetSelect = {
    ...loop.select,
    ...(state.params?.from !== undefined ? { from: state.params.from } : {}),
    ...(state.params?.limit !== undefined ? { limit: state.params.limit } : {}),
  }
  const templates = loopWriteTemplates(loop)
  // 枚举源的 satisfied 判定以「子树声明式输出按项替换后的路径」为准（续写 / 返工范围的依据）
  const resolution = await resolveWorkSet(loop.source, rangeSelect, state.params, {
    cwd: state.cwd,
    scope,
    scopeKinds,
    isSatisfied: (candidate, index, total) => {
      // 续跑时失败/中断单元拥有最高优先级：首任务已写出非空产物、下游失败时，
      // only=missing 不得把整个循环项判为满足并把失败单元过滤出计划。
      const retryItem = state.retryableUnits.some(unit => unit.itemLabel === candidate.label
        // 单元 blockPath = 循环 blockPath + 内层块 id + task id（含内层循环），只能是前缀关系
        && unit.blockPath.length >= blockPath.length
        && blockPath.every((segment, position) => unit.blockPath[position] === segment))
      if (retryItem) return false
      return only === 'unsatisfied'
        ? candidateChecksSatisfied(state.cwd, loopPrimaryWriteTemplates(loop), candidate, index, total, state, blockPath)
        : candidateSatisfied(state.cwd, templates, candidate, index, total, state)
    },
  }, blockPath)
  for (const diagnostic of resolution.diagnostics) warn(state, diagnostic.blockPath, diagnostic.message)
  const items = resolution.items.map((candidate, index) => toWorkItem(candidate, index + 1, resolution.items.length))
  if (items.length === 0) return undefined

  // concurrency = 1 → 相邻项成链（滚动续写：上一项刚落盘的定稿就是下一项输入）
  const serial = (loop.concurrency ?? C().pipeline.unitConcurrency) <= 1
  // 并行循环的并发上限：切批在脚本编译期兑现（官方 parallel 会一次性起满整层，
  // 只靠 provider 闸限流会让「声明 2」实际起十几个）。串行循环不需要上限——项间已有依赖边。
  const maxParallel = serial ? undefined : Math.max(2, loop.concurrency ?? C().pipeline.unitConcurrency)
  const unitCountBefore = state.units.length
  let incoming = cursor.incoming
  const spans: Span[] = []
  for (const item of items) {
    const itemCursor: Cursor = {
      blockPath,
      scope,
      scopeKinds,
      item,
      itemSourceKind: loop.source.kind,
      // 并行循环的每一项都接外层入边（只连首项会让第 2..N 项在上游未达成时就可开跑）
      incoming: serial ? incoming : cursor.incoming,
      // 章节域/剧本域标记逐层叠加：外层是章节或剧本循环时，内层即使换来源仍按对应域注入上下文
      chapterDomain: cursor.chapterDomain || isChapterDomainSource(loop),
      scriptDomain: cursor.scriptDomain || loop.source.kind === 'scripts',
    }
    const itemSpan = await compileChildren(loop.children, itemCursor, state)
    if (!itemSpan) continue
    // 串行项间成链由「本项首键的入边」兑现（compileTask 推入），本层不重复补边
    spans.push(itemSpan)
    if (serial) incoming = itemSpan
  }
  if (spans.length === 0) return undefined
  if (maxParallel !== undefined) {
    // 只收紧本循环新增的单元；嵌套循环已设的更小上限保留（取最小）。
    // loopKey 标记「实际收紧宽度」的循环（blockPath 全计划唯一）：脚本层切批按它分桶，
    // 不同循环即使声明了相同宽度也不并轮。外层未进一步收紧时保留内层 key——
    // 约束来自谁，桶就归谁，同桶单元的宽度值才一致
    const loopKey = blockPath.join('>')
    for (let index = unitCountBefore; index < state.units.length; index++) {
      const unit = state.units[index]
      const before = unit.maxParallel
      unit.maxParallel = Math.min(before ?? maxParallel, maxParallel)
      if (unit.maxParallel !== before) unit.maxParallelLoopKey = loopKey
    }
  }
  // 末键取全部项的并集：并行循环的下游必须等所有项；串行链下这是冗余但等价的边（前项必先于后项达成）
  return { lasts: spans.flatMap(itemSpan => itemSpan.lasts) }
}

/** 读取单项产物并写入编译期快照（后续单元与判定复用同一份内容）。 */
async function artifactSnapshot(
  cwd: string,
  path: string,
  state: CompileState,
): Promise<{ exists: boolean; content?: string; entries?: number }> {
  const cached = state.artifacts.get(path)
  if (cached) return cached
  const snapshots = await readDeclaredArtifacts(cwd, [path])
  for (const [key, snapshot] of snapshots) {
    if (!state.artifacts.has(key)) state.artifacts.set(key, snapshot)
  }
  // readDeclaredArtifacts 对每个传入路径无条件建表项（读失败也建 exists:false 项），故本键必然存在；
  // 缺项一律按「未落盘」判定，不留恒不可达的兜底分支（「可维护性与成本」禁孤儿分支）
  return snapshots.get(path) ?? { exists: false }
}

/** 项是否已满足（only: 'missing' 的判定依据）：该项的全部声明产物都已在场且非空。
 *  产物路径取子树全部 task 的声明式输出模板按项替换占位符后归一。
 *  枚举发生在本循环的单元编译之前，产物快照此刻还是空，故判定需现读磁盘并顺手入快照。
 *  只判首个产物会让「章纲 → 正文」这类多任务循环在章纲落盘后整体跳过正文；全部产物在场的
 *  语义才与「仅缺失（续写）」一致。 */
async function candidateSatisfied(
  cwd: string,
  writes: readonly string[],
  candidate: WorkItemCandidate,
  index: number,
  total: number,
  state: CompileState,
): Promise<boolean> {
  const paths = declaredArtifactPaths(writes, candidate, index, total)
  if (paths.length === 0) return false
  for (const path of paths) {
    // 展开后的路径必须先过声明式路径围栏：清单行 / 内联项标签是自由文本，`..` 或盘符会随
    // `{{item.name}}` 展开成工作空间外路径。此处读盘发生在 assertTaskPaths 之前，不围栏就能
    // 读到书外文件并据此把该项误判成「已满足」（随后连单元都不产出）。
    if (!isRelativeWorkspacePath(path) || isConfigRelativePath(path)) return false
    if (!snapshotSatisfied(path, await artifactSnapshot(cwd, path, state))) return false
  }
  return true
}

/**
 * 项是否「已满足」的返工口径（only: 'unsatisfied' 注入给范围过滤器的 satisfied 谓词）。
 *
 * 与 missing 的区别是判据不同：missing 只看产物是否存在；unsatisfied 按**首个会产出该
 * 项的任务**（loopPrimaryWriteTemplates 的声明序取首任务）会派生的程序判定（格式/字数/
 * 占位/AI 味）现场求值，模型判定（一致性/语义）不参与枚举期裁决——同一循环子树里后续
 * 任务的产物缺陷不把该项选入返工范围，这是刻意的取舍（出厂返工模板两任务同写正文同路径，
 * 主产物即代表；后续任务缺陷由其自身单元的硬门禁兜底）。
 * 主产物不存在时**按 satisfied 返回**（不进入返工范围——那是 missing 的职责），
 * 于是 applyOnly 的 `!isSatisfied` 只留下「产物在场且判定不过」的项。
 */
async function candidateChecksSatisfied(
  cwd: string,
  writeTemplates: readonly string[],
  candidate: WorkItemCandidate,
  index: number,
  total: number,
  state: CompileState,
  blockPath: readonly string[],
): Promise<boolean> {
  const item = toWorkItem(candidate, index, total)
  const writes = assembleWritePaths(writeTemplates, item, state.params?.input ?? '')
    .map(path => normalizeDeclaredPath(path, '输出声明路径'))
  // 与 candidateSatisfied 同款显式围栏（归一已挡 ../ 与盘符，这里补配置目录段）：
  // 落 .inkmind 的输出声明由 assertTaskPaths 在单元编译期统一拒绝，枚举期按
  // 「无从判定 = 已满足」跳过——不读配置文件，该项也不进返工范围
  if (writes.some(path => isConfigRelativePath(path))) return true
  // 与运行期 unit-runner 同源：正文产物优先；按 writes[0] 取会把正文类判定套到台账上
  const primary = primaryArtifactOf(writes)
  // 没有主产物 = 无从判定，按「已满足」返回（不进入返工范围）
  if (!primary) return true
  const artifacts = await readDeclaredArtifacts(cwd, writes)
  for (const [key, snapshot] of artifacts) {
    if (!state.artifacts.has(key)) state.artifacts.set(key, snapshot)
  }
  if ([...artifacts.values()].some(snapshot => snapshot.truncated === true)) {
    warn(state, blockPath, '产物超过读取上限，无法证明整件满足；本项按未满足保留到返工计划')
    return false
  }
  // 主产物不在 = 缺产物（missing 模式的责任）：按「已满足」返回，不进入返工范围
  if (!snapshotSatisfied(primary, artifacts.get(primary) ?? { exists: false })) return true
  const acceptance = deriveAcceptance(writes, state.chapterWords)
  const verdicts = evaluateChecks(acceptance.hard, artifacts, await state.candidateBody(), primary)
  return summarizeChecks(verdicts).passed
}

/** 产物是否满足：目录看条目数，文件看存在且非空 */
function snapshotSatisfied(path: string, snapshot: { exists: boolean; content?: string; entries?: number }): boolean {
  if (path.endsWith('/')) return snapshot.exists && (snapshot.entries ?? 0) > 0
  return snapshot.exists && (snapshot.content ?? '').trim() !== ''
}

/** 范围控制只认「会产出该项」的任务：跳过停用任务、只读任务与无产物任务；
 *  嵌套循环的作用域占位符属于内层，不能拿外层标签展开——递归在 loop 处边界收口。 */
function collectWritableTasks(blocks: readonly PipelineBlock[]): PipelineTaskBlock[] {
  const out: PipelineTaskBlock[] = []
  for (const node of blocks) {
    if (node.enabled === false) continue
    if (node.kind === 'task') {
      if (node.mode !== 'readonly' && (node.writes?.length ?? 0) > 0) out.push(node)
      continue
    }
    if (node.kind === 'loop') continue
    out.push(...collectWritableTasks(node.children))
  }
  return out
}

function loopWriteTemplates(loop: PipelineLoopBlock): string[] {
  return collectWritableTasks(loop.children).flatMap(task => task.writes ?? [])
}

/** 循环主产物模板（首个会产出该项的任务的声明序）：unsatisfied 判定与单元首产物同源 */
function loopPrimaryWriteTemplates(loop: PipelineLoopBlock): string[] {
  return collectWritableTasks(loop.children)[0]?.writes ?? []
}

// ── 分组 ────────────────────────────────────────────────────────────

async function compileGroup(
  group: PipelineGroupBlock,
  cursor: Cursor,
  state: CompileState,
): Promise<Span | undefined> {
  const blockPath = [...cursor.blockPath, group.id]
  const parallel = group.mode === 'parallel'
  const spans: Span[] = []
  // parallel 分组：各子级都以组外入边为 incoming（段间因此无边）；顺序分组：入边在段间递推。
  // 顺序分组的首个子级必须同样拿到组外入边——它是「前段 lasts 连后段首键」的唯一兑现点，
  // 初值置 undefined 会让首子级与上游并发开跑（滚动续写、同文件读写的时序契约被破坏）。
  let incoming = cursor.incoming
  for (const child of group.children) {
    // 停用判定与 compileChildren 同口径：分组直挂的容器同样不产单元
    // （面板对每张区块卡都提供启停开关，只在子级序列里认停用会让「已停用」的循环照跑）
    if (child.enabled === false) continue
    const childCursor: Cursor = {
      blockPath,
      scope: cursor.scope,
      scopeKinds: cursor.scopeKinds,
      item: cursor.item,
      itemSourceKind: cursor.itemSourceKind,
      incoming,
      chapterDomain: cursor.chapterDomain,
      scriptDomain: cursor.scriptDomain,
    }
    const span = await compileBlock(child, childCursor, state)
    if (!span) continue
    spans.push(span)
    if (!parallel) incoming = span
  }
  if (spans.length === 0) return undefined
  // parallel 分组的末键取全部分支的并集（下游等所有分支）；顺序分组等最后一段即可
  return { lasts: parallel ? spans.flatMap(span => span.lasts) : spans[spans.length - 1].lasts }
}

// ── 子级序列 ────────────────────────────────────────────────────────

async function compileChildren(
  blocks: readonly PipelineBlock[],
  cursor: Cursor,
  state: CompileState,
): Promise<Span | undefined> {
  // 串边只由「子树首键的入边」一处兑现：每个子级都以上一级的末键集合为 incoming，
  // 末键的入边由 compileTask 推入。本层不再补边（补边会与递归链重复推同一条）。
  //
  // 回交给父级的必须是**最后一个**产单元的子树区间（末键集合），不是第一个：
  // 父级（串行循环的下一项 / 并行分组的汇合 / 外层顺序段）据此连下游首键，
  // 拿首个子级的 lasts 会让下游只等这一串的第一段——多任务循环的下一章会在
  // 上一章正文还没落盘时就开始（写作上下文取不到前章正文），并行分组的下游也会
  // 在分支后半段仍在跑时提前开跑。空子树（全停用/空循环）不改变区间。
  let incoming = cursor.incoming
  let span: Span | undefined
  for (const block of blocks) {
    if (block.enabled === false) continue
    const childCursor: Cursor = { ...cursor, incoming }
    const childSpan = await compileBlock(block, childCursor, state)
    if (!childSpan) continue
    span = childSpan
    incoming = childSpan
  }
  return span
}

async function compileBlock(
  block: PipelineBlock,
  cursor: Cursor,
  state: CompileState,
): Promise<Span | undefined> {
  if (block.kind === 'task') return compileTask(block, cursor, state)
  if (block.kind === 'loop') return compileLoop(block, cursor, state)
  return compileGroup(block, cursor, state)
}

// ── 入口 ────────────────────────────────────────────────────────────

/** 写作参数区间（settings.yaml 的 inkmind-writing.chapterWords）：读取失败回退出厂默认值。 */
async function chapterWordsRange(): Promise<WordRange> {
  try {
    return effectiveChapterWords(await getChapterWordsSetting())
  } catch (error) {
    writeLog('warn', 'pipeline', `chapter_words_read_failed fallback=default detail=${describeError(error)}`)
    return effectiveChapterWords(null)
  }
}

/**
 * 编译入口。校验顺序：树形合法性 → 深度/规模 → 逐区块展开 → 边可解析性与无环复核。
 * 全程不跑模型、不写工作空间文件（干跑预览与运行启动共用本函数）。
 */
interface CompileOptions {
  /** 工作空间配置根（<workspace>/.inkmind）：only: 'unsatisfied' 的 AI 味词库按它解析。
   *  缺省时词库按不可用放行，其余程序判定照常求值（预览/单测不必须读技能包）。 */
  agentDir?: string
  /** 续跑来源中必须重跑的单元；缺省为空（普通运行/预览） */
  retryableUnits?: readonly PipelineUnitResult[]
}

export async function compilePlan(
  definition: PipelineDefinition,
  cwd: string,
  params: PipelineRunParams | undefined,
  options: CompileOptions = {},
): Promise<CompiledPlan> {
  // 代理成员资格与作用域在编译入口统一裁决：IPC / CLI / MCP 三端共用，不靠各自预检
  if (options.agentDir) await assertBlockAgentsRegistered(options.agentDir, definition.blocks)
  const enabled = definition.blocks.filter(block => block.enabled !== false)
  assertUniqueBlockIds(enabled)
  const depth = blockTreeDepth(enabled)
  if (depth > C().pipeline.blockMaxDepth) throw new Error(`区块树深度 ${depth} 超过上限 ${C().pipeline.blockMaxDepth}`)
  if (enabled.length === 0) throw new Error('流水线没有启用的区块')
  if (enabled.length > C().pipeline.blocksMaxLength) throw new Error(`区块数量不能超过 ${C().pipeline.blocksMaxLength}`)
  // 运行输入上限在本入口统一裁决（与代理成员资格同一条收敛纪律）：CLI/MCP 入口曾对超长
  // 输入静默截断，单元指纹按截断后的值计算——提交者预期与实际行为不符，三端一致硬拒
  if (params?.input !== undefined) {
    if (typeof params.input !== 'string' || params.input.length > C().pipeline.inputMaxLength || params.input.includes('\0')) {
      throw new Error('任务输入无效')
    }
  }

  let candidateBodyPromise: Promise<CheckBodyContext> | undefined
  const state: CompileState = {
    cwd,
    params,
    units: [],
    edges: [],
    warnings: [],
    artifacts: new Map(),
    chapterWords: await chapterWordsRange(),
    configHash: await configFingerprint(options.agentDir),
    retryableUnits: options.retryableUnits ?? [],
    candidateBody: () => {
      candidateBodyPromise ??= options.agentDir
        ? bodyCheckContext(options.agentDir, [{ kind: 'ai-flavor', lexicon: C().pipeline.aiFlavorLexiconPath }])
        : Promise.resolve({})
      return candidateBodyPromise
    },
  }

  const span = await compileChildren(enabled, { blockPath: [], scope: [], scopeKinds: [], item: undefined, itemSourceKind: undefined, incoming: undefined, chapterDomain: false, scriptDomain: false }, state)
  // 空计划是合法结果而非错误：范围数据（select.limit = 0、工作项源枚举为空）表达的是
  // 「本次不写任何章节」，运行应立即以 completed 收口、零模型调用。全停用已由上面的
  // 「流水线没有启用的区块」拦掉，这里只拒「有单元但推不出依赖区间」的内部不一致。
  if (!span && state.units.length > 0) throw new Error('流水线依赖区间推导失败')
  const plannedKeys = new Set(state.units.map(unit => unit.key))
  const missingRetryable = state.retryableUnits.filter(unit => !plannedKeys.has(unit.key)).map(unit => unit.key)
  if (missingRetryable.length > 0) {
    throw new Error(`续跑单元已不在当前计划中，无法重跑：${missingRetryable.join('、')}（请检查工作项或流水线定义是否已变化）`)
  }
  assertEdgesResolvable(state.units, state.edges)
  // 单轮编排上限先于冲突配对：必然超限的计划不再进入平方级写冲突检测。
  const ceiling = workflowAgentCeiling()
  if (state.units.length > ceiling) {
    throw new Error(`本次计划 ${state.units.length} 个单元，超过单轮编排上限 ${ceiling}；请拆分流水线或减少工作项`)
  }
  assertNoConcurrentWriteConflicts(definition, state.units, state.edges)

  const bodyPrefix = `${C().dirNames.mainText}/`
  const chapters = [...new Set(state.units.flatMap(unit => {
    const anchor = unit.bodyAnchor ?? (unit.item?.path?.startsWith(bodyPrefix) ? unit.item.path : undefined)
    return anchor ? [anchor] : []
  }))]
  const plan: PipelineUnitPlanSet = {
    units: state.units,
    edges: state.edges,
    warnings: state.warnings,
    estimate: {
      unitCount: state.units.length,
      // 每个单元一次初轮；硬门禁失败时最多一次修复，不预估模型审阅
      modelCallEstimate: state.units.length,
      chapters,
    },
  }
  writeLog('info', 'pipeline', `plan_compiled pipeline=${definition.id} units=${plan.estimate.unitCount} edges=${state.edges.length} warnings=${plan.warnings.length} chapters=${chapters.length}`)
  return { plan }
}

/** 依赖边必须指向已存在的单元键，且整图无环（否则运行会永远等不到就绪单元）。 */
function assertEdgesResolvable(units: readonly PipelineUnitPlan[], edges: readonly [string, string][]): void {
  const keys = new Set(units.map(unit => unit.key))
  const indegree = new Map(units.map(unit => [unit.key, 0]))
  const outgoing = new Map(units.map(unit => [unit.key, [] as string[]]))
  for (const [from, to] of edges) {
    if (!keys.has(from) || !keys.has(to)) throw new Error(`内部依赖边指向不存在的单元（${from} → ${to}）`)
    indegree.set(to, (indegree.get(to) ?? 0) + 1)
    outgoing.get(from)?.push(to)
  }
  const ready = units.filter(unit => indegree.get(unit.key) === 0).map(unit => unit.key)
  let settled = 0
  while (ready.length > 0) {
    const key = ready.shift()!
    settled += 1
    for (const next of outgoing.get(key) ?? []) {
      const degree = (indegree.get(next) ?? 0) - 1
      indegree.set(next, degree)
      if (degree === 0) ready.push(next)
    }
  }
  if (settled !== units.length) throw new Error('区块编排存在循环依赖')
}

/** 并行分支不得写同一产物：两条单元之间没有任何依赖路径、且共同父级确实并发时，
 *  谁后写谁覆盖在运行期不可确定。顺序组会由 Span 机制连边（前者 → 后者），串行循环的
 *  相邻项也会成链，因此「先写再改」的串行返工合法；只有 parallel 组与 concurrency>1 的循环
 *  里互不可达的单元才在编译期拒绝。目录与后代文件按同一产物判（`章纲/` 与 `章纲/0001.md`）。 */
function assertNoConcurrentWriteConflicts(
  definition: PipelineDefinition,
  units: readonly PipelineUnitPlan[],
  edges: readonly [string, string][],
): void {
  const blocks = collectBlocks(definition.blocks)
  const writers: Array<{ path: string; unit: PipelineUnitPlan }> = []
  for (const unit of units) {
    for (const path of new Set(unit.writes)) writers.push({ path, unit })
  }
  const outgoing = new Map<string, string[]>()
  for (const [from, to] of edges) {
    const list = outgoing.get(from) ?? []
    list.push(to)
    outgoing.set(from, list)
  }
  // 传递可达性只算一次，避免每一对冲突路径重复 DFS。
  const reachable = new Map<string, Set<string>>()
  for (const unit of units) {
    const seen = new Set<string>()
    const stack = [unit.key]
    while (stack.length > 0) {
      const key = stack.pop()!
      for (const next of outgoing.get(key) ?? []) {
        if (seen.has(next)) continue
        seen.add(next)
        stack.push(next)
      }
    }
    reachable.set(unit.key, seen)
  }
  // 目录与后代文件按路径前缀分桶，只有可能重叠的产物才进入两两比较。
  const buckets = new Map<string, typeof writers>()
  for (const writer of writers) {
    const key = filesystemPathKey(writer.path.replace(/\\/g, '/')).replace(/\/+$/, '')
    const segments = key.split('/')
    for (let length = 1; length <= segments.length; length += 1) {
      const prefix = segments.slice(0, length).join('/')
      const bucket = buckets.get(prefix) ?? []
      bucket.push(writer)
      buckets.set(prefix, bucket)
    }
  }
  const compared = new Set<string>()
  for (const bucket of buckets.values()) {
    for (let i = 0; i < bucket.length; i += 1) {
      for (let j = i + 1; j < bucket.length; j += 1) {
        const a = bucket[i]!
        const b = bucket[j]!
        if (a.unit.key === b.unit.key || !writePathsConflict(a.path, b.path)) continue
        const pair = [a.unit.key, b.unit.key].sort().join('\u0000') + '\u0000' + [a.path, b.path].sort().join('\u0000')
        if (compared.has(pair)) continue
        compared.add(pair)
        if (reachable.get(a.unit.key)?.has(b.unit.key) || reachable.get(b.unit.key)?.has(a.unit.key)) continue
        if (!mayRunConcurrently(blocks, a.unit.blockPath, b.unit.blockPath, a.unit.key, b.unit.key)) continue
        throw new Error(`并行分支不得写同一产物：${a.path}（${a.unit.key}）与 ${b.path}（${b.unit.key}）之间没有依赖关系，无法确定最终内容`)
      }
    }
  }
}

/** 区块路径 → 区块（path 用 NUL 连接；数组本身不可作为 Map 键） */
function collectBlocks(blocks: readonly PipelineBlock[], base: string[] = [], out = new Map<string, PipelineBlock>()): Map<string, PipelineBlock> {
  for (const block of blocks) {
    const path = [...base, block.id]
    out.set(path.join('\u0000'), block)
    if (block.kind === 'group' || block.kind === 'loop') collectBlocks(block.children, path, out)
  }
  return out
}

/** 两条单元是否可能同时运行（依赖边已由调用方排除）。
 *  精确判定：自根向叶比对两条单元的区块路径与逐层循环项标签，第一个「分岔点」唯一决定并发性——
 *  分岔之前的每个循环层两单元同项（同项子树被该层循环收口，与更内层构造无关），分岔点自身
 *  是并行组或并发循环才可能同时跑。只看「最近的循环祖先」在嵌套循环下会漏判：外层并发 ×
 *  内层串行时，外层不同项的单元确实同时跑（内层串行只收口同项内部），按最近祖先（内层串行）
 *  裁决会放过同产物冲突。 */
function mayRunConcurrently(
  blocks: Map<string, PipelineBlock>,
  aPath: readonly string[],
  bPath: readonly string[],
  aKey: string,
  bKey: string,
): boolean {
  // 缺省并发度与执行侧同源（compileLoop 用 unitConcurrency 判定串行/并行）：
  // 一处按 1、一处按 2 会让「缺省并发」的循环跳过同产物冲突检查
  const loopConcurrency = (block: PipelineBlock | undefined): number => block?.kind === 'loop'
    ? (block.concurrency ?? C().pipeline.unitConcurrency)
    : 0
  // 单元键段 = 区块路径段（不含任务 id，路径末段即任务 id）+ 逐层循环项标签 + 任务 id
  // （unitKeyOf 单一实现；'::' 连接，safeSegment 已把 ':' 折成 '-'，段内不再出现分隔符）。
  // 第 i 个标签 ↔ 该单元路径上第 i 个循环块（外→内）。
  const labelsOf = (path: readonly string[], key: string): string[] => {
    const parts = key.split('::')
    const blockSegments = Math.max(path.length - 1, 0)
    return parts.slice(blockSegments, Math.max(parts.length - 1, blockSegments))
  }
  const labelsA = labelsOf(aPath, aKey)
  const labelsB = labelsOf(bPath, bKey)
  let loopsSeen = 0
  const depthLimit = Math.min(aPath.length, bPath.length)
  for (let depth = 0; depth < depthLimit; depth += 1) {
    if (aPath[depth] !== bPath[depth]) {
      // 分岔在不同子块：由共同父块裁决。父块是并行组 → 子树可同时跑；父块是循环 →
      // 该循环块在上一轮遍历已比对过项标签（能走到这里说明同项），同项内不同子块按块序
      // 收口，不可能同时跑；根级分岔按根顺序执行收口。
      if (depth === 0) return false
      const parent = blocks.get(aPath.slice(0, depth).join('\u0000'))
      if (parent?.kind === 'group') return parent.mode === 'parallel'
      return false
    }
    const block = blocks.get(aPath.slice(0, depth + 1).join('\u0000'))
    if (block?.kind === 'loop') {
      // 同一循环块：项标签不同即不同项子树，该层并发度裁决；同项继续向内比对
      if (labelsA[loopsSeen] !== labelsB[loopsSeen]) return loopConcurrency(block) > 1
      loopsSeen += 1
    }
  }
  // 一方路径是另一方的前缀（不同深度嵌套）或全部同路径同项：按顺序收口
  return false
}
