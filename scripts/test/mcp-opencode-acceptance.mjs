// 对外 MCP 服务真验收脚本（opencode 视角 + 官方 SDK 客户端）：
//
// 职责：对一个**已在运行**的墨灵对外 MCP 服务（Streamable HTTP + Bearer 令牌）逐个调用
// 全部对外工具，产出机器可读的验收报告（JSON）。任何工具调用失败即整脚本失败退出码 1。
//
// 两段验收：
//   1) opencode 连接面：跑 `opencode mcp list`，确认本项目 opencode.json 里配置的
//      inkmind 服务器状态为 connected（配置口径见仓库根 opencode.json；
//      令牌经 {env:INKMIND_MCP_TOKEN} 注入，绝不写进配置文件）。
//   2) 工具功能面：经官方 @modelcontextprotocol/sdk 客户端逐个调用全部工具，
//      覆盖读、写、代理对话、流水线、版本历史、自服务（设置/代理/技能/插件）全族。
//
// 用法（两个入参都可用环境变量给）：
//   INKMIND_MCP_URL=http://127.0.0.1:31415/mcp INKMIND_MCP_TOKEN=<令牌> \
//     node scripts/test/mcp-opencode-acceptance.mjs [--json <输出文件>]
//
// 纯 ESM JavaScript（无 TypeScript 语法）：本脚本由 node 直接执行，且要能在仓库外的
// 机器上独立跑；依赖只有官方 MCP SDK 与 node 内置模块。

import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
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
const TOKEN = process.env.INKMIND_MCP_TOKEN ?? ''
const args = process.argv.slice(2)
const jsonIndex = args.indexOf('--json')
const REPORT_PATH = jsonIndex >= 0 ? args[jsonIndex + 1] : ''

