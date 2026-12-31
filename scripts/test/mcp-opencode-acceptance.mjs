// 统一 MCP 服务真验收脚本（opencode 视角 + 官方 SDK 客户端）：
//
// 职责：对一个**已在运行**的墨灵统一 MCP 服务（Streamable HTTP + Bearer 令牌）逐个调用
// 全部 63 个工具，产出机器可读的验收报告（JSON）。任何工具调用失败即整脚本失败退出码 1。
//
// 两段验收：
//   1) opencode 连接面：跑 `opencode mcp list`，确认本项目 opencode.json 里配置的
//      inkmind 服务器状态为 connected（配置口径见仓库根 opencode.json；
//      令牌经 {env:INKMIND_MCP_TOKEN} 注入，绝不写进配置文件）。
//   2) 工具功能面：经官方 @modelcontextprotocol/sdk 客户端逐个调用全部统一工具（63 个），
//      覆盖工作空间任意文件/目录 CRUD、记忆读写、代理/工具/技能/插件/设置目录、
//      作品布局与格式规范、章节事务与导入编排全族，并递归校验所有回执路径为完整绝对路径。
//      统一服务不提供内置模型对话、图像生成或版本历史工具，清单中不得出现这些名字。
//
// 副作用：会创建验收用作品/章节/技能/插件/临时文件与导入原稿，修改写作/应用/MCP 设置与记忆
// （结束时恢复能恢复的部分）。因此必须显式传 `--allow-side-effects`，
// 并且只可在一次性工作空间（如 E2E 临时工作空间）运行。
//
// 用法（入参可用环境变量给）：
//   INKMIND_MCP_URL=http://127.0.0.1:31415/mcp INKMIND_MCP_TOKEN=<令牌> \
//     node scripts/test/mcp-opencode-acceptance.mjs --allow-side-effects [--json <输出文件>]
//
// 纯 ESM JavaScript（无 TypeScript 语法）：本脚本由 node 直接执行，且要能在仓库外的
// 机器上独立跑；依赖只有官方 MCP SDK 与 node 内置模块。

import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const APP_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
/**
 * 仓库根（opencode 项目配置所在处）：从脚本位置向上找带 opencode.json 的目录。
 * opencode 的项目发现本身也向上遍历祖先，故即便工作目录在应用根内也能命中仓库根配置；
 * 这里显式定位只为让 `opencode mcp list` 的工作目录与配置所在处一致（取证可读）。
 */
function findRepoRoot(start) {
  let dir = start
  for (;;) {
    if (existsSync(join(dir, 'opencode.json'))) return dir
    const parent = dirname(dir)
    if (parent === dir) return start
    dir = parent
  }
}
const ROOT = findRepoRoot(APP_ROOT)
const URL_ = process.env.INKMIND_MCP_URL ?? 'http://127.0.0.1:31415/mcp'
/** 统一 MCP 单一真源：63 个工具一个都不能少、也不能多 */
const EXPECTED_TOOL_NAMES = [
  // 作品、布局与规范（22）
  'list_novels', 'resolve_novel', 'create_novel', 'create_screenplay',
  'get_workspace_layout', 'get_novel_layout', 'get_writing_params',
  'list_novel_files', 'plan_chapter', 'get_format_spec', 'read_character_graph',
  'validate_file', 'inspect_body', 'count_words', 'book_stats', 'check_body_text',
  'get_instructions', 'get_workflow', 'list_skills', 'read_skill_file',
  'run_skill_script', 'export_script',
  // 工作空间任意文件与目录能力（9）
  'stat_path', 'list_directory', 'read_file', 'write_file', 'create_directory',
  'delete_path', 'move_path', 'copy_path', 'search_files',
  // 记忆、软件目录与设置（20）
  'get_memory', 'set_memory', 'list_agents', 'get_agent', 'list_tools',
  'save_custom_agent', 'delete_custom_agent', 'update_tool_bindings',
  'list_all_skills', 'create_skill', 'list_plugins', 'install_plugin',
  'remove_plugin', 'manage_skills', 'get_settings', 'set_setting',
  'update_app_settings', 'update_mcp_config', 'get_mcp_server_status',
  'set_mcp_server_enabled',
  // 导入编排与确定性创作事务（12）
  'import_novel', 'import_place', 'import_finish', 'script',
  'chapter_write', 'chapter_patch', 'chapter_begin', 'chapter_append',
  'chapter_commit', 'chapter_abort', 'check_chapter_titles', 'rename_scan',
]
/** 统一 MCP 绝不暴露内置模型/代理对话/图像生成/版本历史能力 */
const FORBIDDEN_TOOL_NAMES = [
  'chat', 'chat_status', 'chat_abort', 'generate_image',
  'list_versions', 'read_version_diff', 'rollback_version',
]
const TOKEN = process.env.INKMIND_MCP_TOKEN ?? ''
const ARGS = process.argv.slice(2)
const jsonIndex = ARGS.indexOf('--json')
const REPORT_PATH = jsonIndex >= 0 ? ARGS[jsonIndex + 1] : ''
const ALLOW_SIDE_EFFECTS = ARGS.includes('--allow-side-effects')

if (!TOKEN) {
  console.error('[mcp-acceptance] 缺少 INKMIND_MCP_TOKEN（墨灵设置页「MCP 服务」的接入令牌）')
  process.exit(2)
}
if (!ALLOW_SIDE_EFFECTS) {
  console.error('[mcp-acceptance] 该验收会创建作品/章节/技能/插件/临时文件并修改设置与记忆；请在一次性工作空间运行并显式传 --allow-side-effects')
  process.exit(2)
}

const { Client } = await import('@modelcontextprotocol/sdk/client/index.js')
const { StreamableHTTPClientTransport } = await import('@modelcontextprotocol/sdk/client/streamableHttp.js')

/** 工具回执文本（官方 SDK 返回 content 数组） */
function toolText(result) {
  const blocks = result?.content ?? result?.toolResult
  return blocks?.[0]?.text ?? ''
}

/** 工具回执 JSON（容错：非 JSON 回执按原文返回） */
function toolJson(result) {
  const text = toolText(result)
  try {
    return JSON.parse(text)
  } catch {
    return { raw: text }
  }
}

function errorText(result) {
  const message = toolText(result)
  return message.length > 400 ? `${message.slice(0, 400)}…` : message
}

