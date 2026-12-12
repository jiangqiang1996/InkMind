// 全局查找/替换类型（02-editor 扩展：在工作空间中查找/替换）
// 作用域单一事实源：主进程当场 readTree 展平（左侧树不可见文件结构上不可达），
// 渲染端仅传查询条件与勾选结果，永不传文件清单。

/** 匹配选项（查找与替换共用） */
export interface SearchMatchOptions {
  /** 正则模式：全文档匹配（flags 含 g/m/u），支持跨行命中 */
  regex?: boolean
  caseSensitive?: boolean
  /** 整词匹配：以 (?<![\p{L}\p{N}_])…(?![\p{L}\p{N}_]) 环视实现（\b 对中文失效） */
  wholeWord?: boolean
}

/** File mask（IDEA 同款）：逗号分隔；无 '!' 前缀为 include glob，有则 exclude（优先）；
 *  glob 仅支持 * 与 ?，'*' 跨 '/'，'?' 不跨 '/'；对树内 POSIX 相对路径匹配；
 *  include/exclude 项含 '/' 时按全路径 glob 匹配，否则按文件名匹配 */
export interface SearchInFilesInput extends SearchMatchOptions {
  query: string
  mask?: string
  mode: 'find' | 'replace'
  /** mode='replace' 时必填：替换串，支持 $1/$& 反向引用 */
  replacement?: string
}

/** 命中预览三段（渲染端以 <mark> 高亮 match 段；换行符已渲染为 ⏎） */
interface SearchMatchPreview {
  before: string
  match: string
  after: string
}

/** 搜索读取结果的稳定版本：mtime/size 描述磁盘修订，contentHash 用于替换前内容级复核。 */
export interface SearchFileRevision {
  mtimeMs: number
  size: number
  contentHash: string
}

/** 单条命中：from/to 为文件内字符偏移（预览/跳转定位的唯一真值），line/endLine 为 1 基行号 */
export interface SearchMatch {
  /** 文件内命中序号（excludes 以此为键；同一搜索/替换调用内正则重跑序号稳定） */
  index: number
  from: number
  to: number
  line: number
  column: number
  endLine: number
  preview: SearchMatchPreview
  /** replace 模式下该命中的替换结果预览；无法可靠计算时为 null */
  replacedPreview?: string | null
}

export interface SearchFileResult {
  path: string
  /** 锁定文件（StatusStore）：查找结果展示（🔒 + 禁勾），替换禁选 */
  locked: boolean
  matchCount: number
  matches: SearchMatch[]
  /** 本次实际读取内容的版本快照；替换请求必须原样回传 */
  revision: SearchFileRevision
}

export interface SearchInFilesResult {
  files: SearchFileResult[]
  /** 命中/文件预算耗尽，或扫描期间存在跳过项时为 true；结果始终按作用域顺序返回 */
  truncated: boolean
  totalMatches: number
  totalFiles: number
  /** 超过单文件大小上限被跳过的文件路径 */
  skippedOversize: string[]
  /** 读取期间消失、权限或 IO 故障导致的跳过项；详细原因同步写入主进程日志 */
  skippedErrors?: Array<{ path: string; reason: string }>
}

/** 逐命中排除（IDEA Exclude）：以搜索结果的 (path, index) 为键 */
export interface ReplaceExclude {
  path: string
  index: number
}

export interface ReplaceInFilesInput extends SearchMatchOptions {
  query: string
  mask?: string
  replacement: string
  /** 勾选的文件路径（UI 勾选结果；主进程与当前作用域求交集，交集外静默 skipped） */
  paths: string[]
  excludes?: ReplaceExclude[]
  /** 每文件展示命中数上限（渲染端按搜索结果 matchCount 下发）：替换范围 = 展示范围，
   *  全局预算截断的文件只替换用户可见（且未排除）的命中，超出部分保留原样 */
  visibleLimits?: Array<{ path: string; limit: number }>
  /** 搜索结果的版本快照。缺项或漂移文件均拒绝替换，须重新搜索后提交。 */
  revisions?: Array<{ path: string; revision: SearchFileRevision }>
}

export interface ReplaceFileResult {
  path: string
  status: 'replaced' | 'skipped'
  /** status='replaced' 时的替换处数 */
  replacements?: number
  /** status='replaced' 且该文件（未排除）命中数超出替换范围（替换范围 = 展示范围，即
   *  min(C().search.maxTotalMatches, 渲染端 visibleLimits)）时为 true：超出部分保留原样
   *  （渲染端据此提示缩小范围再替换） */
  truncated?: boolean
  /** status='skipped' 时的中文原因：锁定/已不存在/读取失败/写入失败/不在作用域/无命中 */
  reason?: string
  /** status='replaced' 时返回替换后全文：渲染端直接写回已打开标签，不二次读盘。
   *  写后复核失败/写后被抢占的 replaced 不带此字段（磁盘内容已非本次替换结果） */
  newContent?: string
  /** 本次读取或写后确认的文件版本；漂移跳过时返回观察到的版本供界面提示重新搜索。
   *  写后复核读取失败的 replaced 不带此字段（读不回版本） */
  revision?: SearchFileRevision
}

export interface ReplaceInFilesResult {
  results: ReplaceFileResult[]
}
