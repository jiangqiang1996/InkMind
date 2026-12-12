// 技能脚本运行器：以 Electron 内置 Node 运行时（process.execPath 即 Electron 二进制 +
// ELECTRON_RUN_AS_NODE 语义）执行技能包自带脚本。
// 打包部署到新环境时客户端无需安装任何脚本环境：spawn 直接复用应用自带的 Electron 二进制
// 作为 Node 运行时，仅支持纯 Node ESM/CJS 脚本（.mjs/.js/.cjs），不依赖系统 node/npx/python。
// 不用 electron utilityProcess：实测（Electron 43 / Windows）utility 子进程的 stdout/stderr
// 管道在子进程退出后仍不发射 end 事件（settle 三条件永不齐备 → 恒触发 60s 超时），且注入
// ELECTRON_RUN_AS_NODE 后 utility 启动参数（--type=utility）被 Node CLI 解析器拒绝（exit 9）；
// child_process.spawn(process.execPath) 的子进程生命周期与管道 end 语义正常（真实回归见 skill-script-runner-real.spec）。
import { spawn } from 'node:child_process'
import { existsSync, lstatSync, readlinkSync, realpathSync, statSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep, win32 } from 'node:path'
import { pathIsWithin } from '../fs/path-fence.js'
import { C } from '../../shared/app-config.js'
import { readSkillScriptPolicySync } from '../skills/skills-manager.js'
import type { SkillScriptDeclaration } from '../../shared/types/skills.js'
import type { SkillScriptPolicy } from '../skills/skills-manager.js'

import { describeError } from '../../shared/error-text.js'
/** 可注入的进程启动实现（单测替换 defaultFork（spawn 实现）） */
export interface ScriptChildLike {
  stdout: {
    on(event: 'data', listener: (chunk: Buffer | string) => void): unknown
    on(event: 'end', listener: () => void): unknown
  } | null
  stderr: {
    on(event: 'data', listener: (chunk: Buffer | string) => void): unknown
    on(event: 'end', listener: () => void): unknown
  } | null
  on(event: 'exit', listener: (code: number | null) => void): unknown
  on(event: 'error', listener: (err: Error) => void): unknown
  kill(): boolean | void
}

export type ScriptFork = (
  modulePath: string,
  args: string[],
  options: { cwd: string; env: Record<string, string>; stdio: Array<'pipe' | 'ignore' | 'inherit'> },
) => ScriptChildLike

export interface RunSkillScriptOptions {
  /** 脚本绝对路径（必须已校验位于技能目录内） */
  scriptPath: string
  args: string[]
  /** 脚本工作目录：小说工作空间根（脚本用相对路径读工作空间文件） */
  cwd: string
  timeoutMs: number
  /** 单流输出字节上限（stdout/stderr 各自独立预算；总上限 = 2×本值） */
  maxOutputBytes: number
  /** 声明型路径参数的权限裁决（读写第三道执法）：按 argv 下标回传归一化相对路径与读写模式，
   *  调用方用代理权限矩阵判定并抛错。未传时只做 cwd 围栏（保留给无会话上下文的单测）。 */
  authorizePathArg?: (relativePath: string, mode: 'read' | 'write') => void
  /** 无技能包上下文（脚本路径上找不到 SKILL.md）的显式放行开关：仅宿主内部受控路径与单测传入。
   *  缺省 false（fail-closed）——「SKILL.md 事后被删除/移动」不得让同一条调用路径静默退化为
   *  不设防的子进程执行通道（扩展名/声明/路径参数三道闸全跳过）。 */
  allowUnmanagedScript?: boolean
  /** 测试注入点：缺省用 child_process.spawn(process.execPath)（Electron 二进制 + ELECTRON_RUN_AS_NODE） */
  fork?: ScriptFork
}

interface SkillScriptOutcome {
  exitCode: number | null
  stdout: string
  stderr: string
}

