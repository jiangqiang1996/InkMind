// inspect_body 工具契约（main/agent/dsh-tools 的 inspect_body 段）
//
// 三条承重面：
//   1. 参数守卫——paths / mode / 批量上限，非法输入给模型可执行的中文原因
//   2. 读范围执法——与 read / count_words 同款（cwd 围栏 + .inkmind 黑名单 + 本轮 grant）
//   3. 两模式求值——格式 / AI 味（词库不可用按不可用放行），逐文件一段结论
// 逐文件失败（读不到 / 超大）只在该文件上给 error，其余文件照常体检，不整次掀翻。
//
// 字数模式已删除（与 count_words 重复且喂不同文本导致数字对不上编辑器状态栏），
// 字数统计与区间核对统一走 count_words；本文件另有一条用例把两者的口径钉在一起。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdir, mkdtemp, symlink, writeFile } from 'node:fs/promises'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'

vi.mock('electron', () => ({
  app: { getPath: vi.fn(() => '/fake/userData'), getAppPath: () => process.cwd() },
  ipcMain: { handle: vi.fn() },
  safeStorage: { isEncryptionAvailable: () => false },
  utilityProcess: { fork: vi.fn() },
  webContents: { getAllWebContents: () => [] },
}))

// 词库与繁简字表的取数面（真实实现见 tests/unit/main/skills/body-inspect-context.spec.ts）：
// 本文件把「AI 味体检用哪份词库 / 字表」做成可编程输入，其余判定逻辑走真实实现
const { mockResolveFlavorLexicons, mockTraditionalCharSet } = vi.hoisted(() => ({
  mockResolveFlavorLexicons: vi.fn(),
  mockTraditionalCharSet: vi.fn(),
}))

vi.mock('../../../src/main/skills/body-inspect-context', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/main/skills/body-inspect-context')>()
  return {
    ...actual,
    resolveFlavorLexicons: mockResolveFlavorLexicons,
    traditionalCharSet: mockTraditionalCharSet,
  }
})

const novelPathMock = vi.hoisted(() => ({ reject: false }))
vi.mock('../../../src/main/agent/novel-path', async importOriginal => {
  const actual = await importOriginal<typeof import('../../../src/main/agent/novel-path')>()
  return {
    ...actual,
    resolveNovelTarget: async (...args: Parameters<typeof actual.resolveNovelTarget>) => {
      if (novelPathMock.reject) throw new Error('novel path lookup failed')
      return actual.resolveNovelTarget(...args)
    },
  }
})

import { createCountWordsTool, createInspectBodyTool, setAgentIdentity, type AgentIdentity } from '../../../src/main/agent/dsh-tools'
import { countWords } from '../../../src/shared/word-count'
import { C } from '../../../src/shared/app-config'
import { parseWordRange } from '../../../src/shared/writing-range'
import { INKMIND_DIR } from '../../../src/shared/protocol'
import { rmWithRetry } from '../../helpers/cleanup'

const tool = createInspectBodyTool()
const countTool = createCountWordsTool()

const NOVEL_ID = 'novel-inspect-body'
const BODY = `${C().dirNames.mainText}/0001-开端.txt`
const OTHER = `${C().dirNames.mainText}/0002-承接.txt`
const CLEAN_OTHER = '第2章 承接\n\n　　他把杯子推到桌子对面。杯底磕出一声闷响。\n'
/** 合规正文：标题行 / 唯一空行 / 逐段两个全角空格 */
const CLEAN = '第1章 开端\n\n　　他把杯子推到桌子对面。杯底磕出一声闷响。\n'
/** 含多余空行的正文（格式判定看得到硬性问题） */
const MESSY = '第1章 开端\n\n　　第一段。\n\n　　第二段。\n'

let cwd = ''

function bindAgent(overrides: Partial<AgentIdentity> = {}): Agent {
  const agent = {} as Agent
  setAgentIdentity(agent, {
    agentId: 'novel-writer',
    cwd,
    agentDir: join(cwd, INKMIND_DIR),
    scope: { novelId: NOVEL_ID, sessionId: 's1', taskId: 't1', hostSurface: 'novel' },
    allowedTools: ['inspect_body', 'count_words'],
    ...overrides,
  })
  return agent
}

