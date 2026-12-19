// 声明式输入装配（`reads` 契约的唯一实现）
//
// 编排层不再把上游产出「搬进 prompt」：编译期按单元形态派生 reads，单元启动瞬间现读盘。
// 当前只有一种规格：
//   writing-context —— 写作上下文四件（总纲 / 本章卷纲 / 本章章纲 / 前后两章正文），锚点取循环项正文路径
//
// 编译期（compilePlan）与运行期（unit-runner）共用本模块：编译期算指纹输入与 satisfied 预判，
// 运行期算实际注入文本。
import type { PipelineReadSpec, PipelineWorkItem } from '../../shared/types/pipeline.js'
import { C } from '../../shared/app-config.js'
import { compareNaturalName } from '../../shared/natural-sort.js'
import { bodyChapterEntry, planWritingContext } from '../../shared/writing-context.js'
import { planScriptContext } from '../../shared/script-context.js'
import { isScriptBodyPath, isScriptOutlineBodyPath, parseScript, parseScriptUnitNumber } from '../../shared/script-format.js'
import { SOURCE_REFERENCE_DIRS } from '../../shared/work-kind.js'
import { hashString } from '../../shared/pipeline/fingerprint.js'
import { listScriptFiles, listTextFiles, listEntryNames, listOutlineFiles } from '../fs/dir-listing.js'
import { screenplayCharacterPath, screenplayContinuityPath } from '../../shared/screenplay-settings.js'
import { writeLog } from '../logger.js'
import { readHostText } from './security.js'

/** 一条已解析的声明输入（内容 + 指纹用的 hash） */
interface ResolvedInput {
  /** 工作空间相对路径（POSIX） */
  key: string
  content: string
}

/** 写作上下文四件的类别标签（注入文本的块标题，让模型看清每一件是什么） */
const WRITING_CONTEXT_LABELS: Record<string, string> = {
  mainOutline: '总纲',
  volumeOutline: '本章卷纲',
  chapterOutline: '本章章纲',
  bodyNeighbors: '前后两章正文',
}

const SCRIPT_CONTEXT_LABELS: Record<string, string> = {
  scriptSettings: '剧本设定',
  mainOutline: '总纲',
  episodeOutline: '本集剧本大纲',
  scriptNeighbors: '前后集剧本',
  scriptCharacters: '剧本角色表',
  scriptContinuity: '剧本连续性台账',
  scriptSources: '改编来源章节',
}

export interface InputContext {
  cwd: string
  /** 当前循环项（单次区块为 undefined；写作上下文取正文锚点时用） */
  item?: PipelineWorkItem
  /** 写作上下文锚点（正文相对路径）：章纲循环写正文时由编译期合成，单次正文任务取任一正文产物 */
  bodyAnchor?: string
  /** 剧本上下文锚点（剧本正文或剧本大纲相对路径）：剧本大纲循环写正文时由编译期合成 */
  scriptAnchor?: string
}

/** 缺省即缺省：文件不存在不是失败（作者声明的是「可用则读」），读失败按围栏与 IO 分类留痕。 */
async function readOptional(
  cwd: string,
  relPath: string,
): Promise<string | undefined> {
  try {
    return await readHostText(cwd, relPath, { label: '声明输入' })
  } catch (error) {
    const code = (error as { code?: string }).code
    // 缺省（文件不存在）与不可用（围栏/读失败）都留痕：模型不该收到半个世界
    writeLog('info', 'pipeline', `declared_input_skipped path=${relPath} code=${code ?? 'UNKNOWN'}`)
    return undefined
  }
}

