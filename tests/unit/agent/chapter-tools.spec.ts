// 章节事务四动词的宿主工具层契约（main/agent/dsh-tools 的 chapter_* 段）。
//
// 状态机判定本身由 tests/unit/agent/chapter-draft.spec.ts 覆盖，本份只钉工具层：
// 参数形态守卫、未注册身份、写执法链（目标锁定 / .inkmind 黑名单 / 章节命名）、
// 回执载荷形状（逐块回执 + 硬停标记 + 字数区间报告）与 render 包装。
// 权限模型下没有按代理区分的读/写路径范围，文件可达范围恒为会话 cwd 围栏。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { MockInstance } from 'vitest'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'

const { mockWriting, mockFence } = vi.hoisted(() => ({
  mockWriting: { chapterWords: null as string | null },
  mockFence: { failure: null as Error | null },
}))

vi.mock('electron', () => ({
  app: { getPath: vi.fn(() => '/fake/userData'), getAppPath: () => process.cwd() },
  ipcMain: { handle: vi.fn() },
  safeStorage: { isEncryptionAvailable: () => false },
  utilityProcess: { fork: vi.fn() },
  webContents: { getAllWebContents: () => [] },
}))

// 提交时刻的围栏重算只在「草稿建立后路径形态被外部改变」时失败（目录被移走、被同名文件占据、
// 换成链接等），真实文件系统无法稳定构造全部错误族。这里只替换抛错时机，正常路径仍走真实围栏，
// 用例据此钉住工具层把边界错误与非边界 IO 错误分别映射到 EAGENT_PATH / EAGENT_MODEL 的协议。
vi.mock('../../../src/main/fs/path-fence.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/main/fs/path-fence.js')>()
  return {
    ...actual,
    validatePath: (cwd: string, relPath: string) => {
      if (mockFence.failure) throw mockFence.failure
      return actual.validatePath(cwd, relPath)
    },
  }
})

// 章节字数区间读结构化写作参数（writing-params.resolveChapterWordRange）；用例按需覆盖落盘值，
// 缺失/非法（null 或坏形态）一律回退出厂默认区间——「硬约束区恒可用」
vi.mock('../../../src/main/settings/writing-params', () => ({
  resolveChapterWordRange: async () => {
    const matched = /^(\d+)-(\d+)$/.exec(mockWriting.chapterWords ?? '')
    const min = Number(matched?.[1])
    const max = Number(matched?.[2])
    return matched && Number.isSafeInteger(min) && Number.isSafeInteger(max) && min < max
      ? { min, max }
      : { min: 2100, max: 2500 }
  },
  resolveScriptRanges: async () => ({ seconds: { min: 60, max: 120 } }),
  resolveProjectWritingParams: async () => ({}),
  buildProjectWritingParamsToolResult: async () => ({}),
  buildGlobalWritingParamsToolResult: async () => ({}),
}))

import {
  createChapterAbortTool,
  createChapterAppendTool,
  createChapterBeginTool,
  createChapterCommitTool,
  createChapterPatchTool,
  createChapterWriteTool,
  createInspectBodyTool,
  setAgentIdentity,
  type AgentFileCommit,
  type AgentIdentity,
} from '../../../src/main/agent/dsh-tools'
import { commitChapterDraft, discardDraftsForTask } from '../../../src/main/agent/chapter-draft'
import { attachSandboxRuntimeContext, resetSandboxEnforcementForTests } from '../../../src/main/agent/sandbox-enforcement'
import { releaseVersionRepository } from '../../../src/main/agent/version-repository'
import { WorkspaceBoundaryError } from '../../../src/main/fs/path-fence'
import { countWords } from '../../../src/shared/word-count'
import { parseWordRange } from '../../../src/shared/writing-range'
import { C } from '../../../src/shared/app-config'
import { rmWithRetry } from '../../helpers/cleanup'

const NOVEL_ID = 'n-chapter-tools'
const BODY = `${C().dirNames.mainText}/第1章.txt`
const BROKEN = '�'
/** 已落盘的合规正文：1=标题 2=空行 3=首段 4=次段 */
const ASSEMBLED = '第1章 起风\n\n　　第一段。\n　　第二段。\n'

const beginTool = createChapterBeginTool()
const appendTool = createChapterAppendTool()
const commitTool = createChapterCommitTool()
const patchTool = createChapterPatchTool()
const abortTool = createChapterAbortTool()
const writeTool = createChapterWriteTool()

let cwd = ''
let warnSpy: MockInstance

function makeIdentity(overrides: Partial<AgentIdentity> = {}): AgentIdentity {
  return {
    agentId: 'novel-writer',
    cwd,
    agentDir: join(cwd, '.inkmind'),
    scope: { novelId: NOVEL_ID, sessionId: 's1', taskId: 't1', hostSurface: 'novel' },
    allowedTools: ['chapter_begin', 'chapter_append', 'chapter_commit', 'chapter_patch', 'chapter_abort'],
    skillToolsVisible: true,
    ...overrides,
  }
}

function bindAgent(overrides: Partial<AgentIdentity> = {}): Agent {
  // 会话对象也要在场：沙箱档位按会话折叠（ctx.sandboxPolicy.resolve({ session })），
  // 没有 session 的替身会让闸门判成「无约束后端」而放行——那不是被测路径
  const agent = { session: { id: 'sandbox-session-stub' } } as unknown as Agent
  setAgentIdentity(agent, makeIdentity(overrides))
  return agent
}

function execWith(agent: Agent | undefined): ToolRunContext {
  return { agent, signal: new AbortController().signal } as unknown as ToolRunContext
}

