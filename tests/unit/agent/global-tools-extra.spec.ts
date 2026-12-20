/**
 * global-tools 补充覆盖（-extra）：list_novels / delegate_task / import_novel 三新工具，
 * 以及 create_novel 的 initialTask 后置任务参数。
 *
 * - list_novels：只读直调（novel-ops 桩化），工作空间未就绪中文拒绝
 * - delegate_task：参数校验 + 委派直调（global-delegate 桩化，断言调用上下文/中继/信号透传）
 * - import_novel：授权 intent 闸门（未登记/不存在拒绝、逐项命中）+ 置备直调（无确认卡）+
 *   置备成功消费 intent（commit 返回值裁决：并发/会话清空时清理占位书且不起工作流）
 * - create_novel initialTask：形态校验 + 预览行
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import type * as DshTools from '@deepseek-ai/dsh-tools'
import type * as WorkspaceInitModule from '../../../src/main/fs/workspace-init.js'
import type * as NovelOpsModule from '../../../src/main/fs/novel-ops.js'
import type * as ImportStagingModule from '../../../src/main/agent/import-staging.js'
import type * as PlaceModule from '../../../src/main/agent/import-place.js'
import { setAgentIdentity, type AgentIdentity } from '../../../src/main/agent/dsh-tools.js'
import {
  createCreateNovelTool,
  createCreateScreenplayTool,
  createDelegateTaskTool,
  createImportNovelTool,
  createImportPlaceTool,
  createImportFinishTool,
  createListNovelsTool,
} from '../../../src/main/agent/global-tools.js'
import { clearGlobalActions, listGlobalActions } from '../../../src/main/agent/global-action-store.js'
import { listNovelRecords } from '../../../src/main/fs/novel-ops.js'
import { clearMountedPaths, registerImportIntent, resolveImportIntent, commitImportIntent } from '../../../src/main/agent/global-mount-registry.js'
import { C } from '../../../src/shared/app-config.js'
import { rmWithRetry } from '../../helpers/cleanup'

const holders = vi.hoisted(() => ({
  workspaceRoot: '',
  novels: [] as Array<{ id: string; name: string; path?: string; kind?: 'novel' | 'screenplay' }>,
  sourceLookupError: false,
  delegated: null as null | Record<string, unknown>,
  mockRunDelegated: vi.fn(),
  mockDeleteNovel: vi.fn(async () => undefined),
  mockStageImport: vi.fn(),
  mockPlacePlan: vi.fn(),
  mockFinishImport: vi.fn(),
  mockAbandonImport: vi.fn(),
  mockWriteLog: vi.fn(),
  activeImports: new Map<string, string>(),
}))

vi.mock('@deepseek-ai/dsh-tools', async importOriginal => {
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

vi.mock('../../../src/main/fs/workspace-init.js', async importOriginal => {
  const mod = await importOriginal<typeof WorkspaceInitModule>()
  return { ...mod, getWorkspaceRoot: vi.fn(async () => holders.workspaceRoot || null) }
})

vi.mock('../../../src/main/fs/novel-ops.js', async importOriginal => {
  const mod = await importOriginal<typeof NovelOpsModule>()
  return {
    ...mod,
    listNovels: vi.fn(async () => holders.novels),
    listNovelRecords: vi.fn(async () => holders.novels),
    getNovelRecord: vi.fn(async (_root: string, novelId: string) => {
      if (holders.sourceLookupError) throw new Error('record corrupt')
      return holders.novels.find(novel => novel.id === novelId) ?? null
    }),
    deleteNovel: holders.mockDeleteNovel,
  }
})

vi.mock('../../../src/main/agent/global-delegate.js', () => ({
  runDelegatedNovelTask: holders.mockRunDelegated,
  abortDelegatedRun: vi.fn(() => false),
  attachGlobalDelegateWindowManager: vi.fn(),
}))


// 置备 / 搬运 / 收口桩化：工具侧只断言消费契约（真实现由 import-staging / import-place 的单测覆盖）
vi.mock('../../../src/main/agent/import-staging.js', async importOriginal => {
  const mod = await importOriginal<typeof ImportStagingModule>()
  return {
    ...mod,
    stageImport: holders.mockStageImport,
    finishImport: holders.mockFinishImport,
    abandonStagedImport: holders.mockAbandonImport,
    assertActiveImport: (novelId: string, ownerTaskId?: string) => {
      const owner = holders.activeImports.get(novelId)
      if (!owner) throw new Error(`作品 ${novelId} 当前没有进行中的导入（未发起或已收口）`)
      if (ownerTaskId !== undefined && owner !== ownerTaskId) throw new Error(`无权操作其它任务发起的导入：${novelId}`)
      return owner
    },
  }
})

/** 登记在途导入归属（默认归属当前会话任务 task-1） */
function activateImport(novelId: string, ownerTaskId = 'task-1'): void {
  holders.activeImports.set(novelId, ownerTaskId)
}

vi.mock('../../../src/main/agent/import-place.js', async importOriginal => {
  const mod = await importOriginal<typeof PlaceModule>()
  return { ...mod, placeImportPlan: holders.mockPlacePlan }
})

