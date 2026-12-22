// 预制工作流模板：小说（短篇 / 中篇 / 长篇）与剧本创作全流程流水线
// 模板只提供可编辑的初始流水线；所有节点、判断条件与循环项都归用户所有。
import type { WorkKind } from '../work-kind.js'
import { workflowDefaultAgentId } from './graph.js'
import type {
  WorkflowEdge,
  WorkflowEdgeWhen,
  WorkflowGraph,
  WorkflowNode,
  WorkflowNodeKind,
  WorkflowParameter,
} from '../types/workflow.js'

export interface WorkflowTemplate {
  id: string
  name: string
  description: string
  projectKind: WorkKind
  /** 概括模板流程的短标签 */
  badge: string
  /** 运行参数定义：创建时复制进工作流，节点指令用 {{key}} 引用 */
  parameters?: readonly WorkflowParameter[]
  buildGraph: () => WorkflowGraph
}

/** 小说流水线通用参数：选题必填，其余可选（节点提示词中按需引用） */
const NOVEL_PARAMETERS: readonly WorkflowParameter[] = [
  { key: 'topic', label: '选题', description: '本次写作的核心选题或一句话故事种子，必填。', required: true, multiline: true },
  { key: 'audience', label: '目标读者', description: '期望的读者群体；留空按题材常规受众处理。' },
  { key: 'style', label: '风格偏好', description: '叙事视角、文风或节奏要求；留空由代理按题材决定。' },
]

/** 剧本流水线通用参数 */
const SCREENPLAY_PARAMETERS: readonly WorkflowParameter[] = [
  { key: 'topic', label: '选题', description: '本次剧本的核心选题或故事种子，必填。', required: true, multiline: true },
  { key: 'genre', label: '题材类型', description: '如都市甜宠、悬疑反转、古装权谋；留空由代理判断。' },
  { key: 'audience', label: '目标观众', description: '期望的观众群体；留空按题材常规受众处理。' },
]

interface TemplateNodeSpec {
  key: string
  kind: WorkflowNodeKind
  title: string
  col: number
  row: number
  instruction?: string
  agentId?: string
  outputMode?: 'write' | 'readonly'
  writes?: string[]
  items?: string[]
}

interface TemplateLinkSpec {
  from: string
  to: string
  when: WorkflowEdgeWhen
}

function nodeSpecId(spec: TemplateNodeSpec): string {
  const prefix = spec.kind === 'prompt' ? 'p' : spec.kind === 'decision' ? 'd' : 'l'
  return `${prefix}-${spec.key}`
}

function buildTemplateGraph(projectKind: WorkKind, entry: string, specs: readonly TemplateNodeSpec[], links: readonly TemplateLinkSpec[]): WorkflowGraph {
  const defaultAgent = workflowDefaultAgentId(projectKind)
  const nodes: WorkflowNode[] = specs.map(spec => {
    const id = nodeSpecId(spec)
    const position = { x: 80 + spec.col * 300, y: 80 + spec.row * 200 }
    if (spec.kind === 'prompt') {
      return {
        id,
        kind: 'prompt',
        title: spec.title,
        position,
        instruction: spec.instruction ?? '',
        agentId: spec.agentId ?? defaultAgent,
        outputMode: spec.outputMode ?? 'readonly',
        writes: spec.outputMode === 'write' ? [...(spec.writes ?? [])] : [],
      }
    }
    if (spec.kind === 'decision') {
      return {
        id,
        kind: 'decision',
        title: spec.title,
        position,
        instruction: spec.instruction ?? '',
        agentId: spec.agentId ?? defaultAgent,
      }
    }
    return {
      id,
      kind: 'loop',
      title: spec.title,
      position,
      items: [...(spec.items ?? [])],
    }
  })
  const edges: WorkflowEdge[] = links.map(link => ({
    id: `e-${link.from}-${link.to}-${link.when}`,
    from: nodeSpecId(specs.find(spec => spec.key === link.from)!),
    to: nodeSpecId(specs.find(spec => spec.key === link.to)!),
    when: link.when,
  }))
  const entrySpec = specs.find(spec => spec.key === entry)
  if (!entrySpec) throw new Error(`模板入口节点不存在：${entry}`)
  return { entryNodeId: nodeSpecId(entrySpec), nodes, edges }
}

function chainBack(links: TemplateLinkSpec[], promptKey: string, decisionKey: string, nextPromptKey?: string): void {
  links.push({ from: promptKey, to: decisionKey, when: 'always' })
  if (nextPromptKey) links.push({ from: decisionKey, to: nextPromptKey, when: 'pass' })
  links.push({ from: decisionKey, to: promptKey, when: 'fail' })
}

function chapterItem(title: string): string {
  return title
}

const COMMON_DECISION_NOTE = '输出严格 JSON：pass 为 true 表示通过，false 表示未通过；未通过时必须在 defects 或 requiredFixes 中给出可执行的修复要求。'

function shortNovelGraph(): WorkflowGraph {
  const specs: TemplateNodeSpec[] = [
    {
      key: 'premise', kind: 'prompt', title: '核心设定', col: 0, row: 0, agentId: 'novel-worldview', outputMode: 'write', writes: ['设计/世界观/核心设定.md'],
      instruction: '本次选题：{{topic}}。目标读者：{{audience}}（留空则按题材常规受众）。风格偏好：{{style}}（留空则按题材与选题自定）。结合本次任务输入与已有项目文件，写出短篇必需的核心设定：时代背景、关键场所、世界规则与不可违背的限制。只保留会被情节用到的设定，使用确定专名，不写百科式条目。若文件已存在，先读取后整合，不覆盖无关内容。使用 write 工具写入 设计/世界观/核心设定.md。',
    },
    {
      key: 'premise-judge', kind: 'decision', title: '判断核心设定', col: 1, row: 0,
      instruction: `检查 设计/世界观/核心设定.md 是否满足：1. 文件存在且内容具体可读；2. 包含故事发生所需的最小世界规则、时代/场所基线与明确限制；3. 使用确定专名，无占位词、空泛议论或明显自相矛盾；4. 设定足以支撑本次短篇任务。\n${COMMON_DECISION_NOTE}`,
    },
    {
      key: 'character', kind: 'prompt', title: '人物设计', col: 2, row: 0, agentId: 'novel-character', outputMode: 'write', writes: ['设计/角色设计/主要人物.md'],
      instruction: '先读取 设计/世界观/核心设定.md，为短篇设计 2–5 名必要人物（主角、对抗力量与关键配角）。每人写清年龄、性别、身份、当下目标、长期渴望、缺陷或秘密、说话方式与声线（男声/女声、儿童/青少年/青年/中年/老年、极低音/低音/中音/高音/极高音，并补音质、语速、口音、情绪变化）与关键关系，确保人物能驱动冲突，不写模板化外貌清单与无功能人物。使用 write 工具写入 设计/角色设计/主要人物.md。',
    },
    {
      key: 'character-judge', kind: 'decision', title: '判断人物设计', col: 3, row: 0,
      instruction: `检查 设计/角色设计/主要人物.md 是否满足：1. 人物数量与故事体量匹配；2. 主角与对抗力量都有明确目标、阻碍和可被验证的选择；3. 每名角色都写明年龄、性别，声线写明男声/女声、儿童/青少年/青年/中年/老年、极低音/低音/中音/高音/极高音且可区分、关系清楚；4. 与核心设定不冲突。\n${COMMON_DECISION_NOTE}`,
    },
    {
      key: 'outline', kind: 'prompt', title: '短篇大纲', col: 0, row: 1, agentId: 'novel-outline', outputMode: 'write', writes: ['总纲/短篇大纲.md'],
      instruction: '读取核心设定与人物设计，写出可直接执行的短篇大纲：核心冲突一句话、人物、起承转合四段（每段写清场景、触发事件、主角选择与代价）、主题一句话、结局落点与伏笔/钩子清单。保持单篇整体，不硬拆章节。使用 write 工具写入 总纲/短篇大纲.md。',
    },
    {
      key: 'outline-judge', kind: 'decision', title: '判断短篇大纲', col: 1, row: 1,
      instruction: `检查 总纲/短篇大纲.md 是否满足：1. 起承转合完整、因果连贯、结局收束；2. 主角在每段都有明确选择与代价；3. 与核心设定、人物档案一致；4. 可直接据此写成完整短篇正文。\n${COMMON_DECISION_NOTE}`,
    },
    {
      key: 'draft', kind: 'prompt', title: '短篇正文', col: 2, row: 1, agentId: 'novel-writer', outputMode: 'write', writes: ['正文/短篇正文.txt'],
      instruction: '读取 总纲/短篇大纲.md、核心设定与人物设计，写出完整短篇正文。必须调用 chapter_write 工具写入 正文/短篇正文.txt（file_path 为 正文/短篇正文.txt；content 第 1 行只写作品标题，其后每行一个自然段，不要自行加缩进、空行或章节序号）。按大纲完成起承转合并收束结尾，不写助手说明、进度或大纲复述。完成后用 count_words 核对篇幅。',
    },
    {
      key: 'draft-judge', kind: 'decision', title: '判断短篇成稿', col: 3, row: 1,
      instruction: `检查 正文/短篇正文.txt 是否满足：1. 完整覆盖短篇大纲的起承转合与结局，无截断；2. 人物行为与设定、大纲一致，无事实冲突；3. 正文格式合规（标题行、唯一空行、段首全角缩进、无段间空行）；4. 无占位词、助手痕迹、复述大纲或明显语病。\n${COMMON_DECISION_NOTE}`,
    },
  ]
  const links: TemplateLinkSpec[] = []
  chainBack(links, 'premise', 'premise-judge', 'character')
  chainBack(links, 'character', 'character-judge', 'outline')
  chainBack(links, 'outline', 'outline-judge', 'draft')
  links.push({ from: 'draft', to: 'draft-judge', when: 'always' }, { from: 'draft-judge', to: 'draft', when: 'fail' })
  return buildTemplateGraph('novel', 'premise', specs, links)
}