async function runBegin(agent: Agent | undefined, params: Record<string, unknown>): Promise<Record<string, unknown>> {
  return JSON.parse(await beginTool.execute(params as never, execWith(agent)) as string)
}
async function runAppend(agent: Agent | undefined, params: Record<string, unknown>): Promise<Record<string, unknown>> {
  return JSON.parse(await appendTool.execute(params as never, execWith(agent)) as string)
}
async function runCommit(agent: Agent | undefined, params: Record<string, unknown>): Promise<Record<string, unknown>> {
  return JSON.parse(await commitTool.execute(params as never, execWith(agent)) as string)
}
async function runAbort(agent: Agent | undefined, params: Record<string, unknown>): Promise<string> {
  return abortTool.execute(params as never, execWith(agent)) as Promise<string>
}
async function runPatch(agent: Agent | undefined, params: Record<string, unknown>): Promise<Record<string, unknown>> {
  return JSON.parse(await patchTool.execute(params as never, execWith(agent)) as string)
}
async function runWrite(agent: Agent | undefined, params: Record<string, unknown>): Promise<Record<string, unknown>> {
  return JSON.parse(await writeTool.execute(params as never, execWith(agent)) as string)
}

/** dsh defineTool 的 SDK 包装器在工具体之前做 schema 校验（缺必填参数直接 ToolArgsError），
 *  体内 typeof 守卫是校验之外的兜底分支。构造「相位翻转」args：校验相位读到合法值，
 *  工具体首个动作是读 exec.agent（getAgentIdentity）——以该读取为界翻转到非法值 */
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

/** begin → draftId（断言成功） */
async function draftId(agent: Agent | undefined): Promise<string> {
  const out = await runBegin(agent, { file_path: BODY })
  return out.draftId as string
}

beforeEach(async () => {
  warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(console, 'log').mockImplementation(() => {})
  mockWriting.chapterWords = null
  mockFence.failure = null
  cwd = await mkdtemp(join(tmpdir(), 'inkmind-chapter-tools-'))
  await mkdir(join(cwd, C().dirNames.mainText), { recursive: true })
})

afterEach(async () => {
  warnSpy.mockRestore()
  vi.restoreAllMocks()
  discardDraftsForTask('t1')
  releaseVersionRepository(cwd, NOVEL_ID)
  await rmWithRetry(cwd)
})

describe('章节事务工具的公共外壳', () => {
  it('output.render 都按 SDK 契约包装为 text 块', () => {
    for (const tool of [writeTool, beginTool, appendTool, commitTool, patchTool, abortTool]) {
      const render = tool.output.render as (args: unknown, value: unknown) => Array<{ type: string; text: string }>
      expect(render({}, '结果')).toEqual([{ type: 'text', text: '结果' }])
    }
  })

  it('未注册身份一律 EAGENT_SESSION（各动词同口径，不泄漏内部错误）', async () => {
    const anonymous = undefined
    expect((await runWrite(anonymous, { file_path: BODY, content: '第1章 起风' })).code).toBe('EAGENT_SESSION')
    expect((await runBegin(anonymous, { file_path: BODY })).code).toBe('EAGENT_SESSION')
    expect((await runAppend(anonymous, { draft_id: 'x', blocks: ['段'] })).code).toBe('EAGENT_SESSION')
    expect((await runCommit(anonymous, { draft_id: 'x' })).code).toBe('EAGENT_SESSION')
    expect((await runPatch(anonymous, { file_path: BODY, patches: [] })).code).toBe('EAGENT_SESSION')
    expect(JSON.parse(await runAbort(anonymous, { draft_id: 'x' })).code).toBe('EAGENT_SESSION')
  })
})

