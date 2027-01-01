// 启动真实 InkMind Electron 应用并开启统一 MCP 服务（供本机 AI 工具 / WorkBuddy 连接器直连验收）。
//
// 与集成测试的 mock 边界不同：这里跑的是真实产品进程（out/main/index.js）、
// 真实 settings.yaml 启停意图、真实 Bearer 令牌落盘、真实 127.0.0.1:31415/mcp 监听。
//
// 用法：
//   npm run build
//   node scripts/test/mcp-live-server.mjs
// 连接信息写入 ~/.workbuddy/inkmind-mcp-live/endpoint.json（含真实令牌），
// 可据此在 ~/.workbuddy/mcp.json 的 mcpServers.inkmind 中配置 streamableHttp 条目。
import { _electron as electron } from '@playwright/test'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const liveDir = join(homedir(), '.workbuddy', 'inkmind-mcp-live')
const workspaceRoot = join(liveDir, 'workspace')
// Electron 的 --user-data-dir 直接作为 app.getPath('userData')：config.json 与 mcp-server.token 都落在此根
const userDataDir = join(liveDir, 'userdata', '.inkmind')
const endpointFile = join(liveDir, 'endpoint.json')
const appPath = join(repoRoot, 'out', 'main', 'index.js')
const port = Number(process.env.INKMIND_MCP_PORT || 31415)

await mkdir(join(workspaceRoot, '.inkmind'), { recursive: true })
await mkdir(userDataDir, { recursive: true })
await writeFile(join(workspaceRoot, '.inkmind', 'constants.json'), JSON.stringify({ mcpServer: { port } }), 'utf-8')
await writeFile(join(workspaceRoot, '.inkmind', 'settings.yaml'),
  'inkmind-mcp-server:\n  enabled: true\n  requireAuth: true\n', 'utf-8')
await writeFile(join(userDataDir, 'config.json'),
  JSON.stringify({ workspaceRoot, novels: [], uiPreferences: {} }, null, 2), 'utf-8')

console.log(`[mcp-live] 启动真实 Electron：${appPath}`)
const app = await electron.launch({
  args: [appPath, `--user-data-dir=${userDataDir}`, '--force-device-scale-factor=1'],
  cwd: repoRoot,
  env: { ...process.env, NODE_ENV: 'test' },
  timeout: 90_000,
})
const page = await app.firstWindow({ timeout: 90_000 })

let status = null
for (let attempt = 0; attempt < 120; attempt++) {
  status = await page.evaluate(async () => await window.inkmind.mcpServer.status()).catch(() => null)
  if (status?.running && status?.token) break
  await new Promise(resolveWait => setTimeout(resolveWait, 500))
}
if (!status?.running || !status?.token) {
  console.error('[mcp-live] 最终状态：', JSON.stringify(status))
  await app.close()
  throw new Error('真实应用未能在限定时间内开启 MCP 服务')
}

const info = {
  endpoint: status.endpoint,
  token: status.token,
  port: status.port,
  running: status.running,
  workspaceRoot,
  userDataDir,
  pid: process.pid,
}
const workBuddyMcpFile = join(homedir(), '.workbuddy', 'mcp.json')
const persistEndpoint = async () => {
  await writeFile(`${endpointFile}.tmp`, JSON.stringify(info, null, 2), 'utf-8')
  await rename(`${endpointFile}.tmp`, endpointFile)
  // 令牌轮换后自动同步本机 WorkBuddy MCP 配置（仅当已有 inkmind 条目，不覆盖其他连接器）
  if (process.env.INKMIND_SYNC_WORKBUDDY_MCP === '0') return
  try {
    const config = JSON.parse(await readFile(workBuddyMcpFile, 'utf-8'))
    if (!config.mcpServers?.inkmind) return
    config.mcpServers.inkmind = {
      ...config.mcpServers.inkmind,
      type: 'streamableHttp',
      url: info.endpoint,
      headers: { ...(config.mcpServers.inkmind.headers ?? {}), Authorization: `Bearer ${info.token}` },
    }
    await writeFile(`${workBuddyMcpFile}.inkmind.tmp`, `${JSON.stringify(config, null, 2)}\n`, 'utf-8')
    await rename(`${workBuddyMcpFile}.inkmind.tmp`, workBuddyMcpFile)
    console.log('[mcp-live] 已同步 WorkBuddy MCP 配置中的端点与令牌')
  } catch {
    // 本机未配置 WorkBuddy mcp.json 时静默跳过
  }
}
await persistEndpoint()
console.log(`[mcp-live] MCP 服务已运行：${info.endpoint}（工作空间 ${workspaceRoot}）`)
console.log(`[mcp-live] 连接信息：${endpointFile}`)

let closing = false
const shutdown = async () => {
  if (closing) return
  closing = true
  await app.close().catch(() => undefined)
  process.exit(0)
}
process.on('SIGINT', () => { void shutdown() })
process.on('SIGTERM', () => { void shutdown() })
// 保持 Electron 进程常驻，由信号或宿主任务管理收尾

// 令牌轮换/设置变更时刷新连接信息文件，保证 WorkBuddy 配置始终有效
const timer = setInterval(async () => {
  const fresh = await page.evaluate(async () => await window.inkmind.mcpServer.status()).catch(() => null)
  if (!fresh?.running || !fresh?.token) return
  if (fresh.token !== info.token || fresh.endpoint !== info.endpoint) {
    info.token = fresh.token
    info.endpoint = fresh.endpoint
    await persistEndpoint()
    console.log(`[mcp-live] 令牌/端点已更新：${endpointFile}`)
  }
}, 3000)
timer.unref()
