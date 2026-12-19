// 诊断包导出（纯程序化本地导出，不调用任何模型/代理/网络服务）。
// 两种模式：
// - full（完整诊断，默认）：完整对话原文（zstd 解压为 JSONL + 可读转录）、完整日志、脱敏配置与工作空间现场；
//   仅对用户已配置的密钥明文做精确替换，其余对话/日志内容不做过滤。
// - minimal（精简诊断）：不含对话正文/创作内容/作者名/作品名/代理提示词，仅日志与结构化事件/脱敏配置。
// 密钥保护：auth.json 永不导出；配置中的敏感键/headers/env 值打码；日志/对话/配置文本中已知密钥明文替换为 ***。
import { app } from 'electron'
import { existsSync } from 'node:fs'
import { mkdir, readdir, readFile, rename, stat, writeFile, rm } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, sep } from 'node:path'
import { cpus, freemem, release, totalmem, type as osType } from 'node:os'
import { zstdDecompress } from 'node:zlib'
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml'
import { zipSync, strToU8, type Zippable } from 'fflate'
import { C } from '../../shared/app-config.js'
import { INKMIND_DIR } from '../../shared/protocol.js'
import type { DiagnosticsExportMode } from '../../shared/types/diagnostics.js'
import { resolveAppVersion } from '../app-version.js'
import { flushLogs, resolveLogsDir } from '../logger.js'
import { getAppConfigDir, getWorkspaceRoot, readAppConfigStrict, type InkMindConfig } from '../fs/workspace-init.js'
import { loadAuthMap } from '../fs/local-credentials.js'
import { SafeStorageHelper } from '../safe-storage.js'
import {
  collectSecretValuesFromConfig,
  redactFullText,
  redactLiterals,
  redactLogContentFields,
  redactPatterns,
  replaceKnownSecrets,
  sanitizeConfigValue,
  sanitizeUrl
} from './redact.js'

export interface DiagnosticsExportResult {
  fileCount: number
  totalBytes: number
  skippedFiles: number
  totalEntriesBytes: number
  mode: DiagnosticsExportMode
}

const MAX_SINGLE_ENTRY_BYTES = 32 * 1024 * 1024
const MAX_TOTAL_ENTRY_BYTES = 128 * 1024 * 1024
const MAX_SESSIONS = 100
const MAX_SESSION_DECODED_BYTES = 16 * 1024 * 1024
const MAX_TREE_ENTRIES = 5000
const MAX_PIPELINE_RUNS = 30
const MAX_SKILL_BYTES = 8 * 1024 * 1024
const MAX_PIPELINE_RUN_BYTES = 16 * 1024 * 1024

interface Collector {
  entries: Map<string, Uint8Array>
  totalBytes: number
  skipped: string[]
}

function createCollector(): Collector {
  return { entries: new Map(), totalBytes: 0, skipped: [] }
}

/** 加入条目（超限/重名跳过并留痕；不因单个条目失败中断整包） */
function addEntry(collector: Collector, name: string, content: string | Uint8Array): boolean {
  const data = typeof content === 'string' ? strToU8(content) : content
  if (collector.entries.has(name)) {
    collector.skipped.push(`重复条目已跳过: ${name}`)
    return false
  }
  if (data.byteLength > MAX_SINGLE_ENTRY_BYTES) {
    collector.skipped.push(`超过单文件上限已跳过: ${name} (${data.byteLength} bytes)`)
    return false
  }
  if (collector.totalBytes + data.byteLength > MAX_TOTAL_ENTRY_BYTES) {
    collector.skipped.push(`超过诊断包总上限已跳过: ${name}`)
    return false
  }
  collector.entries.set(name, data)
  collector.totalBytes += data.byteLength
  return true
}

function posixRel(root: string, target: string): string {
  return relative(root, target).split(sep).join('/')
}

function safeSegment(value: string): string {
  return value.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 80) || 'x'
}

async function walkFiles(root: string, options: { maxFiles?: number } = {}): Promise<string[]> {
  const out: string[] = []
  const limit = options.maxFiles ?? 10000
  const visit = async (dir: string): Promise<void> => {
    if (out.length >= limit) return
    let entries: import('node:fs').Dirent[]
    try {
      entries = await readdir(dir, { withFileTypes: true }) as import('node:fs').Dirent[]
    } catch {
      return
    }
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      if (out.length >= limit) return
      if (entry.isSymbolicLink()) continue
      const abs = join(dir, entry.name)
      if (entry.isDirectory()) await visit(abs)
      else if (entry.isFile()) out.push(abs)
    }
  }
  await visit(root)
  return out
}

function safeJsonParse(text: string): unknown {
  try { return JSON.parse(text) as unknown } catch { return null }
}

function redactConfigText(text: string, knownSecrets: readonly string[]): string {
  return replaceKnownSecrets(text, knownSecrets)
}