/** 递归断言回执中所有路径字段都是完整绝对路径（技能包内脚本声明除外） */
const PATH_KEY_PATTERN = /(?:[Aa]bsPath|PathAbs|DirAbs|workspaceRoot|settingsAbsPath|appConfigAbsPath|pluginDir|skillsDir|tempDir|InstructionsPath|importArchiveDir|settingsPath|^path$|^filePath$|^dir$|^cwd$|^sourceArchiveDir$|^candidateFile$|^planFile$|^outputPath$)/
function assertAbsolutePaths(value, parentKey = '', trail = '$') {
  if (Array.isArray(value)) {
    value.forEach((item, index) => assertAbsolutePaths(item, parentKey, `${trail}[${index}]`))
    return
  }
  if (!value || typeof value !== 'object') return
  for (const [key, item] of Object.entries(value)) {
    const path = `${trail}.${key}`
    if (typeof item === 'string' && PATH_KEY_PATTERN.test(key)) {
      // 技能脚本声明的 path 是技能包内相对路径（如 scripts/echo.mjs），不是工作空间路径
      const isSkillScriptDeclaration = key === 'path' && parentKey === 'scripts'
      if (!isSkillScriptDeclaration && item.trim() && !item.includes('\n') && !isAbsolute(item)) {
        throw new Error(`${path} 必须是完整绝对路径，实际=${item}`)
      }
    }
    assertAbsolutePaths(item, key, path)
  }
}

/**
 * opencode 连接面：跑 `opencode mcp list`，解析 inkmind 服务器状态。
 *
 * 后台服务会缓存 MCP 服务器配置与连接态（配置改动后不立刻重连），故：
 *   ① 先直接列一次（服务自身会重试连接）；
 *   ② 仍未连上则重启后台服务让它重读项目配置，再列一次。
 * 重启只发生在「配置已就绪但连接态陈旧」时，且仅影响 opencode 自身的后台服务。
 */
async function runOpencodeCli(cliArgs, envOverrides = {}) {
  const child = spawn('opencode', cliArgs, {
    cwd: ROOT,
    shell: process.platform === 'win32',
    env: { ...process.env, INKMIND_MCP_TOKEN: TOKEN, ...envOverrides },
  })
  let stdout = ''
  let stderr = ''
  child.stdout?.on('data', chunk => { stdout += String(chunk) })
  child.stderr?.on('data', chunk => { stderr += String(chunk) })
  const code = await new Promise(resolve => {
    child.on('error', () => resolve(-1))
    child.on('exit', value => resolve(value ?? -1))
  })
  return { code, stdout, stderr }
}

async function probeOpencode() {
  const list = async () => {
    const result = await runOpencodeCli(['mcp', 'list'])
    return { ...result, connected: /inkmind[^\n]*(connected|✓)/i.test(result.stdout) }
  }

  let attempt = await list()
  // 共享后台服务会缓存旧的连接失败（不主动重试）：先尝试 reload 触发配置/MCP 重连，
  // 只重载配置不杀宿主进程（共享宿主下禁止 service restart）。
  if (!attempt.connected) {
    await runOpencodeCli(['reload'])
    await new Promise(done => setTimeout(done, 2_000))
    attempt = await list()
  }
  for (let round = 0; round < 2 && !attempt.connected; round += 1) {
    await new Promise(done => setTimeout(done, 3_000))
    attempt = await list()
  }
  let via = 'shared-service'
  // 共享服务进程的环境变量是启动时快照：{env:INKMIND_MCP_TOKEN} 可能拿到旧令牌（HTTP 401）或缓存旧连接。
  // 回退到一次性私有 `opencode serve`（同项目目录、注入本次令牌、随机端口），不改共享服务也不写令牌进配置。
  if (!attempt.connected) {
    const privateResult = await probeViaPrivateServer()
    if (privateResult.connected) {
      attempt = privateResult
      via = 'private-server'
    } else if (privateResult.stdout || privateResult.stderr) {
      attempt = { ...attempt, stderr: `${attempt.stderr}\n[private-server] ${privateResult.stdout}${privateResult.stderr}` }
    }
  }
  // 共享宿主（本验收由同一个 OpenCode 后台服务托管）不能重启该服务：默认 auto 探测协议
  // 可能缓存旧连接状态。检测到托管会话环境变量时禁止自动重启，连接面如实报告，
  // 工具面仍由官方 MCP SDK 直连逐个真调用。
  const hostedByOpencode = Boolean(process.env.OPENCODE || process.env.OPENCODE_SESSION_ID || process.env.OPENCODE_PID)
  if (!attempt.connected && process.env.INKMIND_MCP_SKIP_OPENCODE_RESTART !== '1' && !hostedByOpencode) {
    // 非共享环境仍连不上：重启后台服务让它重读项目配置后再列一次。
    await runOpencodeCli(['service', 'restart'])
    await new Promise(done => setTimeout(done, 4_000))
    attempt = await list()
  }
  return {
    code: attempt.code,
    connected: attempt.connected,
    via,
    stdout: attempt.stdout.slice(0, 2000),
    stderr: attempt.stderr.slice(0, 1000),
  }
}

/** 一次性隔离 OpenCode 服务（独立 XDG 状态目录与端口）：读取同一项目 opencode.json 并以本次环境令牌连接 MCP */
async function probeViaPrivateServer() {
  const net = await import('node:net')
  const port = await new Promise(resolve => {
    const srv = net.createServer()
    srv.on('error', () => resolve(0))
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address()
      const value = typeof addr === 'object' && addr ? addr.port : 0
      srv.close(() => resolve(value))
    })
  })
  if (!port) return { code: -1, connected: false, stdout: '', stderr: '无法分配隔离 OpenCode 服务端口' }
  const isoDir = await mkdtemp(join(tmpdir(), 'inkmind-opencode-iso-'))
  const env = {
    XDG_DATA_HOME: join(isoDir, 'data'),
    XDG_CONFIG_HOME: join(isoDir, 'config'),
    XDG_CACHE_HOME: join(isoDir, 'cache'),
    XDG_STATE_HOME: join(isoDir, 'state'),
  }
  let stdout = ''
  let stderr = ''
  try {
    // 隔离状态目录下配置独立服务端口，避免与共享宿主后台服务（端口/状态目录）冲突
    const configured = await runOpencodeCli(['service', 'set', 'port', String(port)], env)
    stdout += configured.stdout
    stderr += configured.stderr
    let result = { code: -1, connected: false, stdout: '', stderr: '' }
    // 首次调用会拉起隔离服务并异步装载项目 opencode.json 的 MCP 服务器，轮询等待连接态收敛
    for (let round = 0; round < 15; round += 1) {
      await new Promise(done => setTimeout(done, 1_500))
      const listed = await runOpencodeCli(['mcp', 'list'], env)
      result = { ...listed, connected: /inkmind[^\n]*(connected|✓)/i.test(listed.stdout) }
      if (result.connected) break
      if (/inkmind[^\n]*failed/i.test(listed.stdout) && !/ECONNREFUSED|No MCP servers/i.test(listed.stdout)) break
    }
    return {
      code: result.code,
      connected: result.connected,
      stdout: result.stdout.slice(0, 1000),
      stderr: (stderr + result.stderr).slice(0, 600),
    }
  } finally {
    await runOpencodeCli(['service', 'stop'], env).catch(() => undefined)
    await rm(isoDir, { recursive: true, force: true }).catch(() => undefined)
  }
}

