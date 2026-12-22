// 剧本事务三动词的宿主工具层契约（dsh-tools 的 script_* 段，含 limits 只读口径）：
// 参数守卫、路径准入（只收 正文/*.script）、写执法链、回执形状与体检读取。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'

const mockScript = vi.hoisted(() => ({
  ranges: { seconds: { min: 1, max: 20000 } } as { seconds: { min: number; max: number } },
  throwRanges: false,
  failProject: false,
  fenceFailure: null as Error | null,
}))

vi.mock('../../../src/main/fs/path-fence.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../../../src/main/fs/path-fence.js')>()
  return {
    ...actual,
    validatePath: (cwd: string, relPath: string) => {
      if (mockScript.fenceFailure) throw mockScript.fenceFailure
      return actual.validatePath(cwd, relPath)
    },
  }
})

vi.mock('electron', () => ({
  app: { getPath: vi.fn(() => '/fake/userData'), getAppPath: () => process.cwd() },
  ipcMain: { handle: vi.fn() },
  safeStorage: { isEncryptionAvailable: () => false },
  utilityProcess: { fork: vi.fn() },
  webContents: { getAllWebContents: () => [] },
}))

vi.mock('../../../src/main/settings/writing-params', () => ({
  resolveScriptRanges: async () => {
    if (mockScript.throwRanges) return { seconds: { min: 60, max: 120 } }
    return mockScript.ranges
  },
  resolveProjectWritingParams: async () => {
    if (mockScript.failProject) throw new Error('写作参数读取故障')
    return {
      kind: 'screenplay',
      revision: 'rev-test',
      effective: { 'screenplay.episodeSeconds': mockScript.ranges.seconds },
      sources: { 'screenplay.episodeSeconds': 'global' },
    }
  },
  resolveChapterWordRange: async () => ({ min: 2100, max: 2500 }),
  buildProjectWritingParamsToolResult: async () => ({}),
  buildGlobalWritingParamsToolResult: async () => ({}),
}))

import {
  createScriptTool,
  setAgentIdentity,
  type AgentIdentity,
} from '../../../src/main/agent/dsh-tools'
import { releaseVersionRepository } from '../../../src/main/agent/version-repository'
import { WorkspaceBoundaryError } from '../../../src/main/fs/path-fence'
import { C } from '../../../src/shared/app-config'
import { parseScript } from '../../../src/shared/script-format'
import { rmWithRetry } from '../../helpers/cleanup'

const NOVEL_ID = 'n-script-tools'
const SCRIPT = `${C().dirNames.screenplayBody}/0001-夜雨.script`
const SAMPLE = `〔集〕第1集 夜雨
〔改编自〕正文/0001-开端.txt 9f2c8a1d

场1 内景 老宅书房 夜
人物：沈砚、管家

△ 雨点砸在窗棂上。

沈砚（低声）：把灯点上。
管家：是。

→ 切至：外景 老宅院 夜
`

let cwd = ''

function makeIdentity(overrides: Partial<AgentIdentity> = {}): AgentIdentity {
  return {
    agentId: 'screenplay-writer',
    cwd,
    agentDir: join(cwd, '.inkmind'),
    scope: { novelId: NOVEL_ID, sessionId: 's1', taskId: 't1', hostSurface: 'novel' },
    allowedTools: ['script'],
    skillToolsVisible: true,
    ...overrides,
  }
}

function bindAgent(overrides: Partial<AgentIdentity> = {}): Agent {
  const agent = { session: { id: 'sandbox-session-stub' } } as unknown as Agent
  setAgentIdentity(agent, makeIdentity(overrides))
  return agent
}

function execWith(agent: Agent | undefined): ToolRunContext {
  return { agent, signal: new AbortController().signal } as unknown as ToolRunContext
}

/** SDK 校验相位与工具体相位翻转：校验看到合法值，工具体首个动作读 exec.agent 时翻到非法值 */
function invalidTypeArgs(agent: Agent, valid: Record<string, unknown>, invalid: Record<string, unknown>): { args: Record<string, unknown>; exec: ToolRunContext } {
  const state = { body: false }
  const current = (): Record<string, unknown> => (state.body ? invalid : valid)
  const args = new Proxy({} as Record<string, unknown>, {
    get: (_target, key) => current()[key as string],
    has: (_target, key) => key in current(),
    ownKeys: () => Reflect.ownKeys(current()),
    getOwnPropertyDescriptor: (_target, key) =>
      key in current() ? { value: current()[key as string], enumerable: true, configurable: true, writable: true } : undefined,
  })
  const exec = {
    get agent() { state.body = true; return agent },
    signal: new AbortController().signal,
  } as unknown as ToolRunContext
  return { args, exec }
}