/** env 透传白名单（limits.skillScriptEnvAllowlist 单一来源）：技能脚本属第三方代码，全量透传 process.env 会把主进程全部环境变量
 *  （用户 shell 的代理/凭据类变量等）泄漏给不受信脚本；只保留脚本运行所需的最小系统变量集，
 *  最后强制 ELECTRON_RUN_AS_NODE（fork 的 Electron 二进制以 Node 语义运行脚本，不可覆盖） */
function buildScriptEnv(): Record<string, string> {
  const env: Record<string, string> = {}
  for (const key of C().limits.skillScriptEnvAllowlist) {
    const value = process.env[key]
    if (typeof value === 'string') env[key] = value
  }
  env.ELECTRON_RUN_AS_NODE = '1'
  return env
}

/** UTF-8 首字节 → 字符字节数（1~4）：sliceUtf8 与 trimIncompleteTail 共用的边界判定，
 *  拆解为 if/return 规避嵌套三元（项目规则） */
function utf8CharLen(leadByte: number): number {
  if (leadByte < 0x80) return 1
  if (leadByte < 0xe0) return 2
  if (leadByte < 0xf0) return 3
  return 4
}

/** 带字节上限的输出聚合器：超限停止累积并附尾标。
 *  管道 chunk 以任意字节边界分块，多字节字符可跨 chunk：增量解码（StringDecoder 逐 chunk write）
 *  会把搁浅在解码器内部的半个字符在截断冲刷时产出 U+FFFD——改为累积原始 Buffer，
 *  text() 时对完整字节流做一次全局 sliceUtf8 边界裁剪后一次性解码，
 *  保证不超 maxOutputBytes 且不劈开多字节字符/代理对（不产生不可逆替换符） */
function createCollector(maxBytes: number): { push(chunk: Buffer | string): void; text(): string } {
  const buffers: Buffer[] = []
  let bytes = 0
  let truncated = false
  /** 裁剪到 limit 字节并丢弃末尾不完整多字节序列。push 已把累积字节封顶在 maxBytes
   *  （溢出 chunk 只取预算内剩余），text() 调用时 whole.length ≡ maxBytes ≡ limit，
   *  limit 恒不落在字符中间——边界裁剪由 trimIncompleteTail 一处完成 */
  function sliceUtf8(buf: Buffer, limit: number): Buffer {
    return trimIncompleteTail(buf.subarray(0, Math.max(0, Math.min(limit, buf.length))))
  }
  /** 丢弃末尾不完整的多字节序列：累积边界（chunk 切分/预算截断）可落在字符中间，
   *  直接 toString 会把残缺尾字节解码为 U+FFFD */
  function trimIncompleteTail(buf: Buffer): Buffer {
    for (let back = 1; back <= Math.min(3, buf.length); back++) {
      const lead = buf[buf.length - back]
      // 续字节（10xxxxxx）继续向左找首字节
      if ((lead & 0xc0) === 0x80) continue
      const charLen = utf8CharLen(lead)
      // 首字节距尾不足 charLen = 字符不完整，整体丢弃
      if (back < charLen) return buf.subarray(0, buf.length - back)
      return buf
    }
    return buf
  }
  return {
    push(chunk) {
      if (truncated) return
      // 字符串 chunk（测试桩或已解码管道）同样转 Buffer 统一按字节预算累积
      const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf-8') : chunk
      if (bytes + buf.length > maxBytes) {
        // 仅累积预算内剩余字节（全局裁剪在 text() 做，跨 chunk 字符不会在此被劈开）
        const remaining = Math.max(0, maxBytes - bytes)
        if (remaining > 0) buffers.push(buf.subarray(0, remaining))
        bytes = maxBytes
        truncated = true
        return
      }
      bytes += buf.length
      buffers.push(buf)
    },
    text() {
      const whole = Buffer.concat(buffers)
      // 未截断路径同样过尾部裁剪：脚本被信号杀死时管道字节流可止于半个多字节字符，
      // 直接解码会产出 U+FFFD；对完整流 trimIncompleteTail 是 no-op，成本可忽略
      const kept = truncated ? sliceUtf8(whole, maxBytes) : trimIncompleteTail(whole)
      return kept.toString('utf-8') + (truncated ? C().limits.skillScriptTruncationMark : '')
    },
  }
}
const defaultFork: ScriptFork = (modulePath, args, options) => {
  // spawn(process.execPath)：打包态 execPath 即应用自带 Electron 二进制，ELECTRON_RUN_AS_NODE
  // 使其以 Node 语义执行脚本（客户端无需系统 node）；stdio 三槽（stdin ignore / 双输出 pipe），
  // windowsHide 防 Windows 闪控制台窗。不用 utilityProcess（管道 end 事件缺失，见文件头注释），
  // 不用 child_process.fork（其 ForkOptions 强制 ipc 通道且类型面缺 windowsHide）
  const child = spawn(process.execPath, [modulePath, ...args], {
    cwd: options.cwd,
    env: options.env,
    stdio: options.stdio,
    windowsHide: true,
  })
  return child as unknown as ScriptChildLike
}

