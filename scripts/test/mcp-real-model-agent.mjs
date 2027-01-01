// 真实模型 + 真实 MCP 协议端到端验收：
// 一个**没有任何本地文件系统工具**的外部 AI 模型，仅凭本软件暴露的 MCP 工具，
// 完成「定位工作空间 → 建目录 → 写文件 → 读回 → 搜索 → 写/读全局记忆 → 查目录」闭环。
//
// 模型来源遵循开发规则 2：http://127.0.0.1:3425/v1，commandcode/stealth/crux-alpha:free
// 可通过 INKMIND_MODEL_URL / INKMIND_MODEL_ID 覆盖（真实模型集成测试统一 preflight 也使用同一目标）。
//
// 用法：
//   INKMIND_MCP_URL=http://127.0.0.1:31415/mcp INKMIND_MCP_TOKEN=<令牌> \
//     node scripts/test/mcp-real-model-agent.mjs [--json <报告路径>]
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { tmpdir } from 'node:os'

const MCP_URL = process.env.INKMIND_MCP_URL || 'http://127.0.0.1:31415/mcp'
const MCP_TOKEN = process.env.INKMIND_MCP_TOKEN || ''
const MODEL_URL = (process.env.INKMIND_MODEL_URL || 'http://127.0.0.1:3425/v1').replace(/\/+$/, '')
const MODEL_ID = process.env.INKMIND_MODEL_ID || 'commandcode/stealth/crux-alpha:free'
const MAX_ROUNDS = Number(process.env.INKMIND_AGENT_MAX_ROUNDS || 14)
const RUN_ID = `rm-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
const MARKER = `REAL_MODEL_MCP_OK:${RUN_ID}`
const FORBIDDEN = new Set(['chat', 'chat_status', 'chat_abort', 'generate_image', 'list_versions', 'read_version_diff', 'rollback_version'])
const PATH_FIELD = /(?:[Aa]bsPath|[Ww]orkspaceRoot|[Ss]ettingsAbsPath|[Aa]ppConfigAbsPath|pluginDir|skillsDir|tempDir|^path$|^filePath$|^dir$|^cwd$|^sourceArchiveDir$|^candidateFile$|^planFile$|^outputPath$|^from$|^to$)/

const jsonArgIndex = process.argv.indexOf('--json')
const reportPath = jsonArgIndex >= 0 ? process.argv[jsonArgIndex + 1] : ''

function assertAbsolutePaths(value, trail = '$') {
  if (Array.isArray(value)) {
    value.forEach((item, i) => assertAbsolutePaths(item, `${trail}[${i}]`))
    return
  }
  if (!value || typeof value !== 'object') return
  for (const [key, item] of Object.entries(value)) {
    if (typeof item === 'string' && PATH_FIELD.test(key) && item.trim() && !item.includes('\n')) {
      if (key === 'path' && trail.includes('.scripts[')) continue
      if (!isAbsolute(item)) throw new Error(`${trail}.${key} 不是绝对路径：${item}`)
    }
    assertAbsolutePaths(item, `${trail}.${key}`)
  }
}

/** 真实模型请求：对上游瞬时 429/503 做有限指数退避，避免偶发限流把真实验收打成红 */
async function requestModel(messages) {
  let lastError
  for (let attempt = 0; attempt < 4; attempt++) {
    const response = await fetch(`${MODEL_URL}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer local-model' },
      body: JSON.stringify({ model: MODEL_ID, messages, tools: openAiToolsRef.current, tool_choice: 'auto', temperature: 0, max_tokens: 4096 }),
    })
    if (response.ok) return response.json()
    const text = (await response.text()).slice(0, 400)
    lastError = new Error(`真实模型请求失败：HTTP ${response.status} ${text}`)
    if (response.status !== 429 && response.status !== 503) throw lastError
    await new Promise(resolveWait => setTimeout(resolveWait, 1000 * (2 ** attempt)))
  }
  throw lastError
}
const openAiToolsRef = { current: [] }

