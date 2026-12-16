// 目录指南构建：将预设目录结构（design-catalog）与磁盘上的用户自建目录合并渲染为
// 系统提示词注入块，引导 AI 将生成内容自动拆分到对应目录（ADR-016 内容拆分）。
//
// 权限模型下没有按代理区分的路径范围：文件域就是会话 cwd（小说目录或工作空间根），
// 外加用户本轮选择的外部只读票据。因此本模块不接收读/写范围参数，扫描一律以 cwd 为根、
// 跳过 .inkmind 与隐藏条目。
import { join } from 'node:path'
import { readdir } from 'node:fs/promises'
import type { Dirent } from 'node:fs'
import { getCatalogTree, type CatalogTreeEntry } from '../../shared/design-catalog.js'
import { C } from '../../shared/app-config.js'
import { INKMIND_DIR } from '../../shared/protocol.js'
import { detectProjectKind } from '../fs/project-kind.js'

/** 剧本项目专属目录树（与小说目录结构完全独立，不套用小说 设计/总纲/卷纲/章纲/正文/伏笔 结构） */
function screenplayCatalogTree(): CatalogTreeEntry[] {
  const s = C().dirNames.screenplay
  const outline = `${s}/${C().dirNames.screenplayOutline}`
  const body = `${s}/${C().dirNames.screenplayBody}`
  const assets = `${s}/视觉资产`
  return [
    { path: s, depth: 0, description: '剧本项目核心目录（短剧/剧集/电影/舞台剧）：00-剧本设定.md、角色表.md、连续性台账.md、大纲/、正文/、视觉资产/' },
    { path: `${s}/00-剧本设定.md`, depth: 1, description: '剧本设定文件：目标形态、集数、单集时长/字数/场数、改编尺度、受众与卖点' },
    { path: `${s}/角色表.md`, depth: 1, description: '剧本角色表：角色定位、关系、声线、造型要点与来源映射' },
    { path: `${s}/连续性台账.md`, depth: 1, description: '跨集伏笔、钩子、角色状态与连续性台账' },
    { path: outline, depth: 1, description: '分集大纲：一集一个文件（NNNN-标题.md/.mind/.tl），写清目标、钩子、节拍、反转与结尾' },
    { path: body, depth: 1, description: '分集剧本正文：一集一个 .script 文件（NNNN-标题），由剧本编辑器读写' },
    { path: assets, depth: 1, description: '视觉资产：角色三视图、场景全景与关键道具的中英文生图提示词与资产索引' },
    { path: `${assets}/角色`, depth: 2, description: '角色视觉设定与中英文提示词' },
    { path: `${assets}/场景`, depth: 2, description: '场景视觉设定与中英文提示词' },
    { path: `${assets}/道具`, depth: 2, description: '关键道具视觉设定与中英文提示词' },
    { path: C().dirNames.material, depth: 0, description: '参考资料库：来源小说/来源剧本复制资料、调研与灵感笔记' },
  ]
}

/** 目录条目筛选排序单一口径（scanWorkspaceFiles 与 renderDirectoryTree 消费）：
 *  跳过隐藏条目（'.' 前缀天然覆盖 .inkmind），中文拼音序稳定输出 */
function visibleNames(entries: Dirent[], kind: 'file' | 'dir'): string[] {
  return entries
    .filter(entry => (kind === 'dir' ? entry.isDirectory() : entry.isFile()) && !entry.name.startsWith('.'))
    .map(entry => entry.name)
    .sort((a, b) => a.localeCompare(b, 'zh-CN'))
}