vi.mock('../../../src/main/logger.js', async importOriginal => {
  const mod = await importOriginal<{ writeLog: (...args: unknown[]) => void }>()
  return { ...mod, writeLog: holders.mockWriteLog }
})

interface RawTool {
  name: string
  execute: (args: unknown, exec: ToolRunContext) => Promise<string>
}

const SESSION = 'sess-extra-1'
let agentDir: string
let workspaceRoot: string
let externalDir: string

/** 按会话域构造身份：globalAgent = 列表窗全局助手（hostSurface list）；
 *  agentOf = 任意作用域/代理（小说工作台内的小说域会话走 hostSurface novel） */
function agentOf(scopeNovelId: string, hostSurface: 'list' | 'novel', agentId: string = C().globalAssistant.agentId): Agent {
  const agent = {} as Agent
  const identity: AgentIdentity = {
    agentId,
    cwd: workspaceRoot,
    agentDir,
    scope: { novelId: scopeNovelId, sessionId: SESSION, taskId: 'task-1', hostSurface },
    allowedTools: [],
  }
  setAgentIdentity(agent, identity)
  return agent
}

function globalAgent(): Agent {
  return agentOf(C().globalAssistant.sessionId, 'list')
}

function run(tool: RawTool, args: Record<string, unknown>): Promise<string> {
  return tool.execute(args, { agent: globalAgent() } as unknown as ToolRunContext)
}

function runAs(tool: RawTool, args: Record<string, unknown>, agent: Agent): Promise<string> {
  return tool.execute(args, { agent } as unknown as ToolRunContext)
}

function parsed(text: string): Record<string, unknown> {
  return JSON.parse(text) as Record<string, unknown>
}

function authorizeImport(paths: string[]): void {
  registerImportIntent(SESSION, paths)
}

beforeEach(async () => {
  agentDir = await mkdtemp(join(tmpdir(), 'inkmind-gx-agent-'))
  workspaceRoot = await mkdtemp(join(tmpdir(), 'inkmind-gx-ws-'))
  externalDir = await mkdtemp(join(tmpdir(), 'inkmind-gx-ext-'))
  holders.workspaceRoot = workspaceRoot
  holders.novels = []
  holders.sourceLookupError = false
  holders.delegated = null
  holders.mockRunDelegated.mockReset()
  holders.mockRunDelegated.mockImplementation(async (input: unknown) => {
    holders.delegated = input as Record<string, unknown>
    // 回执形状与 DelegatedNovelTaskResult 对齐：novelId 为实际执行的小说（执行器按调用方会话域裁决）
    const novelId = (input as { novelId?: string }).novelId ?? 'nv-1'
    return { text: '已完成', novelId, fileChanges: [{ filePath: '总纲/00-总纲.md', operation: 'create' }], truncated: false }
  })
  holders.mockDeleteNovel.mockReset()
  holders.mockDeleteNovel.mockResolvedValue(undefined)
  holders.mockAbandonImport.mockReset()
  holders.mockWriteLog.mockClear()
  clearGlobalActions()
  clearMountedPaths(SESSION)
  holders.activeImports.clear()
})

afterEach(async () => {
  clearMountedPaths(SESSION)
  clearGlobalActions()
  await rmWithRetry(agentDir)
  await rmWithRetry(workspaceRoot)
  await rmWithRetry(externalDir)
})

describe('list_novels 只读直调', () => {
  const tool = createListNovelsTool() as unknown as RawTool

  it('返回工作空间小说 id/书名清单', async () => {
    holders.novels = [{ id: 'nv-1', name: '书甲' }]
    expect(parsed(await run(tool, {}))).toEqual({ novels: [{ id: 'nv-1', name: '书甲' }] })
  })

  it('工作空间未初始化中文拒绝', async () => {
    holders.workspaceRoot = ''
    expect(parsed(await run(tool, {}))).toEqual({ code: 'EAGENT_MODEL', message: C().uiMessages.workspaceNotReady })
  })

  it('清单读取失败按 Error 与非 Error 两形态回报', async () => {
    vi.mocked(listNovelRecords).mockRejectedValueOnce(new Error('目录损坏'))
    expect(parsed(await run(tool, {}))).toEqual({ code: 'EAGENT_MODEL', message: '小说清单读取失败: 目录损坏' })
    vi.mocked(listNovelRecords).mockRejectedValueOnce('IO 字符串故障')
    expect(parsed(await run(tool, {}))).toEqual({ code: 'EAGENT_MODEL', message: '小说清单读取失败: IO 字符串故障' })
  })
})