interface NormalizedSkillScript {
  args: string[]
  skillId: string
  scriptPath: string
  normalizedPathArgs: Record<string, string>
}

export class SkillScriptBoundaryError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'SkillScriptBoundaryError'
  }
}

function hasParentTraversal(value: string): boolean {
  return value.split(/[\\/]+/).some(part => part === '..')
}

function isUriLike(value: string): boolean {
  if (/^[A-Za-z]:[\\/]/.test(value)) return false
  return /^[A-Za-z][A-Za-z\d+.-]*:/i.test(value)
}

/** 从不存在的目标向上寻找最近存在祖先，realpath 后再做 cwd 包含性判断。
 * 单独检查悬空 symlink/junction：其 realpath 会报 ENOENT，直接上溯会漏掉外指目标。 */
function nearestExistingRealPath(path: string, boundary: string, seen = new Set<string>()): string | null {
  let current = path
  for (;;) {
    if (seen.has(current)) return null
    seen.add(current)
    try {
      const real = realpathSync(current)
      return pathIsWithin(boundary, real) ? real : null
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code !== 'ENOENT' && code !== 'ENOTDIR') return null
      try {
        if (lstatSync(current).isSymbolicLink()) {
          const target = readlinkSync(current)
          const targetPath = isAbsolute(target) ? resolve(target) : resolve(dirname(current), target)
          return nearestExistingRealPath(targetPath, boundary, seen)
        }
      } catch {
        // lstat/readlink 发生竞态或权限故障时继续上溯；最外层 realpath 仍会 fail-closed。
      }
      const parent = dirname(current)
      if (parent === current) return null
      current = parent
    }
  }
}

interface SkillScriptContext {
  skillDir: string
  policy: SkillScriptPolicy
}

function findSkillScriptContext(scriptPath: string): SkillScriptContext | null {
  let current = dirname(resolve(scriptPath))
  for (;;) {
    if (existsSync(join(current, 'SKILL.md'))) {
      return { skillDir: current, policy: readSkillScriptPolicySync(current) }
    }
    const parent = dirname(current)
    if (parent === current) return null
    current = parent
  }
}

function declarationMatches(declaration: SkillScriptDeclaration, relativePaths: string[]): boolean {
  return relativePaths.includes(declaration.path.replace(/\\/g, '/'))
}

interface RuntimePathSpec {
  indices: Set<number>
  positionals: boolean
  pathOptions: Set<string>
  readPathOptions: Set<string>
  scalarOptions: Set<string>
  pathOptionArity: Map<string, number>
  readPathOptionArity: Map<string, number>
  scalarOptionArity: Map<string, number>
  commands: Map<string, RuntimePathSpec>
}

