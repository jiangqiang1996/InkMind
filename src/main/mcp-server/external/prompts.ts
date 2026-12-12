// 外部驱动模式的流程提示词（单一真源）：
// - MCP Prompts（支持 prompts 的客户端显示为斜杠命令）；
// - get_workflow 工具（不支持 prompts 的客户端兜底）；
// - 两者共用同一份 Markdown 文件与渲染函数，不复制文案。
//
// 提示词只约束流程、路径、格式与校验；内容规则由工作空间/小说 AGENTS.md 承载，
// 文件读写由外部软件自己的工具完成。小说级 prompt 缺 novelId 时返回“先选小说”的引导，
// 不渲染完整流程（避免模型在错误的小说里开始创作）。
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { join } from 'node:path'
import { C } from '../../../shared/app-config.js'
import { readBundleText } from '../../fs/builtin-defaults.js'
import { listNovelOptions } from '../../workspace-tools/basic-ops.js'
import {
  NovelContextError,
  novelLayout,
  resolveNovelContext,
  workspaceRoot,
  type NovelLayout,
} from './context.js'
import { readInlineInstruction, type InlineInstruction } from './instructions-inline.js'

interface ExternalPromptSpec {
  name: string
  title: string
  description: string
  /** promptsDir 下的 Markdown 文件名 */
  file: string
  /** true = 必须带 novelId；缺省时只返回选择引导 */
  novelScoped: boolean
  /** 可选参数（全部按字符串传入；提示词内用 {{name}} 占位） */
  args: Record<string, string>
  /** 提示词会调用的外部工具（测试用；必须全部存在于 externalCapabilities） */
  tools: string[]
}