describe('delegate_task 委派直调', () => {
  const tool = createDelegateTaskTool() as unknown as RawTool
  const base = { novelId: 'nv-1', agentId: 'novel-writer', task: '续写第一章' }

  // 工具侧只校验 agentId/task/skillIds 三项自身参数；novelId 的目标定位与域裁决在执行器
  // （global-delegate：列表域缺 novelId 拒绝、小说域传 novelId 一律拒绝），由该模块单测覆盖
  it.each([
    ['缺 agentId', { novelId: 'nv-1', task: '写' }, '缺少 agentId 参数'],
    ['空 task', { ...base, task: '  ' }, 'task 不能为空'],
    ['task 超限', { ...base, task: 'x'.repeat(C().validation.chatTextMaxLength + 1) }, 'task 超出长度上限'],
    ['skillIds 非数组', { ...base, skillIds: 's' }, 'skillIds 必须是字符串数组'],
    ['skillIds 含空白', { ...base, skillIds: ['ok', ' '] }, 'skillIds 含非字符串或空白条目'],
  ])('参数校验：%s', async (_label, args, message) => {
    expect(parsed(await run(tool, args))).toEqual({ code: 'EAGENT_MODEL', message })
    expect(holders.mockRunDelegated).not.toHaveBeenCalled()
  })

  it('成功直调：参数 + 调用方上下文透传，结果裁剪汇总（写入一律直写，无提案提交计数）', async () => {
    const out = parsed(await run(tool, { ...base, skillIds: ['import-novel'] }))
    expect(out).toMatchObject({ ok: true, novelId: 'nv-1', writes: 1 })
    expect(out).not.toHaveProperty('proposalsCommitted')
    expect(out.summary).toBe('已完成')
    // 调用方上下文（agentId/域/当前书/工具面快照）随任务一起交给执行器：域裁决与能力复核都在那里做
    expect(holders.delegated).toMatchObject({
      novelId: 'nv-1',
      agentId: 'novel-writer',
      task: '续写第一章',
      skillIds: ['import-novel'],
      callerAgentId: C().globalAssistant.agentId,
      callerDomain: 'list',
      callerNovelId: C().globalAssistant.sessionId,
      callerTools: [],
    })
  })

  it('列表域不传 novelId：工具不代填空值，目标定位交由执行器', async () => {
    const out = parsed(await run(tool, { agentId: 'novel-writer', task: '续写第一章' }))
    expect(out.ok).toBe(true)
    // 缺省即缺省：不塞空串/占位 id，执行器按「列表域必须有 novelId」拒绝
    expect(holders.delegated).not.toHaveProperty('novelId')
  })

  it('小说工作台内调用：目标域与当前书进调用上下文，不夹带 novelId（跨书由执行器拒绝）', async () => {
    const agent = agentOf('nv-1', 'novel', 'novel-writer')
    const out = parsed(await runAs(tool, { agentId: 'novel-writer', task: '续写第一章' }, agent))
    expect(out.ok).toBe(true)
    expect(holders.delegated).toMatchObject({ callerDomain: 'novel', callerNovelId: 'nv-1' })
    expect(holders.delegated).not.toHaveProperty('novelId')
  })

  it('小说工作台内显式传 novelId：工具原样透传，跨书拒绝由执行器裁决', async () => {
    const agent = agentOf('nv-1', 'novel', 'novel-writer')
    const out = parsed(await runAs(tool, { ...base }, agent))
    expect(out.ok).toBe(true)
    expect(holders.delegated).toMatchObject({ novelId: 'nv-1', callerDomain: 'novel', callerNovelId: 'nv-1' })
  })

  it('执行器抛错原样透出为 EAGENT_MODEL', async () => {
    holders.mockRunDelegated.mockRejectedValueOnce(new Error('小说不存在: nv-x'))
    expect(parsed(await run(tool, { ...base, novelId: 'nv-x' }))).toEqual({
      code: 'EAGENT_MODEL',
      message: '委派任务失败: 小说不存在: nv-x',
    })
  })
})