describe('chapter_write', () => {
  it('整章一次写入：返回段落数、平台口径字数与区间核对，磁盘按装配形态落盘', async () => {
    mockWriting.chapterWords = '5-100'
    const out = await runWrite(bindAgent(), { file_path: BODY, content: '第1章 起风\n第一段。\n\n第二段。' })
    expect(out).toMatchObject({ filePath: BODY, blocks: 3, range: { min: 5, max: 100, within: true } })
    expect(out.words).toBe(countWords(await readFile(join(cwd, BODY), 'utf-8')))
    expect(await readFile(join(cwd, BODY), 'utf-8')).toBe('第1章 起风\n\n　　第一段。\n　　第二段。\n')
  })

  it('区间外只给 notes 报告，不阻塞落盘', async () => {
    mockWriting.chapterWords = '5000-6000'
    const out = await runWrite(bindAgent(), { file_path: BODY, content: '第1章 起风\n第一段。' })
    expect(out.words).toEqual(expect.any(Number))
    expect((out.notes as string[])[0]).toContain('5000-6000')
  })

  it('接入宿主写入基线：基线匹配才覆盖，落盘后交回文件变更记账', async () => {
    await writeFile(join(cwd, BODY), ASSEMBLED, 'utf-8')
    const notices: AgentFileCommit[] = []
    const agent = bindAgent({
      getWriteBaseline: async () => ASSEMBLED,
      onFileCommitted: notice => notices.push(notice),
    })
    const out = await runWrite(agent, { file_path: BODY, content: '第1章 新起风\n改写段。' })
    expect(out.code).toBeUndefined()
    expect(notices).toHaveLength(1)
    expect(notices[0]).toMatchObject({ relPath: BODY, filePath: BODY, operation: 'replace' })
    expect(notices[0]?.fileChange.versionId).toEqual(expect.any(String))
    expect(notices[0]?.content).toContain('改写段。')
    expect(await readFile(join(cwd, BODY), 'utf-8')).toBe('第1章 新起风\n\n　　改写段。\n')
  })

  it('基线为 null 且目标已存在：按未观察拒绝，不覆盖磁盘', async () => {
    await writeFile(join(cwd, BODY), ASSEMBLED, 'utf-8')
    const notices: AgentFileCommit[] = []
    const out = await runWrite(bindAgent({
      getWriteBaseline: async () => null,
      onFileCommitted: notice => notices.push(notice),
    }), { file_path: BODY, content: '第1章 新起风\n改写段。' })
    expect(out.code).toBe('EAGENT_MODEL')
    expect(String(out.message)).toContain(C().uiMessages.writeTargetNotObserved)
    expect(notices).toEqual([])
    expect(await readFile(join(cwd, BODY), 'utf-8')).toBe(ASSEMBLED)
  })

  it('基线内容与磁盘不一致：拒绝覆盖（用户编辑不被静默吃掉）', async () => {
    await writeFile(join(cwd, BODY), ASSEMBLED, 'utf-8')
    const notices: AgentFileCommit[] = []
    const out = await runWrite(bindAgent({
      getWriteBaseline: async () => '用户编辑前的旧内容',
      onFileCommitted: notice => notices.push(notice),
    }), { file_path: BODY, content: '第1章 新起风\n改写段。' })
    expect(out.code).toBe('EAGENT_MODEL')
    expect(String(out.message)).toContain(C().uiMessages.writeConflictDetected)
    expect(notices).toEqual([])
    expect(await readFile(join(cwd, BODY), 'utf-8')).toBe(ASSEMBLED)
  })

  it('记账回调失败只留痕：磁盘已落盘，不把成功写入改判为失败', async () => {
    const out = await runWrite(bindAgent({
      onFileCommitted: () => { throw new Error('记账故障') },
    }), { file_path: BODY, content: '第1章 起风\n第一段。' })
    expect(out.code).toBeUndefined()
    expect(await readFile(join(cwd, BODY), 'utf-8')).toBe('第1章 起风\n\n　　第一段。\n')
  })

  it('字符坏点整篇拒收：可读原因 + 磁盘保持原样', async () => {
    await writeFile(join(cwd, BODY), ASSEMBLED, 'utf-8')
    const out = await runWrite(bindAgent(), { file_path: BODY, content: `第1章 新风\n含坏点${BROKEN}的段` })
    expect(out.code).toBe('EAGENT_MODEL')
    expect(String(out.message)).toContain('本次写入未落盘')
    expect(await readFile(join(cwd, BODY), 'utf-8')).toBe(ASSEMBLED)
  })

  it('同文件有在途草稿即拒（先提交或放弃草稿）', async () => {
    const agent = bindAgent()
    await draftId(agent)
    const out = await runWrite(agent, { file_path: BODY, content: '第1章 起风\n第一段。' })
    expect(out.code).toBe('EAGENT_MODEL')
    expect(String(out.message)).toContain('草稿')
  })

  it('参数与路径守卫：缺 content / 非正文路径 / 浮窗目标锁定', async () => {
    const agent = bindAgent()
    // 缺必填参数由 SDK schema 校验前置拒绝（工具体不参与）
    await expect(writeTool.execute({ file_path: BODY } as never, execWith(agent))).rejects.toThrow(/content/)
    expect((await runWrite(agent, { file_path: BODY, content: '   ' })).code).toBe('EAGENT_MODEL')
    expect((await runWrite(agent, { file_path: '卷纲/第1章.md', content: '第1章 起风' })).code).toBe('EAGENT_PATH')
    const locked = bindAgent({ allowedTargetPath: `${C().dirNames.mainText}/第9章.txt` })
    expect((await runWrite(locked, { file_path: BODY, content: '第1章 起风' })).code).toBe('EAGENT_PATH')
  })

  it('file_path 非字符串：SDK 校验之外的兜底守卫（EAGENT_MODEL）', async () => {
    const agent = bindAgent()
    const { args, exec } = invalidTypeArgs(agent, { file_path: BODY, content: '第1章 起风' }, { file_path: 42, content: '第1章 起风' })
    const out = JSON.parse(await writeTool.execute(args as never, exec) as string)
    expect(out.code).toBe('EAGENT_MODEL')
  })

  it('路径围栏越界：转成 EAGENT_PATH 协议文本（不裸抛）', async () => {
    const out = await runWrite(bindAgent(), { file_path: '../越界.txt', content: '第1章 起风' })
    expect(out.code).toBe('EAGENT_PATH')
    expect(String(out.message)).toContain('正文')
  })

  it('落盘期异常（目标被目录占用）：转成 EAGENT_MODEL 协议文本（不裸抛）', async () => {
    await mkdir(join(cwd, BODY), { recursive: true })
    const out = await runWrite(bindAgent(), { file_path: BODY, content: '第1章 起风\n第一段。' })
    expect(out.code).toBe('EAGENT_MODEL')
    expect(String(out.message)).toContain('整章写入失败')
  })
})