/** 读取已配置密钥（仅主进程内存，仅用于将日志/对话/配置中的同样明文替换为 ***；绝不写入包） */
async function collectKnownSecrets(inkmindDir: string | null, rawModels: unknown, rawSettings: unknown): Promise<string[]> {
  const secrets: string[] = []
  if (inkmindDir) {
    try {
      const auth = await loadAuthMap(inkmindDir)
      for (const encrypted of Object.values(auth)) {
        if (typeof encrypted !== 'string' || !encrypted) continue
        try {
          const plain = SafeStorageHelper.decrypt(encrypted)
          if (plain) secrets.push(plain)
        } catch {
          // 无法解密的条目跳过（绝不把密文当明文写日志/包）
        }
      }
    } catch {
      // auth.json 不可读不影响导出
    }
  }
  collectSecretValuesFromConfig(rawModels, secrets)
  collectSecretValuesFromConfig(rawSettings, secrets)
  return [...new Set(secrets.filter(item => item.length >= 6))]
}

function zstdDecompressAsync(buffer: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    zstdDecompress(buffer, (error, result) => {
      if (error) reject(error)
      else resolve(Buffer.from(result))
    })
  })
}

function eventTypeOf(value: unknown): string {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return 'unknown'
  const record = value as Record<string, unknown>
  for (const key of ['type', 'kind', 'event', 'eventType'] as const) {
    if (typeof record[key] === 'string' && record[key]) return record[key] as string
  }
  return 'unknown'
}

function firstLineHeader(text: string): Record<string, unknown> | null {
  const line = text.split(/\r?\n/).find(item => item.trim())
  if (!line) return null
  const parsed = safeJsonParse(line)
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null
}

function readableTranscript(decodedText: string): string {
  const lines = decodedText.split(/\r?\n/).filter(line => line.trim() !== '')
  const parts: string[] = ['# Session transcript (decoded from session.v4.jsonl.zstd)', '']
  lines.forEach((line, index) => {
    let type = 'unknown'
    let pretty = line
    try {
      const parsed = JSON.parse(line) as unknown
      type = eventTypeOf(parsed)
      pretty = JSON.stringify(parsed, null, 2)
    } catch {
      // 保留原始行（解析失败也原样给出）
    }
    parts.push(`## Event ${index + 1} · ${type}`, '', '```json', pretty, '```', '')
  })
  return parts.join('\n')
}

/** 精简诊断：会话事件只保留技术元数据（不导出正文/提示词/作者/作品名等创作内容） */
function minimalSessionLines(decodedText: string, knownSecrets: readonly string[], literals: readonly string[]): string {
  const safeScalarKeys = new Set([
    'type', 'kind', 'event', 'eventType', 'role', 'ts', 'timestamp', 'time', 'createdAt', 'updatedAt',
    'agentId', 'agent', 'sessionId', 'tool', 'toolName', 'model', 'modelId', 'provider', 'providerId',
    'api', 'feature', 'taskId', 'code', 'status', 'ok', 'success', 'durationMs', 'elapsedMs', 'size', 'n',
    'mode', 'finishReason', 'stopReason', 'errorCode', 'errorName', 'sequence', 'seq', 'version', 'id'
  ])
  const scrub = (text: string): string => redactLiterals(redactPatterns(text, knownSecrets), literals).slice(0, 500)
  const lines = decodedText.split(/\r?\n/).filter(line => line.trim() !== '')
  return lines.map((line, index) => {
    let parsed: unknown = null
    try { parsed = JSON.parse(line) as unknown } catch { /* ignore */ }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return JSON.stringify({ line: index + 1, type: 'unparsed' })
    }
    const record = parsed as Record<string, unknown>
    const out: Record<string, unknown> = { line: index + 1, type: eventTypeOf(record), keys: Object.keys(record).slice(0, 40) }
    for (const key of safeScalarKeys) {
      const value = record[key]
      if (typeof value === 'string') out[key] = scrub(value)
      else if (typeof value === 'number' || typeof value === 'boolean' || value === null) out[key] = value
    }
    if (record.error && typeof record.error === 'object' && !Array.isArray(record.error)) {
      const err = record.error as Record<string, unknown>
      out.error = {
        ...(typeof err.code === 'string' ? { code: scrub(err.code) } : {}),
        ...(typeof err.name === 'string' ? { name: scrub(err.name) } : {}),
        ...(typeof err.message === 'string' ? { message: scrub(err.message) } : {})
      }
    } else if (typeof record.error === 'string') {
      out.error = scrub(record.error)
    }
    return JSON.stringify(out)
  }).join('\n') + (lines.length > 0 ? '\n' : '')
}

