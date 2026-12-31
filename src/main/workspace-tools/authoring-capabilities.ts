// 内置创作事务能力的 MCP 能力声明（统一 MCP 与宿主共用同一份执行体与描述）。
// 每个能力都在 authoring-ops.ts 中调用既有事务函数，不复制落盘/格式/版本口径；
// MCP 出口统一把回执中的路径字段归一为完整绝对路径（底层回执仍保持相对路径供宿主使用）。
import { existsSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import { getAppConfigPath, getWorkspaceRoot } from '../fs/workspace-init.js'
import { listNovelRecords } from '../fs/novel-ops.js'
import type { ToolCapability } from './capability-types.js'
import {
  scriptOperation,
  chapterWriteOperation,
  chapterPatchOperation,
  chapterBeginOperation,
  chapterAppendOperation,
  chapterCommitOperation,
  chapterAbortOperation,
  countWordsOperation,
  inspectBodyOperation,
  checkChapterTitlesOperation,
  saveDraftOperation,
  runSkillScriptOperation,
  generateImageOperation,
  renameScanOperation,
} from './authoring-ops.js'

const optStr = (description: string) => ({ type: 'string' as const, description })
const reqStr = (description: string) => ({ type: 'string' as const, required: true as const, description })

/** 剧本事务（write/patch/inspect）：内置 script 工具的 MCP 等价能力 */
export const scriptCapability: ToolCapability = {
  name: 'script',
  title: '剧本事务（时长口径/写入/修补/体检）',
  description: '剧本事务工具（仅适用于剧本项目，只接受 剧本/ 目录下的 .script 路径），用 action 选择动作：'
    + 'limits = 写稿前取当前项目生效的单集时长区间与最长时长（只读；需 novelId；单集总时长是唯一硬约束，单场时长仅自动估算展示，不校验；推荐优先用 get_writing_params 直接读取结构化写作参数）；'
    + 'write = 首场写入或整集重写（file_path + content；默认推荐先写〔集〕头与场1落盘，后续场次逐场追加，不一口气写完整集）；patch = 按行区间定向修补，或把文件末尾空行替换为下一场全文以追加一场（file_path + patches，行号从 1 起含端点，多个区间互不相交）；'
    + 'inspect = 只读体检（paths，可逗号分隔多个文件，返回场数/字数/整集与逐场预计时长构成/角色地点/场次与带行号的格式问题；唯一硬约束是单集总时长区间，按各场估算之和核对；单场时长只展示不校验，字数与场数只统计）。'
    + '格式：首行〔集〕第N集 标题；场次头「场N [修饰] 内景/外景 地点 时间」（修饰可写闪回/回忆/梦境/幻觉/幻想/蒙太奇/空镜/插入/连续/同时）；人物：列本场有戏角色（可按需在角色名后括号附短身份，如「沈砚（修表学徒）」，对白仍只写角色名）；动作写「> 内容」；对白「角色（语气/发声提示/画外音）：台词」，只在语气/发声影响表演或理解处写具体可演的语气/发声描写（大声说、轻声、压低声音、吼叫、冷笑、颤声等），不逐句加形容词/副词，不写空泛情绪词；独立提示「（提示）」；旁白/画外音「旁白：内容」；字幕「字幕：内容」；音效「音效：内容」（按需）；音乐「音乐：内容」（按需）；镜头「镜头：内容」（按需，关键处简洁提示）；美术「美术：内容」（也可写灯光/光影/光线/置景/环境）；造型「造型：内容」（也可写角色造型/服装/声线/音色）；道具「道具：内容」；特效「特效：内容」（也可写视效/视觉效果/VFX）；转场写「-> 内容」（也认 切至：）。面向 AI 短剧制作：正文只写戏与拍摄/角色扮演必须遵守的内容（必要性铁律：删掉或替换不影响剧情走向/人物塑造/拍摄执行的内容与形容词/副词/修饰语一律不写，用户制作时可自行添加），不写分镜表、镜头清单或图像/视频生成提示词；每场写清场次信息，美术只写必要且简洁的空间/光线/关键陈设/氛围、同场景不复述，关键站位只写影响剧情处，动作行只写必要可见动作、神态与肢体行为，**对白按需带语气/发声提示**（只在必要处写如大声说、轻声、吼叫，不逐句加形容词/副词），音效/环境音按需，每场有推进与单场落点/悬念；镜头只在关键处写简洁提示。正文须自包含：导出完整正文后不参考视觉资产等外部资料，仅凭正文即可制作；造型按跨集去重：同一角色在全剧首次出场时写全造型与声线，后续集不重复前集已声明且未变化的内容，只在换装/新装扮、伪装、伤势/状态变化、年龄跨度或声线变化时补写且只写变化项，无变化不写造型行；核心道具写必要道具与状态变化，必要声音与特效写清，不写「见视觉资产/角色表/设定」等外部指代。'
    + '台词与全部语言必须通俗易懂、口语自然，并符合剧本设定的时代语境与角色身份（古代剧本用符合古代设定的称谓与措辞，特殊角色说符合身份的话），不堆生僻词与解释腔。'
    + '宿主会重排场号、过字符完整性闸门并留版本快照；格式错误整集不落盘。写完后用 action=inspect 复核。'
    + 'novelId 可选（提供时为作品内相对路径；缺省时 file_path/paths 用 <作品目录>/剧本/... 形式）。',
  parameters: {
    action: { type: 'string', required: true, enum: ['limits', 'write', 'patch', 'inspect'], description: '动作：limits（取单集时长口径）/ write（首场写入或整集重写）/ patch（按行修补或逐场追加）/ inspect（只读体检）' },
    novelId: optStr('作品 ID（limits 必填；write/patch/inspect 可选，提供时 file_path/paths 为作品内相对路径）'),
    file_path: optStr('write/patch：剧本文件路径（如 剧本/0001-夜雨.script）'),
    content: optStr('write：首场或整集重写文本（含〔集〕头与至少一场；默认先只写场1，其余场次用 patch 追加；不要写 Markdown 代码围栏）'),
    patches: {
      type: 'array',
      description: 'patch：补丁数组，每项形如 { start_line: 12, end_line: 13, text: "替换后的剧本行" }',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          start_line: { type: 'number', required: true, description: '起始行号（1 起、含端点）' },
          end_line: { type: 'number', required: true, description: '结束行号（1 起、含端点）' },
          text: { type: 'string', required: true, description: '替换后的剧本行/多行文本' },
        },
      },
    },
    paths: optStr('inspect：剧本文件路径，多个用逗号分隔（如 剧本/0001-夜雨.script）'),
  },
  mutation: 'direct',
  run: async (args) => scriptOperation(args),
}

