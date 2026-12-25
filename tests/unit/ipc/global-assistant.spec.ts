/**
 * 16-global-assistant 全局助手 IPC 处理器单元测试
 *
 * 覆盖：
 * - 会话控制通道（chat/switch/new-session/abort/clear-session/fork-session）的入口约束：
 *   列表窗归属校验、代理白名单、外部绝对路径 fail-closed、挂载登记、回退参数解析
 * - 确认卡全生命周期（真实 global-action-store 单例）：
 *   提案创建 → 推送列表窗 → 确认（立即回 executing，执行器异步落终态再推送）→ 放弃 → 列表窗关闭清空
 * - 直接导入通道（置备：占位建书+收编，无确认卡环节）+ 导入轮终态收口通道 + 四类确认卡执行器分派：建书（含草稿复制）/设置覆盖层/MCP 配置/技能管理
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi, type Mock } from 'vitest'
import { join, resolve, dirname } from 'node:path'
import { mkdir as fsMkdir, copyFile, mkdtemp, readFile, writeFile, rm } from 'node:fs/promises'
// node:fs 未被桩化：需要真实建目录/落文件的用例（custom-agent-store 的 canonical 围栏以 .inkmind 为根、
// 草稿源逐段 lstat/realpath 复核）走同步 API
import { existsSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import type { WindowManager } from '../../../src/main/window-manager.js'
import { C } from '../../../src/shared/app-config.js'
import { CONSTANTS_FILE, INKMIND_DIR } from '../../../src/shared/protocol.js'
import { agentLabels } from '../../../src/shared/types/agent.js'
import { saveGlobalAction, listGlobalActions, getGlobalAction, clearGlobalActions } from '../../../src/main/agent/global-action-store.js'
import { registerMountedPaths, clearAllMountedPaths, resolveImportIntent } from '../../../src/main/agent/global-mount-registry.js'
import type * as mountRegistryMod from '../../../src/main/agent/global-mount-registry.js'
import type { GlobalActionCard, GlobalActionConfirmResponse, GlobalImportStartResponse,
 ManageSkillsActionParams } from '../../../src/shared/types/global-assistant.js'
import type { SubSessionInternalEvent } from '../../../src/main/agent/dsh-tools.js'
import type * as importStagingMod from '../../../src/main/agent/import-staging.js'
import { registerGlobalAssistantIpc } from '../../../src/main/ipc/global-assistant.js'

type IpcHandler = (...args: unknown[]) => Promise<unknown>
const handlers = vi.hoisted(() => new Map<string, IpcHandler>())

vi.mock('electron', () => ({
  app: { isPackaged: false },
  ipcMain: {
    handle: vi.fn((channel: string, handler: IpcHandler) => {
      handlers.set(channel, handler)
    })
  }
}))

// 会话引擎：模块级单例访问器桩（与 ipc/agent.ts 的导出契约一致）
const { mockSessionManager, mockGetSessionManager } = vi.hoisted(() => ({
  mockSessionManager: {
    chat: vi.fn(),
    switchAgent: vi.fn(),
    newSession: vi.fn(),
    abort: vi.fn(),
    updatePending: vi.fn(),
    discardSessions: vi.fn(),
    forkSession: vi.fn(),
  },
  mockGetSessionManager: vi.fn(),
}))
vi.mock('../../../src/main/ipc/agent.js', () => ({ getSessionManager: mockGetSessionManager }))

const { mockGetWorkspaceRoot, mockGetAppConfigPath, mockReadAppConfigStrict } = vi.hoisted(() => ({
  mockGetWorkspaceRoot: vi.fn(),
  mockGetAppConfigPath: vi.fn(() => '/cfg/app.json'),
  mockReadAppConfigStrict: vi.fn(),
}))
vi.mock('../../../src/main/fs/workspace-init.js', () => ({
  getWorkspaceRoot: mockGetWorkspaceRoot,
  getAppConfigPath: mockGetAppConfigPath,
  readAppConfigStrict: mockReadAppConfigStrict,
}))

const { mockCreateNovel } = vi.hoisted(() => ({
  mockCreateNovel: vi.fn(),
}))
vi.mock('../../../src/main/fs/novel-ops.js', async importOriginal => {
  const mod = await importOriginal<typeof import('../../../src/main/fs/novel-ops.js')>()
  return { ...mod, createNovel: mockCreateNovel, validateNovelDisplayName: mod.validateNovelDisplayName }
})


const { mockDraftsRootDir } = vi.hoisted(() => ({
  mockDraftsRootDir: vi.fn(() => ''),
}))
const { mockIsMountedDir } = vi.hoisted(() => ({ mockIsMountedDir: vi.fn(() => true) }))
vi.mock('../../../src/main/agent/global-mount-registry.js', async (importOriginal) => ({
  ...(await importOriginal<typeof mountRegistryMod>()),
  draftsRootDir: mockDraftsRootDir,
  // 挂载授权复核（manage_skills install 的执行时刻 TOCTOU 防线）：
  // 真实判定逻辑由 tests/unit/agent/global-mount-registry*.spec.ts 覆盖，此处给可编程桩
  isMountedDir: mockIsMountedDir,
}))

// 本 spec 对 isMountedDir 打了可编程桩；挂载登记的「是否命中所属会话」断言必须走真实模块——
// vi.importActual 返回的正是 mock 工厂 importOriginal 的同一实例，register/clear 都写同一份状态
const actualRegistry = await vi.importActual<typeof mountRegistryMod>('../../../src/main/agent/global-mount-registry.js')

// 词法相对路径守卫的单一真源在 shared/rel-path.ts（file-proposal.ts 随审阅车道退役删除），
// 建书草稿复制链路的草稿源/目标两侧词法复核都消费它
const { mockIsSafeRelativePath } = vi.hoisted(() => ({ mockIsSafeRelativePath: vi.fn() }))
vi.mock('../../../src/shared/rel-path.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/shared/rel-path.js')>()),
  isSafeRelativePath: mockIsSafeRelativePath,
}))

const { mockReloadAppConstants } = vi.hoisted(() => ({ mockReloadAppConstants: vi.fn() }))
vi.mock('../../../src/main/app-config.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../../../src/main/app-config.js')>()
  return {
    ...actual,
    reloadAppConstants: mockReloadAppConstants,
    // 装载期安全锚点清单（update_app_settings 执行侧与建卡侧共用同一真源）：
    // 真实判定逻辑由 tests/unit/main/app-config.spec.ts 覆盖，此处只给可编程桩
    isLoaderProtectedConfigPath: vi.fn(() => false),
  }
})

const { mockReadJson, mockWriteJson, mockWriteTextAtomically } = vi.hoisted(() => ({
  mockReadJson: vi.fn(),
  mockWriteJson: vi.fn(),
  mockWriteTextAtomically: vi.fn(),
}))
vi.mock('../../../src/main/fs/json-ops.js', () => ({
  readJson: mockReadJson,
  writeJson: mockWriteJson,
  writeTextAtomically: mockWriteTextAtomically,
}))

const { mockParseMcpConfig, mockSaveMcpConfigText } = vi.hoisted(() => ({
  mockParseMcpConfig: vi.fn(),
  mockSaveMcpConfigText: vi.fn(async () => ({})),
}))
vi.mock('../../../src/main/mcp/mcp-config.js', () => ({
  parseMcpConfig: mockParseMcpConfig,
  saveMcpConfigText: mockSaveMcpConfigText,
}))

const {
  mockInstallSkills,
  mockUninstallSkill,
  mockResolveBindableSkillIds,
  mockSaveSkillBindings,
  mockCreateSkill,
} = vi.hoisted(() => ({
  mockInstallSkills: vi.fn(),
  mockUninstallSkill: vi.fn(),
  mockResolveBindableSkillIds: vi.fn(async (_agentDir: string, _agentId: string, ids: readonly string[]) => [...new Set(ids)]),
  mockSaveSkillBindings: vi.fn(async (_agentDir: string, _updater: unknown) => undefined),
  mockCreateSkill: vi.fn(async (agentDir: string, spec: { id: string; bindAgentIds?: string[] }) => ({
    id: spec.id,
    path: `${agentDir}/skills/${spec.id}`,
    boundAgents: spec.bindAgentIds ?? [],
  })),
}))
vi.mock('../../../src/main/skills/skills-manager.js', () => ({
  installSkillsFromDirectory: mockInstallSkills,
  uninstallSkill: mockUninstallSkill,
  resolveBindableSkillIds: mockResolveBindableSkillIds,
  saveSkillBindings: mockSaveSkillBindings,
  createSkill: mockCreateSkill,
}))
const { mockWriteLog } = vi.hoisted(() => ({ mockWriteLog: vi.fn() }))
vi.mock('../../../src/main/logger.js', () => ({ writeLog: mockWriteLog }))

const { mockRunDelegatedNovelTask, mockAbortDelegatedRun } = vi.hoisted(() => ({
  mockRunDelegatedNovelTask: vi.fn(),
  mockAbortDelegatedRun: vi.fn(() => false),
}))
vi.mock('../../../src/main/agent/global-delegate.js', () => ({
  runDelegatedNovelTask: mockRunDelegatedNovelTask,
  abortDelegatedRun: mockAbortDelegatedRun,
  attachGlobalDelegateWindowManager: vi.fn(),
  // 执行器前置中止登记（🟠 修复配套）：真实实现返回 AbortController，未被 abort 时行为与旧路径一致
  registerDelegatedRun: vi.fn(() => new AbortController()),
  releaseDelegatedRun: vi.fn(),
}))

// 置备（import-staging）：stageImport 与收口桩化（真实实现建书、落台账与候选表、维护导入态）；
// resolveImportSources 保留真实实现（弹窗入口的路径形态校验就在它里面）
const { mockStageImport, mockFinishImport } = vi.hoisted(() => ({
  mockStageImport: vi.fn(),
  mockFinishImport: vi.fn(async () => undefined),
}))
vi.mock('../../../src/main/agent/import-staging.js', async importOriginal => {
  const mod = await importOriginal<typeof importStagingMod>()
  return {
    ...mod,
    stageImport: mockStageImport,
    finishImport: mockFinishImport,
    attachImportStagingWindowManager: vi.fn(),
  }
})

// 草稿复制的文件系统副作用桩化（其余导出保留真实实现）
// lstat 故障注入：源路径逐段复核遇「非 ENOENT 的真实 IO 故障」（权限/占用）在真实 FS 上无法跨平台
// 稳定构造，仅对 lstat 按路径后缀注入一次性 EACCES，其余 fs 调用（含 lstat/realpath 逐段复核、
// 覆盖层 readFile 与 .bak 备份 writeFile）保持真实
// realpath 例外：工作空间根（/root）是虚拟路径（createNovel 桩化不落盘），目标父目录的包含性
// 复核按词法路径原样返回（模拟建书后目录已存在）；其余路径（草稿根等真实临时目录）仍交真实实现
const fsFault = vi.hoisted(() => ({ lstat: null as { suffix: string; error: Error } | null }))
vi.mock('node:fs/promises', async importOriginal => {
  const mod = await importOriginal<typeof import('node:fs/promises')>()
  const virtualWorkspaceRoot = resolve('/root')
  const isVirtualWorkspacePath = (path: string): boolean =>
    path === virtualWorkspaceRoot || path.startsWith(`${virtualWorkspaceRoot}\\`) || path.startsWith(`${virtualWorkspaceRoot}/`)
  return {
    ...mod,
    mkdir: vi.fn(async () => undefined),
    copyFile: vi.fn(async () => undefined),
    lstat: async (path: Parameters<typeof mod.lstat>[0], options?: Parameters<typeof mod.lstat>[1]) => {
      if (fsFault.lstat && String(path).endsWith(fsFault.lstat.suffix)) {
        const error = fsFault.lstat.error
        fsFault.lstat = null
        throw error
      }
      return mod.lstat(path, options)
    },
    realpath: async (path: Parameters<typeof mod.realpath>[0], options?: Parameters<typeof mod.realpath>[1]) => {
      const lexical = resolve(String(path))
      if (isVirtualWorkspacePath(lexical)) return lexical
      return mod.realpath(path, options)
    }
  }
})
const mockMkdir = fsMkdir as unknown as Mock
const mockCopyFile = copyFile as unknown as Mock

const mockListSend = vi.hoisted(() => vi.fn())
/** 列表窗 webContents 稳定桩：requireGlobalWindow 正向校验要求 sender === getListWebContents()，
 *  每次调用返回新对象会让全部合法事件被拒——测试事件统一引用本对象 */
const LIST_SENDER = { send: mockListSend }
/** WindowManager 桩：仅含被测模块消费的成员 */
interface WindowManagerStub {
  onNovelWindowClosed: Mock
  getListWebContents: Mock
  registerGlobalSession: Mock
  broadcastNovelsChanged: Mock
  broadcastRendererConfigChanged: Mock
  getNovelIdByWebContents: Mock
}
const mockWindowManager: WindowManagerStub = {
  onNovelWindowClosed: vi.fn(),
  getListWebContents: vi.fn(() => LIST_SENDER),
  registerGlobalSession: vi.fn(),
  broadcastNovelsChanged: vi.fn(),
  broadcastRendererConfigChanged: vi.fn(),
  getNovelIdByWebContents: vi.fn(() => null),
}
const windowManager = mockWindowManager as unknown as WindowManager

