// 工作项集枚举（编排层读盘的第二条业务面；安全漏斗仍单源 security.ts——两条读盘面都经它执法）
//
// 六种来源全部在这里求值，编译器与运行期共用同一实现：
//   chapters  —— 章纲/正文 目录树下的章节文件（`NNNN-标题` 契约，解析不出章号即不是章节）
//   volumes   —— 卷纲 目录树下的卷（文件条目与目录条目都算一卷）
//   files     —— 目录内 glob 匹配
//   manifest  —— 清单文件逐行（非空行即一项）
//   catalog   —— 常量目录枚举（defaults/constants.json 的 designCatalog 主题集等）
//   items     —— 声明式内联枚举
//
// 作用域继承：`volumes` 循环内的 `chapters` 自动解析为当前卷的章（零配置嵌套）；
// 其余来源（files / manifest / catalog / items）一律按声明路径求值，不受外层项作用域影响。
//
// 范围恒定自然序：select 只有 only / limit 两个维度，没有区间与反序。
//
// 权限口径：枚举只允许会话小说目录内的普通文件/目录，符号链接跳过；真实路径边界由 security.ts 执法。
// 代理的模型侧 read 权限由工具绑定与 read-policy 另行裁决，本模块不持有代理身份。
import type {
  PipelineWorkSetSelect,
  PipelineWorkSetSource,
} from '../../shared/types/pipeline.js'
import { C } from '../../shared/app-config.js'
import { compareNaturalName } from '../../shared/natural-sort.js'
import { parseChapterNumber } from '../../shared/chapter-title.js'
import { normalizeWorkLabel, selectWorkItems, sortWorkItems, type WorkItemCandidate } from '../../shared/pipeline/work-sets.js'
import { outlineExtensions } from '../../shared/outline-formats.js'
import { PipelineHostReadError, listDirectoryEntries, listDirectoryEntryInfos, readHostText } from './security.js'
import { writeLog } from '../logger.js'

/** 枚举上下文：cwd 为小说目录，scope 为外层循环项标签序列（空 = 顶层循环）。 */
interface WorkSetContext {
  cwd: string
  /** 外层项作用域标签（用于 `chapters` 在 `volumes` 作用域内解析为当前卷的章） */
  scope: readonly string[]
  /** 与 scope 逐层对应的来源类型：只有最后一层确实是 volumes 时才把标签当卷名 */
  scopeKinds?: readonly PipelineWorkSetSource['kind'][]
  /** 逐项判定「该项工作是否已满足」（only: 'missing' / 'unsatisfied' 注入；判定需现读磁盘故允许异步）。
   *  index/total 是该项在本次枚举序列中的序号与总数（`{{item.index}}` / `{{item.total}}` 的判定依据）。 */
  isSatisfied: (item: WorkItemCandidate, index: number, total: number) => boolean | Promise<boolean>
}

/** 枚举过程中的诊断（编译期汇总为 PlanWarning，运行期仅留日志）。 */
interface WorkSetDiagnostic {
  blockPath: string[]
  message: string
}

interface WorkSetResolution {
  items: WorkItemCandidate[]
  diagnostics: WorkSetDiagnostic[]
}

class WorkSetLimitError extends Error {}

/** 章纲/正文 枚举：递归子树 + 四位章号契约；按 `卷名/文件名` 排序后自然序对齐。 */
async function chapterCandidates(
  context: WorkSetContext,
  from: 'outline' | 'body',
): Promise<WorkItemCandidate[]> {
  const baseDir = from === 'outline' ? C().dirNames.chapterOutline : C().dirNames.mainText
  const label = from === 'outline' ? '章纲目录' : '正文目录'
  // 大纲域章纲扩为三种扩展名（.md/.mind/.tl，shared/outline-formats 单一映射表）；正文域仍只认 .txt
  const allowed = from === 'outline'
    ? outlineExtensions()
    : [C().dirNames.bodyFileExt]
  let entries: Awaited<ReturnType<typeof listDirectoryEntryInfos>>
  try {
    entries = await listDirectoryEntryInfos(context.cwd, baseDir, label, { maxEntries: C().pipeline.itemsMaxLength })
  } catch (error) {
    if (error instanceof PipelineHostReadError && error.code === 'read' && error.message.includes('超过条目上限')) {
      writeLog('warn', 'pipeline', `work_set_limit block=chapters dir=${baseDir} max=${C().pipeline.itemsMaxLength}`)
      throw new WorkSetLimitError(`工作项超过上限 ${C().pipeline.itemsMaxLength}，请缩小目录或改用清单来源`)
    }
    throw error
  }
  const items: WorkItemCandidate[] = []
  for (const entry of entries) {
    if (entry.kind !== 'file') continue
    const fileName = entry.path.slice(entry.path.lastIndexOf('/') + 1)
    if (!allowed.some(ext => fileName.toLowerCase().endsWith(ext.toLowerCase()))) continue
    // 章号文件名契约是硬前提：解析不出章号的文件不是章节（如超短成篇稿），不参与逐章循环
    if (parseChapterNumber(fileName) === null) continue
    const relPath = `${baseDir}/${entry.path}`
    // 项标签相对枚举目录（`{{item.name}}` 的语义：条目自身的名字，作者写 outputs 时直接拼目录）
    items.push({ label: normalizeWorkLabel(entry.path), path: relPath })
  }
  return items
}