/** 整章正文一次写入（内置 chapter_write 的 MCP 等价能力） */
export const chapterWriteCapability: ToolCapability = {
  name: 'chapter_write',
  title: '整章写入正文',
  description: '整章正文一次写入（仅适用于小说项目，只接受 正文/ 目录下的 .txt 路径）。file_path 按 章号-标题 命名（如 正文/0004-二十六.txt），content 给整章全文：'
    + '第 1 行只写标题本身（不要写序号），其后每行一个自然段；宿主按文件名装配「第N章 标题」、标题后唯一空行与段首缩进，'
    + '逐段过字符完整性闸门，任一段有问题则整篇不落盘；一次原子写并留版本快照。局部修改请用 chapter_patch。'
    + 'novelId 可选（提供时为作品内相对路径；缺省时 file_path 用 <作品目录>/正文/... 形式）。'
    + '返回 { filePath, blocks, words, range, addedLines, removedLines }。',
  parameters: {
    novelId: optStr('作品 ID（可选；提供时 file_path 为作品内相对路径）'),
    file_path: reqStr('章节文件路径（如 正文/0004-二十六.txt）'),
    content: reqStr('整章文本（第 1 行只写标题本身、不带序号，其后逐行自然段，不含缩进与空行）'),
  },
  mutation: 'direct',
  run: async (args) => chapterWriteOperation(args),
}

