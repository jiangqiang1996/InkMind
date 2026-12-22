/**
 * global-tools 单测：全局助手专用工具集（仅全局会话可用）的行为契约。
 * - 会话守卫：身份未注册 → 八工具一律返回 EAGENT_SESSION（会话未初始化）。
 *   工具可用性不再由宿主侧词表裁决：清单来自工厂产物本身，可见性由工具绑定表 × 运行期注册表求交
 * - save_draft / list_novels / delegate_task：直调工具（草稿直写/只读清单/委派直做，无确认卡）
 * - create_novel / update_app_settings / update_mcp_config / manage_skills：只创建确认卡
 *   （global-action-store 真实入队），参数校验失败返回中文 EAGENT_* JSON；import_novel 直启动执行卡
 * - list_novels：只读直调；delegate_task：委派直调（global-delegate 桩化）
 *
 * mock 说明：
 * - @deepseek-ai/dsh-tools 的 defineTool 以恒等替换：SDK 包装层会在 execute 前做 JSON Schema
 *   校验并抛 ToolArgsError，而本文件的被测对象是工具自身的防御分支（drafts 条目非对象、
 *   patch 非对象等 schema 拒绝形态），恒等直通才能让这些分支被真实触达；
 *   恒等产物仍具备 name/description/parameters/output/execute（output.render 契约不变）。
 * - node:fs/promises 部分 mock（writeFile/mkdir 默认委托真实实现）：仅用于注入落盘故障。
 * - fs/import-novel 不再需要部分 mock（同名判重随书号解耦删除，draftsRootDir 走真实实现）。
 * - fs/workspace-init 部分 mock：getWorkspaceRoot 指向临时工作空间根。
 * - agent/global-action-store 部分 mock：saveGlobalAction 默认委托真实入队，仅故障用例注入抛错。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp } from 'node:fs/promises'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import type { MockInstance } from 'vitest'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import type * as DshTools from '@deepseek-ai/dsh-tools'
import type * as FsPromises from 'node:fs/promises'
import type * as LoggerModule from '../../../src/main/logger.js'
import type * as WorkspaceInitModule from '../../../src/main/fs/workspace-init.js'
import type * as GlobalActionStoreModule from '../../../src/main/agent/global-action-store.js'
import { setAgentIdentity, type AgentIdentity } from '../../../src/main/agent/dsh-tools.js'
import {
  createSaveDraftTool,
  createCreateNovelTool,
  createCreateScreenplayTool,
  createImportNovelTool,
  createImportPlaceTool,
  createImportFinishTool,
  createListNovelsTool,
  createDelegateTaskTool,
  createUpdateAppSettingsTool,
  createUpdateMcpConfigTool,
  createManageSkillsTool,
  createUpdateToolBindingsTool,
  createFactoryResetTool,
  registerGlobalAssistantTools,
} from '../../../src/main/agent/global-tools.js'
import { createGlobalCapabilityTools } from '../../../src/main/agent/global-capability-tools.js'
import { clearGlobalActions, getGlobalAction, listGlobalActions } from '../../../src/main/agent/global-action-store.js'
import { clearMountedPaths, registerMountedPaths } from '../../../src/main/agent/global-mount-registry.js'
import { C } from '../../../src/shared/app-config.js'
import { INKMIND_DIR } from '../../../src/shared/protocol.js'
import { rmWithRetry } from '../../helpers/cleanup'

// 故障注入委托持有者：默认透传真实实现，用例内以 Once 形态注入 Error / 非 Error 抛出
const holders = vi.hoisted(() => ({
  workspaceRoot: '',
  realWriteFile: null as unknown as (...args: never[]) => Promise<unknown>,
  realMkdir: null as unknown as (...args: never[]) => Promise<unknown>,
  realSaveGlobalAction: null as unknown as (...args: never[]) => unknown,
  mockWriteFile: vi.fn(),
  mockMkdir: vi.fn(),
  mockSaveGlobalAction: vi.fn(),
}))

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

vi.mock('node:fs/promises', async (importOriginal) => {
  const mod = await importOriginal<typeof FsPromises>()
  holders.realWriteFile = mod.writeFile as unknown as (...args: never[]) => Promise<unknown>
  holders.realMkdir = mod.mkdir as unknown as (...args: never[]) => Promise<unknown>
  holders.mockWriteFile.mockImplementation((...args: never[]) => holders.realWriteFile(...args))
  holders.mockMkdir.mockImplementation((...args: never[]) => holders.realMkdir(...args))
  return { ...mod, writeFile: holders.mockWriteFile, mkdir: holders.mockMkdir }
})

vi.mock('../../../src/main/logger.js', async (importOriginal) => {
  const mod = await importOriginal<typeof LoggerModule>()
  return { ...mod, writeLog: vi.fn() }
})

vi.mock('../../../src/main/fs/workspace-init.js', async (importOriginal) => {
  const mod = await importOriginal<typeof WorkspaceInitModule>()
  return { ...mod, getWorkspaceRoot: vi.fn(async () => holders.workspaceRoot || null) }
})


vi.mock('../../../src/main/agent/global-action-store.js', async (importOriginal) => {
  const mod = await importOriginal<typeof GlobalActionStoreModule>()
  holders.realSaveGlobalAction = mod.saveGlobalAction as unknown as (...args: never[]) => unknown
  holders.mockSaveGlobalAction.mockImplementation((...args: never[]) => holders.realSaveGlobalAction(...args))
  return { ...mod, saveGlobalAction: holders.mockSaveGlobalAction }
})

/** 恒等 defineTool 产物的最小契约面（name/output.render/execute） */
interface RawTool {
  name: string
  output: { render: (args: unknown, value: unknown) => Array<{ type: string; text: string }> }
  execute: (args: unknown, exec: ToolRunContext) => Promise<string>
}

function makeAllTools(): RawTool[] {
  return [
    createSaveDraftTool(),
    createCreateNovelTool(),
    createCreateScreenplayTool(),
    createImportNovelTool(),
    createImportPlaceTool(),
    createImportFinishTool(),
    createListNovelsTool(),
    createDelegateTaskTool(),
    createUpdateAppSettingsTool(),
    createUpdateMcpConfigTool(),
    createManageSkillsTool(),
    createUpdateToolBindingsTool(),
    createFactoryResetTool(),
    // 工作空间级能力工具（与对外 MCP 同一份能力清单）
    ...createGlobalCapabilityTools(),
  ] as unknown as RawTool[]
}
const saveDraftTool = createSaveDraftTool() as unknown as RawTool
const createNovelTool = createCreateNovelTool() as unknown as RawTool
const settingsTool = createUpdateAppSettingsTool() as unknown as RawTool
const mcpTool = createUpdateMcpConfigTool() as unknown as RawTool
const skillsTool = createManageSkillsTool() as unknown as RawTool

/** 挂载注册表会话键（与全局身份 scope.sessionId 一致） */
const SESSION = 'sess-global-1'
/** 无身份即拒：与注册表可见性门控同源（工具压根不会出现在未绑定代理的模型目录里） */
const NO_IDENTITY_PAYLOAD = { code: 'EAGENT_SESSION', message: '会话未初始化' }
/** 全局助手的出厂工具名（工厂产物自证，不再有宿主侧词表可对账） */
const GLOBAL_TOOL_NAMES = makeAllTools().map(tool => tool.name)

