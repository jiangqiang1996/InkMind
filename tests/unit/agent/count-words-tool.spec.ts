/**
 * count_words 工具契约：
 * 字数与编辑器状态栏同一个实现（shared/word-count 的 countWords，平台口径），
 * 读范围与 read 工具同一执法（本轮 grant → cwd 围栏 → .inkmind 黑名单）。
 *
 * 与 dsh-tools.spec 同款手法（真实临时工作空间 + 真实 fs + 桩 electron）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, mkdir, symlink, writeFile } from 'node:fs/promises'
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

const { mockWorkspaceRoot } = vi.hoisted(() => ({ mockWorkspaceRoot: { current: null as string | null } }))
vi.mock('../../../src/main/fs/workspace-init', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/main/fs/workspace-init')>()
  return { ...actual, getWorkspaceRoot: async () => mockWorkspaceRoot.current }
})

import { createCountWordsTool, setAgentIdentity } from '../../../src/main/agent/dsh-tools'
import {
  clearTaskReadGrantState,
  consumeSelectionTicket,
  createTaskReadGrant,
  issueNativeSelectionTicket,
} from '../../../src/main/agent/task-read-grant'
import { countWords } from '../../../src/shared/word-count'
import { toolGroupOf, toolLabelOf } from '../../../src/shared/tool-catalog'
import { C } from '../../../src/shared/app-config'
import { parseWordRange } from '../../../src/shared/writing-range'
import { INKMIND_DIR } from '../../../src/shared/protocol'
import { rmWithRetry } from '../../helpers/cleanup'

const tool = createCountWordsTool()

const SENDER_ID = 8080
const NOVEL_ID = 'novel-count-words'

let cwd: string
let external: string

beforeEach(async () => {
  vi.spyOn(console, 'log').mockImplementation(() => {})
  clearTaskReadGrantState()
  const root = await mkdtemp(join(tmpdir(), 'inkmind-count-words-'))
  cwd = join(root, 'workspace')
  external = join(root, 'external')
  await mkdir(join(cwd, '正文'), { recursive: true })
  await mkdir(join(cwd, INKMIND_DIR), { recursive: true })
  await mkdir(external, { recursive: true })
  mockWorkspaceRoot.current = null
})

afterEach(async () => {
  clearTaskReadGrantState()
  vi.restoreAllMocks()
  await rmWithRetry(join(cwd, '..'))
})

function bindAgent(readGrant?: unknown): Agent {
  const agent = {} as Agent
  setAgentIdentity(agent, {
    agentId: 'writer',
    cwd,
    agentDir: join(cwd, INKMIND_DIR),
    scope: { novelId: NOVEL_ID, sessionId: 's1', taskId: 't1', hostSurface: 'novel' },
    allowedTools: ['count_words'],
    ...(readGrant !== undefined ? { readGrant: readGrant as never } : {}),
  })
  return agent
}

function run(path: string, readGrant?: unknown): Promise<string> {
  return tool.execute({ path }, { agent: bindAgent(readGrant), signal: new AbortController().signal } as unknown as ToolRunContext) as Promise<string>
}

/** 带完整参数调用（区间核对等非 path 参数） */
function runArgs(args: Record<string, unknown>, readGrant?: unknown): Promise<string> {
  return tool.execute(args, { agent: bindAgent(readGrant), signal: new AbortController().signal } as unknown as ToolRunContext) as Promise<string>
}

/** 本轮 grant（用户选择外部文件/目录后签发的一次性授权），与 read 工具同一签发链 */
async function grantFor(files: string[], directoryRoots: string[] = []): Promise<unknown> {
  const ticket = await issueNativeSelectionTicket({ novelId: NOVEL_ID, senderId: SENDER_ID, cwd, files, directoryRoots })
  return createTaskReadGrant('task-count', consumeSelectionTicket(ticket, SENDER_ID, NOVEL_ID))
}