describe('chapter_begin', () => {
  it('受理后返回 draftId 与归一后的正文路径', async () => {
    const out = await runBegin(bindAgent(), { file_path: BODY })
    expect(out).toMatchObject({ draftId: expect.any(String), filePath: BODY })
  })

  it('异任务在途草稿冲突：begin 显式拒绝（EAGENT_MODEL），原任务草稿不受影响', async () => {
    const owner = bindAgent()
    const id = await draftId(owner)
    await runAppend(owner, { draft_id: id, blocks: ['第1章 起', '段。'] })
    const intruder = bindAgent({ scope: { novelId: NOVEL_ID, sessionId: 's2', taskId: 't-other', hostSurface: 'novel' } })
    const out = await runBegin(intruder, { file_path: BODY })
    expect(out.code).toBe('EAGENT_MODEL')
    expect(out.message).toBe(C().uiMessages.chapterDraftBeginBusy)
    // 草稿内容只在内存：拒绝覆盖后 owner 照常提交，段落完整落盘
    const committed = await runCommit(owner, { draft_id: id })
    expect(committed.filePath).toBe(BODY)
    await expect(readFile(join(cwd, BODY), 'utf-8')).resolves.toContain('段。')
  })

  it('非正文路径与非 .txt 扩展名一律 EAGENT_PATH', async () => {
    const agent = bindAgent()
    expect((await runBegin(agent, { file_path: '卷纲/第1章.md' })).code).toBe('EAGENT_PATH')
    expect((await runBegin(agent, { file_path: `${C().dirNames.mainText}/第1章.md` })).code).toBe('EAGENT_PATH')
  })

  it('写执法链：浮窗目标锁定指向别的文件时 begin 即拒（不建草稿）', async () => {
    // 权限模型下没有按代理区分的写范围，写执法链只剩四步：格式专用车道 → 目标锁定 →
    // .inkmind 黑名单 → 文件锁。目标锁定这一步在此钉住（浮窗会话只允许写当前打开的文件）
    const agent = bindAgent({ allowedTargetPath: `${C().dirNames.mainText}/第9章.txt` })
    const out = await runBegin(agent, { file_path: BODY })
    expect(out.code).toBe('EAGENT_PATH')
    // 草稿未建：被拒后不留半截状态
    expect((await runCommit(bindAgent(), { draft_id: '查无此草稿' })).message).toBe(C().uiMessages.chapterDraftNotFound)
  })

  it('越界路径转成模型可见的协议文本（裸 throw 会让模型只看到栈）', async () => {
    const out = await runBegin(bindAgent(), { file_path: `${C().dirNames.mainText}/../../.inkmind/配置.json` })
    expect(out.code).toBe('EAGENT_PATH')
    expect(String(out.message)).toContain('正文/')
  })

  it('执法链读盘故障（.inkmind 被文件占用）转成 EAGENT_MODEL，不裸 throw', async () => {
    // .inkmind 被普通文件占位 → 章节状态读取报 ENOTDIR；这类非围栏异常同样要转协议文本，
    // 否则模型只看到栈、不知道是环境故障还是自己写错了路径
    await writeFile(join(cwd, '.inkmind'), '占位', 'utf-8')
    const out = await runBegin(bindAgent(), { file_path: BODY })
    expect(out.code).toBe('EAGENT_MODEL')
    expect(String(out.message)).toContain('开始章节草稿失败')
  })

  it('file_path 非字符串 → EAGENT_MODEL（SDK 校验之外的兜底守卫）', async () => {
    const { args, exec } = invalidTypeArgs(bindAgent(), { file_path: BODY }, { file_path: 42 })
    expect(JSON.parse(await beginTool.execute(args as never, exec) as string).code).toBe('EAGENT_MODEL')
  })
})

describe('chapter_append', () => {
  it('受理后回执带 accepted/rejected/receipts/totalBlocks/hardStopped 五项', async () => {
    const agent = bindAgent()
    const id = await draftId(agent)
    const out = await runAppend(agent, { draft_id: id, blocks: ['第1章 起', '段一。', `坏${BROKEN}段。`] })
    expect(out).toMatchObject({ accepted: 2, rejected: 1, hardStopped: false, totalBlocks: 2 })
    expect(Array.isArray(out.receipts)).toBe(true)
  })

  it('连续拒收达上限即带 hardStopped 标记与硬停提示', async () => {
    const agent = bindAgent()
    const id = await draftId(agent)
    await runAppend(agent, { draft_id: id, blocks: ['第1章 起'] })
    let out = await runAppend(agent, { draft_id: id, blocks: [BROKEN] })
    for (let i = 0; i < C().chapterDraft.maxConsecutiveRejections - 1; i++) {
      out = await runAppend(agent, { draft_id: id, blocks: [BROKEN] })
    }
    expect(out.hardStopped).toBe(true)
    expect(String((out.notes as string[])[0])).toContain(String(C().chapterDraft.maxConsecutiveRejections))
  })

  it('draft_id 空白 → EAGENT_MODEL；blocks 非数组 → 中文原因', async () => {
    const agent = bindAgent()
    expect((await runAppend(agent, { draft_id: '   ', blocks: ['段'] })).code).toBe('EAGENT_MODEL')
    const { args, exec } = invalidTypeArgs(agent, { draft_id: 'x', blocks: ['段'] }, { draft_id: 'x', blocks: '段' })
    expect(JSON.parse(await appendTool.execute(args as never, exec) as string).message).toContain('blocks')
  })

  it('草稿不存在 → EAGENT_MODEL 带查无此草稿原因', async () => {
    const out = await runAppend(bindAgent(), { draft_id: '查无此草稿', blocks: ['段。'] })
    expect(out.code).toBe('EAGENT_MODEL')
    expect(out.message).toBe(C().uiMessages.chapterDraftNotFound)
  })
})