/** 渲染预设目录清单 + 用户自建目录为缩进树文本（自建目录紧跟其最近的预设祖先后） */
function renderDirectoryTree(tree: CatalogTreeEntry[], customDirs: Array<{ path: string; depth: number }>): string {
  // 预设清单路径 → 树内下标（与 tree 同源派生，自建目录的最近预设祖先必在表内：
  // 查不到即继续上溯到更短前缀，到根则归 -1 组）
  const treeIndex = new Map(tree.map((entry, index) => [entry.path, index]))
  // 按最近预设祖先下标分组（保留扫描的 DFS 顺序：父目录先于子目录）；-1 = 根（无预设祖先）
  const byAncestor = new Map<number, Array<{ path: string; depth: number }>>()
  for (const dir of customDirs) {
    const segments = dir.path.split('/')
    let ancestor = -1
    for (let i = segments.length - 1; i >= 1; i--) {
      const candidate = segments.slice(0, i).join('/')
      const index = treeIndex.get(candidate)
      if (index !== undefined) { ancestor = index; break }
    }
    const group = byAncestor.get(ancestor) ?? []
    group.push(dir)
    byAncestor.set(ancestor, group)
  }
  const lines: string[] = []
  const pushCustom = (ancestor: number): void => {
    for (const dir of byAncestor.get(ancestor) ?? []) {
      lines.push(`${'  '.repeat(dir.depth)}- ${dir.path}/ ——（用户自建目录：根据目录名判断其内容类型，匹配的内容归入此目录）`)
    }
  }
  // 每个祖先的自建目录渲染在其预设子树之后（保持预设结构连续）
  const customAfter = new Map<number, number[]>()
  for (const ancestor of byAncestor.keys()) {
    if (ancestor < 0) continue
    let end = ancestor
    for (let j = ancestor + 1; j < tree.length && tree[j].depth > tree[ancestor].depth; j++) end = j
    const group = customAfter.get(end) ?? []
    group.push(ancestor)
    customAfter.set(end, group)
  }
  for (let i = 0; i < tree.length; i++) {
    const entry = tree[i]
    const indent = '  '.repeat(entry.depth)
    let line = `${indent}- ${entry.path}/`
    if (entry.description) line += ` —— ${entry.description}`
    lines.push(line)
    const ancestors = customAfter.get(i)
    if (ancestors) for (const ancestor of ancestors) pushCustom(ancestor)
  }
  pushCustom(-1)
  return lines.join('\n')
}

/** 「内容拆分规则」的示例路径从清单树动态派生（design-catalog 单一来源）
 *  取材顺序：设计/世界观/ 下的子目录 → 设计/ 下任意二级子目录 → 设计/ 一级子目录
 *  仍不足时退化为 设计/ + 章纲/ 两个顶层目录（保证示例永远是清单内真实路径，不含空承诺） */
function deriveSplitExamples(tree: CatalogTreeEntry[]): string {
  const designDir = C().dirNames.design
  const designPrefix = `${designDir}/`
  const worldviewPrefix = `${designPrefix}${C().dirNames.worldview}/`
  // 优先 设计/世界观/ 子树；不足两个时逐级回退，示例永远是清单内真实路径
  const candidateLists: CatalogTreeEntry[][] = [
    tree.filter(entry => entry.path.startsWith(worldviewPrefix)),
    tree.filter(entry => entry.path.startsWith(designPrefix) && entry.depth >= 2),
    tree.filter(entry => entry.path.startsWith(designPrefix)),
  ]
  let chosen = candidateLists.find(list => list.length >= 2)?.slice(0, 2) ?? []
  if (chosen.length === 0) {
    // 极端兜底：设计/ 子树整体缺席时取顶层目录（设计/ 与 章纲/ 均为清单必有节点）
    chosen = tree.filter(entry => entry.path === designDir || entry.path === C().dirNames.chapterOutline).slice(0, 2)
  }
  if (chosen.length === 0) return ''
  const parts = chosen.map(entry => `${entry.path.split('/').pop()}相关内容写入 ${entry.path}/`)
  return `1. 生成跨主题内容时，按主题拆分为多个文件，分别写入对应子目录；例如${parts.join('、')}。`
}

/**
 * 构建系统提示词注入块：文件域说明 + 目录结构指南 + 现有内容清单 + 内容拆分规则。
 * `allowedTools` = 本会话真实可见的工具清单：定位手段按它裁剪，绝不向模型介绍它调不动的工具。
 */