function runtimePathSpec(raw: SkillScriptDeclaration['pathArgs']): RuntimePathSpec {
  if (Array.isArray(raw)) {
    return {
      indices: new Set(raw),
      positionals: false,
      pathOptions: new Set(),
      readPathOptions: new Set(),
      scalarOptions: new Set(),
      pathOptionArity: new Map(),
      readPathOptionArity: new Map(),
      scalarOptionArity: new Map(),
      commands: new Map(),
    }
  }
  const commands = new Map<string, RuntimePathSpec>()
  for (const [command, commandSpec] of Object.entries(raw?.commands ?? {})) {
    commands.set(command, runtimePathSpec(commandSpec))
  }
  return {
    indices: new Set(raw?.indices ?? []),
    positionals: raw?.positionals === true,
    pathOptions: new Set(raw?.pathOptions ?? []),
    readPathOptions: new Set(raw?.readPathOptions ?? []),
    scalarOptions: new Set(raw?.scalarOptions ?? []),
    pathOptionArity: new Map(Object.entries(raw?.pathOptionArity ?? {})),
    readPathOptionArity: new Map(Object.entries(raw?.readPathOptionArity ?? {})),
    scalarOptionArity: new Map(Object.entries(raw?.scalarOptionArity ?? {})),
    commands,
  }
}

function pathSpec(declaration: SkillScriptDeclaration | undefined): RuntimePathSpec {
  return runtimePathSpec(declaration?.pathArgs)
}

/**
 * 按 argv 首个子命令选中路径规格，同时回报「已被子命令占用的前缀长度」。
 *
 * 前缀长度是 positionals 扫描的起点修正：经 commands[子命令] 命中时，args[0] 就是子命令本身，
 * 不是路径。若不回报这层信息，`positionals: true` 会把子命令词也送进路径裁决——
 * 某技能脚本的 `split` 子命令会被当成路径参数（解析到 cwd/split 不存在）而报
 * 「realpath 不在当前会话 cwd」，技能正文里写着「逐段处理用 split 前缀」却永远调不通。
 * 命中 commands.default 或顶层规格时前缀为 0（args[0] 是真路径，照常裁决）。
 */
function selectPathSpec(spec: RuntimePathSpec, args: string[]): { spec: RuntimePathSpec; commandArgCount: number } {
  const command = spec.commands.get(args[0] ?? '')
  if (command) return { spec: command, commandArgCount: 1 }
  return { spec: spec.commands.get('default') ?? spec, commandArgCount: 0 }
}

function normalizePathArgument(raw: string, cwd: string, boundary: string, index: number): string {
  if (!raw.trim() || raw.includes('\0')) throw new SkillScriptBoundaryError(`脚本路径参数无效: args[${index}]`)
  if (isUriLike(raw)) throw new SkillScriptBoundaryError(`脚本路径参数不能是 URL: args[${index}]=${raw}`)
  if (hasParentTraversal(raw)) throw new SkillScriptBoundaryError(`脚本路径参数禁止包含 ..: args[${index}]=${raw}`)

  const nativeAbsolute = isAbsolute(raw)
  if (!nativeAbsolute && raw.includes(':')) {
    throw new SkillScriptBoundaryError(`脚本路径参数不允许冒号: args[${index}]=${raw}`)
  }
  const windowsAbsolute = win32.isAbsolute(raw)
  if (windowsAbsolute && !nativeAbsolute) {
    throw new SkillScriptBoundaryError(`脚本路径参数为不受支持的绝对路径: args[${index}]=${raw}`)
  }
  const absolute = nativeAbsolute ? resolve(raw) : resolve(cwd, raw)
  if (nearestExistingRealPath(absolute, boundary) === null) {
    throw new SkillScriptBoundaryError(`脚本路径参数经 realpath 越出当前会话 cwd: args[${index}]=${raw}`)
  }
  let normalized: string
  try {
    const realTarget = realpathSync(absolute)
    normalized = pathIsWithin(boundary, realTarget)
      ? relative(boundary, realTarget)
      : relative(resolve(cwd), absolute)
  } catch {
    normalized = relative(resolve(cwd), absolute)
  }
  return normalized.split(sep).join('/') || '.'
}

