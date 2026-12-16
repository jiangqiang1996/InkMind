// InkMind 技能提供方（@deepseek-ai/dsh-skill 官方 provider 契约的实现）。
//
// 官方技能栈分工：dsh-skill 注册表（合并/校验/按需加载/缓存失效）+ dsh-tool-skill
// （会话目录消息 + skill 加载工具）全部官方；本模块只实现「技能从哪来」
// 这一 provider 扩展点（README：注册表接受任意提供方）。
//
// 按代理可见性在 list(options) 内完成：options.scope 即观察方 agent，经 getAgentIdentity
// 解析 agentId → resolveSkillsForAgent 返回 skill-bindings.json 显式绑定的技能。
// 未绑定技能对该代理彻底不存在——目录不出现、get() 亦查不到，dsh-tool-skill 的 skill
// 工具加载返回「未知或已不可用」，无法绕过。
//
// kebab-case 硬约束（注册表源码 SKILL_NAME 校验，非法名 validateCandidate 抛错连坐整批）：
// 本 provider 在返回前过滤掉非 kebab 名的候选，保护同批合法技能不被一个坏名连坐。
import type { Agent } from '@deepseek-ai/dsh-agent'
import { C } from '../../shared/app-config.js'
import { getAgentIdentity } from '../agent/dsh-tools.js'
import { skillGateDeniedTools } from '../agent/skill-gates.js'
import { isKebabSkillId, resolveSkillDir, resolveSkillsForAgent, type SkillFile } from './skills-manager.js'

/** 官方候选形状（dsh-skill validateCandidate 校验的子集；rank/source/provider 必填） */
export interface InkSkillCandidate {
  name: string
  description: string
  invocation: { modelInvocable: boolean; userInvocable: boolean }
  source: string
  rank: number
  provider: string
}

/** provider list() 的观察选项（dsh-skill 传入；scope=观察方 agent）。
 *  技能路径一律按 identity.agentDir 定位，不消费 cwd——官方注册表已按 cwd 缓存目录 */
interface SkillListOptions {
  scope?: unknown
  signal?: AbortSignal
}


/** 官方注册表控制面（工厂参数捕获）：绑定/安装变更后失效目录缓存 */
let registryControl: { invalidate(): void } | null = null

/** 绑定/安装/卸载变更后的目录失效入口（skills-manager onSkillsChanged 订阅方调用） */
export function invalidateSkillCatalog(): void {
  registryControl?.invalidate()
}

/** 从 options.scope（agent）解析 InkMind 代理身份；无身份（纯模型会话）返回 undefined。
 *  getAgentIdentity 的 WeakMap 键就是官方 Agent 实例，此处按该契约收窄类型（不再用 never
 *  断言掩盖契约：官方若调整 options 组装，编译期即可暴露）。 */
function identityOf(options: SkillListOptions): {
  agentId: string
  agentDir: string
  allowedTools: readonly string[]
  deniedTools: readonly string[]
  skillToolsVisible: boolean
  listSurface: boolean
  projectKind?: import('../../shared/work-kind.js').WorkKind
} | undefined {
  const scope = options.scope
  if (!scope || typeof scope !== 'object') return undefined
  const identity = getAgentIdentity(scope as Agent)
  if (!identity) return undefined
  return {
    agentId: String(identity.agentId),
    agentDir: identity.agentDir,
    allowedTools: identity.allowedTools,
    deniedTools: skillGateDeniedTools(identity),
    skillToolsVisible: identity.skillToolsVisible !== false,
    listSurface: identity.scope.novelId === C().globalAssistant.sessionId,
    ...(identity.projectKind ? { projectKind: identity.projectKind } : {}),
  }
}

/** 技能 → 官方元数据（list 候选与 get 定义共用同一组装，避免两处同步 description 回退与目录常量）。
 *  description 回退顺序：清单/正文声明 → 技能名 → 技能 id；空白描述由调用方裁决。 */
function skillMeta(skill: SkillFile): Omit<InkSkillCandidate, 'rank'> {
  return {
    name: skill.id,
    description: (skill.description || skill.name || skill.id).trim(),
    invocation: { modelInvocable: true, userInvocable: true },
    source: C().dsh.skillCatalog.source,
    provider: C().dsh.skillCatalog.providerName,
  }
}

