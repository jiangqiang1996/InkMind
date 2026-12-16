// 小说改编剧本的交互式指令装配（纯函数，可单测）。
// 向导只收集参数并生成一条可执行的智能体指令；真正的改编由编剧代理按技能与文件完成，
// 宿主不在这里写死创作流程，也不直接改写作者文件。
import { C } from './app-config.js'

export type ScriptFormKind = 'shortDrama' | 'series' | 'film' | 'stage'
export type AdaptationScale = 'faithful' | 'moderate' | 'bold'
export type AdaptationSourceScope = 'all' | 'outline' | 'chapters'
export type AdaptationGenerationMode = 'outline' | 'firstBatch'

export interface AdaptationRequest {
  form: ScriptFormKind
  totalEpisodes: number
  /** 单集时长区间（如 60-120 秒） */
  episodeSeconds: string
  /** 单集字数区间 */
  episodeWords: string
  /** 单集场数区间 */
  scenesPerEpisode: string
  sourceScope: AdaptationSourceScope
  /** 指定章节时的来源路径（小说根相对，POSIX） */
  sources: string[]
  scale: AdaptationScale
  keep: string
  cut: string
  audience: string
  notes: string
  generation: AdaptationGenerationMode
}

const FORM_LABELS: Record<ScriptFormKind, string> = {
  shortDrama: '竖屏短剧',
  series: '剧集',
  film: '电影',
  stage: '舞台剧',
}

const SCALE_LABELS: Record<AdaptationScale, string> = {
  faithful: '忠实还原（保留主线、人物与名场面，少改结构）',
  moderate: '适度重组（合并支线与角色，按视听节奏重排）',
  bold: '大胆改编（可改变叙事顺序、视角与部分设定，但保留故事内核）',
}

const SCOPE_LABELS: Record<AdaptationSourceScope, string> = {
  all: '全本正文',
  outline: '仅总纲与章纲（不逐章读正文）',
  chapters: '指定章节',
}

function clean(value: string): string {
  return value.trim()
}

/** 生成「小说 → 剧本」改编指令：先设定与大纲，默认停下来等作者确认。 */
export function buildAdaptationPrompt(request: AdaptationRequest): string {
  const cfg = C().writing.screenplay
  const lines: string[] = []
  lines.push('请把本作品改编成剧本。先做改编决策与分集大纲，不要直接批量写完全部剧本。')
  lines.push('')
  lines.push('【本次改编参数】')
  lines.push(`- 目标形态：${FORM_LABELS[request.form]}`)
  lines.push(`- 总集数：${request.totalEpisodes} 集`)
  lines.push(`- 单集时长：${clean(request.episodeSeconds) || cfg.defaultEpisodeSeconds} 秒`)
  lines.push(`- 单集字数：${clean(request.episodeWords) || cfg.defaultEpisodeWords} 字`)
  lines.push(`- 单集场数：${clean(request.scenesPerEpisode) || cfg.defaultSceneCount} 场`)
  lines.push(`- 来源范围：${SCOPE_LABELS[request.sourceScope]}`)
  if (request.sourceScope === 'chapters') {
    const sources = request.sources.map(clean).filter(path => path !== '')
    lines.push(`- 指定来源：${sources.length > 0 ? sources.join('、') : '（未填写，先向作者确认具体章节）'}`)
  }
  lines.push(`- 改编尺度：${SCALE_LABELS[request.scale]}`)
  lines.push(`- 必须保留：${clean(request.keep) || '主线、核心人物与结局方向'}`)
  lines.push(`- 可删减：${clean(request.cut) || '由你按视听节奏判断，但需在设定中记录取舍'}`)
  lines.push(`- 受众与卖点：${clean(request.audience) || '按目标形态的常见受众处理，不套单一爆款公式'}`)
  if (clean(request.notes)) lines.push(`- 作者补充：${clean(request.notes)}`)
  lines.push('')
  lines.push('【执行顺序】')
  lines.push('1. 先读 剧本/00-剧本设定.md（若存在）、资料库/来源小说/（参考的小说设计、总纲、卷纲、章纲与正文；若当前项目为同项目旧结构则读对应路径）与本次来源章节；把上面的参数合并进 剧本/00-剧本设定.md，已有作者内容保留，只补/改本次涉及项。')
  lines.push('2. 建立或更新 剧本/角色表.md：剧本角色 / 来源角色 / 合并或删减说明。')
  lines.push('3. 按「事件单元」拆集，写入 剧本/大纲/NNNN-标题.md，一集一个文件：本集目标、开场 3 秒钩子、3–6 个节拍、至少一次反转、结尾强钩子、来源映射。')
  lines.push('4. 本轮先完成一个可审批次（建议 12–20 集），不要一次写完全部总集数。')
  if (request.generation === 'firstBatch') {
    lines.push('5. 大纲落盘后，按顺序写前 3–5 集剧本到 剧本/正文/NNNN-标题.script（用 script（action=write）），每集用 script（action=inspect） 复核；写完这 3–5 集就停下，等作者确认再继续。')
  } else {
    lines.push('5. 大纲落盘后停下，向作者汇报本批集数、主线取舍与需要确认的点；不要继续写剧本。')
  }
  lines.push('')
  lines.push('【硬性要求】')
  lines.push('- 剧本正文用 .script 格式：〔集〕单元头、场次头「场N 内景/外景 地点 时间」、△动作、角色：台词、→转场；逐集用 script（action=write） 落盘。')
  lines.push('- 每一集剧本头写〔改编自〕来源路径；不知道内容指纹就只写路径，不要编造。')
  lines.push(`- 短剧按每集 ${clean(request.episodeSeconds) || cfg.defaultEpisodeSeconds} 秒、${clean(request.episodeWords) || cfg.defaultEpisodeWords} 字、${clean(request.scenesPerEpisode) || cfg.defaultSceneCount} 场执行；字数、时长、场数以 script（action=inspect） 回执为准。`)
  lines.push('- 不覆盖或改写来源小说与参考资料；改编取舍写进当前剧本项目自己的设定、角色表与连续性台账。')
  lines.push('- 如果来源范围或关键事实不足以做决定，先指出缺什么并停下，不要猜。')
  return lines.join('\n')
}

