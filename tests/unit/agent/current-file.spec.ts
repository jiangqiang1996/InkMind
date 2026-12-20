/**
 * 当前选中文件（get_current_file）单测。
 *
 * 两层行为契约：
 * 1. 镜像存储 current-file.ts —— 上报形状归一、脏上报不覆盖合法值、按小说窗口分域、
 *    「明确无选中」与「未上报过」的区分、清理不留残值；
 * 2. 工具本体 createGetCurrentFileTool —— 五条判据各自的可转述中文原因，
 *    以及目录/消失/超读范围三种「拿不到指称对象」的分支。
 *
 * mock 说明：
 * - @deepseek-ai/dsh-tools 的 defineTool 以恒等替换（与 global-tools.spec.ts 同款）：
 *   SDK 包装层会在 execute 前做 JSON Schema 校验，恒等直通才能触达工具自身分支；
 * - electron / logger 桩化：dsh-tools 顶层链路需要，仅最小形。
 * - cwd 指向真实临时目录：目录与消失判定走实盘 stat，不 mock fs（判据本身就是实盘核验）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import type * as DshTools from '@deepseek-ai/dsh-tools'
import { setAgentIdentity, createGetCurrentFileTool, type AgentIdentity } from '../../../src/main/agent/dsh-tools.js'
import {
  clearCurrentFile,
  getCurrentFile,
  reportCurrentFile,
  resetCurrentFileState,
} from '../../../src/main/agent/current-file.js'
import { C } from '../../../src/shared/app-config.js'

vi.mock('@deepseek-ai/dsh-tools', async (importOriginal) => {
  const mod = await importOriginal<typeof DshTools>()
  return { ...mod, defineTool: (options: unknown) => options }
})

vi.mock('electron', () => ({
  app: { getPath: vi.fn(() => '/fake/userData'), getAppPath: () => process.cwd(), requestSingleInstanceLock: vi.fn(() => true) },
  utilityProcess: { fork: vi.fn() },
  safeStorage: { isEncryptionAvailable: () => false, encryptString: vi.fn(), decryptString: vi.fn() },
  ipcMain: { handle: vi.fn(), on: vi.fn() },
  BrowserWindow: class {},
  dialog: { showOpenDialog: vi.fn() },
  screen: { getPrimaryDisplay: vi.fn() },
}))

/** 恒等 defineTool 产物的最小契约面 */
interface RawTool {
  name: string
  description: string
  output: { render: (args: unknown, value: unknown) => Array<{ type: string; text: string }> }
  execute: (args: unknown, exec: ToolRunContext) => Promise<string>
}

const tool = createGetCurrentFileTool() as unknown as RawTool
const NOVEL = 'novel-cf-1'
const OTHER_NOVEL = 'novel-cf-2'
const CHAPTER = '正文/第一章.txt'

let cwd: string

/** 小说会话身份：cwd 指向真实小说目录 */
function novelAgent(novelId = NOVEL): Agent {
  const agent = {} as Agent
  const identity: AgentIdentity = {
    agentId: 'novel-writer',
    cwd,
    agentDir: join(cwd, '.inkmind'),
    scope: { novelId, sessionId: 'sess-1', taskId: 'task-1', hostSurface: 'novel' },
    allowedTools: ['get_current_file'],
  }
  setAgentIdentity(agent, identity)
  return agent
}

function run(agent: Agent): Promise<string> {
  return tool.execute({}, { agent } as unknown as ToolRunContext)
}

function parsed(text: string): Record<string, unknown> {
  return JSON.parse(text) as Record<string, unknown>
}

beforeEach(() => {
  resetCurrentFileState()
  cwd = join(tmpdir(), `inkmind-cf-${process.pid}-${Math.random().toString(36).slice(2)}`)
  mkdirSync(join(cwd, '正文'), { recursive: true })
  mkdirSync(join(cwd, '设计'), { recursive: true })
  writeFileSync(join(cwd, CHAPTER), '第一章正文。', 'utf-8')
})

afterEach(() => {
  resetCurrentFileState()
  rmSync(cwd, { recursive: true, force: true })
})

