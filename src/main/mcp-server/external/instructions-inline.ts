// 外部驱动模式的 AGENTS.md 内联读取（单一真源）：
// - novelLayout（get_novel_layout / create_novel / resolve_novel 的选中布局）随回执附带全局与项目指令；
// - 流程提示词不再追加指令节：流程文本是静态的，指令由 get_instructions 工具读取；
// - 全部有界（mcpServer.external.instructionsInlineMaxChars），读取失败降级为占位说明——
//   指令文件缺失/损坏绝不能让布局渲染失败（外部创作的路径契约优先）。
import { open, readFile, stat } from 'node:fs/promises'
import { describeError } from '../../../shared/error-text.js'

/** 单份指令文件的内联形态：内容超限时只带截断标记，由调用方提示用文件工具读全文 */
export interface InlineInstruction {
  path: string
  exists: boolean
  bytes?: number
  truncated?: boolean
  content?: string
  error?: string
}

/** 读取一份指令文件（绝不抛错：存在性/读取失败都降级为结构化占位） */
export async function readInlineInstruction(path: string, maxChars: number): Promise<InlineInstruction> {
  const info = await stat(path).catch(() => null)
  if (!info?.isFile()) return { path, exists: false }
  const base: InlineInstruction = { path, exists: true, bytes: info.size }
  const limit = Math.max(0, maxChars)
  // 先按字符上限换算字节上限：超大 AGENTS.md（如被替换为 GB 级文件）只读有界前缀，
  // 不得先整份读入字符串再截断（主进程内存峰值随文件大小暴涨）。
  const maxPrefixBytes = limit * 4
  if (info.size > maxPrefixBytes) {
    try {
      const handle = await open(path, 'r')
      try {
        const buffer = Buffer.alloc(Math.max(0, maxPrefixBytes))
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0)
        return { ...base, truncated: true, content: buffer.subarray(0, bytesRead).toString('utf-8').slice(0, limit) }
      } finally {
        await handle.close()
      }
    } catch (error) {
      return { ...base, error: describeError(error) }
    }
  }
  let raw: string
  try {
    raw = await readFile(path, 'utf-8')
  } catch (error) {
    return { ...base, error: describeError(error) }
  }
  if (raw.length > limit) return { ...base, truncated: true, content: raw.slice(0, limit) }
  return { ...base, content: raw }
}

/** 全局 + 项目两份指令一次读齐（布局回执用；各自独立缺省，互不影响） */
export async function readInstructionPair(
  globalPath: string,
  projectPath: string,
  maxChars: number,
): Promise<{ global: InlineInstruction; project: InlineInstruction }> {
  const [global, project] = await Promise.all([
    readInlineInstruction(globalPath, maxChars),
    readInlineInstruction(projectPath, maxChars),
  ])
  return { global, project }
}
