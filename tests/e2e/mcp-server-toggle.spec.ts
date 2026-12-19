/**
 * 专项 E2E：对外 MCP 服务默认关闭，不白占端口号；用户在设置面板手动开启后才开始监听。
 *
 * 钉的用户诉求：「默认关闭对外的 MCP 服务端，避免占用端口号。用户需要手动打开开关，
 * 此时才开始占用端口号。」修复前的行为是 main/index.ts 开机无条件 startMcpServer、
 * 且 constants.mcpServer.enabled 出厂为 true —— 哪怕用户从没碰过开关，31415 也一直被占。
 *
 * 四条断言（端口事实用测试进程发起的真实 TCP 连接探测，不读应用自报的运行态字段）：
 *   MS-1 出厂缺省关闭：面板开关为关、服务未运行、端口无人监听；
 *   MS-2 手动开启：开始监听，端口被占，且启停意图已落盘（重启后按此恢复）；
 *   MS-3 手动停用：端口释放，意图同步落盘为关闭；
 *   MS-4 运行模式可独立选择并持久化；
 *   MS-5 接入认证默认开启：关闭后免令牌可握手（落盘 requireAuth: false），重新开启立即恢复 401。
 * 「重启后仍按上次选择运行」由集成测试 tests/integration/mcp-server-lifecycle.spec.ts 的 L3 钉
 * （e2e 不重启应用进程，避免 35 分钟量级套件里再插一次全量冷启）。
 *
 * 端口与 settings.yaml 文件名均经渲染层常量快照取（constants 单一真源，不在用例里硬编码）；
 * 端口在工作空间常量里覆盖为本次预留的空闲端口——宿主机上可能同时跑着已开启 MCP 的真实实例，
 * 用默认端口会让「端口未被占用」这类断言被环境噪声打红（本机实测过）。
 */
import { test, expect, type Page } from '@playwright/test'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import net from 'node:net'
import { closeElectronSession, launchElectronSession, type ElectronSession } from './helpers/electron-session'

test.describe.configure({ mode: 'serial' })
test.setTimeout(120_000)

let session: ElectronSession
let settings: Page
let workspaceRoot = ''
let port = 0
let settingsFileName = ''

/** 先占一个临时端口再释放，取到当前进程大概率空闲的具体端口（避免与既有实例抢默认端口） */
async function reserveFreePort(): Promise<number> {
  for (let attempt = 0; attempt < 10; attempt++) {
    const probe = createServer()
    await new Promise<void>(resolve => { probe.listen(0, '127.0.0.1', resolve) })
    const address = probe.address()
    const candidate = typeof address === 'object' && address ? address.port : 0
    await new Promise<void>(resolve => { probe.close(() => resolve()) })
    if (candidate > 0) return candidate
  }
  throw new Error('取不到空闲端口')
}

/** 端口是否真有人在监听（真实 TCP 连接；连不上即端口未被占用） */
function portAcceptsConnections(target: number): Promise<boolean> {
  return new Promise(resolve => {
    const socket = net.connect({ host: '127.0.0.1', port: target })
    const settle = (accepting: boolean) => { socket.destroy(); resolve(accepting) }
    socket.once('connect', () => settle(true))
    socket.once('error', () => settle(false))
  })
}

/** 启停意图在工作空间 settings.yaml 的落盘内容（缺段=从未手动开启过） */
async function persistedIntent(): Promise<string | null> {
  const text = await readFile(join(workspaceRoot, '.inkmind', settingsFileName), 'utf-8').catch(() => '')
  return text.includes('inkmind-mcp-server') ? text : null
}

/** 面板上的启停开关（MCP 接入页 → 对外 MCP 服务段） */
function toggle() {
  return settings.locator('.mcp-access-panel .ma-row')
    .filter({ hasText: '启用对外 MCP 服务' })
    .locator('.n-switch')
}

async function openSettingsWindow(): Promise<Page> {
  if (settings && !settings.isClosed()) return settings
  const opened = session.app.waitForEvent('window', { timeout: 15_000 })
  await session.page.locator('[data-testid="settings-btn"]').first().click()
  settings = await opened
  await expect(settings.locator('.settings-layout')).toBeVisible({ timeout: 15_000 })
  return settings
}

/** 进入「MCP 接入」面板并等对外 MCP 服务段装载完成 */
async function openMcpPanel(): Promise<void> {
  const page = await openSettingsWindow()
  await page.locator('.settings-nav-item').filter({ hasText: 'MCP 接入' }).click()
  await expect(page.locator('.mcp-access-panel')).toBeVisible()
  await expect(page.locator('.mcp-access-panel').getByText('服务地址')).toBeVisible()
}

test.beforeAll(async () => {
  // 预置全新工作空间，让面板与端口断言不受外部模型依赖扰动。
  workspaceRoot = await mkdtemp(join(tmpdir(), 'inkmind-mcp-toggle-'))
  await mkdir(join(workspaceRoot, '.inkmind'), { recursive: true })
  // 端口覆盖为本次预留的空闲端口：宿主机可能已有开启 MCP 的产品实例占着默认端口
  const reservedPort = await reserveFreePort()
  await writeFile(
    join(workspaceRoot, '.inkmind', 'constants.json'),
    JSON.stringify({
      mcpServer: { port: reservedPort },
    })
  )
  session = await launchElectronSession('mcp-server-toggle', { workspaceRoot })
  const page = await openSettingsWindow()
  // 端口与 settings.yaml 文件名读渲染层常量快照（constants 单一真源）
  const constants = await page.evaluate(() => ({
    port: window.inkmindConstants!.mcpServer.port,
    settingsFile: window.inkmindConstants!.paths.settingsFile,
  }))
  port = constants.port
  settingsFileName = constants.settingsFile
  expect(port).toBeGreaterThan(0)
  expect(settingsFileName).toBeTruthy()
})

