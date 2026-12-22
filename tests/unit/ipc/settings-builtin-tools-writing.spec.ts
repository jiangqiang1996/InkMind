// 内置工具与写作参数的 IPC 契约单测（settings:builtin-tools:get/save；写作参数作为工具变量）。
//
// 覆盖：
// - 内置工具 GET：工作空间就绪后返回逐工具状态（开关/密钥状态/工具名）；
// - 内置工具 SAVE：只改开关、只改密钥（加密落盘 auth.json）、两者同改；未知 id / 非布尔 enabled /
//   非字符串 apiKey / 缺 id 一律中文拒绝且不落盘；开关段每次重写（密钥变更也驱动重挂）；
// - 写作参数 GET：落盘值可解析时原样返回；段缺失回退出厂默认；
// - 写作参数 SAVE：合法区间格式化落盘（settings.yaml writing 段）；下限不小于上限 / 缺项 / 非记录
//   载荷一律中文拒绝且不落盘。
//
// 依赖边界：mock electron（ipcMain 捕获 + 可逆 safeStorage）、workspace-init（工作空间根指向临时目录）、
// dsh-runtime（注册期不引导运行时）与 logger；settings.yaml / auth.json 为真实文件 IO。
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import YAML from 'yaml'

const handlers = vi.hoisted(() => new Map<string, (...args: unknown[]) => unknown>())

vi.mock('electron', () => ({
  ipcMain: {
    handle: vi.fn((channel: string, handler: (...args: unknown[]) => unknown) => {
      handlers.set(channel, handler)
    }),
  },
  app: { getVersion: vi.fn(() => '0.0.0-test'), getPath: vi.fn(() => '/mock') },
  BrowserWindow: { fromWebContents: vi.fn(() => null) },
  dialog: { showSaveDialog: vi.fn(), showOpenDialog: vi.fn() },
  shell: { openPath: vi.fn(async () => '') },
  safeStorage: {
    isEncryptionAvailable: () => true,
    encryptString: (value: string) => Buffer.from(`ENC:${value}`, 'utf8'),
    decryptString: (buffer: Buffer) => {
      const text = buffer.toString('utf8')
      if (!text.startsWith('ENC:')) throw new Error('bad ciphertext')
      return text.slice(4)
    },
  },
}))

const mockGetWorkspaceRoot = vi.hoisted(() => vi.fn())
const mockSessionManager = vi.hoisted(() => ({
  activeNovelIds: vi.fn((): string[] => []),
  applySandboxModeToNovel: vi.fn((): number => 0),
}))
vi.mock('../../../src/main/fs/workspace-init.js', () => ({
  getWorkspaceRoot: mockGetWorkspaceRoot,
  readAppConfigStrict: vi.fn(),
  readAppConfig: vi.fn(),
  writeAppConfig: vi.fn(),
  migrateWorkspace: vi.fn(),
  getAppConfigDir: vi.fn(() => '/mock/cfg'),
}))

const mockPeekDshRuntime = vi.hoisted(() => vi.fn())
vi.mock('../../../src/main/agent/dsh-runtime.js', () => ({
  reloadWebTools: vi.fn(),
  runtimeToolNames: vi.fn(() => []),
  runtimeToolSchemas: vi.fn(() => []),
  peekDshRuntime: mockPeekDshRuntime,
}))

vi.mock('../../../src/main/ipc/agent.js', () => ({
  // 权限模式切换会把沙箱档位广播到在册会话：本套件只验证「调用发生了、参数对」，
  // 真实扇出逻辑由 session-manager 自己的用例覆盖。
  getSessionManager: () => mockSessionManager,
}))

vi.mock('../../../src/main/logger.js', () => ({
  writeLog: vi.fn(),
  reinitFileLogging: vi.fn(),
  resolveLogsDir: vi.fn(async () => '/mock/logs'),
}))

import { registerSettingsIpc } from '../../../src/main/ipc/settings.js'
import { writeLog } from '../../../src/main/logger.js'
import { C, setAppConstants } from '../../../src/shared/app-config.js'
import { builtinToolKeyRef } from '../../../src/main/tools/builtin-tools.js'