const client = new Client({ name: 'inkmind-opencode-acceptance', version: '1.0.0' })
const transport = new StreamableHTTPClientTransport(new URL(URL_), {
  requestInit: { headers: { Authorization: `Bearer ${TOKEN}` } },
})
await client.connect(transport)

const { tools } = await client.listTools()
const toolNames = tools.map(tool => tool.name)
console.log(`[mcp-acceptance] 已连接 ${URL_}，统一工具清单（${toolNames.length} 个）：${toolNames.join('、')}`)

/** 验收结果（逐工具一条；同一工具多次调用会追加多条，覆盖判定按工具名去重） */
const results = []
/** 本次运行唯一后缀：夹具 ID 不覆盖用户既有自定义代理/技能/插件同名条目 */
const RUN_TAG = Date.now().toString(36)
const CUSTOM_AGENT_ID = `mcp-acceptance-agent-${RUN_TAG}`
const SKILL_ID = `mcp-acceptance-skill-${RUN_TAG}`
const GOV_SKILL_ID = `mcp-acceptance-gov-${RUN_TAG}`
const PLUGIN_NAME = `mcp-acceptance-demo-${RUN_TAG}`
const MCP_DEMO_SERVER = `mcp-acceptance-demo-${RUN_TAG}`
/** 持久副作用台账：成功创建/修改即登记，无论主流程成败都在 finally 中清理/恢复 */
const sideEffects = {
  workspaceRoot: '',
  customAgentId: '',
  customAgentCreated: false,
  customAgentDeleted: false,
  skillIds: [],
  pluginInstalled: false,
  pluginRemoved: false,
  writingChanged: false,
  previousWriting: null,
  appSettingsChanged: false,
  mcpConfigChanged: false,
  globalMemoryChanged: false,
  previousGlobalMemory: '',
  projectMemoryChanged: false,
  projectMemoryNovelId: '',
  previousProjectMemory: '',
  importSourceDir: '',
}
const cleanupFailures = []
/** 出厂常量（清理恢复应用设置时使用；只读 defaults/constants.json，不依赖渲染层） */
let factoryConstants = null
try {
  factoryConstants = JSON.parse(await readFile(join(APP_ROOT, 'defaults', 'constants.json'), 'utf8'))
} catch (error) {
  console.warn(`[mcp-acceptance] 读取出厂常量失败（应用设置恢复将不可用）：${error instanceof Error ? error.message : String(error)}`)
}

/** 原始工具调用（清理阶段用：不经 call 记账，错误交调用方记录为清理失败） */
async function rawToolCall(name, args) {
  if (!toolNames.includes(name)) throw new Error(`工具清单中不存在 ${name}`)
  const result = await client.callTool({ name, arguments: args })
  if (result?.isError) throw new Error(errorText(result))
  return toolJson(result)
}

/** 读取出厂缺省章节字数区间（结构化 { min, max }；清理时若此前没有该键，用它恢复无副作用语义） */
async function defaultChapterWordsValue() {
  try {
    const raw = await readFile(join(APP_ROOT, 'defaults', 'constants.json'), 'utf8')
    const value = JSON.parse(raw)?.writing?.defaultChapterWords
    if (typeof value !== 'string') return null
    const parts = value.split('-').map(Number)
    if (parts.length !== 2 || parts.some(n => !Number.isSafeInteger(n)) || parts[0] > parts[1]) return null
    return { min: parts[0], max: parts[1] }
  } catch (error) {
    console.warn(`[mcp-acceptance] 读取出厂缺省写作参数失败：${error instanceof Error ? error.message : String(error)}`)
    return null
  }
}

