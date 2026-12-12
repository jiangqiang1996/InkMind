// 外部驱动模式的 initialize instructions：工作空间路径 + 硬规则 + 可用流程清单。
// 文案真源 defaults/external-mcp/instructions.md；这里只做占位替换与工作空间探测。
import { join } from 'node:path'
import { C } from '../../../shared/app-config.js'
import { readBundleText } from '../../fs/builtin-defaults.js'
import { writeLog } from '../../logger.js'
import { externalPromptSpecs } from './prompts.js'

let cachedTemplate: string | null = null

function fallbackInstructions(): string {
  return [
    '墨灵外部驱动模式：本服务不提供内置模型，也不替你写文件。',
    '所有内容生成与文件读写由你（外部软件）完成；墨灵只提供建书、路径、格式规范、校验、统计、技能包、导入编排与流程提示。',
    '小说级操作必须显式带 novelId；缺省时先调用 list_novels / resolve_novel，或 create_novel / import_novel。',
    '全局与项目 AGENTS.md 内容会内联在布局回执与流程提示词末尾；优先级：用户当轮指令 > 项目 AGENTS.md > 全局 AGENTS.md。',
    '思维导图/时间轴/关系图/角色卡先调用 get_format_spec，写完调用 validate_file。',
    '全部工具直接执行，不需要在墨灵界面内确认或审批；技能包经 list_skills / read_skill_file / run_skill_script 使用。',
    '外部写入不记版本历史；导入原稿保留在资料库/导入原稿。',
    '正文格式硬约束：第 1 行章节标题、第 2 行全文唯一空行、第 3 行起每段两个全角空格缩进，段落之间不得出现任何空白行；写前 check_body_text、写后 validate_file。',
    '产物冲突裁决：只有明确对立才算冲突；优先级 世界观设定 > 角色设定 > 总纲 > 卷纲 > 章纲 > 正文/伏笔；低优先级修改以符合高优先级。同类型靠前优先（第一章与第二章冲突以第一章为准）。',
  ].join('\n')
}

async function template(): Promise<string> {
  if (cachedTemplate !== null) return cachedTemplate
  try {
    cachedTemplate = await readBundleText(C().mcpServer.external.instructionsFile)
  } catch (error) {
    writeLog('warn', 'mcp-server', `外部驱动模式 instructions 读取失败，使用内置兜底：${String(error)}`)
    cachedTemplate = fallbackInstructions()
  }
  return cachedTemplate
}

export async function buildExternalInstructions(): Promise<string> {
  const text = await template()
  let workspaceRoot = '（工作空间未配置）'
  let globalInstructions = '（工作空间未配置）'
  try {
    // 延迟导入：instructions 构建发生在请求热路径，避免顶层把 fs/workspace 依赖拉进 MCP 模块求值
    const { getWorkspaceRoot } = await import('../../fs/workspace-init.js')
    const root = await getWorkspaceRoot()
    if (root) {
      workspaceRoot = root
      globalInstructions = join(root, C().paths.workspaceInstructionsFile)
    }
  } catch {
    // 工作空间不可达时保留占位，工具调用会返回具体中文错误
  }
  return text
    .replace(/\{\{workspaceRoot\}\}/g, workspaceRoot)
    .replace(/\{\{globalInstructionsPath\}\}/g, globalInstructions)
    .replace(/\{\{workflowNames\}\}/g, externalPromptSpecs.map(spec => `- ${spec.name}：${spec.description}`).join('\n'))
}