describe('镜像存储：上报形状归一', () => {
  it('合法相对路径原样留存（去首尾空白、反斜杠转正斜杠）', () => {
    expect(reportCurrentFile(NOVEL, '  正文\\第一章.txt  ')).toBe(true)
    expect(getCurrentFile(NOVEL)).toEqual({ path: CHAPTER, initialized: true })
  })

  it.each([
    ['null', null],
    ['undefined', undefined],
    ['空串', ''],
    ['纯空白', '   '],
  ])('%s = 用户明确没有选中任何条目（与未上报区分开）', (_label, value) => {
    expect(reportCurrentFile(NOVEL, value)).toBe(true)
    expect(getCurrentFile(NOVEL)).toEqual({ path: null, initialized: true })
  })

  it('未上报过：initialized=false（通道未就绪），path 也为 null', () => {
    expect(getCurrentFile(NOVEL)).toEqual({ path: null, initialized: false })
  })

  it.each([
    ['绝对路径（正斜杠）', '/etc/passwd'],
    ['绝对路径（盘符）', 'C:/Windows/system32'],
    ['上溯出工作空间', '../外面.txt'],
    ['内嵌上溯', '正文/../../外面.txt'],
    ['含 NUL', '正文/第一章\u0000.txt'],
    ['非字符串', 42],
    ['对象', { path: CHAPTER }],
  ])('脏上报被拒且不覆盖既有合法值：%s', (_label, value) => {
    reportCurrentFile(NOVEL, CHAPTER)
    expect(reportCurrentFile(NOVEL, value)).toBe(false)
    expect(getCurrentFile(NOVEL).path, '脏上报不得把合法选中清掉').toBe(CHAPTER)
  })

  it('按小说窗口分域：另一窗口的上报不串域', () => {
    reportCurrentFile(NOVEL, CHAPTER)
    reportCurrentFile(OTHER_NOVEL, '设计/角色设计.json')
    expect(getCurrentFile(NOVEL).path).toBe(CHAPTER)
    expect(getCurrentFile(OTHER_NOVEL).path).toBe('设计/角色设计.json')
    expect(getCurrentFile('novel-cf-未上报')).toEqual({ path: null, initialized: false })
  })

  it('清理后不留跨会话残值：下次打开的当前文件必须来自新上报', () => {
    reportCurrentFile(NOVEL, CHAPTER)
    clearCurrentFile(NOVEL)
    expect(getCurrentFile(NOVEL)).toEqual({ path: null, initialized: false })
  })
})

describe('工具：会话与通道前置判据', () => {
  it('身份未注册 → EAGENT_SESSION（fail-closed，不泄露镜像）', async () => {
    reportCurrentFile(NOVEL, CHAPTER)
    const payload = parsed(await run({} as Agent))
    expect(payload.code).toBe('EAGENT_SESSION')
  })

  it('通道未上报 → dataUsable=false + channel_not_ready', async () => {
    const payload = parsed(await run(novelAgent()))
    expect(payload.dataUsable).toBe(false)
    expect(payload.reason).toBe('channel_not_ready')
    expect(payload.message).toBe(C().currentFile.channelNotReady)
  })

  it('用户明确未选中 → dataUsable=false + no_current_file（与通道未就绪分开）', async () => {
    reportCurrentFile(NOVEL, null)
    const payload = parsed(await run(novelAgent()))
    expect(payload.dataUsable).toBe(false)
    expect(payload.reason).toBe('no_current_file')
    expect(payload.message).toBe(C().currentFile.noSelection)
  })

  it('读另一小说窗口的镜像不串域：本窗口未上报时落到 channel_not_ready', async () => {
    reportCurrentFile(OTHER_NOVEL, CHAPTER)
    const payload = parsed(await run(novelAgent(NOVEL)))
    expect(payload.reason).toBe('channel_not_ready')
  })
})

describe('工具：实盘核验（目录 / 消失 / 文件）', () => {
  it('选中目录 → directory_selected（树节点 path 对目录不带尾斜杠，只能实盘判定）', async () => {
    reportCurrentFile(NOVEL, '正文')
    const payload = parsed(await run(novelAgent()))
    expect(payload.dataUsable).toBe(false)
    expect(payload.reason).toBe('directory_selected')
    expect(payload.path).toBe('正文')
  })

  it('选中路径已消失 → missing（外部删除/移动，不是用户操作问题）', async () => {
    reportCurrentFile(NOVEL, '正文/已删除.txt')
    const payload = parsed(await run(novelAgent()))
    expect(payload.dataUsable).toBe(false)
    expect(payload.reason).toBe('missing')
    expect(payload.message).toBe(C().currentFile.missing)
  })

  it('命中文件 → dataUsable=true，给出 path/name', async () => {
    reportCurrentFile(NOVEL, CHAPTER)
    const payload = parsed(await run(novelAgent()))
    expect(payload).toEqual({ dataUsable: true, path: CHAPTER, name: '第一章.txt' })
  })

  it('output.render 把结果摊平成模型可见文本', () => {
    const rendered = tool.output.render({}, '当前文件：正文/第一章.txt')
    expect(rendered).toEqual([{ type: 'text', text: '当前文件：正文/第一章.txt' }])
  })
})