/** 写作上下文四件：锚点优先取编译期给定的正文路径（章纲循环/正文任务），缺件即缺省，不判失败。 */
async function writingContext(cwd: string, item: PipelineWorkItem | undefined, bodyAnchor?: string): Promise<ResolvedInput[]> {
  const anchor = bodyAnchor ?? (item?.path && item.path.startsWith(`${C().dirNames.mainText}/`) ? item.path : undefined)
  const candidates: Array<{ path: string; label: string }> = []
  const charterPath = `${C().dirNames.design}/${C().dirNames.designCharterFile}`
  candidates.push({ path: charterPath, label: '创作宪章' })
  if (anchor) {
    // 是否有卷与 session-manager.collectWriterContext 共用同一判定（bodyChapterEntry）：
    // 无卷形态（章节直放 正文/ 下）不得因路径里更深的文件名段而误判成有卷、白扫整棵 卷纲/ 子树
    const hasVolume = bodyChapterEntry(anchor).volume !== ''
    const [bodyFiles, mainOutlineFiles, volumeOutlineFiles, volumeOutlineEntryNames, chapterOutlineFiles] = await Promise.all([
      listTextFiles(cwd, C().dirNames.mainText),
      listOutlineFiles(cwd, C().dirNames.mainOutline),
      hasVolume ? listOutlineFiles(cwd, C().dirNames.volumeOutline) : Promise.resolve<string[]>([]),
      hasVolume ? listEntryNames(cwd, C().dirNames.volumeOutline) : Promise.resolve<string[]>([]),
      listOutlineFiles(cwd, C().dirNames.chapterOutline),
    ])
    const plan = planWritingContext({
      anchorRelPath: anchor,
      bodyFiles,
      mainOutlineFiles,
      volumeOutlineFiles,
      volumeOutlineEntryNames,
      chapterOutlineFiles,
    })
    writeLog('info', 'pipeline', `writing_context_planned anchor=${anchor} chapter=${plan.anchorNumber ?? '-'} volume=${plan.volume || '-'} items=${plan.items.map(item => `${item.kind}[${item.paths.length}]`).join(' | ')}`)
    for (const planned of plan.items) {
      const label = WRITING_CONTEXT_LABELS[planned.kind] ?? planned.kind
      for (const path of planned.paths) candidates.push({ path, label })
    }
  }
  // 自然序与目录清单口径一致；同路径多件命中只取首条（创作宪章与四件无交集，仍以 seen 兜底）
  const seen = new Set<string>()
  const unique = candidates
    .filter(candidate => {
      if (seen.has(candidate.path)) return false
      seen.add(candidate.path)
      return true
    })
    .sort((a, b) => compareNaturalName(a.path, b.path))
  const resolved = await Promise.all(unique.map(async candidate => ({
    key: candidate.path,
    label: candidate.label,
    content: await readOptional(cwd, candidate.path),
  })))
  return resolved
    .filter((entry): entry is { key: string; label: string; content: string } => entry.content !== undefined)
    .map(entry => ({ key: entry.key, content: `【${entry.label}｜${entry.key}】\n${entry.content}` }))
}