function exec(agent: Agent | undefined): ToolRunContext {
  return { agent, signal: new AbortController().signal } as unknown as ToolRunContext
}

async function run(args: Record<string, unknown>, agent: Agent = bindAgent()): Promise<Record<string, unknown>> {
  return JSON.parse(await tool.execute(args as never, exec(agent)) as string) as Record<string, unknown>
}

async function runCount(args: Record<string, unknown>): Promise<Record<string, unknown>> {
  return JSON.parse(await countTool.execute(args as never, exec(bindAgent())) as string) as Record<string, unknown>
}

/** 体检结果里的单文件条目 */
interface FileEntry { path: string; inspection: { blockers?: unknown[]; flavor?: { hits: number; threshold: number } } | null; error?: string }

beforeEach(async () => {
  vi.spyOn(console, 'log').mockImplementation(() => {})
  cwd = await mkdtemp(join(tmpdir(), 'inkmind-inspect-body-'))
  await mkdir(join(cwd, C().dirNames.mainText), { recursive: true })
  await mkdir(join(cwd, INKMIND_DIR), { recursive: true })
  await writeFile(join(cwd, BODY), CLEAN, 'utf-8')
  mockTraditionalCharSet.mockResolvedValue(new Set<string>())
  mockResolveFlavorLexicons.mockResolvedValue(new Map())
})

afterEach(async () => {
  vi.restoreAllMocks()
  await rmWithRetry(cwd)
})

describe('全局会话的小说归属解析失败降级（不阻断体检/字数统计）', () => {
  it('inspect_body 与 count_words：解析小说归属抛错时按当前 cwd 继续', async () => {
    const globalAgent = bindAgent({
      scope: { novelId: C().globalAssistant.sessionId, sessionId: 's1', taskId: 't1', hostSurface: 'list' },
    })
    novelPathMock.reject = true
    try {
      const inspected = await run({ paths: BODY, mode: 'format' }, globalAgent) as { files: Array<{ path: string }> }
      expect(inspected.files[0].path).toBe(BODY)
      const counted = JSON.parse(await countTool.execute({ path: BODY } as never, exec(globalAgent)) as string) as {
        files: Array<{ path: string; words: number }>
      }
      expect(counted.files[0].path).toBe(BODY)
      expect(counted.files[0].words).toBeGreaterThan(0)
    } finally {
      novelPathMock.reject = false
    }
  })
})

describe('参数守卫', () => {
  it('未注册身份按 EAGENT_SESSION 拒绝（不泄漏内部错误）', async () => {
    const raw = await tool.execute({ paths: BODY, mode: 'format' } as never, exec(undefined))
    expect(JSON.parse(raw as string).code).toBe('EAGENT_SESSION')
  })

  it('缺 paths / paths 只有分隔符：给出可执行原因', async () => {
    // paths 已声明 required，SDK 在 execute 前做 JSON Schema 校验并抛 ToolArgsError；
    // 空白串与只有分隔符两种形态由工具自身守卫给出可读原因
    await expect(tool.execute({ mode: 'format' } as never, exec(bindAgent()))).rejects.toThrow(/paths/)
    expect((await run({ paths: '   ', mode: 'format' })).message).toContain('缺少 paths')
    expect((await run({ paths: ',,', mode: 'format' })).message).toContain('paths 没有有效条目')
  })

  it('mode 只能是 format / flavor；words 模式已删除并指向 count_words', async () => {
    const bad = await run({ paths: BODY, mode: 'summary' })
    expect(bad.code).toBe('EAGENT_MODEL')
    expect(bad.message).toContain('format / flavor')

    // 字数模式不再被接受，模型若按旧记忆调用会得到明确改道而不是静默按 format 求值
    const words = await run({ paths: BODY, mode: 'words' })
    expect(words.code).toBe('EAGENT_MODEL')
    expect(words.message).toContain('count_words')
  })

  it('单次体检文件数超上限：整次拒收并告知上限与当前数（让模型分批）', async () => {
    const many = Array.from({ length: C().bodyInspect.inspectMaxFiles + 1 }, (_, i) => `正文/第${i}章.txt`).join(',')
    const out = await run({ paths: many, mode: 'format' })
    expect(out.code).toBe('EAGENT_MODEL')
    expect(out.message).toContain(String(C().bodyInspect.inspectMaxFiles))
  })

  it('output.render 把结果文本原样交给模型侧渲染（工具输出契约）', () => {
    expect(tool.output.render({ paths: BODY }, '{"mode":"format"}')).toEqual([{ type: 'text', text: '{"mode":"format"}' }])
  })
})