function mediumNovelGraph(): WorkflowGraph {
  const items = [
    chapterItem('0001-开篇'), chapterItem('0002-转折'), chapterItem('0003-发展'),
    chapterItem('0004-危机'), chapterItem('0005-高潮'), chapterItem('0006-收束'),
  ]
  const specs: TemplateNodeSpec[] = [
    {
      key: 'premise', kind: 'prompt', title: '核心设定', col: 0, row: 0, agentId: 'novel-worldview', outputMode: 'write', writes: ['设计/世界观/核心设定.md'],
      instruction: '本次选题：{{topic}}。目标读者：{{audience}}（留空则按题材常规受众）。风格偏好：{{style}}（留空则按题材与选题自定）。结合本次任务输入与已有项目文件，写出中篇必需的核心设定：世界规则、时代背景、关键场所、主要势力与不可违背的限制。只保留会支撑主线和关键冲突的设定，使用确定专名。若文件已存在，先读取后整合。使用 write 工具写入 设计/世界观/核心设定.md。',
    },
    {
      key: 'premise-judge', kind: 'decision', title: '判断核心设定', col: 1, row: 0,
      instruction: `检查 设计/世界观/核心设定.md 是否满足：1. 核心规则与限制清晰且可被情节验证；2. 设定服务主线冲突而非百科罗列；3. 使用确定专名，无占位词与自相矛盾；4. 能支撑中篇体量的多阶段推进。\n${COMMON_DECISION_NOTE}`,
    },
    {
      key: 'character', kind: 'prompt', title: '人物设计', col: 2, row: 0, agentId: 'novel-character', outputMode: 'write', writes: ['设计/角色设计/主要人物.md'],
      instruction: '先读取核心设定与已有项目文件，为中篇设计 3–7 名主要人物：主角、对抗力量、重要盟友或对照角色。每人写清年龄、性别、身份、目标、缺陷或秘密、说话方式与声线（男声/女声、儿童/青少年/青年/中年/老年、极低音/低音/中音/高音/极高音，并补音质、语速、口音、情绪变化）、关键关系与贯穿全篇的人物弧光，避免模板化外貌清单与无功能角色。使用 write 工具写入 设计/角色设计/主要人物.md。',
    },
    {
      key: 'character-judge', kind: 'decision', title: '判断人物设计', col: 3, row: 0,
      instruction: `检查 设计/角色设计/主要人物.md 是否满足：1. 角色目标与冲突关系形成可推进的网；2. 主角与反派/阻力都有合理动机；3. 每名角色都写明年龄、性别，声线写明男声/女声、儿童/青少年/青年/中年/老年、极低音/低音/中音/高音/极高音且可区分；4. 与核心设定不冲突。\n${COMMON_DECISION_NOTE}`,
    },
    {
      key: 'outline', kind: 'prompt', title: '全书总纲', col: 0, row: 1, agentId: 'novel-outline', outputMode: 'write', writes: ['总纲/总纲.md'],
      instruction: '读取核心设定、人物设计与已有大纲，写出中篇全书总纲：核心主题、一句话故事、分阶段推进方向、核心伏笔方向与结局落点。中篇可省略卷纲，由总纲直接落到分章章纲；不预设固定章数，但需为后续逐章章纲与正文提供明确方向。使用 write 工具写入 总纲/总纲.md。',
    },
    {
      key: 'outline-judge', kind: 'decision', title: '判断全书总纲', col: 1, row: 1,
      instruction: `检查 总纲/总纲.md 是否满足：1. 主线、阶段推进与结局形成完整因果链；2. 主角成长与核心冲突呼应；3. 伏笔与回收方向清楚；4. 与设定、人物一致且能指导逐章章纲。\n${COMMON_DECISION_NOTE}`,
    },
    {
      key: 'outline-loop', kind: 'loop', title: '章纲循环', col: 2, row: 1, items,
    },
    {
      key: 'chapter-outline', kind: 'prompt', title: '逐章章纲', col: 3, row: 1, agentId: 'novel-outline', outputMode: 'write', writes: ['章纲/{{item}}.md'],
      instruction: '当前循环项：{{item}}。读取 总纲/总纲.md、核心设定、人物设计、已有章纲与上一章正文（若存在），为 {{item}} 编写可直接执行的章纲：本章目标、阻碍、转折、场景、人物行动、章末钩子与伏笔动作，并写明与前后章的承接关系。使用 write 工具写入 章纲/{{item}}.md，文件名必须与当前循环项一致。',
    },
    {
      key: 'chapter-outline-judge', kind: 'decision', title: '判断逐章章纲', col: 4, row: 2,
      instruction: `检查当前循环项 {{item}} 对应的 章纲/{{item}}.md 是否满足：1. 文件存在且与当前章节对应；2. 本章目标、阻碍、转折、章末钩子完整；3. 承接上一章并与总纲阶段方向一致；4. 能指导正文写作且不空泛。\n${COMMON_DECISION_NOTE}`,
    },
    {
      key: 'draft-loop', kind: 'loop', title: '正文循环', col: 2, row: 3, items,
    },
    {
      key: 'chapter-draft', kind: 'prompt', title: '逐章正文', col: 3, row: 3, agentId: 'novel-writer', outputMode: 'write', writes: ['正文/{{item}}.txt'],
      instruction: '当前循环项：{{item}}。读取 章纲/{{item}}.md、核心设定、人物设计、总纲与相邻章节正文，撰写 {{item}} 的完整正文。必须调用 chapter_write 工具写入 正文/{{item}}.txt（content 第 1 行只写本章标题本身，不带章节序号，其后每行一个自然段）。落实章纲的目标、阻碍、转折与章末钩子，保持人物声线与事实一致；完成后用 count_words 核对字数。',
    },
    {
      key: 'chapter-draft-judge', kind: 'decision', title: '判断逐章正文', col: 4, row: 3,
      instruction: `检查当前循环项 {{item}} 对应的 正文/{{item}}.txt 是否满足：1. 完整落实 章纲/{{item}}.md 的目标、阻碍、转折与章末钩子；2. 与设定、人物、总纲及前后章事实一致；3. 正文格式合规且无截断、占位、助手痕迹；4. 不是大纲复述或空洞概括。\n${COMMON_DECISION_NOTE}`,
    },
  ]
  const links: TemplateLinkSpec[] = []
  chainBack(links, 'premise', 'premise-judge', 'character')
  chainBack(links, 'character', 'character-judge', 'outline')
  links.push({ from: 'outline', to: 'outline-judge', when: 'always' })
  links.push({ from: 'outline-judge', to: 'outline-loop', when: 'pass' }, { from: 'outline-judge', to: 'outline', when: 'fail' })
  links.push({ from: 'outline-loop', to: 'chapter-outline', when: 'always' })
  links.push({ from: 'chapter-outline', to: 'chapter-outline-judge', when: 'always' })
  links.push({ from: 'chapter-outline-judge', to: 'outline-loop', when: 'pass' }, { from: 'chapter-outline-judge', to: 'chapter-outline', when: 'fail' })
  links.push({ from: 'outline-loop', to: 'draft-loop', when: 'pass' })
  links.push({ from: 'draft-loop', to: 'chapter-draft', when: 'always' })
  links.push({ from: 'chapter-draft', to: 'chapter-draft-judge', when: 'always' })
  links.push({ from: 'chapter-draft-judge', to: 'draft-loop', when: 'pass' }, { from: 'chapter-draft-judge', to: 'chapter-draft', when: 'fail' })
  return buildTemplateGraph('novel', 'premise', specs, links)
}

