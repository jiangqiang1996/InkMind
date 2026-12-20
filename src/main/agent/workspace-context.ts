import { join, resolve } from 'node:path'
import { readFile } from 'node:fs/promises'
import { C } from '../../shared/app-config.js'
import type { WorkKind } from '../../shared/work-kind.js'
import { getAppConfigDir, getWorkspaceRoot } from '../fs/workspace-init.js'

/** 在上下文边界统一归一化路径，使等价写法共享同一个键。
 *  反斜杠→正斜杠仅限 win32：POSIX 上反斜杠是合法文件名字符，替换会破坏真实路径 */
export function normalizeContextPath(path: string): string {
  return process.platform === 'win32' ? path.replace(/\\/g, '/') : path
}

/** 解析用于去重的上下文路径键，包含工作空间绝对路径。 */
export function contextPathKey(cwd: string, path: string): string {
  const absolutePath = resolve(cwd, normalizeContextPath(path))
  return process.platform === 'win32' ? absolutePath.toLowerCase() : absolutePath
}

/** 代理指令文件绝对路径（工作空间根 AGENTS.md；工作空间未配置时回退用户配置目录）。
 * 注入由官方插件 @deepseek-ai/dsh-agent-instructions 完成（dshHome 指向工作空间根，
 * 读同一文件）；此处读取仅供设置页回显。 */
export async function globalInstructionsPath(): Promise<string> {
  const root = await getWorkspaceRoot()
  return root ? join(root, C().paths.workspaceInstructionsFile) : join(getAppConfigDir(), C().paths.workspaceInstructionsFile)
}

/** 读取代理指令（工作空间根 AGENTS.md；缺失返回 null）。
 * 仅 ENOENT 静默（未创建 AGENTS.md 是常态），其余故障（权限/句柄）留痕后按缺失降级
 *（agent-presets readAgentPresetsFile 同口径） */
export async function readGlobalInstructions(): Promise<string | null> {
  try {
    return await readFile(await globalInstructionsPath(), 'utf-8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      console.warn('[workspace-context] 代理指令文件读取失败（按缺失处理）:', err)
    }
    return null
  }
}

/** 系统提示上下文注入点（dsh systemPrompt.context 的最小结构契约） */
interface SystemPromptSink {
  context: (opts: { name: string; order: number; text: string }) => void
}

/** 系统提示段注入点（dsh systemPrompt.section 的最小结构契约） */
interface SystemPromptSectionSink {
  section: (opts: { name: string; order: number; text: string }) => void
}

// 目录指南的系统提示注入优先级（limits.directoryGuideOrder，注入点函数内读取 C()）

/** 通用注入：文本非 null 时按指定优先级注册一段系统提示上下文（现行调用方只产出 null 或非空串） */
function injectContext(systemPrompt: SystemPromptSink, name: string, order: number, text: string | null): void {
  if (text !== null) {
    systemPrompt.context({ name, order, text })
  }
}

/** 共享注入点：把代理目录指南注册为系统提示上下文（优先级 limits.directoryGuideOrder）。 */
export function injectDirectoryGuide(
  systemPrompt: SystemPromptSink,
  guide: string | null,
): void {
  injectContext(systemPrompt, 'inkmind:directory-guide', C().limits.directoryGuideOrder, guide)
}

/**
 * 共享注入点：把代理读取范围注册为系统提示段（优先级 limits.readPolicyOrder）。
 * 用 section 而非 context：读取范围是硬边界，不应被目录指南的工具性说明冲淡；
 * complete=true 的自定义人设会独占系统提示词，本段随之不生效（由用户显式选择完整接管）。
 */
export function injectReadPolicy(
  systemPrompt: SystemPromptSectionSink,
  text: string | null,
): void {
  if (text === null || text.length === 0) return
  systemPrompt.section({ name: 'inkmind:read-policy', order: C().limits.readPolicyOrder, text })
}

/** 共享注入点：把任务范围策略注册为系统提示段（优先级 limits.taskScopePolicyOrder，位于读取范围之前）。 */
export function injectTaskScopePolicy(
  systemPrompt: SystemPromptSectionSink,
  text: string | null,
): void {
  if (text === null || text.length === 0) return
  systemPrompt.section({ name: 'inkmind:task-scope-policy', order: C().limits.taskScopePolicyOrder, text })
}

/**
 * 构建章节字数硬约束文本：静态文案，不再携带区间数值。
 * 区间是运行期事实，由 count_words、章节写入/提交回执与 script（action=inspect）自动核对；宿主只负责讲清口径与工具用法。
 * 文案为空返回 null（宁可不注入，也不注入没有可执行内容的空段）。
 */
export function buildWordCountPolicy(projectKind: WorkKind | null): string | null {
  if (!projectKind) return null
  const text = projectKind === 'screenplay'
    ? C().writing.screenplayWordCountInstruction
    : C().writing.wordCountInstruction
  return text ? text : null
}

/** 共享注入点：把章节字数硬约束注册为系统提示上下文（优先级 limits.wordCountPolicyOrder）。 */
export function injectWordCountPolicy(
  systemPrompt: SystemPromptSink,
  policyText: string | null,
): void {
  injectContext(systemPrompt, 'inkmind:word-count-policy', C().limits.wordCountPolicyOrder, policyText)
}

/** 正文格式与产物冲突优先级硬规则：以 systemPrompt.section 注入，不依赖可被作者改写的
 *  工作空间 AGENTS.md（存量工作空间不会随安装包更新该文件），保证新旧工作空间同口径。 */
export function injectWritingPolicy(systemPrompt: SystemPromptSectionSink, projectKind: WorkKind | null): void {
  if (!projectKind) return
  const text = projectKind === 'screenplay'
    ? C().writing.screenplayWritingPolicyInstruction
    : C().writing.writingPolicyInstruction
  if (!text) return
  systemPrompt.section({ name: 'inkmind:writing-policy', order: C().limits.writingPolicyOrder, text })
}