describe('读范围执法（与 read 同款）', () => {
  it('越界路径按围栏错误转成模型可见的 EAGENT_PATH（带外部文件引导语）', async () => {
    const out = await run({ paths: '../逃逸.txt', mode: 'format' })
    expect(out.code).toBe('EAGENT_PATH')
    expect(out.message).toContain('外部文件由用户选择后自动注入上下文')
  })

  it('.inkmind 配置目录按 EAGENT_PERM 拒读', async () => {
    await writeFile(join(cwd, INKMIND_DIR, 'constants.json'), '{"app":{}}', 'utf-8')
    const out = await run({ paths: `${INKMIND_DIR}/constants.json`, mode: 'format' })
    expect(out.code).toBe('EAGENT_PERM')
  })

  it('本轮 grant 授权的外部文件可体检（读范围与 read / count_words 同一执法）', async () => {
    const external = join(cwd, '外部稿.txt')
    await writeFile(external, CLEAN, 'utf-8')
    const grant = {
      async resolvePath() { return { absPath: external, normalizedRel: external, realPath: external } },
      async readFileContent() { return readFileSync(external, 'utf-8') },
    }
    const out = await run({ paths: external, mode: 'format' }, bindAgent({ readGrant: grant as never }))
    expect(out.mode).toBe('format')
    const files = out.files as FileEntry[]
    expect(files[0].inspection!.blockers).toEqual([])
  })

  it('grant 授权命中 .inkmind 配置目录时按 EAGENT_PERM 拒读（临时授权不解除配置目录禁读）', async () => {
    // 用户本轮把凭据文件选进上下文也不该让代理读到：grant 只放开用户显式选择的那批路径，
    // 不解除 .inkmind 禁读（此前 grant 分支整段跳过黑名单判定）
    const secret = join(cwd, INKMIND_DIR, 'local', 'auth.json')
    await mkdir(join(cwd, INKMIND_DIR, 'local'), { recursive: true })
    await writeFile(secret, '{"apiKey":"sk-should-never-be-read"}', 'utf-8')
    const grant = {
      async resolvePath() { return { absPath: secret, normalizedRel: secret, realPath: secret } },
      async readFileContent() { return readFileSync(secret, 'utf-8') },
    }
    const out = await run({ paths: secret, mode: 'format' }, bindAgent({ readGrant: grant as never }))
    expect(out.code).toBe('EAGENT_PERM')
    expect(out.message).toContain(INKMIND_DIR)
  })

  it('grant 解析失败转成 EAGENT_PATH（授权失效不静默跳过）', async () => {
    const grant = {
      async resolvePath() { throw new Error('条目已不在授权范围内') },
      async readFileContent() { return '' },
    }
    const out = await run({ paths: '任意路径', mode: 'format' }, bindAgent({ readGrant: grant as never }))
    expect(out.code).toBe('EAGENT_PATH')
    expect(out.message).toContain('授权失效')
  })
})