function longNovelGraph(): WorkflowGraph {
  const items = [
    '第一卷/0001-入局', '第一卷/0002-试探', '第一卷/0003-受挫', '第一卷/0004-转机',
    '第二卷/0005-新局', '第二卷/0006-暗流', '第二卷/0007-危机', '第二卷/0008-破局',
    '第三卷/0009-反攻', '第三卷/0010-代价', '第三卷/0011-决战', '第三卷/0012-收束',
  ]
  const specs: TemplateNodeSpec[] = [
    {
      key: 'premise', kind: 'prompt', title: '世界观总览', col: 0, row: 0, agentId: 'novel-worldview', outputMode: 'write', writes: ['设计/世界观/世界观总览.md'],
      instruction: '本次选题：{{topic}}。目标读者：{{audience}}（留空则按题材常规受众）。风格偏好：{{style}}（留空则按题材与选题自定）。结合本次任务输入与已有项目文件，写出支撑长篇多卷推进的世界观总览：世界规则、时代背景、主要地域与势力、力量或制度体系、核心限制与冲突来源。设定要做到够用可执行，避免无关百科；所有专名保持唯一且确定。若文件已存在，先读取后整合。使用 write 工具写入 设计/世界观/世界观总览.md。',
    },
    {
      key: 'premise-judge', kind: 'decision', title: '判断世界观', col: 1, row: 0,
      instruction: `检查 设计/世界观/世界观总览.md 是否满足：1. 核心规则、势力与限制清晰且可支撑多卷冲突；2. 设定够用可执行，不空泛堆砌；3. 使用确定专名，无占位词与明显矛盾；4. 为人物与主线留下真实选择空间。\n${COMMON_DECISION_NOTE}`,
    },
    {
      key: 'character', kind: 'prompt', title: '核心人物', col: 2, row: 0, agentId: 'novel-character', outputMode: 'write', writes: ['设计/角色设计/核心人物.md'],
      instruction: '读取世界观总览与已有项目文件，为长篇设计核心人物群：主角、主要对抗力量、贯穿多卷的重要角色。每人写清年龄、性别、身份、长期目标与阶段变化、缺陷或秘密、说话方式与声线（男声/女声、儿童/青少年/青年/中年/老年、极低音/低音/中音/高音/极高音，并补音质、语速、口音、情绪变化）、关键关系与多卷人物弧光，让角色能持续制造冲突与选择。使用 write 工具写入 设计/角色设计/核心人物.md。',
    },
    {
      key: 'character-judge', kind: 'decision', title: '判断核心人物', col: 3, row: 0,
      instruction: `检查 设计/角色设计/核心人物.md 是否满足：1. 主角、核心对抗力量与关键配角都有可持续多卷的动机与弧光；2. 人物关系能产生冲突与选择；3. 每名角色都写明年龄、性别，声线写明男声/女声、儿童/青少年/青年/中年/老年、极低音/低音/中音/高音/极高音且可区分；4. 与世界观不冲突。\n${COMMON_DECISION_NOTE}`,
    },
    {
      key: 'outline', kind: 'prompt', title: '全书总纲', col: 0, row: 1, agentId: 'novel-outline', outputMode: 'write', writes: ['总纲/全书总纲.md'],
      instruction: '读取世界观与核心人物，写出长篇全书总纲：核心主题、一句话故事、多阶段主线推进方向、核心伏笔方向与结局落点。总纲只给方向与阶段变化，不预写章节清单；长线伏笔需标明大致回收阶段。使用 write 工具写入 总纲/全书总纲.md。',
    },
    {
      key: 'outline-judge', kind: 'decision', title: '判断全书总纲', col: 1, row: 1,
      instruction: `检查 总纲/全书总纲.md 是否满足：1. 多阶段主线有递进、转折与收束；2. 主角成长与核心冲突一致；3. 关键伏笔有回收方向；4. 与世界观、人物不冲突，可拆分为多卷卷纲。\n${COMMON_DECISION_NOTE}`,
    },
    {
      key: 'volume-outline', kind: 'prompt', title: '分卷卷纲', col: 2, row: 1, agentId: 'novel-outline', outputMode: 'write',
      writes: ['卷纲/第一卷.md', '卷纲/第二卷.md', '卷纲/第三卷.md'],
      instruction: '读取 总纲/全书总纲.md、世界观与核心人物，分别写出三卷卷纲：每卷聚焦一个阶段的推进方向、核心事件、人物变化、卷末转折与承接下一卷的接口。卷纲只写阶段规划，不写固定章数；使用 write 工具分别写入 卷纲/第一卷.md、卷纲/第二卷.md、卷纲/第三卷.md。',
    },
    {
      key: 'volume-outline-judge', kind: 'decision', title: '判断分卷卷纲', col: 3, row: 1,
      instruction: `检查 卷纲/第一卷.md、卷纲/第二卷.md、卷纲/第三卷.md 是否满足：1. 三卷均存在且各自承担明确阶段任务；2. 卷与卷之间因果递进、卷末有承接；3. 人物变化与总纲一致；4. 能指导后续分卷章纲。\n${COMMON_DECISION_NOTE}`,
    },
    {
      key: 'foreshadow', kind: 'prompt', title: '伏笔台账', col: 0, row: 2, agentId: 'novel-outline', outputMode: 'write', writes: ['伏笔/伏笔台账.md'],
      instruction: '读取总纲、分卷卷纲与已有 伏笔/伏笔台账.md（若存在），建立或更新长篇伏笔与章末钩子台账：列出核心伏笔的埋设位置方向、计划回收阶段、状态与备注，以及长篇钩子的规划。只写台账，不写正文；使用确定专名，不编造未规划内容。使用 write 工具写入 伏笔/伏笔台账.md。',
    },
    {
      key: 'foreshadow-judge', kind: 'decision', title: '判断伏笔台账', col: 1, row: 2,
      instruction: `检查 伏笔/伏笔台账.md 是否满足：1. 文件存在且条目字段完整；2. 核心伏笔有埋设与回收方向，与总纲/卷纲一致；3. 不把未规划内容写成既定事实；4. 可用于后续逐章写作核对。\n${COMMON_DECISION_NOTE}`,
    },
    {
      key: 'outline-loop', kind: 'loop', title: '章纲循环', col: 2, row: 2, items,
    },
    {
      key: 'chapter-outline', kind: 'prompt', title: '逐章章纲', col: 3, row: 2, agentId: 'novel-outline', outputMode: 'write', writes: ['章纲/{{item}}.md'],
      instruction: '当前循环项：{{item}}（含卷目录与章号标题）。先读取对应卷纲、总纲、世界观、核心人物、上一章正文与伏笔台账，为 {{item}} 编写可直接执行的章纲：本章目标、阻碍、转折、场景、人物行动、章末钩子与伏笔动作，并写明与前后章及卷末的承接。使用 write 工具写入 章纲/{{item}}.md，文件名与目录必须与当前循环项一致。',
    },
    {
      key: 'chapter-outline-judge', kind: 'decision', title: '判断逐章章纲', col: 4, row: 2,
      instruction: `检查当前循环项 {{item}} 对应的 章纲/{{item}}.md 是否满足：1. 文件位于对应卷目录且命名正确；2. 本章目标、阻碍、转折、钩子与伏笔动作完整；3. 与卷纲、总纲、伏笔台账及上一章承接一致；4. 可直接指导正文。\n${COMMON_DECISION_NOTE}`,
    },
    {
      key: 'draft-loop', kind: 'loop', title: '正文循环', col: 2, row: 3, items,
    },
    {
      key: 'chapter-draft', kind: 'prompt', title: '逐章正文', col: 3, row: 3, agentId: 'novel-writer', outputMode: 'write', writes: ['正文/{{item}}.txt'],
      instruction: '当前循环项：{{item}}（含卷目录与章号标题）。读取 章纲/{{item}}.md、世界观、核心人物、对应卷纲、伏笔台账与相邻章节正文，撰写 {{item}} 的完整正文。必须调用 chapter_write 工具写入 正文/{{item}}.txt（content 第 1 行只写本章标题本身，不带章节序号，其后每行一个自然段）。落实章纲目标、阻碍、转折、钩子与伏笔动作，保持人物声线与长线事实一致；完成后用 count_words 核对字数。',
    },
    {
      key: 'chapter-draft-judge', kind: 'decision', title: '判断逐章正文', col: 4, row: 3,
      instruction: `检查当前循环项 {{item}} 对应的 正文/{{item}}.txt 是否满足：1. 完整落实 章纲/{{item}}.md 的目标、阻碍、转折、钩子与伏笔动作；2. 与设定、人物、卷纲、伏笔台账及前后章一致；3. 正文格式合规，无截断、占位或助手痕迹；4. 场景与人物行动具体可感，不是大纲复述。\n${COMMON_DECISION_NOTE}`,
    },
  ]
  const links: TemplateLinkSpec[] = []
  chainBack(links, 'premise', 'premise-judge', 'character')
  chainBack(links, 'character', 'character-judge', 'outline')
  chainBack(links, 'outline', 'outline-judge', 'volume-outline')
  chainBack(links, 'volume-outline', 'volume-outline-judge', 'foreshadow')
  chainBack(links, 'foreshadow', 'foreshadow-judge', 'outline-loop')
  links.push({ from: 'outline-loop', to: 'chapter-outline', when: 'always' })
  links.push({ from: 'chapter-outline', to: 'chapter-outline-judge', when: 'always' })
  links.push({ from: 'chapter-outline-judge', to: 'outline-loop', when: 'pass' }, { from: 'chapter-outline-judge', to: 'chapter-outline', when: 'fail' })
  links.push({ from: 'outline-loop', to: 'draft-loop', when: 'pass' })
  links.push({ from: 'draft-loop', to: 'chapter-draft', when: 'always' })
  links.push({ from: 'chapter-draft', to: 'chapter-draft-judge', when: 'always' })
  links.push({ from: 'chapter-draft-judge', to: 'draft-loop', when: 'pass' }, { from: 'chapter-draft-judge', to: 'chapter-draft', when: 'fail' })
  return buildTemplateGraph('novel', 'premise', specs, links)
}

