// 外部驱动模式的格式规范（单一真源）：JSON Schema 风格的字段定义 + 示例 + 目标目录 + 文件名规则 + 校验入口。
//
// 这里只描述格式，不写文件；运行时硬校验仍由现有解析器承担：
//   .mind → shared/mindmap-format.ts / .tl → shared/timeline-format.ts
//   .rel → shared/character-graph-format.ts / 角色卡 → shared/character-card-format.ts
// 示例尽量由现有构造函数/序列化器生成或在单测中喂给解析器，避免提示词与实现漂移。
import { join } from 'node:path'
import { C } from '../../../shared/app-config.js'
import type { CharacterCard } from '../../../shared/character-card-format.js'
import { composeCharacterCardFile } from '../../../shared/character-card-format.js'
import type { MindmapDocument } from '../../../shared/mindmap-format.js'

export type FormatSpecKind =
  | 'mindmap'
  | 'timeline'
  | 'character-card'
  | 'character-graph'
  | 'chapter-body'
  | 'chapter-outline'
  | 'main-outline'
  | 'volume-outline'
  | 'script'

export const formatSpecPurposes = ['worldview', 'character', 'outline', 'volume', 'chapter', 'research'] as const
export type FormatSpecPurpose = typeof formatSpecPurposes[number]

export const formatSpecKinds: readonly FormatSpecKind[] = [
  'mindmap',
  'timeline',
  'character-card',
  'character-graph',
  'chapter-body',
  'chapter-outline',
  'main-outline',
  'volume-outline',
  'script',
]

interface FormatSpecOptions {
  /** 小说绝对目录（提供时返回绝对创建位置与示例路径） */
  novelPath?: string
  purpose?: FormatSpecPurpose
  /** 示例文件名（不含扩展名也可；用于生成示例路径） */
  name?: string
}

interface FormatSpec {
  kind: FormatSpecKind
  title: string
  extension: string
  storage: 'JSON' | 'Markdown' | 'Markdown + YAML front matter' | 'Plain text'
  target: {
    dirRel: string
    dirAbs: string | null
    fileNameRule: string
    exampleFileName: string
    examplePathAbs: string | null
  }
  /** JSON 格式的结构规范；文本格式为 null（用 fileShape 描述） */
  schema: unknown
  /** 角色卡 front matter 的字段规范（仅 character-card） */
  frontMatterSchema?: unknown
  /** 文本文件的整体形态（仅文本格式） */
  fileShape?: string
  example: unknown
  rules: string[]
  /** 角色卡关系类型（仅 character-card）：type + 是否对称 */
  relationTypes?: Array<{ type: string; symmetric: boolean }>
  validation: {
    tool: 'validate_file'
    args: { path: string }
  }
  /** 可直接交给外部模型的约束文本（包含目标目录、文件名、规则与校验步骤） */
  prompt: string
}

const MINDMAP_SCHEMA = {
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  type: 'object',
  required: ['version', 'title'],
  additionalProperties: false,
  properties: {
    version: { const: 1 },
    title: { type: 'string' },
    body: { type: 'string' },
    children: { type: 'array', items: { $ref: '#/$defs/node' } },
  },
  $defs: {
    node: {
      type: 'object',
      required: ['title'],
      additionalProperties: false,
      properties: {
        title: { type: 'string' },
        body: { type: 'string' },
        children: { type: 'array', items: { $ref: '#/$defs/node' } },
      },
    },
  },
}

const TIMELINE_SCHEMA = {
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  type: 'object',
  required: ['version', 'axis', 'items'],
  additionalProperties: false,
  properties: {
    version: { const: 1 },
    axis: { enum: ['chapter', 'time'] },
    marks: {
      type: 'array',
      items: {
        type: 'object',
        required: ['label'],
        additionalProperties: false,
        properties: { id: { type: 'string' }, label: { type: 'string' } },
      },
    },
    items: {
      type: 'array',
      items: {
        type: 'object',
        required: ['title'],
        additionalProperties: false,
        properties: {
          id: { type: 'string' },
          title: { type: 'string' },
          time: { type: 'string' },
          summary: { type: 'string' },
          chapter: { type: 'integer', minimum: 1 },
          endChapter: { type: 'integer', minimum: 1 },
          from: { type: 'string' },
          to: { type: 'string' },
        },
      },
    },
  },
}

