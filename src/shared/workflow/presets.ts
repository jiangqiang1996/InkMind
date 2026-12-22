// 工作流节点库：按作品类型隔离的预置节点，可拖拽到画布或点击添加
import type { WorkKind } from '../work-kind.js'
import type { WorkflowNode, WorkflowNodeKind, WorkflowPoint } from '../types/workflow.js'
import { newWorkflowUid, workflowDefaultAgentId } from './graph.js'

export interface WorkflowNodePreset {
  id: string
  kind: WorkflowNodeKind
  label: string
  description: string
  projectKind: WorkKind
  title: string
  instruction?: string
  agentId?: string
  outputMode?: 'write' | 'readonly'
  writes?: string[]
  items?: string[]
}

export const WORKFLOW_NODE_PRESETS: readonly WorkflowNodePreset[] = [
  // ── 小说项目节点 ─────────────────────────────────────────────
  {
    id: 'novel-prompt-generic',
    kind: 'prompt',
    label: '通用执行节点',
    description: '空白执行节点：自行填写指令、代理与产物路径，可存为自定义节点模板。',
    projectKind: 'novel',
    title: '通用执行节点',
    agentId: 'novel-general',
    outputMode: 'readonly',
    writes: [],
    instruction: '读取完成本节点所需的资料，完成以下目标：\n（在此编写节点指令）\n\n可在指令中使用 {{input}} 引用运行补充要求、{{item}} 引用循环项、{{参数名}} 引用工作流运行参数。',
  },
  {
    id: 'novel-decision-generic',
    kind: 'decision',
    label: '通用判断节点',
    description: '空白判断节点：自行编写判断标准，真/假出口自由连线。',
    projectKind: 'novel',
    title: '通用判断节点',
    agentId: 'novel-general',
    instruction: '判断上游节点产出是否满足以下要求：\n1. （在此编写判断标准）\n\n输出严格 JSON：pass 为 true 表示通过，false 表示未通过；未通过时必须在 defects 或 requiredFixes 中给出可执行的修复要求。',
  },
  {
    id: 'novel-loop-generic',
    kind: 'loop',
    label: '通用循环节点',
    description: '按列表逐项推进的空白循环，循环体可用 {{item}} 引用当前项。',
    projectKind: 'novel',
    title: '通用循环节点',
    items: ['第一项', '第二项'],
  },
  {
    id: 'novel-prompt-analyze',
    kind: 'prompt',
    label: '分析节点',
    description: '只读读取资料、规划或正文，输出结论与下一步建议。',
    projectKind: 'novel',
    title: '分析节点',
    agentId: 'novel-general',
    outputMode: 'readonly',
    writes: [],
    instruction: '读取相关文件，结合上游交接与本次任务补充要求完成分析：给出结论、依据、风险清单与可直接执行的下一步建议。只读分析，不修改任何文件。',
  },
  {
    id: 'novel-prompt-write',
    kind: 'prompt',
    label: '写入节点',
    description: '按声明的产物路径写入文件；可在属性面板修改路径与代理。',
    projectKind: 'novel',
    title: '写入节点',
    agentId: 'novel-general',
    outputMode: 'write',
    writes: ['资料库/产出.md'],
    instruction: '根据上游交接与任务要求整理完整产出，使用 write 工具写入 资料库/产出.md，完成后给出简短交接摘要与遗留事项。',
  },
  {
    id: 'novel-prompt-review',
    kind: 'prompt',
    label: '审校节点',
    description: '只读审查目标文件，按优先级输出问题清单与修复建议，不改文件。',
    projectKind: 'novel',
    title: '审校节点',
    agentId: 'novel-general',
    outputMode: 'readonly',
    writes: [],
    instruction: '只读审查目标文件（在下方补充具体文件与审查范围）：逐项检查事实/设定冲突、结构逻辑、语病错字、节奏冗余与格式问题，给出通过/不通过结论、按优先级排列的问题清单（含位置、证据、可执行修复建议）与必须保住的内容。不修改任何文件。',
  },
  {
    id: 'novel-prompt-revise',
    kind: 'prompt',
    label: '修订节点',
    description: '依据审查意见修订稿件并写出新稿，保留原意与既定事实。',
    projectKind: 'novel',
    title: '修订节点',
    agentId: 'novel-writer',
    outputMode: 'write',
    writes: ['正文/修订稿.txt'],
    instruction: '读取待修订稿件与上游审查意见，按优先级逐条修订并写出新稿：必须调用 chapter_write 工具写入 正文/修订稿.txt（第 1 行只写标题，其后每行一个自然段，不加缩进、空行或章节序号）。保持原意、人物声线与既定事实，只做必要修改；完成后给出改动摘要与未处理项。',
  },
  {
    id: 'novel-decision-judge',
    kind: 'decision',
    label: '判断节点',
    description: '编写自然语言判断条件；真/假出口可自由连到任意节点形成循环。',
    projectKind: 'novel',
    title: '判断节点',
    agentId: 'novel-general',
    instruction: '判断上游节点产出是否满足以下要求：\n1. 产物完整、可读且符合任务目标；\n2. 事实与已读取的设定、大纲、上下文一致；\n3. 没有占位符、截断、格式错误或明显遗漏。\n（请在此继续编写具体判断标准）',
  },
  {
    id: 'novel-loop-chapter',
    kind: 'loop',
    label: '章节循环',
    description: '按章节列表逐一执行循环体，节点指令与写入路径可用 {{item}} 引用当前章节。',
    projectKind: 'novel',
    title: '章节循环',
    items: ['0001-开端', '0002-发展', '0003-转折'],
  },
  {
    id: 'novel-prompt-worldview',
    kind: 'prompt',
    label: '世界观节点',
    description: '编写或更新 Worldview 核心设定。',
    projectKind: 'novel',
    title: '世界观节点',
    agentId: 'novel-worldview',
    outputMode: 'write',
    writes: ['设计/世界观/核心设定.md'],
    instruction: '围绕本次任务要求编写或更新作品必需的核心世界观设定：世界规则、时代背景、关键场所与限制条件。只保留会被故事用到的设定，使用确定专名；先读取已有设定并在此基础上整合。写入 设计/世界观/核心设定.md。',
  },
  {
    id: 'novel-prompt-character',
    kind: 'prompt',
    label: '角色节点',
    description: '设计或更新小说人物档案。',
    projectKind: 'novel',
    title: '角色节点',
    agentId: 'novel-character',
    outputMode: 'write',
    writes: ['设计/角色设计/主要人物.md'],
    instruction: '先读取 设计/世界观/核心设定.md 与相关大纲，为核心人物编写可直接驱动冲突的人物档案：年龄、性别、身份、当下目标、长期渴望、缺陷或秘密、说话方式与声线（男声/女声、儿童/青少年/青年/中年/老年、极低音/低音/中音/高音/极高音及音质、语速、口音、情绪变化）、关键关系与人物弧光。写入 设计/角色设计/主要人物.md。',
  },
  {
    id: 'novel-prompt-outline',
    kind: 'prompt',
    label: '大纲节点',
    description: '编写或更新小说总纲、卷纲或章纲。',
    projectKind: 'novel',
    title: '大纲节点',
    agentId: 'novel-outline',
    outputMode: 'write',
    writes: ['总纲/总纲.md'],
    instruction: '读取已有设定、人物与当前大纲，编写或更新故事总纲：核心主题、一句话故事、阶段方向、核心伏笔方向与结局方向。保持精简可执行，不照搬设定原文。写入 总纲/总纲.md。',
  },
  {
    id: 'novel-prompt-writer-chapter',
    kind: 'prompt',
    label: '章节写作节点',
    description: '逐章写作小说正文，写入路径支持 {{item}} 占位符。',
    projectKind: 'novel',
    title: '章节写作节点',
    agentId: 'novel-writer',
    outputMode: 'write',
    writes: ['正文/{{item}}.txt'],
    instruction: '读取当前章纲、相关设定、人物与相邻章节正文，撰写本章正文。必须调用 chapter_write 工具写入 正文/{{item}}.txt（file_path 为 正文/{{item}}.txt；content 第 1 行只写本章标题本身，其后每行一个自然段，不要自行添加缩进、空行或章节序号）。完成后用 count_words 核对字数并给出简短交接摘要。',
  },

  // ── 剧本项目节点 ─────────────────────────────────────────────
  {
    id: 'screenplay-prompt-generic',
    kind: 'prompt',
    label: '通用执行节点',
    description: '空白执行节点：自行填写指令、代理与产物路径，可存为自定义节点模板。',
    projectKind: 'screenplay',
    title: '通用执行节点',
    agentId: 'screenplay-general',
    outputMode: 'readonly',
    writes: [],
    instruction: '读取完成本节点所需的资料，完成以下目标：\n（在此编写节点指令）\n\n可在指令中使用 {{input}} 引用运行补充要求、{{item}} 引用循环项、{{参数名}} 引用工作流运行参数。',
  },
  {
    id: 'screenplay-decision-generic',
    kind: 'decision',
    label: '通用判断节点',
    description: '空白判断节点：自行编写判断标准，真/假出口自由连线。',
    projectKind: 'screenplay',
    title: '通用判断节点',
    agentId: 'screenplay-general',
    instruction: '判断上游节点产出是否满足以下要求：\n1. （在此编写判断标准）\n\n输出严格 JSON：pass 为 true 表示通过，false 表示未通过；未通过时必须在 defects 或 requiredFixes 中给出可执行的修复要求。',
  },
  {
    id: 'screenplay-loop-generic',
    kind: 'loop',
    label: '通用循环节点',
    description: '按列表逐项推进的空白循环，循环体可用 {{item}} 引用当前项。',
    projectKind: 'screenplay',
    title: '通用循环节点',
    items: ['第一集', '第二集'],
  },
  {
    id: 'screenplay-prompt-analyze',
    kind: 'prompt',
    label: '分析节点',
    description: '只读读取设定、纲目或剧本，输出结论与下一步建议。',
    projectKind: 'screenplay',
    title: '分析节点',
    agentId: 'screenplay-general',
    outputMode: 'readonly',
    writes: [],
    instruction: '读取相关文件，结合上游交接与本次任务补充要求完成分析：给出结论、依据、风险清单与可直接执行的下一步建议。只读分析，不修改任何文件。',
  },
  {
    id: 'screenplay-prompt-write',
    kind: 'prompt',
    label: '写入节点',
    description: '按声明的产物路径写入文件；可在属性面板修改路径与代理。',
    projectKind: 'screenplay',
    title: '写入节点',
    agentId: 'screenplay-general',
    outputMode: 'write',
    writes: ['资料库/产出.md'],
    instruction: '根据上游交接与任务要求整理完整产出，使用 write 工具写入 资料库/产出.md，完成后给出简短交接摘要与遗留事项。',
  },
  {
    id: 'screenplay-prompt-review',
    kind: 'prompt',
    label: '剧本审查节点',
    description: '只读审查剧本与集纲/设定的一致性、连贯性、去 AI 味与格式时长。',
    projectKind: 'screenplay',
    title: '剧本审查节点',
    agentId: 'screenplay-general',
    outputMode: 'readonly',
    writes: [],
    instruction: '只读审查目标剧本（在下方补充集号与范围）：1. 与总纲、集纲一致；2. 与前一集剧情连贯；3. 去 AI 味与台词人话程度；4. AI 短剧正文要素、必要性、制作自包含与跨集造型/声线去重（全剧首次写全，后续无变化不重复、变化只写变化项）；5. script inspect 无格式错误、单集总时长在项目区间。给出通过/不通过结论、按优先级的问题清单（含位置、证据、可执行修复要求）与必须保住的内容。不修改任何文件。',
  },
  {
    id: 'screenplay-prompt-revise',
    kind: 'prompt',
    label: '剧本修订节点',
    description: '依据审查意见定向修复剧本，优先 patch，结构大改才重写。',
    projectKind: 'screenplay',
    title: '剧本修订节点',
    agentId: 'screenplay-writer',
    outputMode: 'write',
    writes: ['剧本/修订稿.script'],
    instruction: '读取待修订剧本与上游审查意见，先调用 get_writing_params 获取单集时长区间，再优先用 script（action=patch）定向修复；只有结构大改才整集重写并写入 剧本/修订稿.script。任何冲突只改下游剧本以兼容先生成的设定、总纲、集纲与前集，不反向修改上游。跨集造型/声线去重：全剧首次出场写全，后续集无变化不重复声明，换装/状态/年龄跨度/声线变化只写变化项。完成后调用 script（action=inspect）复核并给出改动摘要。',
  },
  {
    id: 'screenplay-decision-judge',
    kind: 'decision',
    label: '判断节点',
    description: '编写自然语言判断条件；真/假出口可自由连到任意节点形成循环。',
    projectKind: 'screenplay',
    title: '判断节点',
    agentId: 'screenplay-general',
    instruction: '判断上游节点产出是否满足以下要求：\n1. 产物完整、可读且符合任务目标；\n2. 事实与剧本设定、角色表、总纲、集纲与上下文一致；\n3. 没有占位符、截断、格式错误或明显遗漏。\n4. 审查不通过或发现冲突时按上下游规则只修复下游以兼容上游（设定（背景、世界观、角色）→ 总纲 → 集纲 → 剧本 → 连续性台账 → 视觉设定；同类型按集号靠前者为上游），不得反向修改上游；视觉设定与其余内容冲突时修改视觉设定。\n（请在此继续编写具体判断标准）',
  },
  {
    id: 'screenplay-loop-episode',
    kind: 'loop',
    label: '分集循环',
    description: '按集号列表逐一执行循环体，节点指令与写入路径可用 {{item}} 引用当前集。',
    projectKind: 'screenplay',
    title: '分集循环',
    items: ['0001-开端', '0002-升级', '0003-反转', '0004-收束'],
  },
  {
    id: 'screenplay-prompt-setting',
    kind: 'prompt',
    label: '剧本设定节点',
    description: '填写或更新剧本项目设定文件。',
    projectKind: 'screenplay',
    title: '剧本设定节点',
    agentId: 'screenplay-setting',
    outputMode: 'write',
    writes: ['设计/剧本设定/00-剧本设定.md'],
    instruction: '根据本次任务要求与已有项目文件，完整填写或更新 设计/剧本设定/00-剧本设定.md：形态（短剧/剧集/电影/舞台剧）、画幅与呈现、季数、总集数、大纲分组（每 x 集一纲）、题材受众与改编尺度；单集字数、每集场数如写仅作参考，不作为门槛。单集时长等可校验写作参数由作者在项目写作参数面板以 JSON 维护、用 get_writing_params 读取，不写进本文件。未指定的项给出可执行默认值并说明取舍，不写空占位。',
  },
  {
    id: 'screenplay-prompt-character',
    kind: 'prompt',
    label: '角色表节点',
    description: '编写或更新剧本角色表。',
    projectKind: 'screenplay',
    title: '角色表节点',
    agentId: 'screenplay-character',
    outputMode: 'write',
    writes: ['设计/角色设计/角色表.md'],
    instruction: '读取 设计/剧本设定/00-剧本设定.md 与 设计/角色设计/角色表.md，按项目设定编写或补充剧本角色表：只写对剧本有用的身份、剧情功能、按需的性别与通用年龄阶段（青年/中年/老年等，不强制具体岁数）、目标与阻碍、关键关系、可选性格（影响选择或说话方式时写）和有叙事功能的显著特征；不写造型与服装清单，不强制完整外貌或声线分类。写入 设计/角色设计/角色表.md。',
  },
  {
    id: 'screenplay-prompt-assets',
    kind: 'prompt',
    label: '视觉资产提取节点',
    description: '剧本完成后的独立后置节点：基于已完成剧本与设定提取角色、场景与关键道具的视觉资产索引，不作为剧本创作输入。',
    projectKind: 'screenplay',
    title: '视觉资产提取节点',
    agentId: 'screenplay-assets',
    outputMode: 'write',
    writes: ['设计/视觉资产/00-资产索引.md'],
    instruction: '读取已完成剧本（剧本/ 下 .script，按当前范围或全部已有集）、设计/剧本设定/00-剧本设定.md、设计/角色设计/角色表.md、总纲、集纲、连续性台账与已有视觉资产，按 extract-visual-assets 技能提取可复用视觉资产：只提取同一个具体元素会被反复使用且必须保持外观/音色一致的角色、场景与道具，排除路人、群演、泛用物品与一次性临时元素；只写镜头可拍、麦克风可录的客观外形与音色，不写情绪、性格、主观评价、氛围或象征意义；场景只写实际入镜视角；视觉资产不得与角色设计及上游设定冲突，冲突时只修改视觉资产。写入 设计/视觉资产/00-资产索引.md 与对应资产文件，不写生图提示词。',
  },
  {
    id: 'screenplay-prompt-outline',
    kind: 'prompt',
    label: '剧本大纲节点',
    description: '编写或更新一季总纲与分集集纲。',
    projectKind: 'screenplay',
    title: '剧本大纲节点',
    agentId: 'screenplay-outline',
    outputMode: 'write',
    writes: ['总纲/00-总纲.md', '集纲/'],
    instruction: '读取剧本设定、角色表与已有纲目，编写或更新一季总纲：主线一句话、阶段方向、季终落点与下季悬念；需要分集时按每 x 集滚动写入集纲（布局以设定的「集纲文件」为准：每集一个文件，或每批一个 集纲/<起始>-<结束>.md）。写入 总纲/00-总纲.md。',
  },
  {
    id: 'screenplay-prompt-writer',
    kind: 'prompt',
    label: '剧本写作节点',
    description: '逐集编写剧本正文，写入路径支持 {{item}} 占位符。',
    projectKind: 'screenplay',
    title: '剧本写作节点',
    agentId: 'screenplay-writer',
    outputMode: 'write',
    writes: ['剧本/{{item}}.script'],
    instruction: '读取当前集纲、总纲、角色表、连续性台账与前后集剧本，编写本集（或本幕/本片）剧本。先调用 get_writing_params 获取当前项目生效的 screenplay.episodeSeconds 单集时长区间与来源（不读取 00-剧本设定.md 的旧数值），再调用 script 工具（action=write）写入 剧本/{{item}}.script（file_path 为 剧本/{{item}}.script），按项目设定与剧本格式交付完整单元，正文面向 AI 短剧制作并遵循必要性铁律（只写拍摄与角色扮演必须遵守的内容，删掉或替换不影响剧情走向/人物塑造/拍摄执行的内容与形容词/副词/修饰语一律不写，用户制作时可自行添加），不写分镜表、镜头清单或图像/视频生成提示词；每场写清场次信息与必要的 `美术：`（简洁只写空间/光线/关键陈设/氛围，同场景不复述），`人物：` 列本场有戏角色并按需附短身份，关键站位只写影响剧情处，动作只写必要且可见的动作、神态与肢体行为，**对白按需带语气/发声描写**（只在必要处写如大声说、轻声、压低声音、吼叫、冷笑、颤声；不逐句加形容词/副词，不写空泛情绪词），音效/环境音按需，每场有推进与单场落点/悬念；`镜头：` 只在关键处写简洁景别/机位/构图提示；造型跨集去重：同一角色在全剧首次出场（含第 1 集）时写全 `造型：`（年龄、性别、外形服装、状态与声线：男声/女声、儿童/青少年/青年/中年/老年、极低音/低音/中音/高音/极高音及音质、语速、口音、情绪变化），后续集不重复前集已声明且未变化的内容，只在换装/新装扮、伪装、伤势/状态变化、年龄跨度或声线变化时补写且只写变化项，无变化不写造型行；核心道具写必要 `道具：`，必要 `音效：`/`音乐：`/`特效：` 写清，不写外部指代；台词与全部语言通俗易懂、口语自然，用词、称谓与语气符合剧本设定的时代语境与角色身份；任何审查不通过或发现冲突时只修改本集（后生成的产物）以兼容先生成的设定（背景、世界观、角色表）、总纲、集纲与前一集剧本，与设定冲突改剧本不改设定，与前一集冲突改本集兼容前一集，不反向修改上游或前集；视觉设定是最终产物，冲突时修改视觉设定；完成后调用 script（action=inspect）复核格式与单集总时长区间（单场时长只展示不设门槛），并给出交接摘要。',
  },
]