/** 技能 → 官方候选（过滤非 kebab 名与空描述，避免连坐整批；见模块头注）。
 *  kebab 规则单源 isKebabSkillId（validation.kebabSkillIdPattern）：本过滤侧与安装闸门
 *  各持一份字面正则会在工作空间覆盖层调整规则时漂移（provider 放行、安装拒绝或反之）。 */
function toCandidate(skill: SkillFile): InkSkillCandidate | null {
  if (!isKebabSkillId(skill.id)) return null
  const meta = skillMeta(skill)
  if (!meta.description) return null
  return { ...meta, rank: C().dsh.skillCatalog.rank }
}

/**
 * 技能正文（provider get() 出口）：SKILL.md 正文原样交付。
 * 模型加载技能（`skill` 工具结果）与用户显式调用（/name 手势注入）两条路径经官方
 * renderSkillContent 共用本函数返回的 content，因此模型在两条路径上看到的正文恒等。
 */
function skillInstruction(skill: SkillFile): string {
  return skill.instruction
}

/**
 * 技能提供方工厂（官方 registerProvider(create) 的 create 参数本体）：
 * 捕获 control 供 invalidateSkillCatalog 失效缓存，返回 list/get 提供方对象。
 */
export function createInkMindSkillProvider(control: { invalidate(): void }) {
  registryControl = control
  return {
    name: C().dsh.skillCatalog.providerName,
    async list(options: SkillListOptions): Promise<InkSkillCandidate[]> {
      options.signal?.throwIfAborted()
      const identity = identityOf(options)
      if (!identity) return []
      // 工具面整体隐藏的会话（纯模型/预检/驱动会话）没有技能可加载
      if (!identity.skillToolsVisible) return []
      const skills = await resolveSkillsForAgent(identity.agentDir, identity.agentId, { deniedTools: identity.deniedTools, allowedTools: identity.allowedTools, projectKind: identity.projectKind ?? null })
      const candidates: InkSkillCandidate[] = []
      for (const skill of skills) {
        const candidate = toCandidate(skill)
        if (candidate) candidates.push(candidate)
      }
      return candidates
    },
    async get(candidate: InkSkillCandidate, options: SkillListOptions) {
      options.signal?.throwIfAborted()
      const identity = identityOf(options)
      if (!identity) return undefined
      // get() 同样带 scope 过滤：仅当该技能仍在观察方代理的可用集合内才返回正文，
      // 与 list() 口径一致——未绑定/已解绑/会话 deny 命中依赖工具的技能对该代理不可加载
      if (!identity.skillToolsVisible) return undefined
      const skills = await resolveSkillsForAgent(identity.agentDir, identity.agentId, { deniedTools: identity.deniedTools, allowedTools: identity.allowedTools, projectKind: identity.projectKind ?? null })
      const skill = skills.find(item => item.id === candidate.name)
      if (!skill) return undefined
      // 资源基目录（官方 SkillDefinition.resourceBase directory 形态）：renderSkillContent 据此
      // 告知模型技能绝对基目录，SKILL.md 内 references/ 相对路径按其解析后经 read 工具读取
      // （read 侧对绑定技能目录内资源放行，与绑定单一真源同口径）；单文件形态无目录返回 null，
      // 省略 resourceBase 走官方 provider-managed 提示
      const skillDir = await resolveSkillDir(identity.agentDir, skill.id)
      // 列表页会话（全局助手）的 cwd 是工作空间根，技能正文按小说相对路径书写；
      // 加载时追加一条路径前缀说明（单点补偿，不在每个技能里复制同一句）
      const content = identity.listSurface
        ? `${skillInstruction(skill)}\n\n${C().dsh.skillCatalog.listSurfacePathNote}`
        : skillInstruction(skill)
      return {
        ...skillMeta(skill),
        ...(skillDir ? { resourceBase: { kind: 'directory' as const, path: skillDir } } : {}),
        content,
      }
    },
  }
}