const GLOBAL_SESSION = C().globalAssistant.sessionId
const GLOBAL_AGENT = C().globalAssistant.agentId
const AGENT_FALLBACK_KEY = `agent:${GLOBAL_AGENT}`
const ACTION_SESSION = 'sess-actions'

function getHandler(channel: string): IpcHandler {
  const h = handlers.get(channel)
  if (!h) throw new Error(`Handler not found for channel: ${channel}`)
  return h
}

/** 提案一张确认卡（模拟全局工具侧行为），返回卡片副本 */
function propose(kind: GlobalActionCard['kind'], params: unknown, preview: string[] = [], sessionId = ACTION_SESSION): GlobalActionCard {
  return saveGlobalAction({ sessionId, kind, params: params as GlobalActionCard['params'], preview })
}

function pendingCard(id: string): GlobalActionCard {
  const card = listGlobalActions().find(item => item.id === id)
  if (!card) throw new Error(`卡片不存在: ${id}`)
  return card
}

/** 确认 IPC 立即返回 executing 态；助手收敛主进程异步终态后返回终态卡（断言面消费 status/result） */
async function confirmCard(id: string, overrides?: Record<string, unknown>): Promise<GlobalActionCard> {
  const response = await getHandler(C().ipcChannels.GLOBAL_ACTION_CONFIRM)({ sender: LIST_SENDER } as never, overrides ? { actionId: id, sessionId: ACTION_SESSION, overrides } : { actionId: id, sessionId: ACTION_SESSION }) as GlobalActionConfirmResponse
  expect(response.action.status).toBe('executing')
  await vi.waitFor(() => {
    const status = pendingCard(id).status
    if (status !== 'executed' && status !== 'failed') throw new Error(`确认卡尚未终态: ${status}`)
  }, { timeout: 10_000 })
  return pendingCard(id)
}

/** 落一份真实临时原稿：原稿校验走真实 stat/isTextFileName（仅源路径存在性无法桩化） */
async function seedManuscript(name: string, content = '第一章\n正文'): Promise<{ dir: string; file: string }> {
  const dir = await mkdtemp(join(tmpdir(), 'inkmind-ga-import-'))
  const file = join(dir, name)
  await writeFile(file, content, 'utf-8')
  return { dir, file }
}

/** 草稿源走真实 lstat/realpath 逐段复核（copyDraftsIntoNovel 拒绝链接与非普通文件）：
 *  草稿根须为真实目录，源文件须为真实普通文件；复制动作本身仍由 mockCopyFile 断言 */
let draftsRoot: string
const draftsDirs: string[] = []
function seedDraft(draftName: string, fileName: string, content = '草稿正文'): string {
  mkdirSync(join(draftsRoot, draftName), { recursive: true })
  const file = join(draftsRoot, draftName, fileName)
  writeFileSync(file, content, 'utf-8')
  return file
}

// 可配置绑定的非 general 代理（技能 bind 用例）
const BINDABLE_AGENT = Object.keys(agentLabels()).find(id => id !== C().agents.novelGeneralId)!

let novelWindowClosedCb: (novelId: string) => void

beforeAll(() => {
  // 全文件仅注册一次：真实 global-action-store 的创建监听器集合无清空入口，
  // 重复注册会让每张新卡被推送多次，干扰「推送恰好一次」的行为断言
  registerGlobalAssistantIpc(windowManager)
  novelWindowClosedCb = mockWindowManager.onNovelWindowClosed.mock.calls[0][0] as (novelId: string) => void
})

beforeEach(() => {
  vi.clearAllMocks()
  clearGlobalActions()
  clearAllMountedPaths()
  fsFault.lstat = null
  mockGetSessionManager.mockReturnValue(mockSessionManager)
  mockGetWorkspaceRoot.mockResolvedValue('/root')
  mockReadAppConfigStrict.mockReset()
  mockReadAppConfigStrict.mockResolvedValue({ workspaceRoot: '/root', novels: [] })
  mockWindowManager.getNovelIdByWebContents.mockReturnValue(null)
  mockWindowManager.getListWebContents.mockReturnValue(LIST_SENDER)
  mockIsSafeRelativePath.mockImplementation((v: unknown): v is string => typeof v === 'string' && !!v && !v.includes('..'))
  mockReadJson.mockResolvedValue({})
  mockParseMcpConfig.mockImplementation((raw: string) => (JSON.parse(raw).servers ?? {}) as Record<string, unknown>)
  // 草稿源逐段 lstat/realpath 复核要求真实目录：每个用例一份真实草稿根（复制动作仍由 mockCopyFile 断言）
  draftsRoot = mkdtempSync(join(tmpdir(), 'inkmind-ga-drafts-'))
  draftsDirs.push(draftsRoot)
  mockDraftsRootDir.mockReturnValue(draftsRoot)
})

afterEach(async () => {
  vi.unstubAllGlobals()
  for (const dir of draftsDirs.splice(0)) await rm(dir, { recursive: true, force: true })
})

describe('注册副作用：窗口关闭清理与确认卡推送', () => {
  it('列表窗（全局会话）关闭时清空确认卡与全部挂载登记（含会话轮换派生键）', () => {
    propose('updateMcp', { content: '{}' })
    registerMountedPaths('sess-rotated', [join('D:\\ext', 'a.txt')])
    novelWindowClosedCb(GLOBAL_SESSION)
    expect(listGlobalActions()).toEqual([])
    expect(actualRegistry.isMountedDir(AGENT_FALLBACK_KEY, 'D:\\ext')).toBe(false)
    expect(actualRegistry.isMountedDir('sess-rotated', 'D:\\ext')).toBe(false)
  })

  it('小说窗口关闭不影响全局确认卡与挂载登记', () => {
    propose('updateMcp', { content: '{}' })
    registerMountedPaths('sess-rotated', [join('D:\\ext', 'a.txt')])
    novelWindowClosedCb('novel-x')
    expect(listGlobalActions()).toHaveLength(1)
    expect(actualRegistry.isMountedDir('sess-rotated', 'D:\\ext')).toBe(true)
  })

  it('新卡创建即推送列表窗（GLOBAL_ACTION_CHANGED 携带卡片副本）', () => {
    const card = propose('updateMcp', { content: '{}' })
    expect(mockListSend).toHaveBeenCalledTimes(1)
    const [channel, payload] = mockListSend.mock.calls[0]
    expect(channel).toBe(C().ipcChannels.GLOBAL_ACTION_CHANGED)
    expect(payload).toMatchObject({ id: card.id, kind: 'updateMcp', status: 'pending' })
  })

  it('列表窗未打开（webContents 为 null）时创建卡片不推送也不报错', () => {
    mockWindowManager.getListWebContents.mockReturnValue(null)
    expect(() => propose('updateMcp', { content: '{}' })).not.toThrow()
    expect(mockListSend).not.toHaveBeenCalled()
  })
})

describe('global:chat 入口约束', () => {
  const chat = () => getHandler(C().ipcChannels.GLOBAL_CHAT)

  it('非对象载荷拒绝', async () => {
    await expect(chat()({ sender: LIST_SENDER } as never, null)).rejects.toThrow('全局对话参数无效')
  })

  it('非列表窗 sender 借用全局通道被拒绝（正向校验 sender === 列表窗 webContents）', async () => {
    // 小说窗口（或其他受信窗口）的 webContents 不等于 getListWebContents()，一律拒绝——
    // 此前反向拒绝（仅挡小说窗反查命中）会让设置窗等通过守卫执行高权限确认卡
    mockWindowManager.getNovelIdByWebContents.mockReturnValue('novel-1')
    await expect(chat()({ sender: { id: 'novel-wc' } } as never, { text: 'hi' })).rejects.toThrow('全局助手仅在小说列表窗口可用')
    expect(mockSessionManager.chat).not.toHaveBeenCalled()
    // 设置窗等未绑定小说的窗口同样被拒（sender 非列表窗即拒，与反查结果无关）
    mockWindowManager.getNovelIdByWebContents.mockReturnValue(null)
    await expect(chat()({ sender: { id: 'settings-wc' } } as never, { text: 'hi' })).rejects.toThrow('全局助手仅在小说列表窗口可用')
  })

  it('工作空间未初始化时抛出', async () => {
    mockGetWorkspaceRoot.mockResolvedValue(null)
    await expect(chat()({ sender: LIST_SENDER } as never, { text: 'hi' })).rejects.toThrow(C().uiMessages.workspaceNotReady)
  })

  it('会话引擎未就绪时抛出', async () => {
    mockGetSessionManager.mockReturnValue(null)
    await expect(chat()({ sender: LIST_SENDER } as never, { text: 'hi' })).rejects.toThrow('会话引擎未就绪')
  })

  it('缺省代理回全局助手代理，文本 trim 后透传，会话锚点随根目录刷新', async () => {
    mockSessionManager.chat.mockResolvedValue({ accepted: true })
    const result = await chat()({ sender: LIST_SENDER } as never, { text: '  你好  ' })
    expect(result).toEqual({ accepted: true })
    expect(mockWindowManager.registerGlobalSession).toHaveBeenCalledWith('/root')
    expect(mockSessionManager.chat).toHaveBeenCalledWith(GLOBAL_SESSION, { agentId: GLOBAL_AGENT, text: '你好' })
  })

  it.each([
    ['作用域外代理（writer 仅小说工作台）', { agentId: 'novel-writer', text: 'hi' }, '不可在列表页使用'],
    ['非字符串代理', { agentId: 7, text: 'hi' }, '全局助手代理无效'],
    ['空文本', { text: '   ' }, '对话内容无效'],
    ['超长文本', { text: 'x'.repeat(C().validation.chatTextMaxLength + 1) }, '对话内容无效'],
    ['非数组上下文文件', { text: 'hi', userContextFiles: 'a' }, '上下文文件参数无效'],
    ['超量上下文文件', { text: 'hi', userContextFiles: Array.from({ length: C().limits.externalPickMaxFileCount + 1 }, (_, i) => join('D:\\', `f${i}.txt`)) }, '上下文文件参数无效'],
    ['非字符串文件项', { text: 'hi', userContextFiles: [1] }, '上下文文件参数无效'],
    ['空白文件项', { text: 'hi', userContextFiles: ['  '] }, '上下文文件参数无效'],
    ['相对路径文件项', { text: 'hi', userContextFiles: ['正文/a.md'] }, '全局助手会话仅支持挂载外部文件（绝对路径）'],
    ['非法会话 ID', { text: 'hi', sessionId: '  ' }, '会话 ID 无效'],
    ['非法思考档位', { text: 'hi', thinkingLevel: 'turbo' }, '思考档位参数无效'],
  ])('拒绝非法入参：%s', async (_label, data, message) => {
    await expect(chat()({ sender: LIST_SENDER } as never, data)).rejects.toThrow(message)
    expect(mockSessionManager.chat).not.toHaveBeenCalled()
  })

  it('白名单内代理与会话 ID 透传；挂载登记落在显式会话键', async () => {
    mockSessionManager.chat.mockResolvedValue({ accepted: true })
    const external = resolve('/外部', 'a.txt')
    await chat()({ sender: LIST_SENDER } as never, {
      agentId: GLOBAL_AGENT,
      text: 'hi',
       sessionId: 'sess-1',
       userContextFiles: [` ${external} `],
     })
    expect(mockSessionManager.chat).toHaveBeenCalledWith(GLOBAL_SESSION, {
      agentId: GLOBAL_AGENT,
      text: 'hi',
       sessionId: 'sess-1',
       userContextFiles: [external],
     })
    expect(actualRegistry.isMountedDir('sess-1', dirname(external))).toBe(true)
  })

  it('无会话 ID 时挂载登记回落 agent:<代理> 键', async () => {
    mockSessionManager.chat.mockResolvedValue({ accepted: true })
    const external = resolve('/ext', 'a.txt')
    await chat()({ sender: LIST_SENDER } as never, { text: 'hi', userContextFiles: [external] })
    expect(actualRegistry.isMountedDir(AGENT_FALLBACK_KEY, dirname(external))).toBe(true)
  })

  it('技能清单通道已移除：载荷里的 skillIds 一律忽略，手势正文逐字透传', async () => {
    mockSessionManager.chat.mockResolvedValue({ accepted: true })
    await chat()({ sender: LIST_SENDER } as never, { text: '/import-novel 导入', skillIds: ['s1'] })
    const call = mockSessionManager.chat.mock.calls.at(-1)![1] as Record<string, unknown>
    expect(call.text).toBe('/import-novel 导入')
    expect('skillIds' in call).toBe(false)
  })
})

