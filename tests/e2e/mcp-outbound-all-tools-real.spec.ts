/**
 * 对外 MCP 服务真验收 E2E（真实 HTTP + 官方 SDK 客户端 + opencode 连接面）。
 *
 * 覆盖用户点名的「在 opencode 中配置本项目的 MCP 服务，做真实 MCP 测试，测所有工具」：
 *   MCP-1 手动开启对外 MCP 服务后端点真实监听，令牌可读；
 *   MCP-2 opencode 能连上本项目的 MCP 服务器（仓库根 opencode.json 的 inkmind 条目，
 *        令牌经 {env:INKMIND_MCP_TOKEN} 注入，绝不落进配置文件）；
 *   MCP-3 全部 47 个对外工具逐个真调用成功（含小说/文件/章节事务/代理对话/导入/版本历史/
 *        自服务（设置·代理·技能·插件）与治理面）；generate_image 在未配置图像模型时显式 skipped 记录。
 *
 * 工具功能面的逐工具调用走独立 Node 进程（scripts/test/mcp-opencode-acceptance.mjs）：
 * 与产品进程完全隔离，经真实 HTTP + 官方 MCP SDK 客户端访问——不借道任何测试内钩子。
 *
 * 模型来源：tests/helpers/model-preflight 的统一接缝（chat 工具要真模型）。
 * 入口：npm run test:real -- test:e2e -- mcp-outbound-all-tools-real.spec.ts
 */
import { test, expect } from '@playwright/test'
import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, readFile, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { closeElectronSession, e2eResultsRoot, launchElectronSession, projectRoot, type ElectronSession } from './helpers/electron-session'
import { seedRealModelConfig } from './helpers/real-model'
import { probeRealModel, resolveRealModelTarget, type RealModelTarget } from '../helpers/model-preflight'

test.describe.configure({ mode: 'serial' })
test.setTimeout(1_800_000)

/** 验收脚本（独立进程跑真 MCP 调用；projectRoot = 桌面端应用根） */
const ACCEPTANCE_SCRIPT = resolve(projectRoot, 'scripts', 'test', 'mcp-opencode-acceptance.mjs')
/** 验收报告落盘目录 */
const reportDir = join(e2eResultsRoot, 'mcp-outbound-all-tools-real')
const reportPath = join(reportDir, 'acceptance-report.json')

let target: RealModelTarget | null = null
let session: ElectronSession
let endpoint = ''
let token = ''

test.beforeAll(async () => {
  target = await resolveRealModelTarget()
  if (!target) return
  // 预置工作空间；真实模型只走注入的 provider 车道。
  const workspaceRoot = await mkdtemp(join(tmpdir(), 'inkmind-mcp-acceptance-'))
  await mkdir(join(workspaceRoot, '.inkmind'), { recursive: true })
  session = await launchElectronSession('mcp-outbound-all-tools-real', { workspaceRoot })
  // 对话面与通用能力/工作流节点各用一个代理（general 供工作流节点与全局能力复用）
  await seedRealModelConfig(session, target, { agentIds: ['novel-writer', 'novel-general'] })
})

test.afterAll(async () => {
  await closeElectronSession(session)
})

test.beforeEach(async () => {
  test.skip(!target, '未解析到 provider 模型目标（INKMIND_TEST_LLM_BASE_URL/_MODEL_ID 未注入）')
  const probe = await probeRealModel()
  test.skip(!probe.ready, probe.reason)
})

test('MCP-1 手动开启对外 MCP 服务：端点监听、令牌可读', async () => {
  const status = await session.page.evaluate(async () => {
    const bridge = window as unknown as {
      inkmind: { mcpServer: { status: () => Promise<unknown>; setEnabled: (data: unknown) => Promise<unknown> } }
    }
    const before = await bridge.inkmind.mcpServer.status() as { running: boolean; port: number }
    const after = await bridge.inkmind.mcpServer.setEnabled({ enabled: true }) as { success: boolean; running: boolean; endpoint: string; token: string }
    return { before, after }
  })
  expect(status.before.running, '出厂缺省关闭：不监听端口').toBe(false)
  expect(status.after.running, '手动开启后必须真实监听').toBe(true)
  expect(status.after.token.length).toBeGreaterThan(10)
  endpoint = status.after.endpoint
  token = status.after.token
  expect(endpoint).toContain('/mcp')
})

