// ink-mind CLI（headless 入口，`<应用二进制> --cli <命令>`）：不创建窗口，复用主进程模块
// 完成「工作空间级操作 + 一次性代理任务 + 流水线运行」，让 CLI 与 GUI 共用同一工作空间、
// 同一配置与同一会话/工具/流水线内核。
//
// 命令面（`inkmind --help` 打印同一份清单）：
//   config path                        工作空间根与关键配置文件路径（JSON）
//   config dump                        应用常量关键段（JSON；排障用）
//   novel list                         列出小说（id/名称/作者/导入态/目录）
//   novel create <名称> [--author <作者>]
//   novel delete <id> [--keep-files]
//   novel export <id> [--out <路径>] [--force]
//                                      整书导出为单 txt（缺省 <当前目录>/<书名>.txt）
//   novel import <路径...> [--agent <id>] [--json]
//                                      导入外部小说（与弹窗「确定导入」等价：授权登记 + 全局助手一轮对话）
//   skills list                        已安装技能与启用态
//   skills install <目录>               从目录安装技能包
//   skills remove <id>                 卸载技能
//   skills disable <id> / enable <id>  停用 / 恢复启用
//   pipeline list <小说 id>             列出该小说的流水线定义
//   pipeline run <小说 id> <流水线 id> [--input <文本>] [--limit <N>] [--from <M>] [--only all|missing|unsatisfied] [--json]
//                                      运行流水线直到终态（无人值守，产物直写 + 版本快照）
//   pipeline runs <小说 id>             最近运行记录
//   pipeline status <小说 id> <runId>   运行状态（内存态优先，终态读记录）
//   pipeline pause <小说 id> <runId> [--force]   优雅暂停/强制暂停在途运行
//   pipeline resume <小说 id> <runId>   恢复暂停的运行
//   pipeline abort <小说 id> <runId>    中止在途运行
//   pipeline retry-failed <小说 id> <runId>  以来源运行的失败/中断/跳过单元重跑一轮
//   run "<任务>" [--agent <id>] [--novel <id>] [--json]
//                                      以指定代理执行一次性任务；正文流式打印，工具与错误走 stderr；
//                                      --json 输出按行 NDJSON 事件（text/tool/error/final）
//   version                            版本号
//
// 无命令且 stdin 为交互终端时进入交互式 shell（一行一条命令，help/exit）；否则打印用法。
//
// 退出码：0 成功；1 业务失败（中文原因写 stderr）；2 用法错误；3 流水线停在暂停态。
import { existsSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { C } from '../shared/app-config.js'
import { currentSessionSandboxMode } from './agent/sandbox-enforcement.js'
import { isSafeRelativePath } from '../shared/rel-path.js'
import { INKMIND_DIR } from '../shared/protocol.js'
import { agentLabels } from '../shared/types/agent.js'
import type { UsageFeature } from '../shared/types/usage.js'
import type { PipelineRunParams, PipelineProgressPayload, PipelineUnitResult, PipelineUnitStartPayload, PipelineUnitErrorPayload, PipelineUnitStatus } from '../shared/types/pipeline.js'
import { getAppConfigPath, getWorkspaceRoot } from './fs/workspace-init.js'
import { createNovel, deleteNovel, listNovels, listNovelRecords, getNovelRecord, validateAuthorName, validateNovelDisplayName } from './fs/novel-ops.js'
import { findNovelDeletionBlockReason } from './fs/novel-busy-guard.js'
import { collectBookChapters, writeBookTxt } from './fs/book-export.js'
import { sanitizeFileName } from './fs/transfer.js'
import { listCustomAgents } from './fs/custom-agent-store.js'
import { installSkillsFromDirectory, listSkillFiles, loadDisabledSkills, setSkillDisabled, uninstallSkill } from './skills/skills-manager.js'
import { resolveAppVersion } from './app-version.js'
import { describeModelFailure } from './agent/model-failure-text.js'
import { buildAgentPersona } from './agent/agent-presets.js'
import { createDshSession, getDshRuntime, promptWithContinuation } from './agent/dsh-runtime.js'
import { writeAgentFile, WriteOkHistoryFailedError } from './agent/agent-write.js'
import { readTextIfExists } from './fs/read-text.js'
import { filesystemPathKey } from './fs/workspace-path-guard.js'
import { resolveImportSources } from './agent/import-staging.js'
import { registerImportIntent } from './agent/global-mount-registry.js'
import { assertAgentScopeForList, assertAgentScopeForNovel } from './ipc/agent-scope.js'
import { requireSafeId } from './ipc/validation.js'
import { assertBlockAgentsRegistered, assertPipelineRunInput, createAuthoringPlan, listPipelines, getPipeline } from './pipeline/definition-store.js'
import { compilePlan } from './pipeline/compile.js'
import { Engine } from './pipeline/engine.js'
import { abortPipeline, ensurePipelineStartAllowed, pausePipeline, resumePipeline, startPipeline, type RunHandle } from './pipeline/command-bus.js'
import { newRunId, readRun, stripRunConversations } from './pipeline/records.js'
import { listRunsWithLive } from './pipeline/run-query.js'
import { writeLog } from './logger.js'
import type { WindowManager } from './window-manager.js'

import { describeError } from '../shared/error-text.js'
interface CliIo {
  /** 整行输出（实现侧补换行） */
  stdout: (line: string) => void
  stderr: (line: string) => void
  /** 原样流式输出（正文增量；缺省回落 stdout，测试可捕获） */
  raw?: (chunk: string) => void
  /** 交互式行读取（REPL；缺省 = 非交互：REPL 不启动） */
  readLine?: (prompt: string) => Promise<string | null>
}

const USAGE = [
  'inkmind —— 墨灵命令行（与桌面端共用同一工作空间与配置）',
  '',
  '用法：inkmind <命令> [参数...]（无命令且终端交互时进入交互式 shell）',
  '',
  '  config path                        工作空间根与关键配置文件路径（JSON）',
  '  config dump                        应用常量关键段（JSON）',
  '  novel list                         列出小说',
  '  novel create <名称> [--author <作者>]',
  '  novel delete <id> [--keep-files]',
  '  novel export <id> [--out <路径>] [--force]',
  '                                     整书导出为单 txt（缺省 <当前目录>/<书名>.txt）',
  '  novel import <路径...> [--agent <id>] [--json]',
  '                                     导入外部小说（与弹窗「确定导入」等价）',
  '  skills list                        已安装技能与启用态',
  '  skills install <目录>',
  '  skills remove <id>',
  '  skills disable <id> / enable <id>',
  '  pipeline list <小说 id>             列出该小说的流水线定义',
  '  pipeline run <小说 id> <流水线 id> [--input <文本>] [--limit <N>] [--from <M>] [--only all|missing|unsatisfied] [--json]',
  '  pipeline runs <小说 id>             最近运行记录',
  '  pipeline pause <小说 id> <runId> [--force]  暂停运行',
  '  pipeline resume <小说 id> <runId>   继续已暂停的运行',
  '  pipeline abort <小说 id> <runId>    中止运行',
  '  pipeline retry-failed <小说 id> <runId>  以来源运行的失败/中断/跳过单元重跑一轮',
  '  pipeline status <小说 id> <runId>   运行状态（内存态优先）',
  '  run "<任务>" [--agent <id>] [--novel <id>] [--json]',
  '  version',
  '',
  '  退出码：0 成功 / 1 业务失败 / 2 用法错误 / 3 流水线停在暂停态',
].join('\n')

/** 参数解析：位置参数 + `--键 值` / `--开关`（布尔） */
export function parseCliArgs(argv: readonly string[]): { positional: string[]; flags: Map<string, string | true> } {
  const positional: string[] = []
  const flags = new Map<string, string | true>()
  for (let index = 0; index < argv.length; index++) {
    const token = argv[index]
    if (token.startsWith('--')) {
      // `--键=值` 形态先解析：值以 `--` 开头或为空串（如 --input "--force"、--input=）时，
      // 「下一个 token」判定会把值吞成布尔开关或落到 requireStringFlag 报「需要取值」，
      // 等号形态是这类取值的唯一表达方式
      const eq = token.indexOf('=')
      if (eq > 2) {
        flags.set(token.slice(2, eq), token.slice(eq + 1))
        continue
      }
      const key = token.slice(2)
      const next = argv[index + 1]
      if (next !== undefined && !next.startsWith('--')) {
        flags.set(key, next)
        index += 1
      } else {
        flags.set(key, true)
      }
      continue
    }
    positional.push(token)
  }
  return { positional, flags }
}

/**
 * 交互行分词：空白切分 + 引号分组（`run "任务 文本"`、`--out "C:/我的 目录/书.txt"` 同级支持）。
 * 未闭合引号按到行尾处理（宽松：交互场景下补一个引号即整行报用法错误反而更难用）。
 */
export function tokenizeCliLine(line: string): string[] {
  const tokens: string[] = []
  let current = ''
  let quote: '"' | "'" | null = null
  let hasToken = false
  for (const char of line) {
    if (quote) {
      if (char === quote) {
        quote = null
        continue
      }
      current += char
      hasToken = true
      continue
    }
    if (char === '"' || char === "'") {
      quote = char
      hasToken = true
      continue
    }
    if (char === ' ' || char === '\t') {
      if (hasToken) {
        tokens.push(current)
        current = ''
        hasToken = false
      }
      continue
    }
    current += char
    hasToken = true
  }
  if (hasToken) tokens.push(current)
  return tokens
}

class CliUsageError extends Error {}

async function requireRoot(): Promise<string> {
  const root = await getWorkspaceRoot()
  if (!root) throw new Error('工作空间未初始化：请先打开桌面端选择工作空间目录，或复制桌面端配置后重试')
  return root
}

function requirePositional(positional: string[], index: number, label: string): string {
  const value = positional[index]
  if (!value) throw new CliUsageError(`缺少${label}`)
  return value
}

function requireStringFlag(flags: Map<string, string | true>, key: string, label: string): string | undefined {
  const raw = flags.get(key)
  if (raw === undefined) return undefined
  if (raw === true || !raw.trim()) throw new CliUsageError(`${label} 需要取值`)
  return raw
}

/** 布尔开关解析：`--flag` / `--flag=true` / `--flag=false`；其它取值报用法错误，不得静默按 false 处理 */
function booleanFlag(flags: Map<string, string | true>, key: string): boolean {
  const raw = flags.get(key)
  if (raw === undefined) return false
  if (raw === true) return true
  const value = raw.trim().toLowerCase()
  if (value === 'true') return true
  if (value === 'false') return false
  throw new CliUsageError(`--${key} 只接受布尔开关（true/false），收到：${raw}`)
}

/** 未知参数校验：拼错/不适用于该子命令的开关一律报用法错误，避免静默忽略造成危险默认行为 */
function requireAllowedFlags(label: string, flags: Map<string, string | true>, allowed: readonly string[]): void {
  const allowedSet = new Set(allowed)
  for (const key of flags.keys()) {
    if (!allowedSet.has(key)) throw new CliUsageError(`${label} 不支持参数 --${key}`)
  }
}

function truncateForCli(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length > max ? `${flat.slice(0, max)}…` : flat
}

async function commandConfig(positional: string[], flags: Map<string, string | true>, io: CliIo): Promise<number> {
  const sub = positional[0]
  requireAllowedFlags(`config ${sub ?? ''}`.trim(), flags, [])
  if (sub === 'path') {
    const root = await requireRoot()
    const inkmindDir = join(root, INKMIND_DIR)
    io.stdout(JSON.stringify({
      workspaceRoot: root,
      inkmindDir,
      appConfig: getAppConfigPath(),
      settingsFile: join(inkmindDir, C().paths.settingsFile),
      agentPresetsFile: join(inkmindDir, C().paths.agentPresetsFile),
      modelsFile: join(inkmindDir, C().paths.modelsFile),
      modelBindingsFile: join(inkmindDir, C().paths.modelBindingsFile),
      skillsDir: join(inkmindDir, C().paths.skillsDir),
      agentsDir: join(inkmindDir, C().paths.agentDir),
      authFile: join(inkmindDir, C().paths.localDir, C().paths.authFile),
    }, null, 2))
    return 0
  }
  if (sub === 'dump') {
    const constants = C()
    io.stdout(JSON.stringify({
      app: { name: constants.app.name, appId: constants.app.appId },
      workspaceRoot: await getWorkspaceRoot(),
      agents: Object.keys(constants.agents.labels),
      builtinTools: constants.builtinTools.tools.map(tool => ({ id: tool.id, toolName: tool.toolName })),
      workspaceWatch: constants.workspaceWatch,
    }, null, 2))
    return 0
  }
  void flags
  throw new CliUsageError(`未知的 config 子命令：${sub ?? '(空)'}`)
}

async function commandNovel(positional: string[], flags: Map<string, string | true>, io: CliIo): Promise<number> {
  const sub = positional[0]
  const allowedBySub: Record<string, readonly string[]> = {
    list: [], create: ['author'], delete: ['keep-files'], export: ['out', 'force'], import: ['agent', 'json'],
  }
  requireAllowedFlags(`novel ${sub ?? ''}`.trim(), flags, allowedBySub[sub ?? ''] ?? [])
  if (sub === 'import') return await commandNovelImport(positional, flags, io)
  const root = await requireRoot()
  const recordsPath = getAppConfigPath()
  if (sub === 'list') {
    const novels = await listNovels(root, recordsPath)
    io.stdout(JSON.stringify(novels.map(novel => ({
      id: novel.id, name: novel.name, author: novel.author ?? null,
      importState: novel.importState ?? null, chapters: novel.chapterCount, path: novel.path,
    })), null, 2))
    return 0
  }
  if (sub === 'create') {
    const name = validateNovelDisplayName(requirePositional(positional, 1, '书名'))
    const author = requireStringFlag(flags, 'author', '--author')
    const novel = await createNovel(root, { name, ...(author ? { author: validateAuthorName(author) } : {}) }, recordsPath)
    io.stdout(JSON.stringify({ id: novel.id, name: novel.name, path: novel.path }, null, 2))
    return 0
  }
  if (sub === 'delete') {
    const id = requirePositional(positional, 1, '小说 id')
    const keepFiles = booleanFlag(flags, 'keep-files')
    // 在途任务守卫与列表页删除同族（novel-busy-guard）：CLI 进程看不见桌面端的内存登记，
    // 按磁盘事实裁决——记录态 importing（任一进程的在途导入）与跨进程流水线租约（心跳存活）；
    // 记录不存在交给 deleteNovel 按既有口径报「小说不存在」
    const record = await getNovelRecord(root, id, recordsPath)
    if (record) {
      const reason = await findNovelDeletionBlockReason(record, null)
      if (reason) throw new Error(reason)
    }
    await deleteNovel(root, id, !keepFiles, recordsPath)
    io.stdout(JSON.stringify({ deleted: id, filesRemoved: !keepFiles }))
    return 0
  }
  if (sub === 'export') {
    const id = requirePositional(positional, 1, '小说 id')
    const novel = await getNovelRecord(root, id, recordsPath)
    if (!novel) throw new Error(`未找到小说：${id}`)
    const chapters = await collectBookChapters(novel.path)
    if (chapters.length === 0) throw new Error('正文为空：没有可导出的章节')
    const outRaw = requireStringFlag(flags, 'out', '--out')
    const fallbackName = `${sanitizeFileName(novel.name, novel.id)}.txt`
    const outPath = resolve(outRaw ?? join(process.cwd(), fallbackName))
    if (existsSync(outPath)) {
      if (statSync(outPath).isDirectory()) throw new Error(`导出目标不能是目录：${outPath}`)
      if (!booleanFlag(flags, 'force')) throw new Error(`导出目标已存在：${outPath}（加 --force 覆盖）`)
    }
    await writeBookTxt(outPath, novel.name, chapters)
    io.stdout(JSON.stringify({ exported: outPath, novel: novel.id, chapters: chapters.length }))
    return 0
  }
  throw new CliUsageError(`未知的 novel 子命令：${sub ?? '(空)'}`)
}

/** 导入外部小说（与弹窗「确定导入」等价）：来源授权登记到随后对话轮同键 + 全局助手一轮对话。
 *  导入本体（建匿名书 / 全量复制 / 识别书名 / 搬运正文 / 归纳设计层 / 收口）由模型在对话内完成。 */
async function commandNovelImport(positional: string[], flags: Map<string, string | true>, io: CliIo): Promise<number> {
  const sources = await resolveImportSources(positional.slice(1))
  const root = await requireRoot()
  const agentDir = join(root, INKMIND_DIR)
  const requested = requireStringFlag(flags, 'agent', '--agent')
  const agentId = await resolveCliListAgent(agentDir, requested)
  // 授权登记键与随后的对话轮同键（会话层 historyKey = agent:<id>）：键不一致时
  // import_novel 的授权闸门找不到登记，导入第一步就会被拒
  const historyKey = `${C().paths.agentSessionPrefix}${agentId}`
  registerImportIntent(historyKey, sources)
  writeLog('info', 'main', `[cli] 导入授权登记 源=${sources.length} agent=${agentId}`)
  // 与设置页弹窗同口径用「、」分隔多条来源：路径内部可以含空格，空格分隔会让模型
  // 无法判断「C:\My Docs\a.txt C:\b.txt」是一条还是两条来源。
  const text = C().novelImport.assistantTemplate.replaceAll('{sources}', () => sources.join('、'))
  return await runCliTask(io, {
    text, agentId,
    novelId: C().globalAssistant.sessionId,
    cwd: root,
    hostSurface: 'list',
    json: booleanFlag(flags, 'json'),
    feature: 'global-assistant',
  })
}

/** 代理 ID 是否已注册（内置 labels ∪ 工作空间自定义代理），与 IPC requireAgentId 同口径 */
async function isKnownCliAgent(agentDir: string, agentId: string): Promise<boolean> {
  return Object.hasOwn(agentLabels(), agentId)
    || (await listCustomAgents(agentDir)).some(item => item.id === agentId)
}

/** 列表页代理解析（CLI 导入）：注册表口径校验 + 作用域裁决（novel 域代理在列表页一律拒绝） */
async function resolveCliListAgent(agentDir: string, requested: string | undefined): Promise<string> {
  const agentId = requested ?? C().globalAssistant.agentId
  if (!(await isKnownCliAgent(agentDir, agentId))) throw new Error('全局助手代理无效')
  await assertAgentScopeForList(agentId)
  return agentId
}

async function commandSkills(positional: string[], flags: Map<string, string | true>, io: CliIo): Promise<number> {
  const sub = positional[0]
  requireAllowedFlags(`skills ${sub ?? ''}`.trim(), flags, [])
  const root = await requireRoot()
  const agentDir = join(root, INKMIND_DIR)
  if (sub === 'list') {
    const [skills, disabled] = await Promise.all([listSkillFiles(agentDir), loadDisabledSkills(agentDir)])
    const disabledSet = new Set(disabled)
    io.stdout(JSON.stringify(skills.map(skill => ({
      id: skill.id, name: skill.name, enabled: !disabledSet.has(skill.id), source: skill.source,
    })), null, 2))
    return 0
  }
  if (sub === 'install') {
    const source = requirePositional(positional, 1, '技能目录')
    const result = await installSkillsFromDirectory(agentDir, source)
    io.stdout(JSON.stringify({ installed: result.installed.map(skill => skill.id), skipped: result.skipped }, null, 2))
    return 0
  }
  if (sub === 'remove') {
    const id = requirePositional(positional, 1, '技能 id')
    await uninstallSkill(agentDir, id)
    io.stdout(JSON.stringify({ removed: id }))
    return 0
  }
  if (sub === 'disable' || sub === 'enable') {
    const id = requirePositional(positional, 1, '技能 id')
    await setSkillDisabled(agentDir, id, sub === 'disable')
    io.stdout(JSON.stringify({ id, enabled: sub === 'enable' }))
    return 0
  }
  void flags
  throw new CliUsageError(`未知的 skills 子命令：${sub ?? '(空)'}`)
}

/** 一次性代理任务会话的公共装配（run 与 novel import 共用） */
interface CliTaskOptions {
  text: string
  agentId: string
  novelId: string
  cwd: string
  hostSurface: 'list' | 'novel'
  json: boolean
  feature: UsageFeature
}

async function runCliTask(io: CliIo, options: CliTaskOptions): Promise<number> {
  const root = await requireRoot()
  const agentDir = join(root, INKMIND_DIR)
  const historyKey = `${C().paths.agentSessionPrefix}${options.agentId}`
  const taskId = `cli-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  await getDshRuntime(agentDir)
  const persona = await buildAgentPersona(agentDir, options.agentId)
  let streamed = 0
  // 观察台账（与对话/委派车道同构，session-manager/global-delegate 同款）：写入基线 =
  // 模型最近一次观察到的内容。来源两类：官方 read 工具每读到一份内容即回报（onRead）、
  // 写成功后以落盘内容回填。没有它，onWrite 的基线会退化为「写入时刻现读盘」——CAS 拿
  // 写入前一微秒的磁盘跟自己比，构造上恒通过；CLI 可与已开桌面端并存（跳过单实例锁），
  // 用户在桌面端的并发编辑会被静默覆盖。台账缺失（模型本轮从未读过该目标）按 null 传下：
  // 未观察的既有文件被 writeAgentFile 拒绝，模型先读一次即可继续。
  const observations = new Map<string, string | null>()
  // 台账键统一按文件系统身份归一（session-manager 同款）：Windows 大小写不敏感文件系统上，
  // 模型以不同大小写拼写读写同一文件时，原始串键会把「已观察」误判成「未观察」而拒写
  const observationKey = (relPath: string): string => filesystemPathKey(relPath)
  const session = await createDshSession({
    agentDir,
    cwd: options.cwd,
    agentId: options.agentId,
    // 权限模式的沙箱轴：CLI 无人值守（approvalExempt 免审批轴），但沙箱是硬约束不是审批——
    // 用户选「仅可查看」时 CLI 不得写盘
    sandboxMode: await currentSessionSandboxMode(),
    scope: { novelId: options.novelId, sessionId: historyKey, taskId, hostSurface: options.hostSurface },
    persona,
    feature: options.feature,
    // CLI 没有审批交互面：manual 模式下直接放行，避免命令在无人应答处挂起
    approvalExempt: true,
    onWrite: async params => {
      if (!isSafeRelativePath(params.relPath)) throw new Error('写入目标路径无效')
      // 基线来源二选一：调用方自带（edit/选区拼接的合并依据，CAS 必须对齐合并输入，
      // 否则并发同目标写入会拿回填后的台账恒通过、静默回滚前一次修改）优先；
      // 否则取观察台账（缺失 = 未观察，按「必须仍不存在」裁决），不做写入时刻现读盘
      const baseline = params.baseline !== undefined ? params.baseline : observations.get(observationKey(params.relPath)) ?? null
      try {
        const written = await writeAgentFile({
          cwd: options.cwd, novelId: options.novelId, relPath: params.relPath, content: params.content,
          agentId: params.agentId, taskId: params.taskId, baseline,
        })
        // 回填取实际落盘内容而非请求内容：正文路径经 prepareBodyText 装配（标题行/缩进/尾随换行）
        // 后与请求内容不同，用请求内容当基线会让同一文件的第二次写入被误判为漂移；
        // 回读失败退回请求内容并留痕（写入已成功，不因回读 IO 故障误报失败）
        let observed = params.content
        try {
          observed = await readTextIfExists(join(written.cwd, written.filePath)) ?? params.content
        } catch (readError) {
          writeLog('warn', 'cli', `cli_write_backfill_read_failed task=${taskId} path=${params.relPath} error=${describeError(readError)}`)
        }
        observations.set(observationKey(params.relPath), observed)
        return { filePath: written.filePath }
      } catch (error) {
        // 部分成功（磁盘已落新内容、仅历史提交失败）：按落盘事实回填再把错误交给模型——
        // 只抛不回填会让下一次写入拿陈旧基线被当成「外部改动」误拒（自己刚写的文件自己写不进去）
        if (error instanceof WriteOkHistoryFailedError) {
          let observed = params.content
          try {
            observed = await readTextIfExists(join(error.cwd, error.fileChange.filePath)) ?? params.content
          } catch (readError) {
            writeLog('warn', 'cli', `cli_write_backfill_read_failed task=${taskId} path=${params.relPath} error=${describeError(readError)}`)
          }
          observations.set(observationKey(params.relPath), observed)
        }
        throw error
      }
    },
    onRead: observation => {
      observations.set(observationKey(observation.relPath), observation.content)
    },
    // 章节事务与直写同口径：基线取观察台账（begin 前未读过 = null，既有章节文件按未观察裁决）
    getWriteBaseline: async relPath => observations.get(observationKey(relPath)) ?? null,
  })
  const unsubscribe = session.subscribe(event => {
    if (event.type === 'text_delta') {
      streamed += event.delta.length
      if (options.json) io.stdout(JSON.stringify({ type: 'text', text: event.delta }))
      else (io.raw ?? io.stdout)(event.delta)
    } else if (options.json && event.type === 'tool_start') {
      io.stdout(JSON.stringify({ type: 'tool', phase: 'start', tool: event.tool }))
    } else if (options.json && event.type === 'tool_end') {
      io.stdout(JSON.stringify({ type: 'tool', phase: 'end', tool: event.tool, success: event.success ?? null }))
    }
  })
  try {
    const outcome = await promptWithContinuation(session, options.text, { hasOutput: () => streamed > 0, aborted: () => false })
    const runError = session.lastRunError()
    if (runError) throw new Error(`模型调用失败：${describeModelFailure(runError)}`)
    if (options.json) io.stdout(JSON.stringify({ type: 'final', interrupted: outcome.interrupted }))
    else if (streamed === 0) io.stdout('')
    else (io.raw ?? io.stdout)('\n')
    return outcome.interrupted ? 1 : 0
  } finally {
    unsubscribe()
    await session.dispose().catch(() => undefined)
  }
}

/** 一次性代理任务：以指定代理在目标小说（缺省第一本）执行一句话任务，正文流式打印 */
async function commandRun(positional: string[], flags: Map<string, string | true>, io: CliIo): Promise<number> {
  requireAllowedFlags('run', flags, ['agent', 'novel', 'json'])
  const text = requirePositional(positional, 0, '任务文本')
  const root = await requireRoot()
  const agentDir = join(root, INKMIND_DIR)
  const requestedAgent = requireStringFlag(flags, 'agent', '--agent')
  const agentId = requestedAgent?.trim() ?? C().agents.generalId
  if (!(await isKnownCliAgent(agentDir, agentId))) throw new Error(`代理无效：${agentId}`)
  const novels = await listNovelRecords(root, getAppConfigPath())
  const novelRaw = requireStringFlag(flags, 'novel', '--novel')
  const novel = typeof novelRaw === 'string' ? novels.find(item => item.id === novelRaw) : novels[0]
  if (typeof novelRaw === 'string' && !novel) throw new Error(`未找到小说：${novelRaw}`)
  // 与 IPC 对话入口同口径的作用域/作品类型裁决：按实际落点（小说域或列表页）裁决代理可见性
  if (novel) await assertAgentScopeForNovel(agentId, novel.kind)
  else await assertAgentScopeForList(agentId)
  return await runCliTask(io, {
    text,
    agentId,
    novelId: novel?.id ?? C().globalAssistant.sessionId,
    cwd: novel?.path ?? root,
    hostSurface: novel ? 'novel' : 'list',
    json: booleanFlag(flags, 'json'),
    feature: 'chat',
  })
}

/** 流水线宿主面（headless）：引擎只消费 register/unregisterBackgroundCwd 与 getWebContents().send；
 *  这里把推送桥到 CLI 输出（人类可读进度行或 NDJSON 事件），不建窗口。 */
function createHeadlessPipelineHost(io: CliIo, json: boolean): WindowManager {
  const send = (channel: string, payload: unknown): void => {
    const channels = C().ipcChannels
    if (channel === channels.PIPELINE_PROGRESS) {
      renderPipelineProgress(payload as PipelineProgressPayload, io, json)
    } else if (channel === channels.PIPELINE_UNIT_START) {
      renderPipelineUnitEvent('start', payload as PipelineUnitEventPayload, io, json)
    } else if (channel === channels.PIPELINE_UNIT_DONE) {
      renderPipelineUnitEvent('done', payload as PipelineUnitEventPayload, io, json)
    } else if (channel === channels.PIPELINE_UNIT_ERROR) {
      renderPipelineUnitEvent('error', payload as PipelineUnitEventPayload, io, json)
    }
  }
  return {
    registerBackgroundCwd: () => {},
    unregisterBackgroundCwd: () => {},
    getWebContents: () => ({ send }),
  } as unknown as WindowManager
}

/** 单元生命周期事件载荷：与渲染层消费的推送面同源（shared/types/pipeline），CLI 侧只声明用到的形态 */
type PipelineUnitEventPayload = Partial<PipelineUnitStartPayload & PipelineUnitErrorPayload> & {
  runId: string
  unitKey: string
  error?: string
  unitStatus?: PipelineUnitStatus
  result?: PipelineUnitResult
}

/** 单元终态渲染：人类模式打一行开始/完成/未完成（失败原因就地可见，不必等整轮 final）；
 *  --json 输出 NDJSON 事件。机器消费面与渲染层同口径（label/itemLabel/agentId/blockPath 随事件下发）。 */
function renderPipelineUnitEvent(kind: 'start' | 'done' | 'error', payload: PipelineUnitEventPayload, io: CliIo, json: boolean): void {
  const unitKey = payload.unitKey
  if (json) {
    const status = payload.result?.status ?? payload.unitStatus
    io.stdout(JSON.stringify({
      type: `unit-${kind}`,
      runId: payload.runId,
      unitKey,
      ...(payload.label ? { label: payload.label } : {}),
      ...(payload.itemLabel ? { itemLabel: payload.itemLabel } : {}),
      ...(payload.agentId ? { agentId: payload.agentId } : {}),
      ...(payload.blockPath?.length ? { blockPath: payload.blockPath } : {}),
      ...(status ? { status } : {}),
      ...(kind === 'error' && payload.error ? { error: payload.error } : {}),
    }))
    return
  }
  if (kind === 'start') {
    const label = payload.itemLabel ?? payload.label
    io.stdout(`[${unitKey}] 开始${label ? `：${truncateForCli(label, 120)}` : ''}`)
  } else if (kind === 'done') {
    io.stdout(`[${unitKey}] 完成`)
  } else {
    io.stdout(`[${unitKey}] 未完成${payload.error ? `：${truncateForCli(payload.error, 160)}` : ''}`)
  }
}

/** 进度渲染：人类可读模式只打事件行（产物是文件，不逐字回显）；--json 输出全量 NDJSON（含正文增量） */
function renderPipelineProgress(payload: PipelineProgressPayload, io: CliIo, json: boolean): void {
  const unitKey = payload.unitKey
  if (json) {
    io.stdout(JSON.stringify({
      type: 'unit',
      runId: payload.runId,
      unitKey,
      ...(payload.separator ? { separator: payload.separator } : {}),
      ...(payload.turn ? { turn: payload.turn.instruction, repair: payload.turn.repair === true } : {}),
      ...(payload.toolEvent ? { tool: payload.toolEvent } : {}),
      ...(payload.fileChange ? { file: payload.fileChange.filePath } : {}),
      ...(payload.textDelta ? { text: payload.textDelta } : {}),
      // 与渲染层消费面同口径（cli.ts 顶部「机器消费面同口径」注释）：思考增量与截断标记
      // 是还原对话流必需的字段，机器消费者拿不到就无法与面板一致
      ...(payload.reasoningDelta ? { reasoning: payload.reasoningDelta } : {}),
      ...(payload.truncated ? { truncated: true } : {}),
    }))
    return
  }
  if (payload.separator) io.stdout(`[${unitKey}] ${payload.separator.trim()}`)
  else if (payload.turn) io.stdout(`[${unitKey}] ${payload.turn.repair === true ? '修复回合' : '新一轮'}：${truncateForCli(payload.turn.instruction, 120)}`)
  else if (payload.toolEvent) io.stdout(`[${unitKey}] 工具 ${payload.toolEvent.tool} ${payload.toolEvent.phase === 'start' ? '开始' : payload.toolEvent.success === false ? '失败' : '完成'}`)
  else if (payload.fileChange) io.stdout(`[${unitKey}] 落盘 ${payload.fileChange.filePath}`)
}

/** 等待流水线到终态/暂停：Ctrl+C 首次优雅暂停、再次中止 */
async function waitPipelineCompletion(handle: RunHandle, ctx: { cwd: string; novelId: string; runId: string; io: CliIo; json: boolean }): Promise<number> {
  const { io, json, cwd, novelId, runId } = ctx
  let sigints = 0
  const onSigint = (): void => {
    sigints += 1
    if (sigints === 1) {
      io.stderr(C().cli.pipelinePausing)
      void handle.pause('graceful')
      return
    }
    if (sigints === 2) {
      io.stderr(C().cli.pipelineAborting)
      handle.abort()
      return
    }
    process.exit(130)
  }
  process.on('SIGINT', onSigint)
  try {
    // 必须等引擎收口（事件、分片与 run.json 都写完）再读记录：轮询 handle.status()
    // 会先看到内存态终态、后等到摘要落盘，成功运行偶发被报成 running 并返回退出码 1。
    await handle.settled()
  } finally {
    process.off('SIGINT', onSigint)
  }
  const run = await readRun(cwd, novelId, runId)
  if (json) {
    io.stdout(JSON.stringify({
      type: 'final',
      run: run
        ? {
            runId, status: run.status, stats: run.stats, terminalReason: run.terminalReason ?? null,
            ...(run.pauseReason ? { pauseReason: run.pauseReason } : {}),
            ...(run.retryAt ? { retryAt: run.retryAt } : {}),
          }
        : { runId, status: 'unknown' },
    }))
  } else {
    io.stdout(`流水线运行 ${runId} 结束：${run?.status ?? '未知'}${run?.terminalReason ? `（${run.terminalReason}）` : ''}`)
  }
  if (run?.status === 'paused') return 3
  return run?.status === 'completed' || run?.status === 'completed_with_warnings' ? 0 : 1
}

async function commandPipeline(positional: string[], flags: Map<string, string | true>, io: CliIo): Promise<number> {
  const sub = positional[0]
  const allowedFlags: Record<string, readonly string[]> = {
    list: [], runs: [], status: [], abort: [],
    pause: ['force'], resume: ['json'], retry_failed: ['json'],
    run: ['input', 'limit', 'from', 'only', 'json'],
  }
  const normalizedSub = sub === 'retry-failed' ? 'retry_failed' : sub ?? ''
  const allowed = new Set(allowedFlags[normalizedSub] ?? [])
  for (const key of flags.keys()) {
    if (!allowed.has(key)) throw new CliUsageError(`pipeline ${sub ?? '(空)'} 不支持参数 --${key}`)
  }
  const root = await requireRoot()
  const agentDir = join(root, INKMIND_DIR)
  const novelId = requirePositional(positional, 1, '小说 id')
  const novel = await getNovelRecord(root, novelId, getAppConfigPath())
  if (!novel) throw new Error(`未找到小说：${novelId}`)
  const cwd = novel.path
  if (sub === 'list') {
    const pipelines = await listPipelines(cwd, novelId)
    io.stdout(JSON.stringify(pipelines.map(pipeline => ({
      id: pipeline.id, name: pipeline.name, description: pipeline.description ?? '', blockCount: pipeline.blocks.length,
      ...(pipeline.authoring ? { authoring: pipeline.authoring } : {}),
    })), null, 2))
    return 0
  }
  if (sub === 'runs') {
    const runs = await listRunsWithLive(cwd, novelId)
    io.stdout(JSON.stringify(runs.map(run => ({
      runId: run.runId, pipelineId: run.pipelineId, status: run.status,
      startedAt: run.startedAt, finishedAt: run.finishedAt ?? null, terminalReason: run.terminalReason ?? null,
      pauseReason: run.pauseReason ?? null, retryAt: run.retryAt ?? null, lastError: run.lastError ?? null,
    })), null, 2))
    return 0
  }
  if (sub === 'status') {
    const runId = requireSafeId(requirePositional(positional, 2, 'runId'), '运行 ID 无效')
    const live = Engine.liveRun(novelId, runId)
    if (live) {
      // 与 IPC 同口径：单元对话按分片另存，状态视图恒不带（一次运行的对话可达数十 MB，
      // 直倾终端会拖垮输出与管道消费方）
      io.stdout(JSON.stringify(stripRunConversations(live), null, 2))
      return 0
    }
    const run = await readRun(cwd, novelId, runId)
    if (!run) throw new Error(`未找到运行：${runId}`)
    io.stdout(JSON.stringify(run, null, 2))
    return 0
  }
  if (sub === 'pause') {
    const runId = requireSafeId(requirePositional(positional, 2, 'runId'), '运行 ID 无效')
    const force = booleanFlag(flags, 'force')
    const paused = await pausePipeline(cwd, novelId, runId, force ? 'force' : 'graceful')
    if (!paused) throw new Error(`未找到在途运行：${runId}`)
    io.stdout(JSON.stringify({ paused }, null, 2))
    return 0
  }
  if (sub === 'resume') {
    const runId = requireSafeId(requirePositional(positional, 2, 'runId'), '运行 ID 无效')
    const json = booleanFlag(flags, 'json')
    const host = createHeadlessPipelineHost(io, json)
    const handle = await resumePipeline({ windowManager: host, cwd, novelId, agentDir }, runId)
    if (!handle) throw new Error(`运行不可继续：${runId}`)
    return await waitPipelineCompletion(handle, { cwd, novelId, runId, io, json })
  }
  if (sub === 'abort') {
    const runId = requireSafeId(requirePositional(positional, 2, 'runId'), '运行 ID 无效')
    const aborted = await abortPipeline(cwd, novelId, runId)
    io.stdout(JSON.stringify({ aborted }, null, 2))
    return aborted ? 0 : 1
  }
  if (sub === 'retry-failed') {
    const sourceRunId = requireSafeId(requirePositional(positional, 2, '来源运行 ID'), '来源运行 ID 无效')
    const source = await readRun(cwd, novelId, sourceRunId)
    if (!source) throw new Error(`未找到运行：${sourceRunId}`)
    const pipeline = await getPipeline(cwd, novelId, source.pipelineId)
    if (!pipeline) throw new Error(`未找到流水线：${source.pipelineId}`)
    // 可重试集合含 skipped：deadline 收口把未起跑单元按 skipped 结算，设计 §3.2 承诺「靠
    // retry-failed 找回」——空工作集/停用导致的 skipped 重跑一次也只是再次跳过，无害
    const retryable = Object.values(source.units).filter(unit => unit.status === 'failed' || unit.status === 'interrupted' || unit.status === 'skipped')
    if (retryable.length === 0) throw new Error('来源运行没有失败、被中断或已跳过的单元')
    await ensurePipelineStartAllowed(cwd, novelId)
    const params: PipelineRunParams = source.params ?? {}
    if (pipeline.authoring) {
      if (!source.authoring) throw new Error('来源运行缺少持续创作状态，无法保留断点历史')
      await assertBlockAgentsRegistered(agentDir, pipeline.blocks)
      assertPipelineRunInput(params)
    }
    const compiled = pipeline.authoring
      ? { plan: createAuthoringPlan() }
      : await compilePlan(pipeline, cwd, params, { agentDir, retryableUnits: retryable })
    const runId = newRunId()
    const json = booleanFlag(flags, 'json')
    const host = createHeadlessPipelineHost(io, json)
    const { handle } = await startPipeline({ windowManager: host, cwd, novelId, agentDir }, {
      runId,
      pipelineId: pipeline.id,
      pipelineName: pipeline.name,
      compiled,
      params,
      ...(pipeline.authoring ? { authoringDefinition: pipeline } : {}),
      reuseFrom: source.units,
      ...(pipeline.authoring ? { reuseAuthoring: source.authoring! } : {}),
    })
    return await waitPipelineCompletion(handle, { cwd, novelId, runId, io, json })
  }
  if (sub === 'run') {
    const pipelineId = requireSafeId(requirePositional(positional, 2, '流水线 id'), '流水线 ID 无效')
    await ensurePipelineStartAllowed(cwd, novelId)
    const pipeline = await getPipeline(cwd, novelId, pipelineId)
    if (!pipeline) throw new Error(`未找到流水线：${pipelineId}`)
    const input = requireStringFlag(flags, 'input', '--input')
    const limitRaw = requireStringFlag(flags, 'limit', '--limit')
    let limit: number | undefined
    if (limitRaw !== undefined) {
      limit = Number(limitRaw)
      if (!Number.isInteger(limit) || limit < 0) throw new CliUsageError(`--limit 必须为非负整数（范围数量，0 = 本轮不产出章节）：${limitRaw}`)
    }
    const fromRaw = requireStringFlag(flags, 'from', '--from')
    let from: number | undefined
    if (fromRaw !== undefined) {
      from = Number(fromRaw)
      if (!Number.isInteger(from) || from < 1) throw new CliUsageError(`--from 必须为正整数（范围起点，1 基）：${fromRaw}`)
    }
    const onlyRaw = requireStringFlag(flags, 'only', '--only')
    let only: PipelineRunParams['only']
    if (onlyRaw !== undefined) {
      if (onlyRaw !== 'all' && onlyRaw !== 'missing' && onlyRaw !== 'unsatisfied') {
        throw new CliUsageError(`--only 必须为 all / missing / unsatisfied：${onlyRaw}`)
      }
      only = onlyRaw
    }
    const params: PipelineRunParams = {
      // 超长/非法输入在静态编译或持续创作启动分支统一硬拒：静默截断会让指纹与调用方预期不符
      ...(input ? { input } : {}),
      ...(limit !== undefined ? { limit } : {}),
      ...(from !== undefined ? { from } : {}),
      ...(only !== undefined ? { only } : {}),
    }
    if (pipeline.authoring) {
      await assertBlockAgentsRegistered(agentDir, pipeline.blocks)
      assertPipelineRunInput(params)
    }
    const compiled = pipeline.authoring
      ? { plan: createAuthoringPlan() }
      : await compilePlan(pipeline, cwd, params, { agentDir })
    const runId = newRunId()
    const json = booleanFlag(flags, 'json')
    const host = createHeadlessPipelineHost(io, json)
    const { handle } = await startPipeline({ windowManager: host, cwd, novelId, agentDir }, {
      runId,
      pipelineId,
      pipelineName: pipeline.name,
      compiled,
      params,
      ...(pipeline.authoring ? { authoringDefinition: pipeline } : {}),
    })
    return await waitPipelineCompletion(handle, { cwd, novelId, runId, io, json })
  }
  throw new CliUsageError(`未知的 pipeline 子命令：${sub ?? '(空)'}`)
}

/** 交互式 shell：一行一条命令；help 打用法，exit/quit 退出；命令失败只打印原因并继续 */
async function runRepl(io: CliIo & { readLine: (prompt: string) => Promise<string | null> }): Promise<number> {
  io.stdout(C().cli.replBanner)
  for (;;) {
    const line = await io.readLine(C().cli.prompt)
    if (line === null) break
    const trimmed = line.trim()
    if (!trimmed) continue
    if (trimmed === 'exit' || trimmed === 'quit') {
      io.stdout(C().cli.replExit)
      return 0
    }
    if (trimmed === 'help') {
      io.stdout(USAGE)
      continue
    }
    const { positional, flags } = parseCliArgs(tokenizeCliLine(trimmed))
    const command = positional.shift()
    if (!command) continue
    try {
      await dispatchCommand(command, positional, flags, io)
    } catch (error) {
      const message = describeError(error)
      io.stderr(message)
      if (error instanceof CliUsageError) io.stderr('输入 help 查看命令清单')
    }
  }
  return 0
}

async function dispatchCommand(command: string, positional: string[], flags: Map<string, string | true>, io: CliIo): Promise<number> {
  if (command === 'help' || flags.get('help') === true) {
    io.stdout(USAGE)
    return 0
  }
  if (command === 'version') {
    io.stdout(resolveAppVersion())
    return 0
  }
  if (command === 'config') return await commandConfig(positional, flags, io)
  if (command === 'novel') return await commandNovel(positional, flags, io)
  if (command === 'skills') return await commandSkills(positional, flags, io)
  if (command === 'pipeline') return await commandPipeline(positional, flags, io)
  if (command === 'run') return await commandRun(positional, flags, io)
  throw new CliUsageError(`未知命令：${command}`)
}

/** 入口：返回进程退出码（0 成功 / 1 业务失败 / 2 用法错误 / 3 流水线停在暂停态）；所有输出走注入的 io（单测可捕获） */
export async function runCli(argv: readonly string[], io: CliIo): Promise<number> {
  const { positional, flags } = parseCliArgs(argv)
  const command = positional.shift()
  try {
    if (command === undefined) {
      // 交互式 shell 只在有行读取能力（TTY）时进入：管道/脚本调用保持一次性语义
      if (flags.get('help') === true || !io.readLine) {
        io.stdout(USAGE)
        return flags.get('help') === true ? 0 : 2
      }
      return await runRepl(io as CliIo & { readLine: (prompt: string) => Promise<string | null> })
    }
    return await dispatchCommand(command, positional, flags, io)
  } catch (error) {
    const message = describeError(error)
    io.stderr(message)
    if (error instanceof CliUsageError) io.stderr('运行 `inkmind --help` 查看命令清单')
    return error instanceof CliUsageError ? 2 : 1
  }
}