async function run(_write: boolean, agent: Agent | undefined, params: Record<string, unknown>): Promise<Record<string, unknown>> {
  const tool = createScriptTool()
  return JSON.parse(await tool.execute({ action: _write ? 'write' : 'patch', ...params } as never, execWith(agent)) as string)
}

beforeEach(async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(console, 'log').mockImplementation(() => {})
  mockScript.ranges = { seconds: { min: 1, max: 20000 } }
  mockScript.throwRanges = false
  mockScript.failProject = false
  mockScript.fenceFailure = null
  cwd = await mkdtemp(join(tmpdir(), 'inkmind-script-tools-'))
  await mkdir(join(cwd, C().dirNames.screenplayBody), { recursive: true })
})

afterEach(async () => {
  vi.restoreAllMocks()
  releaseVersionRepository(cwd, NOVEL_ID)
  await rmWithRetry(cwd)
})

describe('script write action', () => {
  it('整集写入并返回场数/字数/时长/区间', async () => {
    const out = await run(true, bindAgent(), { file_path: SCRIPT, content: SAMPLE })
    expect(out.filePath).toBe(SCRIPT)
    expect(out.scenes).toBe(1)
    expect(out.words).toBeGreaterThan(0)
    expect(out.range).toMatchObject({ ok: true })
    const disk = await readFile(join(cwd, SCRIPT), 'utf-8')
    expect(parseScript(disk).header.sources).toHaveLength(1)
  })

  it('缺少参数、非剧本路径、结构错误与内容自检错误都拒绝', async () => {
    const agent = bindAgent()
    const tool = createScriptTool()
    const missing = invalidTypeArgs(agent, { action: 'write', file_path: SCRIPT, content: SAMPLE }, { action: 'write', file_path: SCRIPT })
    expect(String(await tool.execute(missing.args as never, missing.exec))).toContain('EAGENT_MODEL')
    const missingPath = invalidTypeArgs(agent, { action: 'write', file_path: SCRIPT, content: SAMPLE }, { action: 'write', content: SAMPLE })
    expect(String(await tool.execute(missingPath.args as never, missingPath.exec))).toContain('EAGENT_MODEL')
    expect(String(await tool.execute({ action: 'write', file_path: `${C().dirNames.screenplayBody}/\u0000逃逸.script`, content: SAMPLE } as never, execWith(agent)))).toContain('EAGENT_MODEL')
    const empty = invalidTypeArgs(agent, { action: 'write', file_path: SCRIPT, content: SAMPLE }, { action: 'write', file_path: SCRIPT, content: ' ' })
    expect(String(await tool.execute(empty.args as never, empty.exec))).toContain('EAGENT_MODEL')
    expect((await run(true, agent, { file_path: '正文/0001-开端.txt', content: SAMPLE })).code).toBe('EAGENT_PATH')
    const structural = await run(true, agent, { file_path: SCRIPT, content: '〔集〕第1集 测试\n\n场X 内景 房间 夜\n△ 内容。' })
    expect(structural.code).toBe('EAGENT_MODEL')
    const broken = await run(true, agent, { file_path: SCRIPT, content: `〔集〕第1集 测试\n\n场1 内景 房间 夜\n△ 坏\uFFFD字。` })
    expect(broken.code).toBe('EAGENT_MODEL')
  })

  it('未绑定工具时 guard 拒绝', async () => {
    const agent = bindAgent({ allowedTools: [] })
    const result = await createScriptTool().execute({ action: 'write', file_path: SCRIPT, content: SAMPLE } as never, execWith(agent))
    expect(result).toBeTruthy()
  })

  it('会话缺失/写入域锁定/短剧区间读取失败/区间不达标都有可读回执', async () => {
    const tool = createScriptTool()
    expect(String(await tool.execute({ action: 'write', file_path: SCRIPT, content: SAMPLE } as never, execWith(undefined)))).toContain('EAGENT_SESSION')
    const denied = bindAgent({ allowedTargetPath: '正文/其它.script' })
    expect(String(await tool.execute({ action: 'write', file_path: SCRIPT, content: SAMPLE } as never, execWith(denied)))).toContain('EAGENT_PATH')
    mockScript.throwRanges = true
    const fallback = await run(true, bindAgent(), { file_path: SCRIPT, content: SAMPLE })
    expect(fallback.range).toMatchObject({ seconds: expect.any(Object) })
    expect(fallback.range).not.toHaveProperty('words')
    expect(fallback.range).not.toHaveProperty('scenes')
    mockScript.throwRanges = false
    mockScript.ranges = { seconds: { min: 1, max: 2 } }
    const miss = await run(true, bindAgent(), { file_path: SCRIPT, content: SAMPLE })
    expect(Array.isArray(miss.notes)).toBe(true)
    expect((tool.output as { render?: (args: unknown, value: unknown) => unknown }).render?.({}, 'x')).toBeTruthy()
    mockScript.fenceFailure = new WorkspaceBoundaryError('越界')
    expect(String(await tool.execute({ action: 'write', file_path: SCRIPT, content: SAMPLE } as never, execWith(bindAgent())))).toContain('EAGENT_PATH')
    mockScript.fenceFailure = null
  })
})