describe('会话控制通道', () => {
  it('global:switch-agent 经作用域校验后委托会话引擎', async () => {
    mockSessionManager.switchAgent.mockResolvedValue({ ok: true })
    const result = await getHandler(C().ipcChannels.GLOBAL_SWITCH_AGENT)({ sender: LIST_SENDER } as never, { agentId: GLOBAL_AGENT })
    expect(result).toEqual({ ok: true })
    expect(mockSessionManager.switchAgent).toHaveBeenCalledWith(GLOBAL_SESSION, GLOBAL_AGENT, undefined)
    await expect(getHandler(C().ipcChannels.GLOBAL_SWITCH_AGENT)({ sender: LIST_SENDER } as never, { agentId: 'novel-writer' })).rejects.toThrow('不可在列表页使用')
    await expect(getHandler(C().ipcChannels.GLOBAL_SWITCH_AGENT)({ sender: LIST_SENDER } as never, 'x')).rejects.toThrow('切换代理参数无效')
  })

  it('global:new-session 重置上下文：轮换成功后确认卡与挂载登记一并清空', async () => {
    propose('updateMcp', { content: '{}' })
    registerMountedPaths('sess-old', [join('D:\\ext', 'a.txt')])
    mockSessionManager.newSession.mockResolvedValue({ agentId: GLOBAL_AGENT, rotated: true })
    const result = await getHandler(C().ipcChannels.GLOBAL_NEW_SESSION)({ sender: LIST_SENDER } as never, { agentId: GLOBAL_AGENT })
    expect(result).toEqual({ agentId: GLOBAL_AGENT, rotated: true })
    expect(mockSessionManager.newSession).toHaveBeenCalledWith(GLOBAL_SESSION, GLOBAL_AGENT, undefined)
    expect(listGlobalActions()).toEqual([])
    expect(actualRegistry.isMountedDir('sess-old', 'D:\\ext')).toBe(false)
  })

  it('global:new-session 指定会话轮换：只清被轮换会话的确认卡，其它历史会话卡保留', async () => {
    const cardA = propose('updateMcp', { content: '{}' }, [], 'sess-a')
    const cardB = propose('updateMcp', { content: '{"servers":{}}' }, [], 'sess-b')
    mockSessionManager.newSession.mockResolvedValue({ agentId: GLOBAL_AGENT, rotated: true })
    await getHandler(C().ipcChannels.GLOBAL_NEW_SESSION)({ sender: LIST_SENDER } as never, { agentId: GLOBAL_AGENT, sessionId: 'sess-a' })
    expect(mockSessionManager.newSession).toHaveBeenCalledWith(GLOBAL_SESSION, GLOBAL_AGENT, 'sess-a')
    expect(listGlobalActions().map(item => item.id)).toEqual([cardB.id])
    expect(getGlobalAction(cardA.id)).toBeNull()
  })

  it('global:new-session 轮换被拒（rotated:false，任务运行中）：确认卡与挂载登记原样保留（拒绝路径零副作用）', async () => {
    // 渲染层收到 rotated:false 会放弃轮换、保留本地状态；确认卡无持久化，
    // 若清理先于 newSession 执行，待确认项会在旧上下文仍可用时被静默丢失
    const card = propose('updateMcp', { content: '{}' })
    registerMountedPaths('sess-old', [join('D:\\ext', 'a.txt')])
    mockSessionManager.newSession.mockResolvedValue({ agentId: GLOBAL_AGENT, rotated: false, reason: 'task_running' })
    const result = await getHandler(C().ipcChannels.GLOBAL_NEW_SESSION)({ sender: LIST_SENDER } as never, { agentId: GLOBAL_AGENT })
    expect(result).toEqual({ agentId: GLOBAL_AGENT, rotated: false, reason: 'task_running' })
    expect(listGlobalActions().map(item => item.id)).toEqual([card.id])
    expect(actualRegistry.isMountedDir('sess-old', 'D:\\ext')).toBe(true)
  })

  it('global:new-session 无载荷/无代理时以缺省形态委托', async () => {
    mockSessionManager.newSession.mockResolvedValue({ agentId: null, cleared: true })
    await getHandler(C().ipcChannels.GLOBAL_NEW_SESSION)({ sender: LIST_SENDER } as never, undefined)
    expect(mockSessionManager.newSession).toHaveBeenCalledWith(GLOBAL_SESSION, undefined, undefined)
    await expect(getHandler(C().ipcChannels.GLOBAL_NEW_SESSION)({ sender: LIST_SENDER } as never, 'x')).rejects.toThrow('新会话参数无效')
    await expect(getHandler(C().ipcChannels.GLOBAL_NEW_SESSION)({ sender: LIST_SENDER } as never, { agentId: 'novel-writer' })).rejects.toThrow('不可在列表页使用')
  })

  it('global:list-agents 非列表窗 sender 拒绝（fail-closed，与其他全局 handler 同姿态）', async () => {
    const list = getHandler(C().ipcChannels.GLOBAL_LIST_AGENTS)
    await expect(list({ sender: { id: 'settings-wc' } } as never, undefined)).rejects.toThrow('全局助手仅在小说列表窗口可用')
    // 列表窗未打开（webContents 为 null）时同样拒绝：归属校验无法完成即 fail-closed
    mockWindowManager.getListWebContents.mockReturnValue(null)
    await expect(list({ sender: LIST_SENDER } as never, undefined)).rejects.toThrow('全局助手仅在小说列表窗口可用')
  })

  it('global:abort 任务 ID 可选，超长拒绝', async () => {
    mockSessionManager.abort.mockResolvedValue({ aborted: true })
    await getHandler(C().ipcChannels.GLOBAL_ABORT)({ sender: LIST_SENDER } as never, undefined)
    expect(mockSessionManager.abort).toHaveBeenCalledWith(GLOBAL_SESSION, undefined)
    await getHandler(C().ipcChannels.GLOBAL_ABORT)({ sender: LIST_SENDER } as never, { taskId: 't1' })
    expect(mockSessionManager.abort).toHaveBeenCalledWith(GLOBAL_SESSION, 't1')
    await expect(getHandler(C().ipcChannels.GLOBAL_ABORT)({ sender: LIST_SENDER } as never, { taskId: 't'.repeat(C().validation.taskIdMaxLength + 1) })).rejects.toThrow('任务 ID 无效')
    await expect(getHandler(C().ipcChannels.GLOBAL_ABORT)({ sender: LIST_SENDER } as never, 'x')).rejects.toThrow('中止任务参数无效')
  })

  it('global:pending-update 透传三动作；动作与标识非法在入口拒绝', async () => {
    mockSessionManager.updatePending.mockResolvedValue({ ok: true })
    await expect(getHandler(C().ipcChannels.GLOBAL_PENDING_UPDATE)({ sender: LIST_SENDER } as never, { pendingId: 'p1', action: 'cancel' }))
      .resolves.toEqual({ ok: true })
    expect(mockSessionManager.updatePending).toHaveBeenCalledWith(GLOBAL_SESSION, 'p1', 'cancel')
    await expect(getHandler(C().ipcChannels.GLOBAL_PENDING_UPDATE)({ sender: LIST_SENDER } as never, { pendingId: 'p1', action: 'raise' }))
      .rejects.toThrow('待送达操作无效')
    await expect(getHandler(C().ipcChannels.GLOBAL_PENDING_UPDATE)({ sender: LIST_SENDER } as never, { action: 'cancel' }))
      .rejects.toThrow('待送达标识无效')
  })

  it('global:fork-session 回退/分支参数解析：列表窗归属门 + 分支键透传 + 非法输入拒绝', async () => {
    mockSessionManager.forkSession.mockResolvedValue({ success: true })
    await expect(getHandler(C().ipcChannels.GLOBAL_FORK_SESSION)({ sender: LIST_SENDER } as never, { targetId: 'm1', sessionId: 's1' }))
      .resolves.toEqual({ success: true })
    expect(mockSessionManager.forkSession).toHaveBeenCalledWith(GLOBAL_SESSION, { sessionId: 's1', targetId: 'm1' })

    // sessionId 缺省不进载荷（会话管理器按当前代理回落共享键）
    await getHandler(C().ipcChannels.GLOBAL_FORK_SESSION)({ sender: LIST_SENDER } as never, { targetId: 'm1' })
    expect(mockSessionManager.forkSession).toHaveBeenLastCalledWith(GLOBAL_SESSION, { targetId: 'm1' })

    // 在新对话中分支：目标会话键透传（种子登记到新会话键名下）
    await getHandler(C().ipcChannels.GLOBAL_FORK_SESSION)({ sender: LIST_SENDER } as never, { targetId: 'm1', sessionId: 's1', targetSessionId: 's2' })
    expect(mockSessionManager.forkSession).toHaveBeenLastCalledWith(GLOBAL_SESSION, { sessionId: 's1', targetId: 'm1', targetSessionId: 's2' })

    // 非列表窗 sender 拒绝（与其余全局 handler 同姿态）
    await expect(getHandler(C().ipcChannels.GLOBAL_FORK_SESSION)({ sender: { id: 'other' } } as never, { targetId: 'm1' }))
      .rejects.toThrow('全局助手仅在小说列表窗口可用')
    // 缺 targetId / 非字符串 sessionId 与 targetSessionId / 非对象载荷：入口拒绝，不透传会话管理器
    const callsBefore = mockSessionManager.forkSession.mock.calls.length
    await expect(getHandler(C().ipcChannels.GLOBAL_FORK_SESSION)({ sender: LIST_SENDER } as never, {}))
      .rejects.toThrow(C().uiMessages.forkNoTarget)
    await expect(getHandler(C().ipcChannels.GLOBAL_FORK_SESSION)({ sender: LIST_SENDER } as never, { targetId: 'm1', sessionId: 7 }))
      .rejects.toThrow('会话 ID 无效')
    await expect(getHandler(C().ipcChannels.GLOBAL_FORK_SESSION)({ sender: LIST_SENDER } as never, { targetId: 'm1', targetSessionId: 7 }))
      .rejects.toThrow('分支目标会话 ID 无效')
    await expect(getHandler(C().ipcChannels.GLOBAL_FORK_SESSION)({ sender: LIST_SENDER } as never, 'x'))
      .rejects.toThrow('回退参数无效')
    expect(mockSessionManager.forkSession.mock.calls.length).toBe(callsBefore)
  })

  it('global:chat 投递方式透传；非法值在入口拒绝', async () => {
    mockGetWorkspaceRoot.mockResolvedValue('/root')
    mockSessionManager.chat.mockResolvedValue({ kind: 'chat', taskId: 't1', accepted: true })
    await getHandler(C().ipcChannels.GLOBAL_CHAT)({ sender: LIST_SENDER } as never, { agentId: 'global', text: 'hi', delivery: 'queue' })
    expect(mockSessionManager.chat).toHaveBeenCalledWith(GLOBAL_SESSION, expect.objectContaining({ delivery: 'queue' }))
    await getHandler(C().ipcChannels.GLOBAL_CHAT)({ sender: LIST_SENDER } as never, { agentId: 'global', text: 'hi', delivery: 'after' })
    expect(mockSessionManager.chat).toHaveBeenCalledWith(GLOBAL_SESSION, expect.objectContaining({ delivery: 'after' }))
    await expect(getHandler(C().ipcChannels.GLOBAL_CHAT)({ sender: LIST_SENDER } as never, { agentId: 'global', text: 'hi', delivery: 'now' }))
      .rejects.toThrow('投递方式无效')
  })

  it('global:clear-session 销毁成功后释放该会话挂载登记并回传结果', async () => {
    registerMountedPaths('sess-9', [join('D:\\ext', 'a.txt')])
    mockSessionManager.discardSessions.mockResolvedValue({ discarded: ['sess-9'] })
    const result = await getHandler(C().ipcChannels.GLOBAL_CLEAR_SESSION)({ sender: LIST_SENDER } as never, { sessionId: 'sess-9' })
    expect(result).toEqual({ discarded: ['sess-9'] })
    expect(mockSessionManager.discardSessions).toHaveBeenCalledWith(GLOBAL_SESSION, ['sess-9'])
    expect(actualRegistry.isMountedDir('sess-9', 'D:\\ext')).toBe(false)
    // 批量销毁：逐键释放挂载登记
    registerMountedPaths('sess-10', [join('D:\\ext', 'b.txt')])
    mockSessionManager.discardSessions.mockResolvedValue({ discarded: ['sess-10'] })
    await getHandler(C().ipcChannels.GLOBAL_CLEAR_SESSION)({ sender: LIST_SENDER } as never, { sessionIds: ['sess-10'] })
    expect(actualRegistry.isMountedDir('sess-10', 'D:\\ext')).toBe(false)
    await expect(getHandler(C().ipcChannels.GLOBAL_CLEAR_SESSION)({ sender: LIST_SENDER } as never, {})).rejects.toThrow('会话 ID 无效')
    await expect(getHandler(C().ipcChannels.GLOBAL_CLEAR_SESSION)({ sender: LIST_SENDER } as never, null)).rejects.toThrow('清除会话参数无效')
  })

  it('global:clear-session 被拒（discarded:[]，任务运行中）：挂载登记原样保留（拒绝路径零副作用）', async () => {
    registerMountedPaths('sess-9', [join('D:\\ext', 'a.txt')])
    mockSessionManager.discardSessions.mockResolvedValue({ discarded: [] })
    const result = await getHandler(C().ipcChannels.GLOBAL_CLEAR_SESSION)({ sender: LIST_SENDER } as never, { sessionId: 'sess-9' })
    expect(result).toEqual({ discarded: [] })
    expect(actualRegistry.isMountedDir('sess-9', 'D:\\ext')).toBe(true)
  })

  it('global:action-list 按会话返回确认卡（创建序），不串显其它会话', async () => {
    const a = propose('updateMcp', { content: '{}' })
    const b = propose('manageSkills', { operation: 'install', sourceDir: '/s' })
    const other = propose('updateMcp', { content: '{"servers":{}}' }, [], 'sess-other')
    const result = await getHandler(C().ipcChannels.GLOBAL_ACTION_LIST)({ sender: LIST_SENDER } as never, { sessionId: ACTION_SESSION }) as { actions: GlobalActionCard[] }
    expect(result.actions.map(item => item.id)).toEqual([a.id, b.id])
    expect(result.actions.some(item => item.id === other.id)).toBe(false)
    await expect(getHandler(C().ipcChannels.GLOBAL_ACTION_LIST)({ sender: LIST_SENDER } as never, undefined)).rejects.toThrow('确认卡列表参数无效')
    await expect(getHandler(C().ipcChannels.GLOBAL_ACTION_LIST)({ sender: LIST_SENDER } as never, {})).rejects.toThrow('会话 ID 无效')
  })

  it('global:action-discard 放弃本会话待确认卡；跨会话与未知 ID 返回 false', async () => {
    const card = propose('updateMcp', { content: '{}' })
    const discard = getHandler(C().ipcChannels.GLOBAL_ACTION_DISCARD)
    expect(await discard({ sender: LIST_SENDER } as never, { actionId: card.id, sessionId: 'sess-other' })).toEqual({ discarded: false })
    expect(pendingCard(card.id).status).toBe('pending')
    expect(await discard({ sender: LIST_SENDER } as never, { actionId: card.id, sessionId: ACTION_SESSION })).toEqual({ discarded: true })
    expect(listGlobalActions()).toEqual([])
    expect(await discard({ sender: LIST_SENDER } as never, { actionId: card.id, sessionId: ACTION_SESSION })).toEqual({ discarded: false })
    await expect(discard({ sender: LIST_SENDER } as never, { sessionId: ACTION_SESSION })).rejects.toThrow('确认卡 ID 无效')
    await expect(discard({ sender: LIST_SENDER } as never, { actionId: card.id })).rejects.toThrow('会话 ID 无效')
    await expect(discard({ sender: LIST_SENDER } as never, 'x')).rejects.toThrow('放弃确认卡参数无效')
  })
})