/** 清理/恢复本次验收的全部持久副作用；失败原因记入 cleanupFailures（汇总进报告并影响 ok） */
async function cleanupSideEffects() {
  const attempt = async (label, run) => {
    try {
      await run()
    } catch (error) {
      cleanupFailures.push(`${label}：${error instanceof Error ? error.message : String(error)}`)
    }
  }
  if (sideEffects.customAgentCreated && !sideEffects.customAgentDeleted) {
    await attempt('删除自定义代理', async () => {
      await rawToolCall('delete_custom_agent', { id: sideEffects.customAgentId })
      sideEffects.customAgentDeleted = true
    })
  }
  for (const skillId of [...sideEffects.skillIds]) {
    await attempt(`卸载验收技能 ${skillId}`, async () => {
      await rawToolCall('manage_skills', { operation: 'uninstall', skillId })
      sideEffects.skillIds = sideEffects.skillIds.filter(id => id !== skillId)
    })
  }
  if (sideEffects.pluginInstalled && !sideEffects.pluginRemoved) {
    await attempt('移除验收插件', async () => {
      await rawToolCall('remove_plugin', { name: PLUGIN_NAME })
      sideEffects.pluginRemoved = true
    })
  }
  if (sideEffects.writingChanged) {
    await attempt('恢复 writing 设置', async () => {
      const prior = sideEffects.previousWriting && typeof sideEffects.previousWriting.chapterWords === 'object'
        ? sideEffects.previousWriting.chapterWords
        : null
      const previous = prior && Number.isSafeInteger(prior.min) && Number.isSafeInteger(prior.max)
        ? { min: prior.min, max: prior.max }
        : await defaultChapterWordsValue()
      if (!previous) throw new Error('无法确定原 chapterWords 缺省值，无法恢复 writing 设置')
      const payload = await rawToolCall('set_setting', { namespace: 'writing', section: { chapterWords: previous } })
      if (payload?.ok !== true) throw new Error('set_setting 恢复未回执 ok')
      sideEffects.writingChanged = false
    })
  }
  if (sideEffects.globalMemoryChanged) {
    await attempt('恢复全局记忆', async () => {
      await rawToolCall('set_memory', { scope: 'global', content: sideEffects.previousGlobalMemory })
      sideEffects.globalMemoryChanged = false
    })
  }
  if (sideEffects.projectMemoryChanged) {
    await attempt('恢复项目记忆', async () => {
      await rawToolCall('set_memory', {
        scope: 'project', novelId: sideEffects.projectMemoryNovelId, content: sideEffects.previousProjectMemory,
      })
      sideEffects.projectMemoryChanged = false
    })
  }
  if (sideEffects.appSettingsChanged) {
    await attempt('恢复应用设置', async () => {
      const factoryValue = factoryConstants?.ui?.commandPaletteMaxResults
      if (typeof factoryValue !== 'number') throw new Error('无法确定 ui.commandPaletteMaxResults 出厂值')
      const payload = await rawToolCall('update_app_settings', { patch: { 'ui.commandPaletteMaxResults': factoryValue } })
      if (payload?.success !== true) throw new Error('update_app_settings 恢复未回执 success')
      sideEffects.appSettingsChanged = false
    })
  }
  if (sideEffects.mcpConfigChanged) {
    await attempt('恢复 MCP 服务器配置为空', async () => {
      const payload = await rawToolCall('update_mcp_config', { content: JSON.stringify({ servers: {} }) })
      if (payload?.success !== true) throw new Error('update_mcp_config 恢复未回执 success')
      sideEffects.mcpConfigChanged = false
    })
  }
  if (sideEffects.importSourceDir) {
    await attempt('删除导入验收临时源目录', async () => {
      await rm(sideEffects.importSourceDir, { recursive: true, force: true })
      sideEffects.importSourceDir = ''
    })
  }
  if (sideEffects.workspaceRoot) {
    await attempt('清理验收临时目录', async () => {
      await rm(join(sideEffects.workspaceRoot, '临时', 'mcp-acceptance'), { recursive: true, force: true })
    })
  }
}
/**
 * 调一个工具并记账；自动递归校验回执中的全部路径字段为绝对路径。
 * @param name 工具名
 * @param args 入参
 * @param check 断言函数：抛错即该工具判失败
 */
async function call(name, args, check) {
  if (!toolNames.includes(name)) {
    results.push({ name, ok: false, reason: `工具清单中不存在 ${name}` })
    return null
  }
  try {
    const result = await client.callTool({ name, arguments: args })
    if (result?.isError) {
      results.push({ name, ok: false, reason: errorText(result) })
      return null
    }
    const payload = toolJson(result)
    assertAbsolutePaths(payload, '', `${name}$`)
    if (check) check(payload, result)
    results.push({ name, ok: true, summary: summarize(payload) })
    return payload
  } catch (error) {
    results.push({ name, ok: false, reason: error instanceof Error ? error.message : String(error) })
    return null
  }
}

/** 回执摘要（报告里留一行可读证据） */
function summarize(payload) {
  if (payload === null || payload === undefined) return ''
  const text = typeof payload === 'string' ? payload : JSON.stringify(payload)
  return text.length > 200 ? `${text.slice(0, 200)}…` : text
}

const SCRIPT_SAMPLE = `〔集〕第1集 夜雨

场1 内景 老宅书房 夜
人物：沈砚

△ 雨点砸在窗棂上。

沈砚：把灯点上。
`

