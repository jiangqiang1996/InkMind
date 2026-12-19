// IPC 参数校验共享工具：统一严格实现（长度上限、\0 拒绝、安全 ID、相对路径）。
// editor/pipeline/status/agent/workspace/settings 等处理器复用 requireRecord/requireString/requireSafeId
// （settings.ts 经 errorFactory 注入 EAGENT_CONFIG 错误码，其余缺省 new Error）。
// requireRelativePath 为 status/editor/agent 三处相对路径校验的单一来源：
// 历史三份近似实现的规则漂移（'.' 段、':' 段、结尾斜杠、纯空白段）经 RelativePathRules 参数化。
import { C, compiledRegex } from '../../shared/app-config.js'
import { PREFERENCE_LEVELS } from '../../shared/reasoning-efforts.js'
import type { PendingDelivery } from '../../shared/types/index.js'
import { agentIds } from '../../shared/types/agent.js'

/** 校验普通对象参数（拒绝 null、数组与非对象） */
export function requireRecord(value: unknown, message: string, errorFactory: (msg: string) => Error = msg => new Error(msg)): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw errorFactory(message)
  return value as Record<string, unknown>
}

/** 校验非空字符串：拒绝空白串、超长（默认 255）与内嵌 \0（settings.ts 经 errorFactory 注入 EAGENT_CONFIG） */
export function requireString(value: unknown, message: string, maxLength = C().validation.requireStringDefaultMaxLength, errorFactory: (msg: string) => Error = msg => new Error(msg)): string {
  if (typeof value !== 'string' || !value.trim() || value.length > maxLength || value.includes('\0')) throw errorFactory(message)
  return value.trim()
}

/** 校验字面文本查询串（搜索/替换的 query）：与 requireString 的差异——按字面匹配语义
 *  不得 trim（" foo " 是合法短语）、纯空白串合法（查找连续空格/制表符是常见编辑需求）；
 *  仅拒绝空串、超长与内嵌 \0 */
export function requireLiteralString(value: unknown, message: string, maxLength: number): string {
  if (typeof value !== 'string' || !value || value.length > maxLength || value.includes('\0')) throw new Error(message)
  return value
}

/** 校验非空字符串数组（批量入参）：空数组与超量一律拒绝——空数组恒为调用方契约违约
 *  （批量销毁/批量选择必须给出至少一项），逐项走 requireString 同款 trim/长度/\0 口径 */
export function requireStringArray(value: unknown, message: string, maxLength: number, maxItems: number): string[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > maxItems) throw new Error(message)
  return value.map(item => requireString(item, message, maxLength))
}

/** 安全 ID 形态（仅字母数字与 -_；与流水线/运行/模板 ID 同款）：真源 validation.safeIdPattern，
 *  惰性编译（禁止模块顶层 new RegExp/C()）；pipeline-store/template-store 共用本单一来源 */
export function safeIdPattern(): RegExp {
  return compiledRegex(C().validation.safeIdPattern)
}

/** 校验安全标识符（ID 类参数），杜绝路径分隔符与遍历符 */
export function requireSafeId(value: unknown, message: string): string {
  const id = requireString(value, message)
  if (!safeIdPattern().test(id)) throw new Error(message)
  return id
}

/** 流水线单元键专用校验（形态真源 shared/pipeline/plan.unitKeyOf：作用域标签与任务 id 以 `::`
 *  连接、中文原样保留）。不得复用 requireSafeId——ASCII 安全 ID 口径会把全部真实单元键挡掉；
 *  落盘侧 readUnitShard 另有 safeSegment 折名防遍历，这里拒路径分隔符与上溯段是入口第二道。 */
export function requireUnitKey(value: unknown, message: string): string {
  const key = requireString(value, message, C().pipeline.unitKeyMaxLength)
  if (/[\\/]/.test(key)) throw new Error(message)
  if (key.split('::').some(segment => segment === '..' || segment === '.')) throw new Error(message)
  return key
}

/** 相对路径校验的调用点差异（三处历史实现的规则漂移全部参数化，缺省为最常用口径） */
interface RelativePathRules {
  /** '.' 段是否合法（editor：'.' 单独作为目录根）；缺省拒绝（status/agent 口径） */
  allowDot?: boolean
  /** 是否拒绝段内冒号（NTFS 备用数据流 'a.txt:stream'）；缺省放行（status 现行为），editor/agent 传 true */
  rejectColon?: boolean
  /** 按段校验前是否去除结尾斜杠（editor 'dest/' 目录惯例）；
   *  缺省不去除——结尾斜杠按空段拒绝（status/agent 口径） */
  stripTrailingSlash?: boolean
  /** 是否拒绝纯空白段（如 'a/ /b'）；缺省放行（editor/agent 现行为），status 传 true */
  rejectBlankSegments?: boolean
}