describe('global:action-confirm 生命周期', () => {
  it('入参校验：非对象/空 ID 拒绝', async () => {
    const confirm = getHandler(C().ipcChannels.GLOBAL_ACTION_CONFIRM)
    await expect(confirm({ sender: LIST_SENDER } as never, null)).rejects.toThrow('确认卡参数无效')
    await expect(confirm({ sender: LIST_SENDER } as never, { actionId: '  ', sessionId: ACTION_SESSION })).rejects.toThrow('确认卡 ID 无效')
    await expect(confirm({ sender: LIST_SENDER } as never, { actionId: 'a-1' })).rejects.toThrow('会话 ID 无效')
  })

  it('跨会话确认被拒：卡保持 pending，归属会话仍可确认', async () => {
    const card = propose('updateSettings', { patch: { 'ui.commandPaletteMaxResults': 60 } })
    await expect(getHandler(C().ipcChannels.GLOBAL_ACTION_CONFIRM)({ sender: LIST_SENDER } as never, { actionId: card.id, sessionId: 'sess-other' })).rejects.toThrow('确认卡不存在、已放弃或正在执行')
    expect(pendingCard(card.id).status).toBe('pending')
    const result = await confirmCard(card.id)
    expect(result.status).toBe('executed')
  })

  it('未知卡片确认拒绝', async () => {
    await expect(confirmCard('no-such-id')).rejects.toThrow('确认卡不存在、已放弃或正在执行')
  })

  it('执行成功：确认即回 executing，异步终态 executed 结果回卡', async () => {
    const card = propose('updateSettings', { patch: { 'ui.commandPaletteMaxResults': 60 } })
    const result = await confirmCard(card.id)
    expect(result.status).toBe('executed')
    expect(result.result?.ok).toBe(true)
    expect(pendingCard(card.id).status).toBe('executed')
    // 状态迁移全程推送：pending（创建）→ executing（确认瞬间）→ executed（终态），卡面流转不依赖 IPC 返回
    const statuses = mockListSend.mock.calls
      .filter(call => call[0] === C().ipcChannels.GLOBAL_ACTION_CHANGED)
      .map(call => (call[1] as GlobalActionCard).status)
    expect(statuses).toEqual(['pending', 'executing', 'executed'])
  })

  it('执行失败：异步终态 failed，失败原因如实回卡并推送', async () => {
    mockGetWorkspaceRoot.mockResolvedValue(null)
    const card = propose('updateSettings', { patch: { 'ui.commandPaletteMaxResults': 60 } })
    const result = await confirmCard(card.id)
    expect(result.status).toBe('failed')
    expect(result.result).toEqual({ ok: false, message: C().uiMessages.workspaceNotReady })
    // 失败终态同样经 GLOBAL_ACTION_CHANGED 送达列表窗（渲染层据推送定格卡片，不依赖 IPC 返回）
    const pushes = mockListSend.mock.calls.filter(call => call[0] === C().ipcChannels.GLOBAL_ACTION_CHANGED)
    expect(pushes.at(-1)?.[1]).toMatchObject({ id: card.id, status: 'failed', result: { ok: false, message: C().uiMessages.workspaceNotReady } })
  })

  it('已放弃的卡片不可再确认', async () => {
    const card = propose('updateMcp', { content: '{}' })
    await getHandler(C().ipcChannels.GLOBAL_ACTION_DISCARD)({ sender: LIST_SENDER } as never, { actionId: card.id, sessionId: ACTION_SESSION })
    await expect(confirmCard(card.id)).rejects.toThrow('确认卡不存在、已放弃或正在执行')
  })

  it('携带任意 overrides 的确认一律拒绝：参数覆盖入口已随导入卡移除', async () => {
    const card = propose('updateMcp', { content: '{}' })
    await expect(confirmCard(card.id, { mode: 'enrich' })).rejects.toThrow('确认卡不支持修改参数')
    // 拒绝发生在卡片查找与执行之前：卡片保持 pending
    expect(pendingCard(card.id).status).toBe('pending')
    // 不存在的卡片 ID 携带 overrides 同样先拒（覆盖参数校验先于卡片查找）
    await expect(confirmCard('ghost', { mode: 'enrich' })).rejects.toThrow('确认卡不支持修改参数')
  })

  it('overrides 非对象形态（字符串/数值/空对象/null）同样拒绝', async () => {
    const confirm = getHandler(C().ipcChannels.GLOBAL_ACTION_CONFIRM)
    const card = propose('updateMcp', { content: '{}' })
    for (const overrides of ['x', 3, {}, null]) {
      await expect(confirm({ sender: LIST_SENDER } as never, { actionId: card.id, sessionId: ACTION_SESSION, overrides })).rejects.toThrow('确认卡不支持修改参数')
    }
    expect(pendingCard(card.id).status).toBe('pending')
  })
})

