// InkMind 文件系统提供方（宿主对官方 @deepseek-ai/dsh-fs 契约的实现）：
// 在官方 LocalFileSystem 之上叠加产品策略，让官方 read/write/edit 工具与 InkMind 的
// 「文件可达范围 + 宿主直写车道」共用同一套执法（单一真源 = agent/fs-access.ts）。
//
// 分层：
// - resolve：读范围三段顺序（绑定技能包资源 → 本轮 grant → 会话 cwd 围栏 + .inkmind 黑名单）；
//   非代理调用（无调用上下文：agent-instructions 等插件读文件）原样委派本机后端；
// - readText / streamText：grant 目标走 read 授权通道（授权链内自带体积上限与失效复核）；
//   cwd 内常规文件读取成功后回报「观察」（模型读到了什么）——宿主据此登记写入基线，
//   写既有文件才不会被「未登记即按新建处理」误拒（观察台账）；
// - writeText：cwd 内写 + 写执法链（浮窗目标锁定 / .inkmind 黑名单 / 文件锁）+ 正文改道
//   （改写会话例外）+ 选区装配 + 宿主直写车道 identity.onWrite（→ writeAgentFile：
//   任务基线 CAS、版本快照、文件变更广播全链保持不变）；
// - editText：同一执法 + 官方字面替换语义（LF 归一、唯一匹配 / replace_all、行尾风格保持），
//   替换结果仍经直写车道落盘（版本快照与广播与 write 同源）。
//
// 调用上下文桥：提供方方法签名不带 actor，身份经 fs-context 的 signal 映射与
// fs/write-intent / fs/edit-intent 的目标关联回读（见 agent/fs-context.ts 顶部说明）。
import { readFile } from 'node:fs/promises'
import { isAbsolute, relative } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { FsError, FsVersion } from '@deepseek-ai/dsh-fs'
import type {
  FsDeleteOutcome,
  FsEditOutcome,
  FsEditRequest,
  FsMoveOutcome,
  FsTarget,
  FsWriteBytesOutcome,
  FsWriteIntent,
  FsWriteOutcome,
} from '@deepseek-ai/dsh-fs'
import { applyHunks, type PatchHunk } from '@deepseek-ai/dsh-fs-patch'
import { LocalFileSystem, type Config } from '@deepseek-ai/dsh-fs-local'
import type { SandboxExecutionPolicy } from '@deepseek-ai/dsh-sandbox'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { getAgentIdentity, type AgentIdentity } from './dsh-tools.js'
import { INKMIND_DIR } from '../../shared/protocol.js'
import { C } from '../../shared/app-config.js'
import type { GrantReadTarget } from './task-read-grant.js'
import {
  assembleWriteContent,
  bodyPathViolationFor,
  scriptPathViolationFor,
  isConfigPath,
  resolveReadableTarget,
  writePermissionViolation,
} from './fs-access.js'
import { identityForSignal } from './fs-context.js'
import { fallbackSandboxPolicy, sandboxWriteVerdict, type SandboxMode } from './sandbox-enforcement.js'
import { validatePath, WorkspaceBoundaryError, type FencedPath } from '../fs/path-fence.js'

import { describeError } from '../../shared/error-text.js'
/** resolve 时留存的每目标上下文（写执法与 grant 读取路由共用） */
interface TargetMeta {
  identity: AgentIdentity
  /** 模型传入的原始路径（错误回报与诊断留痕用） */
  rawPath: string
  /** 目标绝对路径（授权/技能分支的解析结果） */
  absPath: string
  normalizedRel: string
  grantTarget: GrantReadTarget | null
  skillResource: string | null
  /** .inkmind 配置路径：resolve 层放行（插件/工具的存在性探测要 stat 得到），内容读取入口拒绝 */
  configPath: boolean
}

/** 目标是否落在会话工作区之内（沙箱 `workspace-write` 的边界判据）。
 *  与 `admissionPath` 同一归一：相对化后不以 `..` 开头即视为在内；Windows 下大小写
 *  由 `relative` 自行处理（同盘符才做相对，跨盘符恒返回绝对形态 → 判为在外）。 */
