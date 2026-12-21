// 15-skills 技能与工具权限类型
import type { AgentId, AgentScope } from './agent.js'

/** 技能脚本的参数路径声明：只约束明确标为路径的参数，普通命令行标量原样透传。
 *  indices 为零基 argv 下标；positionals 表示所有位置参数均为路径；pathOptions/scalarOptions
 *  分别声明选项后的值是路径/普通标量；readPathOptions 是只读路径选项（不是写入目标）。 */
export interface SkillScriptPathSpec {
  indices?: number[]
  positionals?: boolean
  pathOptions?: string[]
  readPathOptions?: string[]
  scalarOptions?: string[]
  /** 选项值的数量；未列出的选项默认 1 个。 */
  pathOptionArity?: Record<string, number>
  readPathOptionArity?: Record<string, number>
  scalarOptionArity?: Record<string, number>
  /** 按首个 argv 命令选择子声明；未列命令保持普通参数语义。 */
  commands?: Record<string, SkillScriptPathSpec>
}

/** skill.json 中的脚本声明：path 为技能包内相对脚本路径，pathArgs 可选。 */
export interface SkillScriptDeclaration {
  path: string
  pathArgs?: SkillScriptPathSpec | number[]
}

/** 技能停用态：on=启用；off=用户显式关停（落盘） */
export type SkillDisabledState = 'on' | 'off'

/** 技能元数据（真源 SKILL.md frontmatter，skill.json 清单存在时优先；id 兜底目录名/文件名） */
export interface SkillManifest {
  id: string
  name: string
  description: string
  version?: string
  author?: string
  /** 启用态（SKILL_LIST 响应带出；单一事实源=disabledState，启用=非 off） */
  disabledState?: SkillDisabledState
  /** 技能包声明的可执行脚本；声明存在时只允许清单内脚本。 */
  scripts?: SkillScriptDeclaration[]
  /** 脚本参数映射入口；运行时会与 scripts 合并。 */
  scriptArgs?: Record<string, SkillScriptPathSpec | number[]>
  /** pathArgs/pathArguments 是脚本参数映射的等价字段名。 */
  pathArgs?: Record<string, SkillScriptPathSpec | number[]>
  pathArguments?: Record<string, SkillScriptPathSpec | number[]>
  pathParameters?: Record<string, SkillScriptPathSpec | number[]>
  /** 技能正文引用的宿主工具名（非空时构成「工具依赖闸门」：任一工具未授权给代理，整个技能
   *  对该代理不可见——授权了技能就等于该技能的每条指引都可用，不出现「看得到、用不了」） */
  tools?: string[]
  /** 适用领域：common（通用，所有界面可用）/ novel / screenplay / global（仅列表页），按领域隔离 */
  projectKind?: import('../work-kind.js').SkillDomain
  /** 技能来源：workspace=小说工作空间 .inkmind/skills（含出厂种子技能，与用户自装技能同权）。
   *  历史全局层（~/.inkmind/skills）已随路径统一并入工作空间，不再存在 global 来源；
   *  生产侧 skills-manager 的类型同为 'workspace' 单变体。 */
  source?: 'workspace'
}

/** 技能来源取值域单一真源（生产侧 skills-manager 复用，避免两处单变体声明各自维护） */
export type SkillSource = NonNullable<SkillManifest['source']>

/** 代理 → 显式启用技能 ID 列表；general 与其他内置代理统一消费该映射 */
type SkillBindingsMap = Record<string, string[]>

export interface SkillListResponse {
  skills: SkillManifest[]
  bindings: SkillBindingsMap
  /** 停用清单（用户显式关停的技能 id；general 走全集豁免不出现在 bindings 里） */
  disabled: string[]
}

export interface SkillInstallResponse {
  installed: SkillManifest[]
  skipped: Array<{ name: string; reason: string }>
  /** 技能已安装成功，但旧包备份/跨形态残留清理失败（需留痕告知，不能计为未安装） */
  warnings: Array<{ name: string; reason: string }>
}

export interface SkillBindingsSaveRequest {
  bindings: SkillBindingsMap
}

/** 代理作用域矩阵行：代理 → 可用域（list=列表页 / novel=小说工作台 / both） */
export interface ScopeMatrixRow {
  agentId: AgentId
  agentName: string
  scope: AgentScope
}

export interface ScopeMatrixResponse {
  rows: ScopeMatrixRow[]
}

// ── 技能目录树（设置页左栏；SKILL_TREE 通道）──

/** 树节点：skill=技能包根（可展开）；dir=目录；file=文件（只读编辑器只读 text 节点） */
export interface SkillTreeNode {
  /** 节点键（渲染层树控件用；技能内唯一：`技能id` 或 `技能id/相对路径`） */
  key: string
  /** 展示名（末段） */
  label: string
  kind: 'skill' | 'dir' | 'file'
  /** 相对技能包根的路径（posix 形态；file 节点供读取用） */
  path: string
  /** 字节数（仅 file） */
  size?: number
  /** 是否文本文件（仅 file；非文本不提供读取） */
  text?: boolean
  children?: SkillTreeNode[]
  /** 技能清单摘要（仅 skill 根节点；供树上直接展示启用态） */
  skill?: SkillManifest
}

/** 技能目录树快照（truncated=true 表示触达条目上限，部分深层内容未展开） */
export interface SkillTreeResponse {
  skills: SkillTreeNode[]
  truncated: boolean
}