async function main() {
  if (!MCP_TOKEN) throw new Error('INKMIND_MCP_TOKEN 必填（真实 MCP 服务默认启用 Bearer 认证）')
  const client = new Client({ name: 'inkmind-real-model-agent', version: '1.0.0' })
  const transport = new StreamableHTTPClientTransport(new URL(MCP_URL), {
    requestInit: { headers: { Authorization: `Bearer ${MCP_TOKEN}` } },
  })
  await client.connect(transport)
  try {

  const mcpTools = (await client.listTools()).tools
  if (mcpTools.length < 60) throw new Error(`MCP 工具面不足：${mcpTools.length}`)
  for (const name of FORBIDDEN) {
    if (mcpTools.some(tool => tool.name === name)) throw new Error(`禁止的内置模型/版本工具被暴露：${name}`)
  }
  const openAiTools = mcpTools.map(tool => ({
    type: 'function',
    function: {
      name: tool.name,
      description: tool.description ?? tool.name,
      parameters: tool.inputSchema ?? { type: 'object', properties: {} },
    },
  }))
  openAiToolsRef.current = openAiTools

  // 先由验收器（非模型）读取工作空间根与全局记忆原文，用于构造绝对任务路径与事后恢复
  const bootstrap = async (name, args = {}) => {
    const reply = await client.callTool({ name, arguments: args })
    const text = reply.content?.[0]?.text ?? reply.toolResult?.[0]?.text ?? ''
    if (reply.isError) throw new Error(`bootstrap ${name} 失败：${text}`)
    return JSON.parse(text)
  }
  const layout = await bootstrap('get_workspace_layout')
  const initialMemory = await bootstrap('get_memory', { scope: 'global' })
  const workspaceRoot = layout.workspaceRoot
  if (!isAbsolute(workspaceRoot)) throw new Error(`workspaceRoot 不是绝对路径：${workspaceRoot}`)

  const targetDir = join(workspaceRoot, 'mcp-real-model', RUN_ID)
  const targetFile = join(targetDir, '验收说明.md')
  const memoryMarker = `MCP_REAL_MODEL_MEMORY:${RUN_ID}`

  const messages = [
    {
      role: 'system',
      content: '你是外部 AI 助手，只能使用提供的 MCP 工具操作 InkMind 工作空间。你没有本地文件系统工具，所有路径都必须使用下面给出的完整绝对路径。请严格按步骤调用工具，不要输出与任务无关的内容。',
    },
    {
      role: 'user',
      content: [
        '请仅通过 MCP 工具完成以下操作（全部使用完整绝对路径）：',
        `1. 调用 create_directory，path="${targetDir}"。`,
        `2. 调用 write_file，path="${targetFile}"，content="# 真实模型 MCP 验收\n\n标记：${MARKER}\n内容：仅通过 MCP 工具写入。\n"。`,
        `3. 调用 read_file，path="${targetFile}"，确认读回内容包含 ${MARKER}。`,
        `4. 调用 search_files，path="${targetDir}"，query="${MARKER}"，includeContent=true，确认能搜到该文件。`,
        '5. 调用 get_memory，scope="global"，记录当前全局记忆的绝对路径。',
        `6. 调用 set_memory，scope="global"，content="${memoryMarker}"；然后再次调用 get_memory 确认包含该标记。`,
        '7. 调用 list_tools、list_agents、list_all_skills，确认能读取软件工具/代理/技能目录。',
        '全部完成后，用一句话汇报结果，不再调用工具。',
      ].join('\n'),
    },
  ]

  const calls = []
  let rounds = 0
  let finalText = ''
  let modelUsed = `${MODEL_URL} ${MODEL_ID}`

  while (rounds < MAX_ROUNDS) {
    rounds += 1
    const payload = await requestModel(messages)
    modelUsed = `${MODEL_URL} ${payload.model || MODEL_ID}`
    const choice = payload.choices?.[0]?.message
    if (!choice) throw new Error('真实模型未返回 message')
    const toolCalls = choice.tool_calls ?? []
    messages.push(choice)
    if (toolCalls.length === 0) {
      finalText = choice.content ?? ''
      break
    }
    for (const toolCall of toolCalls) {
      const name = toolCall.function?.name
      if (!name) continue
      if (FORBIDDEN.has(name)) throw new Error(`真实模型尝试调用禁用工具：${name}`)
      let args = {}
      try {
        args = toolCall.function.arguments ? JSON.parse(toolCall.function.arguments) : {}
      } catch {
        throw new Error(`模型生成的工具参数不是合法 JSON：${name} ${toolCall.function.arguments}`)
      }
      const reply = await client.callTool({ name, arguments: args })
      const text = reply.content?.[0]?.text ?? reply.toolResult?.[0]?.text ?? ''
      if (reply.isError) throw new Error(`模型调用 ${name} 失败：${text}`)
      let parsed
      try {
        parsed = JSON.parse(text)
      } catch {
        throw new Error(`${name} 回执不是合法 JSON：${text.slice(0, 300)}`)
      }
      assertAbsolutePaths(parsed, `$.${name}`)
      calls.push({ name, args, absPaths: Object.entries(parsed).filter(([k]) => PATH_FIELD.test(k)).map(([, v]) => v) })
      messages.push({ role: 'tool', tool_call_id: toolCall.id, name, content: text })
    }
  }

  try {
    const used = new Set(calls.map(call => call.name))
    const required = ['create_directory', 'write_file', 'read_file', 'search_files', 'get_memory', 'set_memory', 'list_tools', 'list_agents', 'list_all_skills']
    const missing = required.filter(name => !used.has(name))
    const diskText = await readFile(targetFile, 'utf-8')
    if (!diskText.includes(MARKER)) throw new Error('真实模型写入的文件内容缺少验收标记')
    const searchCall = calls.find(call => call.name === 'search_files')
    if (!searchCall || searchCall.args.path !== targetDir) throw new Error('模型未按绝对路径调用 search_files')
    const memoryCall = calls.find(call => call.name === 'set_memory' && call.args.scope === 'global')
    if (!memoryCall || memoryCall.args.content !== memoryMarker) throw new Error('模型未写入全局记忆标记')

    const report = {
      ok: missing.length === 0 && rounds < MAX_ROUNDS,
      runId: RUN_ID,
      model: modelUsed,
      endpoint: MCP_URL,
      toolCount: mcpTools.length,
      rounds,
      toolCalls: calls.length,
      distinctTools: [...used].sort(),
      missingRequiredTools: missing,
      finalText,
      targetDir,
      targetFile,
      diskBytes: (await stat(targetFile)).size,
      originalMemoryLength: String(initialMemory?.global?.content ?? ''),
    }
    if (reportPath) await writeFile(reportPath, JSON.stringify(report, null, 2), 'utf-8')
    console.log(`[mcp-real-model-agent] ${report.ok ? 'PASS' : 'FAIL'} 工具数=${report.toolCount} 轮次=${report.rounds} 模型调用=${report.toolCalls} 缺失=${missing.join(',') || '无'}`)
    if (!report.ok) throw new Error(`真实模型未覆盖全部要求工具：${missing.join(', ')}`)
    return report
  } finally {
    // 恢复全局记忆与清理验收文件（保证可对真实工作空间反复执行）
    const restoreContent = typeof initialMemory?.global?.content === 'string' ? initialMemory.global.content : ''
    await client.callTool({ name: 'set_memory', arguments: { scope: 'global', content: restoreContent } })
    await rm(targetDir, { recursive: true, force: true })
    await client.close()
  }
  } finally {
    await client.close().catch(() => undefined)
  }
}

main().catch(error => {
  console.error(`[mcp-real-model-agent] FAIL: ${error instanceof Error ? error.stack ?? error.message : String(error)}`)
  process.exitCode = 1
})