export const externalPromptSpecs: readonly ExternalPromptSpec[] = [
  {
    name: 'inkmind_select_novel',
    title: '选择或切换小说',
    description: '用户未指定小说或要求换书时，用 list_novels / resolve_novel 找到具体小说并记住 novelId。',
    file: 'select-novel.md',
    novelScoped: false,
    args: { query: '书名 / id / 路径（可省）' },
    tools: ['list_novels', 'resolve_novel', 'create_novel', 'import_novel'],
  },
  {
    name: 'inkmind_workspace_guide',
    title: '工作空间与指令总览',
    description: '读取全局/项目 AGENTS.md、目录结构与文件格式选择规则；所有流程开始前先看这里。',
    file: 'workspace-guide.md',
    novelScoped: false,
    args: { novelId: '小说 ID（可省；提供时返回项目 AGENTS.md）' },
    tools: ['get_workspace_layout', 'get_novel_layout', 'get_instructions', 'list_skills', 'read_skill_file', 'run_skill_script'],
  },
  {
    name: 'inkmind_create_novel',
    title: '创建小说',
    description: '调用 create_novel 建书，返回 novelId 与后续上下文；不需要内置模型。',
    file: 'create-novel.md',
    novelScoped: false,
    args: { name: '书名（可省）', author: '作者名（可省）' },
    tools: ['create_novel', 'get_novel_layout', 'get_instructions'],
  },
  {
    name: 'inkmind_import_novel',
    title: '导入外部小说',
    description: '三段式导入：import_novel 置备 → 外部模型读候选表/写计划 → import_place 搬运 → import_finish 收口；原稿保留。',
    file: 'import-novel.md',
    novelScoped: false,
    args: { sources: '原稿绝对路径（可省，用户未给时先询问）' },
    tools: ['import_novel', 'import_place', 'import_finish', 'get_novel_layout'],
  },
  {
    name: 'inkmind_build_outline',
    title: '编写大纲',
    description: '总纲 / 卷纲 / 章纲三层规划；按内容形态选择 .md/.mind/.tl，外部软件写文件。',
    file: 'build-outline.md',
    novelScoped: true,
    args: { instruction: '用户当轮的跨度/要求（可省）' },
    tools: ['get_novel_layout', 'get_format_spec', 'validate_file'],
  },
  {
    name: 'inkmind_plot_threads',
    title: '伏笔与章末钩子台账',
    description: '维护 伏笔/伏笔台账.md；只写台账，正文与章纲只读，不建逐章摘要卡。',
    file: 'plot-threads.md',
    novelScoped: true,
    args: { instruction: '用户当轮要求（可省）' },
    tools: ['get_novel_layout', 'validate_file', 'run_skill_script'],
  },
  {
    name: 'inkmind_brainstorm_ideas',
    title: '创意发散',
    description: '给可落地的情节/人物/冲突方案；可把选中的方案写入资料库。',
    file: 'brainstorm-ideas.md',
    novelScoped: true,
    args: { instruction: '用户当轮要求（可省）' },
    tools: ['get_novel_layout'],
  },
  {
    name: 'inkmind_build_worldview',
    title: '世界观设计',
    description: '只写支撑本书的核心设定；按内容形态选择 .md/.mind/.tl，外部软件写文件。',
    file: 'build-worldview.md',
    novelScoped: true,
    args: { instruction: '用户当轮要求（可省）' },
    tools: ['get_novel_layout', 'get_format_spec', 'validate_file'],
  },
  {
    name: 'inkmind_build_characters',
    title: '角色设计',
    description: '一角色一篇 .md；front matter 字段集以 get_format_spec 的 character-card 规范为准（含 layout/relations）。',
    file: 'build-characters.md',
    novelScoped: true,
    args: { instruction: '用户当轮要求（可省）' },
    tools: ['get_novel_layout', 'get_format_spec', 'validate_file', 'read_character_graph'],
  },
  {
    name: 'inkmind_character_card',
    title: '角色卡格式',
    description: '只讲角色卡 front matter 与 relations 结构，要求外部软件按规范创建/编辑。',
    file: 'character-card.md',
    novelScoped: true,
    args: { instruction: '用户当轮要求（可省）' },
    tools: ['get_format_spec', 'validate_file'],
  },
  {
    name: 'inkmind_character_graph',
    title: '角色关系图',
    description: '关系写在角色卡 front matter；.rel 只存取景/排除。读取投影、写卡、校验。',
    file: 'character-graph.md',
    novelScoped: true,
    args: { instruction: '用户当轮要求（可省）', relPath: '.rel 路径（可省）' },
    tools: ['get_format_spec', 'read_character_graph', 'validate_file'],
  },
  {
    name: 'inkmind_mindmap',
    title: '思维导图创建/编辑',
    description: '调用 get_format_spec 取 .mind 结构规范，外部软件写文件，validate_file 校验。',
    file: 'mindmap.md',
    novelScoped: true,
    args: { instruction: '用户当轮要求（可省）', name: '导图名称（可省）' },
    tools: ['get_format_spec', 'validate_file', 'get_novel_layout'],
  },
  {
    name: 'inkmind_timeline',
    title: '时间轴创建/编辑',
    description: '调用 get_format_spec 取 .tl 结构规范；章节锚点与时间刻度锚点可并存。',
    file: 'timeline.md',
    novelScoped: true,
    args: { instruction: '用户当轮要求（可省）', name: '时间轴名称（可省）' },
    tools: ['get_format_spec', 'validate_file', 'get_novel_layout'],
  },
  {
    name: 'inkmind_write_body',
    title: '写正文',
    description: 'plan_chapter 取精确路径与上下文 → 外部软件写正文 → validate_file → 完成。',
    file: 'write-body.md',
    novelScoped: true,
    args: { title: '章节标题（可省）', volume: '卷名（可省）', chapterNumber: '章号（可省）', instruction: '用户当轮要求（可省）' },
    tools: ['plan_chapter', 'check_body_text', 'validate_file', 'count_words', 'inspect_body'],
  },
  {
    name: 'inkmind_webnovel_style',
    title: '网文风格建议',
    description: '按平台连载的爽点、节奏、钩子给建议；改写时用外部软件自己的文件工具。',
    file: 'webnovel-style.md',
    novelScoped: true,
    args: { instruction: '用户当轮要求（可省）', path: '目标文件绝对路径（可省）' },
    tools: ['get_novel_layout', 'validate_file', 'count_words', 'inspect_body'],
  },
  {
    name: 'inkmind_golden_three_chapters',
    title: '黄金三章',
    description: '按前三章目标优化开头；逐章用 plan_chapter + validate_file。',
    file: 'golden-three-chapters.md',
    novelScoped: true,
    args: { instruction: '用户当轮要求（可省）' },
    tools: ['plan_chapter', 'validate_file', 'count_words', 'inspect_body'],
  },
  {
    name: 'inkmind_deai_flavor',
    title: '去 AI 味',
    description: 'inspect_body flavor 取命中 → 外部软件改写 → validate_file 复核；不改剧情与设定。',
    file: 'deai-flavor.md',
    novelScoped: true,
    args: { path: '目标文件绝对路径（可省）', instruction: '用户当轮要求（可省）' },
    tools: ['inspect_body', 'validate_file', 'count_words'],
  },
  {
    name: 'inkmind_consistency_guard',
    title: '一致性巡查',
    description: '只读核对正文、设计、伏笔与关系图，输出问题清单；不修改文件。',
    file: 'consistency-guard.md',
    novelScoped: true,
    args: { instruction: '用户当轮范围/要求（可省）' },
    tools: ['get_novel_layout', 'read_character_graph', 'validate_file', 'count_words'],
  },
  {
    name: 'inkmind_reference_analysis',
    title: '参考作品拆解',
    description: '拆解用户给的参考文本，产出可复用报告；不照搬设定，不把参考作品内容写进正文。',
    file: 'reference-analysis.md',
    novelScoped: true,
    args: { path: '参考文本绝对路径（可省）', instruction: '用户当轮要求（可省）' },
    tools: ['count_words', 'get_novel_layout', 'run_skill_script'],
  },
  {
    name: 'inkmind_research_notes',
    title: '资料研究',
    description: '收集资料并整理成可复用笔记，写进资料库；外部事实不在本书设定内。',
    file: 'research-notes.md',
    novelScoped: true,
    args: { instruction: '研究主题（可省）' },
    tools: ['get_novel_layout', 'validate_file'],
  },
  {
    name: 'inkmind_web_research',
    title: '联网研究',
    description: '使用外部软件自己的联网工具检索，写来源笔记；MCP 不提供联网检索。',
    file: 'web-research.md',
    novelScoped: true,
    args: { instruction: '研究主题（可省）' },
    tools: ['get_novel_layout', 'validate_file'],
  },
  {
    name: 'inkmind_build_cover',
    title: '封面提示词与图',
    description: '把作品设定转成封面提示词；用外部软件自己的图像工具出图，保存到 设计/封面设计。',
    file: 'build-cover.md',
    novelScoped: true,
    args: { instruction: '用户当轮要求（可省）' },
    tools: ['get_novel_layout'],
  },
  {
    name: 'inkmind_build_publish',
    title: '发版资料',
    description: '写书名、简介、分类标签、试读位置等发版资料到 设计/发版介绍。',
    file: 'build-publish.md',
    novelScoped: true,
    args: { instruction: '用户当轮要求（可省）' },
    tools: ['get_novel_layout', 'validate_file'],
  },
  {
    name: 'inkmind_format_reference',
    title: '格式规范总览',
    description: '列出所有可创建格式与 get_format_spec 用法；不写文件。',
    file: 'format-reference.md',
    novelScoped: false,
    args: { kind: '格式种类（可省）' },
    tools: ['get_format_spec', 'validate_file'],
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

function optionLine(option: { id: string; name: string; path: string }): string {
  return `- ${option.name}（novelId: ${option.id}；${option.path}）`
}

async function noNovelMessage(): Promise<string> {
  const options = (await listNovelOptions().catch(() => []))
    .slice(0, Math.max(0, C().mcpServer.external.novelListLimit))
  const list = options.length > 0 ? options.map(optionLine).join('\n') : '（工作空间里还没有小说）'
  return [
    '当前未指定小说。这个操作只允许在具体小说内进行。',
    '',
    '请先让用户选择一本小说，或调用：',
    '- list_novels：列出全部小说',
    '- resolve_novel：按书名/id/路径查找',
    '- create_novel：创建新书',
    '- import_novel：导入外部小说',
    '',
    '可选小说：',
    list,
    '',
    '选定后把返回的 novelId 记在当前对话上下文；之后所有小说级工具与流程都必须带这个 novelId。',
  ].join('\n')
}

function novelErrorText(error: NovelContextError): string {
  const payload = error.payload as { novels?: Array<{ id: string; name: string; path: string }> } | undefined
  const options = payload?.novels ?? []
  const list = options.length > 0 ? options.map(optionLine).join('\n') : '（没有可选小说）'
  return [
    error.code === 'NOVEL_REQUIRED' ? '当前未指定小说。' : '指定的小说不存在。',
    '',
    '请从下面选择，或调用 create_novel / import_novel 新建：',
    list,
    '',
    `（${error.message}）`,
  ].join('\n')
}

function renderPlaceholders(text: string, values: Record<string, string>): string {
  return text.replace(/\{\{(\w+)\}\}/g, (_match, key: string) => values[key] ?? '（未提供：先向用户确认或按上下文自行确定，不要把本占位文本原样传给工具）')
}

/** 单份指令的 Markdown 块（缺失/截断/读取失败都给可执行提示，不吞掉路径） */
function instructionBlock(label: string, instruction: InlineInstruction): string {
  const lines = [`### ${label}`, '', `- 路径：${instruction.path}`]
  if (!instruction.exists) {
    lines.push('- （未创建；需要时可让用户创建，或用你的文件工具创建）')
    return lines.join('\n')
  }
  if (instruction.content === undefined) {
    lines.push(`- （读取失败：${instruction.error ?? '未知原因'}；请直接用你的文件工具读取）`)
    return lines.join('\n')
  }
  if (instruction.truncated) lines.push('- （内容已截断；全文请用你的文件工具读取）')
  lines.push('', instruction.content.trimEnd())
  return lines.join('\n')
}

/** 流程文本末尾的指令节：优先级声明 + 全局/项目 AGENTS.md 内容（有界，读取失败给占位） */
function instructionsFooterFromPair(global: InlineInstruction, project: InlineInstruction): string {
  return [
    '', '---', '',
    '## 本书指令与约束（AGENTS.md 自动注入）', '',
    '优先级：用户当轮指令 > 项目 AGENTS.md > 全局 AGENTS.md；冲突按此顺序裁决。',
    '',
    instructionBlock('全局 AGENTS.md', global),
    '',
    instructionBlock('项目 AGENTS.md（本书）', project),
    '',
  ].join('\n')
}

/** 非小说级流程只注入全局指令；工作空间不可达时静默跳过（流程渲染绝不因指令读取失败而失败） */
async function globalInstructionsFooter(): Promise<string> {
  try {
    const root = await workspaceRoot()
    const instruction = await readInlineInstruction(
      join(root, C().paths.workspaceInstructionsFile),
      C().mcpServer.external.instructionsInlineMaxChars,
    )
    return [
      '', '---', '',
      '## 工作空间指令与约束（AGENTS.md 自动注入）', '',
      instructionBlock('全局 AGENTS.md', instruction),
      '',
    ].join('\n')
  } catch {
    return ''
  }
}

function commonValues(args: Record<string, unknown>): Record<string, string> {
  const values: Record<string, string> = {}
  for (const key of ['instruction', 'path', 'query', 'title', 'volume', 'chapterNumber', 'name', 'author', 'sources', 'relPath', 'kind']) {
    const raw = args[key]
    if (typeof raw === 'string' && raw.trim()) values[key] = raw.trim()
    else if (typeof raw === 'number') values[key] = String(raw)
  }
  return values
}

function novelValues(layout: NovelLayout, args: Record<string, unknown>): Record<string, string> {
  return {
    ...commonValues(args),
    novelId: layout.novelId,
    novelName: layout.name,
    novelPath: layout.novelPath,
    projectInstructionsPath: layout.projectInstructionsPath,
    globalInstructionsPath: layout.globalInstructionsPath,
    chapterWords: layout.chapterWords.text,
  }
}

/** 渲染流程文本（Prompt 与 get_workflow 共用；缺失小说时返回选择引导而不是完整流程；末尾自动附 AGENTS.md 指令节） */
export async function renderWorkflow(name: string, args: Record<string, unknown> = {}): Promise<string> {
  const spec = externalPromptSpecs.find(item => item.name === name)
  if (!spec) throw new Error(`未知流程：${name}`)
  const template = await promptText(spec.file)
  const novelId = typeof args.novelId === 'string' ? args.novelId.trim() : ''
  if (spec.novelScoped && !novelId) return noNovelMessage()
  if (novelId) {
    try {
      const context = await resolveNovelContext(novelId)
      const layout = await novelLayout(context)
      // 布局已内联全局与项目 AGENTS.md（novelLayout.instructions）：复用同一份读取，不二次读盘
      const footer = layout.instructions
        ? instructionsFooterFromPair(layout.instructions.global, layout.instructions.project)
        : ''
      return renderPlaceholders(template, novelValues(layout, args)) + footer
    } catch (error) {
      if (error instanceof NovelContextError) return novelErrorText(error)
      throw error
    }
  }
  return renderPlaceholders(template, commonValues(args)) + await globalInstructionsFooter()
}

/** 注册 MCP Prompts（参数全部可选；小说级 prompt 缺 novelId 时由 renderWorkflow 返回选择引导） */
export function registerExternalPrompts(server: McpServer): void {
  for (const spec of externalPromptSpecs) {
    const argsSchema: Record<string, z.ZodType> = {}
    for (const [key, description] of Object.entries(spec.args)) {
      argsSchema[key] = z.string().optional().describe(description)
    }
    server.registerPrompt(spec.name, {
      title: spec.title,
      description: spec.description,
      argsSchema,
    }, async (args) => ({
      messages: [{
        role: 'user' as const,
        content: { type: 'text' as const, text: await renderWorkflow(spec.name, args as Record<string, unknown>) },
      }],
    }))
  }
}