/** 剧本上下文材料包：剧本设定/总纲/本集大纲/前后集/角色表/连续性/改编来源，缺件即缺省。 */
async function scriptContext(cwd: string, item: PipelineWorkItem | undefined, scriptAnchor?: string): Promise<ResolvedInput[]> {
  const d = C().dirNames
  const itemPath = item?.path
  const anchor = scriptAnchor
    ?? (itemPath && (isScriptBodyPath(itemPath) || isScriptOutlineBodyPath(itemPath)) ? itemPath : undefined)
  // 小说化模板从 来源剧本 副本读剧本材料；剧本项目本体用顶层目录
  const sourcePrefix = SOURCE_REFERENCE_DIRS.screenplay
  const rootPrefix = anchor?.replace(/\\/g, '/').startsWith(`${sourcePrefix}/`) ? sourcePrefix : ''
  const prefixed = (rel: string): string => rootPrefix ? `${rootPrefix}/${rel}` : rel
  const outlineDir = prefixed(d.screenplayOutline)
  const bodyDir = prefixed(d.screenplayBody)
  const [mainOutlineFiles, outlineFiles, scriptFiles, characterContent, continuityContent] = await Promise.all([
    listOutlineFiles(cwd, prefixed(d.mainOutline)),
    listOutlineFiles(cwd, outlineDir),
    listScriptFiles(cwd, bodyDir),
    readOptional(cwd, screenplayCharacterPath(rootPrefix)),
    readOptional(cwd, screenplayContinuityPath(rootPrefix)),
  ])
  const anchorBody = anchor && isScriptBodyPath(anchor)
    ? anchor
    : anchor
      ? (() => {
          const unit = parseScriptUnitNumber(anchor.slice(anchor.lastIndexOf('/') + 1))
          return unit === null ? undefined : scriptFiles.find(file => parseScriptUnitNumber(file.slice(file.lastIndexOf('/') + 1)) === unit)
        })()
      : undefined
  const sources = anchorBody
    ? parseScript(await readOptional(cwd, anchorBody) ?? '', { fileName: anchorBody }).header.sources.map(source => source.path)
    : []
  const candidates: Array<{ path: string; label: string }> = []
  candidates.push({ path: `${d.design}/${d.designCharterFile}`, label: '创作宪章' })
  if (anchor) {
    const plan = planScriptContext({
      anchorRelPath: anchor,
      mainOutlineFiles,
      outlineFiles,
      scriptFiles,
      sources,
      hasCharacterFile: characterContent !== undefined,
      hasContinuityFile: continuityContent !== undefined,
      ...(rootPrefix ? { rootPrefix } : {}),
    })
    writeLog('info', 'pipeline', `script_context_planned anchor=${anchor} unit=${plan.unitNumber ?? '-'} items=${plan.items.map(planned => `${planned.kind}[${planned.paths.length}]`).join(' | ')}`)
    for (const planned of plan.items) {
      const label = SCRIPT_CONTEXT_LABELS[planned.kind] ?? planned.kind
      for (const path of planned.paths) candidates.push({ path, label })
    }
  }
  const seen = new Set<string>()
  const unique = candidates
    .filter(candidate => {
      if (seen.has(candidate.path)) return false
      seen.add(candidate.path)
      return true
    })
    .sort((a, b) => compareNaturalName(a.path, b.path))
  const resolved = await Promise.all(unique.map(async candidate => ({
    key: candidate.path,
    label: candidate.label,
    content: await readOptional(cwd, candidate.path),
  })))
  return resolved
    .filter((entry): entry is { key: string; label: string; content: string } => entry.content !== undefined)
    .map(entry => ({ key: entry.key, content: `【${entry.label}｜${entry.key}】\n${entry.content}` }))
}

/** 解析单条 reads 规格 */
async function resolveSpec(spec: PipelineReadSpec, context: InputContext): Promise<ResolvedInput[]> {
  switch (spec.of) {
    case 'writing-context':
      return writingContext(context.cwd, context.item, context.bodyAnchor)
    case 'script-context':
      return scriptContext(context.cwd, context.item, context.scriptAnchor)
  }
}

/** 装配全部声明输入（按声明序，同键去重后保留首条） */
export async function resolveDeclaredInputs(specs: readonly PipelineReadSpec[] | undefined, context: InputContext): Promise<ResolvedInput[]> {
  const seen = new Set<string>()
  const out: ResolvedInput[] = []
  for (const spec of specs ?? []) {
    for (const entry of await resolveSpec(spec, context)) {
      if (seen.has(entry.key)) continue
      seen.add(entry.key)
      out.push(entry)
    }
  }
  return out
}

/** 指纹输入（路径 + 内容 hash） */
export function fingerprintInputs(inputs: readonly ResolvedInput[]): { path: string; hash: string }[] {
  return inputs.map(input => ({ path: input.key, hash: hashString(input.content) }))
}

/** 注入文本（按声明序拼接；空输入返回空串，调用方整块省略） */
export function declaredInputText(inputs: readonly ResolvedInput[]): string {
  if (inputs.length === 0) return ''
  return ['【本单元声明输入】', ...inputs.map(input => input.content)].join('\n\n')
}