describe('import_novel 置备直调', () => {
  const tool = createImportNovelTool() as unknown as RawTool
  const staging = {
    novelId: 'n9',
    novelDir: 'n9',
    sourceDirRel: '资料库/导入原稿',
    candidateFileRel: '资料库/导入原稿/章节候选.json',
    manifestFileRel: '资料库/导入原稿/清单.json',
    candidates: { version: 1, files: [] },
    usableTextCount: 1,
    duplicateCount: 0,
    archiveOnlyCount: 0,
  }

  beforeEach(() => {
    holders.mockStageImport.mockReset()
    holders.mockStageImport.mockResolvedValue({ ...staging })
  })

  it('空 sources 拒绝', async () => {
    expect(parsed(await run(tool, { sources: [] }))).toEqual({
      code: 'EAGENT_MODEL',
      message: 'sources 不能为空（需用户提示词给出原稿路径）',
    })
    expect(holders.mockStageImport).not.toHaveBeenCalled()
  })

  it('相对路径拒绝（EAGENT_PATH）', async () => {
    expect(parsed(await run(tool, { sources: ['正文/a.txt'] }))).toEqual({
      code: 'EAGENT_PATH',
      message: '原稿路径无效: 正文/a.txt',
    })
    expect(holders.mockStageImport).not.toHaveBeenCalled()
  })

  it('无宿主导入 intent 的绝对路径拒绝，模型不能借工具探测或置备任意路径', async () => {
    const manuscript = join(externalDir, '未登记原稿.txt')
    await writeFile(manuscript, '正文', 'utf-8')
    expect(parsed(await run(tool, { sources: [manuscript] }))).toEqual({
      code: 'EAGENT_PERM',
      message: '原稿来源未在当前会话获得宿主导入授权',
    })
    expect(holders.mockStageImport).not.toHaveBeenCalled()
  })

  it('已登记但盘上不存在的路径拒绝（EAGENT_PATH）', async () => {
    const ghost = join(externalDir, 'ghost.txt')
    authorizeImport([ghost])
    expect(parsed(await run(tool, { sources: [ghost] }))).toEqual({
      code: 'EAGENT_PATH',
      message: `原稿路径不存在: ${ghost}`,
    })
    expect(holders.mockStageImport).not.toHaveBeenCalled()
  })

  it('忠实度档位参数随重构退役：显式 mode 不再是契约的一部分', async () => {
    const manuscript = join(externalDir, '原稿.txt')
    await writeFile(manuscript, '第一章\n正文', 'utf-8')
    authorizeImport([manuscript])
    // 传 mode 也不报错（多余参数被忽略），核心是 sources 逐项命中登记即放行
    const out = parsed(await run(tool, { sources: [manuscript], mode: 'strict' }))
    expect(out).toMatchObject({ ok: true })
  })

  it('sources 元素非字符串/空白与路径数超限分别拒绝（不置备）', async () => {
    for (const item of [42, '   ']) {
      expect(parsed(await run(tool, { sources: [item] }))).toEqual({ code: 'EAGENT_MODEL', message: 'sources 含非字符串或空白条目' })
    }
    const many = Array.from(
      { length: C().limits.externalPickMaxFileCount + 1 },
      (_item, index) => join(externalDir, `原稿${index}.txt`),
    )
    expect(parsed(await run(tool, { sources: many }))).toEqual({ code: 'EAGENT_MODEL', message: '原稿路径数超限' })
    expect(holders.mockStageImport).not.toHaveBeenCalled()
  })

  it('文本原稿置备：回执含候选表与台账位置，交回模型继续识别搬运', async () => {
    const manuscript = join(externalDir, '原稿.txt')
    await writeFile(manuscript, '第一章\n正文', 'utf-8')
    authorizeImport([manuscript])
    const out = parsed(await run(tool, { sources: [manuscript] }))
    expect(out).toMatchObject({
      ok: true,
      novelId: 'n9',
      novelDir: 'n9',
      sourceDirRel: '资料库/导入原稿',
      candidateFileRel: '资料库/导入原稿/章节候选.json',
      manifestFileRel: '资料库/导入原稿/清单.json',
      usableTextCount: 1,
    })
    // 候选表随回执给出（模型裁决的输入），并指明后续两步工具
    expect(out.candidates).toEqual({ version: 1, files: [] })
    expect(out.message).toContain('import_place')
    expect(out.message).toContain('import_finish')
    expect(holders.mockStageImport).toHaveBeenCalledWith([manuscript], { signal: undefined, ownerTaskId: 'task-1' })
    // 置备成功即消费 intent：同一批来源不得二次建书（无界建书闸门）
    expect(resolveImportIntent(SESSION, [manuscript])).toBeNull()
    // 不建确认卡（导入全链在对话内直跑）
    expect(listGlobalActions()).toEqual([])
  })

  it('intent 已消费则二次导入被拒（无确认卡车道的无界建书闸门）', async () => {
    const manuscript = join(externalDir, '幂等.txt')
    await writeFile(manuscript, '第一章\n正文', 'utf-8')
    authorizeImport([manuscript])

    const first = parsed(await run(tool, { sources: [manuscript] }))
    expect(first).toMatchObject({ ok: true })
    // 同一批来源二次调用：intent 已置备，拒绝而不是再建一本
    const second = parsed(await run(tool, { sources: [manuscript] }))
    expect(second.code).toBe('EAGENT_PERM')
    expect(second.message).toContain('授权')
    // 只有第一次置备真的建了书
    expect(holders.mockStageImport).toHaveBeenCalledTimes(1)
  })

  it('置备期间 intent 被并发消费：清理占位书、不起工作流、回 EAGENT_PERM', async () => {
    const manuscript = join(externalDir, '并发.txt')
    await writeFile(manuscript, '第一章\n正文', 'utf-8')
    authorizeImport([manuscript])
    // 模拟另一并发调用在 stageImport 期间抢先 commit（check-then-act 窗口）：本次 commit 必须为 false
    holders.mockStageImport.mockImplementationOnce(async () => {
      expect(commitImportIntent(SESSION, [manuscript])).toBe(true)
      return { ...staging }
    })
    const out = parsed(await run(tool, { sources: [manuscript] }))
    expect(out).toEqual({
      code: 'EAGENT_PERM',
      message: '原稿来源的导入授权已被其他调用消费或会话已清空，本次导入未启动（占位书已清理）',
    })
    expect(holders.mockDeleteNovel).toHaveBeenCalledWith(workspaceRoot, 'n9', true, expect.anything())
    // 占位书清理后必须同步摘除在途导入登记，否则残留登记把已删除占位书当导入中
    expect(holders.mockAbandonImport).toHaveBeenCalledWith('n9')
  })

  it('置备期间 intent 被并发消费且占位书清理失败：清理失败留痕、不吞掉 EAGENT_PERM 结论', async () => {
    const manuscript = join(externalDir, '并发清理.txt')
    await writeFile(manuscript, '第一章\n正文', 'utf-8')
    authorizeImport([manuscript])
    holders.mockStageImport.mockImplementationOnce(async () => {
      expect(commitImportIntent(SESSION, [manuscript])).toBe(true)
      return { ...staging }
    })
    // 清理失败不得把「未启动」变成「导入失败」：结论仍是授权失效，落败方留 warn 备查
    holders.mockDeleteNovel.mockRejectedValueOnce(new Error('占位书被占用'))

    const out = parsed(await run(tool, { sources: [manuscript] }))
    expect(out).toEqual({
      code: 'EAGENT_PERM',
      message: '原稿来源的导入授权已被其他调用消费或会话已清空，本次导入未启动（占位书已清理）',
    })
    expect(holders.mockDeleteNovel).toHaveBeenCalledWith(workspaceRoot, 'n9', true, expect.anything())
    expect(holders.mockWriteLog).toHaveBeenCalledWith('warn', 'main', expect.stringContaining('授权失效清理占位书未竟'))
    expect(holders.mockWriteLog).toHaveBeenCalledWith('warn', 'agent', expect.stringContaining('intent_unavailable'))
  })

  it('置备抛错按 Error 与非 Error 两形态回报', async () => {
    const manuscript = join(externalDir, '置备故障.txt')
    await writeFile(manuscript, '第一章\n正文', 'utf-8')
    authorizeImport([manuscript])
    holders.mockStageImport.mockRejectedValueOnce(new Error('收编失败: 无可用文本原稿'))
    expect(parsed(await run(tool, { sources: [manuscript] })))
      .toEqual({ code: 'EAGENT_MODEL', message: '导入小说置备失败: 收编失败: 无可用文本原稿' })
    holders.mockStageImport.mockRejectedValueOnce('收编字符串故障')
    expect(parsed(await run(tool, { sources: [manuscript] })))
      .toEqual({ code: 'EAGENT_MODEL', message: '导入小说置备失败: 收编字符串故障' })
  })

  it('目录原稿放行（格式判定在置备层，不做文本扩展名闸）', async () => {
    const dir = join(externalDir, '原稿目录')
    await mkdir(dir)
    await writeFile(join(dir, '封面.png'), 'binary', 'utf-8')
    authorizeImport([dir])
    const out = parsed(await run(tool, { sources: [dir] }))
    expect(out).toMatchObject({ ok: true })
    expect(holders.mockStageImport).toHaveBeenCalledWith([dir], { signal: undefined, ownerTaskId: 'task-1' })
  })

})