/** 剧本大纲/正文 枚举：与章节同构的 `NNNN-标题` 契约；剧本/大纲 认三格式，剧本/正文 只认 .script */
async function scriptCandidates(
  context: WorkSetContext,
  from: 'outline' | 'body',
): Promise<WorkItemCandidate[]> {
  const dirNames = C().dirNames
  // 剧本项目本体目录；小说项目基于已有剧本转换后，参考资料位于 资料库/来源剧本/正文|大纲（回退来源）
  const primaryDir = from === 'outline'
    ? `${dirNames.screenplay}/${dirNames.screenplayOutline}`
    : `${dirNames.screenplay}/${dirNames.screenplayBody}`
  const fallbackDir = from === 'outline'
    ? `${dirNames.material}/来源剧本/${dirNames.screenplayOutline}`
    : `${dirNames.material}/来源剧本/${dirNames.screenplayBody}`
  const label = from === 'outline' ? '剧本大纲目录' : '剧本正文目录'
  const allowed = from === 'outline'
    ? outlineExtensions()
    : [dirNames.screenplayBodyFileExt]
  const listItems = async (baseDir: string): Promise<WorkItemCandidate[]> => {
    let entries: Awaited<ReturnType<typeof listDirectoryEntryInfos>>
    try {
      entries = await listDirectoryEntryInfos(context.cwd, baseDir, label, { maxEntries: C().pipeline.itemsMaxLength })
    } catch (error) {
      if (error instanceof PipelineHostReadError && error.code === 'read' && error.message.includes('超过条目上限')) {
        writeLog('warn', 'pipeline', `work_set_limit block=scripts dir=${baseDir} max=${C().pipeline.itemsMaxLength}`)
        throw new WorkSetLimitError(`工作项超过上限 ${C().pipeline.itemsMaxLength}，请缩小目录或改用清单来源`)
      }
      if (error instanceof PipelineHostReadError && error.code === 'missing') return []
      throw error
    }
    const items: WorkItemCandidate[] = []
    for (const entry of entries) {
      if (entry.kind !== 'file') continue
      const fileName = entry.path.slice(entry.path.lastIndexOf('/') + 1)
      if (!allowed.some(ext => fileName.toLowerCase().endsWith(ext.toLowerCase()))) continue
      if (parseChapterNumber(fileName) === null) continue
      items.push({ label: normalizeWorkLabel(entry.path), path: `${baseDir}/${entry.path}` })
    }
    return items
  }
  const primary = await listItems(primaryDir)
  if (primary.length > 0) return primary
  return listItems(fallbackDir)
}

/** 卷枚举：卷纲 目录直属条目——目录条目取目录名，文件条目去扩展名后算一卷。
 *  只枚举一层（`recursive: false`）：子目录内的条目不是独立一卷；形态取 readdir 的
 *  Dirent 事实，不再用文件名点号推断（目录名可以含点，含点文件名也不一定是卷纲文件）。 */
async function volumeCandidates(context: WorkSetContext): Promise<WorkItemCandidate[]> {
  const baseDir = C().dirNames.volumeOutline
  const entries = await listDirectoryEntryInfos(context.cwd, baseDir, '卷纲目录', { recursive: false })
  const allowed = outlineExtensions()
  const names = new Set<string>()
  for (const entry of entries) {
    if (entry.kind === 'directory') {
      names.add(entry.path)
      continue
    }
    if (!allowed.some(ext => entry.path.toLowerCase().endsWith(ext.toLowerCase()))) continue
    names.add(entry.path.replace(/\.[^.]+$/, ''))
  }
  return [...names].sort(compareNaturalName).map(label => ({ label }))
}