/** 按行区间定向修补已落盘正文（内置 chapter_patch 的 MCP 等价能力） */
export const chapterPatchCapability: ToolCapability = {
  name: 'chapter_patch',
  title: '定向修补正文',
  description: '按行区间定向修补已落盘正文的自然段（仅适用于小说项目，只改 正文/ 目录下的 .txt，一次原子写并留版本快照）。'
    + '行号从 1 起、含端点：第 1 行是章节标题、第 2 行是空行、其后每行一个自然段，补丁只能落在第 3 行及之后的自然段行上；'
    + '多个补丁区间必须互不相交。替换文本不要带缩进、空行与标题行，宿主会装配格式并做字符完整性校验。'
    + 'novelId 可选。返回 { filePath, patched, words, addedLines, removedLines }。',
  parameters: {
    novelId: optStr('作品 ID（可选；提供时 file_path 为作品内相对路径）'),
    file_path: reqStr('章节文件路径（如 正文/0004-二十六.txt）'),
    patches: {
      type: 'array',
      required: true,
      description: '补丁数组，每项形如 { start_line: 5, end_line: 6, text: "替换后的段落文本" }',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          start_line: { type: 'number', required: true, description: '起始行号（1 起、含端点，必须是自然段行）' },
          end_line: { type: 'number', required: true, description: '结束行号（1 起、含端点，必须是自然段行）' },
          text: { type: 'string', required: true, description: '替换后的段落文本（不带缩进与空行）' },
        },
      },
    },
  },
  mutation: 'direct',
  run: async (args) => chapterPatchOperation(args),
}

/** 开始章节段落级草稿（内置 chapter_begin 的 MCP 等价能力） */
export const chapterBeginCapability: ToolCapability = {
  name: 'chapter_begin',
  title: '开始章节草稿',
  description: '开始一章正文的段落级写作事务（仅适用于小说项目，只接受 正文/ 目录下的 .txt 路径，file_path 按 章号-标题 命名，如 正文/0004-二十六.txt）。'
    + '返回 draftId，后续用 chapter_append 追加段落、chapter_commit 提交落盘、chapter_abort 放弃。提交前磁盘上的文件保持原样。'
    + 'novelId 可选。',
  parameters: {
    novelId: optStr('作品 ID（可选；提供时 file_path 为作品内相对路径）'),
    file_path: reqStr('章节文件路径（如 正文/0004-二十六.txt）'),
  },
  mutation: 'direct',
  run: async (args) => chapterBeginOperation(args),
}

/** 向章节草稿追加段落（内置 chapter_append 的 MCP 等价能力） */
export const chapterAppendCapability: ToolCapability = {
  name: 'chapter_append',
  title: '追加章节草稿段落',
  description: '向章节草稿提交若干段落（blocks 按段落顺序给出；第一个块只写章节标题本身、不带序号，其后每个元素是一个自然段；不要带缩进与空行，宿主会装配）。'
    + '逐块校验字符完整性，坏块拒收并返回原因，好块正常入库；返回 { accepted, rejected, receipts, totalBlocks, hardStopped }。',
  parameters: {
    draftId: reqStr('chapter_begin 返回的草稿 ID'),
    blocks: { type: 'array', required: true, items: { type: 'string' }, description: '段落文本数组（第一个元素是章节标题本身，不带序号；其后每项一个自然段）' },
  },
  mutation: 'direct',
  run: async (args) => chapterAppendOperation(args),
}

/** 提交章节草稿落盘（内置 chapter_commit 的 MCP 等价能力） */
export const chapterCommitCapability: ToolCapability = {
  name: 'chapter_commit',
  title: '提交章节草稿',
  description: '把章节草稿已受理段落装配成正文并原子落盘（一次原子写 + 一个版本快照，可在版本历史回滚）。'
    + '允许提交残章；字数区间核对只报告不阻塞。返回 { filePath, words, range, addedLines, removedLines }。',
  parameters: {
    draftId: reqStr('chapter_begin 返回的草稿 ID'),
  },
  mutation: 'direct',
  run: async (args) => chapterCommitOperation(args),
}