describe('chapter_commit', () => {
  it('提交成功后回执带 filePath/words/range/行级统计；区间未达标附 notes', async () => {
    mockWriting.chapterWords = '5000-6000'
    const agent = bindAgent()
    const id = await draftId(agent)
    await runAppend(agent, { draft_id: id, blocks: ['第1章 起', '短短一段。'] })
    const out = await runCommit(agent, { draft_id: id })
    // words 是装配后正文的字数（平台口径：标题行 + 段落，标点计入、空白不计）
    expect(out).toMatchObject({ filePath: BODY, words: 9, range: { min: 5000, max: 6000, within: false } })
    expect(String((out.notes as string[])[0])).toContain('5000')
    // 区间不达标不阻塞：正文已落盘
    await expect(readFile(join(cwd, BODY), 'utf-8')).resolves.toContain('短短一段')
  })

  it('提交成功后交回文件变更记账（章节事务与直写车道同一出口）', async () => {
    const notices: AgentFileCommit[] = []
    const agent = bindAgent({ onFileCommitted: notice => notices.push(notice) })
    const id = await draftId(agent)
    await runAppend(agent, { draft_id: id, blocks: ['第1章 起', '段落。'] })
    const out = await runCommit(agent, { draft_id: id })
    expect(out.code).toBeUndefined()
    expect(notices).toHaveLength(1)
    expect(notices[0]).toMatchObject({ relPath: BODY, filePath: BODY, operation: 'create' })
    expect(notices[0]?.fileChange.versionId).toEqual(expect.any(String))
    expect(notices[0]?.content).toContain('段落。')
  })

  it('字数区间落盘非法（形态非两段 / 非整数 / 下限≥上限 / 段缺失）→ 回退出厂默认区间并照常核对', async () => {
    const fallback = parseWordRange(C().writing.defaultChapterWords)
    expect(fallback, '出厂默认区间自身必须可解析').not.toBeNull()
    const agent = bindAgent()
    for (const raw of ['5000', '5000-6000-7000', 'a-b', '6000-5000', '-5-6000', '1.5-6', null]) {
      mockWriting.chapterWords = raw
      const id = await draftId(agent)
      await runAppend(agent, { draft_id: id, blocks: ['第1章 起', '段落。'] })
      const out = await runCommit(agent, { draft_id: id })
      expect(out.range, String(raw)).toMatchObject({ min: fallback!.min, max: fallback!.max, within: false })
      // 低于默认区间照常给 notes 报告，但不阻塞落盘
      expect((out.notes as string[])[0], String(raw)).toContain(String(fallback!.min))
    }
  })

  it('提交车道同样过写执法链：目标锁定指向别的文件即拒绝（草稿不受影响）', async () => {
    const agent = bindAgent()
    const id = await draftId(agent)
    await runAppend(agent, { draft_id: id, blocks: ['第1章 起', '段落。'] })
    const denied = bindAgent({ allowedTargetPath: `${C().dirNames.mainText}/第9章.txt` })
    const out = await runCommit(denied, { draft_id: id })
    expect(out.code).toBe('EAGENT_PATH')
    // 错误 details 回报真实工具名：模型据此定位是章节提交车道被拒，而不是普通写入
    expect(out.details).toMatchObject({ tool: 'chapter_commit' })
    // 草稿仍在表内：权限问题不该毁掉已写好的段落，换授权后可继续提交
    expect((await runCommit(agent, { draft_id: id })).filePath).toBe(BODY)
  })

  it('草稿不存在与空草稿各自给中文原因', async () => {
    const agent = bindAgent()
    expect((await runCommit(agent, { draft_id: '查无此草稿' })).message).toBe(C().uiMessages.chapterDraftNotFound)
    expect((await runCommit(agent, { draft_id: '   ' })).code).toBe('EAGENT_MODEL')
    const { args, exec } = invalidTypeArgs(agent, { draft_id: 'x' }, { draft_id: 42 })
    expect(JSON.parse(await commitTool.execute(args as never, exec) as string).code).toBe('EAGENT_MODEL')
    const empty = await draftId(agent)
    expect((await runCommit(agent, { draft_id: empty })).message).toBe(C().uiMessages.chapterDraftEmpty)
  })

  it('允许提交残章：被拒段落不出现，其余段落完整落盘', async () => {
    const agent = bindAgent()
    const id = await draftId(agent)
    await runAppend(agent, { draft_id: id, blocks: ['第1章 起', '好段。', `坏${BROKEN}段。`, '另一好段。'] })
    expect((await runCommit(agent, { draft_id: id })).filePath).toBe(BODY)
    const disk = await readFile(join(cwd, BODY), 'utf-8')
    expect(disk).toContain('好段。')
    expect(disk).toContain('另一好段。')
    expect(disk).not.toContain(BROKEN)
  })

  it('已有正文的章节：提交覆盖并留下可回滚版本节点', async () => {
    await writeFile(join(cwd, BODY), '旧稿\n', 'utf-8')
    const agent = bindAgent()
    const id = await draftId(agent)
    await runAppend(agent, { draft_id: id, blocks: ['第1章 新稿', '新段落。'] })
    const out = await runCommit(agent, { draft_id: id })
    expect(out.filePath).toBe(BODY)
    expect(Number(out.addedLines)).toBeGreaterThan(0)
    expect(Number(out.removedLines)).toBeGreaterThan(0)
    await expect(readFile(join(cwd, BODY), 'utf-8')).resolves.toContain('新段落。')
  })
})