/** 清单文件逐行：非空行去首尾空白即一项（无行号无序号，纯作者自备清单）。 */
function manifestLines(content: string): WorkItemCandidate[] {
  return content
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map(line => line.trim())
    .filter(line => line !== '')
    .map(label => ({ label }))
}

/** 清单文件读取（缺失返回 null，其余失败照常上抛）：清单源的两条归宿共用这一处读盘。 */
async function readManifestIfExists(cwd: string, file: string): Promise<string | null> {
  try {
    return await readHostText(cwd, file, { label: '清单文件' })
  } catch (error) {
    if (error instanceof PipelineHostReadError && error.code === 'missing') return null
    throw error
  }
}

/**
 * 常量目录枚举：`key` 是 designCatalog 里的目录路径（`设计` / `设计/世界观`），
 * 枚举该目录下一层的子目录名（如世界观下的主题子目录）。目录不存在或无子项即空集。
 * 纯常量派生，不读工作空间——枚举结果无需代理读权限（无文件实体）。
 */
function catalogCandidates(key: string): WorkItemCandidate[] {
  const segments = key.replace(/\\/g, '/').split('/').filter(segment => segment !== '')
  let level: Array<{ name: string; children?: unknown }> = C().designCatalog
  for (const segment of segments) {
    const next = level.find(entry => entry.name === segment)?.children
    if (!Array.isArray(next)) return []
    level = next as Array<{ name: string; children?: unknown }>
  }
  return level.map(entry => ({ label: entry.name }))
}

/** 清单源不走通用枚举：缺失按空集 + 警告处理，故单独一条分支。 */
type NonManifestSource = Exclude<PipelineWorkSetSource, { kind: 'manifest' }>

/** 枚举源 → 候选项（不经范围控制；范围控制在 selectWorkItems 里）。 */
async function candidatesOf(source: NonManifestSource, context: WorkSetContext): Promise<WorkItemCandidate[]> {
  switch (source.kind) {
    case 'chapters': {
      const all = await chapterCandidates(context, source.from)
      // 卷作用域内自动收敛为当前卷的章（`第一卷` 标签 = 章相对路径的卷前缀）。
      // 只认来源类型为 volumes 的外层作用域：清单/files/items 循环的标签不是卷名，
      // 拿它做前缀会把章全部过滤掉（嵌套 chapters 静默空跑）。
      const outerKind = context.scopeKinds?.[context.scopeKinds.length - 1]
      const volume = outerKind === 'volumes' ? context.scope[context.scope.length - 1] : undefined
      if (context.scope.length === 0 || !volume) return all
      const prefix = `${volume}/`
      return all.filter(item => item.label.startsWith(prefix))
    }
    case 'scripts':
      return scriptCandidates(context, source.from)
    case 'volumes':
      return volumeCandidates(context)
    case 'files': {
      try {
        const entries = await listDirectoryEntries(context.cwd, source.baseDir, source.match, '工作项目录', { maxEntries: C().pipeline.itemsMaxLength })
        return entries.map(entry => {
          const relPath = `${source.baseDir}/${entry}`
          return { label: normalizeWorkLabel(entry), path: relPath }
        })
      } catch (error) {
        if (error instanceof PipelineHostReadError && error.code === 'read' && error.message.includes('超过条目上限')) {
          writeLog('warn', 'pipeline', `work_set_limit block=files dir=${source.baseDir} max=${C().pipeline.itemsMaxLength}`)
          throw new WorkSetLimitError(`工作项超过上限 ${C().pipeline.itemsMaxLength}，请缩小目录或改用清单来源`)
        }
        throw error
      }
    }
    case 'catalog':
      return catalogCandidates(source.key)
    case 'items':
      return source.items.map(label => ({ label }))
    case 'chapter-items':
      return source.items.map(item => ({ label: item.label, path: item.path }))
  }
}


/**
 * 完整解析一个循环的工作项集：枚举 → 权限过滤 → 范围控制（自然序 / 模式 / 前 N 项）。
 * 空集是合法结果（`limit: 0`、全被剔除、目录不存在），调用方按 `warnings` 呈现，不在此报错。
 */