/** 放弃章节草稿（内置 chapter_abort 的 MCP 等价能力） */
export const chapterAbortCapability: ToolCapability = {
  name: 'chapter_abort',
  title: '放弃章节草稿',
  description: '放弃指定的章节草稿（磁盘文件保持原样，提交前的草稿内容从未落盘）。返回 { aborted: true, draftId }。',
  parameters: {
    draftId: reqStr('chapter_begin 返回的草稿 ID'),
  },
  mutation: 'direct',
  run: async (args) => chapterAbortOperation(args),
}

/** 图像生成/编辑（内置 generate_image 的 MCP 等价能力） */
export const generateImageCapability: ToolCapability = {
  name: 'generate_image',
  title: '生成/编辑图片',
  description: '按提示词生成或编辑图片并落盘到指定作品工作空间（统一的图像工具）。不传 reference_images 为文生图；传 reference_images 为图生图/编辑，此时可传 mask_image 做局部重绘（mode=image-edit）。'
    + 'novelId 必填；prompt 必填；封面图缺省 cover_text=true（按书名/作者名追加文字约束），角色三视图/场景/道具等非封面出图请传 cover_text=false。'
    + '可选参数：mode（auto/text-to-image/image-to-image/image-edit）、model、size、n、seed、output_dir、quality/style/background/output_format/output_compression/moderation/input_fidelity。'
    + '返回 { files, model, warnings }（files 内 path 为作品内相对路径）。需先在 设置 → 模型工具 → 图像生成与编辑工具 配置图像模型。',
  parameters: {
    novelId: reqStr('目标作品 ID'),
    prompt: reqStr('图片描述提示词（最终提示词全文）'),
    mode: { type: 'string', enum: ['auto', 'text-to-image', 'image-to-image', 'image-edit'], description: '工作模式（缺省 auto，按输入推导）' },
    title: optStr('书名（仅 cover_text 为真时作为画面文字约束）'),
    author: optStr('作者名（仅 cover_text 为真时作为画面文字约束）'),
    cover_text: { type: 'boolean', description: '是否按封面口径追加书名/作者名渲染约束（缺省 true；非封面图片请传 false）' },
    model: optStr('图像模型引用 providerId:modelId（缺省用默认图像模型）'),
    size: optStr('图片尺寸（宽x高或 auto；缺省用配置默认值）'),
    n: { type: 'number', description: '生成候选张数（1..配置上限，缺省 1）' },
    seed: { type: 'number', description: '随机种子（可选）' },
    reference_images: { type: 'array', items: { type: 'string' }, description: '参考图/底图的作品内相对路径清单（仅支持 png/jpg/webp/gif/bmp/ico/svg）' },
    mask_image: optStr('蒙版图的作品内相对路径（PNG，透明区域为要修改的区域）'),
    quality: optStr('OpenAI 图片质量（auto/low/medium/high/xhigh/max/standard/hd）'),
    style: optStr('OpenAI 图片风格（vivid/natural）'),
    background: optStr('OpenAI 背景（auto/transparent/opaque）'),
    output_format: optStr('输出格式（png/jpeg/webp）'),
    output_compression: { type: 'number', description: '输出压缩率 0-100' },
    moderation: optStr('内容审核级别（auto/low）'),
    input_fidelity: optStr('输入保真度（high/low）'),
    user: optStr('用户标识（可选）'),
    output_dir: optStr('落盘目录（作品内相对路径；缺省用默认封面设计目录）'),
  },
  mutation: 'direct',
  run: async (args) => generateImageOperation(args),
}

/** 字数统计（内置 count_words 的 MCP 等价能力；路径为工作空间相对或绝对路径） */
export const countWordsCapability: ToolCapability = {
  name: 'count_words',
  title: '统计字数',
  description: '统计工作空间内文件或目录的字数，与编辑器状态栏显示的数字完全一致（汉字与标点逐字各计 1，连续英文单词与连续数字串各整体计 1，空白不计，章节标题行计入）。'
    + 'path 为工作空间相对路径（<作品目录>/... 或普通文件）；也可传 novelId + 作品内相对路径。目录统计其直属文本文件（超出上限时返回 truncated/omitted）。'
    + 'min/max 可核对字数区间（within）；对单个正文 .txt 未传 min/max 时自动按当前章节字数区间核对并返回 range/within/autoRange；剧本 .script 只统计字数供参考，不按字数设门槛。',
  parameters: {
    path: reqStr('文件或目录路径（工作空间相对路径，或绝对路径；提供 novelId 时为作品内相对路径）'),
    novelId: optStr('作品 ID（可选）'),
    min: { type: 'number', description: '字数下限（可选）' },
    max: { type: 'number', description: '字数上限（可选）' },
  },
  mutation: 'direct',
  run: async (args) => countWordsOperation(args),
}