const CH = () => C().ipcChannels
const INKMIND = () => join(root, '.inkmind')
const settingsPath = () => join(INKMIND(), C().paths.settingsFile)
const authPath = () => join(INKMIND(), C().paths.localDir, C().paths.authFile)

let root: string
const mockWindowManager = { broadcastRendererConfigChanged: vi.fn() }

function getHandler<T>(channel: string): (...args: unknown[]) => Promise<T> {
  const handler = handlers.get(channel)
  if (!handler) throw new Error(`Handler not found for channel: ${channel}`)
  return handler as (...args: unknown[]) => Promise<T>
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'inkmind-settings-builtin-'))
  await mkdir(INKMIND(), { recursive: true })
  mockGetWorkspaceRoot.mockResolvedValue(root)
  handlers.clear()
  registerSettingsIpc(mockWindowManager as never)
})

afterEach(async () => {
  vi.clearAllMocks()
  await rm(root, { recursive: true, force: true })
})

describe('settings:builtin-tools:get', () => {
  it('返回逐工具状态（出厂缺省开启、未配置密钥；写作参数已独立为 JSON 不再混在内置工具清单）', async () => {
    const response = await getHandler<{ tools: Array<{ id: string; enabled: boolean; hasKey: boolean; toolName: string; variables: Record<string, string> }> }>(CH().SETTINGS_BUILTIN_TOOLS_GET)({})
    expect(response.tools.map(tool => tool.id)).toEqual(['jiang_de_kuai', 'zhuque'])
    expect(response.tools.find(tool => tool.id === 'jiang_de_kuai')?.enabled).toBe(C().builtinTools.defaultEnabled)
    expect(response.tools.find(tool => tool.id === 'zhuque')?.hasKey).toBe(false)
  })
})

describe('settings:builtin-tools:save', () => {
  const save = (data: unknown) => getHandler<{ success: boolean; tools: Array<{ id: string; enabled: boolean; hasKey: boolean; variables: Record<string, string> }> }>(CH().SETTINGS_BUILTIN_TOOLS_SAVE)({}, data)

  it('保存密钥：加密落盘 auth.json（内容不回传，仅 hasKey 置位）', async () => {
    const response = await save({ id: 'zhuque', apiKey: '  sk-live-1  ' })
    expect(response.success).toBe(true)
    expect(response.tools.find(tool => tool.id === 'zhuque')?.hasKey).toBe(true)
    const auth = JSON.parse(await readFile(authPath(), 'utf8')) as Record<string, string>
    expect(auth[builtinToolKeyRef('zhuque')]).toBeTruthy()
    expect(auth[builtinToolKeyRef('zhuque')]).not.toContain('sk-live-1')
  })

  it('只改开关：意图落盘 settings.yaml（密钥状态不受影响）', async () => {
    await save({ id: 'jiang_de_kuai', enabled: false })
    const doc = YAML.parse(await readFile(settingsPath(), 'utf8')) as Record<string, { enabled: Record<string, boolean> }>
    expect(doc[C().builtinTools.settingsNamespace].enabled.jiang_de_kuai).toBe(false)
    const response = await save({ id: 'jiang_de_kuai' })
    expect(response.tools.find(tool => tool.id === 'jiang_de_kuai')?.enabled).toBe(false)
  })

  it('两者同改：开关与密钥一次性生效；清除密钥（空串）后 hasKey 归位', async () => {
    await save({ id: 'zhuque', enabled: true, apiKey: 'sk-live-2' })
    const cleared = await save({ id: 'zhuque', apiKey: '' })
    expect(cleared.tools.find(tool => tool.id === 'zhuque')?.hasKey).toBe(false)
  })

  it('未知 id / 非布尔 enabled / 非字符串 apiKey / 缺 id 一律中文拒绝', async () => {
    await expect(save({ id: 'nope', enabled: true })).rejects.toThrow()
    await expect(save({ id: 'zhuque', enabled: 'yes' })).rejects.toThrow()
    await expect(save({ id: 'zhuque', apiKey: 42 })).rejects.toThrow()
    await expect(save({ enabled: true })).rejects.toThrow()
  })

  it('variables：非对象/常驻关闭/非法变量整次拒绝；合法变量校验后落盘', async () => {
    const original = structuredClone(C())
    try {
      const next = structuredClone(original)
      next.builtinTools.tools.push({
        id: 'vars_ipc', toolName: 'vars_ipc', displayName: '变量IPC', description: 'x',
        runtime: {}, keyLabel: 'k', keyPlaceholder: 'p',
        variables: [
          { key: 'ratio', label: '比例', kind: 'range', default: '3000-5000' },
          { key: 'level', label: '等级', kind: 'number', default: '2', min: 1, max: 5 },
        ],
      } as never)
      next.builtinTools.tools.push({
        id: 'always_ipc', toolName: 'always_ipc', displayName: '常驻', description: 'x',
        runtime: {}, keyLabel: 'k', keyPlaceholder: 'p', alwaysEnabled: true,
      } as never)
      setAppConstants(next)

      await expect(save({ id: 'vars_ipc', variables: 'bad' })).rejects.toThrow(C().builtinTools.ui.saveFailed)
      await expect(save({ id: 'always_ipc', enabled: false })).rejects.toThrow('常驻工具，不能关闭')
      await expect(save({ id: 'vars_ipc', variables: { ratio: 'bad' } })).rejects.toThrow('区间')
      const ok = await save({ id: 'vars_ipc', variables: { ratio: ' 100-200 ', level: 3 } })
      expect(ok.success).toBe(true)
      expect(ok.tools.find(tool => tool.id === 'vars_ipc')?.variables).toEqual({ ratio: '100-200', level: '3' })
    } finally {
      setAppConstants(original)
    }
  })

})