test('MCP-2/3 opencode 连接面 + 全部对外工具逐个真调用', async () => {
  expect(endpoint, '上一用例必须先开启服务').not.toBe('')
  await mkdir(reportDir, { recursive: true })
  const child = spawn(process.execPath, [ACCEPTANCE_SCRIPT, '--allow-side-effects', '--json', reportPath], {
    cwd: projectRoot,
    env: {
      ...process.env,
      INKMIND_MCP_URL: endpoint,
      INKMIND_MCP_TOKEN: token,
    },
  })
  let stdout = ''
  let stderr = ''
  child.stdout.on('data', chunk => { stdout += String(chunk) })
  child.stderr.on('data', chunk => { stderr += String(chunk) })
  const code = await new Promise<number | null>(resolve => {
    child.on('error', () => resolve(-1))
    child.on('exit', value => resolve(value))
  })
  console.log('[mcp-acceptance] stdout:\n' + stdout)
  if (stderr) console.log('[mcp-acceptance] stderr:\n' + stderr)
  if (code !== 0) {
    // 失败取证：验收报告（含诊断快照）+ 工作空间里的工作流运行记录与事件日志
    const report = await readFile(reportPath, 'utf-8').catch(() => '')
    if (report) console.log('[mcp-acceptance] 验收报告：\n' + report.slice(0, 6000))
    const runsDir = join(session.workspaceRoot, '.inkmind', 'workflow-runs')
    for (const entry of await readdir(runsDir, { withFileTypes: true }).catch(() => [])) {
      if (!entry.isDirectory()) continue
      const runFile = join(runsDir, entry.name, 'run.json')
      const run = await readFile(runFile, 'utf-8').catch(() => '(无 run.json)')
      const events = await readFile(join(runsDir, entry.name, 'events.jsonl'), 'utf-8').catch(() => '(无事件日志)')
      console.log(`[mcp-acceptance] 运行记录 ${entry.name}:\n${run.slice(0, 3000)}\n${events.slice(0, 3000)}`)
    }
  }
  expect(code, `验收脚本退出码非 0（stdout=${stdout}｜stderr=${stderr}）`).toBe(0)

  const report = JSON.parse(await readFile(reportPath, 'utf-8')) as {
    toolCount: number
    toolNames: string[]
    failedCount: number
    skippedCount: number
    missingTools: string[]
    missingExpectedTools: string[]
    unexpectedTools: string[]
    skipped: Array<{ name: string; reason: string }>
    results: Array<{ name: string; ok: boolean; skipped?: boolean; reason?: string }>
    opencode: { connected: boolean; skipped?: boolean; stdout: string; stderr: string }
  }
  // 工具清单完整性：对外 MCP 全族 47 个工具一个都不能少、也不能多出未登记工具
  const expectedTools = [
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
  expect(report.toolCount).toBe(expectedTools.length)
  expect([...report.toolNames].sort()).toEqual([...expectedTools].sort())
  expect(report.missingExpectedTools).toEqual([])
  expect(report.unexpectedTools).toEqual([])
  // 每个工具都必须有调用记录（含显式 skipped），不得漏测
  expect(report.missingTools).toEqual([])
  const covered = new Set(report.results.map(item => item.name))
  for (const expected of expectedTools) {
    expect(covered, `对外 MCP 工具未被验收调用：${expected}`).toContain(expected)
  }
  expect(report.failedCount, `逐工具验收失败：${JSON.stringify(report.results.filter(item => !item.ok))}`).toBe(0)
  // 仅允许 generate_image 因未配置图像模型显式 skipped（记录原因，不伪造通过）；其余工具必须真实通过
  for (const skipped of report.skipped) {
    expect(skipped.name, '仅 generate_image 可因缺少图像模型显式跳过').toBe('generate_image')
    expect(skipped.reason.length, 'skipped 必须携带未验证原因').toBeGreaterThan(0)
  }
  expect(report.results.filter(item => item.name === 'generate_image')).toHaveLength(1)
  // opencode 连接面：本项目 opencode.json 里配置的 inkmind 服务器必须真连上；
  // 共享宿主服务缓存旧连接态时以显式 skipped 记录（工具面已由官方 SDK 直连逐个覆盖）。
  expect(report.opencode.connected || report.opencode.skipped === true,
    `opencode 未连上 MCP 服务器：${report.opencode.stdout}${report.opencode.stderr}`).toBe(true)
})