function normalizeDeclaredArgs(
  args: string[],
  declaration: SkillScriptDeclaration | undefined,
  cwd: string,
  boundary: string,
): { args: string[]; normalizedPathArgs: Record<string, string> } {
  const { spec, commandArgCount } = selectPathSpec(pathSpec(declaration), args)
  if (spec.indices.size === 0 && !spec.positionals && spec.pathOptions.size === 0 && spec.readPathOptions.size === 0) {
    return { args: [...args], normalizedPathArgs: {} }
  }
  const result = [...args]
  const normalizedPathArgs: Record<string, string> = {}
  const markPath = (index: number, rawValue = result[index]): string | null => {
    if (index < 0 || index >= result.length) return null
    const normalized = normalizePathArgument(rawValue, cwd, boundary, index)
    normalizedPathArgs[String(index)] = normalized
    result[index] = normalized
    return normalized
  }
  for (let index = 0; index < result.length; index++) {
    // 子命令前缀不是参数：indices 记的是绝对 argv 下标（可显式点到前缀，如既有 `indices: [1]` 形态），
    // positionals 形态必须跳过前缀，否则子命令词会被当成路径裁决
    if (index < commandArgCount && !spec.indices.has(index)) continue
    const value = result[index]
    if (spec.indices.has(index)) {
      markPath(index)
      continue
    }
    const equalIndex = value.indexOf('=')
    const optionName = equalIndex > 0 ? value.slice(0, equalIndex) : value
    const isWriteOption = spec.pathOptions.has(optionName)
    if (isWriteOption || spec.readPathOptions.has(optionName)) {
      const arityMap = isWriteOption ? spec.pathOptionArity : spec.readPathOptionArity
      if (equalIndex > 0) {
        const normalized = markPath(index, value.slice(equalIndex + 1))
        if (normalized !== null) result[index] = `${optionName}=${normalized}`
      } else {
        const arity = arityMap.get(optionName) ?? 1
        for (let offset = 1; offset <= arity; offset++) markPath(index + offset)
        index += arity
      }
      continue
    }
    if (spec.scalarOptions.has(optionName)) {
      const arity = spec.scalarOptionArity.get(optionName) ?? 1
      index += equalIndex < 0 ? arity : Math.max(0, arity - 1)
      continue
    }
    if (spec.positionals && !value.startsWith('-')) markPath(index)
  }
  return { args: result, normalizedPathArgs }
}

/** 扩展名白名单（limits.skillScriptExtensions 单一来源）：技能包上下文与显式放行的通用执行共用 */
function assertAllowedScriptExtension(scriptPath: string, skillId: string): void {
  if (C().limits.skillScriptExtensions.some(extension => scriptPath.toLowerCase().endsWith(extension))) return
  const scope = skillId ? `skill=${skillId} ` : ''
  throw new SkillScriptBoundaryError(`技能脚本扩展名不在允许范围: ${scope}script=${scriptPath}`)
}