function screenplayGraph(): WorkflowGraph {
  const items = ['0001-开端', '0002-升级', '0003-反转', '0004-收束']
  const specs: TemplateNodeSpec[] = [
    {
      key: 'setting', kind: 'prompt', title: '剧本设定', col: 0, row: 0, agentId: 'screenplay-setting', outputMode: 'write', writes: ['设计/剧本设定/00-剧本设定.md'],
      instruction: '本次选题：{{topic}}。题材类型：{{genre}}（留空由你判断）。目标观众：{{audience}}（留空按题材常规受众）。根据本次任务输入与已有项目文件，完整填写或更新 设计/剧本设定/00-剧本设定.md：形态（短剧/剧集/电影/舞台剧）、画幅与呈现、季数、总集数、大纲分组（每 x 集一纲）、题材受众与改编尺度；单集字数、每集场数如写仅作创作参考，不作为校验门槛。单集时长等可校验写作参数由作者在项目写作参数面板以 JSON 维护、写作时用 get_writing_params 读取，不写进本文件；作者给出时长要求时提示其在面板设置。未指定的项给出可执行默认值并说明取舍，不写空占位；文件已存在时保留有效项并整合。剧本设定（背景、世界观）是创作流程最上游，角色表、总纲、集纲、剧本与视觉设定均须适配本设定，本设定不反向迁就下游。若从判断失败分支返回并收到修复要求：只修正本设定中后生成或矛盾的条目以兼容已确认的上游背景与世界观，修复后重新等待判断。使用 write 工具写入 设计/剧本设定/00-剧本设定.md。',
    },
    {
      key: 'setting-judge', kind: 'decision', title: '判断剧本设定', col: 1, row: 0,
      instruction: `检查 设计/剧本设定/00-剧本设定.md 是否满足：1. 形态、季数、总集数与大纲分组均明确可执行（单集字数为可选参考，不强制填写；单集时长等写作参数不写进本文件，不据此判不合格）；2. 不默认竖屏，参数彼此不矛盾；3. 题材与受众清楚，无空占位或待补；4. 能约束后续总纲、集纲与剧本正文。修复方向：审查不通过时只要求修正本设定内部后生成或矛盾的条目，不得要求让下游角色表、总纲、集纲、剧本或视觉设定反向迁就设定错误。\n${COMMON_DECISION_NOTE}`,
    },
    {
      key: 'characters', kind: 'prompt', title: '角色表', col: 2, row: 0, agentId: 'screenplay-character', outputMode: 'write', writes: ['设计/角色设计/角色表.md'],
      instruction: '读取 设计/剧本设定/00-剧本设定.md 与已有角色表，编写或补充 设计/角色设计/角色表.md：只写对剧本真正有用的角色事实——姓名、身份与剧情功能；按剧情需要写性别、通用年龄阶段（少年/青年/中年/老年等，不强制具体岁数）、目标与阻碍、关键关系；性格可选，只在影响人物选择、冲突或说话方式时写；显著外貌只在剧本会用到时写最小事实，不写造型与服装清单，不强制完整外貌或声线分类。全剧核心角色保持精简。若从判断失败分支返回并收到修复要求：只修改角色表（下游产物）以兼容先生成的剧本设定（背景、世界观），不得反向修改剧本设定；修复后重新等待判断。使用 write 工具写入 设计/角色设计/角色表.md。',
    },
    {
      key: 'characters-judge', kind: 'decision', title: '判断角色表', col: 3, row: 0,
      instruction: `检查 设计/角色设计/角色表.md 是否满足：1. 角色设计只写对剧本有用的内容，核心角色身份、剧情功能、按需的目标与阻碍清晰；2. 年龄阶段、性别、关系等事实按剧情需要取舍，不强制具体年龄、完整外貌、完整声线或必写性格；3. 没有造型/服装清单与空泛标签；4. 角色数量与项目体量匹配，关系能产生可演冲突，与剧本设定不冲突。修复方向：审查不通过时只要求修改角色表（后生成的产物）以兼容剧本设定，不得要求反向修改剧本设定。\n${COMMON_DECISION_NOTE}`,
    },
    {
      key: 'outline', kind: 'prompt', title: '一季总纲', col: 0, row: 1, agentId: 'screenplay-outline', outputMode: 'write', writes: ['总纲/00-总纲.md'],
      instruction: '读取剧本设定与角色表，写出 总纲/00-总纲.md：主线一句话（谁要什么、谁在拦、最终付出什么代价）、阶段方向（每阶段一句，不写集数）、季终落点（主线收束与正向价值）与下季悬念（具体可长成新主线的新变量）。严格精简，不写分集清单、节拍表或场景表。视觉资产是剧本完成后的下游提取产物，不作为总纲输入。若从判断失败分支返回并收到修复要求：只修改总纲（后生成的产物）以兼容先生成的剧本设定与角色表，不得反向修改设定或角色表；修复后重新等待判断。使用 write 工具写入 总纲/00-总纲.md。',
    },
    {
      key: 'outline-judge', kind: 'decision', title: '判断一季总纲', col: 1, row: 1,
      instruction: `检查 总纲/00-总纲.md 是否满足：1. 主线、阶段方向、季终落点与下季悬念完整且每项精简；2. 冲突符合项目设定与内容合规要求；3. 结尾有正向价值落点并自然留下新变量；4. 不写分集清单、长节拍或场景表。修复方向：审查不通过时只要求修改总纲（后生成的产物）以兼容剧本设定与角色表，不得要求反向修改上游设定与角色表。\n${COMMON_DECISION_NOTE}`,
    },
    {
      key: 'outline-loop', kind: 'loop', title: '集纲循环', col: 0, row: 2, items,
    },
    {
      key: 'episode-outline', kind: 'prompt', title: '逐集集纲', col: 1, row: 2, agentId: 'screenplay-outline', outputMode: 'write', writes: ['集纲/'],
      instruction: '当前循环项：{{item}}。读取 设计/剧本设定/00-剧本设定.md、总纲、角色表、前一集集纲（若存在）、已有集纲与连续性台账，为 {{item}} 写出极简集纲：一句话写清谁要什么、谁在拦、局面发生什么变化、结尾留下什么具体问题；最多按需补充目标/阻碍/反转/结尾钩子四项，每项一句。布局以设定的「集纲文件」为准：每集一个文件时写 集纲/{{item}}.md；每批一个文件（跟随大纲分组 x）时先读覆盖本集的分组文件 集纲/<起始>-<结束>.md，只增改其中 ## {{item}} 小节并完整保留其它集内容，不得整文件覆盖。若从判断失败分支返回并收到修复要求：只修改当前 {{item}} 集纲（后生成的产物）以兼容先生成的设定、角色表、总纲与前一集集纲（若存在），不得反向修改上游文件或前一集集纲；修复后重新等待判断。',
    },
    {
      key: 'episode-outline-judge', kind: 'decision', title: '判断逐集集纲', col: 2, row: 2,
      instruction: `检查当前循环项 {{item}} 对应的集纲是否满足：1. 覆盖本集的集纲文件存在（每集一个为 集纲/{{item}}.md；每批一个为按大纲分组生成的 集纲/<起始>-<结束>.md 且含 ## {{item}} 小节）；2. 一句话或四项以内说清目标、阻碍、变化与结尾具体问题；3. 与总纲、角色设定及前一集集纲（若存在）承接一致，不写长篇节拍或分场表；4. 兼具可拍性与内容合规。修复方向：任何审查不通过时只要求修改当前集纲（后生成的产物）以兼容先生成的设定、角色表、总纲与前一集集纲，不得要求反向修改上游或前一集集纲；与前一集集纲冲突时改当前集（后生成的一集）兼容前一集，而不是改前一集；若上游之间矛盾，按设定 > 角色表 > 总纲 > 更早集纲的顺序修当前集纲并在 defects 中说明。\n${COMMON_DECISION_NOTE}`,
    },
    {
      key: 'script-loop', kind: 'loop', title: '剧本循环', col: 0, row: 3, items,
    },
    {
      key: 'script', kind: 'prompt', title: '逐集剧本', col: 1, row: 3, agentId: 'screenplay-writer', outputMode: 'write', writes: ['剧本/{{item}}.script'],
      instruction: '当前循环项：{{item}}。读取覆盖本集的集纲（每集一个为 集纲/{{item}}.md；每批一个为按大纲分组生成的 集纲/<起始>-<结束>.md 中的 ## {{item}} 小节）、剧本设定、总纲、角色表、连续性台账与前一集剧本（若存在），编写本集剧本；视觉资产是剧本完成后的下游提取产物，不读取也不依赖视觉资产。写稿前先调用 get_writing_params 获取当前项目生效的 screenplay.episodeSeconds 单集时长区间与来源（结构化 JSON 真源，不读取 00-剧本设定.md 的旧数值），据此安排本集内容；必须调用 script 工具（action=write）写入 剧本/{{item}}.script（file_path 为 剧本/{{item}}.script）；按设定交付 AI 短剧正文（只写戏与拍摄/角色扮演必须遵守的内容，遵循必要性铁律：删掉或替换不影响剧情走向、人物塑造或拍摄/表演执行的内容与形容词/副词/修饰语一律不写，用户制作时可自行添加；不写分镜表、镜头清单或图像/视频生成提示词），每场都有目标、阻碍、变化与单场落点/悬念；每场写清场次信息与必要的 美术：（简洁只写空间/光线/关键陈设/氛围，同场景不复述），人物：列本场有戏角色并按需附短身份，关键站位只写影响剧情处，动作行只写必要可见动作、神态与肢体行为，**对白按需带语气/发声描写**（只在必要处写如大声说、轻声、压低声音、吼叫、冷笑、颤声，不逐句加形容词/副词，不写空泛情绪词），音效/环境音按需（不硬凑）；台词与全部语言通俗易懂、口语自然，用词、称谓与语气符合剧本设定的时代语境与角色身份；造型按跨集去重：同一角色在全剧首次出场（含第 1 集）时写全 造型：（含年龄、性别、外形服装/状态/声线：男声/女声、儿童/青少年/青年/中年/老年、极低音/低音/中音/高音/极高音及音质、语速、口音、情绪变化），后续集不重复前集已声明且未变化的内容，只在换装/新装扮（不同场景着装变化）、伪装、伤势/状态变化、年龄跨度或声线变化时补写且只写变化项，无变化不写造型行；核心道具写必要 道具：，必要声音与 特效：写清；镜头：只在关键处写简洁景别/机位/构图提示；正文不得引用角色表、设定等外部资料；新出现的角色、场景与道具写全，导出后仅凭剧本正文即可制作。写完后调用 script（action=inspect）复核格式、单集总时长与逐场时长分布并修正问题（单场时长只展示不设门槛，字数与场数只统计）。若从审查失败分支返回并收到修复要求：任何审查不通过时先修改下游的本集剧本（后生成的产物），使其兼容先生成的设定（背景、世界观、角色表）、总纲、集纲与已通过审查的前一集剧本；与设定冲突改剧本不改设定，与前一集冲突改本集兼容前一集，与集纲冲突改本集兼容集纲，不得反向修改上游文件或前集剧本；优先用 script（action=patch）定向修复，只有本集结构大改才整集重写，修复后重新等待审查。',
    },
    {
      key: 'script-review', kind: 'prompt', title: '逐集剧本审查', col: 2, row: 3, outputMode: 'readonly',
      instruction: '当前循环项：{{item}}。只读审查 剧本/{{item}}.script、覆盖本集的集纲（每集一个为 集纲/{{item}}.md；每批一个为分组文件中的 ## {{item}} 小节）、本季总纲、设计/剧本设定/00-剧本设定.md、设计/角色设计/角色表.md、伏笔/连续性台账.md 与前一集剧本（若存在），必须逐项完成以下分析并给出证据（场号/行号或短引文），不修改任何文件：\n1. 与总纲、集纲一致：是否完整落实本集集纲的目标、阻碍、反转与结尾钩子，是否偏离本季总纲的主线、阶段方向、季终落点与下季悬念，是否擅自增删事件、改变人物核心动机或违反设定与合规边界。\n2. 与前一集剧情连贯：上一集结尾钩子如何被本集承接；时间线、地点、人物称谓与声线、伤势/服装/道具状态、已知信息与知情链、人物关系与情绪是否连续；是否重复声明了前集已交代且未变化的造型/声线（重复即多余，应删）；第 1 集检查开场是否建立必要处境与人物关系。\n3. 去 AI 味：按剧情连贯、台词像人话、词面套话三层检查——场间因果与动机是否成立，台词是否解释腔、互相科普、整齐问答腔、书面腔、口号金句或全员同一声线，动作行是否心理总结或空泛比喻，台词与全部语言是否通俗易懂且符合剧本设定的时代语境与角色身份；可调用 inspect_body（mode=flavor）与 script（action=inspect）取客观数据，命中密度只作参考，不代替通读判断。\n4. AI 短剧正文要素、必要性与制作自包含：逐场核对场次信息、带身份的本场人物、必要且简洁的美术（空间/光线/关键陈设/氛围，同场景不反复长描）、影响剧情的关键站位、必要动作/神态/肢体行为、**对白在必要处带语气/发声描写（大声说、轻声、吼叫等；不逐句加形容词/副词）**、按需音效/环境音、单场落点/悬念；逐条检查必要性——删掉或替换后不影响剧情走向、人物塑造或拍摄/表演执行的内容及形容词、副词、修饰语标为多余并建议删除；确认没有混入分镜表、镜头清单或图像/视频生成提示词；全剧首次出场的新角色有含年龄、性别与声线的 造型：，跨集已声明且无变化的造型/声线未重复声明、变化项只写变化，核心道具写必要 道具：，镜头：仅在关键处给简洁提示；不写外部指代。\n最后给出「通过 / 不通过」结论、按优先级排列的问题清单（含位置、证据、可执行修复要求）与必须保住的内容。修复原则：任何审查不通过时先修改下游的本集剧本（后生成的产物）以兼容先生成的设定（背景、世界观、角色表）、总纲、集纲与已通过审查的前集剧本；与设定冲突改剧本不改设定，与前一集冲突改本集兼容前一集；视觉设定是最终下游产物，不是本环节输入；不得反向修改上游或前集剧本；若发现上游之间矛盾，按更上游优先（设定 > 角色表 > 总纲 > 更早集纲 > 前一集剧本）把本集修到符合更上游一方，确需改上游时只报告并交作者裁决。',
    },
    {
      key: 'script-judge', kind: 'decision', title: '判断逐集剧本', col: 3, row: 3,
      instruction: `结合逐集剧本审查结论核对当前循环项 {{item}} 对应的 剧本/{{item}}.script，必须逐项给出分析结论，全部满足才通过：1. 与总纲、集纲一致：完整落实覆盖本集的集纲（每集一个为 集纲/{{item}}.md；每批一个为分组文件中的 ## {{item}} 小节）的冲突、变化与结尾钩子，与总纲主线、阶段方向及季终落点一致，未擅自改事件、人物动机或设定；2. 与前一集剧情连贯（无前集时检查第 1 集开场与人物建立）：时间线、地点、称谓与声线、道具/伤势/服装状态、知情链、人物关系及上集结尾钩子承接一致；3. 去 AI 味：无模板套话、解释腔、互相科普、整齐问答腔、口号金句、心理总结、全员同声线与生硬台词，动作可拍、对白可说且通俗易懂并符合剧本设定的时代语境与角色身份；4. 文件存在且 script inspect 无格式错误，单集总时长落在项目设定区间（单场时长只估算展示、不设门槛；字数与场数不参与判定），无助手痕迹与违规内容；5. AI 短剧正文、必要性与制作级正文自包含：正文只写戏与拍摄/角色扮演必须遵守的内容，未混入分镜表、镜头清单或图像/视频生成提示词；删掉或替换不影响剧情走向、人物塑造或拍摄/表演执行的内容及形容词、副词、修饰语已删除（用户可自行添加）；每场有必要的 美术：（简洁只写空间/光线/关键陈设/氛围，同场景不复述），场次信息与带身份的本场人物清楚，关键站位只写影响剧情处，动作只写必要神态与肢体行为，**对白按需带语气/发声描写**（只在必要处写如大声说、轻声、吼叫、冷笑、颤声；不逐句加形容词/副词），音效/环境音按需，每场有推进与单场落点/悬念；全剧首次出场的新角色有含年龄、性别与声线的 造型：（声线写明男声/女声、儿童/青少年/青年/中年/老年、极低音/低音/中音/高音/极高音及音质、语速、口音、情绪变化），跨集已声明且无变化的造型/声线未重复声明、变化项只写变化，核心道具的状态变化已写清，必要音效/音乐/特效写清；镜头：只在关键处写简洁提示；不出现「见角色表/设定」等外部引用，导出后仅凭正文即可制作。修复原则：任何审查不通过时，只要求修改下游的本集（后生成的产物）以兼容先生成的总纲、集纲、设定（背景、世界观、角色表）与已通过审查的前集剧本，不得要求反向修改上游或前集；与设定冲突改剧本不改设定，与前一集冲突改本集兼容前一集；若上游之间矛盾，按设定 > 角色表 > 总纲 > 更早集纲 > 前一集剧本的顺序修本集；若确需改上游，在 defects 中写明并交作者裁决；requiredFixes 给出只需改本集的具体可执行修复要求与必须保住的先前设定、总纲集纲事实及前集承接。\n${COMMON_DECISION_NOTE}`,
    },
    {
      key: 'continuity', kind: 'prompt', title: '连续性台账', col: 4, row: 3, agentId: 'screenplay-outline', outputMode: 'write', writes: ['伏笔/连续性台账.md'],
      instruction: '读取本批所有 剧本/*.script、集纲、总纲与已有 伏笔/连续性台账.md，更新连续性台账：记录跨集钩子、伏笔埋设与兑现、角色状态与关键事实变化，以及每个角色的造型/声线基线（首次声明所在集与场号）和后续变化（换装、伪装、伤势、年龄跨度、声线变化），确保后续集数可核对、不重复声明已建立且未变化的造型与声线。台账是剧本、集纲、总纲、设定的下游产物：与已落盘剧本、集纲、总纲或设定冲突时，只修改台账以兼容上游，不改写剧本正文或上游文件。若从判断失败分支返回并收到修复要求：只修改连续性台账以兼容上游已落盘事实，修复后重新等待判断。使用 write 工具写入 伏笔/连续性台账.md。',
    },
    {
      key: 'continuity-judge', kind: 'decision', title: '判断连续性台账', col: 4, row: 4,
      instruction: `检查 伏笔/连续性台账.md 是否满足：1. 覆盖本批剧本的跨集钩子、伏笔与角色状态变化；2. 与已落盘剧本事实一致，不编造未发生内容；3. 条目清楚可供后续集数核对；4. 与总纲季终落点方向一致。修复方向：任何审查不通过时只要求修改连续性台账（后生成的下游产物）以兼容已落盘剧本、集纲、总纲与设定，不得要求反向修改剧本或上游文件。\n${COMMON_DECISION_NOTE}`,
    },
    {
      key: 'assets', kind: 'prompt', title: '视觉资产提取', col: 5, row: 4, agentId: 'screenplay-assets', outputMode: 'write', writes: ['设计/视觉资产/00-资产索引.md'],
      instruction: '剧本完成并更新连续性台账后，按 extract-visual-assets 技能提取可复用视觉资产：读取 设计/剧本设定/00-剧本设定.md、设计/角色设计/角色表.md、总纲/、集纲/、已落盘 剧本/*.script、伏笔/连续性台账.md 与已有 设计/视觉资产/，只提取同一个具体元素会被反复使用且必须保持外观/音色一致的角色、场景、道具；排除路人、群演、泛用物品与只出现一次的临时元素。只写镜头可拍、麦克风可录的客观事实，禁止情绪、性格、主观评价、氛围与象征意义；场景只写实际入镜视角；视觉资产不得与角色设计或上游设定冲突。写入 设计/视觉资产/00-资产索引.md 与对应资产文件，不写生图提示词、不改写上游文件。除非作者要求指定范围，默认复核全部已有剧本并增量合并去重。若从判断失败分支返回：只修改视觉资产以兼容角色设计、设定、大纲与剧本正文。',
    },
    {
      key: 'assets-judge', kind: 'decision', title: '判断视觉资产', col: 6, row: 4,
      instruction: `检查 设计/视觉资产/00-资产索引.md 与资产文件是否满足：1. 每个资产都是同一个具体元素且会被多次使用并需保持一致，没有路人/群演/泛用物品/一次性临时元素，也没有把同类不同个体当作同一资产；重复出现的常驻角色、主场景与需保持一致的具体道具不漏项；2. 状态与视角变体合并在同一资产内，不拆成重复资产；3. 只写可拍可听的客观事实，没有情绪、性格、主观评价、动机、心理、氛围或象征意义；角色写明性别、外观年龄感与完整可听物理音色规格；场景只写实际入镜视角，不强制补全四周；4. 与角色设计及上游设定无直接或可推导矛盾，重叠字段一致，未提及细节的补全不算冲突；5. 索引与实际资产文件一一对应，无生图提示词与出图指令。修复方向：只修改视觉资产以兼容角色设计及上游，不反向修改上游文件。\n${COMMON_DECISION_NOTE}`,
    },
  ]
  const links: TemplateLinkSpec[] = []
  chainBack(links, 'setting', 'setting-judge', 'characters')
  chainBack(links, 'characters', 'characters-judge', 'outline')
  chainBack(links, 'outline', 'outline-judge', 'outline-loop')
  links.push({ from: 'outline-loop', to: 'episode-outline', when: 'always' })
  links.push({ from: 'episode-outline', to: 'episode-outline-judge', when: 'always' })
  links.push({ from: 'episode-outline-judge', to: 'outline-loop', when: 'pass' }, { from: 'episode-outline-judge', to: 'episode-outline', when: 'fail' })
  links.push({ from: 'outline-loop', to: 'script-loop', when: 'pass' })
  links.push({ from: 'script-loop', to: 'script', when: 'always' })
  links.push({ from: 'script', to: 'script-review', when: 'always' })
  links.push({ from: 'script-review', to: 'script-judge', when: 'always' })
  links.push({ from: 'script-judge', to: 'script-loop', when: 'pass' }, { from: 'script-judge', to: 'script', when: 'fail' })
  links.push({ from: 'script-loop', to: 'continuity', when: 'pass' })
  links.push({ from: 'continuity', to: 'continuity-judge', when: 'always' }, { from: 'continuity-judge', to: 'continuity', when: 'fail' })
  links.push({ from: 'continuity-judge', to: 'assets', when: 'pass' })
  links.push({ from: 'assets', to: 'assets-judge', when: 'always' }, { from: 'assets-judge', to: 'assets', when: 'fail' })
  return buildTemplateGraph('screenplay', 'setting', specs, links)
}