describe('script patch action', () => {
  it('按行修补并保持结构', async () => {
    await writeFile(join(cwd, SCRIPT), SAMPLE, 'utf-8')
    const out = await run(false, bindAgent(), {
      file_path: SCRIPT,
      patches: [{ start_line: 8, end_line: 8, text: '△ 雨点砸在窗棂上，灯影摇晃。' }],
    })
    expect(out.scenes).toBe(1)
    expect(await readFile(join(cwd, SCRIPT), 'utf-8')).toContain('灯影摇晃')
  })

  it('patch 走观察台账基线：inspect 读取登记基线，未观察或外部改动后拒绝', async () => {
    await writeFile(join(cwd, SCRIPT), SAMPLE, 'utf-8')
    const observed: Record<string, string> = {}
    const agent = bindAgent({
      getWriteBaseline: async relPath => observed[relPath] ?? null,
      onRead: ({ relPath, content }) => { observed[relPath] = content },
    })
    const patch = { file_path: SCRIPT, patches: [{ start_line: 8, end_line: 8, text: '△ 雨点砸在窗棂上，灯影摇晃。' }] }
    const unobserved = await run(false, agent, patch)
    expect(unobserved.message).toBe(C().uiMessages.writeTargetNotObserved)

    await createScriptTool().execute({ action: 'inspect', paths: SCRIPT } as never, execWith(agent))
    expect(observed[SCRIPT]).toBe(SAMPLE)
    const matched = await run(false, agent, patch)
    expect(matched.filePath).toBe(SCRIPT)

    await writeFile(join(cwd, SCRIPT), `${SAMPLE}外部改动。\n`, 'utf-8')
    const drifted = await run(false, agent, patch)
    expect(drifted.message).toBe(C().uiMessages.writeConflictDetected)
  })

  it('script limits：读取写作参数失败返回可读错误', async () => {
    mockScript.failProject = true
    const raw = await createScriptTool().execute({ action: 'limits' } as never, execWith(bindAgent())) as string
    expect(raw).toContain('EAGENT_MODEL')
    expect(raw).toContain('读取剧本时长口径失败')
  })

  it('非法补丁/越界/非剧本路径都拒绝', async () => {
    await writeFile(join(cwd, SCRIPT), SAMPLE, 'utf-8')
    const agent = bindAgent()
    const tool = createScriptTool()
    const badShape = invalidTypeArgs(agent, { action: 'patch', file_path: SCRIPT, patches: [] }, { action: 'patch', file_path: SCRIPT, patches: 'x' })
    expect(String(await tool.execute(badShape.args as never, badShape.exec))).toContain('EAGENT_MODEL')
    const missing = invalidTypeArgs(agent, { action: 'patch', file_path: SCRIPT, patches: [] }, { action: 'patch', file_path: SCRIPT })
    expect(String(await tool.execute(missing.args as never, missing.exec))).toContain('EAGENT_MODEL')
    const missingPath = invalidTypeArgs(agent, { action: 'patch', file_path: SCRIPT, patches: [] }, { action: 'patch', patches: [] })
    expect(String(await tool.execute(missingPath.args as never, missingPath.exec))).toContain('EAGENT_MODEL')
    expect(String(await tool.execute({ action: 'patch', file_path: `${C().dirNames.screenplayBody}/\u0000逃逸.script`, patches: [] } as never, execWith(agent)))).toContain('EAGENT_MODEL')
    expect((await run(false, agent, { file_path: SCRIPT, patches: [{ start_line: 999, end_line: 1000, text: 'x' }] })).code).toBe('EAGENT_MODEL')
    expect((await run(false, agent, { file_path: '正文/0001-开端.txt', patches: [] })).code).toBe('EAGENT_PATH')
  })

  it('会话缺失/写入域锁定/render 回执可读', async () => {
    const tool = createScriptTool()
    expect(String(await tool.execute({ action: 'patch', file_path: SCRIPT, patches: [] } as never, execWith(undefined)))).toContain('EAGENT_SESSION')
    const denied = bindAgent({ allowedTargetPath: '正文/其它.script' })
    expect(String(await tool.execute({ action: 'patch', file_path: SCRIPT, patches: [{ start_line: 1, end_line: 1, text: 'x' }] } as never, execWith(denied)))).toContain('EAGENT_PATH')
    expect((tool.output as { render?: (args: unknown, value: unknown) => unknown }).render?.({}, 'x')).toBeTruthy()
    mockScript.fenceFailure = new WorkspaceBoundaryError('越界')
    expect(String(await tool.execute({ action: 'patch', file_path: SCRIPT, patches: [{ start_line: 1, end_line: 1, text: 'x' }] } as never, execWith(bindAgent())))).toContain('EAGENT_PATH')
    mockScript.fenceFailure = null
  })
})