function prepareSkillScript(options: RunSkillScriptOptions): NormalizedSkillScript {
  const scriptPath = resolve(options.scriptPath)
  const context = findSkillScriptContext(scriptPath)
  if (!context) {
    // 无技能包上下文默认 fail-closed：通用子进程能力只在显式放行时保留（单测与宿主内部
    // 受控路径），缺省拒绝——否则 SKILL.md 事后被删除/移动会让同一条调用路径静默落入
    // 不设防分支。通用执行仍保留扩展名白名单这一道最小闸门。
    if (options.allowUnmanagedScript !== true) {
      throw new SkillScriptBoundaryError(`脚本不在技能包内（未找到 SKILL.md）: ${scriptPath}`)
    }
    assertAllowedScriptExtension(scriptPath, '')
    return { args: [...options.args], skillId: '', scriptPath: options.scriptPath, normalizedPathArgs: {} }
  }
  const { skillDir, policy } = context
  if (policy.invalid) throw new SkillScriptBoundaryError(`技能脚本清单声明无效: skill=${policy.skillId}`)
  if (!policy.declared) throw new SkillScriptBoundaryError(`技能包未声明可执行脚本: skill=${policy.skillId}`)
  assertAllowedScriptExtension(scriptPath, policy.skillId)
  let realSkillDir: string
  let realScript: string
  try {
    realSkillDir = realpathSync(skillDir)
    realScript = realpathSync(scriptPath)
  } catch (error) {
    if (error instanceof SkillScriptBoundaryError) throw error
    throw new SkillScriptBoundaryError(`技能包或脚本无法解析: skill=${policy.skillId} script=${scriptPath}`)
  }
  let scriptIsFile = false
  try {
    scriptIsFile = statSync(realScript).isFile()
  } catch {
    scriptIsFile = false
  }
  if (!pathIsWithin(realSkillDir, realScript) || !scriptIsFile) {
    throw new SkillScriptBoundaryError(`脚本不存在或越出技能包目录: skill=${policy.skillId} script=${scriptPath}`)
  }
  const skillsParent = dirname(skillDir)
  if (basename(skillsParent) === C().paths.skillsDir) {
    const realSkillsRoot = realpathSync(skillsParent)
    if (!pathIsWithin(realSkillsRoot, realSkillDir)) {
      throw new SkillScriptBoundaryError(`技能包目录越出 skills 根: skill=${policy.skillId} dir=${skillDir}`)
    }
  }
  const lexicalRelative = relative(skillDir, scriptPath).split(sep).join('/')
  const realRelative = relative(realSkillDir, realScript).split(sep).join('/')
  const declaration = policy.declarations.find(item => declarationMatches(item, [lexicalRelative, realRelative]))
  if (policy.declared && !declaration) {
    throw new SkillScriptBoundaryError(`脚本未在技能包清单中声明: skill=${policy.skillId} script=${lexicalRelative}`)
  }
  const { spec } = selectPathSpec(pathSpec(declaration), options.args)
  const hasPathConstraints = options.args.length > 0
    && (spec.indices.size > 0 || spec.positionals || spec.pathOptions.size > 0 || spec.readPathOptions.size > 0)
  let boundary = resolve(options.cwd)
  if (hasPathConstraints) {
    try {
      boundary = realpathSync(options.cwd)
    } catch {
      throw new SkillScriptBoundaryError(`当前会话 cwd 无法解析: ${options.cwd}`)
    }
  }
  // 全部声明型路径参数一律经工作空间围栏归一化（外部源收编已搬进宿主侧 import-collect，
  // 不再有需要跳过归一化的宿主调用面）：模型与技能脚本给出的路径必须落在 cwd 内。
  const normalized = normalizeDeclaredArgs(options.args, declaration, options.cwd, boundary)
  // 权限域第三道执法：cwd 围栏只保证「不出工作空间」，声明型路径参数再过代理权限矩阵。
  // pathOptions（--out 之类）按写裁决，其余声明路径（位置参数 / indices）按读裁决。
  // 未声明为路径的参数不参与（脚本内部 I/O 无法静态判定，边界已在 defaults/AGENTS.md 明示）。
  if (options.authorizePathArg) {
    const writeIndices = new Set<number>()
    for (let index = 0; index < normalized.args.length; index++) {
      const value = normalized.args[index]
      const equalIndex = value.indexOf('=')
      const optionName = equalIndex > 0 ? value.slice(0, equalIndex) : value
      if (!spec.pathOptions.has(optionName)) continue
      if (equalIndex > 0) writeIndices.add(index)
      else {
        const arity = spec.pathOptionArity.get(optionName) ?? 1
        for (let offset = 1; offset <= arity; offset++) writeIndices.add(index + offset)
        index += arity
      }
    }
    for (const [rawIndex, relativePath] of Object.entries(normalized.normalizedPathArgs)) {
      options.authorizePathArg(relativePath, writeIndices.has(Number(rawIndex)) ? 'write' : 'read')
    }
  }
  return {
    args: normalized.args,
    skillId: policy.skillId,
    scriptPath: realScript,
    normalizedPathArgs: normalized.normalizedPathArgs,
  }
}

function errorTextOf(error: unknown): string {
  return describeError(error)
}

function logRejectedScript(options: RunSkillScriptOptions, error: unknown): void {
  console.warn(`[skill-script-runner] 拒绝执行 skill=${findSkillScriptContext(options.scriptPath)?.policy.skillId ?? ''} script=${options.scriptPath} cwd=${options.cwd} args=${JSON.stringify(options.args)} reason=${errorTextOf(error)}`)
}

