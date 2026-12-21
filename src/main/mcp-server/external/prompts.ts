// 外部驱动模式的流程提示词（单一真源）：
// - MCP Prompts（支持 prompts 的客户端显示为斜杠命令）；
// - get_workflow 工具（不支持 prompts 的客户端兜底）；
// - 两者共用同一份 Markdown 文件与渲染函数，不复制文案。
//
// 提示词只约束流程、路径、格式与校验；内容规则由工作空间/小说 AGENTS.md 承载，
// 文件读写由外部软件自己的工具完成。提示词不再接受任何参数、也不做 {{变量}} 替换：
// 需要小说 ID、目录、写作参数或 AGENTS.md 时，模型必须调用对应工具读取。
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { join } from 'node:path'
import { C } from '../../../shared/app-config.js'
import { readBundleText } from '../../fs/builtin-defaults.js'

interface ExternalPromptSpec {
  name: string
  title: string
  description: string
  /** promptsDir 下的 Markdown 文件名 */
  file: string
  /** 提示词会调用的外部工具（测试用；必须全部存在于 externalCapabilities） */
  tools: string[]
}

export const externalPromptSpecs: readonly ExternalPromptSpec[] = [
  {
    name: 'inkmind_select_novel',
    title: '选择或切换小说',
    description: '用户未指定小说或要求换书时，用 list_novels / resolve_novel 找到具体小说并记住 novelId。',
    file: 'select-novel.md',
    tools: ['list_novels', 'resolve_novel', 'create_novel', 'create_screenplay', 'import_novel', 'get_instructions'],
  },
  {
    name: 'inkmind_workspace_guide',
    title: '工作空间与指令总览',
    description: '读取工作空间/小说布局与 AGENTS.md；所有流程开始前先看这里。',
    file: 'workspace-guide.md',
    tools: ['get_workspace_layout', 'get_novel_layout', 'get_writing_params', 'get_instructions', 'list_novels', 'resolve_novel', 'list_skills', 'read_skill_file', 'run_skill_script'],
  },
  {
    name: 'inkmind_create_novel',
    title: '创建小说',
    description: '调用 create_novel 建书，返回 novelId 与后续上下文；不需要内置模型。',
    file: 'create-novel.md',
    tools: ['create_novel', 'get_novel_layout', 'get_instructions', 'import_novel'],
  },
  {
    name: 'inkmind_create_screenplay',
    title: '创建剧本',
    description: '调用 create_screenplay 新建剧本项目（可基于已有小说复制到 资料库/来源参考/）；基于已有剧本创建小说用 create_novel + sourceNovelId；不修改源项目。',
    file: 'create-screenplay.md',
    tools: ['create_screenplay', 'create_novel', 'list_novels', 'get_novel_layout', 'get_instructions'],
  },
  {
    name: 'inkmind_import_novel',
    title: '导入外部小说',
    description: '三段式导入：import_novel 置备 → 外部模型读候选表/写计划 → import_place 搬运 → import_finish 收口；原稿保留。',
    file: 'import-novel.md',
    tools: ['import_novel', 'import_place', 'import_finish', 'create_novel', 'validate_file'],
  },
  {
    name: 'inkmind_build_outline',
    title: '编写大纲',
    description: '总纲 / 卷纲 / 章纲三层规划；按内容形态选择 .md/.mind/.tl，外部软件写文件。',
    file: 'build-outline.md',
    tools: ['get_novel_layout', 'get_format_spec', 'validate_file', 'get_instructions'],
  },
  {
    name: 'inkmind_plot_threads',
    title: '伏笔与章末钩子台账',
    description: '维护 伏笔/伏笔台账.md；只写台账，正文与章纲只读，不建逐章摘要卡。',
    file: 'plot-threads.md',
    tools: ['get_novel_layout', 'validate_file', 'run_skill_script', 'get_instructions'],
  },
  {
    name: 'inkmind_brainstorm_ideas',
    title: '创意发散',
    description: '给可落地的情节/人物/冲突方案；可把选中的方案写入资料库。',
    file: 'brainstorm-ideas.md',
    tools: ['get_novel_layout', 'get_instructions'],
  },
  {
    name: 'inkmind_build_worldview',
    title: '世界观设计',
    description: '只写支撑本书的核心设定；按内容形态选择 .md/.mind/.tl，外部软件写文件。',
    file: 'build-worldview.md',
    tools: ['get_novel_layout', 'get_format_spec', 'validate_file', 'get_instructions'],
  },
  {
    name: 'inkmind_build_characters',
    title: '角色设计',
    description: '一角色一篇 .md；front matter 字段集以 get_format_spec 的 character-card 规范为准（含 layout/relations）。',
    file: 'build-characters.md',
    tools: ['get_novel_layout', 'get_format_spec', 'validate_file', 'read_character_graph', 'get_instructions'],
  },
  {
    name: 'inkmind_character_card',
    title: '角色卡格式',
    description: '只讲角色卡 front matter 与 relations 结构，要求外部软件按规范创建/编辑。',
    file: 'character-card.md',
    tools: ['get_format_spec', 'validate_file'],
  },
  {
    name: 'inkmind_character_graph',
    title: '角色关系图',
    description: '关系写在角色卡 front matter；.rel 只存取景/排除。读取投影、写卡、校验。',
    file: 'character-graph.md',
    tools: ['get_format_spec', 'read_character_graph', 'validate_file', 'get_novel_layout'],
  },
  {
    name: 'inkmind_mindmap',
    title: '思维导图创建/编辑',
    description: '调用 get_format_spec 取 .mind 结构规范，外部软件写文件，validate_file 校验。',
    file: 'mindmap.md',
    tools: ['get_format_spec', 'validate_file'],
  },
  {
    name: 'inkmind_timeline',
    title: '时间轴创建/编辑',
    description: '调用 get_format_spec 取 .tl 结构规范；章节锚点与时间刻度锚点可并存。',
    file: 'timeline.md',
    tools: ['get_format_spec', 'validate_file'],
  },
  {
    name: 'inkmind_write_body',
    title: '写正文',
    description: 'plan_chapter 取精确路径与上下文 → 外部软件写正文 → validate_file → 完成。',
    file: 'write-body.md',
    tools: ['plan_chapter', 'get_writing_params', 'check_body_text', 'validate_file', 'count_words', 'inspect_body', 'list_novels', 'resolve_novel', 'get_instructions'],
  },
  {
    name: 'inkmind_webnovel_style',
    title: '网文风格建议',
    description: '按平台连载的爽点、节奏、钩子给建议；改写时用外部软件自己的文件工具。',
    file: 'webnovel-style.md',
    tools: ['get_novel_layout', 'validate_file', 'count_words', 'inspect_body', 'get_instructions'],
  },
  {
    name: 'inkmind_golden_three_chapters',
    title: '黄金三章',
    description: '按前三章目标优化开头；逐章用 plan_chapter + validate_file。',
    file: 'golden-three-chapters.md',
    tools: ['plan_chapter', 'validate_file', 'count_words', 'inspect_body', 'get_novel_layout', 'get_instructions'],
  },
  {
    name: 'inkmind_deai_flavor',
    title: '去 AI 味',
    description: 'inspect_body flavor 取命中 → 外部软件改写 → validate_file 复核；不改剧情与设定。',
    file: 'deai-flavor.md',
    tools: ['inspect_body', 'validate_file', 'list_novel_files'],
  },
  {
    name: 'inkmind_consistency_guard',
    title: '一致性巡查',
    description: '只读核对正文、设计、伏笔与关系图，输出问题清单；不修改文件。',
    file: 'consistency-guard.md',
    tools: ['get_novel_layout', 'read_character_graph', 'validate_file', 'count_words'],
  },
  {
    name: 'inkmind_reference_analysis',
    title: '参考作品拆解',
    description: '拆解用户给的参考文本，产出可复用报告；不照搬设定，不把参考作品内容写进正文。',
    file: 'reference-analysis.md',
    tools: ['count_words', 'get_novel_layout', 'run_skill_script'],
  },
  {
    name: 'inkmind_research_notes',
    title: '资料研究',
    description: '收集资料并整理成可复用笔记，写进资料库；外部事实不在本书设定内。',
    file: 'research-notes.md',
    tools: ['get_novel_layout'],
  },
  {
    name: 'inkmind_web_research',
    title: '联网研究',
    description: '使用外部软件自己的联网工具检索，写来源笔记；MCP 不提供联网检索。',
    file: 'web-research.md',
    tools: ['get_novel_layout'],
  },
  {
    name: 'inkmind_build_cover',
    title: '封面提示词与图',
    description: '把作品设定转成封面提示词；用外部软件自己的图像工具出图，保存到 设计/封面设计。',
    file: 'build-cover.md',
    tools: ['get_novel_layout', 'get_instructions'],
  },
  {
    name: 'inkmind_build_publish',
    title: '发版资料',
    description: '写书名、简介、分类标签、试读位置等发版资料到 设计/发版介绍。',
    file: 'build-publish.md',
    tools: ['get_novel_layout', 'validate_file', 'get_instructions'],
  },
  {
    name: 'inkmind_build_screenplay_setting',
    title: '剧本设定与角色表',
    description: '为剧本项目撰写或修订 设计/剧本设定/00-剧本设定.md 与 设计/角色设计/角色表.md（形态、画幅、季数/集数、大纲分组、题材与合规边界；单集时长等校验参数由应用 JSON 维护、用 get_writing_params 读取，不写进设定文件；角色设计只写对剧本有用的内容，不写造型清单或强制完整声线）。',
    file: 'build-screenplay-setting.md',
    tools: ['list_novels', 'resolve_novel', 'get_novel_layout', 'get_writing_params', 'get_instructions', 'list_skills', 'read_skill_file', 'validate_file'],
  },
  {
    name: 'inkmind_build_screenplay_characters',
    title: '剧本角色设计',
    description: '维护 设计/角色设计/角色表.md 的角色档案与关系；角色设计服务剧本，只写对剧情有用的内容（身份、按需的通用年龄阶段、目标/阻碍、关系、可选性格、有叙事功能的显著特征）。视觉资产由独立代理在剧本完成后提取，不作为角色表与剧本创作输入。',
    file: 'build-script-characters.md',
    tools: ['list_novels', 'resolve_novel', 'get_novel_layout', 'get_instructions', 'list_skills', 'read_skill_file', 'get_format_spec', 'read_character_graph', 'validate_file'],
  },
  {
    name: 'inkmind_build_screenplay_outline',
    title: '规划剧本大纲',
    description: '一季总纲 + 每 x 集滚动批次的集纲（NNNN-标题.md，极度精简），不写剧本正文。',
    file: 'build-screenplay-outline.md',
    tools: ['list_novels', 'resolve_novel', 'get_novel_layout', 'get_writing_params', 'get_instructions', 'list_skills', 'read_skill_file', 'validate_file'],
  },
  {
    name: 'inkmind_write_script',
    title: '写剧本',
    description: '先用 get_writing_params 取单集时长口径，再逐场增量写 剧本/NNNN-标题.script（script write/patch/inspect），制作级自包含正文，写后核对单集总时长与格式并做 AI 味审查（字数与场数只统计）。',
    file: 'write-script.md',
    tools: ['list_novels', 'resolve_novel', 'get_novel_layout', 'get_writing_params', 'get_instructions', 'list_skills', 'read_skill_file', 'script', 'validate_file', 'inspect_body'],
  },
  {
    name: 'inkmind_check_screenplay',
    title: '剧本校验与体检',
    description: '用 script inspect / validate_file / inspect_body 逐项报告格式、单集总时长（唯一硬约束；单场时长仅展示不校验，字数与场数只统计）与 AI 味；默认只读，用户明确要求时才修复。',
    file: 'check-screenplay.md',
    tools: ['list_novels', 'resolve_novel', 'get_novel_layout', 'get_writing_params', 'get_instructions', 'list_skills', 'read_skill_file', 'script', 'validate_file', 'count_words', 'inspect_body', 'read_character_graph'],
  },
  {
    name: 'inkmind_adapt_screenplay',
    title: '小说改编剧本',
    description: '基于已有小说/来源参考创作剧本：改编决策、一季总纲与滚动集纲、逐场写 .script 并核对。来源参考只读。',
    file: 'adapt-screenplay.md',
    tools: ['create_screenplay', 'list_novels', 'resolve_novel', 'get_novel_layout', 'get_writing_params', 'get_instructions', 'list_skills', 'read_skill_file', 'script', 'validate_file', 'inspect_body'],
  },
  {
    name: 'inkmind_novelize_screenplay',
    title: '剧本小说化',
    description: '基于已有剧本/来源参考创作小说：章节化、逐章扩写并写入 正文/，写前体检、写后校验与字数核对。来源参考只读。',
    file: 'novelize-screenplay.md',
    tools: ['create_novel', 'list_novels', 'resolve_novel', 'get_novel_layout', 'get_writing_params', 'get_instructions', 'list_skills', 'read_skill_file', 'check_body_text', 'validate_file', 'count_words', 'inspect_body'],
  },
  {
    name: 'inkmind_format_reference',
    title: '格式规范总览',
    description: '列出所有可创建格式与 get_format_spec 用法；不写文件。',
    file: 'format-reference.md',
    tools: ['get_format_spec', 'validate_file', 'list_novels', 'resolve_novel', 'script'],
  },
]

export const externalPromptNames: readonly string[] = externalPromptSpecs.map(spec => spec.name)

const promptCache = new Map<string, string>()

async function promptText(file: string): Promise<string> {
  const cached = promptCache.get(file)
  if (cached !== undefined) return cached
  const text = await readBundleText(join(C().mcpServer.external.promptsDir, file))
  promptCache.set(file, text)
  return text
}

/** 渲染流程文本（Prompt 与 get_workflow 共用）：静态文本，不做任何变量替换。 */
export async function renderWorkflow(name: string): Promise<string> {
  const spec = externalPromptSpecs.find(item => item.name === name)
  if (!spec) throw new Error(`未知流程：${name}`)
  return promptText(spec.file)
}

/** 注册 MCP Prompts（无参数；需要上下文时由模型调用工具读取） */
export function registerExternalPrompts(server: McpServer): void {
  for (const spec of externalPromptSpecs) {
    server.registerPrompt(spec.name, {
      title: spec.title,
      description: spec.description,
      argsSchema: {},
    }, async () => ({
      messages: [{
        role: 'user' as const,
        content: { type: 'text' as const, text: await renderWorkflow(spec.name) },
      }],
    }))
  }
}
