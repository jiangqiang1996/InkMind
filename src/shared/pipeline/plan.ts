// 单元计划的纯逻辑：单元键派生、占位符替换、目标与声明式路径装配
//
// 单元键是运行期唯一标识，同时用于运行记录分片文件名（units/<safeSegment(key)前80>-<hash>.json）
// 与会话 id 后缀（pipeline:<runId>:<key>:<Date.now()>）。键里出现的字符必须是文件名安全字符：
// 编译期把作用域标签里的路径分隔符与非法字符折算成安全形态（safeSegment）。

import type { PipelineBlock, PipelineTaskBlock, PipelineWorkItem } from '../types/pipeline.js'
import { agentLabels } from '../types/agent.js'
import { C } from '../app-config.js'
import { isSafePathSegment } from '../rel-path.js'

/** 区块集合内的唯一 id 校验（编译期调用；重复 id 会让单元键碰撞） */
export function assertUniqueBlockIds(blocks: readonly PipelineBlock[]): void {
  const seen = new Set<string>()
  const walk = (nodes: readonly PipelineBlock[]): void => {
    for (const node of nodes) {
      if (seen.has(node.id)) throw new Error(`区块 ID 重复：${node.id}`)
      seen.add(node.id)
      if (node.kind === 'task') continue
      walk(node.children)
    }
  }
  walk(blocks)
}

/** 树深（单块树深度为 1）；编译期对照 pipeline.blockMaxDepth 硬校验 */
export function blockTreeDepth(blocks: readonly PipelineBlock[]): number {
  let deepest = 0
  for (const node of blocks) {
    const inner = node.kind === 'task' ? 1 : 1 + blockTreeDepth(node.children)
    if (inner > deepest) deepest = inner
  }
  return deepest
}

/** 树内全部 task 区块（编译器校验代理成员资格用） */
export function collectTasks(blocks: readonly PipelineBlock[]): PipelineTaskBlock[] {
  const out: PipelineTaskBlock[] = []
  for (const node of blocks) {
    if (node.kind === 'task') {
      out.push(node)
      continue
    }
    out.push(...collectTasks(node.children))
  }
  return out
}

/** 树内全部块（渲染层树编辑器与「区块禁用」校验用） */
export function collectBlocks(blocks: readonly PipelineBlock[]): PipelineBlock[] {
  const out: PipelineBlock[] = []
  for (const node of blocks) {
    out.push(node)
    if (node.kind !== 'task') out.push(...collectBlocks(node.children))
  }
  return out
}

/** 单元的主产物：正文产物优先（正文类硬门禁只对正文生效），否则首条声明产物。
 *  与编译期判定派生共用同一取法——正文不在 writes 首位时也必须有正文判定。 */
export function primaryArtifactOf(writes: readonly string[]): string | undefined {
  const body = writes.find(path => path.startsWith(`${C().dirNames.mainText}/`))
  return body ?? writes[0]
}