let agentDir: string
let workspaceRoot: string
let externalDir: string
let logSpy: MockInstance
let warnSpy: MockInstance

function identity(scopeNovelId: string, agentId: string = C().globalAssistant.agentId): AgentIdentity {
  return {
    agentId,
    cwd: workspaceRoot,
    agentDir,
    // hostSurface 与生产同口径（session-manager）：全局会话（novelId = 全局会话键）落列表窗，
    // 小说会话落该书窗口；delegate_task 据此推导调用方会话域（list/novel）
    scope: {
      novelId: scopeNovelId,
      sessionId: SESSION,
      taskId: 'task-1',
      hostSurface: scopeNovelId === C().globalAssistant.sessionId ? 'list' : 'novel',
    },
    allowedTools: [],
  }
}

function globalAgent(): Agent {
  const agent = {} as Agent
  setAgentIdentity(agent, identity(C().globalAssistant.sessionId))
  return agent
}

function novelAgent(): Agent {
  const agent = {} as Agent
  setAgentIdentity(agent, identity('novel-1'))
  return agent
}

function run(tool: RawTool, args: Record<string, unknown>, agent: Agent): Promise<string> {
  return tool.execute(args, { agent } as unknown as ToolRunContext)
}

function parsed(text: string): Record<string, unknown> {
  return JSON.parse(text) as Record<string, unknown>
}

/** 重置委托 mock：清掉上一用例可能残留的 Once 队列，恢复真实实现透传 */
function redelegate(mock: { mockReset: () => void; mockImplementation: (fn: never) => void }, real: unknown): void {
  mock.mockReset()
  mock.mockImplementation(real as never)
}

function draftsRoot(): string {
  return join(agentDir, C().globalAssistant.draftsDir)
}

beforeEach(async () => {
  agentDir = await mkdtemp(join(tmpdir(), 'inkmind-gt-agent-'))
  workspaceRoot = await mkdtemp(join(tmpdir(), 'inkmind-gt-ws-'))
  externalDir = await mkdtemp(join(tmpdir(), 'inkmind-gt-ext-'))
  holders.workspaceRoot = workspaceRoot
  redelegate(holders.mockWriteFile, holders.realWriteFile)
  redelegate(holders.mockMkdir, holders.realMkdir)
  redelegate(holders.mockSaveGlobalAction, holders.realSaveGlobalAction)
  clearGlobalActions()
  clearMountedPaths(SESSION)
  logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
  warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
})

afterEach(async () => {
  logSpy.mockRestore()
  warnSpy.mockRestore()
  clearMountedPaths(SESSION)
  clearGlobalActions()
  await rmWithRetry(agentDir)
  await rmWithRetry(workspaceRoot)
  await rmWithRetry(externalDir)
})
describe('会话守卫与工具清单自证', () => {
  it('身份未注册的调用方调用全部工具一律返回会话未初始化', async () => {
    const stranger = {} as Agent
    for (const tool of makeAllTools()) {
      expect(parsed(await run(tool, {}, stranger))).toEqual(NO_IDENTITY_PAYLOAD)
    }
  })

  it('小说会话身份调用全部工具同样拒绝（无身份即拒，与会话域无关）', async () => {
    const agent = novelAgent()
    // 身份只在「代理实例上是否登记」这一层裁决：绑定了这批工具的小说代理可调用，
    // 未绑定者压根不会拿到工具定义，硬调也只是落到各自的参数/授权分支。
    for (const tool of makeAllTools()) {
      const out = parsed(await run(tool, {}, agent))
      expect(out.code === 'EAGENT_SESSION').toBe(false)
    }
  })

  it('全部工厂产物的 tool.name 互不重复', () => {
    const factoryNames = makeAllTools().map(tool => tool.name)
    expect(factoryNames).toHaveLength(32)
    expect(new Set(factoryNames).size).toBe(32)
  })

  it('全部工具的 output.render 都按 SDK 契约把结果值渲染为文本块', () => {
    for (const tool of makeAllTools()) {
      expect(tool.output.render({}, 'x')).toEqual([{ type: 'text', text: 'x' }])
    }
  })

  it('registerGlobalAssistantTools 逐个注册全部全局工具，返回的 dispose 逐一释放', () => {
    const disposeFns: Array<() => void> = []
    const register = vi.fn((_definition: { name: string }) => {
      const dispose = vi.fn()
      disposeFns.push(dispose)
      return dispose
    })
    const disposeAll = registerGlobalAssistantTools({ tools: { register } } as unknown as Parameters<typeof registerGlobalAssistantTools>[0])
    expect(register).toHaveBeenCalledTimes(GLOBAL_TOOL_NAMES.length)
    const registeredNames = register.mock.calls.map(call => call[0].name)
    expect(registeredNames.sort()).toEqual([...GLOBAL_TOOL_NAMES].sort())
    disposeAll()
    expect(disposeFns).toHaveLength(GLOBAL_TOOL_NAMES.length)
    for (const dispose of disposeFns) expect(dispose).toHaveBeenCalledTimes(1)
  })
})

describe('save_draft 灵感草稿直写', () => {
  it('draftName 缺失或非字符串报 EAGENT_MODEL', async () => {
    const agent = globalAgent()
    for (const draftName of [undefined, 42, '   ']) {
      const out = parsed(await run(saveDraftTool, { draftName, fileName: '世界观.md', content: '设定' }, agent))
      expect(out).toEqual({ code: 'EAGENT_MODEL', message: '缺少 draftName 参数' })
    }
  })

  it('fileName 缺失报 EAGENT_MODEL', async () => {
    const agent = globalAgent()
    const out = parsed(await run(saveDraftTool, { draftName: '构想', fileName: '', content: '设定' }, agent))
    expect(out).toEqual({ code: 'EAGENT_MODEL', message: '缺少 fileName 参数' })
  })

  it('content 非字符串或空白报 EAGENT_MODEL', async () => {
    const agent = globalAgent()
    for (const content of [42, '', '   ']) {
      const out = parsed(await run(saveDraftTool, { draftName: '构想', fileName: 'a.md', content }, agent))
      expect(out).toEqual({ code: 'EAGENT_MODEL', message: 'content 不能为空' })
    }
  })

  it('组名/文件名含路径注入字符报 EAGENT_PATH（分隔符、遍历段、NUL 一律拒绝）', async () => {
    const agent = globalAgent()
    const cases: Array<[string, string, string]> = [
      ['a/b', 'ok.md', 'draftName 含非法字符: a/b'],
      ['.', 'ok.md', 'draftName 含非法字符: .'],
      ['..', 'ok.md', 'draftName 含非法字符: ..'],
      ['组\0名', 'ok.md', 'draftName 含非法字符: 组\0名'],
      ['合法组', 'x<y.md', 'fileName 含非法字符: x<y.md'],
      ['合法组', '..', 'fileName 含非法字符: ..'],
    ]
    for (const [draftName, fileName, message] of cases) {
      const out = parsed(await run(saveDraftTool, { draftName, fileName, content: '设定' }, agent))
      expect(out).toEqual({ code: 'EAGENT_PATH', message })
    }
  })

  it('非文本扩展名拒绝落盘', async () => {
    const agent = globalAgent()
    const out = parsed(await run(saveDraftTool, { draftName: '构想', fileName: '大纲.docx', content: '设定' }, agent))
    expect(out).toEqual({ code: 'EAGENT_PATH', message: '草稿文件仅支持文本扩展名: 大纲.docx' })
  })

  it('成功写入草稿区真实磁盘（组名/文件名去除首尾空白后落盘）', async () => {
    const agent = globalAgent()
    const out = parsed(await run(saveDraftTool, { draftName: '  新书构想  ', fileName: '世界观.md', content: '# 核心设定' }, agent))
    expect(out).toEqual({ ok: true, draftName: '新书构想', fileName: '世界观.md', chars: 6 })
    const file = join(draftsRoot(), '新书构想', '世界观.md')
    expect(readFileSync(file, 'utf-8')).toBe('# 核心设定')
  })

  it('写盘失败按 Error.message 与 String(err) 两种形态回报中文错误', async () => {
    const agent = globalAgent()
    const args = { draftName: '构想', fileName: 'a.md', content: '设定' }
    holders.mockWriteFile.mockRejectedValueOnce(new Error('磁盘配额已满'))
    expect(parsed(await run(saveDraftTool, args, agent))).toEqual({ code: 'EAGENT_MODEL', message: '草稿保存失败: 磁盘配额已满' })
    holders.mockWriteFile.mockRejectedValueOnce('EPERM 原始字符串')
    expect(parsed(await run(saveDraftTool, args, agent))).toEqual({ code: 'EAGENT_MODEL', message: '草稿保存失败: EPERM 原始字符串' })
  })
})