/**
 * 用户报告复现链：选中的文件被删除后，模型调用本工具拿到的绝不能是那个已删文件。
 * 判据必须是实盘 stat（镜像只记路径的乐观回读不算数）：同一镜像值在删除前后必须换答案。
 */
describe('工具：选中文件被删除后的判据（用户报告复现链）', () => {
  it('先可用、删除后立刻落到 missing（同一镜像值，删除前后答案必须不同）', async () => {
    reportCurrentFile(NOVEL, CHAPTER)
    // 前置确立判别力：文件存在时可用
    expect(parsed(await run(novelAgent())).dataUsable).toBe(true)
    // 删除文件（树删除/外部删除的磁盘效果一致）
    rmSync(join(cwd, CHAPTER))
    const payload = parsed(await run(novelAgent()))
    expect(payload.dataUsable, '已删除的文件不得再被报成可用的当前文件').toBe(false)
    expect(payload.reason).toBe('missing')
    expect(payload).not.toHaveProperty('name')
    expect(payload.message).toBe(C().currentFile.missing)
  })

  it('删除后渲染层陈旧重报同一路径：工具仍按实盘裁决为 missing（镜像不构成缓存）', async () => {
    reportCurrentFile(NOVEL, CHAPTER)
    rmSync(join(cwd, CHAPTER))
    // 陈旧重报（渲染层没察觉删除，路径形状仍合法）：镜像照收，但工具不吃镜像的乐观值
    expect(reportCurrentFile(NOVEL, CHAPTER)).toBe(true)
    const payload = parsed(await run(novelAgent()))
    expect(payload.dataUsable).toBe(false)
    expect(payload.reason).toBe('missing')
  })

  it('删除后同名路径被建成目录：落到 directory_selected（仍不可用，不误报成文件）', async () => {
    reportCurrentFile(NOVEL, CHAPTER)
    rmSync(join(cwd, CHAPTER))
    mkdirSync(join(cwd, CHAPTER), { recursive: true })
    const payload = parsed(await run(novelAgent()))
    expect(payload.dataUsable).toBe(false)
    expect(payload.reason).toBe('directory_selected')
  })

  it('所属目录被整棵删除：missing（不因父目录消失而跌入其它分支）', async () => {
    reportCurrentFile(NOVEL, CHAPTER)
    rmSync(join(cwd, '正文'), { recursive: true, force: true })
    const payload = parsed(await run(novelAgent()))
    expect(payload.dataUsable).toBe(false)
    expect(payload.reason).toBe('missing')
  })

  it('删除后重建同名文件：恢复可用（判据是磁盘实况，不是一次性缓存）', async () => {
    reportCurrentFile(NOVEL, CHAPTER)
    rmSync(join(cwd, CHAPTER))
    expect(parsed(await run(novelAgent())).reason).toBe('missing')
    writeFileSync(join(cwd, CHAPTER), '重建后的正文。', 'utf-8')
    const payload = parsed(await run(novelAgent()))
    expect(payload.dataUsable).toBe(true)
    expect(payload.path).toBe(CHAPTER)
  })
})

/**
 * 触发面钉在 description 里（与技能同一套做法：触发条件写在描述，方法留正文）。
 * 模型只看得到 description，所以「当前内容/当前正文/当前大纲」这类说法必须逐个出现在里面，
 * 否则用户一提「当前正文」模型就无从知道该先调本工具，会凭文件名或章节序号瞎猜。
 */
describe('工具描述携带触发条件', () => {
  it('description 覆盖用户会说的各类「当前」说法', () => {
    for (const phrase of ['当前内容', '当前正文', '当前章节', '当前大纲', '当前设定', '当前档案', '这一章']) {
      expect(tool.description, `触发短语缺失：${phrase}`).toContain(phrase)
    }
  })

  it('description 写明拿不到时必须向用户确认或拒绝，且不得自行挑选文件', () => {
    expect(tool.description).toContain('向用户确认具体文件或拒绝执行')
    expect(tool.description).toContain('不要自行挑选文件')
    expect(tool.description, '必须显式禁止凭文件名/章节序号猜测').toMatch(/猜测/)
  })

  it('description 写明 dataUsable 为 false 即无可用当前文件（模型据此决定下一步）', () => {
    expect(tool.description).toContain('dataUsable')
  })
})