describe('count_words 字数口径', () => {
  it('单文件：与 countWords 同一个实现（标点计入、英文单词与数字串各计 1、空白不计）', async () => {
    const content = '第1章 雨夜\n\n　　他推开门。Hello World，2024。\n'
    await writeFile(join(cwd, '正文', '第1章.txt'), content, 'utf-8')
    const out = JSON.parse(await run('正文/第1章.txt'))
    expect(out.files).toEqual([{ path: '正文/第1章.txt', words: countWords(content) }])
    expect(out.total).toBe(countWords(content))
  })

  it('目录：只统计直属文本文件，total 为逐文件之和', async () => {
    await writeFile(join(cwd, '正文', '0001-开端.txt'), '第一段。', 'utf-8')
    await writeFile(join(cwd, '正文', '0002-继续.md'), '第二段。', 'utf-8')
    // 非文本文件不进统计；二级目录不递归（逐层调用即可）
    await writeFile(join(cwd, '正文', '配图.png'), '二进制', 'utf-8')
    await mkdir(join(cwd, '正文', '卷一'), { recursive: true })
    await writeFile(join(cwd, '正文', '卷一', '0003-深处.txt'), '第三段。', 'utf-8')

    const out = JSON.parse(await run('正文'))
    expect(out.files.map((file: { path: string }) => file.path)).toEqual([
      '正文/0001-开端.txt',
      '正文/0002-继续.md',
    ])
    expect(out.total).toBe(countWords('第一段。') + countWords('第二段。'))
    // 未触顶时响应保持原形状：截断标记只在真的丢条目时出现
    expect(out.truncated).toBeUndefined()
    expect(out.omitted).toBeUndefined()
  })

  it('目录：直属 .script 剧本正文文件同样计入统计', async () => {
    const bodyDir = join(cwd, C().dirNames.screenplay, C().dirNames.screenplayBody)
    await mkdir(bodyDir, { recursive: true })
    const content = '〔集〕第1集 夜雨\n\n场1 内景 茶馆 夜\n△ 雨落屋檐。\n沈砚：把灯点上。\n'
    await writeFile(join(bodyDir, '0001-夜雨.script'), content, 'utf-8')
    const out = JSON.parse(await run(`${C().dirNames.screenplay}/${C().dirNames.screenplayBody}`))
    expect(out.files).toEqual([{ path: `${C().dirNames.screenplay}/${C().dirNames.screenplayBody}/0001-夜雨.script`, words: countWords(content) }])
    expect(out.total).toBe(countWords(content))
  })

  it('目录直属文件超过统计上限：按自然序取前 N 并如实回报 truncated/omitted（不静默给错数）', async () => {
    await writeFile(join(cwd, '正文', '0001-甲.txt'), '第一段。', 'utf-8')
    await writeFile(join(cwd, '正文', '0002-乙.txt'), '第二段。', 'utf-8')
    await writeFile(join(cwd, '正文', '0003-丙.txt'), '第三段。', 'utf-8')
    const backup = C().limits.countWordsMaxDirEntries
    C().limits.countWordsMaxDirEntries = 2
    try {
      const out = JSON.parse(await run('正文'))
      // 自然序前两条进统计，第三条被截断并在响应里如实标出（模型据此改按子目录统计）
      expect(out.files.map((file: { path: string }) => file.path)).toEqual(['正文/0001-甲.txt', '正文/0002-乙.txt'])
      expect(out.truncated).toBe(true)
      expect(out.omitted).toBe(1)
      expect(out.total).toBe(countWords('第一段。') + countWords('第二段。'))
    } finally {
      C().limits.countWordsMaxDirEntries = backup
    }
  })

  it('空目录返回空清单与 0，不报错', async () => {
    await mkdir(join(cwd, '空目录'), { recursive: true })
    const out = JSON.parse(await run('空目录'))
    expect(out).toEqual({ files: [], total: 0 })
  })

  it('标题行计入字数（与编辑器状态栏同一个数字；inspect_body 的 stats 同源）', async () => {
    // 口径回归：此前 inspect_body 带一个 words 模式走 bodyText（剔除标题行），
    // 与本工具的全文口径差一个标题行，模型报的字数与作者在界面上看到的对不上。
    const content = '第1章 起风\n\n　　他把杯子推到桌子对面。\n'
    await writeFile(join(cwd, '正文', '0001-开端.txt'), content, 'utf-8')
    const out = JSON.parse(await run('正文/0001-开端.txt'))
    expect(out.total).toBe(countWords(content))
    // 显式反证：标题行确实被计入（不等于只算正文段）
    expect(out.total).toBeGreaterThan(countWords('他把杯子推到桌子对面。'))
  })

  it('剧本路径未给 min/max 时按短剧单集字数区间自动核对并回执 autoRange=screenplay', async () => {
    const scriptPath = `${C().dirNames.screenplay}/${C().dirNames.screenplayBody}/0001-夜雨.script`
    await mkdir(join(cwd, C().dirNames.screenplay, C().dirNames.screenplayBody), { recursive: true })
    await writeFile(join(cwd, scriptPath), '〔集〕第1集 夜雨\n\n场1 内景 茶馆 夜\n△雨落屋檐。\n', 'utf-8')
    const out = JSON.parse(await runArgs({ path: scriptPath })) as {
      autoRange?: string
      range?: { min?: number; max?: number }
      within?: boolean
    }
    expect(out.autoRange).toBe('screenplay')
    expect(out.range?.min).toBeGreaterThan(0)
    expect(out.range?.max).toBeGreaterThanOrEqual(out.range?.min ?? 0)
    expect(typeof out.within).toBe('boolean')
  })

  it('给 min/max 时回 within 与 range；未给时章节正文自动按章节区间核对', async () => {
    const content = '第1章 起风\n\n　　他把杯子推到桌子对面。\n'
    await writeFile(join(cwd, '正文', '0001-开端.txt'), content, 'utf-8')
    const total = countWords(content)

    const loose = JSON.parse(await runArgs({ path: '正文/0001-开端.txt', min: 1, max: 1000 }))
    expect(loose.within).toBe(true)
    expect(loose.range).toEqual({ min: 1, max: 1000 })

    const tight = JSON.parse(await runArgs({ path: '正文/0001-开端.txt', min: total + 1, max: total + 5 }))
    expect(tight.within).toBe(false)

    // 单边界只回显该边界：未给的一端不能变成 Infinity 再被 JSON 序列化成 null
    const minOnly = JSON.parse(await runArgs({ path: '正文/0001-开端.txt', min: 1 }))
    expect(minOnly.within).toBe(true)
    expect(minOnly.range).toEqual({ min: 1 })
    const maxOnly = JSON.parse(await runArgs({ path: '正文/0001-开端.txt', max: 1000 }))
    expect(maxOnly.within).toBe(true)
    expect(maxOnly.range).toEqual({ max: 1000 })

    const noRange = JSON.parse(await run('正文/0001-开端.txt'))
    expect(noRange.autoRange).toBe('chapter')
    expect(noRange.range).toEqual(parseWordRange(C().writing.defaultChapterWords))
    expect(noRange.within).toBe(false)

    // 分卷子目录下的正文同样自动核对（不再只匹配正文直属文件）
    await mkdir(join(cwd, '正文', '第一卷'), { recursive: true })
    await writeFile(join(cwd, '正文', '第一卷', '0002-转折.txt'), content, 'utf-8')
    const nested = JSON.parse(await run('正文/第一卷/0002-转折.txt'))
    expect(nested.autoRange).toBe('chapter')
    expect(nested.range).toEqual(parseWordRange(C().writing.defaultChapterWords))
  })

  it('区间反了（min 大于 max）按 EAGENT_MODEL 拒绝，不给出恒假的 within', async () => {
    await writeFile(join(cwd, '正文', '0001-开端.txt'), '第一段。', 'utf-8')
    const out = JSON.parse(await runArgs({ path: '正文/0001-开端.txt', min: 100, max: 10 }))
    expect(out.code).toBe('EAGENT_MODEL')
    expect(out.message).toContain('区间反了')
  })

  it('min / max 非数值与非有限数：SDK 的参数 Schema 拒收，不进 execute', async () => {
    await writeFile(join(cwd, '正文', '0001-开端.txt'), '第一段。', 'utf-8')
    const call = (args: Record<string, unknown>) =>
      tool.execute(args, { agent: bindAgent(), signal: new AbortController().signal } as unknown as ToolRunContext)
    // min/max 声明为 type: number：字符串与非有限数（NaN / Infinity）都由 SDK 在
    // execute 前拒收，模型拿到的是参数错误而非一个基于假区间的 within
    await expect(call({ path: '正文/0001-开端.txt', min: 'abc' })).rejects.toThrow(/min/)
    await expect(call({ path: '正文/0001-开端.txt', max: Number.POSITIVE_INFINITY })).rejects.toThrow(/max/)
    await expect(call({ path: '正文/0001-开端.txt', min: Number.NaN })).rejects.toThrow(/min/)
  })
})