describe('import_place / import_finish', () => {
  const placeTool = createImportPlaceTool() as unknown as RawTool
  const finishTool = createImportFinishTool() as unknown as RawTool

  beforeEach(() => {
    holders.novels = [{ id: 'n9', name: '匿名小说', path: join(workspaceRoot, 'n9') } as never]
    holders.mockPlacePlan.mockReset().mockResolvedValue({ titleApplied: null, chapters: [], failed: [], design: [], holes: [], rejections: [] })
    holders.mockFinishImport.mockReset().mockResolvedValue(undefined)
  })

  it('import_place：novelId 与计划路径形态都校验', async () => {
    expect(parsed(await run(placeTool, {}))).toEqual({ code: 'EAGENT_MODEL', message: 'novelId 缺失或非法' })
    expect(parsed(await run(placeTool, { novelId: 'n9' }))).toEqual({ code: 'EAGENT_PATH', message: 'planPath 必须是小说目录内的相对 posix 路径' })
    expect(parsed(await run(placeTool, { novelId: 'n9', planPath: '../越权/计划.json' })))
      .toEqual({ code: 'EAGENT_PATH', message: 'planPath 必须是小说目录内的相对 posix 路径' })
    expect(holders.mockPlacePlan).not.toHaveBeenCalled()
  })

  it('import_place：小说不存在时中文拒绝', async () => {
    activateImport('n9')
    holders.novels = []
    expect(parsed(await run(placeTool, { novelId: 'n9', planPath: '资料库/导入原稿/搬运计划.json' })))
      .toEqual({ code: 'EAGENT_MODEL', message: '搬运失败: 小说不存在: n9' })
  })

  it('import_place：工作空间未就绪时中文拒绝（不读盘不落盘）', async () => {
    activateImport('n9')
    holders.workspaceRoot = ''
    expect(parsed(await run(placeTool, { novelId: 'n9', planPath: '资料库/导入原稿/搬运计划.json' })))
      .toEqual({ code: 'EAGENT_MODEL', message: `搬运失败: ${C().uiMessages.workspaceNotReady}` })
    holders.workspaceRoot = join(tmpdir(), 'inkmind-ga-place-root')
  })

  it('import_place：真计划文件 + 真候选表 → 走完整搬运入口并把结果原样回执', async () => {
    activateImport('n9')
    const novelRoot = await mkdtemp(join(tmpdir(), 'inkmind-ga-place-'))
    const importDir = join(novelRoot, C().dirNames.material, C().novelImport.sourceDir)
    await mkdir(importDir, { recursive: true })
    const planPath = `${C().dirNames.material}/${C().novelImport.sourceDir}/${C().novelImport.planFile}`
    await writeFile(join(importDir, C().novelImport.planFile), JSON.stringify({
      version: 1,
      title: '移动端小说',
      chapters: [{ index: 1, title: '起风', source: '整本稿/a.txt', startLine: 1, endLine: 2 }],
      design: [],
    }), 'utf8')
    await writeFile(join(importDir, C().novelImport.candidateFile), JSON.stringify({
      version: 1,
      files: [{ text: '整本稿/a.txt', candidates: [{ id: 'f0c0', line: 1 }] }],
    }), 'utf8')
    holders.novels = [{ id: 'n9', name: '匿名小说', path: novelRoot }]
    holders.mockPlacePlan.mockResolvedValueOnce({
      titleApplied: '移动端小说',
      chapters: [{ index: 1, bodyPath: '正文/0001-起风.txt', source: '整本稿/a.txt', startLine: 1, endLine: 2, sha256: 'x', bytes: 10 }],
      failed: [],
      design: [],
      holes: [],
      rejections: [],
    })
    try {
      const out = parsed(await run(placeTool, { novelId: 'n9', planPath }))
      expect(out).toMatchObject({ ok: true, titleApplied: '移动端小说' })
      expect(holders.mockPlacePlan).toHaveBeenCalledWith(expect.objectContaining({
        novelId: 'n9',
        plan: expect.objectContaining({ title: '移动端小说' }),
        candidates: expect.objectContaining({ files: expect.any(Array) }),
      }))
    } finally {
      await rmWithRetry(novelRoot)
    }
  })

  it('import_place：候选表缺失或损坏时按无候选表继续（计划改用显式行号即可）', async () => {
    activateImport('n9')
    const novelRoot = await mkdtemp(join(tmpdir(), 'inkmind-ga-place-'))
    const importDir = join(novelRoot, C().dirNames.material, C().novelImport.sourceDir)
    await mkdir(importDir, { recursive: true })
    const planPath = `${C().dirNames.material}/${C().novelImport.sourceDir}/${C().novelImport.planFile}`
    await writeFile(join(importDir, C().novelImport.planFile), JSON.stringify({ version: 1, chapters: [], design: [] }), 'utf8')
    await writeFile(join(importDir, C().novelImport.candidateFile), '{ 坏 json', 'utf8')
    holders.novels = [{ id: 'n9', name: '匿名小说', path: novelRoot }]
    try {
      await run(placeTool, { novelId: 'n9', planPath })
      expect(holders.mockPlacePlan).toHaveBeenCalledWith(expect.objectContaining({ candidates: null }))
    } finally {
      await rmWithRetry(novelRoot)
    }
  })

  it('import_place：候选表形态不合契约（files 不是数组）按无候选表继续', async () => {
    activateImport('n9')
    const novelRoot = await mkdtemp(join(tmpdir(), 'inkmind-ga-place-'))
    const importDir = join(novelRoot, C().dirNames.material, C().novelImport.sourceDir)
    await mkdir(importDir, { recursive: true })
    const planPath = `${C().dirNames.material}/${C().novelImport.sourceDir}/${C().novelImport.planFile}`
    await writeFile(join(importDir, C().novelImport.planFile), JSON.stringify({ version: 1, chapters: [], design: [] }), 'utf8')
    await writeFile(join(importDir, C().novelImport.candidateFile), JSON.stringify({ version: 1, files: '不是数组' }), 'utf8')
    holders.novels = [{ id: 'n9', name: '匿名小说', path: novelRoot }]
    try {
      await run(placeTool, { novelId: 'n9', planPath })
      expect(holders.mockPlacePlan).toHaveBeenCalledWith(expect.objectContaining({ candidates: null }))
    } finally {
      await rmWithRetry(novelRoot)
    }
  })

  it('import_place：搬运抛错按 Error 与非 Error 两形态回报', async () => {
    activateImport('n9')
    const novelRoot = await mkdtemp(join(tmpdir(), 'inkmind-ga-place-'))
    const importDir = join(novelRoot, C().dirNames.material, C().novelImport.sourceDir)
    await mkdir(importDir, { recursive: true })
    const planPath = `${C().dirNames.material}/${C().novelImport.sourceDir}/${C().novelImport.planFile}`
    await writeFile(join(importDir, C().novelImport.planFile), JSON.stringify({ version: 1, chapters: [], design: [] }), 'utf8')
    holders.novels = [{ id: 'n9', name: '匿名小说', path: novelRoot }]
    try {
      holders.mockPlacePlan.mockRejectedValueOnce(new Error('未找到置备台账'))
      expect(parsed(await run(placeTool, { novelId: 'n9', planPath }))).toEqual({ code: 'EAGENT_MODEL', message: '搬运失败: 未找到置备台账' })
      holders.mockPlacePlan.mockRejectedValueOnce('字符串故障')
      expect(parsed(await run(placeTool, { novelId: 'n9', planPath }))).toEqual({ code: 'EAGENT_MODEL', message: '搬运失败: 字符串故障' })
    } finally {
      await rmWithRetry(novelRoot)
    }
  })

  it('import_place：计划缺失或损坏时中文拒绝（先写计划再搬运）', async () => {
    activateImport('n9')
    expect(parsed(await run(placeTool, { novelId: 'n9', planPath: '资料库/导入原稿/搬运计划.json' })))
      .toEqual({ code: 'EAGENT_MODEL', message: '搬运失败: 搬运计划不存在或格式非法: 资料库/导入原稿/搬运计划.json' })
  })

  it('import_finish：outcome 只认 done / unfinished，收口调用透传 novelId 与备注', async () => {
    // 缺 novelId 与非法 outcome 各自拒绝（与 import_place 同口径的身份 + 参数守卫）
    expect(parsed(await run(finishTool, { outcome: 'done' }))).toEqual({ code: 'EAGENT_MODEL', message: 'novelId 缺失或非法' })
    expect(parsed(await run(finishTool, { novelId: 'n9', outcome: 'finished' })))
      .toEqual({ code: 'EAGENT_MODEL', message: 'outcome 只能是 done 或 unfinished' })
    expect(parsed(await run(finishTool, { novelId: 'n9', outcome: 'unfinished', note: '模型中断' })))
      .toEqual({ ok: true, novelId: 'n9', outcome: 'unfinished' })
    expect(holders.mockFinishImport).toHaveBeenCalledWith('n9', 'unfinished', '模型中断', 'task-1')
  })

  it('import_place：在途归属校验先于读盘：未发起或他任务发起均拒绝', async () => {
    const planPath = `${C().dirNames.material}/${C().novelImport.sourceDir}/${C().novelImport.planFile}`
    expect(parsed(await run(placeTool, { novelId: 'n9', planPath }))).toEqual({
      code: 'EAGENT_MODEL', message: '搬运失败: 作品 n9 当前没有进行中的导入（未发起或已收口）',
    })
    activateImport('n9', 'task-other')
    expect(parsed(await run(placeTool, { novelId: 'n9', planPath }))).toEqual({
      code: 'EAGENT_MODEL', message: '搬运失败: 无权操作其它任务发起的导入：n9',
    })
    expect(holders.mockPlacePlan).not.toHaveBeenCalled()
  })

  it('import_finish：收口失败如实回报', async () => {
    holders.mockFinishImport.mockRejectedValueOnce(new Error('小说记录不存在'))
    expect(parsed(await run(finishTool, { novelId: 'n9', outcome: 'done' })))
      .toEqual({ code: 'EAGENT_MODEL', message: '导入收口失败: 小说记录不存在' })
  })
})