describe('settings:writing-params（工作空间默认 JSON 写作参数）', () => {
  interface WpPayload {
    revision: string
    params: Record<string, { min: number; max: number }>
    sources: Record<string, string>
    warnings: unknown[]
  }
  const getWp = () => getHandler<WpPayload>(CH().SETTINGS_WRITING_PARAMS_GET)({})
  const saveWp = (data: unknown) => getHandler<WpPayload>(CH().SETTINGS_WRITING_PARAMS_SAVE)({}, data)
  const wpPath = () => join(INKMIND(), 'writing-params.json')

  it('GET 返回结构化默认值；SAVE 写固定 JSON 文件（不写 settings.yaml）并广播 writingParams', async () => {
    const initial = await getWp()
    expect(initial.params['novel.chapterWords']).toEqual({ min: 2100, max: 2500 })
    expect(initial.sources['novel.chapterWords']).toBe('factory')

    const saved = await saveWp({
      expectedRevision: initial.revision,
      params: {
        'novel.chapterWords': { min: 1800, max: 2200 },
        'screenplay.episodeSeconds': { min: 90, max: 150 },
      },
    })
    expect(saved.params['novel.chapterWords']).toEqual({ min: 1800, max: 2200 })
    expect(saved.params['screenplay.episodeSeconds']).toEqual({ min: 90, max: 150 })
    expect(saved.sources['novel.chapterWords']).toBe('global')
    const raw = JSON.parse(await readFile(wpPath(), 'utf8')) as Record<string, unknown>
    expect(raw).toEqual({
      schemaVersion: 1,
      params: {
        'novel.chapterWords': { min: 1800, max: 2200 },
        'screenplay.episodeSeconds': { min: 90, max: 150 },
      },
    })
    expect(mockWindowManager.broadcastRendererConfigChanged).toHaveBeenCalledWith({ kind: 'writingParams' })
    // 未写 settings.yaml 旧段
    await expect(readFile(settingsPath(), 'utf8')).rejects.toThrow()
  })

  it('非法值 / 未知字段 / 过期版本 / 非对象载荷整次拒绝且不落盘', async () => {
    await expect(saveWp({ params: { 'novel.chapterWords': { min: 2500, max: 2100 } } })).rejects.toThrow('下限不能大于上限')
    await expect(saveWp({ params: { 'novel.chapterWords': '2100-2500' } })).rejects.toThrow('区间对象')
    await expect(saveWp({ params: { nope: { min: 1, max: 2 } } })).rejects.toThrow('不支持字段')
    await expect(saveWp({ params: [] })).rejects.toThrow()
    await expect(saveWp(null)).rejects.toThrow()
    const initial = await getWp()
    await saveWp({ expectedRevision: initial.revision, params: { 'novel.chapterWords': { min: 2000, max: 2600 } } })
    await expect(saveWp({ expectedRevision: initial.revision, params: { 'novel.chapterWords': { min: 2000, max: 2700 } } }))
      .rejects.toThrow('其他窗口')
    // 失败请求未改动已落盘值
    expect((await getWp()).params['novel.chapterWords']).toEqual({ min: 2000, max: 2600 })
  })
})