const CHARACTER_GRAPH_SCHEMA = {
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  type: 'object',
  required: ['version'],
  additionalProperties: false,
  properties: {
    version: { const: 1 },
    view: {
      type: 'object',
      required: ['x', 'y', 'zoom'],
      additionalProperties: false,
      properties: { x: { type: 'number' }, y: { type: 'number' }, zoom: { type: 'number' } },
    },
    exclude: { type: 'array', items: { type: 'string' } },
  },
}

const CHARACTER_FRONT_MATTER_SCHEMA = {
  type: 'object',
  properties: {
    id: { type: 'string', description: '稳定标识；省略时按文件名 stem 推定' },
    name: { type: 'string' },
    gender: { type: 'string', description: '男 / 女 / 其他（可自定义）' },
    aliases: { type: 'array', items: { type: 'string' } },
    role: { type: 'string' },
    faction: { type: 'string' },
    tags: { type: 'array', items: { type: 'string' } },
    layout: { type: 'object', properties: { x: { type: 'number' }, y: { type: 'number' } } },
    relations: {
      type: 'array',
      items: {
        type: 'object',
        required: ['to'],
        properties: {
          id: { type: 'string' },
          to: { type: 'string', description: '目标角色卡的 id' },
          stages: {
            type: 'array',
            items: {
              type: 'object',
              required: ['type'],
              properties: {
                since: { type: 'integer', minimum: 1 },
                until: { type: 'integer', minimum: 1 },
                type: { type: 'string' },
                note: { type: 'string' },
              },
            },
          },
        },
      },
    },
  },
}

function dirs() {
  return C().dirNames
}

function relativeTargetDir(kind: FormatSpecKind, purpose: FormatSpecPurpose | undefined): string {
  const d = dirs()
  switch (kind) {
    case 'mindmap':
      if (purpose === 'worldview') return `${d.design}/${d.worldview}`
      if (purpose === 'character') return `${d.design}/${d.characterDesign}`
      if (purpose === 'outline') return d.mainOutline
      if (purpose === 'volume') return d.volumeOutline
      if (purpose === 'chapter') return d.chapterOutline
      return d.material
    case 'timeline':
      if (purpose === 'worldview') return `${d.design}/${d.worldview}`
      if (purpose === 'character') return `${d.design}/${d.characterDesign}`
      if (purpose === 'volume') return d.volumeOutline
      if (purpose === 'chapter') return d.chapterOutline
      if (purpose === 'research') return d.material
      return d.mainOutline
    case 'character-card':
    case 'character-graph':
      return `${d.design}/${d.characterDesign}`
    case 'chapter-body':
      return d.mainText
    case 'chapter-outline':
      return d.chapterOutline
    case 'main-outline':
      return d.mainOutline
    case 'volume-outline':
      return d.volumeOutline
    case 'script':
      return d.screenplayBody
  }
}

function fileNameRule(kind: FormatSpecKind): string {
  const d = dirs()
  switch (kind) {
    case 'mindmap':
      return '<名称>.mind（章节大纲形态必须是 NNNN-标题.mind）'
    case 'timeline':
      return '<名称>.tl（章节大纲形态必须是 NNNN-标题.tl）'
    case 'character-card':
      return '<角色名>.md（一个角色一个文件）'
    case 'character-graph':
      return '<图名>.rel'
    case 'chapter-body':
      return `NNNN-标题${d.bodyFileExt}（章号零填充 ${C().chapterLayout.numberDigits} 位）`
    case 'chapter-outline':
      return 'NNNN-标题.md / .mind / .tl（与正文同 stem、同卷子目录）'
    case 'main-outline':
      return '<名称>.md / .mind / .tl'
    case 'volume-outline':
      return '<卷名>.md / .mind / .tl 或 <卷名>/...（与卷子目录同名）'
    case 'script':
      return `NNNN-标题${d.screenplayBodyFileExt}（集号零填充 ${C().chapterLayout.numberDigits} 位，写整集剧本）`
  }
}