test.afterAll(async () => {
  await closeElectronSession(session)
})

test('MS-1 出厂缺省关闭：开关为关、服务未运行、端口未被占用', async () => {
  await openMcpPanel()
  await expect(toggle()).not.toHaveClass(/n-switch--active/)
  // 接入认证出厂开启（用户诉求：默认不关闭身份认证）
  await expect(settings.locator('[data-testid="mcp-auth-switch"]')).toHaveClass(/n-switch--active/)
  await expect(settings.locator('.mcp-access-panel').getByText('服务未运行')).toBeVisible()
  // 用户报出的核心诉求：没手动开过就不占端口号
  expect(await portAcceptsConnections(port)).toBe(false)
  expect(session.consoleErrors).toEqual([])
})

test('MS-2 手动开启后开始监听并占用端口，启停意图落盘', async () => {
  await toggle().click()
  await expect(toggle()).toHaveClass(/n-switch--active/)
  await expect(settings.locator('.mcp-access-panel').getByText(`运行中（端口 ${port}）`)).toBeVisible()
  await expect.poll(() => portAcceptsConnections(port), { timeout: 15_000 }).toBe(true)
  // 意图真源在工作空间 settings.yaml（下次启动据此恢复，不询问用户）
  expect(await persistedIntent()).toContain('enabled: true')
  expect(session.consoleErrors).toEqual([])
})

test('MS-3 手动停用后端口释放，意图同步落盘为关闭', async () => {
  await toggle().click()
  await expect(toggle()).not.toHaveClass(/n-switch--active/)
  await expect(settings.locator('.mcp-access-panel').getByText('服务未运行')).toBeVisible()
  await expect.poll(() => portAcceptsConnections(port), { timeout: 15_000 }).toBe(false)
  expect(await persistedIntent()).toContain('enabled: false')
  expect(session.consoleErrors).toEqual([])
})

test('MS-4 运行模式：外部驱动模式可独立选择并持久化，开启后同一端口监听', async () => {
  await openMcpPanel()
  const modeRow = settings.locator('.mcp-access-panel .ma-row').filter({ hasText: '运行模式' })
  await modeRow.getByText('外部驱动模式').click()
  await expect.poll(async () => (await persistedIntent()) ?? '', { timeout: 10_000 }).toContain('mode: external')
  await expect(settings.locator('.mcp-access-panel').getByText('不使用内置模型')).toBeVisible()
  // 只选模式不开启：仍然不占端口
  expect(await portAcceptsConnections(port)).toBe(false)

  await toggle().click()
  await expect(toggle()).toHaveClass(/n-switch--active/)
  await expect(settings.locator('.mcp-access-panel').getByText('外部驱动模式已生效')).toBeVisible()
  await expect.poll(() => portAcceptsConnections(port), { timeout: 15_000 }).toBe(true)
  expect(await persistedIntent()).toContain('mode: external')

  await toggle().click()
  await expect.poll(() => portAcceptsConnections(port), { timeout: 15_000 }).toBe(false)
  expect(session.consoleErrors).toEqual([])
})

test('MS-5 接入认证开关：默认开启，关闭后免令牌可握手，重新开启立即恢复 401', async () => {
  await openMcpPanel()
  const authSwitch = settings.locator('[data-testid="mcp-auth-switch"]')
  await expect(authSwitch).toHaveClass(/n-switch--active/)

  // 保证服务在监听（MS-4 收尾已停用）：认证门只影响请求裁决，必须先有端点
  if (!(await toggle().evaluate(element => element.classList.contains('n-switch--active')))) await toggle().click()
  await expect(toggle()).toHaveClass(/n-switch--active/)
  await expect.poll(() => portAcceptsConnections(port), { timeout: 15_000 }).toBe(true)

  const initialize = () => fetch(`http://127.0.0.1:${port}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'e2e-probe', version: '1' } },
    }),
  })

  // 默认要求令牌：不带 Authorization 一律 401
  expect((await initialize()).status).toBe(401)

  // 关闭认证（安全降级 → 确认框）：意图落 settings.yaml，端点当场免令牌可用
  await authSwitch.click()
  await settings.locator('.n-dialog').getByRole('button', { name: '关闭认证' }).click()
  await expect(authSwitch).not.toHaveClass(/n-switch--active/)
  await expect.poll(async () => (await persistedIntent()) ?? '', { timeout: 10_000 }).toContain('requireAuth: false')
  expect((await initialize()).status).toBe(200)

  // 重新开启：立即恢复令牌校验（不重启端口）
  await authSwitch.click()
  await expect(authSwitch).toHaveClass(/n-switch--active/)
  await expect.poll(async () => (await persistedIntent()) ?? '', { timeout: 10_000 }).toContain('requireAuth: true')
  expect((await initialize()).status).toBe(401)

  // 收尾：停服释放端口，不给后续用例留监听
  await toggle().click()
  await expect.poll(() => portAcceptsConnections(port), { timeout: 15_000 }).toBe(false)
  expect(session.consoleErrors).toEqual([])
})