type AuditEntry = {
  alias: string
  originalPath: string
  compressedBytes: number
  decodedBytes?: number
  sessionId?: string
  cwd?: string
  createdAt?: number
  mtimeMs: number
  eventCount?: number
  decodeError?: string
  exported?: boolean
}

async function collectSessions(
  collector: Collector,
  sessionsDir: string | null,
  mode: DiagnosticsExportMode,
  knownSecrets: readonly string[],
  literals: readonly string[],
): Promise<{ index: AuditEntry[]; files: string[] }> {
  const result: AuditEntry[] = []
  if (!sessionsDir || !existsSync(sessionsDir)) return { index: result, files: [] }
  const files = (await walkFiles(sessionsDir, { maxFiles: 5000 })).filter(file => file.endsWith('.jsonl.zstd'))
  const withStat = await Promise.all(files.map(async file => {
    try { return { file, info: await stat(file) } } catch { return null }
  }))
  const ordered = withStat
    .filter((item): item is { file: string; info: import('node:fs').Stats } => item !== null)
    .sort((a, b) => b.info.mtimeMs - a.info.mtimeMs)
    .slice(0, MAX_SESSIONS)
  let exported = 0
  for (const { file, info } of ordered) {
    const alias = `session-${String(exported + 1).padStart(3, '0')}`
    const rawOriginalPath = posixRel(sessionsDir, file)
    const entry: AuditEntry = {
      alias,
      originalPath: mode === 'full' ? rawOriginalPath : redactLiterals(redactPatterns(rawOriginalPath, knownSecrets), literals),
      compressedBytes: info.size,
      mtimeMs: info.mtimeMs
    }
    try {
      if (info.size > MAX_SINGLE_ENTRY_BYTES) throw new Error(`会话文件超过上限（${info.size} bytes）`)
      const compressed = await readFile(file)
      const decompressed = await zstdDecompressAsync(compressed)
      if (decompressed.byteLength > MAX_SESSION_DECODED_BYTES) throw new Error(`会话解压后超过上限（${decompressed.byteLength} bytes）`)
      const decoded = decompressed.toString('utf8')
      const header = firstLineHeader(decoded)
      if (header) {
        if (typeof header.id === 'string') entry.sessionId = header.id
        if (typeof header.cwd === 'string') entry.cwd = mode === 'full' ? header.cwd : redactPatterns(header.cwd, knownSecrets)
        if (typeof header.createdAt === 'number') entry.createdAt = header.createdAt
      }
      entry.decodedBytes = decompressed.byteLength
      entry.eventCount = decoded.split(/\r?\n/).filter(line => line.trim() !== '').length
      const fullText = redactFullText(decoded, knownSecrets)
      if (mode === 'full') {
        const ok1 = addEntry(collector, `sessions/decoded/${alias}.jsonl`, fullText)
        const ok2 = addEntry(collector, `sessions/transcripts/${alias}.md`, readableTranscript(fullText))
        entry.exported = ok1 || ok2
      } else {
        const minimal = minimalSessionLines(decoded, knownSecrets, literals)
        entry.exported = addEntry(collector, `sessions/diagnostics/${alias}.jsonl`, minimal)
      }
      if (!entry.exported) {
        entry.decodeError = '超过诊断包容量上限已跳过'
        collector.skipped.push(`会话 ${alias} 因容量上限跳过`)
      } else {
        exported += 1
      }
    } catch (error) {
      entry.decodeError = error instanceof Error ? error.message : String(error)
      collector.skipped.push(`会话解码失败已跳过 ${alias}: ${entry.decodeError}`)
    }
    result.push(entry)
  }
  return { index: result, files: ordered.map(item => item.file) }
}

async function collectTreeMetadata(root: string): Promise<Array<{ path: string; type: 'file' | 'dir'; size?: number; mtimeMs?: number }>> {
  const out: Array<{ path: string; type: 'file' | 'dir'; size?: number; mtimeMs?: number }> = []
  const visit = async (dir: string): Promise<void> => {
    if (out.length >= MAX_TREE_ENTRIES) return
    let entries: import('node:fs').Dirent[]
    try { entries = await readdir(dir, { withFileTypes: true }) as import('node:fs').Dirent[] } catch { return }
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      if (out.length >= MAX_TREE_ENTRIES) return
      if (entry.isSymbolicLink()) continue
      const abs = join(dir, entry.name)
      const rel = posixRel(root, abs)
      if (rel === `${INKMIND_DIR}/local` || rel.startsWith(`${INKMIND_DIR}/local/`) || rel === `${INKMIND_DIR}/sessions` || rel.startsWith(`${INKMIND_DIR}/sessions/`)) continue
      if (entry.isDirectory()) {
        out.push({ path: rel, type: 'dir' })
        await visit(abs)
      } else if (entry.isFile()) {
        try {
          const info = await stat(abs)
          out.push({ path: rel, type: 'file', size: info.size, mtimeMs: info.mtimeMs })
        } catch {
          out.push({ path: rel, type: 'file' })
        }
      }
    }
  }
  await visit(root)
  return out
}