function exampleFileName(kind: FormatSpecKind, name?: string): string {
  const d = dirs()
  const base = name?.trim() || '示例'
  switch (kind) {
    case 'mindmap':
      return `${base}.mind`
    case 'timeline':
      return `${base}.tl`
    case 'character-card':
      return `${base}.md`
    case 'character-graph':
      return `${base}.rel`
    case 'chapter-body':
      return `0001-${base}${d.bodyFileExt}`
    case 'chapter-outline':
      return `0001-${base}.md`
    case 'main-outline':
      return `${base}.md`
    case 'volume-outline':
      return `${base}.md`
    case 'script':
      return `0001-${base}${d.screenplayBodyFileExt}`
  }
}

function extension(kind: FormatSpecKind): string {
  const d = dirs()
  switch (kind) {
    case 'mindmap': return '.mind'
    case 'timeline': return '.tl'
    case 'character-card': return '.md'
    case 'character-graph': return '.rel'
    case 'chapter-body': return d.bodyFileExt
    case 'chapter-outline': return '.md'
    case 'main-outline': return '.md'
    case 'volume-outline': return '.md'
    case 'script': return d.screenplayBodyFileExt
  }
}

function title(kind: FormatSpecKind): string {
  switch (kind) {
    case 'mindmap': return '思维导图'
    case 'timeline': return '时间轴'
    case 'character-card': return '角色卡'
    case 'character-graph': return '角色关系图'
    case 'chapter-body': return '章节正文'
    case 'chapter-outline': return '章纲'
    case 'main-outline': return '总纲'
    case 'volume-outline': return '卷纲'
    case 'script': return '剧本单集'
  }
}

function storage(kind: FormatSpecKind): FormatSpec['storage'] {
  switch (kind) {
    case 'mindmap':
    case 'timeline':
    case 'character-graph':
      return 'JSON'
    case 'character-card':
      return 'Markdown + YAML front matter'
    case 'chapter-body':
    case 'script':
      return 'Plain text'
    default:
      return 'Markdown'
  }
}

function mindmapExample(): MindmapDocument {
  return {
    version: 1,
    title: '力量体系',
    body: '',
    children: [
      { title: '炼气', body: '', children: [{ title: '一层', body: '', children: [] }] },
      { title: '筑基', body: '', children: [] },
    ],
  }
}

function timelineExample(): Record<string, unknown> {
  return {
    version: 1,
    axis: 'chapter',
    marks: [{ id: 'm1', label: '天启元年' }],
    items: [
      {
        id: 'e1',
        title: '灭门之夜',
        time: '百年前',
        summary: '第 30 章回忆中的事件',
        chapter: 30,
        from: 'm1',
      },
    ],
  }
}

function characterCardExample(): string {
  const card: CharacterCard = {
    id: 'lin-zhou',
    name: '林舟',
    gender: '男',
    aliases: ['小舟'],
    role: '主角',
    faction: '青云宗',
    tags: ['剑修'],
    layout: null,
    relations: [{
      id: 'rel-su-wan',
      to: 'su-wan',
      stages: [{ since: 3, until: null, type: '师徒', note: '' }],
    }],
  }
  return composeCharacterCardFile(card, '林舟的正文描述……\n')
}

function exampleOf(kind: FormatSpecKind): unknown {
  switch (kind) {
    case 'mindmap': return mindmapExample()
    case 'timeline': return timelineExample()
    case 'character-card': return characterCardExample()
    case 'character-graph': return { version: 1, exclude: [] }
    case 'chapter-body': return '第1章 开端\n\n　　第一段正文。\n　　第二段正文。\n'
    case 'script': return '〔集〕第1集 雨夜\n\n场1 内景 老宅书房 夜\n人物：沈砚\n△ 灯亮了。\n沈砚：是谁？\n'
    case 'chapter-outline': return '# 第1章 开端\n\n- 本章场景：……\n- 本章事件：……\n- 本章结尾：……\n'
    case 'main-outline': return '# 总纲\n\n- 核心主题：……\n- 一句话故事：……\n- 阶段方向：……\n'
    case 'volume-outline': return '# 第一卷\n\n- 本阶段方向：……\n- 核心事件链：……\n- 人物变化：……\n'
  }
}

