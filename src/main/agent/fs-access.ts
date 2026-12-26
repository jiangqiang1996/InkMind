// 文件访问执法（单一真源）：读范围解析、写执法链、正文改道与直写内容装配。
//
// 三方共用：
// 1. 官方 @deepseek-ai/dsh-tool-fs 的 read/write/edit 工具——经 InkMindFileSystem 提供方
//    （agent/inkmind-fs.ts）在 fs 契约的方法内执法；
// 2. 自定义工具（count_words / inspect_body / 章节事务动词 / generate_image / rename）直接调用；
// 3. dsh-tools 的 guard 与错误协议层。
//
// 语义与迁移前逐字一致：读三段顺序（绑定技能包资源 → 本轮 grant → cwd 围栏 + .inkmind 黑名单）、
// 写执法链（浮窗目标锁定 → .inkmind 黑名单 → 文件锁）、正文改道与改写会话例外、选区装配。
// 违规以结构化原因返回（code + 中文 message + details），由调用方决定序列化为模型可见 JSON
// （dsh-tools errorText）还是宿主异常（InkMindFileSystem 的 FsError）。
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import type { AgentError } from '../../shared/types/agent.js'
import { INKMIND_DIR } from '../../shared/protocol.js'
import { C } from '../../shared/app-config.js'
import { isBodyPath } from '../../shared/body-format.js'
import { isScriptPath } from '../../shared/script-format.js'
import { normalizePathForCompare } from '../../shared/rel-path.js'
import { spliceSelection } from '../../shared/content-splice.js'
import { pathIsWithin, toNativePosix as toPosix, validatePath, canonicalRealPath } from '../fs/path-fence.js'
import { isInkmindPathSegment } from '../fs/workspace-path-guard.js'
import { StatusStore } from '../fs/status-store.js'
import { resolveSkillDir, resolveSkillsForAgent } from '../skills/skills-manager.js'
import { writeLog } from '../logger.js'
import type { GrantReadTarget } from './task-read-grant.js'
import type { AgentIdentity } from './dsh-tools.js'
import { skillGateDeniedTools } from './skill-gates.js'
import { resolveNovelTarget } from './novel-path.js'
import { describeError } from '../../shared/error-text.js'

/** 模型可见的访问违规（结构化：调用方按需序列化，或取 message 直接抛宿主异常） */
interface AccessViolation {
  code: AgentError['code']
  message: string
  details?: AgentError['details']
}

/** .inkmind 配置目录段判定（write 执法与 generate_image 的 output_dir 校验共用单一口径）：
 *  委托 main/fs/workspace-path-guard 的 isInkmindPathSegment（配置目录名归一的单一真源）——
 *  Windows/macOS 都按「大小写不敏感 + Win32 尾随点/空格剥离」归一。 */
export function isConfigPath(relPath: string): boolean {
  return relPath.split('/').some(isInkmindPathSegment)
}

/**
 * 绑定技能包资源定位：目标（工作空间相对或绝对路径）落在本代理绑定技能目录内时
 * 返回其绝对路径，否则 null。官方 skill 工具经 resourceBase 提示引导模型按技能基目录
 * 读取包内引用文件（references/ 词库等）；技能包位于 .inkmind 配置目录内，不经
 * 按技能绑定单一真源放行（与 run_skill_script 门控同口径）：
 * 未绑定技能的资源仍不可读。realpath 包含性防技能目录内符号链接逃逸；写路径不受
 * 本函数影响（写执法的 .inkmind 黑名单先行拒绝）。
 */