export async function resolveWorkSet(
  source: PipelineWorkSetSource,
  select: PipelineWorkSetSelect | undefined,
  params: { limit?: number; from?: number; only?: PipelineWorkSetSelect['only'] } | undefined,
  context: WorkSetContext,
  blockPath: string[],
): Promise<WorkSetResolution> {
  const diagnostics: WorkSetDiagnostic[] = []
  let enumerated: WorkItemCandidate[]
  if (source.kind === 'manifest') {
    // 清单缺失 = 空集 + 警告（无人值守：数据缺失不阻断运行；再次运行即可处理新清单）
    const content = await readManifestIfExists(context.cwd, source.file)
    if (content === null) {
      writeLog('warn', 'pipeline', `manifest_missing file=${source.file} block=${blockPath.join('/')}`)
      diagnostics.push({
        blockPath,
        message: `清单文件 ${source.file} 尚不存在：本轮不展开该循环（清单生成后再次运行即可逐项执行）`,
      })
      return { items: [], diagnostics }
    }
    enumerated = manifestLines(content)
  } else {
    try {
      enumerated = await candidatesOf(source, context)
    } catch (error) {
      if (error instanceof WorkSetLimitError) {
        diagnostics.push({ blockPath, message: error.message })
        return { items: [], diagnostics }
      }
      throw error
    }
  }
  // satisfied 判定可能需要现读磁盘（产物是否已落盘），先逐项求值再交给纯函数做范围收窄
  const only = params?.only ?? select?.only ?? 'all'
  const flags = new Map<string, boolean>()
  const candidateKey = (candidate: WorkItemCandidate): string => `${candidate.path ?? ''}\u0000${candidate.label}`
  if (only !== 'all') {
    // 判定顺序与 selectWorkItems 的自然序一致：{{item.index}} 在判定与运行期必须是同一个序号
    const ordered = sortWorkItems(enumerated)
    for (const [index, candidate] of ordered.entries()) {
      flags.set(candidateKey(candidate), await context.isSatisfied(candidate, index + 1, ordered.length))
    }
  }
  const items = selectWorkItems(enumerated, select, params, candidate => flags.get(candidateKey(candidate)) ?? false)
  if (items.length === 0) {
    let message = '工作集为空（来源未枚举到任何项：目录为空、匹配式无命中或清单无内容）'
    if (enumerated.length > 0) message = `范围控制后无工作项（源共 ${enumerated.length} 项）`
    else if (source.kind === 'chapters') {
      message = source.from === 'outline'
        ? '章纲尚未落盘：本轮不展开该正文循环（章纲生成后再次运行即可逐章执行；工作集在运行开始时冻结）'
        : '正文尚未落盘：本轮不展开该循环（目标章节生成后再次运行即可续写）'
    } else if (source.kind === 'scripts') {
      message = source.from === 'outline'
        ? '剧本大纲尚未落盘：本轮不展开该剧本循环（大纲生成后再次运行即可逐集执行）'
        : '剧本正文尚未落盘：本轮不展开该循环（目标集生成后再次运行即可续写）'
    }
    diagnostics.push({ blockPath, message })
  }
  return { items, diagnostics }
}

/**
 * 枚举项对应的全部「产物路径」（`only: 'missing'` 的判定依据）。
 * 取子树全部 task 的声明式输出模板，按项替换占位符后归一：
 *   - `{{item.name}}` → 项标签（章节、卷名、清单行、枚举项通用）
 *   - `{{item.file}}` → 项路径（清单 / 枚举 / 常量目录没有文件实体，此时回退为标签）
 * 模板里还有其它占位符（典型是枚举期不可解析的运行输入 `{{input}}`）时无法证明整项已满足：
 * 返回空数组——判定方（candidateSatisfied）按「不满足」处理，把该项留在返工范围里。
 * 若只静默跳过该条，其余产物在场就会把整项判成已满足，`{{input}}` 产物在 only:'missing'
 * 下永远不补写。
 */
export function declaredArtifactPaths(
  writes: readonly string[],
  candidate: WorkItemCandidate,
  index = 1,
  total = 1,
): string[] {
  const resolved: string[] = []
  for (const template of writes) {
    const path = template
      .replace(/\{\{item\.name\}\}/g, candidate.label)
      .replace(/\{\{item\.file\}\}/g, candidate.path ?? candidate.label)
      .replace(/\{\{item\.index\}\}/g, String(index))
      .replace(/\{\{item\.total\}\}/g, String(total))
    if (/\{\{|\}\}/.test(path)) return []
    resolved.push(path.replace(/\\/g, '/').replace(/^\.\//, ''))
  }
  return [...new Set(resolved)]
}