describe('create_novel 建书确认卡', () => {
  it('name 空白串按留空处理（与 description「可留空」契约一致），非字符串非空值仍拒', async () => {
    const agent = globalAgent()
    // 空白串不再报「name 参数无效」：按留空落占位名建卡（此前契约与实现不符诱发模型重试循环）
    const blank = parsed(await run(createNovelTool, { name: '   ' }, agent))
    expect(blank.ok).toBe(true)
    const card = getGlobalAction(blank.actionId as string)
    expect(card?.preview?.[0]).toContain(C().app.untitledNovelName)
    // 非字符串非空值仍拒
    expect(parsed(await run(createNovelTool, { name: 42 }, agent)))
      .toEqual({ code: 'EAGENT_MODEL', message: 'name 参数必须是字符串' })
  })

  it('同名目录存在不再拦截：确认卡照常创建（书号解耦，目录=随机 ID）', async () => {
    mkdirSync(join(workspaceRoot, '星海'))
    const agent = globalAgent()
    const out = parsed(await run(createNovelTool, { name: '星海' }, agent))
    expect(out.ok).toBe(true)
    expect(out.message).toContain('确认卡已创建')
  })

  it('drafts 条目非对象报 EAGENT_MODEL（null 与非对象值两形态）', async () => {
    const agent = globalAgent()
    for (const drafts of [[null], ['字符串条目']]) {
      const out = parsed(await run(createNovelTool, { name: '星海', drafts }, agent))
      expect(out).toEqual({ code: 'EAGENT_MODEL', message: 'drafts 条目必须是对象' })
    }
  })

  it('drafts 条目缺 draftName/fileName/targetPath 任一字段报 EAGENT_MODEL', async () => {
    const agent = globalAgent()
    const entries = [
      { draftName: '', fileName: 'f.md', targetPath: 't.md' },
      { draftName: 'g', fileName: '  ', targetPath: 't.md' },
      { draftName: 'g', fileName: 'f.md', targetPath: '' },
    ]
    for (const entry of entries) {
      const out = parsed(await run(createNovelTool, { name: '星海', drafts: [entry] }, agent))
      expect(out).toEqual({ code: 'EAGENT_MODEL', message: 'drafts 条目缺 draftName/fileName/targetPath' })
    }
  })

  it('author 非字符串报 EAGENT_MODEL；空白串按留空处理、合法值去空白后进卡与预览', async () => {
    const agent = globalAgent()
    expect(parsed(await run(createNovelTool, { name: '星海', author: 42 }, agent)))
      .toEqual({ code: 'EAGENT_MODEL', message: 'author 参数必须是字符串' })
    const blank = parsed(await run(createNovelTool, { name: '星海', author: '   ' }, agent))
    expect(getGlobalAction(blank.actionId as string)?.params).toEqual({ name: '星海', drafts: [] })
    const filled = parsed(await run(createNovelTool, { name: '星海', author: ' 李四 ' }, agent))
    const card = getGlobalAction(filled.actionId as string)
    expect(card?.params).toEqual({ name: '星海', author: '李四', drafts: [] })
    expect(card?.preview).toContain('作者名：李四')
  })

  it('drafts 条目 draftName/fileName 含路径注入字符报 EAGENT_PATH（与 save_draft 同口径）', async () => {
    const agent = globalAgent()
    const cases: Array<[Record<string, string>, string]> = [
      [{ draftName: 'a/b', fileName: 'f.md', targetPath: 't.md' }, 'drafts 条目 draftName 含非法字符: a/b'],
      [{ draftName: '..', fileName: 'f.md', targetPath: 't.md' }, 'drafts 条目 draftName 含非法字符: ..'],
      [{ draftName: 'g', fileName: 'f\0.md', targetPath: 't.md' }, 'drafts 条目 fileName 含非法字符: f\0.md'],
    ]
    for (const [entry, message] of cases) {
      expect(parsed(await run(createNovelTool, { name: '星海', drafts: [entry] }, agent)))
        .toEqual({ code: 'EAGENT_PATH', message })
    }
  })

  it('drafts 条目 targetPath 非安全相对路径报 EAGENT_PATH（穿越段/盘符/绝对路径拒绝）', async () => {
    const agent = globalAgent()
    for (const targetPath of ['../外泄.md', 'C:外泄.md', '/绝对.md']) {
      const out = parsed(await run(createNovelTool, {
        name: '星海',
        drafts: [{ draftName: 'g', fileName: 'f.md', targetPath }],
      }, agent))
      expect(out).toEqual({ code: 'EAGENT_PATH', message: `drafts 条目 targetPath 含非法字符: ${targetPath}` })
    }
  })

  it('drafts 条目 targetPath 指向 .inkmind 配置目录报 EAGENT_PATH（与写车道黑名单同口径）', async () => {
    const agent = globalAgent()
    for (const targetPath of ['.inkmind/constants.json', '.InkMind/agents/tool-bindings.json']) {
      const out = parsed(await run(createNovelTool, {
        name: '星海',
        drafts: [{ draftName: 'g', fileName: 'f.md', targetPath }],
      }, agent))
      expect(out).toEqual({ code: 'EAGENT_PATH', message: `drafts 条目 targetPath 不能指向 ${INKMIND_DIR} 配置目录: ${targetPath}` })
    }
  })

  it('草稿文件不存在时报 EAGENT_PATH 并提示先 save_draft', async () => {
    const agent = globalAgent()
    const out = parsed(await run(createNovelTool, {
      name: '星海',
      drafts: [{ draftName: '构想', fileName: '不存在.md', targetPath: '设计/x.md' }],
    }, agent))
    expect(out).toEqual({ code: 'EAGENT_PATH', message: '草稿不存在，请先用 save_draft 保存: 构想/不存在.md' })
  })

  it('草稿映射成功入队：卡片 kind/params/preview 与出厂标签一致（预览不按篇幅分支）', async () => {
    mkdirSync(join(draftsRoot(), '构想'), { recursive: true })
    writeFileSync(join(draftsRoot(), '构想', '世界观.md'), '设定', 'utf-8')
    const agent = globalAgent()
    const drafts = [{ draftName: '构想', fileName: '世界观.md', targetPath: '设计/世界观/核心设定.md' }]
    const out = parsed(await run(createNovelTool, { name: '星海', drafts }, agent))
    expect(out.ok).toBe(true)
    expect(out.label).toBe(C().globalAssistant.confirmCardLabels.createNovel)
    const card = getGlobalAction(out.actionId as string)
    expect(card).not.toBeNull()
    expect(card?.kind).toBe('createNovel')
    expect(card?.params).toEqual({ name: '星海', drafts })
    // 预览只有书名一行，无长短篇后缀
    expect(card?.preview).toEqual([
      '书名：星海',
      '草稿复制：1 个文件',
      '  构想/世界观.md → 设计/世界观/核心设定.md',
    ])
  })

  it('drafts 非数组回退为空草稿：preview 呈现「创建空书」', async () => {
    const agent = globalAgent()
    const out = parsed(await run(createNovelTool, { name: '星海', drafts: '不是数组' }, agent))
    const card = getGlobalAction(out.actionId as string)
    expect(card?.params).toEqual({ name: '星海', drafts: [] })
    expect(card?.preview).toEqual(['书名：星海', '草稿：无（创建空书）'])
  })

  it('initialTask.skillIds 元素非字符串/空白即拒；合法元素去空白入卡，空数组不落键', async () => {
    const agent = globalAgent()
    const initialTask = { agentId: 'novel-writer', task: '撰写总纲' }
    for (const skillIds of [[42, 'outline'], ['  ']]) {
      const out = parsed(await run(createNovelTool, { initialTask: { ...initialTask, skillIds } }, agent))
      expect(out).toEqual({ code: 'EAGENT_MODEL', message: 'initialTask.skillIds 含非字符串或空白条目' })
    }
    const empty = parsed(await run(createNovelTool, { initialTask: { ...initialTask, skillIds: [] } }, agent))
    expect(getGlobalAction(empty.actionId as string)?.params)
      .toEqual({ drafts: [], initialTask })
    const filled = parsed(await run(createNovelTool, {
      initialTask: { ...initialTask, skillIds: [' import-novel ', 'outline'] },
    }, agent))
    expect(getGlobalAction(filled.actionId as string)?.params)
      .toEqual({ drafts: [], initialTask: { ...initialTask, skillIds: ['import-novel', 'outline'] } })
  })

  it('确认卡存储故障按 Error 与非 Error 两形态回报', async () => {
    const agent = globalAgent()
    const args = { name: '故障书' }
    holders.mockSaveGlobalAction.mockImplementationOnce(() => { throw new Error('卡片存储已满') })
    expect(parsed(await run(createNovelTool, args, agent)))
      .toEqual({ code: 'EAGENT_MODEL', message: '创建小说确认卡失败: 卡片存储已满' })
    holders.mockSaveGlobalAction.mockImplementationOnce(() => { throw '存储字符串故障' })
    expect(parsed(await run(createNovelTool, args, agent)))
      .toEqual({ code: 'EAGENT_MODEL', message: '创建小说确认卡失败: 存储字符串故障' })
  })
})