export function listWorkflowNodePresets(kind?: WorkKind | null): readonly WorkflowNodePreset[] {
  return kind ? WORKFLOW_NODE_PRESETS.filter(preset => preset.projectKind === kind) : WORKFLOW_NODE_PRESETS
}

export function getWorkflowNodePreset(id: string): WorkflowNodePreset | undefined {
  return WORKFLOW_NODE_PRESETS.find(preset => preset.id === id)
}

export function createWorkflowNodeFromPreset(
  preset: WorkflowNodePreset,
  position: WorkflowPoint,
  uid: (prefix: 'p' | 'd' | 'l' | 'e') => string = newWorkflowUid,
): WorkflowNode {
  if (preset.kind === 'prompt') {
    return {
      id: uid('p'),
      kind: 'prompt',
      title: preset.title,
      position,
      instruction: preset.instruction ?? '',
      agentId: preset.agentId ?? workflowDefaultAgentId(preset.projectKind),
      outputMode: preset.outputMode ?? 'readonly',
      writes: preset.outputMode === 'write' ? [...(preset.writes ?? [])] : [],
    }
  }
  if (preset.kind === 'decision') {
    return {
      id: uid('d'),
      kind: 'decision',
      title: preset.title,
      position,
      instruction: preset.instruction ?? '',
      // 未指定代理时保留缺省语义：运行时取当前作品领域的默认判断代理
      ...(preset.agentId ? { agentId: preset.agentId } : {}),
    }
  }
  return {
    id: uid('l'),
    kind: 'loop',
    title: preset.title,
    position,
    items: [...(preset.items ?? [])],
  }
}