describe('settings:compaction:get', () => {
  const get = () => getHandler<{ provider: string; model: string }>(CH().SETTINGS_COMPACTION_GET)({})

  it('段缺失返回空对（官方默认：跟随会话路由）', async () => {
    await expect(get()).resolves.toEqual({ provider: '', model: '' })
  })

  it('已落盘的成对配置原样返回', async () => {
    const { writeFile } = await import('node:fs/promises')
    await writeFile(settingsPath(), YAML.stringify({
      [C().compaction.settingsNamespace]: { summarizationProvider: 'deepseek-official', summarizationModel: 'deepseek-chat' },
    }), 'utf8')
    await expect(get()).resolves.toEqual({ provider: 'deepseek-official', model: 'deepseek-chat' })
  })

  it('半对（只有一边非空）按非法形状回退出厂空对', async () => {
    const { writeFile } = await import('node:fs/promises')
    await writeFile(settingsPath(), YAML.stringify({
      [C().compaction.settingsNamespace]: { summarizationProvider: 'deepseek-official' },
    }), 'utf8')
    await expect(get()).resolves.toEqual({ provider: '', model: '' })
  })
})

describe('settings:compaction:save', () => {
  const save = (data: unknown) => getHandler<{ provider: string; model: string; reloaded: boolean }>(CH().SETTINGS_COMPACTION_SAVE)({}, data)

  it('成对配置落盘 settings.yaml；无驻留运行时不触发重载（下次引导读取）', async () => {
    mockPeekDshRuntime.mockReturnValue(null)
    const response = await save({ provider: ' deepseek-official ', model: ' deepseek-chat ' })
    expect(response).toEqual({ provider: 'deepseek-official', model: 'deepseek-chat', reloaded: true })
    const doc = YAML.parse(await readFile(settingsPath(), 'utf8')) as Record<string, Record<string, unknown>>
    expect(doc[C().compaction.settingsNamespace]).toEqual({
      summarizationProvider: 'deepseek-official',
      summarizationModel: 'deepseek-chat',
    })
  })

  it('空对 = 恢复官方默认（跟随会话路由）', async () => {
    mockPeekDshRuntime.mockReturnValue(null)
    await save({ provider: '', model: '' })
    const doc = YAML.parse(await readFile(settingsPath(), 'utf8')) as Record<string, Record<string, unknown>>
    expect(doc[C().compaction.settingsNamespace]).toEqual({ summarizationProvider: '', summarizationModel: '' })
  })

  it('半对拒绝且不落盘', async () => {
    mockPeekDshRuntime.mockReturnValue(null)
    await expect(save({ provider: 'deepseek-official', model: '' })).rejects.toThrow(C().compaction.ui.needModel)
    await expect(readFile(settingsPath(), 'utf8')).rejects.toThrow()
  })

  it('非法载荷（非字符串字段 / 非对象）中文拒绝且不落盘', async () => {
    mockPeekDshRuntime.mockReturnValue(null)
    await expect(save({ provider: 42, model: 'm' })).rejects.toThrow(C().compaction.ui.saveFailed)
    await expect(save({ provider: 'p', model: {} })).rejects.toThrow(C().compaction.ui.saveFailed)
    await expect(save('nope')).rejects.toThrow()
    await expect(readFile(settingsPath(), 'utf8')).rejects.toThrow()
  })

  it('两字段均缺省 = 空对（恢复跟随会话路由）', async () => {
    mockPeekDshRuntime.mockReturnValue(null)
    const response = await save({})
    expect(response).toEqual({ provider: '', model: '', reloaded: true })
    const doc = YAML.parse(await readFile(settingsPath(), 'utf8')) as Record<string, Record<string, unknown>>
    expect(doc[C().compaction.settingsNamespace]).toEqual({ summarizationProvider: '', summarizationModel: '' })
  })

  it('运行时驻留时热重载压缩引擎（fiber.update 语义）', async () => {
    const reloadCompaction = vi.fn(async () => {})
    mockPeekDshRuntime.mockReturnValue({ reloadCompaction })
    const response = await save({ provider: 'p', model: 'm' })
    expect(response.reloaded).toBe(true)
    expect(reloadCompaction).toHaveBeenCalledTimes(1)
  })

  it('热重载失败不回滚已保存设置，回执 reloaded=false', async () => {
    mockPeekDshRuntime.mockReturnValue({ reloadCompaction: vi.fn(async () => { throw new Error('fiber update failed') }) })
    const response = await save({ provider: 'p', model: 'm' })
    expect(response.reloaded).toBe(false)
    const doc = YAML.parse(await readFile(settingsPath(), 'utf8')) as Record<string, Record<string, unknown>>
    expect(doc[C().compaction.settingsNamespace]).toEqual({ summarizationProvider: 'p', summarizationModel: 'm' })
    expect(vi.mocked(writeLog)).toHaveBeenCalledWith('error', 'main', expect.stringContaining('上下文压缩配置热重载失败'))
  })
})