// ── 主流程（失败也落报告：诊断快照随报告出，便于定位卡在哪一步）──────────────
let failure = null
try {
  // ── 一、工作空间布局与作品清单（路径全部来自 MCP 回执）──────────────────────
  const layout = await call('get_workspace_layout', {}, (payload) => {
    if (!isAbsolute(String(payload?.workspaceRoot))) throw new Error('get_workspace_layout 未回执绝对 workspaceRoot')
  })
  const root = String(layout?.workspaceRoot ?? '')
  if (!root) throw new Error('无法从 get_workspace_layout 获得工作空间绝对路径')
  sideEffects.workspaceRoot = root

  const createdNovel = await call('create_novel', { name: 'MCP 验收用书', author: '验收' }, (payload) => {
    if (!payload?.novelId) throw new Error(`create_novel 未回执 novelId：${JSON.stringify(payload)}`)
  })
  const novelId = String(createdNovel?.novelId ?? '')
  const createdScreenplay = await call('create_screenplay', { name: 'MCP 验收剧本', author: '验收' }, (payload) => {
    if (!payload?.novelId || payload?.kind !== 'screenplay') throw new Error(`create_screenplay 回执无效：${JSON.stringify(payload)}`)
  })
  const screenplayId = String(createdScreenplay?.novelId ?? '')
  if (!novelId || !screenplayId) throw new Error('创建小说/剧本失败，后续工具无法执行')

  await call('list_novels', {}, (payload) => {
    if (!Array.isArray(payload)) throw new Error('list_novels 未回执数组')
  })
  await call('resolve_novel', { query: novelId }, (payload) => {
    if (!payload?.novelId && !Array.isArray(payload?.matches)) throw new Error(`resolve_novel 回执无效：${JSON.stringify(payload)}`)
  })
  await call('get_novel_layout', { novelId }, (payload) => {
    if (!payload?.novelId) throw new Error('get_novel_layout 未回执 novelId')
  })
  await call('get_writing_params', { novelId }, (payload) => {
    const range = payload?.params?.['novel.chapterWords']
    if (!range || typeof range.min !== 'number' || typeof range.max !== 'number' || range.unit !== 'word' || !range.source) {
      throw new Error(`get_writing_params 回执无效：${JSON.stringify(payload)}`)
    }
  })
  await call('list_novel_files', { novelId }, (payload) => {
    if (!Array.isArray(payload?.files) || !payload.files.every(item => isAbsolute(String(item.absPath)))) {
      throw new Error('list_novel_files 未回执绝对路径文件数组')
    }
  })
  const plan = await call('plan_chapter', { novelId, title: '风起时', chapterNumber: 1 }, (payload) => {
    if (!isAbsolute(String(payload?.chapter?.absPath))) throw new Error('plan_chapter 未回执绝对 chapter.absPath')
  })
  const chapterAbs = String(plan?.chapter?.absPath ?? '')
  const format = await call('get_format_spec', { kind: 'mindmap', novelId, purpose: 'worldview', name: '力量体系' }, (payload) => {
    if (!isAbsolute(String(payload?.target?.dirAbs)) || !isAbsolute(String(payload?.target?.examplePathAbs))) {
      throw new Error('get_format_spec 未回执绝对目标目录与示例路径')
    }
  })
  const formatExampleAbs = String(format?.target?.examplePathAbs ?? '')
  await call('read_character_graph', { novelId })
  await call('get_instructions', { novelId }, (payload) => {
    if (!isAbsolute(String(payload?.project?.path ?? payload?.global?.path))) {
      throw new Error('get_instructions 未回执绝对指令路径')
    }
  })
  await call('get_workflow', { workflow: 'inkmind_select_novel' })
  await call('check_chapter_titles', { novelId }, (payload) => {
    if (payload?.scope !== 'all' || payload?.hasDuplicates !== false) {
      throw new Error(`check_chapter_titles 回执无效：${JSON.stringify(payload)}`)
    }
  })
  await call('rename_scan', { novelId, oldName: '不存在的人物' })

  // ── 二、工作空间任意文件/目录完整 CRUD（全程绝对路径）─────────────────────────
  const fixtureDir = join(root, '临时', 'mcp-acceptance')
  const fixtureAbs = join(fixtureDir, '说明.txt')
  const fixtureContent = `墨灵统一 MCP 验收夹具\n生成于：${new Date().toISOString()}\n`
  await call('create_directory', { path: fixtureDir }, (payload) => {
    if (payload?.absPath !== fixtureDir) throw new Error(`create_directory 路径不符：${JSON.stringify(payload)}`)
  })
  await call('write_file', { path: fixtureAbs, content: fixtureContent }, (payload) => {
    if (payload?.absPath !== fixtureAbs) throw new Error(`write_file 未回执绝对 absPath：${JSON.stringify(payload)}`)
  })
  await call('write_file', { path: fixtureAbs, content: '追加行\n', append: true }, (payload) => {
    if (payload?.appended !== true) throw new Error(`write_file(append) 回执无效：${JSON.stringify(payload)}`)
  })
  const binAbs = join(fixtureDir, 'binary.dat')
  await call('write_file', {
    path: binAbs, content: Buffer.from([0, 1, 2, 255]).toString('base64'), encoding: 'base64',
  })
  await call('stat_path', { path: fixtureAbs }, (payload) => {
    if (payload?.absPath !== fixtureAbs || !(payload?.bytes > 0)) throw new Error(`stat_path 回执无效：${JSON.stringify(payload)}`)
  })
  await call('read_file', { path: fixtureAbs }, (payload) => {
    if (!String(payload?.content ?? '').includes('墨灵统一 MCP 验收夹具') || !String(payload?.content ?? '').includes('追加行')) {
      throw new Error('read_file 内容与写入不一致')
    }
  })
  await call('read_file', { path: fixtureAbs, startLine: 2, lineCount: 1 })
  await call('read_file', { path: binAbs, encoding: 'base64' }, (payload) => {
    if (!Buffer.from(String(payload?.content ?? ''), 'base64').equals(Buffer.from([0, 1, 2, 255]))) {
      throw new Error('read_file(base64) 内容与写入不一致')
    }
  })
  await call('list_directory', { path: fixtureDir, recursive: true }, (payload) => {
    if (!Array.isArray(payload?.entries) || !payload.entries.some(item => item.absPath === fixtureAbs)) {
      throw new Error('list_directory 未列出写入的夹具文件')
    }
  })
  await call('search_files', { path: fixtureDir, query: '追加行', includeContent: true }, (payload) => {
    if (!Array.isArray(payload?.hits) || !payload.hits.some(item => item.absPath === fixtureAbs)) {
      throw new Error('search_files 未命中夹具内容')
    }
  })
  const copiedAbs = join(fixtureDir, '副本.txt')
  await call('copy_path', { from: fixtureAbs, to: copiedAbs }, (payload) => {
    if (payload?.toAbsPath !== copiedAbs) throw new Error(`copy_path 未回执绝对 toAbsPath：${JSON.stringify(payload)}`)
  })
  const movedAbs = join(fixtureDir, '已移动.txt')
  await call('move_path', { from: copiedAbs, to: movedAbs }, (payload) => {
    if (payload?.fromAbsPath !== copiedAbs || payload?.toAbsPath !== movedAbs) {
      throw new Error(`move_path 回执无效：${JSON.stringify(payload)}`)
    }
  })
  await call('delete_path', { path: movedAbs }, (payload) => {
    if (payload?.absPath !== movedAbs) throw new Error(`delete_path 回执无效：${JSON.stringify(payload)}`)
  })

  // ── 三、格式校验、统计与体检 ────────────────────────────────────────────────
  if (formatExampleAbs) {
    await call('write_file', { path: formatExampleAbs, content: `${JSON.stringify(format?.example ?? {}, null, 2)}\n` })
    await call('validate_file', { path: formatExampleAbs, kind: 'mindmap' })
  }
  await call('inspect_body', { path: fixtureAbs, mode: 'format' })
  await call('count_words', { path: fixtureAbs })
  await call('book_stats', { novelId })
  if (chapterAbs) {
    await call('check_body_text', { path: chapterAbs, content: '风起时\n第一段正文。\n' })
  }

  // ── 四、章节事务与剧本事务/导出 ─────────────────────────────────────────────
  const chapterRel = '正文/0002-风起后续.txt'
  const chapterContent = [
    '风起后续',
    '山雨欲来，村口的老槐树在风里轻轻摇晃。',
    '少年握紧手中的木剑，抬头望向远处的山路。',
  ].join('\n')
  await call('chapter_write', { novelId, file_path: chapterRel, content: chapterContent }, (payload) => {
    if (!isAbsolute(String(payload?.filePath)) || !(payload?.words > 0) || !(payload?.blocks >= 1)) {
      throw new Error(`chapter_write 回执无效：${JSON.stringify(payload)}`)
    }
  })
  await call('chapter_patch', {
    novelId, file_path: chapterRel,
    patches: [{ start_line: 3, end_line: 3, text: '山雨欲来，村口的老槐树在风中摇晃，叶子落了一地。' }],
  }, (payload) => {
    if (payload?.patched !== 1 || !(payload?.words > 0)) throw new Error(`chapter_patch 回执无效：${JSON.stringify(payload)}`)
  })
  const draft = await call('chapter_begin', { novelId, file_path: '正文/0003-回声.txt' }, (payload) => {
    if (!payload?.draftId) throw new Error(`chapter_begin 未回执 draftId：${JSON.stringify(payload)}`)
  })
  if (draft?.draftId) {
    await call('chapter_append', {
      draftId: draft.draftId,
      blocks: ['回声', '夜色渐深，巷口只剩一盏昏黄的灯。', '她放轻脚步，沿着墙根慢慢向前走。'],
    }, (payload) => {
      if (payload?.accepted !== 3 || payload?.rejected !== 0) throw new Error(`chapter_append 回执无效：${JSON.stringify(payload)}`)
    })
    await call('chapter_commit', { draftId: draft.draftId }, (payload) => {
      if (!isAbsolute(String(payload?.filePath)) || !(payload?.words > 0)) throw new Error(`chapter_commit 回执无效：${JSON.stringify(payload)}`)
    })
  }
  const abortDraft = await call('chapter_begin', { novelId, file_path: '正文/0004-暂存.txt' })
  if (abortDraft?.draftId) {
    await call('chapter_abort', { draftId: abortDraft.draftId }, (payload) => {
      if (payload?.aborted !== true) throw new Error(`chapter_abort 回执无效：${JSON.stringify(payload)}`)
    })
  }
  const scriptRel = '剧本/0001-夜雨.script'
  await call('script', { action: 'limits', novelId: screenplayId })
  await call('script', { action: 'write', novelId: screenplayId, file_path: scriptRel, content: SCRIPT_SAMPLE }, (payload) => {
    if (!isAbsolute(String(payload?.filePath))) throw new Error(`script write 未回执绝对 filePath：${JSON.stringify(payload)}`)
  })
  await call('script', { action: 'inspect', novelId: screenplayId, paths: scriptRel }, (payload) => {
    const file = Array.isArray(payload?.files) ? payload.files[0] : null
    if (!file || file.scenes !== 1 || !Array.isArray(file.issues)) throw new Error(`script inspect 回执无效：${JSON.stringify(payload)}`)
  })
  await call('export_script', {
    novelId: screenplayId, format: 'txt', all: true, outputPath: join(fixtureDir, 'export.txt'),
  }, (payload) => {
    if (!isAbsolute(String(payload?.path))) throw new Error(`export_script 未回执绝对 path：${JSON.stringify(payload)}`)
  })

  // ── 五、记忆读写（全局 + 项目）───────────────────────────────────────────────
  const memoryBefore = await call('get_memory', { scope: 'all', novelId }, (payload) => {
    if (!isAbsolute(String(payload?.global?.absPath ?? payload?.absPath))) throw new Error('get_memory 未回执绝对记忆路径')
  })
  sideEffects.previousGlobalMemory = String(memoryBefore?.global?.content ?? '')
  sideEffects.previousProjectMemory = String(memoryBefore?.project?.content ?? '')
  sideEffects.projectMemoryNovelId = novelId
  const globalMem = await call('set_memory', { scope: 'global', content: '全局记忆验收内容' }, (payload) => {
    if (!isAbsolute(String(payload?.absPath))) throw new Error(`set_memory 未回执绝对 absPath：${JSON.stringify(payload)}`)
  })
  if (globalMem) sideEffects.globalMemoryChanged = true
  await call('get_memory', { scope: 'global' }, (payload) => {
    if (!String(payload?.global?.content ?? '').includes('全局记忆验收内容')) throw new Error('全局记忆回读不一致')
  })
  const projectMem = await call('set_memory', { scope: 'project', novelId, content: '项目记忆验收内容' }, (payload) => {
    if (!isAbsolute(String(payload?.absPath))) throw new Error(`set_memory(project) 未回执绝对 absPath：${JSON.stringify(payload)}`)
  })
  if (projectMem) sideEffects.projectMemoryChanged = true
  await call('get_memory', { scope: 'project', novelId }, (payload) => {
    if (!String(payload?.project?.content ?? '').includes('项目记忆验收内容')) throw new Error('项目记忆回读不一致')
  })

  // ── 六、代理/工具/技能/插件/设置自服务面 ────────────────────────────────────
  await call('list_agents', {}, (payload) => {
    if (!Array.isArray(payload?.builtins) || payload.builtins.length === 0) throw new Error('list_agents 未回执内置代理')
  })
  await call('get_agent', { agentId: 'novel-writer' })
  const catalog = await call('list_tools', {}, (payload) => {
    if (!Array.isArray(payload?.mcpTools) || payload.mcpTools.length !== EXPECTED_TOOL_NAMES.length) {
      throw new Error('list_tools.mcpTools 与统一工具清单不一致')
    }
    if (!payload?.configFiles || !Object.values(payload.configFiles).every(item => isAbsolute(String(item)))) {
      throw new Error('list_tools.configFiles 中存在非绝对路径')
    }
  })
  if (catalog) {
    for (const forbidden of FORBIDDEN_TOOL_NAMES) {
      if (catalog.mcpTools.some(item => item.name === forbidden)) throw new Error(`工具目录暴露了禁止工具 ${forbidden}`)
    }
  }
  const customAgent = await call('save_custom_agent', {
    id: CUSTOM_AGENT_ID, name: 'MCP 验收代理', instructions: '统一 MCP 验收用代理',
    tools: ['read'], domain: 'novel',
  }, (payload) => {
    if (payload?.id !== CUSTOM_AGENT_ID || !isAbsolute(String(payload?.configAbsPath))) {
      throw new Error(`save_custom_agent 回执无效：${JSON.stringify(payload)}`)
    }
  })
  if (customAgent) {
    sideEffects.customAgentId = CUSTOM_AGENT_ID
    sideEffects.customAgentCreated = true
    await call('update_tool_bindings', { agentId: CUSTOM_AGENT_ID, toolNames: ['read'] }, (payload) => {
      if (!Array.isArray(payload?.toolNames) || !isAbsolute(String(payload?.configAbsPath))) {
        throw new Error(`update_tool_bindings 回执无效：${JSON.stringify(payload)}`)
      }
    })
    const deleted = await call('delete_custom_agent', { id: CUSTOM_AGENT_ID }, (payload) => {
      if (payload?.ok !== true) throw new Error(`delete_custom_agent 未回执 ok：${JSON.stringify(payload)}`)
    })
    if (deleted) sideEffects.customAgentDeleted = true
  }
  await call('list_all_skills', {}, (payload) => {
    if (!Array.isArray(payload?.skills)) throw new Error('list_all_skills 未回执技能数组')
  })
  const skillCreated = await call('create_skill', {
    id: SKILL_ID, projectKind: 'novel', name: 'MCP 验收技能',
    description: '统一 MCP 验收用技能',
    content: '# MCP 验收技能\n\n验收用技能正文。\n',
    files: [{ path: 'scripts/greet.mjs', content: "console.log('mcp-acceptance-script-ok')\n" }],
    bindAgentIds: ['novel-writer'],
  }, (payload) => {
    if (payload?.id !== SKILL_ID || !isAbsolute(String(payload?.absPath))) {
      throw new Error(`create_skill 未回执绝对 absPath：${JSON.stringify(payload)}`)
    }
  })
  if (skillCreated) sideEffects.skillIds.push(SKILL_ID)
  await call('list_skills', {}, (payload) => {
    if (!Array.isArray(payload?.skills) || !payload.skills.some(item => item.id === SKILL_ID)) {
      throw new Error('list_skills 未列出刚创建的技能')
    }
  })
  await call('read_skill_file', { skillId: SKILL_ID, path: 'SKILL.md' }, (payload) => {
    if (!String(payload?.content ?? '').includes('验收用技能正文') || !isAbsolute(String(payload?.absPath))) {
      throw new Error(`read_skill_file 回执无效：${JSON.stringify(payload)}`)
    }
  })
  await call('run_skill_script', { skillId: SKILL_ID, script: 'scripts/greet.mjs', args: [] }, (payload) => {
    if (payload?.exitCode !== 0 || !String(payload?.stdout ?? '').includes('mcp-acceptance-script-ok')) {
      throw new Error(`run_skill_script 回执无效：${JSON.stringify(payload)}`)
    }
  })
  const govSkill = await call('manage_skills', {
    operation: 'create', id: GOV_SKILL_ID, projectKind: 'novel',
    name: 'MCP 验收治理技能', description: '统一 MCP 治理能力验收用技能',
    content: '# MCP 验收治理技能\n\n验收用治理技能正文。\n',
  }, (payload) => {
    if (payload?.id !== GOV_SKILL_ID) throw new Error(`manage_skills(create) 回执无效：${JSON.stringify(payload)}`)
  })
  if (govSkill) sideEffects.skillIds.push(GOV_SKILL_ID)
  await call('manage_skills', { operation: 'bind', agentId: 'novel-writer', skillIds: [SKILL_ID, GOV_SKILL_ID] })
  await call('list_plugins', {}, (payload) => {
    if (!isAbsolute(String(payload?.pluginDir))) throw new Error('list_plugins 未回执绝对 pluginDir')
  })
  const pluginInstalled = await call('install_plugin', {
    name: PLUGIN_NAME,
    files: [
      { path: 'package.json', content: JSON.stringify({ name: PLUGIN_NAME, version: '1.0.0', main: 'index.js' }) },
      { path: 'index.js', content: 'export const apply = () => {}\n' },
    ],
  }, (payload) => {
    if (!payload?.name || !isAbsolute(String(payload?.pluginDir))) throw new Error(`install_plugin 回执无效：${JSON.stringify(payload)}`)
  })
  if (pluginInstalled) sideEffects.pluginInstalled = true
  const pluginRemoved = await call('remove_plugin', { name: PLUGIN_NAME }, (payload) => {
    if (payload?.ok !== true) throw new Error(`remove_plugin 未回执 ok：${JSON.stringify(payload)}`)
  })
  if (pluginRemoved) sideEffects.pluginRemoved = true

  const writingSnapshot = await call('get_settings', { namespace: 'writing' }, (payload) => {
    if (!isAbsolute(String(payload?.settingsAbsPath))) throw new Error('get_settings 未回执绝对 settingsAbsPath')
  })
  sideEffects.previousWriting = writingSnapshot && typeof writingSnapshot === 'object' ? writingSnapshot : null
  const settingSaved = await call('set_setting', { namespace: 'writing', section: { chapterWords: { min: 2600, max: 3000 } } }, (payload) => {
    if (payload?.ok !== true) throw new Error('set_setting 未回执 ok')
  })
  if (settingSaved) sideEffects.writingChanged = true
  const defaultPaletteMax = factoryConstants?.ui?.commandPaletteMaxResults
  if (typeof defaultPaletteMax === 'number') {
    const appSettings = await call('update_app_settings', {
      patch: { 'ui.commandPaletteMaxResults': defaultPaletteMax + 5 },
    }, (payload) => {
      if (payload?.success !== true || !Array.isArray(payload.keys) || !payload.keys.includes('ui.commandPaletteMaxResults')) {
        throw new Error(`update_app_settings 回执无效：${JSON.stringify(payload)}`)
      }
    })
    if (appSettings) sideEffects.appSettingsChanged = true
  }
  const mcpConfig = await call('update_mcp_config', {
    content: JSON.stringify({
      servers: {
        [MCP_DEMO_SERVER]: { command: 'node', args: ['-e', 'process.exit(0)'], disabled: true },
      },
    }),
  }, (payload) => {
    if (payload?.success !== true || !Array.isArray(payload.servers) || !payload.servers.includes(MCP_DEMO_SERVER)) {
      throw new Error(`update_mcp_config 回执无效：${JSON.stringify(payload)}`)
    }
  })
  if (mcpConfig) sideEffects.mcpConfigChanged = true
  await call('get_mcp_server_status', {}, (payload) => {
    if ('token' in (payload ?? {}) || 'mode' in (payload ?? {})) throw new Error('get_mcp_server_status 泄露 token 或旧 mode 字段')
    if (!isAbsolute(String(payload?.settingsAbsPath))) throw new Error('get_mcp_server_status 未回执绝对 settingsAbsPath')
  })
  // 保持当前令牌认证开启，避免令后续验收调用失效
  await call('set_mcp_server_enabled', { enabled: true, requireAuth: true }, (payload) => {
    if (payload?.enabled !== true) throw new Error(`set_mcp_server_enabled 回执无效：${JSON.stringify(payload)}`)
  })

  // ── 七、导入编排三步（候选表 → 落位计划 → 完成）──────────────────────────────
  const importSrc = await mkdtemp(join(tmpdir(), 'inkmind-mcp-import-'))
  sideEffects.importSourceDir = importSrc
  const importFile = join(importSrc, '来稿.txt')
  await writeFile(importFile, '第一章 来稿\n\n山风吹过长街，灯笼在檐下轻轻摇晃。\n少年推开木门，走进了安静的院落。\n', 'utf8')
  const staged = await call('import_novel', { sources: [importFile] }, (payload) => {
    if (payload?.ok !== true || !isAbsolute(String(payload?.candidateFile)) || !isAbsolute(String(payload?.planFile))) {
      throw new Error(`import_novel 回执无效：${JSON.stringify(payload)}`)
    }
  })
  if (staged?.ok === true) {
    const candidates = JSON.parse(await readFile(String(staged.candidateFile), 'utf8'))
    const firstFile = Array.isArray(candidates?.files) ? candidates.files[0] : null
    if (!firstFile || !Array.isArray(firstFile.candidates) || firstFile.candidates.length < 1) {
      throw new Error('import_novel 候选表缺少可搬运文本')
    }
    const importPlan = {
      version: 1, title: 'MCP 验收导入书',
      chapters: [{ index: 1, title: '来稿开篇', startCandidate: firstFile.candidates[0].id, endLine: firstFile.lines }],
      design: [],
    }
    await writeFile(String(staged.planFile), `${JSON.stringify(importPlan, null, 2)}\n`, 'utf8')
    const placed = await call('import_place', { novelId: String(staged.novelId), planPath: String(staged.planFile) }, (payload) => {
      if (payload?.ok !== true || !(payload?.chapterCount >= 1)) throw new Error(`import_place 回执无效：${JSON.stringify(payload)}`)
    })
    if (placed?.ok !== true) throw new Error('import_place 未成功，跳过 import_finish 前置校验将失败')
    await call('import_finish', { novelId: String(staged.novelId), outcome: 'done' }, (payload) => {
      if (payload?.ok !== true || payload?.outcome !== 'done') throw new Error(`import_finish 回执无效：${JSON.stringify(payload)}`)
    })
  } else {
    results.push({ name: 'import_place', ok: false, reason: '前置 import_novel 未成功' })
    results.push({ name: 'import_finish', ok: false, reason: '前置 import_novel 未成功' })
  }
} catch (error) {
  failure = error
  console.error(`[mcp-acceptance] 主流程失败：${error instanceof Error ? error.message : String(error)}`)
} finally {
  await cleanupSideEffects()
  await client.close()
}