describe('create_novel initialTask 后置任务', () => {
  const tool = createCreateNovelTool() as unknown as RawTool
  const base = { type: 'long', drafts: [] }

  it.each([
    ['非对象', { ...base, initialTask: '写' }, 'initialTask 必须是对象'],
    ['缺 agentId', { ...base, initialTask: { task: '写总纲' } }, 'initialTask 缺 agentId 参数'],
    ['空 task', { ...base, initialTask: { agentId: 'novel-writer', task: ' ' } }, 'initialTask.task 不能为空'],
    ['task 超限', { ...base, initialTask: { agentId: 'novel-writer', task: 'x'.repeat(C().validation.chatTextMaxLength + 1) } }, 'initialTask.task 超出长度上限'],
    ['skillIds 非数组', { ...base, initialTask: { agentId: 'novel-writer', task: '写', skillIds: 1 } }, 'initialTask.skillIds 必须是字符串数组'],
  ])('形态校验：%s', async (_label, args, message) => {
    expect(parsed(await run(tool, args))).toEqual({ code: 'EAGENT_MODEL', message })
    expect(listGlobalActions()).toEqual([])
  })

  it('合法后置任务入卡并进预览', async () => {
    const out = parsed(await run(tool, { ...base, name: '新书', initialTask: { agentId: 'novel-writer', task: '撰写总纲' } }))
    expect(out.ok).toBe(true)
    const [card] = listGlobalActions()
    expect(card.params).toMatchObject({ initialTask: { agentId: 'novel-writer', task: '撰写总纲' } })
    expect(card.preview.some(line => line.includes('后置任务（novel-writer）'))).toBe(true)
  })

  it('后置任务自定义代理查询失败按未知领域拒绝', async () => {
    const agent = {} as Agent
    setAgentIdentity(agent, {
      agentId: C().globalAssistant.agentId,
      cwd: workspaceRoot,
      agentDir: join(agentDir, 'missing-root'),
      scope: { novelId: C().globalAssistant.sessionId, sessionId: SESSION, taskId: 'task-1', hostSurface: 'list' },
      allowedTools: [],
    })
    const out = parsed(await runAs(tool, {
      ...base, name: '新书', initialTask: { agentId: 'custom-unknown', task: '撰写总纲' },
    }, agent))
    expect(out.code).toBe('EAGENT_MODEL')
    expect(String(out.message)).toContain('不适用于小说项目')
  })
})