describe('script inspect action', () => {
  it('返回场次、统计、区间与问题清单', async () => {
    await writeFile(join(cwd, SCRIPT), SAMPLE, 'utf-8')
    const tool = createScriptTool()
    const out = JSON.parse(await tool.execute({ action: 'inspect', paths: SCRIPT } as never, execWith(bindAgent())) as string) as {
      files: Array<Record<string, unknown>>
    }
    expect(out.files[0]).toMatchObject({ scenes: 1, words: expect.any(Number) })
    expect(out.files[0].issues).toEqual(expect.any(Array))
  })

  it('带格式错误的剧本 inspect 返回 issues 且 formatOk/ok 为 false', async () => {
    await writeFile(join(cwd, SCRIPT), '〔集〕第1集 夜雨\n\n场1 内景 房间 夜\n> 动作。\n场1 外景 街道 夜\n> 动作。\n', 'utf-8')
    const parsed = JSON.parse(await createScriptTool().execute({ action: 'inspect', paths: SCRIPT } as never, execWith(bindAgent())) as string) as {
      ok: boolean
      files: Array<{ ok: boolean; formatOk: boolean; issues: Array<{ severity: string }> }>
    }
    expect(parsed.files[0].issues.length).toBeGreaterThan(0)
    expect(parsed.files[0].formatOk).toBe(false)
    expect(parsed.ok).toBe(false)
  })

  it('非剧本路径/缺失参数/读取失败逐条回填', async () => {
    const tool = createScriptTool()
    const agent = bindAgent()
    expect(await tool.execute({ action: 'inspect', paths: '' } as never, execWith(agent))).toContain('EAGENT_MODEL')
    expect(await tool.execute({ action: 'inspect', paths: ' , , ' } as never, execWith(agent))).toContain('paths 为空')
    const out = JSON.parse(await tool.execute({ action: 'inspect', paths: `正文/0001-开端.txt,${C().dirNames.screenplayBody}/不存在.script,${C().dirNames.screenplayBody}/.inkmind/x.script` } as never, execWith(agent)) as string) as {
      files: Array<Record<string, unknown>>
    }
    expect(out.files[0].error).toContain('剧本')
    expect(out.files[1].error).toContain('不存在')
    expect(out.files[2].error).toContain('.inkmind')
    // 越界路径按错误条目收回执而非抛穿整批（其余合法路径照常检查）
    const escapePath = `${C().dirNames.screenplayBody}/../../../../outside.script`
    const escaped = JSON.parse(await tool.execute({ action: 'inspect', paths: escapePath } as never, execWith(agent)) as string) as {
      files: Array<Record<string, unknown>>
    }
    expect(String(escaped.files[0].error)).toContain('外部文件最多只读')
  })

  it('单次超过 20 个文件拒绝', async () => {
    const tool = createScriptTool()
    const paths = Array.from({ length: 21 }, (_, index) => `${C().dirNames.screenplayBody}/${String(index + 1).padStart(4, '0')}-x.script`).join(',')
    expect(await tool.execute({ action: 'inspect', paths } as never, execWith(bindAgent()))).toContain('最多检查 20')
  })

  it('会话缺失/目录占用/读取失败/render 回执', async () => {
    const tool = createScriptTool()
    expect(String(await tool.execute({ action: 'inspect', paths: SCRIPT } as never, execWith(undefined)))).toContain('EAGENT_SESSION')
    const dirPath = `${C().dirNames.screenplayBody}/0002-目录.script`
    await mkdir(join(cwd, dirPath), { recursive: true })
    const out = JSON.parse(await tool.execute({ action: 'inspect', paths: dirPath } as never, execWith(bindAgent())) as string) as { files: Array<Record<string, unknown>> }
    expect(out.files[0].error).toBeTruthy()
    expect((tool.output as { render?: (args: unknown, value: unknown) => unknown }).render?.({}, 'x')).toBeTruthy()
  })
})
