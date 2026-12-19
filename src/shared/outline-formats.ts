// 大纲三格式（Markdown .md / 思维导图 .mind / 时间轴 .tl）、角色域两格式（角色卡 .md / 角色关系图 .rel）
// 与正文 .txt 的注册表：扩展名即格式唯一真源。本模块纯内存、零 IO、零 DOM；打开路由、目录树图标、
// 新建向导、工作流 glob 四处共用同一张映射表，防止四处漂移。取值真源 constants.outlineFormats
// （工作空间可覆盖），C() 一律在函数内惰性读取（禁止模块顶层消费）。
//
// 格式模型：.mind/.tl 是独立存储格式（JSON），由各自的画布编辑器（markmap / 自研离散槽位画布）
// 与源码编辑器读写，扩展名判定归属本表；语法与校验在 shared/mindmap-format.ts 与
// shared/timeline-format.ts，本模块不含任何解析逻辑。角色域两格式不入 extToKind——
// 角色卡是 .md（格式判定仍归 markdown），关系图 .rel 的判定在 shared/character-graph-format.ts；
// 本模块额外提供「按扩展名反查登记格式」与「骨架格式裁决」两个纯函数，供新建向导与
// 初始内容落盘共用（手写后缀时以手写格式为准）。
import { C } from './app-config.js'
import { fileExtension } from './file-name.js'
import type { CharacterFileFormatKind, OutlineFormatKind, OutlineFormatSpec, ScriptFileFormatKind } from './app-constants.js'

/** 扩展名 → 格式种类的反查表（键为 constants 里的 ext，惰性构建，不在模块顶层读常量） */
function extToKind(): Record<string, OutlineFormatKind> {
  const f = C().outlineFormats
  return {
    [f.markdown.ext]: 'markdown',
    [f.mind.ext]: 'mind',
    [f.timeline.ext]: 'timeline',
  }
}

/** 大纲文件扩展名（含点，小写）→ 格式种类；未登记扩展名一律 markdown（纯文本是唯一兜底，无 unknownFormat） */
export function outlineFormatOf(fileName: string): OutlineFormatKind {
  return extToKind()[fileExtension(fileName)] ?? 'markdown'
}

/** 是否为图编辑器格式（思维导图/时间轴）：决定打开路由与树图标。
 *  显式判定 mind/timeline——text（正文 .txt）也在格式注册表里，不得被当成图格式 */
export function isOutlineGraphFormat(fileName: string): boolean {
  const kind = outlineFormatOf(fileName)
  return kind === 'mind' || kind === 'timeline'
}

/** 三种大纲格式的扩展名列表（含点，小写）：目录树/工作流 glob/图标四处共用同一映射表 */
export function outlineExtensions(): readonly string[] {
  const f = C().outlineFormats
  return [f.markdown.ext, f.mind.ext, f.timeline.ext]
}

/** 新建文件的格式快捷项种类：大纲三格式 + 角色域两格式 + 正文纯文本（text）；
 *  选择只是补齐后缀的快捷方式，用户也可不选、直接输入完整后缀创建文件 */
export type FileFormatKind = OutlineFormatKind | CharacterFileFormatKind | ScriptFileFormatKind | 'text'

/** 全部登记格式的扩展名 → 种类映射（惰性构建）。
 *  角色卡与 Markdown 同为 .md，二者靠「所选格式」区分，故此表只登记 .md → markdown；
 *  角色卡骨架由 skeletonKindFor 命中所选格式时给出。 */
function registeredKindByExt(): Record<string, FileFormatKind> {
  const f = C().outlineFormats
  return {
    [f.markdown.ext]: 'markdown',
    [f.mind.ext]: 'mind',
    [f.timeline.ext]: 'timeline',
    [f.characterGraph.ext]: 'characterGraph',
    [f.text.ext]: 'text',
    [f.screenplay.ext]: 'screenplay',
  }
}

/** 文件名末段扩展名 → 登记格式种类；未登记扩展名返回 null。
 *  与 outlineFormatOf 的差别：后者对未知扩展名兜底 markdown（供打开路由用），本函数只回答
 *  「这个后缀是不是产品登记过的格式」——新建向导据此决定要不要给初始内容。 */
export function fileFormatKindOf(fileName: string): FileFormatKind | null {
  const ext = fileExtension(fileName)
  if (!ext) return null
  return registeredKindByExt()[ext] ?? null
}

/** 新建向导的格式候选项（kind + 展示名 + 一句话用途 + 扩展名） */
export interface OutlineFormatOption {
  kind: FileFormatKind
  label: string
  description: string
  ext: string
}

/** 大纲域判定：路径落在 总纲/卷纲/章纲/集纲（含其子目录）时返回 true。
 *  「新建」的格式推荐按目录分档时用（该域额外推荐时间轴）；思维导图是全域通用项，不受此判定约束。 */
export function isOutlineFormatDir(relPath: string): boolean {
  const dirs = C().dirNames
  const first = relPath.replace(/\\/g, '/').split('/').find(segment => segment !== '' && segment !== '.')
  if (!first) return false
  return first === dirs.mainOutline || first === dirs.volumeOutline || first === dirs.chapterOutline
    || first === dirs.screenplayOutline
}

