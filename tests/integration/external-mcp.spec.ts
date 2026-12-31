/**
 * 统一 MCP 端到端（无内置模型）：
 *   1. 同一端点注册统一工具/提示词；
 *   2. create_novel → get_novel_layout → plan_chapter → 外部进程写正文 → validate_file；
 *   3. get_format_spec → 外部进程写 .mind/.tl/角色卡/.rel → validate_file / read_character_graph；
 *   4. import_novel → 外部进程写计划 → import_place（不写版本）→ import_finish；
 *   5. 原稿与搬运台账保留在资料库/导入原稿。
 *
 * 边界：electron / 工作空间根 / 设置读取为外部边界（mock）；
 * MCP 协议、工具能力、导入搬运、格式解析走真实实现。
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

vi.mock('electron', () => ({
  safeStorage: { isEncryptionAvailable: vi.fn(() => false) },
  app: { getVersion: () => '9.9.9' },
}))

const workspaceState = vi.hoisted(() => ({ root: '' }))
vi.mock('../../src/main/fs/workspace-init', () => ({
  getWorkspaceRoot: async () => (workspaceState.root ? workspaceState.root : null),
  getAppConfigPath: () => `${workspaceState.root}/.inkmind/app.json`,
}))

// 服务固定开启；无模式分派。
vi.mock('../../src/main/settings/runtime-settings', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/settings/runtime-settings.js')>()
  return {
    ...actual,
    onSettingsUpdated: vi.fn(() => () => {}),
    getMcpServerSettings: vi.fn(async () => ({ enabled: true, requireAuth: true })),
    getSection: vi.fn(async () => ({})),
  }
})

// 词库依赖技能目录；本测试只走 format 体检，避免把技能包状态拖进来。
vi.mock('../../src/main/skills/body-inspect-context', () => ({
  resolveFlavorLexicons: vi.fn(async () => new Map()),
  traditionalCharSet: vi.fn(async () => new Set<string>()),
}))

const { Client } = await import('@modelcontextprotocol/sdk/client/index.js')
const { StreamableHTTPClientTransport } = await import('@modelcontextprotocol/sdk/client/streamableHttp.js')
const { startMcpServer, stopMcpServer } = await import('../../src/main/mcp-server/index.js')
const { C, setAppConstants } = await import('../../src/shared/app-config.js')
const { parseMindmap } = await import('../../src/shared/mindmap-format.js')
const { parseTimeline } = await import('../../src/shared/timeline-format.js')

let userDataDir = ''
let workspaceRoot = ''
let endpoint = ''
let token = ''
const baseConstants = C()

interface ToolReply {
  content?: Array<{ type: string; text?: string }>
  toolResult?: Array<{ type: string; text?: string }>
  isError?: boolean
}

function textOf(reply: ToolReply): string {
  return (reply.content ?? reply.toolResult ?? [])[0]?.text ?? ''
}

function jsonOf<T>(reply: ToolReply): T {
  return JSON.parse(textOf(reply)) as T
}

async function connect(): Promise<InstanceType<typeof Client>> {
  const client = new Client({ name: 'inkmind-external-test', version: '1.0.0' })
  const transport = new StreamableHTTPClientTransport(new URL(endpoint), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  })
  await client.connect(transport)
  return client
}

beforeAll(async () => {
  const port = await freePort()
  setAppConstants({ ...baseConstants, mcpServer: { ...baseConstants.mcpServer, port } })
  userDataDir = await mkdtemp(join(tmpdir(), 'inkmind-external-mcp-user-'))
  workspaceRoot = await mkdtemp(join(tmpdir(), 'inkmind-external-mcp-ws-'))
  workspaceState.root = workspaceRoot
  await mkdir(join(workspaceRoot, '.inkmind'), { recursive: true })
  await writeFile(join(workspaceRoot, '.inkmind', 'app.json'), '{"novels":[]}', 'utf-8')
  await writeFile(join(workspaceRoot, '.inkmind', 'writing-params.json'), JSON.stringify({
    schemaVersion: 1,
    params: { 'novel.chapterWords': { min: 1, max: 100 } },
  }), 'utf-8')
  const runtime = await startMcpServer(userDataDir)
  if (!runtime.running) throw new Error(runtime.error)
  token = runtime.token
  endpoint = runtime.endpoint
}, 120000)

afterAll(async () => {
  await stopMcpServer()
  setAppConstants(baseConstants)
})

async function freePort(): Promise<number> {
  const net = await import('node:net')
  return new Promise<number>((resolve, reject) => {
    const server = net.createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      if (!address || typeof address === 'string') {
        server.close()
        reject(new Error('无法分配测试端口'))
        return
      }
      const port = address.port
      server.close(() => resolve(port))
    })
  })
}

describe('统一 MCP 服务（无内置模型）', () => {
  it('工具面统一且完整：含文件 IO / 记忆 / 代理 / 设置，不含 chat/模型/版本工具', async () => {
    const client = await connect()
    const tools = await client.listTools()
    const names = tools.tools.map(tool => tool.name)
    expect(new Set(names).size, '工具名不得重复').toBe(names.length)
    for (const expected of ['list_novels', 'resolve_novel', 'create_novel', 'get_novel_layout', 'get_writing_params', 'plan_chapter', 'get_format_spec', 'validate_file', 'import_novel', 'import_place', 'import_finish', 'get_workflow', 'list_novel_files', 'book_stats', 'check_body_text', 'list_skills', 'read_skill_file', 'run_skill_script', 'export_script', 'list_directory', 'read_file', 'write_file', 'delete_path', 'move_path', 'copy_path', 'create_directory', 'stat_path', 'search_files', 'get_memory', 'set_memory', 'list_agents', 'get_agent', 'list_tools', 'get_settings', 'set_setting', 'get_mcp_server_status', 'set_mcp_server_enabled']) {
      expect(names, expected).toContain(expected)
    }
    for (const forbidden of ['chat', 'chat_status', 'chat_abort', 'generate_image', 'list_versions', 'read_version_diff', 'rollback_version']) {
      expect(names, forbidden).not.toContain(forbidden)
    }
    const prompts = await client.listPrompts()
    expect(prompts.prompts.length).toBeGreaterThanOrEqual(20)
    expect(prompts.prompts.map(prompt => prompt.name)).toContain('inkmind_import_novel')
    await client.close()
  }, 60000)

  it('create_novel → plan_chapter → 外部写正文 → validate_file', async () => {
    const client = await connect()
    const created = jsonOf<{ novelId: string; novelPath: string; projectInstructionsPath: string; context: { novelId: string } }>(
      await client.callTool({ name: 'create_novel', arguments: { name: '外部模式测试书' } }) as ToolReply,
    )
    expect(created.novelId).toBeTruthy()
    expect(created.novelPath).toBeTruthy()
    expect(existsSync(created.projectInstructionsPath)).toBe(true)
    expect(created.context.novelId).toBe(created.novelId)

    const plan = jsonOf<{
      chapter: { number: number; title: string; relPath: string; absPath: string; titleLine: string }
      bodyFormat: { paragraphIndent: string }
      chapterWords: { min: number; max: number }
    }>(await client.callTool({
      name: 'plan_chapter',
      arguments: { novelId: created.novelId, title: '开端', chapterNumber: 1 },
    }) as ToolReply)
    expect(plan.chapter.number).toBe(1)
    expect(plan.chapter.titleLine).toContain('第1章')
    const content = `${plan.chapter.titleLine}\n\n${plan.bodyFormat.paragraphIndent}第一段正文。\n${plan.bodyFormat.paragraphIndent}第二段正文。\n`
    await mkdir(join(created.novelPath, '正文'), { recursive: true })
    await writeFile(plan.chapter.absPath, content, 'utf-8')

    const validated = jsonOf<{ ok: boolean; words: number; errors: string[] }>(
      await client.callTool({ name: 'validate_file', arguments: { path: plan.chapter.absPath } }) as ToolReply,
    )
    expect(validated.ok, JSON.stringify(validated.errors)).toBe(true)
    expect(validated.words).toBeGreaterThan(0)
    await client.close()
  }, 60000)

  it('get_format_spec → 外部写 .mind/.tl/角色卡/.rel → 校验与关系图投影', async () => {
    const client = await connect()
    const novels = jsonOf<Array<{ id: string; path: string }>>(
      await client.callTool({ name: 'list_novels', arguments: {} }) as ToolReply,
    )
    const novel = novels[0]

    const mindSpec = jsonOf<{ target: { dirAbs: string; exampleFileName: string }; example: unknown }>(
      await client.callTool({ name: 'get_format_spec', arguments: { kind: 'mindmap', novelId: novel.id, purpose: 'worldview', name: '力量体系' } }) as ToolReply,
    )
    const mindPath = join(mindSpec.target.dirAbs, mindSpec.target.exampleFileName)
    await mkdir(mindSpec.target.dirAbs, { recursive: true })
    await writeFile(mindPath, `${JSON.stringify(mindSpec.example, null, 2)}\n`, 'utf-8')
    expect(parseMindmap(await readFile(mindPath, 'utf-8')).ok).toBe(true)
    expect(jsonOf<{ ok: boolean }>(await client.callTool({ name: 'validate_file', arguments: { path: mindPath } }) as ToolReply).ok).toBe(true)

    const timelineSpec = jsonOf<{ target: { dirAbs: string; exampleFileName: string }; example: unknown }>(
      await client.callTool({ name: 'get_format_spec', arguments: { kind: 'timeline', novelId: novel.id, purpose: 'outline', name: '全书时间线' } }) as ToolReply,
    )
    const timelinePath = join(timelineSpec.target.dirAbs, timelineSpec.target.exampleFileName)
    await mkdir(timelineSpec.target.dirAbs, { recursive: true })
    await writeFile(timelinePath, `${JSON.stringify(timelineSpec.example, null, 2)}\n`, 'utf-8')
    expect(parseTimeline(await readFile(timelinePath, 'utf-8')).ok).toBe(true)
    expect(jsonOf<{ ok: boolean }>(await client.callTool({ name: 'validate_file', arguments: { path: timelinePath } }) as ToolReply).ok).toBe(true)

    const cardSpec = jsonOf<{ target: { dirAbs: string; exampleFileName: string }; example: string }>(
      await client.callTool({ name: 'get_format_spec', arguments: { kind: 'character-card', novelId: novel.id, purpose: 'character', name: '林舟' } }) as ToolReply,
    )
    const cardPath = join(cardSpec.target.dirAbs, cardSpec.target.exampleFileName)
    await mkdir(cardSpec.target.dirAbs, { recursive: true })
    await writeFile(cardPath, cardSpec.example, 'utf-8')
    expect(jsonOf<{ ok: boolean }>(await client.callTool({ name: 'validate_file', arguments: { path: cardPath } }) as ToolReply).ok).toBe(true)

    const graphSpec = jsonOf<{ target: { dirAbs: string; exampleFileName: string }; example: unknown }>(
      await client.callTool({ name: 'get_format_spec', arguments: { kind: 'character-graph', novelId: novel.id, name: '人物关系' } }) as ToolReply,
    )
    const graphPath = join(graphSpec.target.dirAbs, graphSpec.target.exampleFileName)
    await writeFile(graphPath, `${JSON.stringify(graphSpec.example, null, 2)}\n`, 'utf-8')
    // 第二张卡：满足示例关系 to=su-wan
    await writeFile(join(graphSpec.target.dirAbs, '苏晚.md'), '---\nid: su-wan\nname: 苏晚\ngender: 女\n---\n\n苏晚。\n', 'utf-8')
    expect(jsonOf<{ ok: boolean }>(await client.callTool({ name: 'validate_file', arguments: { path: graphPath } }) as ToolReply).ok).toBe(true)

    const graph = jsonOf<{ ok: boolean; nodes: unknown[]; edges: unknown[]; report: { dangling: unknown[]; duplicateIds: unknown[] } }>(
      await client.callTool({ name: 'read_character_graph', arguments: { novelId: novel.id } }) as ToolReply,
    )
    expect(graph.ok).toBe(true)
    expect(graph.nodes.length).toBeGreaterThanOrEqual(2)
    expect(graph.edges.length).toBeGreaterThanOrEqual(1)
    await client.close()
  }, 60000)

  it('新增工具走真实协议：book_stats / check_body_text / list_novel_files / list_skills', async () => {
    const client = await connect()
    const created = jsonOf<{ novelId: string; novelPath: string }>(
      await client.callTool({ name: 'create_novel', arguments: { name: '集成统计书' } }) as ToolReply,
    )
    await mkdir(join(created.novelPath, '正文'), { recursive: true })
    await writeFile(join(created.novelPath, '正文', '0001-甲.txt'), '第1章 甲\n\n　　正文一。', 'utf-8')
    await writeFile(join(created.novelPath, '正文', '0002-乙.txt'), '第2章 乙\n\n　　正文二。', 'utf-8')

    const stats = jsonOf<{ ok: boolean; totalWords: number; chapterCount: number }>(
      await client.callTool({ name: 'book_stats', arguments: { novelId: created.novelId } }) as ToolReply,
    )
    expect(stats.ok).toBe(true)
    expect(stats.chapterCount).toBe(2)
    expect(stats.totalWords).toBeGreaterThan(0)

    // 写前体检：缺尾随换行 → ok:false 且给出装配后的期望全文；补上后通过；全程不落盘不写版本
    const bodyPath = join(created.novelPath, '正文', '0003-丙.txt')
    const missingNewline = jsonOf<{ ok: boolean; format?: { expectedContent?: string } }>(
      await client.callTool({ name: 'check_body_text', arguments: { path: bodyPath, content: '第3章 丙\n\n　　正文三。' } }) as ToolReply,
    )
    expect(missingNewline.ok).toBe(false)
    expect(missingNewline.format?.expectedContent).toContain('正文三。')
    expect(missingNewline.format?.expectedContent?.endsWith('\n')).toBe(true)

    const fixed = missingNewline.format?.expectedContent!
    const checked = jsonOf<{ ok: boolean; words: number }>(
      await client.callTool({ name: 'check_body_text', arguments: { path: bodyPath, content: fixed } }) as ToolReply,
    )
    expect(checked.ok).toBe(true)
    expect(checked.words).toBeGreaterThan(0)
    expect(existsSync(bodyPath)).toBe(false)
    expect(existsSync(join(created.novelPath, '.inkmind', 'history'))).toBe(false)

    const files = jsonOf<{ ok: boolean; dir: string; fileCount: number; truncated: boolean; files: Array<{ absPath: string }> }>(
      await client.callTool({ name: 'list_novel_files', arguments: { novelId: created.novelId, dir: join(created.novelPath, '正文') } }) as ToolReply,
    )
    expect(files.ok).toBe(true)
    expect(files.dir).toBe(join(created.novelPath, '正文'))
    expect(files.truncated).toBe(false)
    expect(files.files.map(file => file.absPath)).toEqual([join(created.novelPath, '正文/0001-甲.txt'), join(created.novelPath, '正文/0002-乙.txt')])

    const skills = jsonOf<{ ok: boolean; skills: unknown[] }>(
      await client.callTool({ name: 'list_skills', arguments: {} }) as ToolReply,
    )
    expect(skills.ok).toBe(true)
    expect(Array.isArray(skills.skills)).toBe(true)
    await client.close()
  }, 60000)

  it('import_novel → 外部写计划 → import_place（不写版本）→ import_finish（原稿保留）', async () => {
    const client = await connect()
    const sourceDir = await mkdtemp(join(tmpdir(), 'inkmind-external-import-'))
    const sourcePath = join(sourceDir, '原稿.txt')
    await writeFile(sourcePath, [
      '测试导入书',
      '第一章 开端',
      '第一段正文。',
      '第二章 继续',
      '第二段正文。',
      '',
    ].join('\n'), 'utf-8')

    const staged = jsonOf<{
      novelId: string
      novelPath: string
      sourceArchiveDir: string
      candidateFile: string
      planFile: string
    }>(await client.callTool({ name: 'import_novel', arguments: { sources: [sourcePath] } }) as ToolReply)
    expect(existsSync(staged.sourceArchiveDir)).toBe(true)
    expect(existsSync(staged.candidateFile)).toBe(true)

    const candidates = JSON.parse(await readFile(staged.candidateFile, 'utf-8')) as {
      files: Array<{ text: string; lines: number; candidates: Array<{ id: string; line: number }> }>
    }
    const file = candidates.files[0]
    if (!file || file.candidates.length < 2) throw new Error('夹具未抽出两章候选')
    const [first, second] = file.candidates
    const plan = {
      version: 1,
      title: '测试导入书',
      chapters: [
        { index: 1, title: '开端', startCandidate: first.id, endLine: second.line - 1 },
        { index: 2, title: '继续', startCandidate: second.id, endLine: file.lines },
      ],
      design: [],
    }
    await writeFile(staged.planFile, `${JSON.stringify(plan, null, 2)}\n`, 'utf-8')

    const placed = jsonOf<{ ok: boolean; chapterCount: number; designCount: number; failed: unknown[]; rejections: unknown[] }>(
      await client.callTool({ name: 'import_place', arguments: { novelId: staged.novelId, planPath: staged.planFile } }) as ToolReply,
    )
    expect(placed.failed, JSON.stringify(placed.failed)).toEqual([])
    expect(placed.rejections, JSON.stringify(placed.rejections)).toEqual([])
    expect(placed.chapterCount).toBe(2)

    const finished = jsonOf<{ ok: boolean; sourceArchiveDir: string }>(
      await client.callTool({ name: 'import_finish', arguments: { novelId: staged.novelId, outcome: 'done' } }) as ToolReply,
    )
    expect(finished.ok).toBe(true)
    expect(existsSync(finished.sourceArchiveDir)).toBe(true)
    expect(existsSync(staged.planFile)).toBe(true)
    expect(existsSync(join(staged.novelPath, '正文', '0001-开端.txt'))).toBe(true)
    // 外部模式导入不写版本历史（writeAgentFile skipVersion）
    expect(existsSync(join(staged.novelPath, '.inkmind', 'history'))).toBe(false)
    await client.close()
  }, 90000)
})