export async function locateBoundSkillResource(identity: AgentIdentity, rawPath: string): Promise<string | null> {
  if (typeof rawPath !== 'string' || !rawPath.trim() || rawPath.includes('\0')) return null
  const abs = resolve(identity.cwd, rawPath)
  const skillsRoot = join(identity.agentDir, C().paths.skillsDir)
  // 词法早筛：不在技能根之下直接返回，常规工作空间读取零额外 IO。
  // Windows 的 8.3 短名（ADMINI~1）与长名、卷大小写差异会让纯词法比较失配——
  // 技能 resourceBase 来自主进程绝对路径，模型原样回传时 cwd 可能是另一种拼写，
  // 只做词法比较会把「绑定技能包内的合法资源」误判成工作空间外。故再比一轮 realpath。
  const realOrSelf = (value: string): string => {
    try { return canonicalRealPath(value) } catch { return value }
  }
  const targetSpellings = [abs, realOrSelf(abs)]
  const rootSpellings = [skillsRoot, realOrSelf(skillsRoot)]
  const insideSkillsRoot = rootSpellings.some(root =>
    targetSpellings.some(target => pathIsWithin(root, target)),
  )
  if (!insideSkillsRoot) return null
  const bound = await resolveSkillsForAgent(identity.agentDir, identity.agentId, { deniedTools: skillGateDeniedTools(identity), allowedTools: identity.allowedTools, projectKind: identity.projectKind ?? null })
  for (const skill of bound) {
    const dir = await resolveSkillDir(identity.agentDir, skill.id)
    if (!dir) continue
    let realDir = dir
    try { realDir = canonicalRealPath(dir) } catch { continue }
    let realTarget = abs
    try { realTarget = canonicalRealPath(abs) } catch { /* 目标不存在：保留词法路径，交后续 stat 报文件不存在 */ }
    if (pathIsWithin(realDir, realTarget)) return realTarget
  }
  return null
}

/** 读目标解析结果：围栏内的绝对路径 + 展示用相对路径 + 本轮授权命中时的 grant 句柄 */
export interface ReadableTarget {
  absPath: string
  normalizedRel: string
  grantTarget: GrantReadTarget | null
  /** 命中绑定技能包内的资源（非 null 时整包可读，清单与内容都不再逐条复核围栏） */
  skillResource: string | null
}

/** 读目标解析失败的模型可见错误（结构化：调用方按需序列化，或逐条目取 message 回填） */
export interface ReadableTargetFailure {
  code: AgentError['code']
  message: string
  details?: AgentError['details']
}

/**
 * 读范围解析（官方 read 提供方与 count_words / inspect_body 工具共用单一执法），三段顺序不可换：
 * 1. 绑定技能包资源先行定位（技能基目录在 .inkmind 下、绝对路径形态不经 validatePath 的
 *    工作空间相对口径，见 locateBoundSkillResource）；命中即放行，不再走读授权与黑名单——
 *    技能包不经 read 的围栏授权，未绑定技能的资源仍定位不到。
 * 2. 本轮 grant 优先（用户本轮显式选择的外部文件/目录），否则 validatePath 走 cwd 围栏
 *    （围栏违规抛 WorkspaceBoundaryError，由调用方归一为各自语境的文案）。
 * 3. `.inkmind` 配置目录对任何代理都不可读：围栏分支按 validatePath 的 canonicalRel 判定，
 *    grant 分支按 GrantReadTarget 的 realPath 判定（绕不过大小写变体与符号链接）。
 *    技能包资源分支例外——.inkmind/skills 下的技能资源由绑定单一真源放行（见上）。
 */
export async function resolveReadableTarget(
  identity: AgentIdentity,
  rawPath: string,
  tool: 'read' | 'count_words' | 'inspect_body' | 'script',
): Promise<ReadableTarget | { error: ReadableTargetFailure }> {
  const skillResource = await locateBoundSkillResource(identity, rawPath)
  if (skillResource !== null) {
    return { absPath: skillResource, normalizedRel: toPosix(skillResource), grantTarget: null, skillResource }
  }
  let grantTarget: GrantReadTarget | null = null
  if (identity.readGrant) {
    try {
      grantTarget = await identity.readGrant.resolvePath(identity.cwd, rawPath)
    } catch (error) {
      return { error: { code: 'EAGENT_PATH', message: `临时读取授权失效: ${errorMessageOf(error)}`, details: { tool } } }
    }
  }
  if (grantTarget !== null) {
    // grant 是本轮临时授权，只放开用户显式选择的那批路径；它不解除 .inkmind 配置目录的
    // 禁读（凭据与内部台账经外部文件挂载进来同样不可读），按 realPath 判定绕不过大小写变体
    if (isConfigPath(toPosix(grantTarget.realPath))) {
      return {
        error: {
          code: 'EAGENT_PERM',
          message: `${INKMIND_DIR} 配置目录不可读取: ${grantTarget.normalizedRel}`,
          details: { path: grantTarget.normalizedRel, agentId: identity.agentId, tool },
        },
      }
    }
    return { absPath: grantTarget.absPath, normalizedRel: grantTarget.normalizedRel, grantTarget, skillResource: null }
  }
  const target = validatePath(identity.cwd, rawPath)
  if (isConfigPath(target.canonicalRel)) {
    return {
      error: {
        code: 'EAGENT_PERM',
        message: `${INKMIND_DIR} 配置目录不可读取: ${target.normalizedRel}`,
        details: { path: target.normalizedRel, agentId: identity.agentId, tool },
      },
    }
  }
  return { absPath: target.absPath, normalizedRel: target.normalizedRel, grantTarget: null, skillResource: null }
}