describe('update_app_settings 设置覆盖层确认卡', () => {
  it('patch 缺失、非对象或数组报 EAGENT_MODEL', async () => {
    const agent = globalAgent()
    for (const patch of [undefined, '字符串', [1], null]) {
      const out = parsed(await run(settingsTool, { patch }, agent))
      expect(out).toEqual({ code: 'EAGENT_MODEL', message: 'patch 必须是 JSON 对象' })
    }
  })

  it('patch 空对象报 EAGENT_MODEL', async () => {
    const agent = globalAgent()
    expect(parsed(await run(settingsTool, { patch: {} }, agent)))
      .toEqual({ code: 'EAGENT_MODEL', message: 'patch 不能为空' })
  })

  it('受保护顶级键拒绝修改（顶级键取自 protectedConfigKeys 单一来源）', async () => {
    const agent = globalAgent()
    const top = C().globalAssistant.protectedConfigKeys[0]
    const out = parsed(await run(settingsTool, { patch: { [`${top}.any`]: 'x' } }, agent))
    expect(out).toEqual({ code: 'EAGENT_PERM', message: `键 ${top}.any 属受保护配置（${top}），拒绝修改` })
  })

  it('空键与含空段的点路径报「键路径无效」', async () => {
    const agent = globalAgent()
    expect(parsed(await run(settingsTool, { patch: { 'a..b': 1 } }, agent)))
      .toEqual({ code: 'EAGENT_MODEL', message: '键路径无效: a..b' })
    expect(parsed(await run(settingsTool, { patch: { '': 1 } }, agent)))
      .toEqual({ code: 'EAGENT_MODEL', message: '键路径无效: ' })
  })

  it('成功入队：preview 呈现现有键当前值；未知键整体拒绝（不再静默成死键）', async () => {
    const agent = globalAgent()
    const out = parsed(await run(settingsTool, { patch: { 'skillScript.timeoutMs': 30000 } }, agent))
    expect(out.ok).toBe(true)
    expect(out.keys).toEqual(['skillScript.timeoutMs'])
    expect(out.label).toBe(C().globalAssistant.confirmCardLabels.updateSettings)
    const card = getGlobalAction(out.actionId as string)
    expect(card?.kind).toBe('updateSettings')
    expect(card?.params).toEqual({ patch: { 'skillScript.timeoutMs': 30000 } })
    expect(card?.preview).toEqual([
      `skillScript.timeoutMs: ${JSON.stringify(C().skillScript.timeoutMs)} → 30000`,
    ])
    // 未知键（含标量下钻越界）即拒：拼错键不得静默写入死键
    for (const key of ['no.such.key', 'skillScript.timeoutMs.deeper']) {
      expect(parsed(await run(settingsTool, { patch: { [key]: 'v' } }, agent)))
        .toEqual({ code: 'EAGENT_MODEL', message: `键不存在: ${key}（请核对配置键拼写；不支持新增键）` })
    }
  })

  it('超长值 preview 按 actionPreviewMaxChars 截断并加省略号', async () => {
    const agent = globalAgent()
    const max = C().globalAssistant.actionPreviewMaxChars
    const value = 'x'.repeat(max + 50)
    // 键须为字符串类型（形态预检会把 string patch 到内置 number 键判为不符而拒绝出卡）
    const out = parsed(await run(settingsTool, { patch: { 'theme.darkBackground': value } }, agent))
    const card = getGlobalAction(out.actionId as string)
    expect(card?.preview).toEqual([
      `theme.darkBackground: ${JSON.stringify(C().theme.darkBackground)} → ${JSON.stringify(value).slice(0, max)}…`,
    ])
  })

  it('对象值内嵌的装载期安全锚点与危险原型键在建卡侧同样拒绝', async () => {
    const agent = globalAgent()
    expect(parsed(await run(settingsTool, { patch: { agents: { webToolNames: ['x'] } } }, agent)))
      .toEqual({ code: 'EAGENT_PERM', message: '键 agents 属受保护配置（agents），拒绝修改' })
    const dangerous = JSON.parse('{"theme":{"__proto__":{"polluted":true}}}') as Record<string, unknown>
    expect(parsed(await run(settingsTool, { patch: dangerous }, agent)))
      .toEqual({ code: 'EAGENT_PERM', message: '键 theme.__proto__ 含危险段（__proto__/constructor/prototype），拒绝修改' })
  })

  it('新值形态预检：null/缺失值、数组与对象形态、未知键、标量类型不符一律拒绝出卡', async () => {
    const agent = globalAgent()
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ 'theme.darkBackground': null }, 'theme.darkBackground：不允许 null/缺失'],
      [{ theme: 'dark' }, 'theme：需要对象形态'],
      [{ theme: ['dark'] }, 'theme：需要对象形态'],
      [{ theme: { nope: '#000' } }, 'theme.nope：内置配置无此键'],
      [{ theme: { darkBackground: 5 } }, 'theme.darkBackground：类型 number 与内置 string 不符'],
      [{ 'skillScript.timeoutMs': '30000' }, 'skillScript.timeoutMs：类型 string 与内置 number 不符'],
      // 数组类键：非数组形态与元素类型不符（用非受保护命名空间的数组键，受保护段在建卡侧已被先行拒绝）
      [{ 'theme.palettes': 'ink' }, 'theme.palettes：需要数组形态'],
      [{ 'theme.palettes': [123] }, 'theme.palettes[0]：类型 number 与内置 string 不符'],
      [{ 'theme.palettes': ['ink', 5] }, 'theme.palettes[1]：类型 number 与内置 string 不符'],
    ]
    for (const [patch, mismatch] of cases) {
      expect(parsed(await run(settingsTool, { patch }, agent)))
        .toEqual({ code: 'EAGENT_MODEL', message: `新值形态与当前配置不符（${mismatch}），请修正后重试` })
    }
  })

  it('新值形态预检：数字域、正则可编译与数组元素键在落盘前即拒（与 mergeOverride 同源判定）', async () => {
    const agent = globalAgent()
    // 数字域：负数/NaN/Infinity 会被落盘侧 mergeOverride 拒绝（此前预检放行、卡片建得出）
    expect(parsed(await run(settingsTool, { patch: { 'skillScript.timeoutMs': -1 } }, agent))).toEqual({
      code: 'EAGENT_MODEL',
      message: '新值形态与当前配置不符（skillScript.timeoutMs：数值必须为非负有限数），请修正后重试',
    })
    // 正则规格：形态对但不可编译（落盘侧回退内置、此前卡片照样建出并回执「设置已更新」）
    const regexOut = parsed(await run(settingsTool, { patch: { 'customAgent.idPattern': { pattern: '(' } } }, agent))
    expect(regexOut.code).toBe('EAGENT_MODEL')
    expect(regexOut.message).toContain('customAgent.idPattern：不是合法正则（')
    // 数组元素键：deepSetPatch 不支持下标写入，显式拒绝而不是落盘被静默回退
    expect(parsed(await run(settingsTool, { patch: { 'theme.palettes.0': 'ink' } }, agent))).toEqual({
      code: 'EAGENT_MODEL',
      message: '键路径穿过数组元素，不支持按下标修改: theme.palettes.0',
    })
    expect(listGlobalActions()).toEqual([])
  })

  it('内置无此键：patch 直接拒绝（键不存在，不支持新增键）', async () => {
    // limits.defaultReasoningEfforts 是旧思考档位机制的遗物，出厂真源已删除；
    // 设置工具对未知键的预检在「键不存在」处拒绝（strictUnknownKeys 同口径的显式报错面）
    const agent = globalAgent()
    const deadKey = 'theme.defaultReasoningEfforts.off'
    const out = parsed(await run(settingsTool, { patch: { [deadKey]: null } }, agent))
    expect(out.code).toBe('EAGENT_MODEL')
    expect(out.message).toContain('键不存在')
    expect(listGlobalActions()).toEqual([])
  })

  it('装载期安全锚点（agents.webToolNames）在建卡侧就拒：不得出卡后被落盘静默回退', async () => {
    // 此前只查 globalAssistant.protectedConfigKeys（顶级段），agents.webToolNames 这类嵌套锚点漏网：
    // 卡片建得出 → 落盘被 mergeOverride 静默回退 → 执行器仍回执「设置已更新」，模型与用户双双误信生效。
    const agent = globalAgent()
    for (const key of ['agents.webToolNames', 'agents.webToolNames.0', 'ipcChannels', 'ipcChannels.agentChat', 'approval.autoReviewMaxTokens', 'limits.readMaxBytes']) {
      const out = parsed(await run(settingsTool, { patch: { [key]: ['x'] } }, agent))
      expect(out.code, key).toBe('EAGENT_PERM')
      expect(out.message, key).toContain('拒绝修改')
    }
    for (const key of ['writing.writingPolicyInstruction', 'fileOutputInstructions']) {
      const out = parsed(await run(settingsTool, { patch: { [key]: 'x' } }, agent))
      expect(out, key).toEqual({ code: 'EAGENT_PERM', message: `键 ${key} 属装载期安全锚点，拒绝修改` })
    }
    // 形态不符不再有机会被报出（锚点检查先行），锚点自身与其深层键一律拒
    expect(parsed(await run(settingsTool, { patch: { 'agents.webToolNames': [1] } }, agent)).code).toBe('EAGENT_PERM')
  })

  it('新值形态预检：未知键拒绝、内置空数组放行任意元素；合法 patch 入卡进预览', async () => {
    const agent = globalAgent()
    const unknownKey = 'theme.defaultReasoningEfforts.off'
    expect(parsed(await run(settingsTool, { patch: { [unknownKey]: 5 } }, agent)))
      .toEqual({ code: 'EAGENT_MODEL', message: `键不存在: ${unknownKey}（请核对配置键拼写；不支持新增键）` })
    const patch = {
      'characterGraph.genderOptions': ['任意元素'],
      // 内置非空数组（元素全合法）走完逐元素校验：与「元素类型不符」成对的通过分支
      'theme.palettes': ['ink'],
      theme: { darkBackground: '#000000' },
    }
    const out = parsed(await run(settingsTool, { patch }, agent))
    expect(out.ok).toBe(true)
    expect(out.keys).toEqual(['characterGraph.genderOptions', 'theme.palettes', 'theme'])
    const card = getGlobalAction(out.actionId as string)
    expect(card?.params).toEqual({ patch })
    expect(card?.preview).toEqual([
      `characterGraph.genderOptions: ${JSON.stringify(C().characterGraph.genderOptions)} → ${JSON.stringify(['任意元素'])}`,
      `theme.palettes: ${JSON.stringify(C().theme.palettes)} → ${JSON.stringify(['ink'])}`,
      `theme: ${JSON.stringify(C().theme)} → ${JSON.stringify({ darkBackground: '#000000' })}`,
    ])
  })

  it('键含 __proto__/constructor/prototype 危险段报 EAGENT_PERM（原型污染防御，不落卡）', async () => {
    const agent = globalAgent()
    for (const key of ['__proto__.polluted', 'theme.constructor', 'theme.__proto__', 'theme.prototype.x']) {
      expect(parsed(await run(settingsTool, { patch: { [key]: 1 } }, agent)))
        .toEqual({ code: 'EAGENT_PERM', message: `键 ${key} 含危险段（__proto__/constructor/prototype），拒绝修改` })
    }
  })

  it('确认卡存储故障按 Error 与非 Error 两形态回报', async () => {
    const agent = globalAgent()
    const args = { patch: { 'skillScript.timeoutMs': 30000 } }
    holders.mockSaveGlobalAction.mockImplementationOnce(() => { throw new Error('卡片存储已满') })
    expect(parsed(await run(settingsTool, args, agent)))
      .toEqual({ code: 'EAGENT_MODEL', message: '设置修改确认卡失败: 卡片存储已满' })
    holders.mockSaveGlobalAction.mockImplementationOnce(() => { throw '存储字符串故障' })
    expect(parsed(await run(settingsTool, args, agent)))
      .toEqual({ code: 'EAGENT_MODEL', message: '设置修改确认卡失败: 存储字符串故障' })
  })
})