async function collectConfigSnapshots(
  collector: Collector,
  inkmindDir: string | null,
  workspaceRoot: string | null,
  appConfig: InkMindConfig | null,
  mode: DiagnosticsExportMode,
  knownSecrets: readonly string[],
  literals: readonly string[],
): Promise<{ configFiles: string[]; warnings: string[] }> {
  const configFiles: string[] = []
  const warnings: string[] = []
  if (!inkmindDir) return { configFiles, warnings }
  const configList = [
    'models.json', 'model-bindings.json', 'agent-presets.yml', 'custom-agents.json', 'settings.yaml',
    'session-persist-keys.json', 'pipeline-templates.json', 'font-sizes.json', 'selection-actions.json',
    'agent-suggestions.json', '.seed-marker.json', 'constants.json',
    'agents/tool-bindings.json', 'agents/skill-bindings.json', 'agents/directory-mapping.json', 'agents/scope-matrix.json'
  ]
  const minimalList = new Set(['models.json', 'model-bindings.json', 'settings.yaml'])
  for (const rel of configList) {
    if (mode === 'minimal' && !minimalList.has(rel)) continue
    const abs = join(inkmindDir, ...rel.split('/'))
    if (!existsSync(abs)) continue
    try {
      const info = await stat(abs)
      if (!info.isFile()) continue
      if (info.size > 4 * 1024 * 1024) {
        warnings.push(`配置快照过大已跳过: ${rel} (${info.size} bytes)`)
        collector.skipped.push(`配置快照过大已跳过: ${rel}`)
        continue
      }
      const raw = await readFile(abs, 'utf-8')
      let output: string
      if (rel.endsWith('.json') || rel === 'models.json') {
        const parsed = safeJsonParse(raw)
        if (parsed !== null && parsed !== undefined) {
          const sanitized = sanitizeConfigValue(parsed)
          output = JSON.stringify(sanitized, null, 2)
        } else {
          output = redactPatterns(raw, knownSecrets)
        }
      } else if (rel.endsWith('.yml') || rel.endsWith('.yaml')) {
        try {
          const parsed = parseYaml(raw) as unknown
          const sanitized = sanitizeConfigValue(parsed)
          output = stringifyYaml(sanitized)
        } catch {
          output = redactPatterns(raw, knownSecrets)
        }
      } else {
        output = mode === 'full' ? raw : redactPatterns(raw, knownSecrets)
      }
      output = mode === 'full' ? redactConfigText(output, knownSecrets) : redactLiterals(redactPatterns(output, knownSecrets), literals)
      const name = `config/${rel}`
      if (addEntry(collector, name, output)) configFiles.push(name)
    } catch (error) {
      warnings.push(`配置快照读取失败: ${rel} (${error instanceof Error ? error.message : String(error)})`)
    }
  }
  // 完整诊断：附带命令/技能定义与工作空间/作品 AGENTS.md、技能文件、流水线定义与近期流水线运行现场
  if (mode === 'full') {
    const skillsDir = join(inkmindDir, C().paths.skillsDir)
    if (existsSync(skillsDir)) {
      const files = await walkFiles(skillsDir, { maxFiles: 1000 })
      let bytes = 0
      for (const file of files) {
        try {
          const info = await stat(file)
          if (info.size > 1024 * 1024 || bytes + info.size > MAX_SKILL_BYTES) continue
          const data = await readFile(file)
          if (data.includes(0)) continue
          const text = redactFullText(data.toString('utf8'), knownSecrets)
          const name = `config/skills/${posixRel(skillsDir, file)}`
          if (addEntry(collector, name, text)) { bytes += info.size; configFiles.push(name) }
        } catch { /* ignore unreadable skill file */ }
      }
    }
    const agentsFiles: Array<{ name: string; abs: string }> = []
    if (workspaceRoot) agentsFiles.push({ name: 'config/AGENTS.md', abs: join(workspaceRoot, C().paths.workspaceInstructionsFile) })
    for (const novel of appConfig?.novels ?? []) {
      if (!novel || typeof novel.id !== 'string' || typeof novel.path !== 'string') continue
      const novelDir = isAbsolute(novel.path) ? novel.path : join(workspaceRoot ?? '', novel.path)
      agentsFiles.push({ name: `config/novels/${safeSegment(novel.id)}/AGENTS.md`, abs: join(novelDir, C().paths.workspaceInstructionsFile) })
    }
    for (const item of agentsFiles) {
      if (!existsSync(item.abs)) continue
      try {
        const info = await stat(item.abs)
        if (!info.isFile() || info.size > 2 * 1024 * 1024) continue
        const text = redactFullText(await readFile(item.abs, 'utf-8'), knownSecrets)
        if (addEntry(collector, item.name, text)) configFiles.push(item.name)
      } catch { /* ignore */ }
    }
    const pipelinesDir = join(inkmindDir, C().paths.pipelinesDir)
    if (existsSync(pipelinesDir)) {
      const files = await walkFiles(pipelinesDir, { maxFiles: 500 })
      let bytes = 0
      for (const file of files) {
        try {
          const info = await stat(file)
          if (info.size > 1024 * 1024 || bytes + info.size > MAX_SKILL_BYTES) continue
          const data = await readFile(file)
          if (data.includes(0)) continue
          const text = redactFullText(data.toString('utf8'), knownSecrets)
          const name = `config/pipelines/${posixRel(pipelinesDir, file)}`
          if (addEntry(collector, name, text)) { bytes += info.size; configFiles.push(name) }
        } catch { /* ignore */ }
      }
    }
    const runsDir = join(inkmindDir, C().paths.pipelineRunsDir)
    if (existsSync(runsDir)) {
      let dirs: Array<{ name: string; mtimeMs: number }> = []
      try {
        const dirEntries = await readdir(runsDir, { withFileTypes: true }) as import('node:fs').Dirent[]
        dirs = await Promise.all(dirEntries.filter(entry => entry.isDirectory()).map(async entry => {
          const info = await stat(join(runsDir, entry.name))
          return { name: entry.name, mtimeMs: info.mtimeMs }
        }))
      } catch { /* ignore */ }
      dirs.sort((a, b) => b.mtimeMs - a.mtimeMs)
      let bytes = 0
      for (const dir of dirs.slice(0, MAX_PIPELINE_RUNS)) {
        const runDir = join(runsDir, dir.name)
        const files = await walkFiles(runDir, { maxFiles: 100 })
        for (const file of files) {
          try {
            const info = await stat(file)
            if (info.size > 2 * 1024 * 1024 || bytes + info.size > MAX_PIPELINE_RUN_BYTES) continue
            const data = await readFile(file)
            if (data.includes(0)) continue
            const text = redactFullText(data.toString('utf8'), knownSecrets)
            const name = `config/pipeline-runs/${dir.name}/${posixRel(runDir, file)}`
            if (addEntry(collector, name, text)) { bytes += info.size; configFiles.push(name) }
          } catch { /* ignore */ }
        }
      }
    }
  }
  return { configFiles, warnings }
}