/** 正文体检（format / flavor；内置 inspect_body 的 MCP 等价能力） */
export const inspectBodyCapability: ToolCapability = {
  name: 'inspect_body',
  title: '正文体检',
  description: '对工作空间内的正文/剧本文件做体检：mode=format 查正文格式（标题行、段间空行、段首缩进、超长无标点行、繁体占比；.script 按剧本结构解析并返回逐场预计时长构成与场景统计，单场时长仅展示不设门槛）；'
    + 'mode=flavor 按内置词库统计 AI 味命中率（.txt/.script 均可用）并列出命中词与改法。paths 可用逗号分隔多个文件；novelId 可选；只核对单集总时长区间（数据来自结构化 JSON 写作参数：项目覆盖 > 工作空间默认 > 出厂默认，不再读取 00-剧本设定.md 的旧数值；不核对剧本字数、场数或单场时长）。'
    + '要数字数请用 count_words（本工具不做字数统计）。',
  parameters: {
    paths: reqStr('文件路径，多个用逗号分隔（工作空间相对路径，或提供 novelId 时作品内相对路径）'),
    mode: { type: 'string', required: true, enum: ['format', 'flavor'], description: '体检模式：format（格式）/ flavor（AI 味）' },
    novelId: optStr('作品 ID（可选）'),
  },
  mutation: 'direct',
  run: async (args) => inspectBodyOperation(args),
}

/** 章节标题查重（内置 check_chapter_titles 的 MCP 等价能力） */
export const checkChapterTitlesCapability: ToolCapability = {
  name: 'check_chapter_titles',
  title: '检查章节标题重复',
  description: '检查章节标题是否重复。scope=all（缺省，分域检查章纲与正文）/ outline（只查大纲）/ body（只查正文）。'
    + 'novelId 可选（提供时只检查该作品；缺省检查整个工作空间）。',
  parameters: {
    scope: { type: 'string', enum: ['all', 'outline', 'body'], description: '检查范围（缺省 all）' },
    novelId: optStr('作品 ID（可选）'),
  },
  mutation: 'direct',
  run: async (args) => checkChapterTitlesOperation(args),
}

/** 保存灵感草稿（内置 save_draft 的 MCP 等价能力） */
export const saveDraftCapability: ToolCapability = {
  name: 'save_draft',
  title: '保存草稿',
  description: '把新作品素材（设定/角色/大纲种子，md 或 txt 文本）保存为灵感草稿，供 create_novel / create_screenplay 建项目时通过 drafts 参数复制进新项目对应目录。'
    + 'draftName 为草稿组名；fileName 为草稿内文件名（含 .md/.txt）；content 为完整文本内容。可多次调用往同一草稿组追加文件。',
  parameters: {
    draftName: reqStr('草稿组名（建议用构想中的书名/剧本名或主题）'),
    fileName: reqStr('草稿内文件名（含 .md/.txt 扩展名）'),
    content: reqStr('完整文本内容'),
  },
  mutation: 'direct',
  run: async (args) => saveDraftOperation(args),
}

/** 执行技能脚本（内置 run_skill_script 的 MCP 等价能力；cwd = 工作空间根） */
export const runSkillScriptCapability: ToolCapability = {
  name: 'run_skill_script',
  title: '执行技能脚本',
  description: '执行已安装技能包内自带的 Node 脚本（只执行 skill.json 清单中声明的脚本；脚本必须位于技能包目录内）。'
    + '工作目录为工作空间根；声明为路径的参数请传工作空间相对路径。返回 { exitCode, stdout, stderr }。',
  parameters: {
    skillId: reqStr('技能 ID（已安装技能目录名）'),
    script: reqStr('脚本在技能目录内的相对路径，如 scripts/ledger-check.mjs'),
    args: { type: 'array', items: { type: 'string' }, description: '传给脚本的命令行参数（工作空间相对路径等）' },
  },
  mutation: 'direct',
  run: async (args) => runSkillScriptOperation(args),
}