describe('chapter_patch', () => {
  const patches = (line: number, text: string) => [{ start_line: line, end_line: line, text }]

  beforeEach(async () => {
    await writeFile(join(cwd, BODY), ASSEMBLED, 'utf-8')
  })

  it('受理后返回路径、补丁条数、字数与增删行数，磁盘只改命中的那一段', async () => {
    const out = await runPatch(bindAgent(), { file_path: BODY, patches: patches(4, '第二段改写。') })
    expect(out).toMatchObject({ filePath: BODY, patched: 1, words: expect.any(Number) })
    expect(await readFile(join(cwd, BODY), 'utf-8')).toBe('第1章 起风\n\n　　第一段。\n　　第二段改写。\n')
  })

  it('patch 走观察台账基线：inspect_body 读取登记基线，未观察或外部改动后拒绝', async () => {
    const observed: Record<string, string> = {}
    const agent = bindAgent({
      getWriteBaseline: async relPath => observed[relPath] ?? null,
      onRead: ({ relPath, content }) => { observed[relPath] = content },
    })
    const patch = { file_path: BODY, patches: patches(4, '第二段改写。') }
    const unobserved = await runPatch(agent, patch)
    expect(unobserved.code).toBe('EAGENT_MODEL')
    expect(unobserved.message).toBe(C().uiMessages.writeTargetNotObserved)

    await createInspectBodyTool().execute({ paths: BODY, mode: 'format' } as never, execWith(agent))
    expect(observed[BODY]).toBe(ASSEMBLED)
    const matched = await runPatch(agent, patch)
    expect(matched.patched).toBe(1)

    await writeFile(join(cwd, BODY), `${ASSEMBLED}外部改动。\n`, 'utf-8')
    const drifted = await runPatch(agent, patch)
    expect(drifted.code).toBe('EAGENT_MODEL')
    expect(drifted.message).toBe(C().uiMessages.writeConflictDetected)
  })

  it('修补成功后交回文件变更记账（与直写车道同一出口）', async () => {
    const notices: AgentFileCommit[] = []
    const out = await runPatch(bindAgent({ onFileCommitted: notice => notices.push(notice) }), {
      file_path: BODY,
      patches: patches(4, '第二段改写。'),
    })
    expect(out.code).toBeUndefined()
    expect(notices).toHaveLength(1)
    expect(notices[0]).toMatchObject({ relPath: BODY, filePath: BODY, operation: 'replace' })
    expect(notices[0]?.fileChange.versionId).toEqual(expect.any(String))
    expect(notices[0]?.content).toContain('第二段改写。')
  })

  it('非正文路径按 EAGENT_PATH 拒绝（与 chapter_write / chapter_begin 同一协议）', async () => {
    const out = await runPatch(bindAgent(), { file_path: '卷纲/第1章.md', patches: patches(3, '改写。') })
    expect(out.code).toBe('EAGENT_PATH')
  })

  it('同路径有未提交草稿即拒：让模型先提交或放弃草稿', async () => {
    const agent = bindAgent()
    await runBegin(agent, { file_path: BODY })
    const out = await runPatch(agent, { file_path: BODY, patches: patches(3, '越权改写。') })
    expect(out.message).toBe(C().uiMessages.chapterPatchDraftInFlight)
    expect(await readFile(join(cwd, BODY), 'utf-8')).toBe(ASSEMBLED)
  })

  it('入参形态守卫：patches 非数组、条目缺行号或 text 各自给中文原因', async () => {
    const agent = bindAgent()
    expect((await runPatch(agent, { file_path: BODY, patches: [{ text: 'x' }] })).message).toContain('缺 start_line / end_line')
    expect((await runPatch(agent, { file_path: BODY, patches: [{ start_line: 3, end_line: 3 }] })).message).toContain('缺 text')
    // 数组元素为 null / 标量：先判普通对象，不得抛裸 TypeError（相位翻转绕过 schema 校验）
    const nullItem = invalidTypeArgs(agent, { file_path: BODY, patches: patches(3, 'x') }, { file_path: BODY, patches: [null] })
    expect(JSON.parse(await patchTool.execute(nullItem.args as never, nullItem.exec) as string).message).toContain('必须是对象')
    const scalarItem = invalidTypeArgs(agent, { file_path: BODY, patches: patches(3, 'x') }, { file_path: BODY, patches: ['x'] })
    expect(JSON.parse(await patchTool.execute(scalarItem.args as never, scalarItem.exec) as string).message).toContain('必须是对象')
    // 必填项由 SDK schema 拦下，形态守卫只在绕过校验后生效（相位翻转 args）
    const badPath = invalidTypeArgs(agent, { file_path: BODY, patches: patches(3, 'x') }, { file_path: 42, patches: patches(3, 'x') })
    expect(JSON.parse(await patchTool.execute(badPath.args as never, badPath.exec) as string).message).toBe('缺少 file_path 参数')
    const badPatches = invalidTypeArgs(agent, { file_path: BODY, patches: patches(3, 'x') }, { file_path: BODY, patches: '不是数组' })
    expect(JSON.parse(await patchTool.execute(badPatches.args as never, badPatches.exec) as string).message).toBe('patches 必须是补丁数组')
  })

  it('写执法链同款：配置目录黑名单与工作空间越界都在落盘前被拒', async () => {
    const agent = bindAgent()
    // 执法链顺序与 begin 同款：.inkmind 黑名单先于正文路径判定，故给 EAGENT_PERM
    const config = await runPatch(agent, { file_path: `.inkmind/${C().dirNames.mainText}.txt`, patches: patches(3, 'x') })
    expect(config.code).toBe('EAGENT_PERM')
    expect(config.message).toContain('配置目录不可写入')
    const escaped = await runPatch(agent, { file_path: `${C().dirNames.mainText}/../../逃逸.txt`, patches: patches(3, 'x') })
    expect(escaped.code).toBe('EAGENT_PATH')
    expect(escaped.message).toContain(C().dirNames.mainText)
  })

  it('浮窗锁定会话只认被锁定的那个文件', async () => {
    const other = `${C().dirNames.mainText}/第2章.txt`
    await writeFile(join(cwd, other), ASSEMBLED, 'utf-8')
    const agent = bindAgent({ allowedTargetPath: other })
    const denied = await runPatch(agent, { file_path: BODY, patches: patches(3, 'x') })
    expect(denied.code).toBe('EAGENT_PATH')
    expect(denied.message).toContain('只能写入指定文件')
    expect((await runPatch(agent, { file_path: other, patches: patches(4, '第二段改写。') })).patched).toBe(1)
  })

  it('区间非法与文本坏点：拒绝原因原样透给模型（磁盘零改动）', async () => {
    const agent = bindAgent()
    expect((await runPatch(agent, { file_path: BODY, patches: patches(1, '换标题') })).message).toBe(C().uiMessages.chapterPatchNoParagraph)
    expect((await runPatch(agent, { file_path: BODY, patches: patches(3, `坏点${BROKEN}`) })).message).toContain('本次修补未落盘')
    expect(await readFile(join(cwd, BODY), 'utf-8')).toBe(ASSEMBLED)
  })

  it('读盘基础设施故障（非围栏错误）：转成 EAGENT_MODEL，不裸 throw 给模型', async () => {
    // 正文路径上放同名目录：围栏放行（路径合法），读取瞬间抛 EISDIR。
    // 这类故障不是模型写错路径，裸 throw 只会让模型看到栈、并反复重试同一个坏目标
    const dirBody = `${C().dirNames.mainText}/0099-目录.txt`
    await mkdir(join(cwd, dirBody), { recursive: true })
    const out = await runPatch(bindAgent(), { file_path: dirBody, patches: patches(3, '改写。') })
    expect(out.code).toBe('EAGENT_MODEL')
    expect(out.message).toContain('修补章节失败')
  })
})