function rulesOf(kind: FormatSpecKind): string[] {
  const d = dirs()
  switch (kind) {
    case 'mindmap':
      return [
        '根必须是 JSON 对象；version 必须为 1；title 必须是字符串',
        '每个节点必须有 title；body 与 children 可省；children 必须是数组',
        '不要写 JSON 注释、Markdown 标记或 JSON 之外的内容',
        '未知字段会被忽略，保存时丢弃；请只写规范字段',
        '章节大纲形态必须保留 NNNN-标题 文件名契约',
        '角色设计目录下的 .mind 只作为资料，不进入关系图节点（关系图节点只认角色卡 .md）',
      ]
    case 'timeline':
      return [
        '根必须是 JSON 对象；version 必须为 1；axis 只能是 chapter 或 time',
        'axis 只是默认视图提示，不约束条目形状；条目可同时带章号锚点与刻度锚点',
        'chapter / endChapter 是 1 起的全局章号；endChapter 必须同时有 chapter 且不小于它',
        'from / to 必须引用 marks 里的 id；没有 date 字段',
        'id 可省略（程序补 e1/m1），但建议显式写；不要写 JSON 注释或 JSON 之外的内容',
      ]
    case 'character-card':
      return [
        '一个角色一个 .md 文件；front matter 用 --- 包围',
        'relations[].to 指向目标角色卡的 id；type 属于 stages 的每个分段，不写在关系顶层',
        'since / until 是 1 起的章号整数，可省；对称类型双写两端，有向类型只写 from 侧',
        'id 建议显式写（稳定引用）；省略时按文件名 stem 推定',
        'gender 建议用 男 / 女 / 其他；目录树按该值显示色点',
        '正文自由 Markdown；不要写变更记录或助手痕迹',
      ]
    case 'character-graph':
      return [
        'version 必须为 1；view 可省；exclude 是相对图文件目录的路径数组',
        '.rel 不存节点和边：节点与关系来自同目录（含子目录）的角色卡 .md',
        '必须放在设计/角色设计/ 或其子目录，才能看到角色卡',
        '不要往 .rel 写 nodes / edges / relations',
      ]
    case 'chapter-body':
      return [
        '第 1 行必须是「第N章 标题」（序号与标题以文件名为真源）',
        '第 2 行是全文唯一空行；第 3 行起段落之间不得出现任何空白行',
        '每段开头两个全角空格；LF 换行；末尾一个换行',
        '正文不得含 Markdown、HTML、行尾空白或零宽字符',
        '字数区间以写作参数为准；写完后调用 validate_file 校验',
      ]
    case 'chapter-outline':
      return [
        '文件名必须是 NNNN-标题.md/.mind/.tl，与正文同 stem、同卷子目录',
        '一个文件对应一章；章节号与正文一致',
        'Markdown 形态建议包含本章场景、事件、冲突、结尾、功能；不要写空占位',
        '如果使用 .mind/.tl，先调用 get_format_spec 取对应结构规范',
      ]
    case 'main-outline':
      return [
        '只写全书主线与阶段方向；不要列章节清单、不预设卷数/章数',
        'Markdown 纯文本/列表为主，不用表格；不要写助手痕迹',
      ]
    case 'volume-outline':
      return [
        '一卷一个条目；条目名与卷子目录同名；不写章数/章号区间',
        'Markdown 纯文本/列表为主，不用表格；不要写助手痕迹',
      ]
    case 'script':
      return [
        `落在 ${d.screenplayBody}/ 目录，文件名 NNNN-标题${d.screenplayBodyFileExt}，与集号一致`,
        '首行写〔集〕第N集 标题；场次头写「场N [修饰] 内景/外景 地点 时间」',
        '人物用「人物：角色A、角色B」；动作以「> 」或「△ 」开头；对白写「角色（提示）：台词」',
        '旁白/字幕/音效/音乐/镜头以对应前缀加冒号书写，转场写「-> 内容」或「切至：」',
        '宿主会重排场号、做字符完整性闸门并留版本快照；写完调用 validate_file 复核格式与区间',
      ]
  }
}