/** 剧本顶层内容目录判定：集纲/正文/伏笔（顶层与小说同构，没有 剧本/ 一层） */
export function isScreenplayDir(relPath: string): boolean {
  const dirs = C().dirNames
  const first = relPath.replace(/\\/g, '/').split('/').find(segment => segment !== '' && segment !== '.')
  return first === dirs.screenplayOutline || first === dirs.screenplayBody || first === dirs.foreshadow
}

/** 剧本正文域判定：路径落在顶层 正文（含其子目录）时返回 true（与小说同名；调用方按项目类型区分格式） */
export function isScreenplayBodyDir(relPath: string): boolean {
  const dirNames = C().dirNames
  const segments = relPath.replace(/\\/g, '/').split('/').filter(segment => segment !== '' && segment !== '.')
  return segments[0] === dirNames.screenplayBody
}

/** 角色设计域判定：路径落在 设计/角色设计（含其子目录）时返回 true。
 *  角色卡/角色关系图的推荐格式只在此域出现（与大纲域并列的第二个格式域）。 */
export function isCharacterDesignDir(relPath: string): boolean {
  const dirs = C().dirNames
  const segments = relPath.replace(/\\/g, '/').split('/').filter(segment => segment !== '' && segment !== '.')
  return segments[0] === dirs.design && segments[1] === dirs.characterDesign
}

/** 新建文件的目录推荐格式（推荐项按「内容形态」给，不按目录锁死）：
 *  - 正文/ → 纯文本 .txt（章节正文只走这一种）
 *  - 设计/角色设计（含子目录）→ 角色卡 .md / 思维导图 .mind / 角色关系图 .rel
 *  - 总纲/卷纲/章纲（含子目录）→ Markdown .md / 思维导图 .mind / 时间轴 .tl
 *  - 其余目录（含根/空白）→ Markdown .md / 思维导图 .mind
 *  选择只是补后缀的快捷方式：名字已带已知扩展名时以输入为准（用户可手写任意后缀创建）。 */
export function outlineFormatOptions(parentPath: string, projectKind?: 'novel' | 'screenplay' | null): OutlineFormatOption[] | null {
  const dirs = C().dirNames
  const first = parentPath.replace(/\\/g, '/').split('/').find(segment => segment !== '' && segment !== '.')
  const f = C().outlineFormats
  const optionOf = (kind: FileFormatKind): OutlineFormatOption => ({
    kind,
    label: f[kind].label,
    description: f[kind].description,
    ext: f[kind].ext,
  })
  if (isCharacterDesignDir(parentPath)) {
    return [optionOf('characterCard'), optionOf('mind'), optionOf('characterGraph')]
  }
  if (projectKind === 'screenplay') {
    // 剧本项目顶层 正文/ 用 .script；总纲/集纲/其它目录默认 md/mind/tl（看内容形态选用）
    if (first === dirs.screenplayBody) return [optionOf('screenplay')]
    if (isOutlineFormatDir(parentPath)) return [optionOf('markdown'), optionOf('mind'), optionOf('timeline')]
    return [optionOf('markdown'), optionOf('mind')]
  }
  if (first === dirs.mainText) return [optionOf('text')]
  if (isOutlineFormatDir(parentPath)) {
    return [optionOf('markdown'), optionOf('mind'), optionOf('timeline')]
  }
  return [optionOf('markdown'), optionOf('mind')]
}

/** 指定格式的出厂规格（真源 constants.outlineFormats） */
export function outlineFormatSpec(kind: FileFormatKind): OutlineFormatSpec {
  return C().outlineFormats[kind]
}

/** 初始骨架的格式裁决：按最终文件名的扩展名走——用户手动指定后缀时以手写格式为准
 *  （在正文里写 .tl 就得到一份可用的时间轴文件，而不是空壳）；
 *  所选格式的扩展名与最终名一致时以所选格式为准——角色设计域的 .md 是「角色卡」，
 *  其它域的 .md 是普通 Markdown 文档，二者初始内容不同。 */
export function skeletonKindFor(fileName: string, selectedKind?: FileFormatKind): FileFormatKind | null {
  const ext = fileExtension(fileName)
  if (!ext) return null
  if (selectedKind) {
    const spec = outlineFormatSpec(selectedKind)
    if (spec.ext.toLowerCase() === ext) return selectedKind
  }
  return fileFormatKindOf(fileName)
}

/** 指定格式的初始骨架（新建文件落盘内容）。
 *  name 提供时按格式语义写入：思维导图设置根节点 title，角色卡填 id/name 的 YAML 双引号值；
 *  其它格式保持骨架原样。不再使用任何 `{{name}}` 占位符。 */
export function outlineSkeleton(kind: FileFormatKind, name?: string): string {
  const skeleton = C().outlineFormats[kind].skeleton
  if (name === undefined) return skeleton
  if (kind === 'mind') {
    try {
      const parsed = JSON.parse(skeleton) as { title?: string }
      parsed.title = name
      return `${JSON.stringify(parsed, null, 2)}\n`
    } catch {
      return skeleton
    }
  }
  if (kind === 'characterCard') {
    // JSON.stringify 的转义序列是合法 YAML 双引号标量内容：引号、反斜杠、换行与控制字符
    // 全部转义，避免名字里的换行注入额外 YAML 行；函数形式替换防止 `$&` 等替换模式被二次解释。
    const escaped = JSON.stringify(name).slice(1, -1)
    return skeleton
      .replace('id: ""', () => `id: "${escaped}"`)
      .replace('name: ""', () => `name: "${escaped}"`)
  }
  return skeleton
}
