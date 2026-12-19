/** 诊断包导出：完整/精简模式、zstd 会话解码原文保留、密钥/ auth 排除与配置现场收集。 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zstdCompressSync } from 'node:zlib'
import { unzipSync, strFromU8 } from 'fflate'

const state = vi.hoisted(() => ({ userData: '' }))

vi.mock('electron', () => ({
  app: {
    getPath: vi.fn((name: string) => (name === 'userData' ? state.userData : state.userData)),
    getLocale: vi.fn(() => 'zh-CN'),
    getName: vi.fn(() => 'InkMind'),
    isPackaged: false
  },
  safeStorage: {
    isEncryptionAvailable: vi.fn(() => true),
    encryptString: vi.fn((value: string) => Buffer.from(value, 'utf-8')),
    decryptString: vi.fn((buffer: Buffer) => buffer.toString('utf-8'))
  }
}))

const { buildDiagnosticsArchive } = await import('../../../src/main/diagnostics/export.js')
const { resetLoggerForTest } = await import('../../../src/main/logger.js')

const SECRET_KEY = 'sk-super-secret-12345678'
const AUTH_CIPHER = Buffer.from(SECRET_KEY, 'utf-8').toString('base64')
const SESSION_CREATIVE = 'SESSION_CREATIVE_MARKER_星海拾荒人_墨客'
const PROMPT_CREATIVE = 'PROMPT_CREATIVE_MARKER_封面提示词'
const WORKSPACE_CREATIVE = 'WORKSPACE_FILE_CREATIVE_CONTENT_不可导出'
const LOG_MARKER = 'LOG_MARKER_keep_me_for_debug'
const NOVEL_NAME = '星海拾荒人'
const AUTHOR_NAME = '墨客'

let root = ''
let workspaceRoot = ''

function fflateEntries(zipBytes: Uint8Array): Record<string, string> {
  const unzipped = unzipSync(zipBytes)
  return Object.fromEntries(Object.entries(unzipped).map(([name, data]) => [name, strFromU8(data)]))
}

beforeEach(async () => {
  resetLoggerForTest()
  root = await mkdtemp(join(tmpdir(), 'inkmind-diag-test-'))
  state.userData = join(root, 'user-data')
  workspaceRoot = join(root, 'workspace')
  await mkdir(join(state.userData, 'usage'), { recursive: true })
  await mkdir(join(workspaceRoot, '.inkmind', 'local'), { recursive: true })
  await mkdir(join(workspaceRoot, '.inkmind', 'agents'), { recursive: true })
  await mkdir(join(workspaceRoot, '.inkmind', 'skills', 'build-cover'), { recursive: true })
  await mkdir(join(workspaceRoot, '.inkmind', 'pipelines'), { recursive: true })
  await mkdir(join(workspaceRoot, '.inkmind', 'pipeline-runs', 'run-1'), { recursive: true })
  await mkdir(join(workspaceRoot, '.inkmind', 'sessions', '--nv--', 'sess-1'), { recursive: true })
  await mkdir(join(workspaceRoot, 'logs'), { recursive: true })
  await mkdir(join(workspaceRoot, '正文'), { recursive: true })

  await writeFile(join(state.userData, 'config.json'), JSON.stringify({
    workspaceRoot,
    novels: [{ id: 'nv-1', name: NOVEL_NAME, path: join(workspaceRoot, '正文'), author: AUTHOR_NAME, createdAt: '2026-12-19T00:00:00.000Z', lastOpenedAt: null, chapterCount: 1 }],
    uiPreferences: { themeVariant: 'dark' },
    defaultAuthorName: AUTHOR_NAME
  }, null, 2), 'utf-8')
  await writeFile(join(state.userData, 'usage', 'usage-2026-12.jsonl'), JSON.stringify({
    id: 'u1', at: Date.now(), sessionId: 'sess-1', provider: 'p1', model: 'm1', feature: 'chat', source: 'provider', usage: { input: 1, output: 2 }
  }) + '\n', 'utf-8')

  await writeFile(join(workspaceRoot, '.inkmind', 'local', 'auth.json'), JSON.stringify({
    p1: AUTH_CIPHER,
    'image:img1': AUTH_CIPHER
  }), 'utf-8')
  await writeFile(join(workspaceRoot, '.inkmind', 'models.json'), JSON.stringify({
    providers: [{
      id: 'p1', name: '文本供应商', api: 'openai-completions',
      baseUrl: 'https://api.example/v1?api_key=QUERY_SECRET_VALUE',
      headers: { Authorization: `Bearer ${SECRET_KEY}`, 'X-Custom': 'HEADER_SECRET_VALUE' },
      models: [{ id: 'text-model', label: '文本模型' }]
    }],
    imageProviders: [{
      id: 'img1', name: '图像供应商', api: 'openai-images',
      baseUrl: 'https://img.example/v1',
      headers: { Authorization: `Bearer ${SECRET_KEY}` },
      models: [{ id: 'gpt-image-2.6-r2', label: 'gpt-image-2.6-r2' }]
    }],
    defaultImageModelId: 'img1:gpt-image-2.6-r2'
  }, null, 2), 'utf-8')
  await writeFile(join(workspaceRoot, '.inkmind', 'model-bindings.json'), JSON.stringify({
    defaultModelId: 'p1:text-model', bindings: [{ agentId: 'publish', modelId: null }]
  }, null, 2), 'utf-8')
  await writeFile(join(workspaceRoot, '.inkmind', 'agent-presets.yml'), 'base: 你是写作助手\nagents:\n  publish:\n    persona: 出版封面代理\n', 'utf-8')
  await writeFile(join(workspaceRoot, '.inkmind', 'settings.yaml'), 'inkmind-mcp:\n  apiKey: yaml-secret-value\n  enabled: true\n', 'utf-8')
  await writeFile(join(workspaceRoot, '.inkmind', 'agents', 'tool-bindings.json'), JSON.stringify({ bindings: { publish: ['read', 'generate_image'] } }), 'utf-8')
  await writeFile(join(workspaceRoot, '.inkmind', 'skills', 'build-cover', 'SKILL.md'), '# build-cover\n封面技能正文', 'utf-8')
  await writeFile(join(workspaceRoot, '.inkmind', 'pipelines', 'p1.json'), JSON.stringify({ id: 'p1', name: '流水线' }), 'utf-8')
  await writeFile(join(workspaceRoot, '.inkmind', 'pipeline-runs', 'run-1', 'events.jsonl'), JSON.stringify({ type: 'run_started', runId: 'run-1' }) + '\n', 'utf-8')
  await writeFile(join(workspaceRoot, 'AGENTS.md'), '# 工作空间指令\nAGENTS_MARKER', 'utf-8')
  await writeFile(join(workspaceRoot, '正文', '第一章.txt'), `第一章 ${WORKSPACE_CREATIVE}`, 'utf-8')

  const logText = [
    `2026-12-19 18:00:00.000 [ERROR] [main] [image-service] 生成失败 ${LOG_MARKER} key=${SECRET_KEY}`,
    `2026-12-19 18:00:01.000 [WARN] [main] [renderer:console] 作者名 ${AUTHOR_NAME} 作品 ${NOVEL_NAME}`,
    '2026-12-19 18:00:02.000 [INFO] [agent:chat] agentId=publish text="LOG_CREATIVE_FIELD_用户对话正文"'
  ].join('\n') + '\n'
  await writeFile(join(workspaceRoot, 'logs', 'inkmind-2026-12-19.log'), logText, 'utf-8')

  const sessionLines = [
    JSON.stringify({ type: 'session', version: 4, id: 'inkmind:nv-1::sess-1', cwd: 'C:\\Users\\tester\\workspace', createdAt: 1797670000000 }),
    JSON.stringify({ type: 'user_message', text: `请写封面，作者 ${AUTHOR_NAME}，书名 ${NOVEL_NAME}，key=${SECRET_KEY}` }),
    JSON.stringify({ type: 'assistant_message', text: SESSION_CREATIVE }),
    JSON.stringify({
      type: 'tool_call', tool: 'generate_image', agentId: 'publish', model: 'img1:gpt-image-2.6-r2',
      args: { prompt: PROMPT_CREATIVE, size: '1024x1536' },
      error: { code: 'EAGENT_MODEL', message: '图片生成失败：Invalid JSON response' }
    })
  ]
  const sessionText = sessionLines.join('\n') + '\n'
  await writeFile(
    join(workspaceRoot, '.inkmind', 'sessions', '--nv--', 'sess-1', 'session.v4.jsonl.zstd'),
    zstdCompressSync(Buffer.from(sessionText, 'utf-8'))
  )
}, 60_000)

afterEach(async () => {
  resetLoggerForTest()
  if (root) await rm(root, { recursive: true, force: true })
})

describe('buildDiagnosticsArchive', () => {
  it('完整诊断：完整对话原文保留、日志/配置现场齐全、auth 与密钥不导出、作品原文件内容不导出', async () => {
    const zipPath = join(root, 'diag-full.zip')
    const result = await buildDiagnosticsArchive(zipPath, { mode: 'full' })
    expect(result.mode).toBe('full')
    expect(result.fileCount).toBeGreaterThan(5)
    const zipBytes = await readFile(zipPath)
    const entries = fflateEntries(zipBytes)
    const manifest = JSON.parse(entries['manifest.json'])
    expect(manifest).toMatchObject({ app: 'InkMind', kind: 'diagnostics', mode: 'full', includesConversations: true })
    expect(manifest.files).toEqual(expect.arrayContaining([
      'logs/inkmind-2026-12-19.log',
      'sessions/index.json',
      'sessions/decoded/session-001.jsonl',
      'sessions/transcripts/session-001.md',
      'config/models.json',
      'config/settings.yaml',
      'config/agent-presets.yml',
      'config/app-config.json',
      'config/skills/build-cover/SKILL.md',
      'config/pipelines/p1.json',
      'config/pipeline-runs/run-1/events.jsonl',
      'config/AGENTS.md',
      'environment.json',
      'summary/recent-errors.txt',
      'summary/diagnostics-summary.md',
      'usage/usage-2026-12.jsonl'
    ]))
    // 完整对话原文逐字保留（除已配置密钥明文替换 *** 外不做内容过滤）
    const decoded = entries['sessions/decoded/session-001.jsonl']
    expect(decoded).toContain(SESSION_CREATIVE)
    expect(decoded).toContain(PROMPT_CREATIVE)
    expect(decoded).toContain(AUTHOR_NAME)
    expect(decoded).toContain(NOVEL_NAME)
    expect(decoded).toContain('gpt-image-2.6-r2')
    expect(decoded).not.toContain(SECRET_KEY)
    expect(decoded).toContain('key=***')
    expect(entries['sessions/transcripts/session-001.md']).toContain(SESSION_CREATIVE)
    expect(entries['sessions/transcripts/session-001.md']).toContain(PROMPT_CREATIVE)
    // 日志原文保留（只替换已配置密钥明文）
    const log = entries['logs/inkmind-2026-12-19.log']
    expect(log).toContain(LOG_MARKER)
    expect(log).toContain(AUTHOR_NAME)
    expect(log).toContain('LOG_CREATIVE_FIELD_用户对话正文')
    expect(log).not.toContain(SECRET_KEY)
    expect(log).toContain('key=***')
    // 配置脱敏：headers/env/敏感键打码、URL query 打码；模型结构保留
    const models = JSON.parse(entries['config/models.json']) as any
    expect(models.providers[0].headers).toEqual({ Authorization: '***', 'X-Custom': '***' })
    expect(models.imageProviders[0].headers).toEqual({ Authorization: '***' })
    expect(models.imageProviders[0].models).toEqual([{ id: 'gpt-image-2.6-r2', label: 'gpt-image-2.6-r2' }])
    expect(entries['config/models.json']).not.toContain('QUERY_SECRET_VALUE')
    expect(entries['config/models.json']).not.toContain('HEADER_SECRET_VALUE')
    expect(entries['config/settings.yaml']).not.toContain('yaml-secret-value')
    expect(entries['config/settings.yaml']).toContain('enabled: true')
    // 摘要与错误摘录
    expect(entries['summary/recent-errors.txt']).toContain(LOG_MARKER)
    expect(entries['summary/diagnostics-summary.md']).toContain('gpt-image-2.6-r2')
    // 禁止导出内容
    const allText = Object.values(entries).join('\n')
    expect(Object.keys(entries).some(name => name.includes('auth.json'))).toBe(false)
    expect(allText).not.toContain(SECRET_KEY)
    expect(allText).not.toContain(AUTH_CIPHER)
    expect(allText).not.toContain(WORKSPACE_CREATIVE)
    // 工作空间文件树只保留元数据
    const summary = JSON.parse(entries['config/workspace-summary.json']) as any
    expect(summary.fileTree.some((item: any) => item.path === '正文/第一章.txt')).toBe(true)
    expect(JSON.stringify(summary)).not.toContain(WORKSPACE_CREATIVE)
  }, 120_000)

  it('精简诊断：不含对话正文/创作内容/作者名/作品名/代理提示词，仍保留技术事件与脱敏日志', async () => {
    const zipPath = join(root, 'diag-minimal.zip')
    const result = await buildDiagnosticsArchive(zipPath, { mode: 'minimal' })
    expect(result.mode).toBe('minimal')
    const entries = fflateEntries(await readFile(zipPath))
    const manifest = JSON.parse(entries['manifest.json'])
    expect(manifest).toMatchObject({ mode: 'minimal', includesConversations: false, includesCreativeContent: false })
    expect(Object.keys(entries).some(name => name.startsWith('sessions/decoded/') || name.startsWith('sessions/transcripts/'))).toBe(false)
    expect(entries['sessions/diagnostics/session-001.jsonl']).toContain('generate_image')
    expect(entries['sessions/diagnostics/session-001.jsonl']).toContain('EAGENT_MODEL')
    expect(entries['sessions/diagnostics/session-001.jsonl']).toContain('Invalid JSON response')
    expect(entries).not.toHaveProperty('config/app-config.json')
    expect(entries).not.toHaveProperty('config/skills/build-cover/SKILL.md')
    expect(entries).not.toHaveProperty('config/pipelines/p1.json')
    expect(entries).not.toHaveProperty('config/pipeline-runs/run-1/events.jsonl')
    expect(entries).not.toHaveProperty('config/AGENTS.md')
    const summary = JSON.parse(entries['config/workspace-summary.json']) as any
    expect(summary.novels).toBeUndefined()
    expect(summary.fileTree).toBeUndefined()
    const allText = Object.values(entries).join('\n')
    expect(allText).not.toContain(SECRET_KEY)
    expect(allText).not.toContain(AUTH_CIPHER)
    expect(allText).not.toContain(SESSION_CREATIVE)
    expect(allText).not.toContain(PROMPT_CREATIVE)
    expect(allText).not.toContain(WORKSPACE_CREATIVE)
    expect(allText).not.toContain(AUTHOR_NAME)
    expect(allText).not.toContain(NOVEL_NAME)
    expect(allText).not.toContain('LOG_CREATIVE_FIELD_用户对话正文')
  }, 120_000)

  it('缺日志/会话/配置目录时仍可导出基础诊断包', async () => {
    const emptyRoot = await mkdtemp(join(tmpdir(), 'inkmind-diag-empty-'))
    try {
      const zipPath = join(emptyRoot, 'empty.zip')
      const result = await buildDiagnosticsArchive(zipPath, { mode: 'full' })
      expect(result.fileCount).toBeGreaterThan(2)
      const entries = fflateEntries(await readFile(zipPath))
      expect(entries).toHaveProperty('manifest.json')
      expect(entries).toHaveProperty('environment.json')
      expect(entries).toHaveProperty('README.md')
    } finally {
      await rm(emptyRoot, { recursive: true, force: true })
    }
  }, 60_000)
})