function schemaOf(kind: FormatSpecKind): unknown {
  switch (kind) {
    case 'mindmap': return MINDMAP_SCHEMA
    case 'timeline': return TIMELINE_SCHEMA
    case 'character-graph': return CHARACTER_GRAPH_SCHEMA
    default: return null
  }
}

function promptOf(spec: Omit<FormatSpec, 'prompt'>): string {
  const exampleText = typeof spec.example === 'string'
    ? spec.example
    : JSON.stringify(spec.example, null, 2)
  const location = spec.target.dirAbs ?? spec.target.dirRel
  const validationPath = spec.target.examplePathAbs ?? join(spec.target.dirRel, spec.target.exampleFileName).replace(/\\/g, '/')
  return [
    `# 创建${spec.title}（${spec.extension}）`,
    '',
    `目标目录：${location}`,
    `文件名：${spec.target.fileNameRule}`,
    `示例文件名：${spec.target.exampleFileName}`,
    `存储形态：${spec.storage}`,
    '',
    '必须遵守：',
    ...spec.rules.map(rule => `- ${rule}`),
    '',
    '示例：',
    '```',
    exampleText,
    '```',
    '',
    `创建后必须调用 validate_file({ path: "${validationPath}" })，有错误就修正并再次校验。`,
    spec.target.examplePathAbs
      ? '目标路径已是绝对路径，可直接用于你自己的文件工具。'
      : '当前未提供 novelId：目录与校验路径是相对形式；真正创建前请先带 novelId 重新调用 get_format_spec，拿到绝对路径。',
    '不要用 MCP 写这个文件：用你自己的文件工具创建/编辑。',
  ].join('\n')
}

/** 取格式规范（不写文件；novelPath 缺省时只给相对目录） */
export function formatSpec(kind: FormatSpecKind, options: FormatSpecOptions = {}): FormatSpec {
  const dirRel = relativeTargetDir(kind, options.purpose)
  const rawFileName = exampleFileName(kind, options.name)
  const fileName = options.purpose === 'chapter' && ['mindmap', 'timeline', 'chapter-outline'].includes(kind)
    && !/^\d+-/.test(rawFileName)
    ? `0001-${rawFileName}`
    : rawFileName
  const dirAbs = options.novelPath ? join(options.novelPath, ...dirRel.split('/')) : null
  const examplePathAbs = dirAbs ? join(dirAbs, fileName) : null
  const specBase: Omit<FormatSpec, 'prompt'> = {
    kind,
    title: title(kind),
    extension: extension(kind),
    storage: storage(kind),
    target: {
      dirRel,
      dirAbs,
      fileNameRule: fileNameRule(kind),
      exampleFileName: fileName,
      examplePathAbs,
    },
    schema: schemaOf(kind),
    ...(kind === 'character-card' ? { frontMatterSchema: CHARACTER_FRONT_MATTER_SCHEMA } : {}),
    ...(kind === 'character-card'
      ? { fileShape: '---\n<YAML front matter>\n---\n\n<Markdown 正文>' }
      : kind === 'chapter-body'
        ? { fileShape: '纯文本（UTF-8）：第 1 行标题、第 2 行全文唯一空行、第 3 行起每段两个全角空格缩进且段间无空白行、LF、尾随换行' }
        : kind === 'script'
          ? { fileShape: '纯文本（UTF-8）剧本：〔集〕头 + 场次头/人物/动作/对白/转场等标准化行，场号由宿主重排' }
        : kind === 'chapter-outline' || kind === 'main-outline' || kind === 'volume-outline'
          ? { fileShape: 'Markdown 文本（也可以在 get_format_spec 的 kind 中改用 .mind/.tl 版本）' }
          : {}),
    example: exampleOf(kind),
    rules: rulesOf(kind),
    ...(kind === 'character-card'
      ? {
        relationTypes: Object.entries(C().characterGraph.relationTypes).map(([type, symmetric]) => ({ type, symmetric })),
      }
      : {}),
    validation: {
      tool: 'validate_file',
      args: { path: examplePathAbs ?? join(dirRel, fileName).replace(/\\/g, '/') },
    },
  }
  return { ...specBase, prompt: promptOf(specBase) }
}