function buildReadme(mode: DiagnosticsExportMode): string {
  const modeText = mode === 'full'
    ? '完整诊断（包含完整对话原文、完整日志与配置现场；对话/日志正文不做内容过滤）'
    : '精简诊断（不含对话正文、创作内容、作者名/作品名、代理提示词，仅脱敏日志、结构化事件与配置摘要）'
  return [
    '# InkMind 诊断包',
    '',
    `导出模式：${modeText}`,
    '',
    '## 目录说明',
    '- `manifest.json`：包类型、版本、模式、文件清单、跳过条目与脱敏策略说明。',
    '- `environment.json`：应用/Electron/Chrome/Node 版本、系统与运行时信息、路径信息。',
    '- `logs/`：运行日志原文（完整诊断）或脱敏日志（精简诊断）。',
    '- `sessions/`：会话事件与可读转录（完整诊断）或结构化诊断事件（精简诊断）。',
    '- `config/`：配置快照（models.json 等）、代理/技能/流水线定义与工作空间摘要。',
    '- `usage/`：用量台账 JSONL。',
    '- `summary/`：程序化生成的错误摘要与诊断总览（不经过任何模型）。',
    '',
    '## 隐私与密钥保护',
    '- 永不导出 `auth.json`（API Key 密文/明文）。',
    '- 配置快照中的敏感键、headers/env 值与 URL 凭据/查询参数已打码。',
    '- 已配置的 API Key 明文如果在日志/对话/配置文本中出现，会被替换为 `***`。',
    mode === 'full'
      ? '- 完整诊断包含完整对话与可能出现的创作内容，请仅发送给可信人员。'
      : '- 精简诊断不包含对话正文与创作内容（作者名、作品名、提示词被省略或替换）。',
    '- 本包由本地程序化流程生成，未调用任何模型或外部网络服务。'
  ].join('\n')
}

