/**
 * 对外 MCP `export_script` 真验收 e2e：真实 Electron 开启外部驱动模式 MCP 服务，
 * 官方 SDK 客户端经真实 HTTP 调用导出工具，验证 TXT 与 PDF 真实落盘
 * （PDF 走应用内隐藏窗口打印，与桌面端 IPC 同一实现）。
 */
import { test, expect } from '@playwright/test'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { closeElectronSession, launchElectronSession, type ElectronSession } from './helpers/electron-session'
import { createNovelViaUI, novelDir, NOVEL_SETUP_TIMEOUT_MS } from './helpers/workspace'

const NOVEL = '剧本导出 MCP 验证'
const SCRIPT_REL = '剧本/0001-夜雨.script'
const SAMPLE = `〔集〕第1集 夜雨

场1 内景 老宅书房 夜
人物：沈砚

> 雨点砸在窗棂上。

沈砚（低声）：把灯点上。
`

let ctx: ElectronSession
let endpoint = ''
let token = ''
let novelId = ''
let exportDir = ''

test.describe.configure({ mode: 'serial' })
test.setTimeout(NOVEL_SETUP_TIMEOUT_MS)

test.beforeAll(async () => {
  ctx = await launchElectronSession('script-export-mcp')
  await createNovelViaUI(ctx.page, NOVEL, { kind: 'screenplay' })
  await mkdir(join(novelDir(ctx, NOVEL), '剧本'), { recursive: true })
  await writeFile(join(novelDir(ctx, NOVEL), SCRIPT_REL), SAMPLE, 'utf-8')
  const config = JSON.parse(await readFile(ctx.configFile, 'utf-8')) as { novels: Array<{ id: string; name: string }> }
  novelId = config.novels.find(item => item.name === NOVEL)?.id ?? ''
  expect(novelId).toBeTruthy()
  exportDir = await mkdtemp(join(tmpdir(), 'inkmind-script-export-mcp-'))
  // 真实打开对外 MCP 服务并切到外部驱动模式：端点与令牌来自应用自身状态出口
  const status = await ctx.page.evaluate(async () => {
    const bridge = (window as unknown as {
      inkmind: { mcpServer: { setEnabled: (data: unknown) => Promise<unknown> } }
    }).inkmind.mcpServer
    return await bridge.setEnabled({ enabled: true, mode: 'external', requireAuth: true }) as { running: boolean; endpoint: string; token: string }
  })
  expect(status.running).toBe(true)
  endpoint = status.endpoint
  token = status.token
})

test.afterAll(async () => {
  await closeElectronSession(ctx)
  await rm(exportDir, { recursive: true, force: true }).catch(() => undefined)
})

interface ToolReply {
  content?: Array<{ type: string; text?: string }>
  isError?: boolean
}

async function callExport(arguments_: Record<string, unknown>): Promise<Record<string, unknown>> {
  const client = new Client({ name: 'inkmind-script-export-e2e', version: '1.0.0' })
  const transport = new StreamableHTTPClientTransport(new URL(endpoint), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  })
  await client.connect(transport)
  try {
    const reply = await client.callTool({ name: 'export_script', arguments: arguments_ }) as ToolReply
    const text = reply.content?.[0]?.text ?? ''
    expect(reply.isError, text).not.toBe(true)
    return JSON.parse(text) as Record<string, unknown>
  } finally {
    await client.close()
  }
}

test('外部 MCP 工具面含 export_script 且单集 TXT 导出真实落盘', async () => {
  const target = join(exportDir, 'mcp-single.txt')
  const receipt = await callExport({ novelId, format: 'txt', path: SCRIPT_REL, outputPath: target })
  expect(receipt).toMatchObject({ ok: true, format: 'txt', episodeCount: 1, path: target })
  const content = await readFile(target, 'utf-8')
  expect(content).toContain('第1集 夜雨')
  expect(content).toContain('沈砚（低声）：把灯点上。')
})

test('外部 MCP 全剧 PDF 导出真实打印落盘', async () => {
  const target = join(exportDir, 'mcp-all.pdf')
  const receipt = await callExport({ novelId, format: 'pdf', all: true, outputPath: target })
  expect(receipt).toMatchObject({ ok: true, format: 'pdf', episodeCount: 1, path: target })
  const info = await stat(target)
  expect(info.size).toBeGreaterThan(1_000)
  expect((await readFile(target)).subarray(0, 5).toString('latin1')).toBe('%PDF-')
})
