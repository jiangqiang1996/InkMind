// 对外 MCP 服务真验收脚本（opencode 视角 + 官方 SDK 客户端）：
//
// 职责：对一个**已在运行**的墨灵对外 MCP 服务（Streamable HTTP + Bearer 令牌）逐个调用
// 全部对外工具，产出机器可读的验收报告（JSON）。任何工具调用失败即整脚本失败退出码 1。
//
// 两段验收：
//   1) opencode 连接面：跑 `opencode mcp list`，确认本项目 opencode.json 里配置的
//      inkmind 服务器状态为 connected（配置口径见仓库根 opencode.json；
//      令牌经 {env:INKMIND_MCP_TOKEN} 注入，绝不写进配置文件）。
//   2) 工具功能面：经官方 @modelcontextprotocol/sdk 客户端逐个调用全部对外工具（47 个），
//      覆盖读、写、章节事务、代理对话、导入、版本历史与自服务（设置/代理/技能/插件/治理）全族。
//      generate_image 在未配置图像模型的环境下显式记为 skipped（不得伪造通过）；
//      设置 INKMIND_MCP_REQUIRE_IMAGE=1 可要求图像生成也必须真实成功。
//
// 副作用：会创建验收用作品/章节/技能/插件/草稿与导入原稿，修改写作/应用/MCP 设置（结束时恢复能恢复的部分）。
// 因此必须显式传 `--allow-side-effects`，并且只可在一次性工作空间（如 E2E 临时工作空间）运行。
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
import { dirname, join, resolve } from 'node:path'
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
/** 对外 MCP（内部模式）必须暴露的全量工具清单（workspaceCapabilities 单一真源，47 个） */
const EXPECTED_TOOL_NAMES = [
  'list_novels', 'list_files', 'list_novel_files', 'read_file', 'write_file',
  'list_agents', 'chat', 'chat_status', 'chat_abort',
  'list_versions', 'read_version_diff', 'rollback_version',
  'get_writing_params', 'get_settings', 'set_setting',
  'list_custom_agents', 'save_custom_agent', 'delete_custom_agent',
  'list_skills', 'read_skill_file', 'create_skill',
  'list_plugins', 'install_plugin', 'remove_plugin',
  'create_novel', 'create_screenplay', 'update_tool_bindings',
  'script',
  'chapter_write', 'chapter_patch', 'chapter_begin', 'chapter_append', 'chapter_commit', 'chapter_abort',
  'generate_image', 'count_words', 'inspect_body', 'check_chapter_titles', 'save_draft', 'run_skill_script', 'rename_scan',
  'import_novel', 'import_place', 'import_finish',
  'update_app_settings', 'update_mcp_config', 'manage_skills',
]
const TOKEN = process.env.INKMIND_MCP_TOKEN ?? ''
const ARGS = process.argv.slice(2)
const jsonIndex = ARGS.indexOf('--json')
const REPORT_PATH = jsonIndex >= 0 ? ARGS[jsonIndex + 1] : ''
const ALLOW_SIDE_EFFECTS = ARGS.includes('--allow-side-effects')