function novelPolishGraph(): WorkflowGraph {
  const specs: TemplateNodeSpec[] = [
    {
      key: 'review', kind: 'prompt', title: '审校分析', col: 0, row: 0, agentId: 'novel-general', outputMode: 'readonly',
      instruction: '待精修稿件：{{manuscript}}。修订要求：{{requirements}}（留空则按通用质量标准）。只读审阅该稿件（必要时读取相关设定、大纲与相邻章节），逐项列出：事实/设定冲突、结构与逻辑问题、语病与错别字、节奏与冗余、格式问题；按优先级给出可直接执行的修订清单与必须保住的内容。不修改任何文件。',
    },
    {
      key: 'revise', kind: 'prompt', title: '修订成稿', col: 1, row: 0, agentId: 'novel-writer', outputMode: 'write', writes: ['正文/精修稿.txt'],
      instruction: '读取 {{manuscript}} 与上游审校清单，按优先级逐条修订，保持原意、人物声线与既定事实。必须调用 chapter_write 工具写入 正文/精修稿.txt（file_path 为 正文/精修稿.txt；content 第 1 行只写标题，其后每行一个自然段，不加缩进、空行或章节序号）。只做必要修改，不重写无关段落；完成后给出改动摘要与未处理项。',
    },
    {
      key: 'revise-judge', kind: 'decision', title: '判断精修稿', col: 2, row: 0,
      instruction: `检查 正文/精修稿.txt 是否满足：1. 上游审校清单的高优先级问题已全部处理或明确说明不处理理由；2. 未引入新的事实冲突、语病或格式错误；3. 保留原稿关键内容与人物声线，无无故删改；4. 格式合规（标题行、无段间空行、段首缩进）。\n${COMMON_DECISION_NOTE}`,
    },
    {
      key: 'summary', kind: 'prompt', title: '精修总结', col: 3, row: 0, agentId: 'novel-general', outputMode: 'readonly',
      instruction: '汇总本轮精修：已处理项、保留项、仍需作者决策的问题与建议下一步操作。只输出简洁总结，不改文件。',
    },
  ]
  const links: TemplateLinkSpec[] = []
  links.push({ from: 'review', to: 'revise', when: 'always' })
  links.push({ from: 'revise', to: 'revise-judge', when: 'always' })
  links.push({ from: 'revise-judge', to: 'summary', when: 'pass' }, { from: 'revise-judge', to: 'revise', when: 'fail' })
  return buildTemplateGraph('novel', 'review', specs, links)
}