describe('global:import-start 弹窗导入（登记授权 + 发起一轮等价对话）', () => {
  const start = () => getHandler(C().ipcChannels.GLOBAL_IMPORT_START)

  beforeEach(() => {
    mockSessionManager.chat.mockClear().mockResolvedValue({ accepted: true })
    mockWindowManager.broadcastNovelsChanged.mockClear()
  })

  it('合法参数：只登记来源导入授权，确认卡队列不承接导入卡（等价指令由渲染层经 GLOBAL_CHAT 发出）', async () => {
    const { dir, file } = await seedManuscript('稿.txt')
    try {
      const response = await start()({ sender: LIST_SENDER } as never, { sources: [dir, file] }) as GlobalImportStartResponse
      expect(response).toEqual({ started: true })
      // 来源授权已登记（import_novel 工具据此放行）：登记键与随后的对话轮同键
      const expectedKey = `${C().paths.agentSessionPrefix}${C().globalAssistant.agentId}`
      expect(resolveImportIntent(expectedKey, [dir, file])).not.toBeNull()
      // 显式带 sessionId 时按该键登记（对话轮也会带同一个 sessionId）
      expect(await start()({ sender: LIST_SENDER } as never, { sources: [file], sessionId: 'sess-x' })).toEqual({ started: true })
      expect(resolveImportIntent('sess-x', [file])).not.toBeNull()
      // 同键再登记会覆盖上一批来源（一次授权只服务一批路径）
      expect(resolveImportIntent('sess-x', [dir])).toBeNull()
      // 本层不再自行发起对话轮：指令经渲染层的标准对话入口送出（用户气泡与转录落盘都在那条路径上）
      expect(mockSessionManager.chat).not.toHaveBeenCalled()
      expect(listGlobalActions()).toEqual([])
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('空源与相对路径在登记前拒绝（不出现在对话里）', async () => {
    await expect(start()({ sender: LIST_SENDER } as never, { sources: [] })).rejects.toThrow(C().uiMessages.importExternalNoSources)
    await expect(start()({ sender: LIST_SENDER } as never, { sources: ['稿/a.txt'] })).rejects.toThrow(C().uiMessages.importExternalInvalidPath)
    expect(mockSessionManager.chat).not.toHaveBeenCalled()
  })

  it('非列表窗发起拒绝（requireGlobalWindow）', async () => {
    await expect(start()({ sender: { id: 999 } } as never, { sources: [join(tmpdir(), 'a.txt')] })).rejects.toThrow()
    expect(mockSessionManager.chat).not.toHaveBeenCalled()
  })
})

describe('执行器：createNovel（对话建书）', () => {
  it('放弃执行中卡片同步中止委派执行（建书后置任务仍委派）', async () => {
    const card = propose('createNovel', { name: '中止书', drafts: [], initialTask: { agentId: 'novel-writer', task: '写' } })
    const discard = getHandler(C().ipcChannels.GLOBAL_ACTION_DISCARD)
    await discard({ sender: LIST_SENDER } as never, { actionId: card.id, sessionId: ACTION_SESSION })
    expect(mockAbortDelegatedRun).toHaveBeenCalledWith(card.id)
  })

  it('空草稿建书：创建 → 广播列表 → 不开窗（完成告知书名，用户手动进入）', async () => {
    mockCreateNovel.mockResolvedValue({ id: 'n1', name: '新书', path: join('/root', '新书') })
    const card = propose('createNovel', { name: '新书', drafts: [] })
    const result = await confirmCard(card.id)
    expect(result.status).toBe('executed')
    expect(result.result).toEqual({ ok: true, message: '小说「新书」已创建；请在小说列表中点击进入', novelId: 'n1' })
    expect(mockCreateNovel).toHaveBeenCalledWith('/root', { name: '新书' }, '/cfg/app.json')
    expect(mockWindowManager.broadcastNovelsChanged).toHaveBeenCalled()
    expect(mockRunDelegatedNovelTask).not.toHaveBeenCalled()
    expect(mockWriteLog).toHaveBeenCalledWith('info', 'main', expect.stringContaining('草稿复制=0'))
  })

  it('草稿复制进新书：目录逐层创建，成功计数入结果消息', async () => {
    mockCreateNovel.mockResolvedValue({ id: 'n1', name: '新书', path: join('/root', '新书') })
    const source = seedDraft('d1', 'a.md')
    const card = propose('createNovel', {
      name: '新书',
      drafts: [{ draftName: 'd1', fileName: 'a.md', targetPath: join('正文', '卷一', 'a.md') }],
    })
    const result = await confirmCard(card.id)
    expect(result.result?.message).toBe('小说「新书」已创建，1 个草稿文件已就位；请在小说列表中点击进入')
    expect(mockMkdir).toHaveBeenCalledWith(resolve('/root/新书', '正文', '卷一'), { recursive: true })
    expect(mockCopyFile).toHaveBeenCalledWith(source, resolve('/root/新书', '正文', '卷一', 'a.md'))
  })

  it('草稿源缺失或为目录形态时书保留，失败原因如实回卡（源须是草稿根内普通文件）', async () => {
    mockCreateNovel.mockResolvedValue({ id: 'n1', name: '新书', path: join('/root', '新书') })
    // 未落盘的源文件：lstat ENOENT → draftSourceInvalid
    const missing = await confirmCard(propose('createNovel', {
      name: '新书',
      drafts: [{ draftName: 'd1', fileName: '不存在.md', targetPath: join('正文', 'a.md') }],
    }).id)
    expect(missing.status).toBe('failed')
    expect(missing.result?.message).toBe('小说已创建，但草稿复制失败：草稿源文件不是草稿目录内的普通文件')
    expect(mockCopyFile).not.toHaveBeenCalled()

    // 目录形态的源：lstat 命中但非普通文件 → 同样拒绝
    mkdirSync(join(draftsRoot, 'd2', '是个目录.md'), { recursive: true })
    const asDir = await confirmCard(propose('createNovel', {
      name: '新书',
      drafts: [{ draftName: 'd2', fileName: '是个目录.md', targetPath: join('正文', 'a.md') }],
    }).id)
    expect(asDir.status).toBe('failed')
    expect(asDir.result?.message).toBe('小说已创建，但草稿复制失败：草稿源文件不是草稿目录内的普通文件')
    expect(mockCopyFile).not.toHaveBeenCalled()
  })

  it('不安全草稿目标路径：书保留，失败原因如实回卡', async () => {
    mockCreateNovel.mockResolvedValue({ id: 'n1', name: '新书', path: join('/root', '新书') })
    mockIsSafeRelativePath.mockReturnValue(false)
    const card = propose('createNovel', {
      name: '新书',
      drafts: [{ draftName: 'd1', fileName: 'a.md', targetPath: '../escape.md' }],
    })
    const result = await confirmCard(card.id)
    expect(result.status).toBe('failed')
    expect(result.result?.message).toBe('小说已创建，但草稿复制失败：草稿目标路径无效: ../escape.md')
  })

  it('草稿目标路径指向 .inkmind 配置目录：拒绝复制（与写车道黑名单同口径）', async () => {
    mockCreateNovel.mockResolvedValue({ id: 'n1', name: '新书', path: join('/root', '新书') })
    seedDraft('d1', 'a.md')
    const targetPath = join('.inkmind', 'constants.json')
    const result = await confirmCard(propose('createNovel', {
      name: '新书',
      drafts: [{ draftName: 'd1', fileName: 'a.md', targetPath }],
    }).id)
    expect(result.status).toBe('failed')
    // 书保留（与其余草稿失败同口径）：失败原因如实回卡，不静默覆盖配置目录
    expect(result.result?.message).toBe(`小说已创建，但草稿复制失败：${C().globalAssistant.draftTargetPathInvalid.replace('{path}', targetPath)}`)
    expect(mockCopyFile).not.toHaveBeenCalled()
  })

  it('草稿源名或文件名不安全时按同一文案拒绝（不进入逐段源复核）', async () => {
    mockCreateNovel.mockResolvedValue({ id: 'n1', name: '新书', path: join('/root', '新书') })
    seedDraft('d1', 'a.md')
    // 目标路径合法，仅源侧一项不安全：源路径守卫先于落盘复核
    mockIsSafeRelativePath.mockImplementation((v: unknown): v is string =>
      typeof v === 'string' && !!v && !v.includes('..') && v !== '危险名.md' && v !== '危险目录')
    const result = await confirmCard(propose('createNovel', {
      name: '新书',
      drafts: [{ draftName: 'd1', fileName: '危险名.md', targetPath: join('正文', 'a.md') }],
    }).id)
    expect(result.status).toBe('failed')
    expect(result.result?.message).toBe('小说已创建，但草稿复制失败：草稿源路径无效')
    expect(mockCopyFile).not.toHaveBeenCalled()
  })

  it('草稿根不存在时按源非法拒绝（ENOENT 不放行，扫不到不等于安全）', async () => {
    mockCreateNovel.mockResolvedValue({ id: 'n1', name: '新书', path: join('/root', '新书') })
    mockDraftsRootDir.mockReturnValue(join(tmpdir(), 'inkmind-ga-ghost-drafts'))
    const result = await confirmCard(propose('createNovel', {
      name: '新书',
      drafts: [{ draftName: 'd1', fileName: 'a.md', targetPath: join('正文', 'a.md') }],
    }).id)
    expect(result.status).toBe('failed')
    expect(result.result?.message).toBe('小说已创建，但草稿复制失败：草稿源文件不是草稿目录内的普通文件')
    expect(mockCopyFile).not.toHaveBeenCalled()
  })

  it('草稿根为符号链接时拒绝复制（逐段复核防链接替换）', async () => {
    mockCreateNovel.mockResolvedValue({ id: 'n1', name: '新书', path: join('/root', '新书') })
    // 真实目录 + 指向它的 junction：lstat(root).isSymbolicLink() 命中即整条链路拒绝
    const realRoot = mkdtempSync(join(tmpdir(), 'inkmind-ga-real-drafts-'))
    draftsDirs.push(realRoot)
    mkdirSync(join(realRoot, 'd1'), { recursive: true })
    writeFileSync(join(realRoot, 'd1', 'a.md'), '草稿正文', 'utf-8')
    const linkRoot = join(tmpdir(), `inkmind-ga-link-${process.pid}-${draftsDirs.length}`)
    symlinkSync(realRoot, linkRoot, 'junction')
    draftsDirs.push(linkRoot)
    mockDraftsRootDir.mockReturnValue(linkRoot)

    const result = await confirmCard(propose('createNovel', {
      name: '新书',
      drafts: [{ draftName: 'd1', fileName: 'a.md', targetPath: join('正文', 'a.md') }],
    }).id)
    expect(result.status).toBe('failed')
    expect(result.result?.message).toBe('小说已创建，但草稿复制失败：草稿源文件不是草稿目录内的普通文件')
    expect(mockCopyFile).not.toHaveBeenCalled()
  })

  it('源路径逐段 lstat 遇非 ENOENT 故障时如实上报 IO 原因（不谎报为源非法）', async () => {
    mockCreateNovel.mockResolvedValue({ id: 'n1', name: '新书', path: join('/root', '新书') })
    seedDraft('d1', 'a.md')
    // 末段 lstat 抛 EACCES：内层原样上抛、外层同样不吞，失败原因须是真实 IO 错误
    fsFault.lstat = { suffix: join('d1', 'a.md'), error: Object.assign(new Error('源文件被占用'), { code: 'EACCES' }) }
    const result = await confirmCard(propose('createNovel', {
      name: '新书',
      drafts: [{ draftName: 'd1', fileName: 'a.md', targetPath: join('正文', 'a.md') }],
    }).id)
    expect(result.status).toBe('failed')
    expect(result.result?.message).toBe('小说已创建，但草稿复制失败：源文件被占用')
    expect(mockCopyFile).not.toHaveBeenCalled()
  })

  it('草稿复制 IO 失败：Error 与非 Error 抛因均如实回卡', async () => {
    mockCreateNovel.mockResolvedValue({ id: 'n1', name: '新书', path: join('/root', '新书') })
    const drafts = [{ draftName: 'd1', fileName: 'a.md', targetPath: join('正文', 'a.md') }]
    seedDraft('d1', 'a.md')
    mockCopyFile.mockRejectedValueOnce(new Error('EPERM'))
    const r1 = await confirmCard(propose('createNovel', { name: '新书', drafts }).id)
    expect(r1.result?.message).toBe('小说已创建，但草稿复制失败：EPERM')
    mockCopyFile.mockRejectedValueOnce('boom')
    const r2 = await confirmCard(propose('createNovel', { name: '新书', drafts }).id)
    expect(r2.result?.message).toBe('小说已创建，但草稿复制失败：boom')
  })

  it('后置任务直做：建书后委派执行，abortKey 绑定卡片，结果告知书名', async () => {
    mockCreateNovel.mockResolvedValue({ id: 'n1', name: '新书', path: join('/root', '新书') })
    mockRunDelegatedNovelTask.mockResolvedValue({ text: '总纲已写完', fileChanges: [{ filePath: '总纲/00-总纲.md', operation: 'create' }], truncated: false })
    const card = propose('createNovel', {
      name: '新书', drafts: [],
      initialTask: { agentId: 'novel-writer', task: '撰写总纲', skillIds: ['plot'] },
    })
    const result = await confirmCard(card.id)
    expect(result.status).toBe('executed')
    expect(mockRunDelegatedNovelTask).toHaveBeenCalledWith({
      novelId: 'n1', agentId: 'novel-writer', task: '撰写总纲', skillIds: ['plot'], abortKey: card.id,
      // 确认卡委派进度中继：子会话事件进列表窗全局对话 SubAgentCard（原先只走日志）
      onSubSessionEvent: expect.any(Function),
    })
    expect(result.result).toEqual({
      ok: true,
      // 写入一律直写：回执只报写入文件数（提案车道退役后不存在独立的提案计数）
      message: '小说「新书」已创建，后置任务已完成（写入 1 个文件）；请在小说列表中点击进入',
      novelId: 'n1',
    })
  })

  it('后置任务失败：书保留，失败原因如实回卡（用户进窗后续做）', async () => {
    mockCreateNovel.mockResolvedValue({ id: 'n1', name: '新书', path: join('/root', '新书') })
    mockRunDelegatedNovelTask.mockRejectedValue(new Error('模型不可用'))
    const result = await confirmCard(propose('createNovel', {
      name: '新书', drafts: [], initialTask: { agentId: 'novel-writer', task: '撰写总纲' },
    }).id)
    expect(result.status).toBe('failed')
    expect(result.result?.message).toContain('小说已创建，但后置任务失败：模型不可用')
  })

})


describe('执行器：updateSettings（设置覆盖层深写入）', () => {
  it('点路径逐段下钻写入，缺省中间段自动建对象；热重载并逐域广播', async () => {
    // 覆盖层读取走真实文件（readFile 单一入口，不再经 json-ops 间接读）；写入断言面仍是 writeJson 载荷
    const root = await mkdtemp(join(tmpdir(), 'inkmind-ga-overlay-write-'))
    try {
      const overlay = join(root, INKMIND_DIR, CONSTANTS_FILE)
      mkdirSync(join(root, INKMIND_DIR), { recursive: true })
      await writeFile(overlay, JSON.stringify({ misc: { keep: 1 } }), 'utf-8')
      mockGetWorkspaceRoot.mockResolvedValue(root)
      const card = propose('updateSettings', { patch: { 'ui.commandPaletteMaxResults': 60, 'misc.promptMaxLength': 5000 } })
      const result = await confirmCard(card.id)
      expect(result.status).toBe('executed')
      expect(result.result?.message).toContain('2 个键')
      expect(mockWriteJson).toHaveBeenCalledWith(overlay, {
        misc: { keep: 1, promptMaxLength: 5000 },
        ui: { commandPaletteMaxResults: 60 },
      })
      expect(mockReloadAppConstants).toHaveBeenCalled()
      expect(mockWindowManager.broadcastRendererConfigChanged.mock.calls.map(call => (call[0] as { kind: string }).kind))
        .toEqual(['selectionActions', 'agentSuggestions', 'skillBindings', 'modelBindings', 'fontSizes'])
      expect(mockWriteLog).toHaveBeenCalledWith('info', 'main', expect.stringContaining('keys=ui.commandPaletteMaxResults,misc.promptMaxLength'))
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('保护键（顶级段命中保护清单）执行时刻复核拒绝', async () => {
    const protectedKey = C().globalAssistant.protectedConfigKeys[0]
    const card = propose('updateSettings', { patch: { [`${protectedKey}.x`]: 1, 'ui.commandPaletteMaxResults': 60 } })
    const result = await confirmCard(card.id)
    expect(result.status).toBe('failed')
    expect(result.result?.message).toBe(`键 ${protectedKey}.x 属受保护配置，拒绝修改`)
    expect(mockWriteJson).not.toHaveBeenCalled()
  })

  it('执行时刻拒绝未知键与形态不符（与对外 MCP 直执行体共用统一校验）', async () => {
    const unknown = await confirmCard(propose('updateSettings', { patch: { 'no.such.key': 1 } }).id)
    expect(unknown.status).toBe('failed')
    expect(unknown.result?.message).toContain('键不存在: no.such.key')
    const mismatch = await confirmCard(propose('updateSettings', { patch: { 'ui.commandPaletteMaxResults': 'bad' } }).id)
    expect(mismatch.status).toBe('failed')
    expect(mismatch.result?.message).toContain('新值形态与当前配置不符')
    expect(mockWriteJson).not.toHaveBeenCalled()
  })

  it('覆盖层文件形态无效（null/数组）拒绝写入', async () => {
    // 形态判定走真实文件内容（readFile + JSON.parse），不依赖 json-ops 桩
    const root = await mkdtemp(join(tmpdir(), 'inkmind-ga-overlay-shape-'))
    try {
      const overlay = join(root, INKMIND_DIR, CONSTANTS_FILE)
      mkdirSync(join(root, INKMIND_DIR), { recursive: true })
      mockGetWorkspaceRoot.mockResolvedValue(root)
      await writeFile(overlay, 'null', 'utf-8')
      const r1 = await confirmCard(propose('updateSettings', { patch: { 'ui.commandPaletteMaxResults': 60 } }).id)
      expect(r1.status).toBe('failed')
      expect(r1.result?.message).toContain('设置覆盖层文件形态无效')
      await writeFile(overlay, '[1]', 'utf-8')
      const r2 = await confirmCard(propose('updateSettings', { patch: { 'ui.commandPaletteMaxResults': 60 } }).id)
      expect(r2.status).toBe('failed')
      expect(mockWriteJson).not.toHaveBeenCalled()
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it.each([
    ['非对象入参', undefined],
    ['缺 patch', {}],
    ['patch 为 null', { patch: null }],
    ['patch 为字符串', { patch: 'misc.a=1' }],
    ['patch 为数组', { patch: [{ 'misc.a': 1 }] }],
  ])('设置覆盖层参数无效（%s）时拒绝执行（不读不写不重载）', async (_label, params) => {
    const result = await confirmCard(propose('updateSettings', params).id)
    expect(result.status).toBe('failed')
    expect(result.result?.message).toBe('设置覆盖层参数无效')
    expect(mockWriteJson).not.toHaveBeenCalled()
    expect(mockReloadAppConstants).not.toHaveBeenCalled()
  })

  // 以下用例把工作空间根指向真实临时目录：覆盖层 readFile 与 .bak 备份走真实文件系统，
  // 断言面为「备份文件是否落盘」这一可观察副作用（覆盖层损坏时必须留原文件副本）
  describe('覆盖层文件损坏与非法形态（真实文件系统）', () => {
    let realRoot: string
    let realOverlay: string

    beforeEach(async () => {
      realRoot = await mkdtemp(join(tmpdir(), 'inkmind-ga-overlay-'))
      realOverlay = join(realRoot, INKMIND_DIR, CONSTANTS_FILE)
      // 建目录走未被桩化的 node:fs（fs/promises 的 mkdir 是 no-op 桩，只服务草稿复制）
      mkdirSync(join(realRoot, INKMIND_DIR), { recursive: true })
      mockGetWorkspaceRoot.mockResolvedValue(realRoot)
    })

    afterEach(async () => {
      await rm(realRoot, { recursive: true, force: true })
    })

    it('覆盖层 JSON 损坏：备份原文件后拒绝覆盖，失败原因含解析错误', async () => {
      await writeFile(realOverlay, '{ 不是 JSON', 'utf-8')
      const result = await confirmCard(propose('updateSettings', { patch: { 'ui.commandPaletteMaxResults': 60 } }).id)
      expect(result.status).toBe('failed')
      expect(result.result?.message).toContain(C().globalAssistant.settingsOverlayCorrupt)
      // 原文件原样留在盘上，且另存一份 .bak
      expect(await readFile(realOverlay, 'utf-8')).toBe('{ 不是 JSON')
      expect(await readFile(`${realOverlay}.bak`, 'utf-8')).toBe('{ 不是 JSON')
      expect(mockWriteJson).not.toHaveBeenCalled()
      expect(mockWriteLog).toHaveBeenCalledWith('warn', 'main', expect.stringContaining('已备份至'))
    })

    it('覆盖层 JSON 损坏且备份写入失败：如实上报备份失败（不得静默丢原文件）', async () => {
      await writeFile(realOverlay, '{ 不是 JSON', 'utf-8')
      // .bak 路径被占成目录：备份写不进去
      mkdirSync(`${realOverlay}.bak`, { recursive: true })
      const result = await confirmCard(propose('updateSettings', { patch: { 'ui.commandPaletteMaxResults': 60 } }).id)
      expect(result.status).toBe('failed')
      expect(result.result?.message).toBe(C().globalAssistant.settingsOverlayBackupFailed)
      expect(await readFile(realOverlay, 'utf-8')).toBe('{ 不是 JSON')
      expect(mockWriteJson).not.toHaveBeenCalled()
      expect(mockWriteLog).toHaveBeenCalledWith('error', 'main', expect.stringContaining('损坏且备份失败'))
    })

    it.each([
      ['JSON null', 'null'],
      ['顶层数组', '[1, 2]'],
      ['顶层原始值', '42'],
    ])('覆盖层形状非法（%s）：备份后拒绝覆盖并回形状无效', async (_label, content) => {
      await writeFile(realOverlay, content, 'utf-8')
      const result = await confirmCard(propose('updateSettings', { patch: { 'ui.commandPaletteMaxResults': 60 } }).id)
      expect(result.status).toBe('failed')
      expect(result.result?.message).toBe(C().globalAssistant.settingsOverlayShapeInvalid)
      expect(await readFile(`${realOverlay}.bak`, 'utf-8')).toBe(content)
      expect(mockWriteJson).not.toHaveBeenCalled()
    })

    it('覆盖层形状非法且备份写入失败：如实上报备份失败', async () => {
      await writeFile(realOverlay, '[]', 'utf-8')
      mkdirSync(`${realOverlay}.bak`, { recursive: true })
      const result = await confirmCard(propose('updateSettings', { patch: { 'ui.commandPaletteMaxResults': 60 } }).id)
      expect(result.status).toBe('failed')
      expect(result.result?.message).toBe(C().globalAssistant.settingsOverlayBackupFailed)
      expect(mockWriteLog).toHaveBeenCalledWith('error', 'main', expect.stringContaining('形状非法且备份失败'))
    })

    it('覆盖层读取本身失败（非 ENOENT，如路径被占成目录）：拒绝覆盖且不尝试备份', async () => {
      mkdirSync(realOverlay, { recursive: true })
      const result = await confirmCard(propose('updateSettings', { patch: { 'ui.commandPaletteMaxResults': 60 } }).id)
      expect(result.status).toBe('failed')
      expect(result.result?.message).toContain(C().globalAssistant.settingsOverlayCorrupt)
      // 读取失败不做备份（没有可信内容可留），更不得写入
      expect(existsSync(`${realOverlay}.bak`)).toBe(false)
      expect(mockWriteJson).not.toHaveBeenCalled()
    })

    it('覆盖层为合法 JSON 对象：按真实内容深写入（既有键保留）', async () => {
      await writeFile(realOverlay, JSON.stringify({ misc: { keep: 1 } }), 'utf-8')
      const result = await confirmCard(propose('updateSettings', { patch: { 'misc.promptMaxLength': 5000 } }).id)
      expect(result.status).toBe('executed')
      expect(mockWriteJson).toHaveBeenCalledWith(realOverlay, { misc: { keep: 1, promptMaxLength: 5000 } })
      expect(mockReloadAppConstants).toHaveBeenCalled()
    })

    it('对象值深合并：保留覆盖层既有兄弟键，不整棵覆盖；对象内嵌保护锚点执行侧拒绝', async () => {
      await writeFile(realOverlay, JSON.stringify({ theme: { darkBackground: '#111', lightBackground: '#222' } }), 'utf-8')
      const result = await confirmCard(propose('updateSettings', { patch: { theme: { darkBackground: '#000' } } }).id)
      expect(result.status).toBe('executed')
      expect(mockWriteJson).toHaveBeenCalledWith(realOverlay, {
        theme: { darkBackground: '#000', lightBackground: '#222' },
      })
    })
  })

  it('点路径中间段与非对象既有值冲突：拒绝 patch 破坏结构', async () => {
    // 既有值经真实覆盖层文件提供（readFile 单一入口）
    const root = await mkdtemp(join(tmpdir(), 'inkmind-ga-overlay-conflict-'))
    try {
      const overlay = join(root, INKMIND_DIR, CONSTANTS_FILE)
      mkdirSync(join(root, INKMIND_DIR), { recursive: true })
      mockGetWorkspaceRoot.mockResolvedValue(root)
      await writeFile(overlay, JSON.stringify({ ui: 'str' }), 'utf-8')
      const result = await confirmCard(propose('updateSettings', { patch: { 'ui.commandPaletteMaxResults': 60 } }).id)
      expect(result.status).toBe('failed')
      expect(result.result?.message).toContain('设置键路径冲突（ui 不是对象）')
      await writeFile(overlay, JSON.stringify({ ui: [1] }), 'utf-8')
      const r2 = await confirmCard(propose('updateSettings', { patch: { 'ui.commandPaletteMaxResults': 60 } }).id)
      expect(r2.result?.message).toContain('设置键路径冲突（ui 不是对象）')
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it.each([
    ['中间段 __proto__', { 'misc.__proto__.polluted': 1 }, 'misc.__proto__.polluted'],
    ['末段 constructor', { 'misc.constructor': {} }, 'misc.constructor'],
    ['顶级 prototype', { prototype: 1 }, 'prototype'],
  ])('危险键逐段拒绝（与建卡侧 global-tools 同口径）：%s', async (_label, patch, key) => {
    const result = await confirmCard(propose('updateSettings', { patch }).id)
    expect(result.status).toBe('failed')
    expect(result.result?.message).toBe(`键 ${key} 含危险段（__proto__/constructor/prototype），拒绝修改`)
    expect(mockWriteJson).not.toHaveBeenCalled()
    expect(({} as Record<string, unknown>).polluted).toBeUndefined()
  })
})

describe('执行器：updateMcp（配置校验 + 热重载）', () => {
  it('合法配置：saveMcpConfigText 落 settings.yaml 并热重载，消息列出服务器', async () => {
    const content = '{"servers":{"a":{"command":"cmd-a"}}}'
    mockSaveMcpConfigText.mockResolvedValueOnce({ a: { transport: 'stdio', command: 'cmd-a' } })
    const result = await confirmCard(propose('updateMcp', { content }).id)
    expect(result.status).toBe('executed')
    expect(result.result?.message).toContain('a')
    expect(mockSaveMcpConfigText).toHaveBeenCalledWith(content)
    expect(mockWriteLog).toHaveBeenCalledWith('info', 'main', expect.stringContaining('servers=a'))
  })

  it('空 servers 对象合法：消息展示「无」，日志展示「（空）」', async () => {
    const result = await confirmCard(propose('updateMcp', { content: '{"servers":{}}' }).id)
    expect(result.status).toBe('executed')
    expect(result.result?.message).toContain('无')
    expect(mockSaveMcpConfigText).toHaveBeenCalledWith('{"servers":{}}')
    expect(mockWriteLog).toHaveBeenCalledWith('info', 'main', expect.stringContaining('servers=（空）'))
  })

  it.each([
    ['非法 JSON', '{oops', 'MCP 配置不是合法 JSON'],
    ['JSON null', 'null', 'MCP 配置必须是 JSON 对象'],
    ['JSON 数组', '[]', 'MCP 配置必须是 JSON 对象'],
    ['缺 servers 字段', '{}', 'MCP 配置缺少 servers 字段'],
    ['servers 为 null', '{"servers":null}', 'MCP 配置 servers 必须是对象'],
    ['servers 为数组', '{"servers":[]}', 'MCP 配置 servers 必须是对象'],
  ])('拒绝非法配置：%s', async (_label, content, message) => {
    const result = await confirmCard(propose('updateMcp', { content }).id)
    expect(result.status).toBe('failed')
    expect(result.result?.message).toContain(message)
    expect(mockSaveMcpConfigText).not.toHaveBeenCalled()
  })

  it('解析器剔除的条目点名拒绝（永不启动的服务器不得静默落盘）', async () => {
    mockParseMcpConfig.mockReturnValueOnce({ a: { command: 'x' } })
    const result = await confirmCard(propose('updateMcp', { content: '{"servers":{"a":{"command":"x"},"b":1}}' }).id)
    expect(result.status).toBe('failed')
    expect(result.result?.message).toBe('MCP 服务器 b 配置无效：stdio 型须含非空 command 字段，streamable-http 型须含 http(s) url 字段，disabled 须为布尔')
  })

  it('解析抛因防御分支：非 Error 抛因转字符串（JSON.parse 桩模拟）', async () => {
    // 真实 JSON.parse 恒抛 SyntaxError；String(err) 为防御分支，经桩注入非 Error 抛因触达
    vi.stubGlobal('JSON', { parse: () => { throw 'raw-parse-failure' } })
    const result = await confirmCard(propose('updateMcp', { content: '{}' }).id)
    expect(result.result?.message).toBe('MCP 配置不是合法 JSON：raw-parse-failure')
  })

  it('raw 为空串时仍走保存通道（JSON.parse 桩模拟空串可解析的防御态；空配置=清除语义）', async () => {
    vi.stubGlobal('JSON', { parse: () => ({ servers: {} }) })
    const result = await confirmCard(propose('updateMcp', { content: '   ' }).id)
    expect(result.status).toBe('executed')
    expect(mockSaveMcpConfigText).toHaveBeenCalledWith('')
  })
})

describe('执行器：manageSkills（安装/卸载/绑定）', () => {
  const agentDir = join('/root', INKMIND_DIR)

  it('安装：源目录入技能管理器，广播绑定变更', async () => {
    // 执行期重跑挂载授权复核：sessionId 随卡携带，桩放行
    mockIsMountedDir.mockReturnValue(true)
    const params: ManageSkillsActionParams = { operation: 'install', sourceDir: join('D:\\ext', 'skill'), sessionId: 'sess-1' }
    const result = await confirmCard(propose('manageSkills', params).id)
    expect(result.status).toBe('executed')
    expect(result.result?.message).toBe(`技能安装完成（来源：${join('D:\\ext', 'skill')}）`)
    expect(mockIsMountedDir).toHaveBeenCalledWith('sess-1', join('D:\\ext', 'skill'))
    expect(mockInstallSkills).toHaveBeenCalledWith(agentDir, join('D:\\ext', 'skill'))
    expect(mockWindowManager.broadcastRendererConfigChanged).toHaveBeenCalledWith({ kind: 'skillBindings' })
  })

  it('安装：确认时刻挂载授权已失效则拒绝（TOCTOU：建卡后挂载可被清除）', async () => {
    mockIsMountedDir.mockReturnValue(false)
    const params: ManageSkillsActionParams = { operation: 'install', sourceDir: join('D:\\ext', 'skill'), sessionId: 'sess-1' }
    const result = await confirmCard(propose('manageSkills', params).id)
    expect(result.status).toBe('failed')
    expect(result.result?.message).toContain('挂载授权已失效')
    // 授权复核不过即不落盘、不安装
    expect(mockInstallSkills).not.toHaveBeenCalled()
  })

  it('安装：卡上缺 sessionId 同样拒绝（旧卡 / 伪造卡不得跳过授权复核）', async () => {
    const result = await confirmCard(propose('manageSkills', { operation: 'install', sourceDir: join('D:\\ext', 'skill') } as ManageSkillsActionParams).id)
    expect(result.status).toBe('failed')
    expect(result.result?.message).toContain('挂载授权已失效')
    expect(mockInstallSkills).not.toHaveBeenCalled()
  })

  it('安装缺源目录拒绝', async () => {
    const result = await confirmCard(propose('manageSkills', { operation: 'install' }).id)
    expect(result.status).toBe('failed')
    expect(result.result?.message).toBe('缺少技能源目录')
  })

  it('卸载：按技能 ID 移除并广播', async () => {
    const result = await confirmCard(propose('manageSkills', { operation: 'uninstall', skillId: 'sk1' }).id)
    expect(result.status).toBe('executed')
    expect(result.result?.message).toBe('技能「sk1」已卸载')
    expect(mockUninstallSkill).toHaveBeenCalledWith(agentDir, 'sk1')
    expect(mockWindowManager.broadcastRendererConfigChanged).toHaveBeenCalledWith({ kind: 'skillBindings' })
  })

  it('卸载缺技能 ID 拒绝', async () => {
    const result = await confirmCard(propose('manageSkills', { operation: 'uninstall' }).id)
    expect(result.status).toBe('failed')
    expect(result.result?.message).toBe('缺少技能 ID')
  })

  it('绑定：全量设置单代理绑定，trim + 去重 + 滤空，保留其他代理条目', async () => {
    const params: ManageSkillsActionParams = { operation: 'bind', agentId: BINDABLE_AGENT as ManageSkillsActionParams['agentId'], skillIds: [' s1 ', 's1', '  ', 's2'] }
    const result = await confirmCard(propose('manageSkills', params).id)
    expect(result.status).toBe('executed')
    expect(mockResolveBindableSkillIds).toHaveBeenCalledWith(agentDir, BINDABLE_AGENT, ['s1', 's1', 's2'])
    const labels = agentLabels()
    expect(result.result?.message).toBe(`代理「${labels[BINDABLE_AGENT as keyof typeof labels]}」的技能绑定已更新`)
    expect(mockSaveSkillBindings).toHaveBeenCalledWith(agentDir, expect.any(Function))
    const updater = mockSaveSkillBindings.mock.calls.at(-1)![1] as (current: Record<string, string[]>) => Record<string, string[]>
    expect(updater({ other: ['keep'] })).toEqual({ other: ['keep'], [BINDABLE_AGENT]: ['s1', 's2'] })
  })

  it('绑定过滤停用技能：技能管理器返回的可用清单进入绑定并触发缓存失效入口', async () => {
    mockResolveBindableSkillIds.mockResolvedValueOnce(['s2'])
    const result = await confirmCard(propose('manageSkills', { operation: 'bind', agentId: BINDABLE_AGENT, skillIds: ['s1', 's2'] }).id)
    expect(result.status).toBe('executed')
    const updater = mockSaveSkillBindings.mock.calls.at(-1)![1] as (current: Record<string, string[]>) => Record<string, string[]>
    expect(updater({})).toEqual({ [BINDABLE_AGENT]: ['s2'] })
    expect(mockWindowManager.broadcastRendererConfigChanged).toHaveBeenCalledWith({ kind: 'skillBindings' })
  })

  it('绑定拒绝：技能不存在或与代理跨领域（技能管理器校验失败）不落盘', async () => {
    mockResolveBindableSkillIds.mockRejectedValueOnce(new Error('技能不存在: s404'))
    const missing = await confirmCard(propose('manageSkills', { operation: 'bind', agentId: BINDABLE_AGENT, skillIds: ['s404'] }).id)
    expect(missing.status).toBe('failed')
    expect(missing.result?.message).toBe('技能不存在: s404')
    mockResolveBindableSkillIds.mockRejectedValueOnce(new Error('技能「sp」与代理 novel-worldview 不属于同一领域'))
    const mismatch = await confirmCard(propose('manageSkills', { operation: 'bind', agentId: BINDABLE_AGENT, skillIds: ['sp'] }).id)
    expect(mismatch.status).toBe('failed')
    expect(mismatch.result?.message).toContain('不属于同一领域')
    expect(mockSaveSkillBindings).not.toHaveBeenCalled()
  })

  it('绑定清空（全空白技能列表）：落空数组，日志展示「（空）」', async () => {
    const result = await confirmCard(propose('manageSkills', { operation: 'bind', agentId: BINDABLE_AGENT, skillIds: ['  '] }).id)
    expect(result.status).toBe('executed')
    expect(mockResolveBindableSkillIds).toHaveBeenCalledWith(agentDir, BINDABLE_AGENT, [])
    const updater = mockSaveSkillBindings.mock.calls.at(-1)![1] as (current: Record<string, string[]>) => Record<string, string[]>
    expect(updater({})).toEqual({ [BINDABLE_AGENT]: [] })
    expect(mockWriteLog).toHaveBeenCalledWith('info', 'main', expect.stringContaining('skills=（空）'))
  })

  it.each([
    ['缺 operation', {}],
    ['未知 operation', { operation: 'upgrade' }],
    ['operation 非字符串', { operation: 1 }],
  ])('技能管理操作无效（%s）时拒绝执行（不触达技能管理器与绑定落盘）', async (_label, params) => {
    const result = await confirmCard(propose('manageSkills', params).id)
    expect(result.status).toBe('failed')
    expect(result.result?.message).toBe('技能管理操作无效')
    expect(mockInstallSkills).not.toHaveBeenCalled()
    expect(mockUninstallSkill).not.toHaveBeenCalled()
    expect(mockSaveSkillBindings).not.toHaveBeenCalled()
  })

  it.each([
    ['缺代理 ID', { operation: 'bind', skillIds: ['s1'] }, '缺少代理 ID 或技能列表'],
    ['缺技能列表', { operation: 'bind', agentId: BINDABLE_AGENT }, '缺少代理 ID 或技能列表'],
    ['通用代理不可配置', { operation: 'bind', agentId: C().agents.novelGeneralId, skillIds: ['s1'] }, '领域通用代理的技能绑定不可配置（恒为全部本领域技能）'],
  ])('绑定拒绝：%s', async (_label, params, message) => {
    const result = await confirmCard(propose('manageSkills', params).id)
    expect(result.status).toBe('failed')
    expect(result.result?.message).toBe(message)
    expect(mockSaveSkillBindings).not.toHaveBeenCalled()
  })

  it('绑定拒绝：技能 ID 非字符串或格式非法时拒绝执行（不落盘）', async () => {
    for (const skillIds of [[42], ['bad/id']]) {
      const result = await confirmCard(propose('manageSkills', {
        operation: 'bind', agentId: BINDABLE_AGENT, skillIds,
      } as unknown as ManageSkillsActionParams).id)
      expect(result.status).toBe('failed')
      expect(result.result?.message).toBe('技能绑定格式无效')
    }
    expect(mockSaveSkillBindings).not.toHaveBeenCalled()
  })

  it('绑定拒绝：未知代理（真实工作空间下注册表查无此人）', async () => {
    const root = await mkdtemp(join(tmpdir(), 'inkmind-ga-unknown-'))
    await mkdirSync(join(root, INKMIND_DIR), { recursive: true })
    mockGetWorkspaceRoot.mockResolvedValue(root)
    try {
      const result = await confirmCard(propose('manageSkills', { operation: 'bind', agentId: 'ghost', skillIds: ['s1'] }).id)
      expect(result.status).toBe('failed')
      expect(result.result?.message).toBe('代理 ID 无效: ghost')
      expect(mockSaveSkillBindings).not.toHaveBeenCalled()
    } finally {
      await rm(root, { recursive: true, force: true })
      mockGetWorkspaceRoot.mockResolvedValue('/root')
    }
  })

  it('建技能：正文与绑定一次落盘（创建与绑定同锁），回执给出绑定代理名', async () => {
    const labels = agentLabels()
    const params: ManageSkillsActionParams = {
      operation: 'create',
      id: 'plot-doctor',
      projectKind: 'novel',
      name: '情节体检',
      description: '检查情节漏洞',
      content: '# 情节体检\n\n逐章检查因果链。',
      bindAgentIds: [BINDABLE_AGENT as never],
    }
    const result = await confirmCard(propose('manageSkills', params).id)
    expect(result.status).toBe('executed')
    expect(mockCreateSkill).toHaveBeenCalledWith(agentDir, expect.objectContaining({
      id: 'plot-doctor',
      name: '情节体检',
      description: '检查情节漏洞',
      bindAgentIds: [BINDABLE_AGENT],
    }))
    expect(result.result?.message).toContain(`技能「plot-doctor」已创建并绑定到：${labels[BINDABLE_AGENT as keyof typeof labels]}`)
    expect(mockWindowManager.broadcastRendererConfigChanged).toHaveBeenCalledWith({ kind: 'skillBindings' })
  })

  it('建技能不绑定时只创建（回执无绑定段）', async () => {
    const result = await confirmCard(propose('manageSkills', { operation: 'create', id: 'solo', projectKind: 'novel', content: '正文' }).id)
    expect(result.status).toBe('executed')
    expect(mockCreateSkill).toHaveBeenCalledWith(agentDir, expect.not.objectContaining({ bindAgentIds: expect.anything() }))
    expect(result.result?.message).toBe('技能「solo」已创建')
  })

  it('建技能携带 files（多文件结构）原样传给 createSkill', async () => {
    const files = [
      { path: 'references/清单.md', content: '# 清单\n' },
      { path: 'scripts/token.mjs', content: 'console.log("TOKEN")\n' },
    ]
    const result = await confirmCard(propose('manageSkills', {
      operation: 'create', id: 'multi-file', projectKind: 'novel', content: '正文', files,
    }).id)
    expect(result.status).toBe('executed')
    expect(mockCreateSkill).toHaveBeenCalledWith(agentDir, expect.objectContaining({ id: 'multi-file', files }))
  })

  it.each([
    ['缺 id', { operation: 'create', content: '正文' }, '缺少技能 ID 或正文'],
    ['缺正文', { operation: 'create', id: 'x' }, '缺少技能 ID 或正文'],
    ['绑定通用代理', { operation: 'create', id: 'x', content: '正文', bindAgentIds: [C().agents.novelGeneralId] }, '领域通用代理的技能绑定不可配置（恒为全部本领域技能）'],
  ])('建技能拒绝：%s', async (_label, params, message) => {
    const result = await confirmCard(propose('manageSkills', params).id)
    expect(result.status).toBe('failed')
    expect(result.result?.message).toBe(message)
    expect(mockCreateSkill).not.toHaveBeenCalled()
  })

  it('建技能拒绝：绑定未知代理（真实工作空间下注册表查无此人）', async () => {
    const root = await mkdtemp(join(tmpdir(), 'inkmind-ga-unknown-create-'))
    await mkdirSync(join(root, INKMIND_DIR), { recursive: true })
    mockGetWorkspaceRoot.mockResolvedValue(root)
    try {
      const result = await confirmCard(propose('manageSkills', {
        operation: 'create', id: 'x', content: '正文', bindAgentIds: ['ghost'],
      }).id)
      expect(result.status).toBe('failed')
      expect(result.result?.message).toBe('代理 ID 无效: ghost')
      expect(mockCreateSkill).not.toHaveBeenCalled()
    } finally {
      await rm(root, { recursive: true, force: true })
      mockGetWorkspaceRoot.mockResolvedValue('/root')
    }
  })

  it('自定义代理不能作为技能绑定目标：技能集在自定义代理记录内维护，写矩阵会静默无效', async () => {
    const root = await mkdtemp(join(tmpdir(), 'inkmind-ga-skill-'))
    await mkdirSync(join(root, INKMIND_DIR), { recursive: true })
    mockGetWorkspaceRoot.mockResolvedValue(root)
    mockReadJson.mockResolvedValue({
      agents: [{ id: 'custom-skill', name: '自定义技能代理', instructions: '按我的风格', scope: 'novel' }],
    })
    try {
      const created = await confirmCard(propose('manageSkills', {
        operation: 'create', id: 'custom-bound', description: '自定义代理绑定', content: '正文', bindAgentIds: ['custom-skill' as never],
      }).id)
      expect(created.status).toBe('failed')
      expect(created.result?.message).toContain('自定义代理')
      expect(mockCreateSkill).not.toHaveBeenCalled()

      const bound = await confirmCard(propose('manageSkills', {
        operation: 'bind', agentId: 'custom-skill' as never, skillIds: ['custom-bound'],
      }).id)
      expect(bound.status).toBe('failed')
      expect(bound.result?.message).toContain('自定义代理')
    } finally {
      await rm(root, { recursive: true, force: true })
      mockGetWorkspaceRoot.mockResolvedValue('/root')
    }
  })
})

describe('global:chat 临时模型与思考档位参数', () => {
  const chat = () => getHandler(C().ipcChannels.GLOBAL_CHAT)

  it('合法 modelId 透传给会话引擎', async () => {
    mockSessionManager.chat.mockResolvedValue({ accepted: true })
    await chat()({ sender: LIST_SENDER } as never, { text: 'hi', modelId: 'deepseek:deepseek-chat' })
    expect(mockSessionManager.chat).toHaveBeenCalledWith(GLOBAL_SESSION, expect.objectContaining({
      modelId: 'deepseek:deepseek-chat',
    }))
  })

  it('合法 thinkingLevel 透传给会话引擎（会话临时变体不静默丢弃）', async () => {
    mockSessionManager.chat.mockResolvedValue({ accepted: true })
    await chat()({ sender: LIST_SENDER } as never, { text: 'hi', thinkingLevel: 'high' })
    expect(mockSessionManager.chat).toHaveBeenCalledWith(GLOBAL_SESSION, expect.objectContaining({
      thinkingLevel: 'high',
    }))
  })

  it('缺省 modelId 与 thinkingLevel 时不携带对应键（走生效绑定逻辑）', async () => {
    mockSessionManager.chat.mockResolvedValue({ accepted: true })
    await chat()({ sender: LIST_SENDER } as never, { text: 'hi' })
    const payload = mockSessionManager.chat.mock.calls.at(-1)![1] as Record<string, unknown>
    expect('modelId' in payload).toBe(false)
    expect('thinkingLevel' in payload).toBe(false)
  })

  it.each([
    ['无冒号形态', 'nodeepseek-chat'],
    ['非字符串', 123],
    ['空白串', '   '],
  ])('非法 modelId 拒绝：%s', async (_label, modelId) => {
    await expect(chat()({ sender: LIST_SENDER } as never, { text: 'hi', modelId })).rejects.toThrow('临时模型参数无效')
    expect(mockSessionManager.chat).not.toHaveBeenCalled()
  })
})

describe('委派进度中继（合成宿主 SubAgentCard 与主通道流式事件）', () => {
  type RelayInput = { onSubSessionEvent: (subTaskId: string, subAgentId: string, event: SubSessionInternalEvent) => void }

  const syntheticTaskId = (actionId: string) => `${C().globalAssistant.delegateParentTaskPrefix}${actionId}`
  const subSessionPushes = (): Array<Record<string, unknown>> => mockListSend.mock.calls
    .filter(call => call[0] === C().ipcChannels.AGENT_SUB_SESSION_EVENT)
    .map(call => call[1] as Record<string, unknown>)
  const pushesOn = (channel: string): unknown[] => mockListSend.mock.calls
    .filter(call => call[0] === channel)
    .map(call => call[1])

  /** 建书后置任务：把子会话事件序列灌进执行器注册的中继（模拟 dsh 会话回调），返回终态卡 */
  async function runCreateNovelWithEvents(events: SubSessionInternalEvent[]): Promise<GlobalActionCard> {
    mockCreateNovel.mockResolvedValue({ id: 'n1', name: '新书', path: join('/root', '新书') })
    mockRunDelegatedNovelTask.mockImplementation(async (input: RelayInput) => {
      for (const event of events) input.onSubSessionEvent('sub-1', 'novel-writer', event)
      return { text: '', fileChanges: [], truncated: false }
    })
    const card = propose('createNovel', { name: '新书', drafts: [], initialTask: { agentId: 'novel-writer', task: '写' } })
    expect((await confirmCard(card.id)).status).toBe('executed')
    return card
  }

  it('建书后置：七类子会话事件逐类转列表窗载荷，可选字段按存在性携带', async () => {
    const card = await runCreateNovelWithEvents([
      { type: 'start', depth: 2 },
      { type: 'start' },
      { type: 'text_delta', delta: '正文' },
      { type: 'reasoning_delta', delta: '思考' },
      { type: 'tool_start', tool: 'read', callId: 'c1', paramsSummary: '{}' },
      { type: 'tool_end', tool: 'read', callId: 'c1', resultSummary: 'ok', success: true },
      { type: 'tool_end', tool: 'write' },
      { type: 'done', summary: '完成' },
      { type: 'done' },
      { type: 'error', error: '模型不可用' },
      { type: 'error' },
    ])

    const taskId = syntheticTaskId(card.id)
    const label = '建书后置任务「新书」执行中'
    expect(subSessionPushes()).toEqual([
      { taskId, subTaskId: 'sub-1', agentId: 'novel-writer', phase: 'start', label, depth: 2 },
      { taskId, subTaskId: 'sub-1', agentId: 'novel-writer', phase: 'start', label },
      { taskId, subTaskId: 'sub-1', agentId: 'novel-writer', phase: 'delta', delta: '正文' },
      { taskId, subTaskId: 'sub-1', agentId: 'novel-writer', phase: 'reasoning', delta: '思考' },
      { taskId, subTaskId: 'sub-1', agentId: 'novel-writer', phase: 'tool', tool: 'read', toolPhase: 'start', callId: 'c1', paramsSummary: '{}' },
      { taskId, subTaskId: 'sub-1', agentId: 'novel-writer', phase: 'tool', tool: 'read', toolPhase: 'end', callId: 'c1', resultSummary: 'ok', success: true },
      { taskId, subTaskId: 'sub-1', agentId: 'novel-writer', phase: 'tool', tool: 'write', toolPhase: 'end' },
      { taskId, subTaskId: 'sub-1', agentId: 'novel-writer', phase: 'done', summary: '完成' },
      { taskId, subTaskId: 'sub-1', agentId: 'novel-writer', phase: 'done' },
      { taskId, subTaskId: 'sub-1', agentId: 'novel-writer', phase: 'error', error: '模型不可用' },
      { taskId, subTaskId: 'sub-1', agentId: 'novel-writer', phase: 'error' },
    ])
    // 收尾：合成宿主以 AGENT_DONE 定格（成功路径）
    expect(pushesOn(C().ipcChannels.AGENT_DONE).at(-1)).toEqual({ taskId, finishReason: 'stop' })
  })


  it('列表窗转发抛错留痕但执行结果不受影响（委派中继）', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    try {
      // 仅事件投递通道抛错（确认卡推送通道保持可用）：中继降级留痕，执行器照常落终态。
      // 抛错挂在列表窗自身的 send 上——sender 归属校验要求 event.sender === getListWebContents()
      mockListSend.mockImplementation((channel: string) => {
        if (channel !== C().ipcChannels.GLOBAL_ACTION_CHANGED) throw new Error('窗口已销毁')
      })

      const card = await runCreateNovelWithEvents([{ type: 'text_delta', delta: 'x' }])
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('委派进度转发失败'), expect.any(Error))
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('委派收尾转发失败'), expect.any(Error))
      expect(pendingCard(card.id).status).toBe('executed')
    } finally {
      mockListSend.mockImplementation(() => undefined)
      errorSpy.mockRestore()
    }
  })

  it('委派期间列表窗关闭：收尾静默返回，执行器照常落终态', async () => {
    mockCreateNovel.mockResolvedValue({ id: 'n1', name: '新书', path: join('/root', '新书') })
    mockRunDelegatedNovelTask.mockImplementation(async (input: RelayInput) => {
      input.onSubSessionEvent('sub-1', 'novel-writer', { type: 'text_delta', delta: 'y' })
      // 委派在途时列表窗关闭：收尾无宿主可定格（settle 早退），不抛错
      mockWindowManager.getListWebContents.mockReturnValue(null)
      return { text: '', fileChanges: [], truncated: false }
    })
    const card = propose('createNovel', { name: '新书', drafts: [], initialTask: { agentId: 'novel-writer', task: '写' } })

    expect((await confirmCard(card.id)).status).toBe('executed')
    expect(mockListSend).not.toHaveBeenCalledWith(C().ipcChannels.AGENT_DONE, expect.anything())
  })
})

describe('global:list-agents 代理清单与技能参数上限', () => {
  type ListAgentRow = { agentId: string; directory: string | null; trigger: string }
  // handler 表存的是宽签名：调用点按该通道契约收窄（测试 seam）
  const listAgents = () => getHandler(C().ipcChannels.GLOBAL_LIST_AGENTS)({ sender: LIST_SENDER } as never, undefined) as Promise<{ agents: ListAgentRow[] }>

  /** 走 resolveListAgent 的用例会读真实 custom-agent-store，其 canonical 围栏以 .inkmind 为根，
   *  故这类用例需要真实存在的配置目录（清单内容仍由 mockReadJson 提供） */
  const realWorkspaces: string[] = []
  async function useRealWorkspaceRoot(): Promise<string> {
    const root = await mkdtemp(join(tmpdir(), 'inkmind-ga-root-'))
    await mkdirSync(join(root, INKMIND_DIR), { recursive: true })
    realWorkspaces.push(root)
    mockGetWorkspaceRoot.mockResolvedValue(root)
    return root
  }

  afterEach(async () => {
    for (const root of realWorkspaces.splice(0)) await rm(root, { recursive: true, force: true })
  })

  it('回传作用域过滤后的清单，目录映射语义在列表页缺省', async () => {
    const result = await listAgents()

    const ids = result.agents.map(agent => agent.agentId)
    expect(ids).toContain(GLOBAL_AGENT)
    // novel 域代理不入列表页清单（与 global:chat 的作用域裁决同源）
    expect(ids).not.toContain(C().agents.novelWriterId)
    expect(result.agents.every(agent => agent.directory === null && agent.trigger === 'manual')).toBe(true)
  })

  it('未注册代理拒绝（技能清单通道已随官方手势注入下线）', async () => {
    await useRealWorkspaceRoot()
    const chat = () => getHandler(C().ipcChannels.GLOBAL_CHAT)
    await expect(chat()({ sender: LIST_SENDER } as never, { text: 'hi', agentId: 'ghost-agent' }))
      .rejects.toThrow('全局助手代理无效')
    expect(mockSessionManager.chat).not.toHaveBeenCalled()
  })

  it('自定义代理 ID 经注册表口径放行（内置 ∪ 自定义），novel 域自定义代理仍拒绝', async () => {
    await useRealWorkspaceRoot()
    mockReadJson.mockResolvedValue({
      agents: [
        { id: 'custom-list', name: '列表代理', instructions: '按我的风格', scope: 'list' },
        { id: 'custom-novel', name: '小说代理', instructions: '按我的风格', scope: 'novel' }
      ]
    })
    mockSessionManager.chat.mockResolvedValue({ accepted: true })
    const chat = () => getHandler(C().ipcChannels.GLOBAL_CHAT)

    await chat()({ sender: LIST_SENDER } as never, { text: 'hi', agentId: 'custom-list' })
    expect(mockSessionManager.chat).toHaveBeenCalledWith(GLOBAL_SESSION, expect.objectContaining({ agentId: 'custom-list' }))
    // 列表页清单同口径：list 域自定义代理入选，novel 域不入
    const ids = (await listAgents()).agents.map(agent => agent.agentId)
    expect(ids).toContain('custom-list')
    expect(ids).not.toContain('custom-novel')

    await expect(chat()({ sender: LIST_SENDER } as never, { text: 'hi', agentId: 'custom-novel' }))
      .rejects.toThrow('不可在列表页使用')
  })
})

describe('执行器：factoryReset 忙判定', () => {
  it('会话存在活动任务时拒绝恢复出厂并返回忙碌原因', async () => {
    mockGetSessionManager.mockReturnValue({
      ...mockSessionManager,
      hasActiveTasks: vi.fn(() => true),
    })
    const card = propose('factoryReset', {})

    const result = await confirmCard(card.id)

    expect(result.status).toBe('failed')
    expect(result.result?.message).toBe(C().factoryReset.ui.busy)
    expect(mockReadAppConfigStrict).toHaveBeenCalled()
  })

  it('小说处于在途导入时同样拒绝恢复出厂', async () => {
    mockGetSessionManager.mockReturnValue({
      ...mockSessionManager,
      hasActiveTasks: vi.fn(() => false),
    })
    mockReadAppConfigStrict.mockResolvedValueOnce({
      workspaceRoot: '/root',
      novels: [{ id: 'nv-1', name: '书甲', path: join('/root', 'nv-1'), importState: 'importing' }],
    })
    const card = propose('factoryReset', {})

    const result = await confirmCard(card.id)

    expect(result.status).toBe('failed')
    expect(result.result?.message).toBe(C().factoryReset.ui.busy)
  })

  it('锁内复核忙态：取锁前空闲、取锁后出现在途导入仍拒绝且不继续清盘', async () => {
    mockGetSessionManager.mockReturnValue({
      ...mockSessionManager,
      hasActiveTasks: vi.fn(() => false),
    })
    mockReadAppConfigStrict
      .mockResolvedValueOnce({ workspaceRoot: '/root', novels: [] })
      .mockResolvedValueOnce({
        workspaceRoot: '/root',
        novels: [{ id: 'nv-late', name: '后启动导入', path: join('/root', 'nv-late'), importState: 'importing' }],
      })
    const card = propose('factoryReset', {})

    const result = await confirmCard(card.id)

    expect(result.status).toBe('failed')
    expect(result.result?.message).toBe(C().factoryReset.ui.busy)
    expect(mockReadAppConfigStrict).toHaveBeenCalledTimes(2)
  })
})