export async function buildDirectoryGuide(
  cwd: string,
  options: { allowedTools?: readonly string[]; surface?: 'novel' | 'list' } = {},
): Promise<string> {
  const allowed = new Set(options.allowedTools ?? [])
  // allowedTools 缺省（旧调用点/测试）按全量处理；显式空数组表示零工具会话
  // 工具名字面量 = 固定注册名（read/write/edit 属官方 dsh-tool-fs，章节事务/list_novels 属宿主注册表，
  // shell 双名走 C().agents.shellToolNames 同款固定集），非可配置项，不构成常量漂移面
  const toolsKnown = options.allowedTools !== undefined
  const canShell = !toolsKnown || C().agents.shellToolNames.some(name => allowed.has(name))
  const canWrite = !toolsKnown || allowed.has('write')
  const canEdit = !toolsKnown || allowed.has('edit')
  const canRead = !toolsKnown || allowed.has('read')
  const canChapter = !toolsKnown || [
    'chapter_write', 'chapter_begin', 'chapter_append', 'chapter_commit', 'chapter_patch', 'chapter_abort',
  ].some(name => allowed.has(name))
  const canListNovels = !toolsKnown || allowed.has('list_novels')
  const surface = options.surface ?? 'novel'
  const listSurface = surface === 'list'
  // 范围块只描述本会话真实存在的读写动词：显式工具面为空/被收窄时不得出现未授权工具名
  const enforcedNames = [
    ...(canRead ? ['read'] : []),
    ...(canWrite ? ['write'] : []),
    ...(canEdit ? ['edit'] : []),
    ...(canChapter ? ['章节事务'] : []),
  ]
  const scopeParts: string[] = []
  if (enforcedNames.length > 0) scopeParts.push(`${enforcedNames.join('、')} 的越界读写会被系统强制拒绝`)
  if (canShell) scopeParts.push('系统命令工具不受文件域围栏限制，其可用性由工具绑定决定')
  const scopeLine = !toolsKnown
    ? '权限上，你可以读写的范围就是本次会话的文件域根（进入某部作品时是该作品目录，在作品列表页时是整个工作空间）；read、write 与章节事务的越界读写会被系统强制拒绝；系统命令工具不受文件域围栏限制，其可用性由工具绑定决定。'
    : scopeParts.length === 0
      ? '权限上，本次会话的文件域根就是可访问边界，但本会话没有文件读写工具；以下文件域描述只说明边界，不代表可调用任何工具。'
      : `权限上，你可以读写的范围就是本次会话的文件域根（进入某部作品时是该作品目录，在作品列表页时是整个工作空间）；${scopeParts.join('；')}。`
  const locateHint = canShell
    ? '需要定位不确定的内容时，只能在系统提示词【读取范围】允许的范围内用系统命令列目录或搜索；不得扫描范围外目录。'
    : canRead
      ? '需要定位不确定的内容时，只能依据下面的清单与目录指南判断路径，或按目录分批读取；清单里没有、用户也没点名的路径不要猜测。'
      : '需要定位不确定的内容时，只能依据下面的清单与目录指南判断路径；清单里没有、用户也没点名的路径不要猜测。'
  const probeHint = canShell
    ? '需要精确探测时，在读取范围内用系统命令列目录或搜索，或按目录分批读取'
    : canRead
      ? '需要精确探测时，按目录分批读取'
      : '需要精确探测时，依据下面的清单判断'
  const scopeBlock = [
    '【文件读写范围】',
    scopeLine,
    `但读取哪些文件由系统提示词【读取范围】约束：用户当前轮点名的文件/目录优先；未点名时只读当前代理的默认读取域。${INKMIND_DIR}/ 配置目录除本代理已绑定技能包内的资源外，任何时候都不可读不可写。`,
    '用户在本轮明确选择的外部文件与目录可按只读方式访问。',
    `读取前先确认目标存在：下面「文件域现有内容」清单只用于定位，不是阅读任务清单；清单可能因体积上限被截断，未列出不等于不存在。不要凭任务名、目录名或印象连续猜测文件名——${probeHint}。用户当前轮明确点名的路径即使不在清单里也按点名路径读取。${canWrite ? '需要新建文件直接 write；' : ''}${locateHint}`,
  ].join('\n')

  const projectKind = listSurface ? undefined : detectProjectKind(cwd)
  const tree = projectKind === 'screenplay'
    ? screenplayCatalogTree()
    : getCatalogTree(projectKind === 'novel' ? 'novel' : undefined)
  const catalogPaths = new Set(tree.map(entry => entry.path))

  // 现有内容清单：read 工具按名读文件，没有清单时模型只能猜文件名或求助并不存在的外部
  // filesystem 服务器。把现有文件清单注入系统提示词，代理「先定位再读写」有据可依；
  // 扫描上限与自定义目录扫描同口径防撑爆提示词
  const existingFiles: string[] = []
  const budget = { used: 0 }
  const customDirs: Array<{ path: string; depth: number }> = []
  // 无读取工具（纯模型/纯生成会话）不需要现有内容清单：跳过整棵文件域扫描，
  // 只保留清单内的目录结构（大工作空间下这是一次可感知的启动/面板开销）。
  if (canRead) await scanWorkspaceFiles(cwd, '', catalogPaths, existingFiles, 0, budget, customDirs)
  const truncated = budget.used >= C().limits.directoryScanMaxFiles
  const existingBlock = !canRead
    ? null
    : existingFiles.length > 0
      ? [
          '【文件域现有内容】',
          `文件域根下已存在下列文件与目录（目录以 / 结尾）${truncated ? '，清单已达上限、可能不完整' : ''}。本清单只用于定位，不是阅读任务清单；读取范围按系统提示词【读取范围】执行。未列出的路径不等于不存在：${canShell ? '需要精确定位时在读取范围内用系统命令列目录或搜索' : '需要精确定位时按目录分批读取'}；唯一例外是用户当前轮明确点名的路径，即使不在清单里也按点名路径读取。`,
          ...existingFiles.map(path => `- ${path}`),
        ].join('\n')
      : null

  const guideBlock = listSurface
    ? [
        '【目录结构指南】',
        `当前会话的文件域根是整个工作空间（作品列表页）。工作空间根下的每个目录是一部作品（小说项目或剧本项目，二者结构不同、创建后不可互换）；写入作品产物时路径必须带 \`<作品目录>/\` 前缀（例如 \`<作品目录>/正文/0001-开端.txt\` 或 \`<作品目录>/剧本/正文/0001-开端.script\`），不要在工作空间根直接创建作品内部目录。${canListNovels ? '跨书任务先用 list_novels 确定目标作品；' : ''}不确定目标时先询问用户，不要猜。`,
        '各作品内部目录结构（相对该作品目录；小说项目使用 设计/总纲/卷纲/章纲/正文/伏笔/资料库，剧本项目使用 剧本/ 与 资料库/）：',
        renderDirectoryTree(tree, customDirs),
      ].join('\n')
    : [
        '【目录结构指南】',
        projectKind === 'screenplay'
          ? '当前是剧本项目：文件域根下按剧本创作结构组织（剧本/ 与 资料库/），不使用小说的 设计/、总纲/、卷纲/、章纲/、正文/、伏笔/ 目录。以下为目录结构（含预设目录与用户自建目录），用于写入归档与定位，不是默认读取范围；读取哪些文件按系统提示词【读取范围】执行。生成内容时，必须按内容主题拆分到对应目录的独立文件，不要把多个主题堆在一个文件里：'
          : '文件域根下的目录结构如下（含预设目录与用户自建目录）。它用于写入归档与定位，不是默认读取范围；读取哪些文件按系统提示词【读取范围】执行。生成内容时，必须按内容主题拆分到对应目录的独立文件，不要把多个主题堆在一个文件里：',
        renderDirectoryTree(tree, customDirs),
      ].join('\n')

  const splitExample = listSurface ? '' : deriveSplitExamples(tree)
  const rulesBlock = [
    '【内容拆分规则】',
    // 首条示例路径从清单派生（见 deriveSplitExamples）；派生为空时只保留通用规则
    ...(splitExample ? [splitExample] : []),
    ...(listSurface
      ? [
          '1. 作品产物的路径一律以 `<作品目录>/` 开头；根级只放作品目录、工作空间级 AGENTS.md 与临时文件。',
          `2. 写入前先确认目标作品；没有确定目标时${canListNovels ? '先列书或' : ''}询问用户，不要凭目录名猜测。`,
          '3. 更新已有内容时优先修改既有文件，不要重复新建。',
        ]
      : [
          `${splitExample ? 2 : 1}. 优先使用预设子目录；内容与某个用户自建目录的名称主题匹配时，写入该自建目录。`,
          `${splitExample ? 3 : 2}. 无匹配子目录时新建名称直接体现内容主题的目录或文件。`,
          `${splitExample ? 4 : 3}. 更新已有内容时优先修改既有文件，不要重复新建。`,
        ]),
    // 目录名/扩展名真源 C().dirNames.*（mainText/bodyFileExt/defaultFileExt）与
    // C().outlineFormats.*（图格式扩展名）：函数体内惰性读取，覆盖层改名后指南文案与实际执法口径不漂移。
    // 格式判据按「内容形态」写死，不绑目录：同一个目录里既可能有 .md 也可能有 .mind/.tl。
    listSurface
      ? `4. 文件格式（作品内部相对路径）：小说 ${C().dirNames.mainText}/ 下使用 ${C().dirNames.bodyFileExt}；剧本 ${C().dirNames.screenplay}/${C().dirNames.screenplayBody}/ 下使用 ${C().dirNames.screenplayBodyFileExt}；其余目录默认 ${C().dirNames.defaultFileExt}；内容要拆成分支层级用 ${C().outlineFormats.mind.ext}（思维导图）、要按时间先后记录事件用 ${C().outlineFormats.timeline.ext}（时间轴）、要看清人物之间的关系用 ${C().outlineFormats.characterGraph.ext}（角色关系图）。`
      : projectKind === 'screenplay'
        ? `${splitExample ? 5 : 4}. 文件格式：${C().dirNames.screenplay}/${C().dirNames.screenplayBody}/ 下使用 ${C().dirNames.screenplayBodyFileExt}（由剧本编辑器读写）；其余目录默认 ${C().dirNames.defaultFileExt}；内容要拆成分支层级用 ${C().outlineFormats.mind.ext}（思维导图）、要按时间先后记录事件用 ${C().outlineFormats.timeline.ext}（时间轴）。`
        : `${splitExample ? 5 : 4}. 文件格式：${C().dirNames.mainText}/ 下使用 ${C().dirNames.bodyFileExt}；其余目录默认 ${C().dirNames.defaultFileExt}；内容要拆成分支层级用 ${C().outlineFormats.mind.ext}（思维导图）、要按时间先后记录事件用 ${C().outlineFormats.timeline.ext}（时间轴）、要看清人物之间的关系用 ${C().outlineFormats.characterGraph.ext}（角色关系图，它只是角色卡 front matter 的投影：关系写在角色卡的 relations，${C().outlineFormats.characterGraph.ext} 只记录取景与排除清单）——选哪种看内容形态，不看所在目录；文件名清晰体现内容主题。`,
  ].join('\n')

  return [scopeBlock, guideBlock, existingBlock, rulesBlock].filter(Boolean).join('\n\n')
}