function buildSummary(input: {
  mode: DiagnosticsExportMode
  environment: Record<string, unknown>
  logFiles: string[]
  sessionIndex: AuditEntry[]
  configFiles: string[]
  modelSummary: unknown
  skipped: string[]
}): string {
  const lines: string[] = [
    '# InkMind Diagnostics Summary',
    '',
    `- Mode: ${input.mode}`,
    `- GeneratedAt: ${new Date().toISOString()}`,
    `- Logs: ${input.logFiles.length} file(s)`,
    `- Sessions: ${input.sessionIndex.length} session(s)`,
    `- Config snapshots: ${input.configFiles.length} file(s)`,
    `- Skipped: ${input.skipped.length}`,
    '',
    '## Environment',
    '```json',
    JSON.stringify(input.environment, null, 2),
    '```',
    '',
    '## Sessions',
    '| Alias | SessionId | Events | DecodedBytes | DecodeError |',
    '|---|---|---|---|---|'
  ]
  for (const item of input.sessionIndex) {
    lines.push(`| ${item.alias} | ${item.sessionId ?? ''} | ${item.eventCount ?? ''} | ${item.decodedBytes ?? ''} | ${item.decodeError ?? ''} |`)
  }
  lines.push('', '## Models (sanitized)', '```json', JSON.stringify(input.modelSummary, null, 2), '```', '', '## Config files', ...input.configFiles.map(name => `- ${name}`), '', '## Skipped', ...(input.skipped.length ? input.skipped.map(item => `- ${item}`) : ['- (none)']))
  return lines.join('\n')
}

function collectLogErrorExcerpt(logTexts: Array<{ name: string; text: string }>): string {
  const errorLines: string[] = []
  const warnLines: string[] = []
  for (const { name, text } of logTexts) {
    for (const line of text.split(/\r?\n/)) {
      if (line.includes('[ERROR]')) errorLines.push(`[${name}] ${line}`)
      else if (line.includes('[WARN]')) warnLines.push(`[${name}] ${line}`)
    }
  }
  const tail = (arr: string[], n: number) => arr.slice(-n)
  return [
    `# Recent errors / warnings (programmatic extraction)`,
    `# GeneratedAt: ${new Date().toISOString()}`,
    '',
    `## ERROR (last 300 of ${errorLines.length})`,
    ...tail(errorLines, 300),
    '',
    `## WARN (last 200 of ${warnLines.length})`,
    ...tail(warnLines, 200),
    ''
  ].join('\n')
}

function modelConfigSummary(rawModels: unknown): unknown {
  if (!rawModels || typeof rawModels !== 'object' || Array.isArray(rawModels)) return { configured: false }
  const record = rawModels as Record<string, unknown>
  const sanitizeProviderList = (list: unknown): unknown[] => {
    if (!Array.isArray(list)) return []
    return list.filter(item => item && typeof item === 'object' && !Array.isArray(item)).map(item => {
      const p = item as Record<string, unknown>
      return {
        id: p.id,
        name: p.name,
        api: p.api,
        baseUrl: typeof p.baseUrl === 'string' ? sanitizeUrl(p.baseUrl) : undefined,
        enabled: p.enabled,
        models: Array.isArray(p.models)
          ? (p.models as unknown[]).filter(m => m && typeof m === 'object').map(m => {
              const mm = m as Record<string, unknown>
              return { id: mm.id, label: mm.label, api: mm.api }
            })
          : undefined,
        headers: p.headers && typeof p.headers === 'object' && !Array.isArray(p.headers) ? Object.keys(p.headers as Record<string, unknown>) : undefined
      }
    })
  }
  return {
    configured: true,
    textProviders: sanitizeProviderList(record.providers),
    imageProviders: sanitizeProviderList(record.imageProviders),
    defaultImageModelId: record.defaultImageModelId ?? null
  }
}

function safePathForMode(raw: string | null | undefined, mode: DiagnosticsExportMode, knownSecrets: readonly string[]): string | null {
  if (!raw) return null
  if (mode === 'full') return redactFullText(raw, knownSecrets)
  return redactPatterns(raw, knownSecrets)
}