describe('chapter_abort', () => {
  it('放弃草稿返回中文回执，磁盘文件保持原样', async () => {
    await writeFile(join(cwd, BODY), '旧稿\n', 'utf-8')
    const agent = bindAgent()
    const id = await draftId(agent)
    await runAppend(agent, { draft_id: id, blocks: ['第1章 起', '段落。'] })
    expect(await runAbort(agent, { draft_id: id })).toContain('磁盘文件保持原样')
    expect(await readFile(join(cwd, BODY), 'utf-8')).toBe('旧稿\n')
  })

  it('draft_id 空白 → EAGENT_MODEL；非字符串 → EAGENT_MODEL', async () => {
    const agent = bindAgent()
    expect(JSON.parse(await runAbort(agent, { draft_id: '' })).code).toBe('EAGENT_MODEL')
    const { args, exec } = invalidTypeArgs(agent, { draft_id: 'x' }, { draft_id: 42 })
    expect(JSON.parse(await abortTool.execute(args as never, exec) as string).code).toBe('EAGENT_MODEL')
  })

  it('未知草稿 id 与归属不符都拒绝且分流（不存在=参数错、归属不符=权限错，与 commit/patch 同口径）', async () => {
    // 未知 id：abort 不再幂等回成功——静默成功会让模型误以为已清理现场；码与文案按「不存在」裁决
    const unknown = JSON.parse(await runAbort(bindAgent(), { draft_id: '查无此草稿' }))
    expect(unknown.code).toBe('EAGENT_MODEL')
    expect(unknown.message).toBe(C().uiMessages.chapterDraftNotFound)

    // 归属不符：draftId 经子会话卡片流转，拿别人的草稿 abort 是静默数据丢失
    const owner = bindAgent()
    const id = await draftId(owner)
    await runAppend(owner, { draft_id: id, blocks: ['第1章 起'] })
    const intruder = bindAgent({ scope: { novelId: NOVEL_ID, sessionId: 's1', taskId: 't-other', hostSurface: 'novel' } })
    const denied = JSON.parse(await runAbort(intruder, { draft_id: id }))
    expect(denied.code).toBe('EAGENT_PERM')
    expect(denied.message).toBe(C().uiMessages.chapterDraftNotOwned)
    // 归属正确的一方仍能收口
    expect(await runAbort(owner, { draft_id: id })).toContain('磁盘文件保持原样')
  })

  it('提交在途时放弃被拒并给出专属原因（放弃撤回不了已在写的磁盘变更）', async () => {
    const agent = bindAgent()
    const id = await draftId(agent)
    await runAppend(agent, { draft_id: id, blocks: ['第1章 起', '段落。'] })
    const inFlight = commitChapterDraft(id, {
      agentId: 'novel-writer',
      taskId: 't1',
      owner: { novelId: NOVEL_ID, cwd, ownerTaskId: 't1' },
    })
    const denied = JSON.parse(await runAbort(agent, { draft_id: id }))
    expect(denied.code).toBe('EAGENT_MODEL')
    expect(denied.message).toBe(C().uiMessages.chapterDraftCommitting)
    expect((await inFlight).ok).toBe(true)
    await expect(readFile(join(cwd, BODY), 'utf-8')).resolves.toContain('段落。')
  })
})