function isPathInside(cwd: string, absPath: string): boolean {
  if (!isAbsolute(absPath)) return true
  const rel = relative(cwd, absPath)
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

export class InkMindFileSystem extends LocalFileSystem {
  private readonly metaByTarget = new WeakMap<FsTarget, TargetMeta>()
  /** intent 事件兜底关联：target（同一次调用的同一对象）→ 调用方身份 */
  private readonly identityByTarget = new WeakMap<FsTarget, AgentIdentity>()
  /** 沙箱策略服务是否在位（构造时探测一次） */
  private readonly sandboxPolicyAvailable: boolean

  /**
   * 本后端**确实执行**文件沙箱策略。
   *
   * 官方 `dsh-tool-fs` 读这个能力位决定两件事：①只在有约束后端上才向模型广告
   * `sandbox_permissions` 提权字段；②有约束后端必须能取到 `ctx.sandboxPolicy`
   * （取不到即 fail-loud）。因此这里必须与实际装配一致：
   * **策略服务不在位时返回 undefined**（声明「我不约束」），否则工具层会因取不到
   * 策略服务而直接抛错，把整个文件工具族废掉。
   */
  get sandboxMode(): SandboxMode | undefined {
    return this.sandboxPolicyAvailable ? 'danger-full-access' : undefined
  }

  constructor(ctx: Context, config: Config) {
    // 直接构造（单测/嵌入）可能绕过 schemastery 缺省：cwd 落本进程工作目录，diff 基线上限 10MiB
    super(ctx, { cwd: config?.cwd ?? process.cwd(), diffBasisMaxBytes: config?.diffBasisMaxBytes ?? 10 * 1024 * 1024 })
    // 构造期探测沙箱策略服务：官方工具层在有约束后端上要求它必须存在，
    // 故能力位与「服务是否真的在位」严格同源（否则整个文件工具族会被 fail-loud 掉）。
    this.sandboxPolicyAvailable = ctx.get('sandboxPolicy' as never) !== undefined
    // 官方 write/edit 工具在调用提供方前先过 intent waterfall（带 actor）：把目标对象与
    // 身份关联起来，作为 signal 映射之外的第二条关联通道（绑定提供方的 fiber 生命周期）
    ctx.on('fs/write-intent', async (target, actor, next) => {
      this.rememberTargetIdentity(target, actor)
      return await next()
    })
    ctx.on('fs/edit-intent', async (target, actor, next) => {
      this.rememberTargetIdentity(target, actor)
      return await next()
    })
  }

  private rememberTargetIdentity(target: FsTarget, actor: object | undefined): void {
    const agent = (actor as { agent?: Agent } | undefined)?.agent
    const identity = getAgentIdentity(agent)
    if (identity) this.identityByTarget.set(target, identity)
  }

  /** 调用上下文回读：resolve 留存的 meta 优先，intent 目标关联次之，signal 映射兜底 */
  private contextFor(target: FsTarget, signal?: AbortSignal): { identity: AgentIdentity; meta: TargetMeta | undefined } | undefined {
    const meta = this.metaByTarget.get(target)
    const identity = meta?.identity ?? this.identityByTarget.get(target) ?? identityForSignal(signal)
    return identity ? { identity, meta } : undefined
  }

  /**
   * 路径解析 = 读范围执法点：命中绑定技能资源 / 本轮 grant / cwd 围栏即放行并留存 meta，
   * 其余抛 FsError（中文原因；.inkmind 黑名单与授权失效同口径）。
   * 绝对路径先按 cwd 包含性归一为相对再执法（官方插件与工具常以绝对路径进 fs 契约；
   * 归不进 cwd 的绝对路径按「cwd 外」统一裁决，不泄漏路径形态内部错误）。
   */
  async resolve(path: string, opts?: { cwd?: string; signal?: AbortSignal }): Promise<FsTarget> {
    const identity = identityForSignal(opts?.signal)
    if (!identity) return await super.resolve(path, opts)
    const admissionPath = this.admissionPath(identity.cwd, path)
    let resolved: Awaited<ReturnType<typeof resolveReadableTarget>>
    try {
      resolved = await resolveReadableTarget(identity, admissionPath, 'read')
    } catch (error) {
      // 围栏违规（WorkspaceBoundaryError）：读需用户选择授权、写仅限文件域内。
      // 绝对路径已由 admissionPath 先归一（cwd 内换相对、cwd 外保持绝对并被围栏拦下），
      // 其余异常（技能目录解析等内部故障）原样上抛，不伪装成外部裁决
      if (error instanceof WorkspaceBoundaryError) {
        throw new FsError(`${error.message}。外部文件需由用户选择后授权访问；写入仅限文件域内路径`, 'FS_PERMISSION_DENIED')
      }
      throw error
    }
    if ('error' in resolved) {
      // .inkmind 黑名单不在 resolve 层硬拒：官方插件（agent-instructions 的项目根标记探测等）
      // 与工具的合法性检查要能 stat 配置路径；内容读取入口（readText/streamText/readBytes）
      // 与写入入口（写执法链）仍在各自闸门拒绝——宽进严出，探测不泄漏内容
      const configProbe = resolved.error.code === 'EAGENT_PERM'
        && resolved.error.message.includes(`${INKMIND_DIR} 配置目录不可读取`)
      if (configProbe) {
        // grant 授权的外部路径落在本函数其余拒绝路径统一抛 FsError——探测分支不例外：
        // 越界（WorkspaceBoundaryError）就地转成同形态拒绝，不泄漏边界文案的内部差异
        let fenced: FencedPath
        try {
          fenced = validatePath(identity.cwd, admissionPath)
        } catch (error) {
          if (error instanceof WorkspaceBoundaryError) {
            throw new FsError(resolved.error.message, 'FS_PERMISSION_DENIED')
          }
          throw error
        }
        if (isConfigPath(fenced.canonicalRel)) {
          const target = await super.resolve(fenced.absPath, {
            ...(opts?.cwd !== undefined ? { cwd: opts.cwd } : {}),
            ...(opts?.signal !== undefined ? { signal: opts.signal } : {}),
          })
          this.metaByTarget.set(target, {
            identity,
            rawPath: path,
            absPath: fenced.absPath,
            normalizedRel: fenced.normalizedRel,
            grantTarget: null,
            skillResource: null,
            configPath: true,
          })
          return target
        }
      }
      throw new FsError(resolved.error.message, 'FS_PERMISSION_DENIED')
    }
    const target = await super.resolve(resolved.absPath, {
      ...(opts?.cwd !== undefined ? { cwd: opts.cwd } : {}),
      ...(opts?.signal !== undefined ? { signal: opts.signal } : {}),
    })
    this.metaByTarget.set(target, {
      identity,
      rawPath: path,
      absPath: resolved.absPath,
      normalizedRel: resolved.normalizedRel,
      grantTarget: resolved.grantTarget,
      skillResource: resolved.skillResource,
      configPath: false,
    })
    return target
  }

  /** 绝对路径归一：cwd 之内换算成 posix 相对（执法链只认相对形态）；cwd 之外或相对路径原样进执法。
   *  先做零 IO 词法比较；Windows 8.3 短名/长名等同一目录的两种拼写导致词法判外时，
   *  再按围栏 canonical 投影换算一次（目标不存在也可由最近存在祖先投影出相对路径）。 */
  private admissionPath(cwd: string, rawPath: string): string {
    if (!isAbsolute(rawPath)) return rawPath
    const rel = relative(cwd, rawPath)
    if (rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))) return rel.replaceAll('\\', '/')
    try {
      return validatePath(cwd, rawPath).canonicalRel
    } catch {
      return rawPath
    }
  }
  /** grant 目标的文本读取：走授权通道（授权链内自带体积上限、根身份未变与链接分量复核） */
  private async readGrantText(meta: TargetMeta): Promise<string> {
    const grant = meta.identity.readGrant
    if (!grant || !meta.grantTarget) throw new FsError('临时读取授权失效', 'FS_PERMISSION_DENIED')
    try {
      // 选中目录的读取 = 一级条目清单：目录授权本来就允许模型进入查看，
      // 让 read 对目录返回清单而不是「授权文件读取失败」
      return meta.grantTarget.kind === 'directory'
        ? await grant.listDirectory(meta.grantTarget)
        : await grant.readFileContent(meta.grantTarget)
    } catch (error) {
      throw new FsError(`临时读取授权失效: ${describeError(error)}`, 'FS_PERMISSION_DENIED')
    }
  }

  /** .inkmind 配置路径的内容读取闸门（resolve 宽进放行探测，内容一律拒绝） */
  private refuseConfigContent(target: FsTarget): void {
    const meta = this.metaByTarget.get(target)
    if (meta?.configPath) {
      throw new FsError(`${INKMIND_DIR} 配置目录不可读取: ${meta.normalizedRel}`, 'FS_PERMISSION_DENIED')
    }
  }

  async readText(target: FsTarget, signal?: AbortSignal): Promise<string> {
    this.refuseConfigContent(target)
    const meta = this.metaByTarget.get(target)
    if (meta?.grantTarget) return await this.readGrantText(meta)
    const text = await super.readText(target, signal)
    // 读即观察：模型读到的那一份内容即该路径的写入基线（观察台账），
    // 写时据此裁决「观察后是否被改动」——不观察就没有基线，写既有文件一律先拒。
    this.reportObservation(meta, text)
    return text
  }

  async streamText(target: FsTarget, signal?: AbortSignal): Promise<AsyncIterable<string>> {
    this.refuseConfigContent(target)
    const meta = this.metaByTarget.get(target)
    if (meta?.grantTarget) {
      const text = await this.readGrantText(meta)
      return (async function* singleChunk(): AsyncGenerator<string> {
        yield text
      })()
    }
    const source = await super.streamText(target, signal)
    return this.observedStream(meta, source)
  }

  /**
   * 流式读取的观察包装：边转发边累计完整内容，流被完整消费完才回报观察。
   *
   * 两条边界：
   * 1. 半截内容不能当基线——消费者提前中断（break / 抛错）时不回报；
   * 2. 超大文件不建观察——累计超过 limits.readMaxBytes 即放弃累计（内容残缺即失真），
   *    该路径回落「未观察」裁决（写既有文件先拒，与今日行为一致）。
   */
  private observedStream(meta: TargetMeta | undefined, source: AsyncIterable<string>): AsyncIterable<string> {
    const limit = C().limits.readMaxBytes
    // 生成器表达式内 this 不指向实例（普通函数表达式），观察回报经闭包转交
    const report = (content: string): void => { this.reportObservation(meta, content) }
    let buffer = ''
    let bytes = 0
    let overflow = false
    let completed = false
    return (async function* (): AsyncGenerator<string> {
      try {
        for await (const chunk of source) {
          if (!overflow) {
            bytes += Buffer.byteLength(chunk, 'utf8')
            if (bytes > limit) {
              overflow = true
              buffer = ''
            } else {
              buffer += chunk
            }
          }
          yield chunk
        }
        completed = true
      } finally {
        if (completed && !overflow) report(buffer)
      }
    })()
  }

  /**
   * 读取观察回报：把「模型读到的完整内容」登记为该路径的写入基线。
   *
   * 只有 cwd 内的常规文件回报：外部授权文件（grant）与技能包资源都在 cwd 之外或 .inkmind 下，
   * 本就不可写，回报它们只会污染台账。写与 edit 自己的内部读盘不经此路径——
   * 若它们也建观察，守卫即空转（每次写都拿自己刚读到的内容当基线）。
   */
  private reportObservation(meta: TargetMeta | undefined, content: string): void {
    if (!meta) return
    if (meta.grantTarget || meta.skillResource || meta.configPath) return
    meta.identity.onRead?.({ relPath: meta.normalizedRel, content })
  }

  /** grant 是文本读取授权：二进制读取不走授权通道（read_image 等授权外文件一律拒绝）。 */
  private refuseGrantBytes(target: FsTarget): void {
    if (this.metaByTarget.get(target)?.grantTarget) {
      throw new FsError('临时读取授权只支持文本读取，不能读取二进制内容', 'FS_PERMISSION_DENIED')
    }
  }

  async readBytes(target: FsTarget, signal: AbortSignal | undefined, maxBytes: number): Promise<Uint8Array> {
    this.refuseConfigContent(target)
    this.refuseGrantBytes(target)
    return await super.readBytes(target, signal, maxBytes)
  }

  async readByteRange(target: FsTarget, range: { offset: number; length: number }, signal?: AbortSignal): Promise<Uint8Array> {
    this.refuseConfigContent(target)
    this.refuseGrantBytes(target)
    return await super.readByteRange(target, range, signal)
  }

  /**
   * 写目标围栏：写只允许会话文件域（cwd）内的路径——grant 是只读授权，技能包目录在
   * .inkmind 下（后续黑名单再拒）。入参为相对路径（meta 的规范相对形态，或由绝对路径
   * 现算的会话相对路径）；越界与非法形态按与迁移前一致的写侧文案拒绝。
   */
  private requireWritableTarget(identity: AgentIdentity, relPath: string): FencedPath {
    try {
      return validatePath(identity.cwd, relPath)
    } catch (error) {
      if (error instanceof WorkspaceBoundaryError) {
        throw new FsError('外部文件只读，请把内容写入当前文件域内的路径', 'FS_PERMISSION_DENIED')
      }
      throw error
    }
  }

  /**
   * 写侧公共执法：围栏 → 写执法链 → 正文改道；通过后返回围栏结果与落盘绝对路径。
   * 围栏相对路径一律由绝对路径现算（grant/技能等 cwd 外目标因此天然落在围栏之外——
   * 外部授权只读、技能包目录不可写，与迁移前 write 只认 validatePath(cwd, 模型相对路径) 同裁决）。
   */
  private async enforceWrite(
    identity: AgentIdentity,
    target: FsTarget,
    tool: 'write' | 'edit',
    sandboxPolicy?: SandboxExecutionPolicy,
  ): Promise<{ fenced: FencedPath; absPath: string }> {
    const meta = this.metaByTarget.get(target)
    const absPath = meta?.absPath ?? target.displayPath
    const relPath = relative(identity.cwd, absPath).replaceAll('\\', '/')
    const fenced = this.requireWritableTarget(identity, relPath)
    // 沙箱闸门先于其余写执法：`read-only` 是无条件拒绝（连只读承诺之外的一切写入都挡），
    // 与工具是否已绑定、审批模式为何无关——官方沙箱后端的位置就在这之前。
    // `workspace-write` 的边界由紧随其后的 requireWritableTarget（cwd 围栏）承担，
    // 两处口径同一条会话工作区根，故这里只需判定「是否已在围栏内」。
    // 官方逐调用策略缺席（沙箱插件未装配）时按工作空间权限模式兜底：不能把「无约束后端」
    // 解释成「用户选了仅可查看也可以写」。
    const effectivePolicy = sandboxPolicy ?? await fallbackSandboxPolicy()
    const sandbox = sandboxWriteVerdict(effectivePolicy, isPathInside(identity.cwd, absPath))
    if (!sandbox.allowed) throw new FsError(sandbox.reason, sandbox.code)
    const violation = await writePermissionViolation(identity, fenced, tool)
    if (violation) throw new FsError(violation.message, 'FS_PERMISSION_DENIED')
    const bodyViolation = await bodyPathViolationFor(identity, fenced.normalizedRel)
    if (bodyViolation) throw new FsError(bodyViolation.message, 'FS_PERMISSION_DENIED')
    const scriptViolation = await scriptPathViolationFor(identity, fenced.normalizedRel)
    if (scriptViolation) throw new FsError(scriptViolation.message, 'FS_PERMISSION_DENIED')
    if (!identity.onWrite) throw new FsError('当前会话为只读会话，无权写入文件', 'FS_PERMISSION_DENIED')
    return { fenced, absPath: fenced.absPath }
  }

  /**
   * 整文件写入：模型内容（选区会话先按选区拼回原文）经宿主直写车道落盘——
   * 任务基线 CAS / 版本快照 / 文件变更广播与迁移前的 write 工具逐字一致；
   * 返回值满足官方契约（operation / version / before / after，供工具做差异卡与观察记录）。
   */
  async writeText(
    target: FsTarget,
    content: string,
    expected?: FsWriteIntent,
    signal?: AbortSignal,
    sandboxPolicy?: SandboxExecutionPolicy,
  ): Promise<FsWriteOutcome> {
    const context = this.contextFor(target, signal)
    if (!context) return await super.writeText(target, content, expected, signal)
    const { identity } = context
    const { fenced, absPath } = await this.enforceWrite(identity, target, 'write', sandboxPolicy)
    // expected intent 缺省即无条件（官方语义）：任务基线 CAS 在直写车道内执法
    const beforeInfo = await this.stat(target, signal)
    if (beforeInfo && beforeInfo.type !== 'file') {
      throw new FsError(`cannot write "${target.displayPath}": not a regular file`, 'FS_NOT_REGULAR_FILE')
    }
    // 差分基线两侧同受 diffBasisMaxBytes 排他上限（官方契约：新内容与既有文件各算一侧）——
    // 只比新内容会在「小内容覆盖大文件」时把整份旧文件读进内存并塞进工具回执。
    const before = beforeInfo && Buffer.byteLength(content, 'utf8') < this.config.diffBasisMaxBytes
      ? await this.readDiffBasis(target, signal)
      : null
    const assembled = await assembleWriteContent(identity, absPath, content)
    await identity.onWrite!({
      relPath: fenced.normalizedRel,
      content: assembled.content,
      // 选区拼接的合并依据作显式基线（与 edit 同口径）：拼接结果按「读取时刻的磁盘原文」
      // 算出，CAS 必须对齐同一份读数——观察台账在并发写入后已被回填，按台账裁决会恒通过、
      // 把前一次落盘的修改静默回滚
      ...(assembled.mergeBasis !== null ? { baseline: assembled.mergeBasis } : {}),
      agentId: identity.agentId,
      taskId: identity.scope.taskId,
    })
    const after = normalizeLineEndings(await readFile(absPath, 'utf-8').catch(() => assembled.content))
    const afterInfo = await this.stat(target, signal)
    return {
      operation: beforeInfo ? 'update' : 'create',
      version: afterInfo?.version ?? FsVersion('inkmind-write'),
      before,
      after,
    }
  }

  /**
   * 覆盖差分基线（官方 `readTextForDiff` 同口径，包内该辅助未导出故在此镜像）：
   * 上限在读取通道内执行而非先按路径 stat——并发替换/增长的文件同样读不超限；
   * 超限、二进制（含 NUL）、非法 UTF-8、读取失败一律不建基线（返回 null），
   * 宁可不给 diff 也不给出失真比较；行尾归一后返回，避免 CRLF 旧文与 LF 新文逐行全差。
   */
  private async readDiffBasis(target: FsTarget, signal?: AbortSignal): Promise<string | null> {
    let bytes: Uint8Array
    try {
      bytes = await this.readBytes(target, signal, this.config.diffBasisMaxBytes - 1)
    } catch {
      return null
    }
    const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    if (buffer.includes(0)) return null
    try {
      return normalizeLineEndings(new TextDecoder('utf-8', { fatal: true }).decode(buffer))
    } catch {
      return null
    }
  }

  /**
   * 字面替换编辑：官方语义（LF 归一匹配、唯一命中或 replace_all、行尾风格保持）在内存中
   * 完成后整体交直写车道落盘——编辑与写入共用同一版本快照与广播出口，不存在第二条落盘路径。
   */
  async editText(
    target: FsTarget,
    edit: FsEditRequest,
    expected?: { version: FsVersion },
    signal?: AbortSignal,
    sandboxPolicy?: SandboxExecutionPolicy,
  ): Promise<FsEditOutcome> {
    const context = this.contextFor(target, signal)
    if (!context) return await super.editText(target, edit, expected, signal)
    const { identity } = context
    const { fenced, absPath } = await this.enforceWrite(identity, target, 'edit', sandboxPolicy)
    // 与官方 readForEdit 同口径：先按磁盘类型裁决，再拒绝二进制与非法 UTF-8。
    // 读成字符串再编辑会把 PNG/ZIP 这类二进制静默替换成文本（edit 可被用户绑定到代理）。
    const info = await this.stat(target, signal)
    if (!info) throw new FsError(`cannot edit "${target.displayPath}": not found`, 'FS_NOT_FOUND')
    if (info.type !== 'file') throw new FsError(`cannot edit "${target.displayPath}": not a regular file`, 'FS_NOT_REGULAR_FILE')
    let buffer: Buffer
    try {
      buffer = await readFile(absPath, signal ? { signal } : undefined)
    } catch (error) {
      // stat 已裁决类型与存在性；这里只保留中止语义，其余 IO 故障原样上抛（不伪造陈旧版本）
      if (error instanceof Error && error.name === 'AbortError') throw new FsError('edit aborted', 'FS_ABORTED')
      throw error
    }
    if (buffer.includes(0)) throw new FsError(`cannot edit "${target.displayPath}": binary file`, 'FS_NOT_TEXT')
    let raw: string
    try {
      raw = new TextDecoder('utf-8', { fatal: true }).decode(buffer)
    } catch {
      throw new FsError(`cannot edit "${target.displayPath}": not valid UTF-8 text`, 'FS_NOT_TEXT')
    }
    const style = detectLineEndings(raw)
    const before = normalizeLineEndings(raw)
    const oldNorm = normalizeLineEndings(edit.oldString)
    if (oldNorm.length === 0) throw new FsError('old_string must be a non-empty string', 'FS_EDIT_NOT_FOUND')
    const newNorm = normalizeLineEndings(edit.newString)
    let replacements = 0
    let index = 0
    for (;;) {
      const found = before.indexOf(oldNorm, index)
      if (found === -1) break
      replacements += 1
      index = found + oldNorm.length
    }
    if (replacements === 0) throw new FsError(`old_string was not found in "${target.displayPath}"`, 'FS_EDIT_NOT_FOUND')
    if (!edit.replaceAll && replacements > 1) {
      throw new FsError(
        `old_string matched ${replacements} times in "${target.displayPath}"; provide a more specific old_string or set replace_all to true`,
        'FS_AMBIGUOUS_EDIT',
      )
    }
    const edited = before.split(oldNorm).join(newNorm)
    await identity.onWrite!({
      relPath: fenced.normalizedRel,
      content: style === 'CRLF' ? edited.split('\n').join('\r\n') : edited,
      // 合并依据作显式基线：edit 的结果按「读取时刻的磁盘原文」算出，CAS 必须对齐同一份
      // 读数（raw 含原始行尾，与 writeAgentFile / 版本仓库的锁内复核同比较口径）——
      // 两个并发 edit 同一文件时，后到者按自己的合并依据被冲突拒绝（重新读取再编辑），
      // 而不是拿回填后的观察台账恒通过、把前者的修改静默回滚
      baseline: raw,
      agentId: identity.agentId,
      taskId: identity.scope.taskId,
    })
    const afterInfo = await this.stat(target, signal)
    return {
      version: afterInfo?.version ?? FsVersion('inkmind-edit'),
      before,
      after: edited,
    }
  }

  /**
   * 应用补丁：官方纯文本算法（@deepseek-ai/dsh-fs-patch 单一实现）在内存求值，
   * 结果仍经直写车道落盘——与 editText 同一执法链、同一版本快照与广播。
   * 不覆写本方法时官方 apply_patch 会落到父类本机后端，绕过写围栏/文件锁/版本历史。
   */
  async patchText(
    target: FsTarget,
    hunks: readonly PatchHunk[],
    expected?: { version: FsVersion },
    signal?: AbortSignal,
    sandboxPolicy?: SandboxExecutionPolicy,
  ): Promise<FsEditOutcome> {
    const context = this.contextFor(target, signal)
    if (!context) return await super.patchText(target, hunks, expected, signal)
    const { identity } = context
    const { fenced, absPath } = await this.enforceWrite(identity, target, 'edit', sandboxPolicy)
    const info = await this.stat(target, signal)
    if (!info) throw new FsError(`cannot patch "${target.displayPath}": not found`, 'FS_NOT_FOUND')
    if (info.type !== 'file') throw new FsError(`cannot patch "${target.displayPath}": not a regular file`, 'FS_NOT_REGULAR_FILE')
    let buffer: Buffer
    try {
      buffer = await readFile(absPath, signal ? { signal } : undefined)
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') throw new FsError('patch aborted', 'FS_ABORTED')
      throw error
    }
    if (buffer.includes(0)) throw new FsError(`cannot patch "${target.displayPath}": binary file`, 'FS_NOT_TEXT')
    let raw: string
    try {
      raw = new TextDecoder('utf-8', { fatal: true }).decode(buffer)
    } catch {
      throw new FsError(`cannot patch "${target.displayPath}": not valid UTF-8 text`, 'FS_NOT_TEXT')
    }
    const style = detectLineEndings(raw)
    const before = normalizeLineEndings(raw)
    const applied = applyHunks(before, hunks)
    if (!applied.ok) {
      const failure = applied.failure
      throw new FsError(
        `patch failed at hunk ${failure.hunkLineNumber} (${failure.stage}) in "${target.displayPath}"`,
        'FS_PATCH_MISMATCH',
      )
    }
    await identity.onWrite!({
      relPath: fenced.normalizedRel,
      content: style === 'CRLF' ? applied.after.split('\n').join('\r\n') : applied.after,
      // 与 edit 同口径：补丁按读取时刻的磁盘原文算出，CAS 基线必须是同一份读数
      baseline: raw,
      agentId: identity.agentId,
      taskId: identity.scope.taskId,
    })
    const afterInfo = await this.stat(target, signal)
    return {
      version: afterInfo?.version ?? FsVersion('inkmind-patch'),
      before,
      after: applied.after,
    }
  }

  /**
   * 二进制写入/直接删除/直接移动：代理会话内没有对应的产品策略（无工具面、无版本快照口径），
   * fail-closed 拒绝，绝不落到父类本机后端绕过写执法。非代理调用（插件内部清理等无身份调用）照常委派。
   */
  async writeBytes(
    target: FsTarget,
    data: Uint8Array,
    expected?: FsWriteIntent,
    signal?: AbortSignal,
    _sandboxPolicy?: SandboxExecutionPolicy,
  ): Promise<FsWriteBytesOutcome> {
    if (this.contextFor(target, signal)) throw new FsError('代理会话不支持二进制写入', 'FS_PERMISSION_DENIED')
    return await super.writeBytes(target, data, expected, signal)
  }

  async deleteFile(
    target: FsTarget,
    expected?: { version: FsVersion },
    signal?: AbortSignal,
    _sandboxPolicy?: SandboxExecutionPolicy,
  ): Promise<FsDeleteOutcome> {
    if (this.contextFor(target, signal)) throw new FsError('代理会话不支持直接删除文件（请使用工作空间删除工具）', 'FS_PERMISSION_DENIED')
    return await super.deleteFile(target, expected, signal)
  }

  async moveFile(
    source: FsTarget,
    destination: FsTarget,
    options: { hunks?: readonly PatchHunk[]; expectedSource?: { version: FsVersion }; expectedDestination?: FsWriteIntent },
    signal?: AbortSignal,
    _sandboxPolicy?: SandboxExecutionPolicy,
  ): Promise<FsMoveOutcome> {
    if (this.contextFor(source, signal) || this.contextFor(destination, signal)) {
      throw new FsError('代理会话不支持直接移动文件（请使用工作空间移动工具）', 'FS_PERMISSION_DENIED')
    }
    return await super.moveFile(source, destination, options, signal)
  }
}

// ---------------------------------------------------------------------------
// 官方字面编辑语义（移植自 @deepseek-ai/dsh-fs-local，逐字同口径；提供方在内存中应用后
// 交直写车道落盘，因此不调用本地后端的 editText，但匹配/报错语义与官方保持一致）
// ---------------------------------------------------------------------------

function normalizeLineEndings(content: string): string {
  return content.replaceAll('\r\n', '\n')
}

/** 从读取样本（前 4KiB）判定行尾风格：CRLF 占多数取 CRLF，否则 LF */
function detectLineEndings(raw: string): 'LF' | 'CRLF' {
  const sample = raw.slice(0, 4096)
  const crlfCount = sample.split('\r\n').length - 1
  return crlfCount > sample.split('\n').length - 1 - crlfCount ? 'CRLF' : 'LF'
}