describe('两模式求值', () => {
  it('format：合规正文零 blocker，带多余空行的正文给出硬性问题', async () => {
    const clean = await run({ paths: BODY, mode: 'format' })
    expect(clean.mode).toBe('format')
    expect((clean.files as FileEntry[])[0].inspection!.blockers).toEqual([])

    await writeFile(join(cwd, BODY), MESSY, 'utf-8')
    const messy = await run({ paths: BODY, mode: 'format' })
    const files = messy.files as FileEntry[]
    expect(files[0].path).toBe(BODY)
    expect(files[0].inspection!.blockers!.length).toBeGreaterThan(0)
  })

  it('format：统计口径含章节标题行（与 count_words 同一个数字）', async () => {
    const out = await run({ paths: BODY, mode: 'format' })
    const stats = (out.files as FileEntry[])[0].inspection as unknown as { stats: { words: number } }
    expect(stats.stats.words).toBe(countWords(CLEAN))
  })

  it('flavor：按词库统计 AI 味命中，阈值恒取词库自带值（无模型侧覆盖参数）', async () => {
    const lexiconPath = C().bodyInspect.aiFlavorLexiconPath
    mockResolveFlavorLexicons.mockResolvedValue(new Map([[lexiconPath, {
      available: true,
      lexicon: { hitsPer1000Max: 1, maxIssuesPerFile: 10, phrases: [{ word: '绝美', suggestion: '改成具体描写' }], frequent: [] },
    }]]))

    const hit = '第1章 开端\n\n　　这景色绝美。\n'
    await writeFile(join(cwd, BODY), hit, 'utf-8')
    const out = await run({ paths: BODY, mode: 'flavor' })
    const flavor = (out.files as FileEntry[])[0].inspection!.flavor!
    expect(flavor.hits).toBe(1)
    expect(flavor.threshold).toBe(1)
    expect(mockResolveFlavorLexicons).toHaveBeenCalledWith(expect.any(String), [lexiconPath])
  })

  it('flavor：AI 味命中行号取原文行号（行 3 是正文首段）', async () => {
    const lexiconPath = C().bodyInspect.aiFlavorLexiconPath
    mockResolveFlavorLexicons.mockResolvedValue(new Map([[lexiconPath, {
      available: true,
      lexicon: { hitsPer1000Max: 10, maxIssuesPerFile: 10, phrases: [{ word: '绝美', suggestion: '改成具体描写' }], frequent: [] },
    }]]))
    await writeFile(join(cwd, BODY), '第1章 起风\n\n　　这景色绝美。\n', 'utf-8')
    const out = await run({ paths: BODY, mode: 'flavor' })
    const issues = (out.files as FileEntry[])[0].inspection as unknown as { flavor: { issues: { line: number }[] } }
    expect(issues.flavor.issues[0].line).toBe(3)
  })

  it('flavor：词库不可用（技能停用 / 词库缺失）时本次不给 AI 味结论且不算失败', async () => {
    const out = await run({ paths: BODY, mode: 'flavor' })
    expect(out.unavailable).toBe(true)
    expect(out.reason).toContain('AI 味词库不可用')
    expect(out.files).toEqual([])
  })

  it('format：.script 按剧本结构解析并回传逐场时长与结构问题', async () => {
    const scriptRel = `${C().dirNames.screenplayBody}/0001-夜雨.script`
    await mkdir(join(cwd, C().dirNames.screenplayBody), { recursive: true })
    const content = '〔集〕第1集 夜雨\n\n场1 内景 茶馆 夜\n人物：林舟\n△ 雨落屋檐。\n林舟：走。\n'
    await writeFile(join(cwd, scriptRel), content, 'utf-8')
    const out = await run({ paths: scriptRel, mode: 'format' })
    const inspection = (out.files as FileEntry[])[0]!.inspection as unknown as {
      stats: { words: number }
      script: { scenes: number; sceneDurations: Array<{ number: number; seconds: number }> }
      blockers: Array<{ rule: string }>
    }
    expect(inspection.blockers).toEqual([])
    expect(inspection.script.scenes).toBe(1)
    expect(inspection.script.sceneDurations).toHaveLength(1)
    expect(inspection.script.sceneDurations[0]!.seconds).toBeGreaterThan(0)
    expect(inspection.stats.words).toBe(countWords(content))

    await writeFile(join(cwd, scriptRel), '〔集〕第1集 坏头\n\n场X 内景 茶馆 夜\n△ 雨落屋檐。\n', 'utf-8')
    const bad = await run({ paths: scriptRel, mode: 'format' })
    const badInspection = (bad.files as FileEntry[])[0]!.inspection as unknown as { blockers: Array<{ rule: string }> }
    expect(badInspection.blockers.some(item => item.rule === 'script-scene-heading-invalid')).toBe(true)
  })
})

