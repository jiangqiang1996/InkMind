/** 诊断包导出：完整/精简模式、zstd 会话解码原文保留、密钥/ auth 排除与配置现场收集。 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtemp, mkdir, readdir, readFile, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zstdCompressSync } from 'node:zlib'
import { unzipSync, strFromU8 } from 'fflate'

const state = vi.hoisted(() => ({ userData: '' }))

// 选择性故障注入：默认全部透传真实 fs/logger/fflate，仅命中标记路径/开关时制造边界分支。
const fsFaults = vi.hoisted(() => ({
  readFileFail: null as ((path: string) => boolean) | null,
  readFileOverride: null as ((path: string) => string | undefined) | null,
  statFail: null as ((path: string) => boolean) | null,
  renameFail: null as ((from: string, to: string) => boolean) | null,
  rmFail: null as ((path: string) => boolean) | null,
  rmCalls: [] as Array<{ path: string; force: unknown }>
}))
const loggerFaults = vi.hoisted(() => ({ failFlush: false }))
const fflateFaults = vi.hoisted(() => ({ manifestOnly: false }))

vi.mock('node:fs/promises', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...actual,
    readFile: (async (...args: unknown[]) => {
      const filePath = String(args[0])
      if (fsFaults.readFileFail?.(filePath)) {
        throw Object.assign(new Error(`mock readFile failure: ${filePath}`), { code: 'EIO' })
      }
      const override = fsFaults.readFileOverride?.(filePath)
      if (override !== undefined) return override
      return (actual.readFile as (...a: unknown[]) => Promise<unknown>)(...args)
    }) as unknown as typeof actual.readFile,
    stat: (async (...args: unknown[]) => {
      const filePath = String(args[0])
      if (fsFaults.statFail?.(filePath)) {
        throw Object.assign(new Error(`mock stat failure: ${filePath}`), { code: 'EIO' })
      }
      return (actual.stat as (...a: unknown[]) => Promise<unknown>)(...args)
    }) as unknown as typeof actual.stat,
    rename: (async (...args: unknown[]) => {
      if (fsFaults.renameFail?.(String(args[0]), String(args[1]))) {
        throw new Error('mock rename failure')
      }
      return (actual.rename as (...a: unknown[]) => Promise<void>)(...args)
    }) as unknown as typeof actual.rename,
    rm: (async (...args: unknown[]) => {
      const targetPath = String(args[0])
      const options = (args[1] ?? {}) as { force?: unknown }
      fsFaults.rmCalls.push({ path: targetPath, force: options.force })
      if (fsFaults.rmFail?.(targetPath)) {
        await (actual.rm as (...a: unknown[]) => Promise<void>)(...args).catch(() => undefined)
        throw new Error('mock rm failure')
      }
      return (actual.rm as (...a: unknown[]) => Promise<void>)(...args)
    }) as unknown as typeof actual.rm
  }
})

vi.mock('../../../src/main/logger.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../../../src/main/logger.js')>()
  return {
    ...actual,
    flushLogs: async () => {
      if (loggerFaults.failFlush) throw new Error('mock flush failure')
      return actual.flushLogs()
    }
  }
})

vi.mock('fflate', async importOriginal => {
  const actual = await importOriginal<typeof import('fflate')>()
  return {
    ...actual,
    zipSync: ((data: Record<string, Uint8Array>, options?: unknown) => {
      if (fflateFaults.manifestOnly) return actual.zipSync({ 'manifest.json': data['manifest.json'] }, options as never)
      return actual.zipSync(data, options as never)
    }) as typeof actual.zipSync
  }
})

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

function resetFaults(): void {
  fsFaults.readFileFail = null
  fsFaults.readFileOverride = null
  fsFaults.statFail = null
  fsFaults.renameFail = null
  fsFaults.rmFail = null
  fsFaults.rmCalls = []
  loggerFaults.failFlush = false
  fflateFaults.manifestOnly = false
}

beforeEach(async () => {
  resetFaults()
  resetLoggerForTest()
  root = await mkdtemp(join(tmpdir(), 'inkmind-diag-test-'))
  state.userData = join(root, 'user-data')
  workspaceRoot = join(root, 'workspace')
  await mkdir(join(state.userData, 'usage'), { recursive: true })
  await mkdir(join(workspaceRoot, '.inkmind', 'local'), { recursive: true })
  await mkdir(join(workspaceRoot, '.inkmind', 'agents'), { recursive: true })
  await mkdir(join(workspaceRoot, '.inkmind', 'skills', 'build-cover'), { recursive: true })
  await mkdir(join(workspaceRoot, '.inkmind', 'workflows'), { recursive: true })
  await mkdir(join(workspaceRoot, '.inkmind', 'workflow-runs', 'run-1'), { recursive: true })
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
    defaultModelId: 'p1:text-model', bindings: [{ agentId: 'novel-publish', modelId: null }]
  }, null, 2), 'utf-8')
  await writeFile(join(workspaceRoot, '.inkmind', 'agent-presets.yml'), 'base: 你是写作助手\nagents:\n  publish:\n    persona: 出版封面代理\n', 'utf-8')
  await writeFile(join(workspaceRoot, '.inkmind', 'settings.yaml'), 'inkmind-mcp:\n  apiKey: yaml-secret-value\n  enabled: true\n', 'utf-8')
  await writeFile(join(workspaceRoot, '.inkmind', 'agents', 'tool-bindings.json'), JSON.stringify({ bindings: { publish: ['read', 'generate_image'] } }), 'utf-8')
  await writeFile(join(workspaceRoot, '.inkmind', 'skills', 'build-cover', 'SKILL.md'), '# build-cover\n封面技能正文', 'utf-8')
  await writeFile(join(workspaceRoot, '.inkmind', 'workflows', 'p1.json'), JSON.stringify({ id: 'p1', name: '工作流' }), 'utf-8')
  await writeFile(join(workspaceRoot, '.inkmind', 'workflow-runs', 'run-1', 'events.jsonl'), JSON.stringify({ type: 'run_started', runId: 'run-1' }) + '\n', 'utf-8')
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
      type: 'tool_call', tool: 'generate_image', agentId: 'novel-publish', model: 'img1:gpt-image-2.6-r2',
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
  resetFaults()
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
      'config/workflows/p1.json',
      'config/workflow-runs/run-1/events.jsonl',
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
    expect(entries).not.toHaveProperty('config/workflows/p1.json')
    expect(entries).not.toHaveProperty('config/workflow-runs/run-1/events.jsonl')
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

describe('buildDiagnosticsArchive 边界与容错', () => {
  it('重复条目跳过并留痕：同 id 多作品 AGENTS.md 只导出首份', async () => {
    const novelA = join(workspaceRoot, 'novel-dup-a')
    const novelB = join(workspaceRoot, 'novel-dup-b')
    await mkdir(novelA, { recursive: true })
    await mkdir(novelB, { recursive: true })
    await writeFile(join(novelA, 'AGENTS.md'), 'AGENTS_DUP_FIRST', 'utf-8')
    await writeFile(join(novelB, 'AGENTS.md'), 'AGENTS_DUP_SECOND', 'utf-8')
    await writeFile(join(state.userData, 'config.json'), JSON.stringify({
      workspaceRoot,
      novels: [
        { id: 'dup-novel', name: '甲', path: novelA, author: '作者甲', createdAt: '2026-12-19T00:00:00.000Z', lastOpenedAt: null, chapterCount: 1 },
        { id: 'dup-novel', name: '乙', path: novelB, author: '作者乙', createdAt: '2026-12-19T00:00:00.000Z', lastOpenedAt: null, chapterCount: 1 }
      ],
      uiPreferences: {},
      defaultAuthorName: '作者甲'
    }), 'utf-8')

    const zipPath = join(root, 'diag-dup.zip')
    await buildDiagnosticsArchive(zipPath, { mode: 'full' })
    const entries = fflateEntries(await readFile(zipPath))
    const manifest = JSON.parse(entries['manifest.json']) as any

    expect(manifest.skipped).toContain('重复条目已跳过: config/novels/dup-novel/AGENTS.md')
    expect(entries['config/novels/dup-novel/AGENTS.md']).toContain('AGENTS_DUP_FIRST')
    expect(entries['config/novels/dup-novel/AGENTS.md']).not.toContain('AGENTS_DUP_SECOND')
    expect(entries['summary/diagnostics-summary.md']).toContain('- 重复条目已跳过: config/novels/dup-novel/AGENTS.md')
  }, 60_000)

  it('单文件超限与诊断包总上限跳过；会话因容量上限标记 decodeError', async () => {
    const MAX = 32 * 1024 * 1024
    const logsDir = join(workspaceRoot, 'logs')
    await rm(join(logsDir, 'inkmind-2026-12-19.log'), { force: true })
    const names = [
      'inkmind-2026-12-20.log',
      'inkmind-2026-12-21.log',
      'inkmind-2026-12-22.log',
      'inkmind-2026-12-23.log',
      'inkmind-2026-12-24.log'
    ]
    for (const name of names) await writeFile(join(logsDir, name), 'placeholder', 'utf-8')

    const big = 'a'.repeat(MAX)
    const tooBig = 'a'.repeat(MAX + 1)
    fflateFaults.manifestOnly = true
    fsFaults.readFileOverride = (filePath) => {
      const normalized = filePath.replace(/\\/g, '/')
      if (names.slice(0, 4).some(name => normalized.endsWith(`/logs/${name}`))) return big
      if (normalized.endsWith(`/logs/${names[4]}`)) return tooBig
      return undefined
    }

    const zipPath = join(root, 'diag-over-limit.zip')
    const result = await buildDiagnosticsArchive(zipPath, { mode: 'full' })
    const entries = fflateEntries(await readFile(zipPath))
    const manifest = JSON.parse(entries['manifest.json']) as any

    expect(manifest.skipped).toEqual(expect.arrayContaining([
      `超过单文件上限已跳过: logs/${names[4]} (${tooBig.length} bytes)`,
      expect.stringContaining('超过诊断包总上限已跳过:'),
      '会话 session-001 因容量上限跳过'
    ]))
    expect(manifest.files).toEqual(expect.arrayContaining(names.slice(0, 4).map(name => `logs/${name}`)))
    expect(manifest.files).not.toContain(`logs/${names[4]}`)
    expect(manifest.skippedFiles).toBeGreaterThanOrEqual(3)
    expect(result.fileCount).toBe(5)
    expect(result.totalBytes).toBeGreaterThan(MAX * 4)
  }, 120_000)

  it('应用配置损坏：readAppConfigStrict 失败不阻断导出，缺失日志目录读取失败忽略', async () => {
    const configPath = join(state.userData, 'config.json')
    await writeFile(configPath, '{broken', 'utf-8')
    await utimes(configPath, new Date('2030-01-01T00:00:00.000Z'), new Date('2030-01-01T00:00:00.000Z'))

    const zipPath = join(root, 'diag-corrupt-config.zip')
    const result = await buildDiagnosticsArchive(zipPath, { mode: 'full' })
    expect(result.mode).toBe('full')
    const entries = fflateEntries(await readFile(zipPath))
    const manifest = JSON.parse(entries['manifest.json']) as any
    expect(manifest.files).not.toContain('logs/inkmind-2026-12-19.log')
    expect(Object.keys(entries).some(name => name.startsWith('logs/'))).toBe(false)
    const summary = JSON.parse(entries['config/workspace-summary.json']) as any
    expect(summary.workspaceInitialized).toBe(false)
    expect(summary.workspaceRoot).toBeNull()
  }, 60_000)

  it('日志冲刷失败与模型/设置配置读取失败均软失败，不阻断基础诊断包', async () => {
    loggerFaults.failFlush = true
    fsFaults.readFileFail = (filePath) => {
      const normalized = filePath.replace(/\\/g, '/')
      return normalized.endsWith('/.inkmind/models.json') || normalized.endsWith('/.inkmind/settings.yaml')
    }

    const zipPath = join(root, 'diag-read-fail.zip')
    const result = await buildDiagnosticsArchive(zipPath, { mode: 'full' })
    expect(result.mode).toBe('full')
    const entries = fflateEntries(await readFile(zipPath))
    const manifest = JSON.parse(entries['manifest.json']) as any
    expect(manifest.files).not.toContain('config/models.json')
    expect(manifest.files).not.toContain('config/settings.yaml')
    expect(manifest.files).toContain('config/agent-presets.yml')
    expect(manifest.files).toContain('environment.json')
  }, 60_000)

  it('配置快照边界：过大跳过、非法 JSON/YAML 原文回退、读取失败日志跳过、工作流运行排序与文件树 stat 回退', async () => {
    const inkmind = join(workspaceRoot, '.inkmind')
    await writeFile(join(inkmind, 'custom-agents.json'), 'a'.repeat(4 * 1024 * 1024 + 1), 'utf-8')
    await writeFile(join(inkmind, 'font-sizes.json'), '{ "broken": [1,', 'utf-8')
    await writeFile(join(inkmind, 'agent-presets.yml'), 'broken: [unclosed', 'utf-8')
    const run2 = join(inkmind, 'workflow-runs', 'run-2')
    await mkdir(run2, { recursive: true })
    await writeFile(join(run2, 'notes.txt'), 'RUN_TWO_MARKER', 'utf-8')
    const marker = join(workspaceRoot, 'stat-fail-marker.txt')
    await writeFile(marker, 'marker', 'utf-8')

    fsFaults.statFail = (filePath) => filePath.replace(/\\/g, '/').endsWith('/stat-fail-marker.txt')
    fsFaults.readFileFail = (filePath) => filePath.replace(/\\/g, '/').endsWith('/logs/inkmind-2026-12-19.log')

    const zipPath = join(root, 'diag-config-edge.zip')
    const result = await buildDiagnosticsArchive(zipPath, { mode: 'full' })
    expect(result.mode).toBe('full')
    const entries = fflateEntries(await readFile(zipPath))
    const manifest = JSON.parse(entries['manifest.json']) as any

    expect(manifest.files).not.toContain('config/custom-agents.json')
    expect(manifest.files).not.toContain('logs/inkmind-2026-12-19.log')
    expect(manifest.files).toEqual(expect.arrayContaining([
      'config/font-sizes.json',
      'config/agent-presets.yml',
      'config/workflow-runs/run-1/events.jsonl',
      'config/workflow-runs/run-2/notes.txt'
    ]))
    expect(manifest.skipped).toEqual(expect.arrayContaining([
      '配置快照过大已跳过: custom-agents.json',
      expect.stringContaining('日志读取失败: inkmind-2026-12-19.log')
    ]))
    expect(entries['config/font-sizes.json']).toContain('{ "broken": [1,')
    expect(entries['config/agent-presets.yml']).toContain('broken: [unclosed')
    const workspaceSummary = JSON.parse(entries['config/workspace-summary.json']) as any
    expect(workspaceSummary.fileTree).toContainEqual({ path: 'stat-fail-marker.txt', type: 'file' })
  }, 60_000)

  it('会话收集边界：stat 失败过滤、按 mtime 排序、异常 zstd 解码跳过，精简事件不解析/字符串 error/未知类型', async () => {
    const sessionsDir = join(workspaceRoot, '.inkmind', 'sessions')
    const sess1 = join(sessionsDir, '--nv--', 'sess-1', 'session.v4.jsonl.zstd')
    const sess2Dir = join(sessionsDir, '--nv--', 'sess-2')
    await mkdir(sess2Dir, { recursive: true })
    const sess2 = join(sess2Dir, 'session.v4.jsonl.zstd')
    const craftedLines = [
      JSON.stringify({ foo: 'bar' }),
      JSON.stringify('plain string'),
      JSON.stringify({ type: 'error', error: `fail key=${SECRET_KEY}` }),
      'not valid json'
    ].join('\n') + '\n'
    await writeFile(sess2, zstdCompressSync(Buffer.from(craftedLines, 'utf-8')))

    const sessFailDir = join(sessionsDir, '--nv--', 'sess-fail')
    await mkdir(sessFailDir, { recursive: true })
    await writeFile(
      join(sessFailDir, 'session.v4.jsonl.zstd'),
      zstdCompressSync(Buffer.from('{"type":"session"}\n', 'utf-8'))
    )

    const sessBadDir = join(sessionsDir, '--nv--', 'sess-bad')
    await mkdir(sessBadDir, { recursive: true })
    const sessBad = join(sessBadDir, 'session.v4.jsonl.zstd')
    await writeFile(sessBad, Buffer.from('not-a-zstd-stream', 'utf-8'))

    await utimes(sess1, new Date('2026-12-18T00:00:00.000Z'), new Date('2026-12-18T00:00:00.000Z'))
    await utimes(sess2, new Date('2026-12-19T00:00:00.000Z'), new Date('2026-12-19T00:00:00.000Z'))
    await utimes(sessBad, new Date('2026-12-17T00:00:00.000Z'), new Date('2026-12-17T00:00:00.000Z'))

    fsFaults.statFail = (filePath) => filePath.replace(/\\/g, '/').endsWith('/sess-fail/session.v4.jsonl.zstd')

    const zipPath = join(root, 'diag-sessions-edge.zip')
    const result = await buildDiagnosticsArchive(zipPath, { mode: 'minimal' })
    expect(result.mode).toBe('minimal')
    const entries = fflateEntries(await readFile(zipPath))
    const manifest = JSON.parse(entries['manifest.json']) as any

    const index = JSON.parse(entries['sessions/index.json']) as any[]
    expect(index).toHaveLength(3)
    expect(index.map(item => item.originalPath)).toEqual([
      '--nv--/sess-2/session.v4.jsonl.zstd',
      '--nv--/sess-1/session.v4.jsonl.zstd',
      '--nv--/sess-bad/session.v4.jsonl.zstd'
    ])
    expect(index[0].alias).toBe('session-001')
    expect(index[2].decodeError).toEqual(expect.any(String))
    expect(index[2].exported).toBeUndefined()
    expect(manifest.skipped.some((item: string) => item.startsWith('会话解码失败已跳过 session-003:'))).toBe(true)

    const diagLines = entries['sessions/diagnostics/session-001.jsonl']
      .trimEnd()
      .split('\n')
      .map(line => JSON.parse(line) as any)
    expect(diagLines).toHaveLength(4)
    expect(diagLines[0]).toMatchObject({ line: 1, type: 'unknown', keys: ['foo'] })
    expect(diagLines[1]).toMatchObject({ line: 2, type: 'unparsed' })
    expect(diagLines[2].type).toBe('error')
    expect(diagLines[2].error).toContain('***')
    expect(diagLines[2].error).not.toContain(SECRET_KEY)
    expect(diagLines[3]).toMatchObject({ line: 4, type: 'unparsed' })
  }, 60_000)

  it('原子写 rename 失败时回滚清理临时文件并抛出原错误（rm 清理失败也不掩盖）', async () => {
    const zipPath = join(root, 'diag-rename-fail.zip')
    fsFaults.renameFail = () => true
    fsFaults.rmFail = (target) => target.replace(/\\/g, '/').includes('/.tmp-')

    await expect(buildDiagnosticsArchive(zipPath, { mode: 'minimal' })).rejects.toThrow('mock rename failure')
    const tmpCalls = fsFaults.rmCalls.filter(call => call.path.replace(/\\/g, '/').includes('/.tmp-'))
    expect(tmpCalls.length).toBeGreaterThan(0)
    expect(tmpCalls[0].force).toBe(true)
    const names = await readdir(root)
    expect(names.some(name => name.startsWith('.tmp-'))).toBe(false)
  }, 60_000)

  it('walkFiles readdir 失败时忽略该目录（sessions 路径被文件占据仍可导出）', async () => {
    const sessionsDir = join(workspaceRoot, '.inkmind', 'sessions')
    await rm(sessionsDir, { recursive: true, force: true })
    await writeFile(sessionsDir, 'not-a-directory', 'utf-8')

    const zipPath = join(root, 'diag-sessions-path-file.zip')
    const result = await buildDiagnosticsArchive(zipPath, { mode: 'minimal' })
    expect(result.mode).toBe('minimal')
    const entries = fflateEntries(await readFile(zipPath))
    const manifest = JSON.parse(entries['manifest.json']) as any
    expect(Object.keys(entries).some(name => name.startsWith('sessions/'))).toBe(false)
    expect(manifest.files).not.toContain('sessions/index.json')
  }, 60_000)
})