describe('update_mcp_config MCP 配置确认卡', () => {
  it('content 非字符串或空白报 EAGENT_MODEL', async () => {
    const agent = globalAgent()
    for (const content of [42, '', '   ']) {
      const out = parsed(await run(mcpTool, { content }, agent))
      expect(out).toEqual({ code: 'EAGENT_MODEL', message: 'content 不能为空' })
    }
  })

  it('坏 JSON 报 EAGENT_CONFIG 并附解析错误信息', async () => {
    const agent = globalAgent()
    const out = parsed(await run(mcpTool, { content: '{ 损坏' }, agent))
    expect(out.code).toBe('EAGENT_CONFIG')
    expect(out.message).toMatch(/^content 不是合法 JSON: /)
  })

  it('JSON.parse 抛非 Error 时按 String(err) 透传', async () => {
    const agent = globalAgent()
    const parseSpy = vi.spyOn(JSON, 'parse').mockImplementationOnce((() => { throw '解析器字符串故障' }) as never)
    const text = await run(mcpTool, { content: '{"servers":{}}' }, agent)
    parseSpy.mockRestore()
    expect(parsed(text)).toEqual({ code: 'EAGENT_CONFIG', message: 'content 不是合法 JSON: 解析器字符串故障' })
  })

  it('parsed 非对象（数组/字符串/null）报「缺少 servers 对象」', async () => {
    const agent = globalAgent()
    for (const content of ['[1,2]', '"str"', 'null']) {
      const out = parsed(await run(mcpTool, { content }, agent))
      expect(out).toEqual({ code: 'EAGENT_CONFIG', message: 'content 缺少 servers 对象' })
    }
  })

  it('servers 缺失、非对象或数组报「缺少 servers 对象」', async () => {
    const agent = globalAgent()
    for (const content of ['{}', '{"servers":5}', '{"servers":[]}', '{"servers":null}']) {
      const out = parsed(await run(mcpTool, { content }, agent))
      expect(out).toEqual({ code: 'EAGENT_CONFIG', message: 'content 缺少 servers 对象' })
    }
  })

  it('成功入队：服务器键名进 preview，params 保留原始 content', async () => {
    const agent = globalAgent()
    const content = JSON.stringify({ servers: { deepwiki: { command: 'npx' }, 'file-system': { command: 'node' } } })
    const out = parsed(await run(mcpTool, { content }, agent))
    expect(out.ok).toBe(true)
    expect(out.servers).toEqual(['deepwiki', 'file-system'])
    expect(out.label).toBe(C().globalAssistant.confirmCardLabels.updateMcp)
    const card = getGlobalAction(out.actionId as string)
    expect(card?.kind).toBe('updateMcp')
    expect(card?.params).toEqual({ content })
    expect(card?.preview).toEqual(['服务器：deepwiki、file-system', content])
  })

  it('空 servers 对象入队：preview 呈现「清空全部」', async () => {
    const agent = globalAgent()
    const content = '{"servers":{}}'
    const out = parsed(await run(mcpTool, { content }, agent))
    expect(out.servers).toEqual([])
    const card = getGlobalAction(out.actionId as string)
    expect(card?.preview?.[0]).toBe('服务器：（清空全部）')
  })

  it('超长 content 的 preview 按 actionPreviewMaxChars 截断', async () => {
    const agent = globalAgent()
    const max = C().globalAssistant.actionPreviewMaxChars
    const content = JSON.stringify({ servers: { pad: { command: 'y'.repeat(max + 100) } } })
    const out = parsed(await run(mcpTool, { content }, agent))
    const card = getGlobalAction(out.actionId as string)
    expect(card?.preview?.[1]).toBe(`${content.slice(0, max)}…`)
  })

  it('确认卡存储故障按 Error 与非 Error 两形态回报', async () => {
    const agent = globalAgent()
    const args = { content: '{"servers":{}}' }
    holders.mockSaveGlobalAction.mockImplementationOnce(() => { throw new Error('卡片存储已满') })
    expect(parsed(await run(mcpTool, args, agent)))
      .toEqual({ code: 'EAGENT_MODEL', message: 'MCP 配置确认卡失败: 卡片存储已满' })
    holders.mockSaveGlobalAction.mockImplementationOnce(() => { throw '存储字符串故障' })
    expect(parsed(await run(mcpTool, args, agent)))
      .toEqual({ code: 'EAGENT_MODEL', message: 'MCP 配置确认卡失败: 存储字符串故障' })
  })
})