describe('逐文件容错', () => {
  it('某个文件读不到：只在该文件上给 error，其余文件照常体检', async () => {
    // 正文路径上放一个同名目录：围栏放行（路径合法），读取瞬间抛 EISDIR
    const dirPath = `${C().dirNames.mainText}/0003-目录.txt`
    await mkdir(join(cwd, dirPath), { recursive: true })
    await writeFile(join(cwd, OTHER), CLEAN_OTHER, 'utf-8')
    const out = await run({ paths: `${BODY},${dirPath},${OTHER}`, mode: 'format' })
    const files = out.files as FileEntry[]
    expect(files).toHaveLength(3)
    expect(files[0].inspection!.blockers).toEqual([])
    expect(files[1].inspection).toBeNull()
    expect(files[1].error).toContain('读取文件失败')
    expect(files[2].inspection!.blockers).toEqual([])
  })

  it('悬空符号链接：围栏放行（父目录可解析），读取面按「文件不存在」逐文件回报', async () => {
    // 悬空链接的 realpath 抛 ENOENT → 围栏上溯到父目录判定通过 → 读取时 stat 才暴露缺失。
    // 这类条目必须逐文件回报而不是整次掀翻，也不该把 ENOENT 误报成权限/IO 故障。
    const dangling = `${C().dirNames.mainText}/0004-悬空.txt`
    await symlink(join(cwd, C().dirNames.mainText, '不存在.txt'), join(cwd, dangling), 'file')
    const out = await run({ paths: `${dangling},${BODY}`, mode: 'format' })
    const files = out.files as FileEntry[]
    expect(files).toHaveLength(2)
    expect(files[0].inspection).toBeNull()
    expect(files[0].error).toContain('文件不存在')
    expect(files[1].inspection!.blockers).toEqual([])
  })

  it('文件超出体检大小上限：该文件跳过并提示分文件处理（同批小文件照常体检）', async () => {    const small = '第1章 起\n\n　　短。\n'
    await writeFile(join(cwd, OTHER), small, 'utf-8')
    const backup = C().bodyInspect.inspectMaxFileBytes
    // 上限压到比正文少一字节：小文件仍在限内、正文超限
    C().bodyInspect.inspectMaxFileBytes = Buffer.byteLength(CLEAN, 'utf-8') - 1
    try {
      const out = await run({ paths: `${BODY},${OTHER}`, mode: 'format' })
      const files = out.files as FileEntry[]
      expect(files[0].inspection).toBeNull()
      expect(files[0].error).toContain('超过上限')
      expect(files[1].inspection).not.toBeNull()
    } finally {
      C().bodyInspect.inspectMaxFileBytes = backup
    }
  })
})

describe('非边界异常收口', () => {
  it('字表读取抛错时转成 EAGENT_MODEL（不把裸栈抛给模型）', async () => {
    mockTraditionalCharSet.mockRejectedValue(new Error('字表读取失败'))
    const out = await run({ paths: BODY, mode: 'format' })
    expect(out.code).toBe('EAGENT_MODEL')
    expect(out.message).toContain('正文体检失败')
    expect(out.message).toContain('字表读取失败')
  })
})

/**
 * 字数口径单一真源（本次重构的承重契约）：inspect_body 的 stats.words 与
 * count_words 的 total 必须对同一文件给出同一个数字，且都等于平台口径的
 * countWords(全文)——含章节标题行。inspect_body 此前带一个 words 模式，两者喂
 * 不同文本（bodyText 剔除标题行），导致模型看到的字数与作者在编辑器状态栏看到的
 * 差一个标题行。字数模式已删除，本条把「同一数字」钉死防回退。
 */
describe('字数口径与 count_words 同源', () => {
  it('inspect_body 的 stats.words 与 count_words 的 total 同为全文口径（含标题行）', async () => {
    const inspected = await run({ paths: BODY, mode: 'format' })
    const counted = await runCount({ path: BODY })
    const stats = (inspected.files as FileEntry[])[0].inspection as unknown as { stats: { words: number } }
    expect(stats.stats.words).toBe(counted.total)
    expect(stats.stats.words).toBe(countWords(CLEAN))
  })

  it('count_words 的区间核对由本工具独占（min/max → within）', async () => {
    const loose = await runCount({ path: BODY, min: 1, max: 1000 })
    expect(loose.within).toBe(true)
    expect(loose.range).toEqual({ min: 1, max: 1000 })

    const total = countWords(CLEAN)
    const tight = await runCount({ path: BODY, min: total + 1, max: total + 5 })
    expect(tight.within).toBe(false)
  })

  it('count_words 未给区间时按章节正文自动核对并回 autoRange / range / within', async () => {
    const out = await runCount({ path: BODY })
    expect(out.autoRange).toBe('chapter')
    expect(out.range).toEqual(parseWordRange(C().writing.defaultChapterWords))
    expect(out.within).toBe(false)
  })
})