describe('chapter_commit 落盘期异常收口', () => {
  // 落盘期异常（EACCES / 磁盘满 / 完整性闸门）的两条收口分支在
  // tests/unit/agent/chapter-tools-commit-errors.spec.ts（该文件把 version-repository 桩成抛错面：
  // 真实仓库只在真实故障时才抛这两种错，构造磁盘级故障不是单测该做的事）
  it('提交成功后草稿销毁（二次提交收到「草稿不存在」而非静默成功）', async () => {
    const agent = bindAgent()
    const id = await draftId(agent)
    await runAppend(agent, { draft_id: id, blocks: ['第1章 起', '段落。'] })
    const committed = await runCommit(agent, { draft_id: id })
    expect(committed.filePath).toBe(BODY)
    const again = await runCommit(agent, { draft_id: id })
    expect(again.code).toBe('EAGENT_MODEL')
    expect(again.message).toContain('草稿')
  })

  it('提交时目标越出工作空间边界 → EAGENT_PATH（边界错误走路径拒绝协议）', async () => {
    const agent = bindAgent()
    const id = await draftId(agent)
    await runAppend(agent, { draft_id: id, blocks: ['第1章 起'] })
    mockFence.failure = new WorkspaceBoundaryError(BODY)
    try {
      const out = await runCommit(agent, { draft_id: id })
      expect(out.code).toBe('EAGENT_PATH')
      expect(out.message).toContain('外部文件最多只读')
    } finally {
      mockFence.failure = null
    }
  })

  it('提交时围栏抛出非边界 IO 错误 → EAGENT_MODEL（如实带原因，不误报越界）', async () => {
    const agent = bindAgent()
    const id = await draftId(agent)
    await runAppend(agent, { draft_id: id, blocks: ['第1章 起'] })
    mockFence.failure = new Error('ENOTDIR: 正文 不是目录')
    try {
      const out = await runCommit(agent, { draft_id: id })
      expect(out.code).toBe('EAGENT_MODEL')
      expect(out.message).toContain('提交章节失败')
      expect(out.message).toContain('ENOTDIR')
    } finally {
      mockFence.failure = null
    }
  })
})

// ============================================================
// 权限模式的沙箱轴：章节事务族必须与官方 write/edit 同一把尺
//
// 真实缺口：沙箱闸门最初只落在官方 fs 提供方（write/edit），而正文的常规车道是
// chapter_write / chapter_begin / chapter_commit / chapter_patch——它们各走自己的落盘通道。
// 无人值守会话（工作流/CLI/外部 MCP）审批轴整段豁免，只靠沙箱轴兜底：
// 闸门不覆盖这里，「仅可查看」就挡不住正文。
// ============================================================
describe('沙箱档位对章节事务族与出图的执法', () => {
  afterEach(() => resetSandboxEnforcementForTests())

  /** 装上「仅可查看」档位（模拟运行时 dsh-sandbox-policy 的会话投影） */
  function installSandboxMode(mode: 'read-only' | 'workspace-write' | 'danger-full-access'): void {
    attachSandboxRuntimeContext({ get: name => (name === 'sandboxPolicy' ? { resolve: () => ({ mode }) } : undefined) })
  }

  it.each(['chapter_write', 'chapter_begin', 'chapter_patch'] as const)('%s 在仅可查看下被拒（EAGENT_PERM + 可执行原因）', async tool => {
    installSandboxMode('read-only')
    const agent = bindAgent({ allowedTools: ['chapter_write', 'chapter_begin', 'chapter_patch'] })
    const run = tool === 'chapter_write' ? runWrite : tool === 'chapter_begin' ? runBegin : runPatch
    const params = tool === 'chapter_write'
      ? { file_path: BODY, content: '第1章 起\n第一段。' }
      : tool === 'chapter_begin'
        ? { file_path: BODY, title: '起风' }
        : { file_path: BODY, patches: [{ start_line: 3, end_line: 3, text: '改写' }] }
    const out = await run(agent, params)
    expect(out.code).toBe('EAGENT_PERM')
    expect(String(out.message)).toContain('仅可查看')
    // 连草稿都不该开：begin 不得回 draftId
    expect(out.draftId).toBeUndefined()
    // 磁盘一字不动
    await expect(readFile(join(cwd, BODY), 'utf-8')).rejects.toThrow()
  })

  it('chapter_commit 在仅可查看下被拒（草稿已建也不落盘）', async () => {
    const agent = bindAgent({ allowedTools: ['chapter_begin', 'chapter_append', 'chapter_commit'] })
    // 起草时档位正常：草稿照常建立
    installSandboxMode('danger-full-access')
    const id = await draftId(agent)
    await runAppend(agent, { draft_id: id, blocks: ['第1章 起'] })
    // 提交前切到仅可查看
    installSandboxMode('read-only')
    const out = await runCommit(agent, { draft_id: id })
    expect(out.code).toBe('EAGENT_PERM')
    expect(String(out.message)).toContain('仅可查看')
    await expect(readFile(join(cwd, BODY), 'utf-8')).rejects.toThrow()
  })

  it('工作区内修改 / 完全权限下章节事务照常放行（档位是唯一差异）', async () => {
    const agent = bindAgent({ allowedTools: ['chapter_write'] })
    for (const mode of ['workspace-write', 'danger-full-access'] as const) {
      installSandboxMode(mode)
      const out = await runWrite(agent, { file_path: BODY, content: '第1章 起\n第一段。' })
      expect(out.code).toBeUndefined()
      expect(String(await readFile(join(cwd, BODY), 'utf-8'))).toContain('第1章 起')
    }
  })

  it('策略服务未装配时按不限制放行（无约束后端不声称约束）', async () => {
    resetSandboxEnforcementForTests()
    const agent = bindAgent({ allowedTools: ['chapter_write'] })
    const out = await runWrite(agent, { file_path: BODY, content: '第1章 起\n第一段。' })
    expect(out.code).toBeUndefined()
  })
})
