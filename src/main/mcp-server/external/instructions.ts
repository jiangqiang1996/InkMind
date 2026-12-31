// 统一 MCP 服务的 initialize instructions：工作空间路径 + 硬规则 + 可用流程清单。
// 文案真源 defaults/external-mcp/instructions.md；本文件只读取，不做任何变量替换。
import { C } from '../../../shared/app-config.js'
import { readBundleText } from '../../fs/builtin-defaults.js'
import { writeLog } from '../../logger.js'

let cachedTemplate: string | null = null

function fallbackInstructions(): string {
  return [
    '墨灵统一 MCP 服务：不提供内置模型或代理对话；你（外部 AI 软件）通过本服务即可完整操作工作空间。',
    '提供作品布局、绝对路径、任意文件读写/删除/移动、全局与项目记忆、工具/代理/技能/插件目录、设置修改、格式规范、校验、统计、导入编排与流程提示。',
    '作品级操作必须显式带 novelId；缺省时先调用 list_novels / resolve_novel；创建小说用 create_novel，创建剧本用 create_screenplay，导入用 import_novel。',
    '工作空间与作品路径、AGENTS.md 内容、写作参数与区间都通过工具读取：get_workspace_layout / get_novel_layout / get_instructions（写作参数与区间见 get_novel_layout / plan_chapter / count_words / validate_file 回执）。',
    '思维导图/时间轴/关系图/角色卡先调用 get_format_spec，写完调用 validate_file；剧本 .script 用 script 工具写入并校验，小说章节正文写前 check_body_text、写后 validate_file。',
    '全部工具直接执行，不需要在墨灵界面内确认或审批；文件操作请用绝对路径，工具返回的所有路径均为绝对路径。',
    '技能包经 list_skills / read_skill_file / run_skill_script 使用；记忆经 get_memory / set_memory 读写；代理/工具经 list_agents / get_agent / list_tools 读取；设置经 get_settings / set_setting / update_app_settings / update_mcp_config 读写。',
    '经宿主事务写入（script / chapter_write / chapter_patch）按版本仓库规则留快照；外部软件自己的文件工具直接改写不留墨灵版本历史；导入原稿保留在资料库/导入原稿。',
    '目录结构、正文/剧本格式、文风基线与质量要求以当前作品的项目 AGENTS.md 与流程提示词为准；产物冲突只有同一事实明确对立才算冲突，低优先级修改以符合高优先级，作者当轮明确裁决优先。',
    '本服务不支持任何提示词变量或模板占位符：需要动态数据时调用工具，不要使用双花括号变量。',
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
  return template()
}