/** 角色改名只读扫描（内置 rename_scan 的 MCP 等价能力；只扫描不修改文件） */
export const renameScanCapability: ToolCapability = {
  name: 'rename_scan',
  title: '角色改名扫描',
  description: '扫描指定作品内旧名称的全部字面命中（文件、行号、上下文快照），只读不改文件。返回 { ok, scanId, expiresAt, truncated, hitCount, hits, skipped }。'
    + '外部 AI 可据命中清单自行改写；实际替换确认入口在墨灵桌面端改名对话框中。',
  parameters: {
    novelId: reqStr('作品 ID'),
    oldName: reqStr('要扫描的旧名称（字面全文匹配）'),
  },
  mutation: 'direct',
  run: async (args) => renameScanOperation(args),
}

const MCP_PATH_KEYS = new Set(['path', 'filePath', 'dirPath', 'outputPath', 'sourcePath', 'targetPath'])

/** 相对路径归一时的候选基准：作品目录优先，其次工作空间根 */
async function absolutePathBases(args: Record<string, unknown>): Promise<string[]> {
  const root = await getWorkspaceRoot()
  if (!root) return []
  const bases = [root]
  try {
    const records = await listNovelRecords(root, getAppConfigPath())
    const preferred = typeof args.novelId === 'string' ? records.filter(item => item.id === args.novelId) : []
    bases.push(...preferred.map(item => item.path), ...records.map(item => item.path))
  } catch {
    // 作品清单暂不可用时只按工作空间根归一
  }
  return [...new Set(bases)]
}

function absolutizeMcpPaths(value: unknown, bases: string[]): unknown {
  if (Array.isArray(value)) return value.map(item => absolutizeMcpPaths(item, bases))
  if (!value || typeof value !== 'object') return value
  const out: Record<string, unknown> = {}
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (typeof item === 'string' && MCP_PATH_KEYS.has(key) && item.trim()) {
      const raw = item.trim()
      if (isAbsolute(raw)) {
        out[key] = resolve(raw)
      } else {
        const base = bases.find(candidate => existsSync(join(candidate, raw))) ?? bases[0]
        out[key] = base ? join(base, raw) : resolve(raw)
      }
    } else {
      out[key] = absolutizeMcpPaths(item, bases)
    }
  }
  return out
}

/** 统一 MCP 路径纪律包装：回执中一切路径字段都是完整绝对路径 */
function mcpAbsolutePaths(capability: ToolCapability): ToolCapability {
  return {
    ...capability,
    run: async (args: Record<string, unknown>) => absolutizeMcpPaths(await capability.run(args), await absolutePathBases(args)),
  }
}

/** 统一 MCP 挂载的创作事务能力（script / 章节事务 / 章节标题查重 / 改名扫描；不含图像生成） */
export const externalAuthoringCapabilities: readonly ToolCapability[] = [
  scriptCapability,
  chapterWriteCapability,
  chapterPatchCapability,
  chapterBeginCapability,
  chapterAppendCapability,
  chapterCommitCapability,
  chapterAbortCapability,
  checkChapterTitlesCapability,
  renameScanCapability,
].map(mcpAbsolutePaths)

/** 与内置工具面同名同能力的全部创作事务能力（宿主内部沿用相对路径回执） */
export const internalAuthoringCapabilities: readonly ToolCapability[] = [
  scriptCapability,
  chapterWriteCapability,
  chapterPatchCapability,
  chapterBeginCapability,
  chapterAppendCapability,
  chapterCommitCapability,
  chapterAbortCapability,
  generateImageCapability,
  countWordsCapability,
  inspectBodyCapability,
  checkChapterTitlesCapability,
  saveDraftCapability,
  runSkillScriptCapability,
  renameScanCapability,
]