/**
 * 执行一个技能脚本并聚合输出：「进程退出 + stdout/stderr 均 end」后才 settle（不丢尾部输出）。
 * 超时 kill 并 reject 中文错误；非零退出码照常 resolve（exitCode 供调用方呈现，
 * 脚本失败信息在 stderr 里交模型自行判断）。
 */
export function runSkillScript(options: RunSkillScriptOptions): Promise<SkillScriptOutcome> {
  let prepared: NormalizedSkillScript
  try {
    prepared = prepareSkillScript(options)
  } catch (error) {
    logRejectedScript(options, error)
    return Promise.reject(error)
  }
  const { scriptPath, args, skillId, normalizedPathArgs } = prepared
  const { cwd, timeoutMs, maxOutputBytes } = options
  const fork = options.fork ?? defaultFork
  const { promise, resolve, reject } = Promise.withResolvers<SkillScriptOutcome>()
  console.log(`[skill-script-runner] 校验通过 skill=${skillId} script=${scriptPath} cwd=${cwd} args=${JSON.stringify(args)} normalizedPathArgs=${JSON.stringify(normalizedPathArgs)}`)
  let child: ScriptChildLike
  try {
    child = fork(scriptPath, args, {
      cwd,
      env: buildScriptEnv(),
      stdio: ['ignore', 'pipe', 'pipe'],
    })
  } catch (err) {
    reject(new Error(`技能脚本启动失败: ${errorTextOf(err)}`))
    return promise
  }
  const stdout = createCollector(maxOutputBytes)
  const stderr = createCollector(maxOutputBytes)
  let settled = false
  let exited = false
  let exitCode: number | null = null
  // 流缺失（stdio 未接管道）视为已结束；否则等各自的 'end' 事件
  let stdoutEnded = child.stdout === null
  let stderrEnded = child.stderr === null
  // settle 三条件（timeout/settleIfComplete/error）共用的置位+释放定时器样板，单点收敛防新增分支漏 clear
  const markSettled = (): void => {
    settled = true
    clearTimeout(timer)
  }
  const timer = setTimeout(() => {
    if (settled) return
    markSettled()
    // 超时终止留痕：日志此前只有启动记录，脚本被杀/kill 失败无迹可查（排障断链）
    console.warn(`[skill-script-runner] 脚本执行超时 skill=${skillId} script=${scriptPath} cwd=${cwd} normalizedPathArgs=${JSON.stringify(normalizedPathArgs)} timeoutMs=${timeoutMs}`)
    try { child.kill() } catch (err) {
      console.warn(`[skill-script-runner] 超时终止 kill 失败 skill=${skillId} script=${scriptPath}`, err)
    }
    reject(new Error(`技能脚本执行超时（${timeoutMs}ms），已终止`))
  }, timeoutMs)
  // 'exit' 可能先于管道冲刷完成触发：即 exit 即 resolve 会静默丢尾部输出
  //（脚本退出前打印的错误详情正是模型最需要的），三条件齐备才 settle
  const settleIfComplete = (): void => {
    if (settled || !exited || !stdoutEnded || !stderrEnded) return
    markSettled()
    console.log(`[skill-script-runner] 执行完成 skill=${skillId} script=${scriptPath} cwd=${cwd} exitCode=${exitCode} normalizedPathArgs=${JSON.stringify(normalizedPathArgs)}`)
    resolve({ exitCode, stdout: stdout.text(), stderr: stderr.text() })
  }
  child.stdout?.on('data', chunk => stdout.push(chunk))
  child.stderr?.on('data', chunk => stderr.push(chunk))
  child.stdout?.on('end', () => { stdoutEnded = true; settleIfComplete() })
  child.stderr?.on('end', () => { stderrEnded = true; settleIfComplete() })
  child.on('error', err => {
    if (settled) return
    markSettled()
    reject(new Error(`技能脚本进程错误: ${err.message}`))
  })
  child.on('exit', code => {
    if (settled) return
    exited = true
    exitCode = code
    settleIfComplete()
  })
  return promise
}