function screenplaySingleGraph(): WorkflowGraph {
  const specs: TemplateNodeSpec[] = [
    {
      key: 'setting', kind: 'prompt', title: '单集剧本设定', col: 0, row: 0, agentId: 'screenplay-setting', outputMode: 'write', writes: ['设计/剧本设定/00-剧本设定.md'],
      instruction: '本次选题：{{topic}}。题材类型：{{genre}}（留空由你判断）。目标观众：{{audience}}。根据本次任务输入与已有项目文件，填写或更新 设计/剧本设定/00-剧本设定.md 中本集必需项：形态、画幅、题材受众、单集时长参考（以项目写作参数为准，不写死旧数值）。未指定项给出可执行默认值并说明取舍。使用 write 工具写入 设计/剧本设定/00-剧本设定.md。',
    },
    {
      key: 'characters', kind: 'prompt', title: '单集角色表', col: 1, row: 0, agentId: 'screenplay-character', outputMode: 'write', writes: ['设计/角色设计/角色表.md'],
      instruction: '读取剧本设定与本集任务，补充或更新 设计/角色设计/角色表.md：只写本集有用角色的身份、剧情功能、按需的目标与阻碍、关键关系；不写造型/服装清单。使用 write 工具写入 设计/角色设计/角色表.md。',
    },
    {
      key: 'outline', kind: 'prompt', title: '本集集纲', col: 2, row: 0, agentId: 'screenplay-outline', outputMode: 'write', writes: ['集纲/'],
      instruction: '当前集号：{{episode}}。选题：{{topic}}。读取剧本设定、角色表与覆盖本集的已有集纲（若存在），为 {{episode}} 写出极简集纲：一句话写清谁要什么、谁在拦、局面发生什么变化、结尾留下什么具体问题。布局以设定的「集纲文件」为准：每集一个文件时写 集纲/{{episode}}.md；每批一个文件时写入覆盖本集的分组文件 集纲/<起始>-<结束>.md 的 ## {{episode}} 小节并保留其它集内容。',
    },
    {
      key: 'script', kind: 'prompt', title: '本集剧本', col: 3, row: 0, agentId: 'screenplay-writer', outputMode: 'write', writes: ['剧本/{{episode}}.script'],
      instruction: '当前集号：{{episode}}。读取覆盖本集的集纲（每集一个为 集纲/{{episode}}.md；每批一个为分组文件中的 ## {{episode}} 小节）、剧本设定、角色表、连续性台账与前一集剧本（若存在），编写本集剧本。先调用 get_writing_params 获取单集时长区间，再调用 script 工具（action=write）写入 剧本/{{episode}}.script；按 AI 短剧正文交付：必要性铁律、每场有目标/阻碍/变化/落点、必要的美术与人物、对白按需带语气、造型跨集去重（全剧首次出场写全年龄/性别/声线，后续集无变化不重复、变化只写变化项）。不写分镜表、镜头清单或图像/视频生成提示词。完成后调用 script（action=inspect）复核并修正问题。',
    },
    {
      key: 'review', kind: 'prompt', title: '本集剧本审查', col: 4, row: 0, agentId: 'screenplay-general', outputMode: 'readonly',
      instruction: '当前集号：{{episode}}。只读审查 剧本/{{episode}}.script、覆盖本集的集纲、设定、角色表与前一集剧本：1. 是否落实集纲的目标、阻碍、反转与结尾钩子；2. 与前集的时间线、称谓、声线、道具状态、知情链是否连贯；3. 去 AI 味与台词人话程度；4. AI 短剧正文要素、必要性、制作自包含与跨集造型/声线去重（全剧首次写全，后续无变化不重复、变化只写变化项）；5. script inspect 无格式错误、单集总时长在项目区间。给出通过/不通过结论、按优先级的问题清单（含位置、证据、可执行修复要求）与必须保住的内容。不修改任何文件。',
    },
    {
      key: 'script-judge', kind: 'decision', title: '判断本集剧本', col: 5, row: 0,
      instruction: `核对当前集 {{episode}} 的审查结论：1. 与集纲、设定、角色表一致且未擅自改人物动机；2. 与前一集剧情连贯（无前集时检查开场建立）；3. 无模板套话、解释腔、全员同声线，台词可说；4. 文件存在、格式合规、单集总时长在项目区间；5. 正文自包含、必要性、跨集造型/声线去重与去 AI 味达标。\n${COMMON_DECISION_NOTE}`,
    },
    {
      key: 'summary', kind: 'prompt', title: '本集交付总结', col: 6, row: 0, agentId: 'screenplay-general', outputMode: 'readonly',
      instruction: '汇总本集交付：集号、核心冲突、关键改动、遗留问题与下一步建议。只输出简洁总结，不改文件。',
    },
  ]
  const links: TemplateLinkSpec[] = []
  links.push({ from: 'setting', to: 'characters', when: 'always' })
  links.push({ from: 'characters', to: 'outline', when: 'always' })
  links.push({ from: 'outline', to: 'script', when: 'always' })
  links.push({ from: 'script', to: 'review', when: 'always' })
  links.push({ from: 'review', to: 'script-judge', when: 'always' })
  links.push({ from: 'script-judge', to: 'summary', when: 'pass' }, { from: 'script-judge', to: 'script', when: 'fail' })
  return buildTemplateGraph('screenplay', 'setting', specs, links)
}