describe('count_words 读范围', () => {
  it('路径越界按围栏错误拒绝（与 read 同款 EAGENT_PATH）', async () => {
    const out = JSON.parse(await run('../逃逸.txt'))
    expect(out.code).toBe('EAGENT_PATH')
  })

  it('.inkmind 配置目录按 EAGENT_PERM 拒绝', async () => {
    await writeFile(join(cwd, INKMIND_DIR, 'constants.json'), '{"app":{}}', 'utf-8')
    const out = JSON.parse(await run(`${INKMIND_DIR}/constants.json`))
    expect(out.code).toBe('EAGENT_PERM')
    expect(out.message).toContain(INKMIND_DIR)
  })

  it('目录清单里的配置目录条目被过滤（不给出必然被拒的路径）', async () => {
    await writeFile(join(cwd, INKMIND_DIR, 'notes.txt'), '配置目录里的文本', 'utf-8')
    await mkdir(join(cwd, INKMIND_DIR, 'skills'), { recursive: true })
    await writeFile(join(cwd, '正文', '0001-开端.txt'), '第一段。', 'utf-8')
    const out = JSON.parse(await run('.'))
    // 根目录直属条目：.inkmind 前缀条目被围栏过滤，只剩正文目录（目录本身不计入）
    expect(out.files).toEqual([])
  })

  it('文件不存在按 EAGENT_PATH 拒绝', async () => {
    const out = JSON.parse(await run('正文/缺章.txt'))
    expect(out.code).toBe('EAGENT_PATH')
    expect(out.message).toContain('文件不存在')
  })

  it('缺 path 参数按 EAGENT_MODEL 拒绝', async () => {
    const out = JSON.parse(await run('   '))
    expect(out.code).toBe('EAGENT_MODEL')
  })

  it('未注册身份按 EAGENT_SESSION 拒绝', async () => {
    const out = await tool.execute({ path: '正文' }, { signal: new AbortController().signal } as unknown as ToolRunContext)
    expect(JSON.parse(out as string).code).toBe('EAGENT_SESSION')
  })

  it('本轮授权的外部文件与外部目录按 grant 放行并照常统计（与 read 同一执法）', async () => {
    const fileBody = '他推开门。'
    await writeFile(join(external, '外部.txt'), fileBody, 'utf-8')
    await writeFile(join(external, '兄弟.txt'), '不在授权范围内。', 'utf-8')

    // 授权外部目录后，其子树内文件按需解析（与 read 的 directory-descendant 同口径）
    const dirGrant = await grantFor([], [external])
    const dirOut = JSON.parse(await run(external, dirGrant))
    expect(dirOut.total).toBe(countWords(fileBody) + countWords('不在授权范围内。'))

    // 只授权单个外部文件时，未授权的兄弟文件按 EAGENT_PATH 拒绝
    // （grant 目标沿用调用方传入的路径作为展示路径，与 read 工具同一口径）
    const fileGrant = await grantFor([join(external, '外部.txt')])
    const fileOut = JSON.parse(await run(join(external, '外部.txt'), fileGrant))
    expect(fileOut.files).toEqual([{ path: join(external, '外部.txt'), words: countWords(fileBody) }])
    const sibling = JSON.parse(await run(join(external, '兄弟.txt'), fileGrant))
    expect(sibling.code).toBe('EAGENT_PATH')
  })

  it('grant 文件同样受本工具体积上限约束（外部授权不绕过读取闸门）', async () => {
    await writeFile(join(external, '外部.txt'), '他推开门。'.repeat(10), 'utf-8')
    const backup = C().limits.readMaxBytes
    C().limits.readMaxBytes = 8
    try {
      const grant = await grantFor([join(external, '外部.txt')])
      const out = JSON.parse(await run(join(external, '外部.txt'), grant))
      expect(out.total).toBe(0)
      expect((out.files as Array<{ error?: string }>)[0]?.error).toContain('超过上限')
    } finally {
      C().limits.readMaxBytes = backup
    }
  })

  it('grant 读取后的字节裁决兜住 stat 后增长：超限内容不进统计', async () => {
    await writeFile(join(external, '外部.txt'), 'x', 'utf-8')
    const backup = C().limits.readMaxBytes
    C().limits.readMaxBytes = 8
    try {
      const stub = {
        async resolvePath(_cwd: string, raw: string) {
          const absPath = raw
          return { absPath, normalizedRel: raw, realPath: absPath, kind: 'file', entry: { kind: 'file', realPath: absPath, size: 1 } }
        },
        async readFileContent() { return '长'.repeat(10) },
      }
      const out = JSON.parse(await run(join(external, '外部.txt'), stub))
      expect(out.total).toBe(0)
      expect((out.files as Array<{ error?: string }>)[0]?.error).toContain('超过上限')
    } finally {
      C().limits.readMaxBytes = backup
    }
  })

  it('授权与当前会话工作目录不匹配时按授权失效拒绝（grant 绑定签发时的工作目录）', async () => {
    await writeFile(join(external, '外部.txt'), '他推开门。', 'utf-8')
    const otherWorkspace = await mkdtemp(join(tmpdir(), 'inkmind-count-words-other-'))
    try {
      // 授权在另一个工作目录签发，而会话 cwd 是本工作空间：授权链主动抛错，不得放行
      const ticket = await issueNativeSelectionTicket({
        novelId: NOVEL_ID,
        senderId: SENDER_ID,
        cwd: otherWorkspace,
        files: [join(external, '外部.txt')],
      })
      const mismatched = createTaskReadGrant('task-mismatch', consumeSelectionTicket(ticket, SENDER_ID, NOVEL_ID))
      const out = JSON.parse(await run(join(external, '外部.txt'), mismatched))
      expect(out.code).toBe('EAGENT_PATH')
      expect(out.message).toContain('授权失效')
    } finally {
      await rmWithRetry(otherWorkspace)
    }
  })

  it('目录展开中某个条目授权解析失败：只在该条目上记 error，其余条目照常统计', async () => {    await writeFile(join(cwd, '正文', '0001-开端.txt'), '第一段。', 'utf-8')
    await writeFile(join(cwd, '正文', '0002-继续.txt'), '第二段。', 'utf-8')
    // 形态：授权目录挂载后其中一个条目失效（被删除/移动），读取时复核不通过。
    // 「全书多少字」不能因为一个坏条目就整体失败——逐条目容错，与 inspect_body 同款契约。
    const staleGrant = {
      async resolvePath(_root: string, raw: string) {
        if (raw.includes('0002')) throw new Error('条目已不在授权范围内')
        const absPath = join(cwd, raw)
        return { absPath, normalizedRel: raw, realPath: absPath }
      },
      async readFileContent(target: { absPath: string }) {
        return readFileSync(target.absPath, 'utf-8')
      },
    }
    const out = JSON.parse(await run('正文', staleGrant))
    const files = out.files as Array<{ path: string; words?: number; error?: string }>
    expect(files).toHaveLength(2)
    expect(files[0].words).toBe(countWords('第一段。'))
    expect(files[1].words).toBeUndefined()
    expect(files[1].error).toContain('授权失效')
    expect(out.total).toBe(countWords('第一段。'))
  })

  it('目录展开中某个条目读取失败：只在该条目上记 error（不抛栈给模型）', async () => {
    await writeFile(join(cwd, '正文', '0001-开端.txt'), '第一段。', 'utf-8')
    await writeFile(join(cwd, '正文', '0002-继续.txt'), '第二段。', 'utf-8')
    // 形态：授权解析通过但读取瞬间失败（权限拒绝 / 条目已被删除）
    const unreadableGrant = {
      async resolvePath(_root: string, raw: string) {
        const absPath = join(cwd, raw)
        return { absPath, normalizedRel: raw, realPath: absPath }
      },
      async readFileContent(target: { absPath: string }) {
        if (target.absPath.includes('0002')) throw new Error('EACCES: permission denied')
        return readFileSync(target.absPath, 'utf-8')
      },
    }
    const out = JSON.parse(await run('正文', unreadableGrant))
    const files = out.files as Array<{ path: string; words?: number; error?: string }>
    expect(files[0].words).toBe(countWords('第一段。'))
    expect(files[1].error).toContain('读取文件失败')
  })

  it('目录展开中某个条目超出体积上限：只在该条目上记 error（体积闸门前移到 stat）', async () => {
    await writeFile(join(cwd, '正文', '0001-开端.txt'), '第一段。', 'utf-8')
    await writeFile(join(cwd, '正文', '0002-超限.txt'), '第二段。'.repeat(5000), 'utf-8')
    const backup = C().limits.readMaxBytes
    C().limits.readMaxBytes = 16
    try {
      const out = JSON.parse(await run('正文'))
      const files = out.files as Array<{ path: string; words?: number; error?: string }>
      expect(files[0].words).toBe(countWords('第一段。'))
      const over = files.find(item => item.path.includes('0002'))
      expect(over?.words).toBeUndefined()
      expect(over?.error).toContain('超过上限')
    } finally {
      C().limits.readMaxBytes = backup
    }
  })

  it('路径解析抛基础设施错误时收口成模型可读错误，不把原始异常抛给模型', async () => {
    // 符号链接互指成环：realpath 抛 ELOOP，经围栏原样上抛后由工具兜底收口
    const loopA = join(cwd, '正文', '环A.txt')
    const loopB = join(cwd, '正文', '环B.txt')
    await symlink(loopB, loopA, 'file')
    await symlink(loopA, loopB, 'file')
    const out = JSON.parse(await run('正文/环A.txt'))
    expect(out.code).toBe('EAGENT_MODEL')
    expect(out.message).toContain('字数统计失败')
  })

  it('目录展开的自然序：第2章排在第10章之前（localeCompare 会排反）', async () => {
    // localeCompare(zh-CN) 把「第10章」排到「第2章」前，章节类目录的统计顺序
    // 必须与目录树一致，故改用 shared/natural-sort 的 compareNaturalName
    for (const name of ['第1章.txt', '第2章.txt', '第10章.txt']) {
      await writeFile(join(cwd, '正文', name), '一段。', 'utf-8')
    }
    const out = JSON.parse(await run('正文'))
    const names = (out.files as Array<{ path: string }>).map(item => item.path.split('/').pop())
    expect(names).toEqual(['第1章.txt', '第2章.txt', '第10章.txt'])
  })

  it('授权条目读取抛非 ENOENT 故障时逐条目归一（不让裸异常中断整次统计）', async () => {
    // 授权解析通过，但读取瞬间失败（坏链 / 权限）：归一成该条目的 error，
    // 模型能区分「这一条读不到」与「整个路径非法」
    // 授权一个空目录，再把单个文件目标的读取打断：逐条目容错路径只在目录展开时走到，
    // 故这里走目录目标，让 0002 的读取失败被记成条目 error 而非中断整次统计
    const emptyDir = join(external, '子目录')
    await mkdir(emptyDir, { recursive: true })
    await writeFile(join(emptyDir, '0001-开端.txt'), '第一段。', 'utf-8')
    await writeFile(join(emptyDir, '0002-继续.txt'), '第二段。', 'utf-8')
    const brokenGrant = {
      async resolvePath(_root: string, raw: string) {
        return { absPath: raw, normalizedRel: raw, realPath: raw }
      },
      async readFileContent(target: { absPath: string }) {
        if (target.absPath.includes('0002')) throw new Error('ELOOP: too many symbolic links')
        return readFileSync(target.absPath, 'utf-8')
      },
    }
    const out = JSON.parse(await run(emptyDir, brokenGrant))
    const files = out.files as Array<{ path: string; words?: number; error?: string }>
    expect(files[0].words).toBe(countWords('第一段。'))
    expect(files[1].words).toBeUndefined()
    expect(files[1].error).toContain('读取文件失败')
    expect(files[1].error).toContain('ELOOP')
  })

  it('output.render 把结果文本原样交给模型侧渲染（工具输出契约）', () => {
    const rendered = tool.output.render({ path: '正文' }, '{"files":[],"total":0}')
    expect(rendered).toEqual([{ type: 'text', text: '{"files":[],"total":0}' }])
  })
})