describe('create_screenplay 建剧本与跨类型参考', () => {
  const screenplayTool = createCreateScreenplayTool() as unknown as RawTool
  const novelTool = createCreateNovelTool() as unknown as RawTool

  it('创建剧本确认卡：kind=createScreenplay、label=创建剧本、params.kind=screenplay', async () => {
    const out = parsed(await run(screenplayTool, { name: '夜雨短剧', author: '作者', drafts: [] }))
    expect(out.ok).toBe(true)
    expect(out.label).toBe(C().globalAssistant.confirmCardLabels.createScreenplay)
    const [card] = listGlobalActions()
    expect(card.kind).toBe('createScreenplay')
    expect(card.params).toEqual({ name: '夜雨短剧', author: '作者', kind: 'screenplay', drafts: [] })
    expect(card.preview).toContain('类型：剧本')
    expect(card.preview).toContain('剧本名：夜雨短剧')
    expect(card.preview).toContain('草稿：无（创建空剧本）')
  })

  it('基于已有小说创建剧本：携带 sourceNovelId 并提示来源参考；源项目不被修改（仅建卡）', async () => {
    holders.novels = [{ id: 'nv-src', name: '源小说', kind: 'novel' }]
    const out = parsed(await run(screenplayTool, { name: '改编剧本', sourceNovelId: ' nv-src ', drafts: [] }))
    expect(out.ok).toBe(true)
    const [card] = listGlobalActions()
    expect(card.params).toEqual({ name: '改编剧本', kind: 'screenplay', sourceNovelId: 'nv-src', drafts: [] })
    expect(card.preview.some(line => line.includes('来源参考：小说《源小说》'))).toBe(true)
    expect(card.preview.some(line => line.includes('资料库/来源参考/'))).toBe(true)
    expect(card.preview.some(line => line.includes('源作品只读'))).toBe(true)
  })

  it('基于已有剧本创建小说：create_novel 支持 kind=novel + sourceNovelId 并提示复制到 来源剧本', async () => {
    holders.novels = [{ id: 'sp-src', name: '源剧本', kind: 'screenplay' }]
    const out = parsed(await run(novelTool, { name: '小说化', sourceNovelId: 'sp-src', drafts: [] }))
    expect(out.ok).toBe(true)
    const [card] = listGlobalActions()
    expect(card.kind).toBe('createNovel')
    expect(card.params).toEqual({ name: '小说化', sourceNovelId: 'sp-src', drafts: [] })
    expect(card.preview.some(line => line.includes('来源参考：剧本《源剧本》'))).toBe(true)
    expect(card.preview.some(line => line.includes('资料库/来源参考/'))).toBe(true)
  })

  it('同类型来源与不存在的来源均拒绝建卡', async () => {
    holders.novels = [
      { id: 'nv-src', name: '源小说', kind: 'novel' },
      { id: 'sp-src', name: '源剧本', kind: 'screenplay' },
    ]
    expect(parsed(await run(screenplayTool, { name: '同名类型', sourceNovelId: 'sp-src', drafts: [] })))
      .toEqual({ code: 'EAGENT_MODEL', message: '来源作品《源剧本》与新建作品类型相同；转换参考仅在小说与剧本之间建立' })
    expect(parsed(await run(screenplayTool, { name: '不存在', sourceNovelId: 'ghost', drafts: [] })))
      .toEqual({ code: 'EAGENT_MODEL', message: '来源作品不存在：ghost' })
    holders.sourceLookupError = true
    expect(parsed(await run(screenplayTool, { name: '读取失败', sourceNovelId: 'nv-src', drafts: [] })))
      .toEqual({ code: 'EAGENT_MODEL', message: '来源作品无效: record corrupt' })
    holders.sourceLookupError = false
    expect(listGlobalActions()).toEqual([])
  })

  it('sourceNovelId 非字符串与 create_novel 传非法 kind 均拒绝', async () => {
    expect(parsed(await run(screenplayTool, { name: 'x', sourceNovelId: 42, drafts: [] })))
      .toEqual({ code: 'EAGENT_MODEL', message: 'sourceNovelId 参数必须是字符串' })
    expect(parsed(await run(novelTool, { name: 'x', kind: 'stage', drafts: [] })))
      .toEqual({ code: 'EAGENT_MODEL', message: 'kind 只能是 novel 或 screenplay' })
    expect(listGlobalActions()).toEqual([])
  })

  it('create_novel 传 kind=screenplay 走剧本建卡；短剧后置任务 writer 不适用、screenwriter 可用', async () => {
    const viaNovelTool = parsed(await run(novelTool, { name: '通用入口建的短剧', kind: 'screenplay', drafts: [] }))
    expect(viaNovelTool.ok).toBe(true)
    const [convertedCard] = listGlobalActions()
    expect(convertedCard.kind).toBe('createScreenplay')
    expect(convertedCard.params).toMatchObject({ name: '通用入口建的短剧', kind: 'screenplay' })
    const explicitNovel = parsed(await run(novelTool, { name: '显式小说', kind: 'novel', drafts: [] }))
    expect(explicitNovel.ok).toBe(true)
    clearGlobalActions()
    const rejected = parsed(await run(screenplayTool, {
      name: '短剧', drafts: [], initialTask: { agentId: 'novel-writer', task: '写分集大纲' },
    }))
    expect(rejected.code).toBe('EAGENT_MODEL')
    expect(String(rejected.message)).toContain('不适用于剧本项目')
    const ok = parsed(await run(screenplayTool, {
      name: '短剧', drafts: [], initialTask: { agentId: 'screenplay-writer', task: '写分集大纲', skillIds: ['write-script'] },
    }))
    expect(ok.ok).toBe(true)
    const [card] = listGlobalActions()
    expect(card.kind).toBe('createScreenplay')
    expect(card.params).toMatchObject({
      name: '短剧',
      kind: 'screenplay',
      initialTask: { agentId: 'screenplay-writer', task: '写分集大纲', skillIds: ['write-script'] },
    })
  })
})