/** 深度优先扫描文件域现有内容：预设目录内文件 + 用户自建目录整体及其中文件（跳过隐藏条目）。
 *  budget.used 全局计数已收集条目（含并行分支暂存于 partial 的部分）：每条写入即计数，
 *  达上限后所有分支在入口停止 IO——病态大目录不会被子树全量扫描；归并无需再截断
 *  （计数已保证总量 ≤ MAX_CUSTOM_FILES） */
async function scanWorkspaceFiles(
  cwd: string,
  prefix: string,
  catalogPaths: Set<string>,
  out: string[],
  depth: number,
  budget: { used: number },
  customDirs: Array<{ path: string; depth: number }>,
): Promise<void> {
  const MAX_CUSTOM_FILES = C().limits.directoryScanMaxFiles
  const MAX_CUSTOM_DIRS = C().limits.directoryScanMaxDirs
  const MAX_SCAN_DEPTH = C().limits.directoryScanMaxDepth
  if (budget.used >= MAX_CUSTOM_FILES && customDirs.length >= MAX_CUSTOM_DIRS) return
  let entries: Dirent[]
  try {
    entries = await readdir(prefix ? join(cwd, ...prefix.split('/')) : cwd, { withFileTypes: true })
  } catch (err) {
    // ENOENT 静默（目录被并发删除/尚未创建是常态）；其余故障留痕，避免现有内容清单缺块无从排查
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      console.warn('[directory-guide] 文件域目录读取失败（跳过该目录）:', prefix || cwd, err)
    }
    return
  }
  if (budget.used < MAX_CUSTOM_FILES) {
    for (const file of visibleNames(entries, 'file')) {
      if (budget.used >= MAX_CUSTOM_FILES) break
      out.push(prefix ? `${prefix}/${file}` : file)
      budget.used++
    }
  }
  const dirs = visibleNames(entries, 'dir')
  const descendable: string[] = []
  for (const name of dirs) {
    const rel = prefix ? `${prefix}/${name}` : name
    // 自建目录清单与现有文件清单共用同一次遍历，但预算各自独立：
    // 文件预算先耗尽时，目录结构指南仍需拿到自建目录（否则文档说「含用户自建目录」却缺失）。
    if (!catalogPaths.has(rel) && customDirs.length < MAX_CUSTOM_DIRS) customDirs.push({ path: rel, depth })
    if (budget.used < MAX_CUSTOM_FILES) {
      // 自建目录整体列出（模型需先知道目录名才能读其中文件）；预设目录已在目录结构指南中，只列其中文件
      if (!catalogPaths.has(rel)) { out.push(`${rel}/`); budget.used++ }
    }
    descendable.push(rel)
  }
  if (depth >= MAX_SCAN_DEPTH || descendable.length === 0) return
  // 同层子目录并行下探，结果按目录序归并（out 顺序与串行版一致）；
  // budget/customDirs 跨分支共享，全局超限后兄弟分支入口即返回，不再产生 readdir IO
  const collected = await Promise.all(descendable.map(async name => {
    if (budget.used >= MAX_CUSTOM_FILES && customDirs.length >= MAX_CUSTOM_DIRS) return []
    const partial: string[] = []
    await scanWorkspaceFiles(cwd, name, catalogPaths, partial, depth + 1, budget, customDirs)
    return partial
  }))
  for (const partial of collected) {
    for (const rel of partial) out.push(rel)
  }
}