/**
 * 可见性契约（失效即静默）：工具的注册名必须与出厂绑定表逐字一致，否则
 * 「绑定表 × 注册表求交」会把它从模型可见目录里悄悄滤掉——没有报错、没有日志，
 * 只是模型永远看不到这个工具。本条把三处名字钉在一起：
 * 定义处的 name、出厂 tool-bindings.json 的条目、constants 的中文标签与分组。
 */
describe('count_words 可见性契约', () => {
  it('注册名与出厂绑定表逐字一致，且全部内置代理都已勾选', () => {
    const bindings = JSON.parse(
      readFileSync(new URL('../../../defaults/agents/tool-bindings.json', import.meta.url), 'utf-8'),
    ) as { bindings: Record<string, string[]> }
    expect(tool.name).toBe('count_words')
    const missing = Object.entries(bindings.bindings)
      .filter(([, list]) => !list.includes(tool.name))
      .map(([agentId]) => agentId)
    expect(missing, '这些内置代理未勾选 count_words，模型看不到该工具').toEqual([])
  })

  it('constants 提供中文标签与分组（面板归类与工具卡标题不退化成裸工具名）', () => {
    expect(C().agents.toolLabels.count_words).toBeTruthy()
    expect(toolLabelOf(tool.name)).not.toBe(tool.name)
    expect(C().agents.groupOf.count_words).toBeTruthy()
    expect(toolGroupOf(tool.name)).toBe(C().agents.groupOf.count_words)
  })
})