function errorMessageOf(error: unknown): string {
  return describeError(error)
}

/** 写执法调用方传入的工具名（错误 details.tool 回报真实工具名，模型据此定位是哪条车道被拒） */
export type WriteToolName =
  | 'write' | 'edit'
  | 'chapter_write' | 'chapter_begin' | 'chapter_append' | 'chapter_commit' | 'chapter_patch'
  | 'script'
  | 'generate_image'

/**
 * 写执法链（四步，单一来源）：格式专用车道 → 浮窗目标锁定 → .inkmind 黑名单 → 文件锁。
 * 会话 cwd 围栏已由调用方的 validatePath 完成，本函数只管「文件域之内还有哪些不许写」。
 *
 * auditRoot：审计用的根目录，默认调用者的 cwd。章节草稿提交必须传草稿自身的 cwd——
 * 审计对象必须等于写入对象，否则浮窗单文件锁与文件锁都在错误的根目录下裁决。
 * 返回 undefined 表示放行，否则为结构化违规（调用方序列化或抛 FsError）。
 */
export async function writePermissionViolation(
  identity: AgentIdentity,
  target: { normalizedRel: string; canonicalRel?: string },
  tool: WriteToolName,
  auditRoot?: string,
): Promise<AccessViolation | undefined> {
  const root = auditRoot ?? identity.cwd
  if (identity.allowedTargetPath) {
    const allowed = validatePath(root, identity.allowedTargetPath)
    if (target.normalizedRel !== allowed.normalizedRel || (target.canonicalRel !== undefined && target.canonicalRel !== allowed.canonicalRel)) {
      return { code: 'EAGENT_PATH', message: '该会话只能写入指定文件', details: { path: target.normalizedRel, tool } }
    }
  }
  // directory-guide 已向模型承诺「.inkmind/ 配置目录任何时候都不可写入」：与锁定检查同层执法
  // （归一细节见 isConfigPath：大小写变体 + win32 路径分量尾部点/空格）
  if (isConfigPath(target.normalizedRel) || isConfigPath(target.canonicalRel ?? target.normalizedRel)) {
    return { code: 'EAGENT_PERM', message: `${INKMIND_DIR} 配置目录不可写入: ${target.normalizedRel}`, details: { path: target.normalizedRel, agentId: identity.agentId, tool } }
  }
  const store = await StatusStore.load(root)
  if (store.isLocked(target.normalizedRel)) {
    return { code: 'EAGENT_PERM', message: `${C().uiMessages.fileLockedEditRefused}: ${target.normalizedRel}`, details: { path: target.normalizedRel, tool } }
  }
  return undefined
}

/**
 * 正文写入改道：write/edit 收到正文路径时拒绝并指向章节事务动词。
 * 返回模型可见的结构化违规（调用方序列化或抛 FsError），放行时返回 undefined。
 *
 * 唯一例外是改写会话（identity.rewriteTargetPath 命中）：文章重写对话框、浮窗选区快捷动作、
 * 选区悬浮栏、右键文章重写与打字机改写的目标本就是某一章正文——整篇替换按 assembleWriteContent
 * 取模型全文，选区替换按 shared/content-splice 的拼接规则把片段缝回原文，两条都只有一种语义：
 * 宿主读原文、拼好整份内容，再交 onWrite 落盘。该落盘仍经 writeAgentFile → version-repository
 * 的 source='ai' 车道，prepareBodyText 的格式装配与字符完整性闸门逐字照跑（正文只有一条写入车道成立：
 * 车道是落盘通道，不是工具名），因此不存在绕过校验的第二条路径。
 * 不开这个例外的话，正文重写在产品上完全不可用。
 */