if (!TOKEN) {
  console.error('[mcp-acceptance] 缺少 INKMIND_MCP_TOKEN（墨灵设置页「对外 MCP 服务」的接入令牌）')
  process.exit(2)
}
if (!ALLOW_SIDE_EFFECTS) {
  console.error('[mcp-acceptance] 该验收会创建作品/章节/技能/插件/草稿/导入原稿并修改设置；请在一次性工作空间运行并显式传 --allow-side-effects')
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
console.log(`[mcp-acceptance] 已连接 ${URL_}，工具清单（${toolNames.length} 个）：${toolNames.join('、')}`)

/** 验收结果（逐工具一条） */
const results = []
/** 诊断快照（失败时随报告落盘：定位卡在哪一步用） */
const diagnostics = { lastChatStatus: null }
/** 本次运行唯一后缀：夹具 ID 不覆盖用户既有自定义代理/技能/插件同名条目 */
const RUN_TAG = Date.now().toString(36)
const CUSTOM_AGENT_ID = `mcp-acceptance-agent-${RUN_TAG}`
const SKILL_ID = `mcp-acceptance-skill-${RUN_TAG}`
const GOV_SKILL_ID = `mcp-acceptance-gov-${RUN_TAG}`
const DRAFT_NAME = `mcp-acceptance-draft-${RUN_TAG}`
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
  chatTaskId: '',
  chatAborted: false,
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
const IMAGE_NOT_CONFIGURED_MESSAGES = [
  factoryConstants?.imageGeneration?.notConfiguredMessage,
  factoryConstants?.imageGeneration?.noDefaultModelMessage,
].filter((value) => typeof value === 'string' && value)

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
  if (sideEffects.chatTaskId && !sideEffects.chatAborted) {
    await attempt('恢复 chat 任务', async () => {
      await rawToolCall('chat_abort', { taskId: sideEffects.chatTaskId })
      sideEffects.chatAborted = true
    })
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
      if (payload?.success !== true) throw new Error('set_setting 恢复未回执 success')
      sideEffects.writingChanged = false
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
    await attempt('清理验收临时文件与灵感草稿', async () => {
      await rm(join(sideEffects.workspaceRoot, '临时', 'mcp-acceptance'), { recursive: true, force: true })
      await rm(join(sideEffects.workspaceRoot, '.inkmind', 'global-assistant', 'drafts', DRAFT_NAME), { recursive: true, force: true })
    })
  }
}
/**
 * 调一个工具并记账。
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

// ── 主流程（失败也落报告：诊断快照随报告出，便于定位卡在哪一步）──────────────
let failure = null
try {
  // ── 夹具：先落一份可读写的文件与一本书（后续工具都以它们为入参）─────────────
  // 落点取工作空间根的临时目录（AGENTS.md 约定的临时文件落点；父目录由写入车道按需创建）
  const fixturePath = '临时/mcp-acceptance/说明.txt'
  const fixtureContent = `墨灵对外 MCP 验收夹具\n生成于：${new Date().toISOString()}\n`
  await call('write_file', { path: fixturePath, content: fixtureContent }, (payload) => {
    if (!payload?.filePath) throw new Error(`write_file 未回执文件路径：${JSON.stringify(payload)}`)
  })

  const createdNovel = await call('create_novel', { name: 'MCP 验收用书', author: '验收' }, (payload) => {
    if (!payload?.id) throw new Error(`create_novel 未回执小说 id：${JSON.stringify(payload)}`)
  })
  const novelId = createdNovel?.id ?? ''
  if (typeof createdNovel?.path === 'string' && createdNovel.path) sideEffects.workspaceRoot = dirname(createdNovel.path)

  // ── 一、清单与文件面 ──────────────────────────────────────────────────────
  await call('list_novels', {}, (payload) => {
    if (!Array.isArray(payload)) throw new Error('list_novels 未回执数组')
  })
  await call('list_files', { path: '' }, (payload) => {
    if (!Array.isArray(payload?.entries)) throw new Error('list_files 未回执条目数组')
  })
  if (novelId) {
    await call('list_novel_files', { novelId }, (payload) => {
      if (!Array.isArray(payload?.files)) throw new Error('list_novel_files 未回执文件数组')
    })
  }
  await call('read_file', { path: fixturePath }, (payload) => {
    if (!String(payload?.content ?? '').includes('墨灵对外 MCP 验收夹具')) throw new Error('read_file 内容与写入不一致')
  })

  // ── 创作事务面：章节整章写入 / 区间修补 / 草稿事务 / 统计体检 / 标题查重 / 改名扫描 / 草稿 / 生图 ──
  if (novelId) {
    const chapterPath = '正文/0001-风起时.txt'
    const chapterContent = [
      '风起时',
      '山雨欲来，村口的老槐树在风里轻轻摇晃。',
      '少年握紧手中的木剑，抬头望向远处的山路。',
    ].join('\n')
    await call('chapter_write', { novelId, file_path: chapterPath, content: chapterContent }, (payload) => {
      if (typeof payload?.filePath !== 'string' || !payload.filePath.endsWith('0001-风起时.txt')) {
        throw new Error(`chapter_write 未回执目标路径：${JSON.stringify(payload)}`)
      }
      if (!(payload.words > 0) || !(payload.blocks >= 1)) throw new Error(`chapter_write 字数/段落回执无效：${JSON.stringify(payload)}`)
    })
    await call('chapter_patch', {
      novelId,
      file_path: chapterPath,
      patches: [{ start_line: 3, end_line: 3, text: '山雨欲来，村口的老槐树在风中摇晃，叶子落了一地。' }],
    }, (payload) => {
      if (payload?.patched !== 1 || !(payload.words > 0)) throw new Error(`chapter_patch 回执无效：${JSON.stringify(payload)}`)
    })

    const draft = await call('chapter_begin', { novelId, file_path: '正文/0002-回声.txt' }, (payload) => {
      if (typeof payload?.draftId !== 'string' || !payload.draftId) throw new Error(`chapter_begin 未回执 draftId：${JSON.stringify(payload)}`)
    })
    if (draft?.draftId) {
      await call('chapter_append', {
        draftId: draft.draftId,
        blocks: ['回声', '夜色渐深，巷口只剩一盏昏黄的灯。', '她放轻脚步，沿着墙根慢慢向前走。'],
      }, (payload) => {
        if (payload?.accepted !== 3 || payload?.rejected !== 0) throw new Error(`chapter_append 段落回执无效：${JSON.stringify(payload)}`)
      })
      await call('chapter_commit', { draftId: draft.draftId }, (payload) => {
        if (typeof payload?.filePath !== 'string' || !(payload.words > 0)) throw new Error(`chapter_commit 回执无效：${JSON.stringify(payload)}`)
      })
    }
    const abortDraft = await call('chapter_begin', { novelId, file_path: '正文/0003-暂存.txt' }, (payload) => {
      if (typeof payload?.draftId !== 'string' || !payload.draftId) throw new Error(`chapter_begin(abort) 未回执 draftId：${JSON.stringify(payload)}`)
    })
    if (abortDraft?.draftId) {
      await call('chapter_abort', { draftId: abortDraft.draftId }, (payload) => {
        if (payload?.aborted !== true || payload?.draftId !== abortDraft.draftId) throw new Error(`chapter_abort 回执无效：${JSON.stringify(payload)}`)
      })
    }

    await call('get_writing_params', { novelId }, (payload) => {
      const range = payload?.params?.['novel.chapterWords']
      if (!range || typeof range.min !== 'number' || typeof range.max !== 'number' || range.unit !== 'word' || !range.source) {
        throw new Error(`get_writing_params 回执无效：${JSON.stringify(payload)}`)
      }
    })
    await call('count_words', { novelId, path: chapterPath }, (payload) => {
      if (!(payload?.total > 0) || !Array.isArray(payload.files) || typeof payload.within !== 'boolean') {
        throw new Error(`count_words 回执无效：${JSON.stringify(payload)}`)
      }
    })
    await call('inspect_body', { novelId, paths: chapterPath, mode: 'format' }, (payload) => {
      const file = Array.isArray(payload?.files) ? payload.files[0] : null
      if (!file || file.error || !file.inspection) throw new Error(`inspect_body 回执无效：${JSON.stringify(payload)}`)
    })
    await call('check_chapter_titles', { novelId, scope: 'all' }, (payload) => {
      if (payload?.scope !== 'all' || payload?.hasDuplicates !== false || !(payload?.total >= 2)) {
        throw new Error(`check_chapter_titles 回执无效：${JSON.stringify(payload)}`)
      }
    })
    await call('rename_scan', { novelId, oldName: '老槐树' }, (payload) => {
      if (payload?.ok !== true || !(payload?.hitCount >= 1) || !Array.isArray(payload.hits)) {
        throw new Error(`rename_scan 回执无效：${JSON.stringify(payload)}`)
      }
    })
    // 图像生成：未配置图像模型时显式 skipped（不伪造通过）；配置后校验真实产出
    try {
      const result = await client.callTool({
        name: 'generate_image',
        arguments: { novelId, prompt: '水墨风格的山间小路与远山，色调清冷', cover_text: false, output_dir: '资料库/mcp-acceptance-image' },
      })
      if (result?.isError) {
        const message = errorText(result)
        if (IMAGE_NOT_CONFIGURED_MESSAGES.some(item => message.includes(item))) {
          results.push({ name: 'generate_image', ok: true, skipped: true, reason: message })
        } else {
          results.push({ name: 'generate_image', ok: false, reason: message })
        }
      } else {
        const payload = toolJson(result)
        if (!Array.isArray(payload?.files) || payload.files.length === 0) throw new Error(`generate_image 未回执图片文件：${JSON.stringify(payload)}`)
        results.push({ name: 'generate_image', ok: true, summary: summarize(payload) })
      }
    } catch (error) {
      results.push({ name: 'generate_image', ok: false, reason: error instanceof Error ? error.message : String(error) })
    }
  }
  await call('save_draft', {
    draftName: DRAFT_NAME,
    fileName: '设定.md',
    content: '# 验收草稿\n\n用于验证灵感草稿落盘与建书复制能力。\n',
  }, (payload) => {
    if (payload?.ok !== true || !(payload?.chars > 0)) throw new Error(`save_draft 回执无效：${JSON.stringify(payload)}`)
  })

  // ── 剧本面：新建剧本项目（同时验证 drafts 复制草稿）并验证完整剧本元素经 script 写入/体检 ──
  const screenplay = await call('create_screenplay', {
    name: 'MCP 验收剧本',
    author: '验收',
    drafts: [{ draftName: DRAFT_NAME, fileName: '设定.md', targetPath: '设计/验收草稿设定.md' }],
  }, (payload) => {
    if (!payload?.id) throw new Error(`create_screenplay 未回执剧本 id：${JSON.stringify(payload)}`)
    if (payload.kind !== 'screenplay') throw new Error(`create_screenplay 类型不符：${String(payload.kind)}`)
    if (payload.draftsCopied !== 1) throw new Error(`create_screenplay drafts 未复制草稿：${JSON.stringify(payload)}`)
  })
  const screenplayId = screenplay?.id ?? ''
  if (typeof screenplay?.path === 'string') {
    const copied = await readFile(join(screenplay.path, '设计', '验收草稿设定.md'), 'utf8')
    if (!copied.includes('验收草稿')) throw new Error('create_screenplay drafts 复制内容与草稿不一致')
  }
  if (screenplayId) {
    // 剧本正文目录为 剧本/（与小说的 正文/ 隔离）
    const scriptRel = '剧本/0001-完整元素.script'
    const scriptContent = `〔集〕第1集 完整元素

场1 闪回 内景 老宅书房 夜
人物：沈砚、管家
> 灯影摇晃。
> 门开了一条缝。
沈砚（画外音）：把灯点上。
（停顿）
旁白：三年前，这座宅子还亮着灯。
字幕：三年后
音效：雷声
音乐：钢琴渐入
镜头：特写 掌心断木屑
-> 外景 街道 日
`
    await call('script', { action: 'write', novelId: screenplayId, file_path: scriptRel, content: scriptContent }, (payload) => {
      if (!payload?.filePath) throw new Error(`script write 未回执 filePath：${JSON.stringify(payload)}`)
    })
    await call('script', { action: 'inspect', novelId: screenplayId, paths: scriptRel }, (payload) => {
      const file = Array.isArray(payload?.files) ? payload.files[0] : null
      if (!file) throw new Error('script inspect 未回执文件结果')
      if (file.scenes !== 1) throw new Error(`script inspect 场数不符：${String(file.scenes)}`)
      if (!Array.isArray(file.issues)) throw new Error('script inspect 未回执 issues 数组')
      const types = Array.isArray(file.sceneList) ? file.sceneList.length : -1
      if (types !== 1) throw new Error(`script inspect sceneList 不符：${String(types)}`)
    })
  }

  // ── 二、代理与对话面 ──────────────────────────────────────────────────────
  await call('list_agents', {}, (payload) => {
    if (!Array.isArray(payload) || payload.length === 0) throw new Error('list_agents 未回执代理清单')
  })
  const chatTask = await call('chat', { novelId, agentId: 'novel-writer', text: '请只回复两个字：收到' }, (payload) => {
    if (!payload?.taskId) throw new Error(`chat 未回执 taskId：${JSON.stringify(payload)}`)
  })
  if (chatTask?.taskId) {
    sideEffects.chatTaskId = chatTask.taskId
    // 对话是后台任务：轮询到终态再取文本（真实模型回合并发）
    let status = null
    for (let attempt = 0; attempt < 120; attempt += 1) {
      status = await call('chat_status', { taskId: chatTask.taskId }, () => undefined)
      diagnostics.lastChatStatus = status
      if (status && status.status !== 'running') break
      await new Promise(done => setTimeout(done, 2000))
    }
    if (!status || status.status === 'running') throw new Error('chat_status 轮询超时：对话未收口')
    if (status.status === 'error') throw new Error(`对话任务失败：${status.error ?? '(无原因)'}`)
    const aborted = await call('chat_abort', { taskId: chatTask.taskId }, () => undefined)
    if (aborted) {
      sideEffects.chatAborted = true
      sideEffects.chatTaskId = ''
    }
  }

  // ── 四、版本历史面 ────────────────────────────────────────────────────────
  if (novelId) {
    // 每本书初始没有任何版本：先在该书内写入一份文件产生提交，再验证查看与回滚
    const versionedPath = `${novelId}/资料库/mcp-acceptance-${RUN_TAG}.md`
    const versionedContent = `# MCP 验收版本文件\n\n${new Date().toISOString()}\n`
    await call('write_file', { path: versionedPath, content: versionedContent }, (payload) => {
      if (!payload?.versionId) throw new Error(`版本文件写入未回执 versionId：${JSON.stringify(payload)}`)
    })
    const versions = await call('list_versions', { novelId }, (payload) => {
      if (!Array.isArray(payload)) throw new Error('list_versions 未回执数组')
      if (payload.length === 0) throw new Error('list_versions 未返回刚产生的版本')
    })
    const versionId = versions?.[0]?.id ?? versions?.[0]?.versionId ?? ''
    if (!versionId) throw new Error('list_versions 条目缺少 versionId')
    await call('read_version_diff', { novelId, versionId }, (payload) => {
      if (typeof payload?.afterContent !== 'string') throw new Error('read_version_diff 未回执 afterContent')
    })
    await call('rollback_version', { novelId, versionId, content: versionedContent }, (payload) => {
      if (payload?.success !== true) throw new Error(`rollback_version 未回执 success：${JSON.stringify(payload)}`)
    })
  }

  // ── 五、自服务面（设置 / 代理 / 技能 / 插件 / 工具权限）────────────────────
  const writingSnapshot = await call('get_settings', { namespace: 'writing' }, (payload) => {
    if (typeof payload !== 'object' || payload === null) throw new Error('get_settings 未回执对象')
  })
  sideEffects.previousWriting = writingSnapshot && typeof writingSnapshot === 'object' ? writingSnapshot : null
  const settingSaved = await call('set_setting', { namespace: 'writing', section: { chapterWords: { min: 2600, max: 3000 } } }, (payload) => {
    if (payload?.success !== true) throw new Error('set_setting 未回执 success')
  })
  if (settingSaved) sideEffects.writingChanged = true
  await call('list_custom_agents', {}, (payload) => {
    if (!Array.isArray(payload)) throw new Error('list_custom_agents 未回执数组')
  })
  const customAgent = await call('save_custom_agent', {
    id: CUSTOM_AGENT_ID,
    name: 'MCP 验收代理',
    instructions: '对外 MCP 验收用代理',
    tools: ['read'],
    domain: 'novel',
  }, (payload) => {
    if (!payload?.id) throw new Error(`save_custom_agent 未回执 id：${JSON.stringify(payload)}`)
  })
  if (customAgent?.id) {
    sideEffects.customAgentId = customAgent.id
    sideEffects.customAgentCreated = true
    // 工具权限面改在临时自定义代理上验证：随 deletes 一并清理，不污染内置 research 绑定
    await call('update_tool_bindings', { agentId: customAgent.id, toolNames: ['read', 'write'] }, (payload) => {
      if (!Array.isArray(payload?.toolNames)) throw new Error('update_tool_bindings 未回执工具清单')
    })
    const deleted = await call('delete_custom_agent', { id: customAgent.id }, (payload) => {
      if (payload?.success !== true) throw new Error('delete_custom_agent 未回执 success')
    })
    if (deleted) sideEffects.customAgentDeleted = true
  }
  await call('list_skills', { withTree: true }, (payload) => {
    if (!payload) throw new Error('list_skills 未回执内容')
  })
  const skillCreated = await call('create_skill', {
    id: SKILL_ID,
    projectKind: 'novel',
    name: 'MCP 验收技能',
    description: '对外 MCP 验收用技能',
    content: '# MCP 验收技能\n\n验收用技能正文。\n',
    files: [{ path: 'scripts/greet.mjs', content: "console.log('mcp-acceptance-script-ok')\n" }],
    bindAgentIds: ['novel-writer'],
  }, (payload) => {
    if (payload?.id !== SKILL_ID) throw new Error(`create_skill 未回执 id：${JSON.stringify(payload)}`)
  })
  if (skillCreated) sideEffects.skillIds.push(SKILL_ID)
  await call('read_skill_file', { skillId: SKILL_ID, path: `${SKILL_ID}/SKILL.md` }, (payload) => {
    if (!String(payload?.content ?? '').includes('验收用技能正文')) throw new Error('read_skill_file 内容与写入不一致')
  })
  await call('run_skill_script', { skillId: SKILL_ID, script: 'scripts/greet.mjs', args: [] }, (payload) => {
    if (payload?.exitCode !== 0 || !String(payload?.stdout ?? '').includes('mcp-acceptance-script-ok')) {
      throw new Error(`run_skill_script 回执无效：${JSON.stringify(payload)}`)
    }
  })
  const govSkill = await call('manage_skills', {
    operation: 'create',
    id: GOV_SKILL_ID,
    projectKind: 'novel',
    name: 'MCP 验收治理技能',
    description: '对外 MCP 治理能力验收用技能',
    content: '# MCP 验收治理技能\n\n验收用治理技能正文。\n',
  }, (payload) => {
    if (payload?.id !== GOV_SKILL_ID) throw new Error(`manage_skills(create) 未回执 id：${JSON.stringify(payload)}`)
  })
  if (govSkill) sideEffects.skillIds.push(GOV_SKILL_ID)
  await call('list_plugins', {}, (payload) => {
    if (typeof payload?.pluginDir !== 'string') throw new Error('list_plugins 未回执插件目录')
  })
  const pluginInstalled = await call('install_plugin', {
    name: PLUGIN_NAME,
    files: [
      { path: 'package.json', content: JSON.stringify({ name: PLUGIN_NAME, version: '1.0.0', main: 'index.js' }) },
      { path: 'index.js', content: 'export const apply = () => {}\n' },
    ],
  }, (payload) => {
    if (!payload?.name) throw new Error(`install_plugin 未回执插件名：${JSON.stringify(payload)}`)
  })
  if (pluginInstalled) sideEffects.pluginInstalled = true
  const pluginRemoved = await call('remove_plugin', { name: PLUGIN_NAME }, (payload) => {
    if (payload?.success !== true) throw new Error('remove_plugin 未回执 success')
  })
  if (pluginRemoved) sideEffects.pluginRemoved = true

  // ── 六、治理能力与导入编排（update_app_settings / update_mcp_config / import_novel+place+finish）──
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

  const importSrc = await mkdtemp(join(tmpdir(), 'inkmind-mcp-import-'))
  sideEffects.importSourceDir = importSrc
  const importFile = join(importSrc, '来稿.txt')
  await writeFile(importFile, '第一章 来稿\n\n山风吹过长街，灯笼在檐下轻轻摇晃。\n少年推开木门，走进了安静的院落。\n', 'utf8')
  const imported = await call('import_novel', { sources: [importFile] }, (payload) => {
    if (payload?.ok !== true || typeof payload?.novelId !== 'string' || typeof payload?.candidateFile !== 'string' || typeof payload?.planFile !== 'string') {
      throw new Error(`import_novel 回执无效：${JSON.stringify(payload)}`)
    }
  })
  if (imported?.ok === true) {
    const table = JSON.parse(await readFile(imported.candidateFile, 'utf8'))
    const sourceFile = Array.isArray(table?.files) ? table.files.find(item => typeof item?.text === 'string' && item.lines >= 1) : null
    if (!sourceFile) throw new Error('import_novel 候选表缺少可搬运文本文件')
    const plan = {
      version: 1,
      chapters: [{ index: 1, title: '来稿开篇', source: sourceFile.text, startLine: 1, endLine: sourceFile.lines }],
      design: [],
    }
    await writeFile(imported.planFile, `${JSON.stringify(plan, null, 2)}\n`, 'utf8')
    const placed = await call('import_place', { novelId: imported.novelId, planPath: imported.planFile }, (payload) => {
      if (payload?.ok !== true || payload?.chapterCount < 1 || (payload?.failed?.length ?? 0) > 0 || (payload?.rejections?.length ?? 0) > 0) {
        throw new Error(`import_place 回执无效：${JSON.stringify(payload)}`)
      }
    })
    if (placed?.ok !== true) throw new Error('import_place 未成功，跳过 import_finish 前置校验将失败')
    await call('import_finish', { novelId: imported.novelId, outcome: 'done', note: 'MCP 验收导入完成' }, (payload) => {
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

// ── 七、opencode 连接面 ───────────────────────────────────────────────────
// 共享宿主（本验收由同一个 OpenCode 后台服务托管）无法重启该服务：服务会缓存
// 「服务器尚未启动」的连接失败，之后不再重试。此模式只跳过客户端连接面，工具面仍由
// 官方 MCP SDK 直连逐个真调用；跳过会在报告里显式记录，不能静默当通过。
const opencodeSkipped = process.env.INKMIND_MCP_SKIP_OPENCODE_PROBE === '1'
const opencode = opencodeSkipped
  ? { connected: false, via: 'skipped', code: -1, stdout: '', stderr: 'skipped: shared OpenCode service caching (INKMIND_MCP_SKIP_OPENCODE_PROBE=1)' }
  : await probeOpencode()

const failed = results.filter(item => !item.ok)
const skipped = results.filter(item => item.ok && item.skipped)
const coveredNames = new Set(results.filter(item => item.ok || item.skipped).map(item => item.name))
const missingTools = toolNames.filter(name => !coveredNames.has(name))
const missingExpectedTools = EXPECTED_TOOL_NAMES.filter(name => !toolNames.includes(name))
const unexpectedTools = toolNames.filter(name => !EXPECTED_TOOL_NAMES.includes(name))
const requireImage = process.env.INKMIND_MCP_REQUIRE_IMAGE === '1'
const imageSkipped = skipped.some(item => item.name === 'generate_image')
const report = {
  url: URL_,
  toolCount: toolNames.length,
  toolNames,
  expectedToolNames: EXPECTED_TOOL_NAMES,
  missingExpectedTools,
  unexpectedTools,
  missingTools,
  results,
  failedCount: failed.length,
  skippedCount: skipped.length,
  skipped: skipped.map(item => ({ name: item.name, reason: item.reason ?? '' })),
  diagnostics,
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
    && (opencode.connected || opencodeSkipped)
    && failure === null
    && cleanupFailures.length === 0
    && !(requireImage && imageSkipped),
}
if (REPORT_PATH) {
  await mkdir(dirname(resolve(REPORT_PATH)), { recursive: true })
  await writeFile(resolve(REPORT_PATH), JSON.stringify(report, null, 2), 'utf-8')
}
console.log(`[mcp-acceptance] 逐工具验收：${results.length - failed.length}/${results.length} 通过，覆盖工具 ${coveredNames.size}/${toolNames.length}`)
for (const item of failed) console.log(`  ✗ ${item.name}：${item.reason}`)
for (const item of skipped) console.log(`  - 跳过（未验证）${item.name}：${item.reason}`)
for (const item of missingTools) console.log(`  ✗ 未覆盖工具：${item}`)
for (const item of missingExpectedTools) console.log(`  ✗ 工具清单缺少：${item}`)
for (const item of unexpectedTools) console.log(`  ✗ 工具清单多出：${item}`)
for (const item of cleanupFailures) console.log(`  ✗ 清理失败：${item}`)
console.log(`[mcp-acceptance] opencode 连接面：${opencode.connected ? 'connected' : '未连接'}`)
if (!opencode.connected) console.log(opencode.stdout || opencode.stderr)

if (!report.ok) {
  console.error('[mcp-acceptance] 验收未通过')
  process.exit(1)
}
console.log('[mcp-acceptance] 验收通过')