export const WORKFLOW_TEMPLATES: readonly WorkflowTemplate[] = [
  {
    id: 'novel-short',
    name: '短篇小说 · 全流程',
    description: '核心设定 → 人物设计 → 短篇大纲 → 短篇成稿，四步均带判断节点与失败回修，适合单篇短篇小说。',
    projectKind: 'novel',
    badge: '短篇 · 4 步',
    parameters: NOVEL_PARAMETERS,
    buildGraph: shortNovelGraph,
  },
  {
    id: 'novel-medium',
    name: '中篇小说 · 全流程',
    description: '核心设定、人物、总纲后，用「章纲循环」逐章产出章纲，再用「正文循环」逐章写作与判断；默认 6 章，可自由修改循环项扩展。',
    projectKind: 'novel',
    badge: '中篇 · 双循环',
    parameters: NOVEL_PARAMETERS,
    buildGraph: mediumNovelGraph,
  },
  {
    id: 'novel-long',
    name: '长篇小说 · 全流程',
    description: '世界观、核心人物、全书总纲、三卷卷纲、伏笔台账，再用双循环逐一生成 12 章章纲与正文；循环项可任意增删或扩展为更多卷章。',
    projectKind: 'novel',
    badge: '长篇 · 多卷双循环',
    parameters: NOVEL_PARAMETERS,
    buildGraph: longNovelGraph,
  },
  {
    id: 'novel-polish',
    name: '成稿精修 · 审校修订',
    description: '指定待精修稿件与修订要求：只读审校 → 修订成稿 → 判断 → 通过后输出精修总结，不通过回到修订；适合已有初稿的二次打磨。',
    projectKind: 'novel',
    badge: '精修 · 循环',
    parameters: [
      { key: 'manuscript', label: '待精修稿件', description: '工作空间相对路径，例如 正文/0001-开端.txt。', required: true },
      { key: 'requirements', label: '修订要求', description: '希望重点修改的方向；留空按通用质量标准。', multiline: true },
    ],
    buildGraph: novelPolishGraph,
  },
  {
    id: 'screenplay-full',
    name: '剧本创作 · 全流程',
    description: '剧本设定 → 角色表 → 一季总纲 → 逐集集纲循环 → 逐集剧本循环（单集时长硬约束、逐场时长仅估算展示）→ 连续性台账 → 视觉资产提取；视觉资产由独立视觉资产代理在剧本完成后基于剧本与设定提取，排除路人、群演、泛用物品与一次性临时元素，只写可拍可听的客观外形与音色且不得与上游冲突。任何审查不通过时先修复下游以兼容上游。',
    projectKind: 'screenplay',
    badge: '剧本 · 双循环',
    parameters: SCREENPLAY_PARAMETERS,
    buildGraph: screenplayGraph,
  },
  {
    id: 'screenplay-single',
    name: '剧本单集 · 快速交付',
    description: '单集快写：剧本设定 → 角色表 → 本集集纲 → 本集剧本 → 只读审查 → 判断，通过后输出交付总结，不通过回到本集剧本；集号与选题都由参数传入。',
    projectKind: 'screenplay',
    badge: '单集 · 快写',
    parameters: [
      ...SCREENPLAY_PARAMETERS,
      { key: 'episode', label: '集号', description: '如 0001-开端；用于集纲与剧本文件名。', defaultValue: '0001-开端', required: true },
    ],
    buildGraph: screenplaySingleGraph,
  },
]

export function listWorkflowTemplates(kind?: WorkKind | null): readonly WorkflowTemplate[] {
  return kind ? WORKFLOW_TEMPLATES.filter(template => template.projectKind === kind) : WORKFLOW_TEMPLATES
}

export function getWorkflowTemplate(id: string): WorkflowTemplate | undefined {
  return WORKFLOW_TEMPLATES.find(template => template.id === id)
}

export function buildWorkflowTemplateGraph(template: WorkflowTemplate): WorkflowGraph {
  return template.buildGraph()
}