function bodyPathViolation(identity: AgentIdentity, relPath: string): AccessViolation | undefined {
  if (!isBodyPath(relPath)) return undefined
  // 改写目标按文件系统身份比较：Windows 上大小写变体仍是同一物理文件，
  // 精确比较会让合法改写被当成普通 write 拒绝。
  if (identity.rewriteTargetPath && normalizePathForCompare(identity.rewriteTargetPath) === normalizePathForCompare(relPath)) return undefined
  writeLog('warn', 'agent', `[fs-access] body_path_write_refused agent=${identity.agentId} path=${relPath}`)
  return { code: 'EAGENT_PATH', message: C().uiMessages.writeRefusesBodyPath }
}

/**
 * 正文改道（按落盘归属坐标系判定）：列表页全局会话的 cwd 是工作空间根，写
 * `<小说目录>/正文/….txt` 时路径首段是小说目录而不是「正文」——只比对 cwd 相对路径会让
 * 这条写法绕过正文车禁（随后 writeAgentFile 重键成小说域的 `正文/…` 照常落盘）。
 * 先把目标按小说归属解析成书域相对路径，再交给 bodyPathViolation 裁决。
 */
export async function bodyPathViolationFor(identity: AgentIdentity, relPath: string): Promise<AccessViolation | undefined> {
  const globalSession = identity.scope.novelId === C().globalAssistant.sessionId
  const resolved = await resolveNovelTarget(identity.cwd, relPath, globalSession ? null : identity.scope.novelId)
  return bodyPathViolation(identity, resolved?.relPath ?? relPath)
}

/** 剧本写入改道：write/edit 收到 剧本/*.script 时拒绝并指向 script（action=write / patch）。
 *  与正文同理，剧本格式、场次与完整性必须在宿主车道内校验；作者手编走编辑器，不经模型 write。
 *  唯一例外是改写会话（identity.rewriteTargetPath 命中）：选区改写由宿主按拼接规则缝回原选区，
 *  再由剧本完整性校验闸门落盘，与正文改写同口径。 */
function scriptPathViolation(identity: AgentIdentity, relPath: string): AccessViolation | undefined {
  if (!isScriptPath(relPath)) return undefined
  if (identity.rewriteTargetPath && normalizePathForCompare(identity.rewriteTargetPath) === normalizePathForCompare(relPath)) return undefined
  writeLog('warn', 'agent', `[fs-access] script_path_write_refused path=${relPath}`)
  return { code: 'EAGENT_PATH', message: C().uiMessages.writeRefusesScriptPath }
}

export async function scriptPathViolationFor(identity: AgentIdentity, relPath: string): Promise<AccessViolation | undefined> {
  const globalSession = identity.scope.novelId === C().globalAssistant.sessionId
  const resolved = await resolveNovelTarget(identity.cwd, relPath, globalSession ? null : identity.scope.novelId)
  return scriptPathViolation(identity, resolved?.relPath ?? relPath)
}

/** 直写内容装配结果：最终内容 + 合并依据（显式基线的来源） */
interface AssembledWriteContent {
  /** 直写车道的最终内容（选区会话为拼接结果，其余为模型输出的全文） */
  content: string
  /** 合并依据（选区会话读取到的磁盘原文）；null = 无合并语义，基线按观察台账裁决 */
  mergeBasis: string | null
}

/**
 * 直写内容装配：把模型输出归一成「该文件的完整新内容」。
 * 选区会话（浮窗、打字机、选区改写）按选区拼接规则回填，其余取模型输出的全文。
 * 原文读不出来（文件不存在）时选区改写直接失败——没有原文就没有可靠的拼接位置。
 * 返回合并依据（读取到的磁盘原文）：调用方必须把它作显式基线交 CAS 裁决——拼接结果
 * 按「读取时刻的磁盘原文」算出，CAS 对齐同一份读数，观察台账回填后的恒通过会静默
 * 回滚并发写入的前一次修改。
 */
export async function assembleWriteContent(identity: AgentIdentity, absPath: string, content: string): Promise<AssembledWriteContent> {
  if (!identity.selection) return { content, mergeBasis: null }
  const original = existsSync(absPath) ? await readFile(absPath, 'utf-8') : null
  if (original === null) throw new Error('源文件已不存在，无法可靠改写原选区')
  return { content: spliceSelection(original, identity.selection.text, identity.selection.range, content), mergeBasis: original }
}