describe('manage_skills 技能管理确认卡', () => {
  it('operation 非法报 EAGENT_MODEL', async () => {
    const agent = globalAgent()
    for (const operation of ['destroy', '', 42]) {
      const out = parsed(await run(skillsTool, { operation }, agent))
      expect(out).toEqual({ code: 'EAGENT_MODEL', message: 'operation 必须是 install / uninstall / bind / create' })
    }
  })

  // create：对话里新建技能并可同时绑定给指定代理（一次对话完成「建技能 + 绑定」）
  it('create 缺 id / id 非法 / 缺正文 / 正文超限分别按各自原因拒绝', async () => {
    const agent = globalAgent()
    expect(parsed(await run(skillsTool, { operation: 'create', content: '正文' }, agent)))
      .toEqual({ code: 'EAGENT_MODEL', message: '缺少 id 参数（技能 ID，kebab-case）' })
    expect(parsed(await run(skillsTool, { operation: 'create', id: 'Bad_ID', content: '正文' }, agent)))
      .toEqual({ code: 'EAGENT_MODEL', message: '技能 ID 无效（只允许小写字母、数字与连字符）' })
    expect(parsed(await run(skillsTool, { operation: 'create', id: 'ok-id' }, agent)))
      .toEqual({ code: 'EAGENT_MODEL', message: '缺少 content 参数（SKILL.md 正文）' })
    const limit = C().skills.create.maxContentChars
    expect(parsed(await run(skillsTool, { operation: 'create', id: 'ok-id', content: '字'.repeat(limit + 1) }, agent)))
      .toEqual({ code: 'EAGENT_MODEL', message: `技能正文超过 ${limit} 字符上限` })
    expect(parsed(await run(skillsTool, { operation: 'create', id: 'ok-id', content: '正文' }, agent)))
      .toEqual({ code: 'EAGENT_MODEL', message: '缺少 description 参数（写清什么情况下应使用该技能）' })
  })

  it('create bindAgentIds 元素形态非法即拒绝（静默过滤会悄悄丢掉绑定目标）', async () => {
    const agent = globalAgent()
    const out = parsed(await run(skillsTool, {
      operation: 'create',
      id: 'ok-id',
      projectKind: 'novel',
      description: '测试技能',
      content: '正文',
      bindAgentIds: ['novel-writer', 42],
    }, agent))
    expect(out).toEqual({ code: 'EAGENT_MODEL', message: 'bindAgentIds 必须是字符串数组' })
  })

  it('create 成功建卡：预览行含技能名、正文长度与绑定目标', async () => {
    const agent = globalAgent()
    const out = parsed(await run(skillsTool, {
      operation: 'create',
      id: 'plot-doctor',
      projectKind: 'novel',
      name: '情节体检',
      description: '逐章检查因果链时使用',
      content: '逐章检查因果链。',
      bindAgentIds: ['novel-writer'],
    }, agent))
    expect(out.ok).toBe(true)
    const card = getGlobalAction(out.actionId as string)
    expect(card?.params).toMatchObject({ operation: 'create', id: 'plot-doctor', name: '情节体检', bindAgentIds: ['novel-writer'] })
    expect(card?.preview).toEqual([
      '新建技能：plot-doctor（情节体检，分类：novel）',
      '并绑定到代理：novel-writer',
      '正文长度：8 字符',
    ])
  })

  it('create 支持 common 通用技能分类；非法分类拒绝', async () => {
    const agent = globalAgent()
    const out = parsed(await run(skillsTool, {
      operation: 'create',
      id: 'common-skill',
      projectKind: 'common',
      description: '通用技能',
      content: '正文',
    }, agent))
    expect(out.ok).toBe(true)
    const card = getGlobalAction(out.actionId as string)
    expect(card?.params).toMatchObject({ operation: 'create', projectKind: 'common' })
    expect(card?.preview?.[0]).toContain('分类：common')
    expect(parsed(await run(skillsTool, {
      operation: 'create',
      id: 'bad-kind',
      projectKind: 'shared',
      description: 'x',
      content: 'x',
    }, agent))).toEqual({ code: 'EAGENT_MODEL', message: 'projectKind 必须是 common / novel / screenplay / global 之一' })
  })

  it('create files 多文件结构：附加文件随确认卡入队，预览给出数量与路径', async () => {
    const agent = globalAgent()
    const out = parsed(await run(skillsTool, {
      operation: 'create',
      id: 'multi-file-skill',
      projectKind: 'novel',
      name: '多文件技能',
      description: '多文件技能示例',
      content: '按 references/清单.md 执行，并运行 scripts/token.mjs。',
      files: [
        { path: 'references/清单.md', content: '# 清单\n\n- 第一步\n' },
        { path: 'scripts/token.mjs', content: "console.log('TOKEN')\n" },
      ],
      bindAgentIds: ['novel-writer'],
    }, agent))
    expect(out.ok).toBe(true)
    const card = getGlobalAction(out.actionId as string)
    expect(card?.params).toMatchObject({
      operation: 'create',
      id: 'multi-file-skill',
      files: [
        { path: 'references/清单.md', content: '# 清单\n\n- 第一步\n' },
        { path: 'scripts/token.mjs', content: "console.log('TOKEN')\n" },
      ],
    })
    expect(card?.preview).toContain('附加文件：2 个（references/清单.md、scripts/token.mjs）')
  })

  it('create files 参数形态与路径越界一律在建卡前拒绝（不浪费确认卡）', async () => {
    const agent = globalAgent()
    const base = { operation: 'create', id: 'bad-files', projectKind: 'novel', description: '文件校验', content: '正文' }
    const cases: Array<[unknown, string]> = [
      ['not-array', 'files 必须是 {path, content} 数组'],
      [[42], 'files[0] 必须是 {path, content} 对象'],
      [[{ path: 'references/a.md' }], 'files[0] 的 path 与 content 都必须是字符串'],
      [[{ path: '../escape.md', content: 'x' }], '技能文件路径无效: ../escape.md'],
      [[{ path: 'SKILL.md', content: 'x' }], '技能文件 SKILL.md 由宿主生成，不能通过 files 写入'],
      [[{ path: 'references/a<b.md', content: 'x' }], '技能文件路径包含非法字符: references/a<b.md'],
      [[{ path: 'references/a.md', content: 'x' }, { path: 'REFERENCES\\A.md', content: 'y' }], '技能文件重复: REFERENCES/A.md'],
      [[{ path: 'references/a.md', content: 'x'.repeat(C().skills.create.maxFileChars + 1) }],
        `技能文件超过 ${C().skills.create.maxFileChars} 字符上限: references/a.md`],
      [[
        { path: 'references/a.md', content: 'x'.repeat(C().skills.create.maxFileChars) },
        { path: 'references/b.md', content: 'x'.repeat(C().skills.create.maxFileChars) },
        { path: 'references/c.md', content: 'x'.repeat(C().skills.create.maxFileChars) },
        { path: 'references/d.md', content: 'x' },
      ], `技能附加文件合计超过 ${C().skills.create.maxTotalChars} 字符上限`],
    ]
    for (const [files, message] of cases) {
      expect(parsed(await run(skillsTool, { ...base, files }, agent))).toEqual({ code: 'EAGENT_MODEL', message })
    }
    // 数量闸门取工厂常量：附加文件超过上限时整卡拒绝
    const tooMany = Array.from({ length: C().skills.create.maxFiles + 1 }, (_, index) => ({
      path: `references/${index}.md`, content: 'x',
    }))
    expect(parsed(await run(skillsTool, { ...base, files: tooMany }, agent)))
      .toEqual({ code: 'EAGENT_MODEL', message: `技能附加文件数量超过上限（${C().skills.create.maxFiles}）` })
  })

  it('install 缺 sourceDir 或相对路径分别报 EAGENT_MODEL / EAGENT_PATH', async () => {
    const agent = globalAgent()
    expect(parsed(await run(skillsTool, { operation: 'install' }, agent)))
      .toEqual({ code: 'EAGENT_MODEL', message: '缺少 sourceDir 参数' })
    expect(parsed(await run(skillsTool, { operation: 'install', sourceDir: 'skills/pack' }, agent)))
      .toEqual({ code: 'EAGENT_PATH', message: 'sourceDir 仅接受绝对路径: skills/pack' })
  })

  it('install 未挂载目录拒绝并引导用户添加', async () => {
    const agent = globalAgent()
    const dir = join(externalDir, '未挂载技能')
    const out = parsed(await run(skillsTool, { operation: 'install', sourceDir: dir }, agent))
    expect(out).toEqual({
      code: 'EAGENT_PATH',
      message: `目录未在本会话挂载，请引导用户通过「添加外部文件」选择该目录: ${dir}`,
    })
  })

  // 判定顺序（src/main/agent/global-tools.ts）：先过挂载门（dirRoots 授权，祖先不授权），
  // 再做目录形态 stat 复核。不存在的路径在挂载门就被拒（realpath 不可解析即无授权），
  // stat 复核的「不存在」形态只能来自「登记为授权根之后目录消失」。
  it('install 挂载根下的不存在路径：挂载门先拒（stat 复核不可达）', async () => {
    // 挂载根由「挂载文件所在目录」落位：登记 externalDir 下的一个文件即可授权该层
    const mountedFile = join(externalDir, 'notes.md')
    writeFileSync(mountedFile, '草稿笔记', 'utf-8')
    registerMountedPaths(SESSION, [mountedFile])
    const ghost = join(externalDir, 'ghost-skill')
    const agent = globalAgent()
    const out = parsed(await run(skillsTool, { operation: 'install', sourceDir: ghost }, agent))
    expect(out).toEqual({
      code: 'EAGENT_PATH',
      message: `目录未在本会话挂载，请引导用户通过「添加外部文件」选择该目录: ${ghost}`,
    })
  })

  it('install 已挂载但源路径是文件：stat 复核拒（非目录形态）', async () => {
    // 文件落在已授权层之下：挂载门放行，目录形态复核兜住（非目录源安装注定失败）
    const mountedFile = join(externalDir, 'notes.md')
    writeFileSync(mountedFile, '草稿笔记', 'utf-8')
    registerMountedPaths(SESSION, [mountedFile])
    const agent = globalAgent()
    const out = parsed(await run(skillsTool, { operation: 'install', sourceDir: mountedFile }, agent))
    expect(out).toEqual({ code: 'EAGENT_PATH', message: `技能源路径不存在或不是目录: ${mountedFile}` })
  })

  it('install 已挂载目录在请求前消失：stat 复核拒（不存在形态）', async () => {
    // 登记时是真实目录（自身落为授权根），请求前被移除：挂载门按键放行，stat 抛错即拒
    const skillDir = join(externalDir, 'vanished-pack')
    mkdirSync(skillDir)
    writeFileSync(join(skillDir, 'SKILL.md'), '# 技能', 'utf-8')
    registerMountedPaths(SESSION, [skillDir])
    rmSync(skillDir, { recursive: true, force: true })
    const agent = globalAgent()
    const out = parsed(await run(skillsTool, { operation: 'install', sourceDir: skillDir }, agent))
    expect(out).toEqual({ code: 'EAGENT_PATH', message: `技能源路径不存在或不是目录: ${skillDir}` })
  })

  it('install 成功：目录内已挂载文件经祖先命中放行并入队', async () => {
    const skillDir = join(externalDir, 'skill-pack')
    mkdirSync(skillDir)
    writeFileSync(join(skillDir, 'SKILL.md'), '# 技能', 'utf-8')
    registerMountedPaths(SESSION, [join(skillDir, 'SKILL.md')])
    const agent = globalAgent()
    const out = parsed(await run(skillsTool, { operation: 'install', sourceDir: skillDir }, agent))
    expect(out.ok).toBe(true)
    expect(out.label).toBe(C().globalAssistant.confirmCardLabels.manageSkills)
    const card = getGlobalAction(out.actionId as string)
    expect(card?.kind).toBe('manageSkills')
    // sessionId 随卡携带：执行期据此重跑挂载授权复核（建卡到确认之间的时间窗内挂载可失效）
    expect(card?.params).toEqual({ operation: 'install', sourceDir: skillDir, sessionId: SESSION })
    expect(card?.preview).toEqual([`从目录安装技能：${skillDir}`])
  })

  it('uninstall 缺 skillId 报 EAGENT_MODEL；成功入队呈现卸载目标', async () => {
    const agent = globalAgent()
    expect(parsed(await run(skillsTool, { operation: 'uninstall' }, agent)))
      .toEqual({ code: 'EAGENT_MODEL', message: '缺少 skillId 参数' })
    const out = parsed(await run(skillsTool, { operation: 'uninstall', skillId: 'pack-a' }, agent))
    const card = getGlobalAction(out.actionId as string)
    expect(card?.params).toEqual({ operation: 'uninstall', skillId: 'pack-a' })
    expect(card?.preview).toEqual(['卸载技能：pack-a'])
  })

  it('bind 缺 agentId 报 EAGENT_MODEL；skillIds 非数组报「必须是字符串数组」', async () => {
    const agent = globalAgent()
    expect(parsed(await run(skillsTool, { operation: 'bind' }, agent)))
      .toEqual({ code: 'EAGENT_MODEL', message: '缺少 agentId 参数' })
    for (const skillIds of ['不是数组', undefined]) {
      const out = parsed(await run(skillsTool, { operation: 'bind', agentId: 'novel-writer', skillIds }, agent))
      expect(out).toEqual({ code: 'EAGENT_MODEL', message: 'skillIds 必须是字符串数组（空数组 = 全部解绑）' })
    }
  })

  it('bind：非字符串/空白条目整体拒绝（不再静默过滤成全量解绑）；合法条目去除首尾空白', async () => {
    const agent = globalAgent()
    // 静默过滤会把 [42] 转译成空数组 = 全量解绑（破坏性语义转译）：形态不符即拒
    expect(parsed(await run(skillsTool, {
      operation: 'bind',
      agentId: 'novel-writer',
      skillIds: [42, 'pack-a'],
    }, agent))).toEqual({ code: 'EAGENT_MODEL', message: 'skillIds 含非字符串或空白条目，请核对技能 ID 清单' })
    expect(parsed(await run(skillsTool, {
      operation: 'bind',
      agentId: 'novel-writer',
      skillIds: ['  ', 'pack-a'],
    }, agent))).toEqual({ code: 'EAGENT_MODEL', message: 'skillIds 含非字符串或空白条目，请核对技能 ID 清单' })
    const out = parsed(await run(skillsTool, {
      operation: 'bind',
      agentId: 'novel-writer',
      skillIds: [' pack-a ', 'pack-b'],
    }, agent))
    const card = getGlobalAction(out.actionId as string)
    expect(card?.params).toEqual({ operation: 'bind', agentId: 'novel-writer', skillIds: ['pack-a', 'pack-b'] })
    expect(card?.preview).toEqual(['代理 novel-writer 的技能绑定设为：pack-a、pack-b'])
  })

  it('bind 空数组成功：preview 呈现「全部解绑」', async () => {
    const agent = globalAgent()
    const out = parsed(await run(skillsTool, { operation: 'bind', agentId: 'novel-writer', skillIds: [] }, agent))
    const card = getGlobalAction(out.actionId as string)
    expect(card?.params).toEqual({ operation: 'bind', agentId: 'novel-writer', skillIds: [] })
    expect(card?.preview).toEqual(['代理 novel-writer 的技能绑定设为：（全部解绑）'])
  })

  it('确认卡存储故障按 Error 与非 Error 两形态回报', async () => {
    const agent = globalAgent()
    const args = { operation: 'uninstall', skillId: 'pack-a' }
    holders.mockSaveGlobalAction.mockImplementationOnce(() => { throw new Error('卡片存储已满') })
    expect(parsed(await run(skillsTool, args, agent)))
      .toEqual({ code: 'EAGENT_MODEL', message: '技能管理确认卡失败: 卡片存储已满' })
    holders.mockSaveGlobalAction.mockImplementationOnce(() => { throw '存储字符串故障' })
    expect(parsed(await run(skillsTool, args, agent)))
      .toEqual({ code: 'EAGENT_MODEL', message: '技能管理确认卡失败: 存储字符串故障' })
  })
})