/**
 * 工作空间相对路径统一校验（status/editor/agent 三处 IPC 共享实现，规则差异经 RelativePathRules 参数化）。
 * 共同口径：requireString（非空、上限 validation.relativePathMaxLength、拒 \0）→ 反斜杠归一为 '/' →
 * 拒绝盘符路径（'C:…'）与绝对路径（'/' 开头）→ 按段拒绝空段与 '..' 遍历段。
 * 返回值恒为规范形（折叠 '.' 段与结尾斜杠：'./a.md'→'a.md'、'dest/'→'dest'，根归一为 '.'）。
 */
export function requireRelativePath(value: unknown, message: string, rules: RelativePathRules = {}): string {
  const path = requireString(value, message, C().validation.relativePathMaxLength).replace(/\\/g, '/')
  const stripped = rules.stripTrailingSlash ? path.replace(/\/+$/, '') : path
  if (!stripped) throw new Error(message)
  if (/^[A-Za-z]:/.test(path) || path.startsWith('/')) throw new Error(message)
  const segments = stripped.split('/')
  const invalid = segments.some(segment => {
    if (!segment || segment === '..') return true
    if (segment === '.' && !rules.allowDot) return true
    if (rules.rejectColon === true && segment.includes(':')) return true
    const blank = !segment.trim()
    if (rules.rejectBlankSegments === true && blank) return true
    // Win32 CreateFileW 会剥掉段尾空格/点：'正文 /第1章.txt' 与锁定的 '正文/第1章.txt'
    // 落到同一物理文件却算出不同锁键/版本路径，必须在入口统一拒绝（与 isSafeRelativePath 同口径）。
    // 例外：allowDot 的 '.' 目录根与缺省放行的纯空白段（由上层 rejectBlankSegments 决定）不属于可利用的尾随点。
    if (!blank && /[ .]$/.test(segment) && !(segment === '.' && rules.allowDot)) return true
    return false
  })
  if (invalid) throw new Error(message)
  // 返回规范形（折叠 '.' 段与结尾斜杠）：下游版本仓库/锁键直接消费返回值即可命中同一路径口径
  const canonical = segments.filter(segment => segment !== '.').join('/')
  return canonical || '.'
}

/** 可选会话临时思考档位（档位偏好词表 id / 'auto'，见 @shared/reasoning-efforts PREFERENCE_LEVELS）：
 *  取值域封闭，非法值入口即拒（装配侧的钳制只兜目录漂移，不覆盖渲染层/手工传入的非法输入） */
export function optionalThinkingLevel(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined
  const text = requireString(value, '思考档位参数无效', C().validation.thinkingLevelMaxLength)
  if (text !== 'auto' && !(PREFERENCE_LEVELS as readonly string[]).includes(text)) throw new Error('思考档位参数无效')
  return text
}

/** 可选临时模型引用（'provider:model' 完整引用）：agent.ts 与 global-assistant.ts 共用的单一实现。
 *  类型/长度/冒号形态在入口校验，空段等细形态由 dsh-runtime parseModelRef 单一来源裁决（绑定文件条目同口径） */
export function optionalModelRef(value: unknown): string | undefined {
  if (value === undefined) return undefined
  const text = requireString(value, '临时模型参数无效', C().validation.sessionIdMaxLength)
  if (!text.includes(':')) throw new Error('临时模型参数无效')
  return text
}

/** 可选投递方式（运行中发送的插话/排队）：agent.ts 与 global-assistant.ts 共用的单一实现；
 *  steer=插话（缺省），queue=排队，其余值入口即拒 */
export function optionalPendingDelivery(value: unknown): PendingDelivery | undefined {
  if (value === undefined) return undefined
  if (value !== 'steer' && value !== 'queue' && value !== 'after') throw new Error('投递方式无效')
  return value
}

/** 跨代理上下文接力（切换代理后首轮携带的上轮对话文字稿）：agent.ts 与 global-assistant.ts
 *  共用的单一实现。fromAgentId 须是合法代理 id，text 有界（limits.agentHandoffMaxChars）——
 *  文字稿的截断在渲染层完成，这里是入口侧的最后一道闸。
 *
 *  fromAgentId 的取值域 = 内置 labels 键集 ∪ 自定义代理 id 形态（与 pipeline/definition-store
 *  的代理格式校验同口径）：交接块只用于给模型看的文字稿里标注「上一身份」
 *  （session-manager.buildHandoffBlock 对未知名回退原文），不构成授权/寻址面。
 *  只认内置词表会让「从自定义代理切走」后的第一条消息必被拒——渲染层正是以切换前的
 *  currentAgent.agentId（可能是自定义代理）组装 handoff。 */
export function optionalHandoff(value: unknown): { fromAgentId: string; text: string } | undefined {
  if (value === undefined) return undefined
  const input = requireRecord(value, '上下文交接参数无效')
  const fromAgentId = requireString(input.fromAgentId, '上下文交接代理无效', C().validation.agentIdMaxLength)
  if (!agentIds().has(fromAgentId) && !compiledRegex(C().customAgent.idPattern).test(fromAgentId)) throw new Error('上下文交接代理无效')
  const text = requireString(input.text, '上下文交接内容无效', C().limits.agentHandoffMaxChars)
  return { fromAgentId, text }
}