export async function buildDiagnosticsArchive(
  destPath: string,
  options: { mode?: DiagnosticsExportMode } = {},
): Promise<DiagnosticsExportResult> {
  const mode: DiagnosticsExportMode = options.mode === 'minimal' ? 'minimal' : 'full'
  const collector = createCollector()
  const warnings: string[] = []

  // 先冲刷日志队列，再读取日志目录（日志读取使用当前工作空间/回退配置目录单一真源）
  await flushLogs().catch(error => { warnings.push(`日志冲刷失败: ${error instanceof Error ? error.message : String(error)}`) })
  let workspaceRoot: string | null = null
  try { workspaceRoot = await getWorkspaceRoot() } catch { workspaceRoot = null }
  const inkmindDir = workspaceRoot ? join(workspaceRoot, INKMIND_DIR) : null
  const configDir = getAppConfigDir()
  let appConfig: InkMindConfig | null = null
  try { appConfig = await readAppConfigStrict() } catch (error) {
    warnings.push(`应用配置读取失败: ${error instanceof Error ? error.message : String(error)}`)
  }
  const literals: string[] = []
  if (appConfig) {
    if (appConfig.defaultAuthorName) literals.push(appConfig.defaultAuthorName)
    for (const novel of appConfig.novels ?? []) {
      if (!novel || typeof novel !== 'object') continue
      if (typeof novel.name === 'string') literals.push(novel.name)
      if (typeof novel.author === 'string') literals.push(novel.author)
    }
  }
  const rawModels = inkmindDir ? safeJsonParse(await readFile(join(inkmindDir, C().paths.modelsFile), 'utf-8').catch(() => '')) : null
  let rawSettings: unknown = null
  if (inkmindDir) {
    const rawSettingsText = await readFile(join(inkmindDir, C().paths.settingsFile), 'utf-8').catch(() => '')
    if (rawSettingsText) { try { rawSettings = parseYaml(rawSettingsText) as unknown } catch { rawSettings = null } }
  }
  const knownSecrets = await collectKnownSecrets(inkmindDir, rawModels, rawSettings)

  // ── 日志 ──
  let logsDir = ''
  try { logsDir = await resolveLogsDir() } catch { logsDir = join(configDir, C().paths.logsDir) }
  let logFileNames: string[] = []
  try {
    logFileNames = ((await readdir(logsDir)) as string[])
      .filter(name => name.startsWith(C().log.filePrefix) && name.endsWith(C().log.fileSuffix))
      .sort()
  } catch { logFileNames = [] }
  const logTexts: Array<{ name: string; text: string }> = []
  const exportedLogs: string[] = []
  for (const name of logFileNames) {
    const abs = join(logsDir, name)
    try {
      const info = await stat(abs)
      if (!info.isFile() || info.size > MAX_SINGLE_ENTRY_BYTES) { collector.skipped.push(`日志超过上限已跳过: ${name}`); continue }
      const raw = await readFile(abs, 'utf-8')
      const text = mode === 'full'
        ? redactFullText(raw, knownSecrets)
        : redactLogContentFields(redactLiterals(redactPatterns(raw, knownSecrets), literals))
      if (addEntry(collector, `logs/${name}`, text)) {
        exportedLogs.push(name)
        logTexts.push({ name, text })
      }
    } catch (error) {
      collector.skipped.push(`日志读取失败: ${name} (${error instanceof Error ? error.message : String(error)})`)
    }
  }

  // ── 会话 ──
  const sessionResult = await collectSessions(
    collector,
    inkmindDir ? join(inkmindDir, C().paths.sessionsDir) : null,
    mode,
    knownSecrets,
    literals,
  )
  if (sessionResult.index.length > 0) {
    addEntry(collector, 'sessions/index.json', JSON.stringify(sessionResult.index, null, 2))
  }

  // ── 配置与现场 ──
  const configResult = await collectConfigSnapshots(
    collector, inkmindDir, workspaceRoot, appConfig, mode, knownSecrets, literals
  )
  warnings.push(...configResult.warnings)
  if (mode === 'full' && appConfig) {
    addEntry(collector, 'config/app-config.json', redactConfigText(JSON.stringify(appConfig, null, 2), knownSecrets))
  }
  const workspaceSummary: Record<string, unknown> = {
    workspaceRoot: safePathForMode(workspaceRoot, mode, knownSecrets),
    appConfigDir: safePathForMode(configDir, mode, knownSecrets),
    logsDir: safePathForMode(logsDir, mode, knownSecrets),
    workspaceInitialized: Boolean(workspaceRoot),
    novelCount: appConfig?.novels?.length ?? 0,
    ...(mode === 'full'
      ? {
          novels: appConfig?.novels ?? [],
          defaultAuthorName: appConfig?.defaultAuthorName ?? '',
          uiPreferences: appConfig?.uiPreferences ?? {},
          fileTree: workspaceRoot ? await collectTreeMetadata(workspaceRoot) : []
        }
      : {})
  }
  const workspaceSummaryText = JSON.stringify(workspaceSummary, null, 2)
  addEntry(
    collector,
    'config/workspace-summary.json',
    mode === 'full'
      ? redactFullText(workspaceSummaryText, knownSecrets)
      : redactLogContentFields(redactLiterals(redactPatterns(workspaceSummaryText, knownSecrets), literals))
  )

  // ── 用量台账 ──
  try {
    const usageDir = join(app.getPath('userData'), C().usage.globalDir)
    const names = ((await readdir(usageDir)) as string[]).filter(name => /^usage-\d{4}-\d{2}\.jsonl$/.test(name)).sort().slice(-12)
    for (const name of names) {
      const abs = join(usageDir, name)
      const info = await stat(abs)
      if (!info.isFile() || info.size > 4 * 1024 * 1024) continue
      const raw = await readFile(abs, 'utf-8')
      const text = mode === 'full'
        ? redactFullText(raw, knownSecrets)
        : redactLiterals(redactPatterns(raw, knownSecrets), literals)
      addEntry(collector, `usage/${name}`, text)
    }
  } catch { /* userData/usage 可能不存在，忽略 */ }

  // ── 环境 ──
  let electronVersion = process.versions.electron ?? ''
  let chromeVersion = process.versions.chrome ?? ''
  let nodeVersion = process.versions.node ?? ''
  let v8Version = process.versions.v8 ?? ''
  let locale = ''
  let timeZone = ''
  try { electronVersion = process.versions.electron ?? electronVersion } catch { /* ignore */ }
  try { chromeVersion = process.versions.chrome ?? chromeVersion } catch { /* ignore */ }
  try { nodeVersion = process.versions.node ?? nodeVersion } catch { /* ignore */ }
  try { v8Version = process.versions.v8 ?? v8Version } catch { /* ignore */ }
  try { locale = app.getLocale() } catch { locale = '' }
  try { timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone } catch { timeZone = '' }
  const environment = {
    generatedAt: new Date().toISOString(),
    mode,
    app: {
      version: resolveAppVersion(),
      name: (() => { try { return app.getName() } catch { return 'InkMind' } })(),
      packaged: (() => { try { return app.isPackaged } catch { return false } })()
    },
    runtime: {
      electron: electronVersion,
      chrome: chromeVersion,
      node: nodeVersion,
      v8: v8Version,
      platform: process.platform,
      arch: process.arch,
      osType: osType(),
      osRelease: release(),
      cpuCount: cpus().length,
      totalMemBytes: totalmem(),
      freeMemBytes: freemem(),
      locale,
      timeZone,
      uptimeSec: process.uptime(),
      memoryUsage: process.memoryUsage()
    },
    paths: {
      workspaceRoot: safePathForMode(workspaceRoot, mode, knownSecrets),
      appConfigDir: safePathForMode(configDir, mode, knownSecrets),
      logsDir: safePathForMode(logsDir, mode, knownSecrets)
    }
  }
  const environmentText = mode === 'full' ? redactFullText(JSON.stringify(environment, null, 2), knownSecrets) : JSON.stringify(environment, null, 2)
  addEntry(collector, 'environment.json', environmentText)

  // ── 摘要（纯程序化拼接） ──
  const logErrorSummary = mode === 'full'
    ? collectLogErrorExcerpt(logTexts)
    : collectLogErrorExcerpt(logTexts.map(item => ({ name: item.name, text: redactLiterals(redactPatterns(item.text, knownSecrets), literals) })))
  addEntry(collector, 'summary/recent-errors.txt', logErrorSummary)
  const modelSummary = modelConfigSummary(rawModels)
  const summaryText = buildSummary({
    mode,
    environment,
    logFiles: exportedLogs,
    sessionIndex: sessionResult.index,
    configFiles: configResult.configFiles,
    modelSummary,
    skipped: collector.skipped
  })
  addEntry(collector, 'summary/diagnostics-summary.md', mode === 'full' ? summaryText : redactLiterals(redactPatterns(summaryText, knownSecrets), literals))
  addEntry(collector, 'README.md', buildReadme(mode))

  // ── 清单与 zip ──
  const files = [...collector.entries.keys()]
  const manifest = {
    app: 'InkMind',
    kind: 'diagnostics',
    schemaVersion: 1,
    redactionVersion: 'diagnostics-redact-v1',
    formatVersion: 1,
    mode,
    exportedAt: new Date().toISOString(),
    appVersion: resolveAppVersion(),
    includesConversations: mode === 'full',
    includesCreativeContent: mode === 'full',
    secretsPolicy: 'auth.json 永不导出；配置敏感键/headers/env/URL query 值打码；文本中已配置密钥明文替换为 ***',
    fileCount: files.length + 1,
    totalBytes: collector.totalBytes,
    skippedFiles: collector.skipped.length,
    skipped: collector.skipped,
    files
  }
  const manifestText = JSON.stringify(manifest, null, 2)
  const zippable: Zippable = { 'manifest.json': strToU8(manifestText) }
  for (const [name, data] of collector.entries) zippable[name] = data
  const zipBytes = zipSync(zippable, { level: 6 })
  await mkdir(dirname(destPath), { recursive: true })
  const tmpPath = join(dirname(destPath), `${C().paths.atomicWriteTmpPrefix}${Date.now()}-${Math.random().toString(36).slice(2)}`)
  try {
    await writeFile(tmpPath, zipBytes)
    await rename(tmpPath, destPath)
  } catch (error) {
    await rm(tmpPath, { force: true }).catch(() => undefined)
    throw error
  }
  return {
    fileCount: files.length + 1,
    totalBytes: collector.totalBytes + strToU8(manifestText).byteLength,
    skippedFiles: collector.skipped.length,
    totalEntriesBytes: zipBytes.byteLength,
    mode
  }
}