/** 剧本小说化指令：逐集读取剧本，章节化扩写为小说正文。 */
export interface NovelizeRequest {
  /** 指定来源剧本集（小说根相对 .script 路径，优先 资料库/来源剧本/正文/）；空 = 按来源顺序处理 */
  sources: string[]
  /** 目标章节范围说明（如「接续 正文/ 最大章号」「写到第 12 章」） */
  targetRange: string
  /** 叙述要求（人称/时态/文风） */
  voice: string
  /** 每集拆几章（如 1-3） */
  chaptersPerEpisode: string
  notes: string
}

export function buildNovelizePrompt(request: NovelizeRequest): string {
  const lines: string[] = []
  lines.push('请把剧本小说化，输出到 正文/。先章节化与来源映射，再写正文；不要改变剧本事件与对白事实。')
  lines.push('')
  lines.push('【本次小说化参数】')
  const sources = request.sources.map(clean).filter(path => path !== '')
  lines.push(`- 来源剧本：${sources.length > 0 ? sources.join('、') : '按 资料库/来源剧本/正文/ 顺序选取本次要处理的集（若当前项目直接存在 剧本/正文/ 则优先读取），先说明范围；范围不明确时再向作者确认'}`)
  lines.push(`- 目标章节：${clean(request.targetRange) || '接续 正文/ 已有最大章号，按内容自然拆章'}`)
  lines.push(`- 叙述要求：${clean(request.voice) || '沿用工作空间文风基线与本书创作宪章'}`)
  const chaptersPerEpisode = clean(request.chaptersPerEpisode) || '1–3 章'
  lines.push(`- 每集拆章：${chaptersPerEpisode}（在场景转换/时间跳跃/视角切换处拆）`)
  if (clean(request.notes)) lines.push(`- 作者补充：${clean(request.notes)}`)
  lines.push('')
  lines.push('【执行顺序】')
  lines.push('1. 读 资料库/来源剧本/ 下的 00-剧本设定.md、角色表.md、连续性台账.md 与来源剧本集（若当前项目直接存在 剧本/ 设定文件则优先读取）；列出场景清单与每场功能。')
  lines.push(`2. 章节化：一集拆 ${chaptersPerEpisode}，先写清每章视角、目标、转折与来源场景，再动笔。`)
  lines.push('3. 用 chapter_write 写 正文/NNNN-标题.txt：第 1 行只写标题本身，其后每行一个自然段；补足心理、感官、动作过程与叙述声音，不写成场景清单。')
  lines.push('4. 每章用 inspect_body 复核格式与硬性问题，用 count_words 核对字数区间。')
  lines.push('5. 来源剧本位于 资料库/来源剧本/ 时只读、不回写；仅当当前项目直接存在 剧本/正文/ 且需要登记血缘时，才用 script（action=patch） 在来源剧本头部补一行〔已小说化〕正文/NNNN-标题.txt，不改剧本正文。')
  lines.push('')
  lines.push('【硬性要求】')
  lines.push('- 事件、对白、人物关系与结局不得改变；新增心理与细节不得与角色设定/世界观冲突。')
  lines.push('- 不覆盖未指定的既有章节；目标章节已存在时先报告冲突，由作者决定覆盖或换章号。')
  lines.push('- 不伪造来源、不跳过未读章节、不把大纲当正文扩写。')
  return lines.join('\n')
}