/** 键片段安全化：路径分隔符、控制字符与 Windows 非法字符折成连字符，保留中文与数字可读性 */
export function safeSegment(raw: string): string {
  const cleaned = raw.replace(/[\u0000-\u001f\u007f\\/:*?"<>|\s]+/g, '-').replace(/-{2,}/g, '-').replace(/^-+|-+$/g, '')
  return cleaned.length > 0 ? cleaned : '_'
}

/** 单元键：区块路径（循环区块 id 逐层）+ 全部外层循环项标签 + task id。
 *  外层项标签必须全量入键：只取最内层项时，两个外层项下的同名内层项会折出同一个键
 *  （编译期报「工作项名只差空白或连字符」，作者无从下手）。 */
export function unitKeyOf(blockPath: readonly string[], itemLabels: readonly string[], taskId: string): string {
  const parts = blockPath.map(safeSegment)
  for (const label of itemLabels) parts.push(safeSegment(label))
  parts.push(safeSegment(taskId))
  return parts.join('::')
}

/**
 * 占位符替换（函数形式替换，产出文本中的 $& 等序列不会被二次解释）。
 * 替换表 = 运行输入 + 循环项占位符；不在替换表内的占位符原样保留。
 */
export function renderInstructionPlaceholders(
  template: string,
  values: ReadonlyMap<string, string>,
): string {
  // 只扫描原模板一次：替换值里即使含另一个 {{...}} 也保持字面量，不被二次展开。
  return template.replace(/\{\{([^{}]+)\}\}/g, (full, name: string) => values.has(name) ? values.get(name)! : full)
}

/** 任务展示名（程序派生，界面不暴露手填名称）：代理名 · 目标首行 */
export function taskLabelOf(task: PipelineTaskBlock): string {
  const labels = agentLabels() as Readonly<Record<string, string>>
  const agent = labels[task.agentId] ?? task.agentId
  const firstLine = task.goal.split(/\r?\n/).map(line => line.trim()).find(line => line !== '') ?? ''
  return firstLine ? `${agent} · ${firstLine}` : agent
}

/** 单元展示名（taskLabelOf + 循环项标签后缀）：单元结果快照/错误提示与运行事件、
 *  运行摘要共用同一本地化口径——此前 unit-runner 本地保留的裸 agentId 实现会让
 *  结果面板出现未本地化代理名（单一实现收敛见 unit-runner 消费点） */
export function unitLabelOf(task: PipelineTaskBlock, item?: PipelineWorkItem): string {
  const base = taskLabelOf(task)
  return item ? `${base}｜${item.label}` : base
}

/** 占位符替换表（目标 / 声明式输出共用同一张表：运行输入 + 循环项占位符） */
function placeholderValues(item: PipelineWorkItem | undefined, runInput: string): Map<string, string> {
  const values = new Map<string, string>([['input', runInput]])
  for (const [name, value] of Object.entries(item?.placeholders ?? {})) values.set(name, value)
  return values
}

/** 单元目标装配：注入运行输入与循环项占位符（其余占位符原样透传给模型） */
export function assembleGoal(
  task: PipelineTaskBlock,
  item: PipelineWorkItem | undefined,
  runInput: string,
): string {
  return renderInstructionPlaceholders(task.goal, placeholderValues(item, runInput))
}

/** 声明式输出路径装配（与目标同一套占位符；未替换的占位符原样保留，由校验拦截） */
export function assembleWritePaths(
  writes: readonly string[] | undefined,
  item: PipelineWorkItem | undefined,
  runInput: string,
): string[] {
  const values = placeholderValues(item, runInput)
  return (writes ?? []).map(path => renderInstructionPlaceholders(path, values))
}

/** 装配后仍残留占位符即声明式路径无效（编译期拒绝，避免运行期写到字面路径上） */
export function hasUnresolvedPlaceholder(text: string): boolean {
  return /\{\{[^}]*\}\}/.test(text)
}

/** 声明式路径必须是工作空间相对路径（绝对路径、盘符、上溯、空段/`.` 段、冒号、
 *  段尾点/空格、控制字符、Windows 非法字符与保留设备名一律拒绝）。
 *  词法口径与写盘道 isSafeRelativePath 及 isSafePathSegment 对齐（仅额外允许目录产物的
 *  单个尾斜杠）：带 NTFS 备用数据流冒号（`资料/x:stream.md`）或 Win32 静默归一的尾随
 *  点/空格段的声明，写入道会在运行期拒绝、初轮与修复轮全烧 token——「烧 token 前拒绝」
 *  的编译承诺必须用同一把尺兑现 */
export function isRelativeWorkspacePath(path: string): boolean {
  if (!path || path.includes('\0') || path.includes(':')) return false
  const posix = path.replace(/\\/g, '/')
  if (posix.startsWith('/')) return false
  const body = posix.endsWith('/') ? posix.slice(0, -1) : posix
  return body.split('/').every(part => isSafePathSegment(part))
}

/** 声明式路径归一（统一 POSIX 分隔、逐段拒绝 `.`/空段、保留目录尾斜杠；校验失败即抛中文错误）。
 *  先反复削掉开头的 `./`：`././.inkmind/...` 必须与 `.inkmind/...` 同判，否则配置目录围栏会被前缀变形绕过。 */
export function normalizeDeclaredPath(path: string, label: string): string {
  if (path !== path.trim()) throw new Error(`${label}不得包含首尾空白：${path}`)
  let posix = path.replace(/\\/g, '/')
  if (hasUnresolvedPlaceholder(posix)) throw new Error(`${label}含未替换的占位符：${path}`)
  while (posix.startsWith('./')) posix = posix.slice(2)
  const directory = posix.endsWith('/')
  const body = directory ? posix.slice(0, -1) : posix
  const parts = body.split('/')
  if (!isRelativeWorkspacePath(posix)) {
    // 空段 / `.` 段是旧错误合同里的「不规范路径」；绝对路径、上溯、盘符、Windows 非法段等报相对路径错误
    const absoluteLike = posix.startsWith('/') || /^[A-Za-z]:/.test(posix)
    if (!absoluteLike && body && parts.some(part => part === '' || part === '.')) {
      throw new Error(`${label}必须是规范的工作空间相对路径：${path}`)
    }
    throw new Error(`${label}必须是工作空间相对路径：${path}`)
  }
  return `${parts.join('/')}${directory ? '/' : ''}`
}

/** 声明式路径模板的占位符白名单（只有循环项与运行输入可出现在路径里）。 */
const PATH_PLACEHOLDER = /\{\{[^{}]*\}\}/g

/**
 * 校验并归一化声明式路径模板：先按白名单把合法占位符替换为安全探测值，再走运行期同款
 * normalizeDeclaredPath；占位符之外的任何形态（未知占位符、`.`/空段、首尾空白等）一律拒绝。
 * 通过时返回归一后的模板文本（POSIX 分隔、去掉前导 `./`，保留占位符原样）。
 * 编译期（任务输出校验）与保存期（definition-store 校验）共用这一把尺。
 */
export function normalizeDeclaredPathTemplate(path: string, label: string): string {
  const probe = path
    .replace(/\{\{item\.file\}\}/g, 'x')
    .replace(/\{\{item\.name\}\}/g, 'x')
    .replace(/\{\{item\.index\}\}/g, '1')
    .replace(/\{\{item\.total\}\}/g, '1')
    .replace(/\{\{input\}\}/g, 'x')
  const residual = probe.match(PATH_PLACEHOLDER)
  if (residual) throw new Error(`${label}含无法解析的占位符 ${residual[0]}：${path}`)
  normalizeDeclaredPath(probe, label)
  let normalized = path.replace(/\\/g, '/')
  while (normalized.startsWith('./')) normalized = normalized.slice(2)
  return normalized
}