if (!TOKEN) {
  console.error('[mcp-acceptance] 缺少 INKMIND_MCP_TOKEN（墨灵设置页「对外 MCP 服务」的接入令牌）')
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
async function probeOpencode() {
  const list = async () => {
    const child = spawn('opencode', ['mcp', 'list'], {
      cwd: ROOT,
      shell: process.platform === 'win32',
      env: { ...process.env, INKMIND_MCP_TOKEN: TOKEN },
    })
    let stdout = ''
    let stderr = ''
    child.stdout?.on('data', chunk => { stdout += String(chunk) })
    child.stderr?.on('data', chunk => { stderr += String(chunk) })
    const code = await new Promise(resolve => {
      child.on('error', () => resolve(-1))
      child.on('exit', value => resolve(value ?? -1))
    })
    return { code, stdout, stderr, connected: /inkmind[^\n]*(connected|✓)/i.test(stdout) }
  }

  let attempt = await list()
  for (let round = 0; round < 2 && !attempt.connected; round += 1) {
    await new Promise(done => setTimeout(done, 3_000))
    attempt = await list()
  }
  if (!attempt.connected && process.env.INKMIND_MCP_SKIP_OPENCODE_RESTART !== '1') {
    // 连接态陈旧（后台服务缓存了旧配置/旧连接）：重启后台服务让它重读项目配置后再列一次。
    // 共享宿主（例如本测试本身由同一 OpenCode 后台服务托管）必须设置
    // INKMIND_MCP_SKIP_OPENCODE_RESTART=1：重启会杀死托管进程，验收应报告连接失败而不是自杀。
    await new Promise(resolve => {
      const restart = spawn('opencode', ['service', 'restart'], {
        cwd: ROOT,
        shell: process.platform === 'win32',
        env: { ...process.env, INKMIND_MCP_TOKEN: TOKEN },
      })
      restart.on('error', () => resolve())
      restart.on('exit', () => resolve())
    })
    await new Promise(done => setTimeout(done, 4_000))
    attempt = await list()
  }
  return {
    code: attempt.code,
    connected: attempt.connected,
    stdout: attempt.stdout.slice(0, 2000),
    stderr: attempt.stderr.slice(0, 1000),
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
const diagnostics = { lastRunStatus: null, lastChatStatus: null }
/** 本次运行唯一后缀：夹具 ID 不覆盖用户既有自定义代理/技能/插件同名条目 */
const RUN_TAG = Date.now().toString(36)
const CUSTOM_AGENT_ID = `mcp-acceptance-agent-${RUN_TAG}`
const SKILL_ID = `mcp-acceptance-skill-${RUN_TAG}`
const PLUGIN_NAME = `mcp-acceptance-demo-${RUN_TAG}`
/** 持久副作用台账：成功创建/修改即登记，无论主流程成败都在 finally 中清理/恢复 */
const sideEffects = {
  customAgentId: '',
  customAgentCreated: false,
  customAgentDeleted: false,
  skillId: '',
  skillCreated: false,
  pluginInstalled: false,
  pluginRemoved: false,
  writingChanged: false,
  previousWriting: null,
  chatTaskId: '',
  chatAborted: false,
  pipelineRun: null,
  pipelineAborted: false,
}
const cleanupFailures = []

/** 原始工具调用（清理阶段用：不经 call 记账，错误交调用方记录为清理失败） */
async function rawToolCall(name, args) {
  if (!toolNames.includes(name)) throw new Error(`工具清单中不存在 ${name}`)
  const result = await client.callTool({ name, arguments: args })
  if (result?.isError) throw new Error(errorText(result))
  return toolJson(result)
}

/** 读取出厂缺省章节字数区间（清理时若此前没有该键，用它恢复无副作用语义） */
async function defaultChapterWordsValue() {
  try {
    const raw = await readFile(join(APP_ROOT, 'defaults', 'constants.json'), 'utf8')
    const value = JSON.parse(raw)?.writing?.defaultChapterWords
    return typeof value === 'string' && value ? value : null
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
  if (sideEffects.pipelineRun && !sideEffects.pipelineAborted) {
    const { novelId, runId } = sideEffects.pipelineRun
    await attempt('恢复流水线运行', async () => {
      await rawToolCall('pipeline_abort', { novelId, runId })
      sideEffects.pipelineAborted = true
    })
  }
  if (sideEffects.customAgentCreated && !sideEffects.customAgentDeleted) {
    await attempt('删除自定义代理', async () => {
      await rawToolCall('delete_custom_agent', { id: sideEffects.customAgentId })
      sideEffects.customAgentDeleted = true
    })
  }
  if (sideEffects.skillCreated) {
    await attempt('卸载验收技能', async () => {
      await rawToolCall('manage_skills', { operation: 'uninstall', skillId: sideEffects.skillId })
      sideEffects.skillCreated = false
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
      const previous = sideEffects.previousWriting && typeof sideEffects.previousWriting.chapterWords === 'string'
        ? sideEffects.previousWriting.chapterWords
        : await defaultChapterWordsValue()
      if (!previous) throw new Error('无法确定原 chapterWords 缺省值，无法恢复 writing 设置')
      const payload = await rawToolCall('set_setting', { namespace: 'writing', section: { chapterWords: previous } })
      if (payload?.success !== true) throw new Error('set_setting 恢复未回执 success')
      sideEffects.writingChanged = false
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

  // ── 剧本面：新建剧本项目并验证完整剧本元素经 script 写入/体检 ──────────────
  const screenplay = await call('create_screenplay', { name: 'MCP 验收剧本', author: '验收' }, (payload) => {
    if (!payload?.id) throw new Error(`create_screenplay 未回执剧本 id：${JSON.stringify(payload)}`)
    if (payload.kind !== 'screenplay') throw new Error(`create_screenplay 类型不符：${String(payload.kind)}`)
  })
  const screenplayId = screenplay?.id ?? ''
  if (screenplayId) {
    const scriptRel = '剧本/正文/0001-完整元素.script'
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
  const chatTask = await call('chat', { novelId, agentId: 'writer', text: '请只回复两个字：收到' }, (payload) => {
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

  // ── 三、流水线面 ──────────────────────────────────────────────────────────
  const pipelineList = await call('list_pipelines', { novelId }, (payload) => {
    if (!Array.isArray(payload)) throw new Error('list_pipelines 未回执数组')
  })
  let pipelineId = pipelineList?.[0]?.id ?? ''
  if (!pipelineId) {
    const created = await call('create_pipeline', {
      novelId,
      name: 'MCP 验收流水线',
      description: '对外 MCP 验收用：写一份验收说明',
      blocks: [{
        kind: 'task',
        id: 'mcp-acceptance-task',
        // 目标必须点名唯一产物：正文创作代理一类会把「写文件」理解成写整章，
        // 产物对不上声明的路径 → 判定不过 → 反复修复回合（单轮数分钟），验收跑不完。
        goal: '把「墨灵对外 MCP 验收通过」这一行字写入 资料库/mcp-acceptance/流水线产物.txt。只写这一个文件、一行字即可，不要写正文、不要写章纲、不要写其它文件。',
        agentId: 'general',
        writes: ['资料库/mcp-acceptance/流水线产物.txt'],
      }],
    }, (payload) => {
      if (!payload?.id) throw new Error(`create_pipeline 未回执流水线 id：${JSON.stringify(payload)}`)
    })
    pipelineId = created?.id ?? ''
  }
  if (pipelineId) {
    const run = await call('run_pipeline', { novelId, pipelineId }, (payload) => {
      if (!payload?.runId) throw new Error(`run_pipeline 未回执 runId：${JSON.stringify(payload)}`)
    })
    if (run?.runId) {
      sideEffects.pipelineRun = { novelId, runId: run.runId }
      const terminalStatuses = new Set(['completed', 'completed_with_warnings', 'partial', 'failed', 'aborted', 'deadline'])
      const successStatuses = new Set(['completed', 'completed_with_warnings'])
      let runStatus = null
      for (let attempt = 0; attempt < 300; attempt += 1) {
        runStatus = await call('pipeline_status', { novelId, runId: run.runId }, () => undefined)
        diagnostics.lastRunStatus = runStatus
        if (runStatus?.status === 'paused') break
        if (runStatus && terminalStatuses.has(runStatus.status)) break
        await new Promise(done => setTimeout(done, 3000))
      }
      const units = Object.values(runStatus?.units ?? {}).map(unit => ({
        key: unit.key,
        status: unit.status,
        error: unit.error,
      }))
      // 未收口或被网络/凭据暂停：把运行记录（单元状态与在途痕迹）带进错误信息，便于定位卡点
      if (!runStatus || !runStatus.status || runStatus.status === 'running' || runStatus.status === 'pending' || runStatus.status === 'paused') {
        throw new Error(`pipeline_status 轮询未完成：流水线状态 ${String(runStatus?.status ?? 'unknown')}（单元：${JSON.stringify(units)}）`)
      }
      if (!successStatuses.has(runStatus.status)) {
        const reason = runStatus.terminalReason ? `：${runStatus.terminalReason}` : ''
        throw new Error(`流水线运行失败：status=${runStatus.status}${reason}（单元：${JSON.stringify(units)}）`)
      }
      const aborted = await call('pipeline_abort', { novelId, runId: run.runId }, () => undefined)
      if (aborted) {
        sideEffects.pipelineAborted = true
        sideEffects.pipelineRun = null
      }
    }
    await call('list_pipeline_runs', { novelId }, (payload) => {
      if (!Array.isArray(payload)) throw new Error('list_pipeline_runs 未回执数组')
    })
  }

  // ── 四、版本历史面 ────────────────────────────────────────────────────────
  const versions = await call('list_versions', { novelId }, (payload) => {
    if (!Array.isArray(payload)) throw new Error('list_versions 未回执数组')
  })
  const versionId = versions?.[0]?.id ?? versions?.[0]?.versionId ?? ''
  if (versionId) {
    await call('read_version_diff', { novelId, versionId }, () => undefined)
    await call('rollback_version', { novelId, versionId, content: fixtureContent }, () => undefined)
  }

  // ── 五、自服务面（设置 / 代理 / 技能 / 插件 / 工具权限）────────────────────
  const writingSnapshot = await call('get_settings', { namespace: 'writing' }, (payload) => {
    if (typeof payload !== 'object' || payload === null) throw new Error('get_settings 未回执对象')
  })
  sideEffects.previousWriting = writingSnapshot && typeof writingSnapshot === 'object' ? writingSnapshot : null
  const settingSaved = await call('set_setting', { namespace: 'writing', section: { chapterWords: '2600-3000' } }, (payload) => {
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
    scope: 'novel',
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
    name: 'MCP 验收技能',
    description: '对外 MCP 验收用技能',
    content: '# MCP 验收技能\n\n验收用技能正文。\n',
    bindAgentIds: ['writer'],
  }, (payload) => {
    if (payload?.id !== SKILL_ID) throw new Error(`create_skill 未回执 id：${JSON.stringify(payload)}`)
  })
  if (skillCreated) {
    sideEffects.skillId = SKILL_ID
    sideEffects.skillCreated = true
  }
  await call('read_skill_file', { skillId: SKILL_ID, path: `${SKILL_ID}/SKILL.md` }, (payload) => {
    if (!String(payload?.content ?? '').includes('验收用技能正文')) throw new Error('read_skill_file 内容与写入不一致')
  })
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
  ? { connected: false, code: -1, stdout: '', stderr: 'skipped: shared OpenCode service caching (INKMIND_MCP_SKIP_OPENCODE_PROBE=1)' }
  : await probeOpencode()

const failed = results.filter(item => !item.ok)
const report = {
  url: URL_,
  toolCount: toolNames.length,
  toolNames,
  results,
  failedCount: failed.length,
  diagnostics,
  failure: failure ? (failure instanceof Error ? failure.message : String(failure)) : null,
  cleanupFailures,
  opencode: {
    connected: opencode.connected,
    skipped: opencodeSkipped,
    code: opencode.code,
    stdout: opencode.stdout,
    stderr: opencode.stderr,
  },
  ok: failed.length === 0 && (opencode.connected || opencodeSkipped) && failure === null && cleanupFailures.length === 0,
}
if (REPORT_PATH) {
  await mkdir(dirname(resolve(REPORT_PATH)), { recursive: true })
  await writeFile(resolve(REPORT_PATH), JSON.stringify(report, null, 2), 'utf-8')
}
console.log(`[mcp-acceptance] 逐工具验收：${results.length - failed.length}/${results.length} 通过`)
for (const item of failed) console.log(`  ✗ ${item.name}：${item.reason}`)
for (const item of cleanupFailures) console.log(`  ✗ 清理失败：${item}`)
console.log(`[mcp-acceptance] opencode 连接面：${opencode.connected ? 'connected' : '未连接'}`)
if (!opencode.connected) console.log(opencode.stdout || opencode.stderr)

if (!report.ok) {
  console.error('[mcp-acceptance] 验收未通过')
  process.exit(1)
}
console.log('[mcp-acceptance] 验收通过')