// ── 八、opencode 连接面 ───────────────────────────────────────────────────
// 共享宿主（本验收由同一个 OpenCode 后台服务托管）无法重启该服务：服务会缓存
// 「服务器尚未启动」的连接失败，之后不再重试。此模式只跳过客户端连接面，工具面仍由
// 官方 MCP SDK 直连逐个真调用；跳过会在报告里显式记录，不能静默当通过。
const opencodeSkipped = process.env.INKMIND_MCP_SKIP_OPENCODE_PROBE === '1'
const opencode = opencodeSkipped
  ? { connected: false, via: 'skipped', code: -1, stdout: '', stderr: 'skipped: shared OpenCode service caching (INKMIND_MCP_SKIP_OPENCODE_PROBE=1)' }
  : await probeOpencode()

const forbiddenTools = FORBIDDEN_TOOL_NAMES.filter(name => toolNames.includes(name))
const failed = results.filter(item => !item.ok)
const coveredNames = new Set(results.filter(item => item.ok).map(item => item.name))
const missingTools = toolNames.filter(name => !coveredNames.has(name))
const missingExpectedTools = EXPECTED_TOOL_NAMES.filter(name => !toolNames.includes(name))
const unexpectedTools = toolNames.filter(name => !EXPECTED_TOOL_NAMES.includes(name))
const report = {
  url: URL_,
  toolCount: toolNames.length,
  toolNames,
  expectedToolNames: EXPECTED_TOOL_NAMES,
  forbiddenTools,
  missingExpectedTools,
  unexpectedTools,
  missingTools,
  results,
  failedCount: failed.length,
  skippedCount: 0,
  skipped: [],
  failure: failure ? (failure instanceof Error ? failure.message : String(failure)) : null,
  cleanupFailures,
  opencode: {
    connected: opencode.connected,
    skipped: opencodeSkipped,
    via: opencode.via ?? '',
    code: opencode.code,
    stdout: opencode.stdout,
    stderr: opencode.stderr,
  },
  ok: failed.length === 0
    && missingTools.length === 0
    && missingExpectedTools.length === 0
    && unexpectedTools.length === 0
    && forbiddenTools.length === 0
    && (opencode.connected || opencodeSkipped)
    && failure === null
    && cleanupFailures.length === 0,
}
if (REPORT_PATH) {
  await mkdir(dirname(resolve(REPORT_PATH)), { recursive: true })
  await writeFile(resolve(REPORT_PATH), JSON.stringify(report, null, 2), 'utf-8')
}
console.log(`[mcp-acceptance] 逐工具验收：${results.length - failed.length}/${results.length} 通过，覆盖工具 ${coveredNames.size}/${toolNames.length}`)
for (const item of failed) console.log(`  ✗ ${item.name}：${item.reason}`)
for (const item of missingTools) console.log(`  ✗ 未覆盖工具：${item}`)
for (const item of missingExpectedTools) console.log(`  ✗ 工具清单缺少：${item}`)
for (const item of unexpectedTools) console.log(`  ✗ 工具清单多出：${item}`)
for (const item of forbiddenTools) console.log(`  ✗ 暴露禁止工具：${item}`)
for (const item of cleanupFailures) console.log(`  ✗ 清理失败：${item}`)
console.log(`[mcp-acceptance] opencode 连接面：${opencode.connected ? 'connected' : '未连接'}`)
if (!opencode.connected) console.log(opencode.stdout || opencode.stderr)

if (!report.ok) {
  console.error('[mcp-acceptance] 验收未通过')
  process.exit(1)
}
console.log('[mcp-acceptance] 验收通过')