describe('权限模式 IPC（仅可查看 / 工作区内修改 / 完全权限 / 自动审查）', () => {
  const get = () => getHandler<{ mode: string }>(CH().SETTINGS_APPROVAL_GET)({})
  const set = (mode: unknown) => getHandler<{ success: boolean; mode: string }>(CH().SETTINGS_APPROVAL_SET)({}, { mode })

  it('未配置时返回出厂缺省（工作区内修改）', async () => {
    expect(await get()).toEqual({ mode: C().approval.defaultMode })
    expect(C().approval.defaultMode).toBe('workspace-write')
  })

  it.each(['read-only', 'workspace-write', 'danger-full-access', 'auto'] as const)('保存 %s 落 settings.yaml 的审批段并广播 approvalMode', async mode => {
    expect(await set(mode)).toEqual({ success: true, mode })
    const doc = YAML.parse(await readFile(settingsPath(), 'utf8')) as Record<string, Record<string, unknown>>
    expect(doc[C().approval.settingsNamespace]).toEqual({ mode })
    expect(mockWindowManager.broadcastRendererConfigChanged).toHaveBeenCalledWith({ kind: 'approvalMode' })
    expect(await get()).toEqual({ mode })
  })

  it('切换时把沙箱档位广播到全部在册会话（沙箱轴与审批轴同时生效）', async () => {
    mockSessionManager.activeNovelIds.mockReturnValue(['书甲', '书乙'])
    await set('read-only')
    // 两本书各广播一次，档位是 read-only 的映射值
    expect(mockSessionManager.applySandboxModeToNovel).toHaveBeenCalledTimes(2)
    expect(mockSessionManager.applySandboxModeToNovel).toHaveBeenCalledWith('书甲', C().approval.sandboxMode['read-only'])
    expect(mockSessionManager.applySandboxModeToNovel).toHaveBeenCalledWith('书乙', C().approval.sandboxMode['read-only'])

    // 自动审查按官方「无沙箱运行」映射到 danger-full-access
    await set('auto')
    expect(mockSessionManager.applySandboxModeToNovel).toHaveBeenLastCalledWith('书乙', 'danger-full-access')
    mockSessionManager.activeNovelIds.mockReturnValue([])
  })

  it('非法模式整次拒绝且不落盘/不广播', async () => {
    mockWindowManager.broadcastRendererConfigChanged.mockClear()
    await expect(set('automatic')).rejects.toThrow(C().approval.ui.saveFailed)
    expect(mockWindowManager.broadcastRendererConfigChanged).not.toHaveBeenCalled()
  })
})
