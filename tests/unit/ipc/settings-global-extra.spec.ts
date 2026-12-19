/**
 * 07-settings IPC 补充单元测试（settings.ts 776-1144 段）
 *
 * 覆盖既有 settings.spec.ts / settings-prompts.spec.ts 未触达的处理器与分支：
 * - BINDING_SAVE：defaultModelId 三态（缺省保留磁盘值/显式 null/非法拒绝）、批次重复 agentId、白名单重建
 * - WORKSPACE_MIGRATE：目标校验、重入互斥、关窗循环（存活窗口/兜底关闭/超时中止）、迁移后广播去重、
 *   配置目录监听重挂失败只留痕；迁移目标不再核验启动期 IPC 协议标识（归装载器 LOADER_PROTECTED_PATHS 兜底）
 * - THEME_SET/GET、AGENT_PRESETS_GET/SAVE 全量校验、TEMPLATE_DEFAULTS_RESET
 * - GLOBAL_GET/SAVE：指令与 MCP 配置的校验先于落盘、空内容删除语义
 * - SETTINGS_EXPORT/IMPORT：对话框父窗口双分支、版本回退、导入后分域广播
 * - AUTHOR_GET/SAVE：trim 口径与读改写
 * 全部依赖模块 mock 化（不落真实磁盘）；常量断言一律经 C() 读取真源
 */
import { describe, it, expect, beforeEach, afterEach, vi, type Mock } from 'vitest'
import { join } from 'node:path'

// handler 返回类型不统一（各 IPC 结构不同），测试中按需断言，故保留 any
const handlers = vi.hoisted(() => new Map<string, (...args: unknown[]) => any>())

const {
  mockFromWebContents, mockShowSaveDialog, mockShowOpenDialog,
  mockResolveAppVersion,
  mockGetWorkspaceRoot, mockReadAppConfig, mockReadAppConfigStrict, mockWriteAppConfig, mockMigrateWorkspace, mockGetAppConfigDir,
  mockReadJson, mockWriteJson, mockWriteTextAtomically,
  mockApplyThemeVariant, mockApplyThemePalette, mockGetCurrentThemeVariant, mockGetCurrentThemePalette,
  mockReadAgentPresetsFile, mockWriteAgentPresetsFile,
  mockSaveTemplate, mockDeleteTemplate, mockResetTemplatesToDefaults, mockMergeFactoryTemplates, mockListAllTemplates,
  mockReadGlobalInstructions,
  mockMcpConfigPath, mockReadMcpConfigText, mockParseMcpConfig, mockSaveMcpConfigText,
  mockExportSettingsArchive, mockImportSettingsArchive,
  mockReinitFileLogging, mockReloadAppConstants, mockWriteLog,
  mockRestartWorkspaceConfigWatch,
  mockReleaseDshRuntime,
  mockExistsSync, mockStatSync, mockMkdir, mockRm, mockReadFile
} = vi.hoisted(() => ({
  mockFromWebContents: vi.fn(),
  mockShowSaveDialog: vi.fn(),
  mockShowOpenDialog: vi.fn(),
  mockResolveAppVersion: vi.fn(),
  mockGetWorkspaceRoot: vi.fn(),
  mockReadAppConfig: vi.fn(),
  mockReadAppConfigStrict: vi.fn(),
  mockWriteAppConfig: vi.fn(),
  mockMigrateWorkspace: vi.fn(),
  mockGetAppConfigDir: vi.fn(),
  mockReadJson: vi.fn(),
  mockWriteJson: vi.fn(),
  mockWriteTextAtomically: vi.fn(),
  mockApplyThemeVariant: vi.fn(),
  mockApplyThemePalette: vi.fn(),
  mockGetCurrentThemeVariant: vi.fn(),
  mockGetCurrentThemePalette: vi.fn(),
  mockReadAgentPresetsFile: vi.fn(),
  mockWriteAgentPresetsFile: vi.fn(),
  mockSaveTemplate: vi.fn(),
  mockDeleteTemplate: vi.fn(),
  mockResetTemplatesToDefaults: vi.fn(),
  mockMergeFactoryTemplates: vi.fn(),
  mockListAllTemplates: vi.fn(),
  mockReadGlobalInstructions: vi.fn(),
  mockMcpConfigPath: vi.fn(),
  mockReadMcpConfigText: vi.fn(),
  mockParseMcpConfig: vi.fn(),
  mockSaveMcpConfigText: vi.fn(),
  mockExportSettingsArchive: vi.fn(),
  mockImportSettingsArchive: vi.fn(),
  mockReinitFileLogging: vi.fn(),
  mockReloadAppConstants: vi.fn(),
  mockWriteLog: vi.fn(),
  mockRestartWorkspaceConfigWatch: vi.fn(async () => {}),
  mockReleaseDshRuntime: vi.fn(async () => {}),
  mockExistsSync: vi.fn(),
  mockStatSync: vi.fn(),
  mockMkdir: vi.fn(),
  mockRm: vi.fn(),
  mockReadFile: vi.fn()
}))

vi.mock('electron', () => ({
  ipcMain: {
    handle: vi.fn((channel: string, handler: (...args: unknown[]) => unknown) => {
      handlers.set(channel, handler)
    })
  },
  BrowserWindow: { fromWebContents: mockFromWebContents },
  dialog: { showSaveDialog: mockShowSaveDialog, showOpenDialog: mockShowOpenDialog },
  // getAppPath/isPackaged 供 builtin-defaults 探测兜底；getVersion 为其它模块的通用兜底
  app: { getVersion: vi.fn(() => '1.0.0'), getAppPath: vi.fn(() => '/app'), getPath: vi.fn(() => '/user-data'), isPackaged: false }
}))

vi.mock('../../../src/main/agent/model-gateway.js', () => ({
  applyModelGateway: vi.fn(async () => ({})),
  modelGatewayOptions: vi.fn(async () => []),
  modelGatewayState: vi.fn(async () => ({})),
  rotateModelGatewayKey: vi.fn(async () => ({})),
  stopModelGateway: vi.fn(async () => {}),
}))

// 应用版本单一真源（src/main/app-version.ts）：解析口径与上溯规则另有专测，
// 本文件只钉「导出清单的 appVersion 取自该解析结果」
vi.mock('../../../src/main/app-version.js', () => ({ resolveAppVersion: mockResolveAppVersion }))

// 与 settings.spec.ts 同款：迁移/作者名走严格读取，读-改-写路径全部 mock 化
vi.mock('../../../src/main/fs/workspace-init.js', () => ({
  getWorkspaceRoot: mockGetWorkspaceRoot,
  readAppConfig: mockReadAppConfig,
  readAppConfigStrict: mockReadAppConfigStrict,
  writeAppConfig: mockWriteAppConfig,
  migrateWorkspace: mockMigrateWorkspace,
  getAppConfigDir: mockGetAppConfigDir
}))

const { mockSafeStorageHelper } = vi.hoisted(() => ({
  mockSafeStorageHelper: {
    isAvailable: vi.fn(),
    encrypt: vi.fn(),
    decrypt: vi.fn()
  }
}))

vi.mock('../../../src/main/safe-storage.js', () => ({
  SafeStorageHelper: mockSafeStorageHelper
}))

vi.mock('../../../src/main/fs/json-ops.js', () => ({
  readJson: mockReadJson,
  writeJson: mockWriteJson,
  writeTextAtomically: mockWriteTextAtomically
}))

vi.mock('../../../src/main/theme.js', () => ({
  applyThemeVariant: mockApplyThemeVariant,
  applyThemePalette: mockApplyThemePalette,
  getCurrentThemeVariant: mockGetCurrentThemeVariant,
  getCurrentThemePalette: mockGetCurrentThemePalette
}))

vi.mock('../../../src/main/agent/agent-presets.js', () => ({
  readAgentPresetsFile: mockReadAgentPresetsFile,
  writeAgentPresetsFile: mockWriteAgentPresetsFile
}))

vi.mock('../../../src/main/pipeline/template-store.js', () => ({
  saveTemplate: mockSaveTemplate,
  deleteTemplate: mockDeleteTemplate,
  resetTemplatesToDefaults: mockResetTemplatesToDefaults,
  mergeFactoryTemplates: mockMergeFactoryTemplates,
  listAllTemplates: mockListAllTemplates
}))

vi.mock('../../../src/main/agent/workspace-context.js', () => ({
  readGlobalInstructions: mockReadGlobalInstructions
}))

vi.mock('../../../src/main/mcp/mcp-config.js', () => ({
  mcpConfigPath: mockMcpConfigPath,
  readMcpConfigText: mockReadMcpConfigText,
  parseMcpConfig: mockParseMcpConfig,
  saveMcpConfigText: mockSaveMcpConfigText
}))

// settings.ts 不再经 getSessionManager 访问会话管理器（迁移前历史冲刷已随 dsh 会话持久化移除）

// 迁移忙判定：导入在途用可控集合模拟（真实实现只有进程内登记，测试无法清退）
const importGate = vi.hoisted(() => ({ running: new Set<string>() }))
vi.mock('../../../src/main/agent/import-staging.js', () => ({
  isImportRunning: (novelId: string) => importGate.running.has(novelId),
}))

vi.mock('../../../src/main/fs/transfer.js', () => ({
  exportSettingsArchive: mockExportSettingsArchive,
  importSettingsArchive: mockImportSettingsArchive
}))

vi.mock('../../../src/main/agent/dsh-runtime.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../../../src/main/agent/dsh-runtime.js')>()),
  releaseDshRuntimeForWorkspaceChange: mockReleaseDshRuntime,
}))

// 插件目录监听重挂（迁移后动态 import）：可注入失败以覆盖留痕分支
const mockStartPluginWatch = vi.hoisted(() => vi.fn())
vi.mock('../../../src/main/agent/plugin-loader.js', () => ({
  startPluginWatch: mockStartPluginWatch,
  stopPluginWatch: vi.fn(),
}))

// 网络自动恢复排程（迁移前后动态 import）：不在单测里真扫运行记录，只钉调用根
const mockScheduleNetworkRunResumes = vi.hoisted(() => vi.fn(async () => {}))
const mockStopNetworkRunResumes = vi.hoisted(() => vi.fn())
vi.mock('../../../src/main/pipeline/startup-auto-resume.js', () => ({
  scheduleNetworkRunResumes: mockScheduleNetworkRunResumes,
  stopNetworkRunResumes: mockStopNetworkRunResumes,
}))

vi.mock('../../../src/main/logger.js', () => ({
  reinitFileLogging: mockReinitFileLogging,
  writeLog: mockWriteLog
}))

// 工作空间配置目录监听：settings.ts 迁移成功后动态 import 重挂（失败只留痕），
// 本文件按需编程其拒绝以触达 catch 分支；其余导出保持形状完整
vi.mock('../../../src/main/settings/workspace-config-watch.js', () => ({
  startWorkspaceConfigWatch: vi.fn(async () => {}),
  stopWorkspaceConfigWatch: vi.fn(),
  restartWorkspaceConfigWatch: mockRestartWorkspaceConfigWatch,
}))

vi.mock('../../../src/main/app-config.js', () => ({
  reloadAppConstants: mockReloadAppConstants
}))

// node:fs 部分拦截：迁移目标存在性/目录判定可控，其余委托真实实现
vi.mock('node:fs', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:fs')>()),
  existsSync: mockExistsSync,
  statSync: mockStatSync
}))

// node:fs/promises 部分拦截：GLOBAL_SAVE 的建目录/删文件不落真实磁盘；
// readFile 缺省透传真实实现（CAS 基线用例与 binding:save 磁盘现状桩按需覆写）
const fsReadFileActual = vi.hoisted(() => ({ fn: null as unknown as typeof import('node:fs/promises').readFile }))
vi.mock('node:fs/promises', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:fs/promises')>()
  fsReadFileActual.fn = original.readFile
  mockReadFile.mockImplementation(((...args: unknown[]) =>
    (original.readFile as (...a: unknown[]) => Promise<unknown>)(...args)) as typeof original.readFile)
  return {
    ...original,
    mkdir: mockMkdir,
    rm: mockRm,
    readFile: mockReadFile
  }
})

// Import after mocks
import { registerSettingsIpc } from '../../../src/main/ipc/settings.js'
import { C } from '../../../src/shared/app-config.js'
import { INKMIND_DIR } from '../../../src/shared/protocol.js'
import type { WindowManager } from '../../../src/main/window-manager'

const CH = C().ipcChannels
const ROOT = '/mock/root'
const INKMIND = join(ROOT, INKMIND_DIR)
const INSTRUCTIONS_PATH = join(ROOT, C().paths.workspaceInstructionsFile)
const MCP_PATH = join(ROOT, INKMIND_DIR, C().paths.settingsFile)
const PROMPT_MAX = C().misc.promptMaxLength
// 代理 ID 真源（agents.labels 键派生）：测试数据不硬编码字面量
const WRITER = C().agents.writerId
const GENERAL = C().agents.generalId

// WindowManager 桩：每个用例重建，避免 mock 实现跨用例泄漏
interface WindowManagerStub {
  closeNovelWindow: Mock
  getWebContents: Mock
  getNovelIdByWebContents: Mock
  getListWebContents: Mock
  waitForWindowClosed: Mock
  broadcastRendererConfigChanged: Mock
  broadcastThemeChange: Mock
}
let wm: WindowManagerStub
let listWebContents: { send: Mock }

function getHandler(channel: string) {
  const h = handlers.get(channel)
  if (!h) throw new Error(`Handler not found for channel: ${channel}`)
  return h
}

beforeEach(() => {
  handlers.clear()
  vi.clearAllMocks()
  importGate.running.clear()
  listWebContents = { send: vi.fn() }
  wm = {
    closeNovelWindow: vi.fn(),
    getWebContents: vi.fn(() => null),
    getNovelIdByWebContents: vi.fn(() => null),
    getListWebContents: vi.fn(() => listWebContents),
    waitForWindowClosed: vi.fn(async () => true),
    broadcastRendererConfigChanged: vi.fn(),
    broadcastThemeChange: vi.fn()
  }
  mockGetWorkspaceRoot.mockResolvedValue(ROOT)
  mockGetAppConfigDir.mockReturnValue(join(ROOT, 'cfg'))
  mockSafeStorageHelper.isAvailable.mockReturnValue(true)
  mockReadAppConfigStrict.mockResolvedValue({ workspaceRoot: '/old-root', novels: [], uiPreferences: {} })
  mockMigrateWorkspace.mockResolvedValue(undefined)
  mockWriteAppConfig.mockResolvedValue(undefined)
  mockReadJson.mockResolvedValue(null)
  mockWriteJson.mockResolvedValue(undefined)
  mockReadFile.mockReset()
  mockReadFile.mockImplementation(((...args: unknown[]) => (fsReadFileActual.fn as (...a: unknown[]) => Promise<unknown>)(...args)) as never)
  mockWriteTextAtomically.mockResolvedValue(undefined)
  mockExistsSync.mockReturnValue(false)
  mockStatSync.mockReturnValue({ isDirectory: () => true })
  mockMkdir.mockResolvedValue(undefined)
  mockRm.mockResolvedValue(undefined)
  mockApplyThemeVariant.mockResolvedValue(undefined)
  mockApplyThemePalette.mockResolvedValue(undefined)
  mockGetCurrentThemeVariant.mockReturnValue('light')
  mockGetCurrentThemePalette.mockReturnValue('ink')
  mockReadAgentPresetsFile.mockResolvedValue({ base: 'cb', agents: {} })
  mockWriteAgentPresetsFile.mockResolvedValue(undefined)
  mockResetTemplatesToDefaults.mockResolvedValue([])
  mockReadGlobalInstructions.mockResolvedValue(null)
  mockMcpConfigPath.mockResolvedValue(MCP_PATH)
  mockReadMcpConfigText.mockResolvedValue('{}')
  mockParseMcpConfig.mockReturnValue({})
  mockSaveMcpConfigText.mockResolvedValue({})
  mockExportSettingsArchive.mockResolvedValue({ fileCount: 0 })
  mockImportSettingsArchive.mockResolvedValue({
    fileCount: 0, wroteConstants: false,
    skippedCount: 0, skippedUnsafeCount: 0, skippedExcludedCount: 0
  })
  mockReinitFileLogging.mockResolvedValue(undefined)
  mockReloadAppConstants.mockReturnValue({})
  mockFromWebContents.mockReturnValue(null)
  mockShowSaveDialog.mockResolvedValue({ canceled: true, filePath: '' })
  mockShowOpenDialog.mockResolvedValue({ canceled: true, filePaths: [] })
  mockResolveAppVersion.mockReturnValue('1.0.0')
  registerSettingsIpc(wm as unknown as WindowManager)
})

afterEach(() => {
  vi.restoreAllMocks()
})

/** 迁移目标路径校验放行：存在且为目录 */
function stubMigrationTargetOk() {
  mockExistsSync.mockReturnValue(true)
  mockStatSync.mockReturnValue({ isDirectory: () => true })
}

describe('settings:binding:save', () => {
  const modelsFile = { providers: [{ id: 'p1', models: [{ id: 'm1' }, { id: 'm2' }] }] }

  /** readJson 按路径分流 models.json → 模型全集；mockReadFile 提供 model-bindings.json 磁盘现状（严格读） */
  function stubBindingReads(current: unknown) {
    mockReadJson.mockImplementation(async (path: string) =>
      path.endsWith(C().paths.modelsFile) ? modelsFile : current)
    mockReadFile.mockImplementation(async (filePath: unknown) => {
      if (String(filePath).replace(/\\/g, '/').endsWith(C().paths.modelBindingsFile)) {
        if (current === null || current === undefined) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
        return JSON.stringify(current)
      }
      return (fsReadFileActual.fn as (p: unknown) => Promise<unknown>)(filePath)
    })
  }

  it('白名单重建落盘：非字符串 modelId 归 null，变体仅在自选模型时保留（未自选即清悬空偏好）', async () => {
    stubBindingReads(null)
    const result = await getHandler(CH.SETTINGS_BINDING_SAVE)({}, {
      defaultModelId: 'p1:m1',
      defaultThinkingLevel: 'off',
      bindings: [
        { agentId: WRITER, modelId: null, thinkingLevel: 'off', 多余字段: 'drop' },
        { agentId: GENERAL, modelId: 'p1:m1', thinkingLevel: 'auto' }
      ]
    })
    expect(result).toEqual({ success: true })
    expect(mockWriteJson).toHaveBeenCalledWith(join(ROOT, INKMIND_DIR, C().paths.modelBindingsFile), {
      defaultModelId: 'p1:m1',
      defaultThinkingLevel: 'off',
      bindings: [
        { agentId: WRITER, modelId: null },
        { agentId: GENERAL, modelId: 'p1:m1' }
      ]
    })
    expect(wm.broadcastRendererConfigChanged).toHaveBeenCalledWith({ kind: 'modelBindings' })
  })

  it('批次内重复 agentId 显式拒绝（读取侧 Map 会静默取最后一行）', async () => {
    stubBindingReads(null)
    await expect(getHandler(CH.SETTINGS_BINDING_SAVE)({}, {
      bindings: [
        { agentId: WRITER, modelId: 'p1:m1' },
        { agentId: WRITER, modelId: 'p1:m2' }
      ]
    })).rejects.toThrow('代理模型绑定存在重复条目')
    expect(mockWriteJson).not.toHaveBeenCalled()
  })

  it('非法绑定行拒绝：null 行、未知代理、modelId 不在模型全集', async () => {
    stubBindingReads(null)
    const handler = getHandler(CH.SETTINGS_BINDING_SAVE)
    await expect(handler({}, { bindings: [null] })).rejects.toThrow('代理模型绑定无效')
    await expect(handler({}, { bindings: [{ agentId: 'hacker', modelId: null }] })).rejects.toThrow('代理模型绑定无效')
    await expect(handler({}, { bindings: [{ agentId: WRITER, modelId: 'p1:nope' }] })).rejects.toThrow('代理模型绑定无效')
    expect(mockWriteJson).not.toHaveBeenCalled()
  })

  it('入参缺省 defaultModelId 键时保留磁盘旧值（渲染端未触碰默认模型不得清空）', async () => {
    stubBindingReads({ defaultModelId: 'p1:m1', bindings: [] })
    await getHandler(CH.SETTINGS_BINDING_SAVE)({}, { bindings: [] })
    expect(mockWriteJson).toHaveBeenCalledWith(expect.any(String), {
      defaultModelId: 'p1:m1',
      bindings: []
    })
  })

  it('入参显式 defaultModelId: null 时清除默认模型落盘', async () => {
    stubBindingReads({ defaultModelId: 'p1:m1', bindings: [] })
    await getHandler(CH.SETTINGS_BINDING_SAVE)({}, { defaultModelId: null, bindings: [] })
    expect(mockWriteJson).toHaveBeenCalledWith(expect.any(String), {
      defaultModelId: null,
      bindings: []
    })
  })

  it('磁盘与入参均无默认模型时落盘 null（合法 JSON null 兜底）', async () => {
    stubBindingReads({})
    await getHandler(CH.SETTINGS_BINDING_SAVE)({}, { bindings: [] })
    expect(mockWriteJson).toHaveBeenCalledWith(expect.any(String), {
      defaultModelId: null,
      bindings: []
    })
  })

  it('defaultModelId 不在模型全集时拒绝保存', async () => {
    stubBindingReads(null)
    await expect(getHandler(CH.SETTINGS_BINDING_SAVE)({}, { defaultModelId: 'p1:nope', bindings: [] }))
      .rejects.toThrow('默认模型不存在')
    expect(mockWriteJson).not.toHaveBeenCalled()
  })
})

describe('settings:workspace:migrate', () => {
  const TARGET = '/target-dir'

  it('导入/流水线在途时拒绝迁移（与恢复出厂同源忙判定，不动任何常驻服务）', async () => {
    stubMigrationTargetOk()
    mockReadAppConfigStrict.mockResolvedValue({ workspaceRoot: '/old-root', novels: [{ id: 'n1' }], uiPreferences: {} })
    importGate.running.add('n1')
    await expect(getHandler(CH.SETTINGS_WORKSPACE_MIGRATE)({}, { toPath: TARGET }))
      .rejects.toThrow('正在进行')
    expect(mockMigrateWorkspace).not.toHaveBeenCalled()
    expect(mockReleaseDshRuntime).not.toHaveBeenCalled()
  })

  it('目标目录不存在时拒绝迁移', async () => {
    await expect(getHandler(CH.SETTINGS_WORKSPACE_MIGRATE)({}, { toPath: TARGET }))
      .rejects.toThrow('工作空间迁移目标目录不存在')
    expect(mockMigrateWorkspace).not.toHaveBeenCalled()
  })

  it('目标是文件而非目录时拒绝迁移', async () => {
    mockExistsSync.mockReturnValue(true)
    mockStatSync.mockReturnValue({ isDirectory: () => false })
    await expect(getHandler(CH.SETTINGS_WORKSPACE_MIGRATE)({}, { toPath: TARGET }))
      .rejects.toThrow('工作空间迁移目标必须是目录')
  })

  it('statSync 抛错时按「非目录」同口径拒绝', async () => {
    mockExistsSync.mockReturnValue(true)
    mockStatSync.mockImplementation(() => { throw new Error('EPERM') })
    await expect(getHandler(CH.SETTINGS_WORKSPACE_MIGRATE)({}, { toPath: TARGET }))
      .rejects.toThrow('工作空间迁移目标必须是目录')
  })

  it('迁移进行中重入被拒；首次完成后互斥标志复位可再次迁移', async () => {
    stubMigrationTargetOk()
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    mockReadAppConfigStrict.mockImplementation(async () => {
      await gate
      return { workspaceRoot: '/old-root', novels: [], uiPreferences: {} }
    })
    const handler = getHandler(CH.SETTINGS_WORKSPACE_MIGRATE)
    // 首次调用不 await：停在严格读取处，workspaceMigrating 已置位
    const first = handler({}, { toPath: TARGET })
    await expect(handler({}, { toPath: TARGET })).rejects.toThrow('工作空间迁移进行中，请稍候')
    release()
    await expect(first).resolves.toEqual({ success: true })
    // finally 已复位：第三次迁移正常执行
    await expect(handler({}, { toPath: TARGET })).resolves.toEqual({ success: true })
    expect(mockMigrateWorkspace).toHaveBeenCalledTimes(2)
  })

  it('迁移本体抛错：配置/插件监听重挂回旧根，重挂失败也只留痕', async () => {
    stubMigrationTargetOk()
    mockReadAppConfigStrict.mockResolvedValue({ workspaceRoot: '/old-root', novels: [], uiPreferences: {} })
    mockMigrateWorkspace.mockRejectedValueOnce(new Error('搬迁失败'))
    mockRestartWorkspaceConfigWatch.mockRejectedValueOnce(new Error('重挂失败'))
    mockScheduleNetworkRunResumes.mockRejectedValueOnce(new Error('重排失败'))
    await expect(getHandler(CH.SETTINGS_WORKSPACE_MIGRATE)({}, { toPath: TARGET })).rejects.toThrow('搬迁失败')
    await vi.waitFor(() => {
      expect(mockRestartWorkspaceConfigWatch).toHaveBeenCalled()
      expect(mockStartPluginWatch).toHaveBeenCalled()
      expect(mockScheduleNetworkRunResumes).toHaveBeenCalledWith(expect.objectContaining({ workspaceRoot: '/old-root' }))
      expect(mockWriteLog).toHaveBeenCalledWith('warn', 'settings', expect.stringContaining('迁移失败后网络自动恢复重排失败'))
    })
  })

  it('存活小说窗口串行关闭后迁移成功：重载常量/日志并向列表窗口与发起窗口推送', async () => {
    stubMigrationTargetOk()
    mockReadAppConfigStrict.mockResolvedValue({ workspaceRoot: '/old-root', novels: [{ id: 'n1' }], uiPreferences: {} })
    const webContents = { isDestroyed: vi.fn(() => false) }
    wm.getWebContents.mockImplementation((id: string) => (id === 'n1' ? webContents : null))
    wm.getNovelIdByWebContents.mockImplementation((contents: unknown) => (contents === webContents ? 'n1' : null))
    const win = {
      // 第一次判定（进入关窗循环）存活；close 后第二次判定（复查）已销毁
      isDestroyed: vi.fn().mockReturnValueOnce(false).mockReturnValueOnce(true),
      close: vi.fn()
    }
    mockFromWebContents.mockReturnValue(win)
    const sender = { isDestroyed: vi.fn(() => false), send: vi.fn() }
    mockScheduleNetworkRunResumes.mockRejectedValueOnce(new Error('重排失败'))

    const result = await getHandler(CH.SETTINGS_WORKSPACE_MIGRATE)({ sender }, { toPath: TARGET })

    expect(result).toEqual({ success: true })
    await vi.waitFor(() => {
      expect(mockScheduleNetworkRunResumes).toHaveBeenCalledWith(expect.objectContaining({ workspaceRoot: TARGET }))
      expect(mockWriteLog).toHaveBeenCalledWith('warn', 'settings', expect.stringContaining('网络自动恢复迁移重排失败'))
    })
    expect(wm.waitForWindowClosed).toHaveBeenCalledWith(win, C().misc.migrationWindowCloseTimeoutMs)
    expect(win.close).toHaveBeenCalledTimes(1)
    expect(mockMigrateWorkspace).toHaveBeenCalledWith('/old-root', TARGET)
    expect(mockReloadAppConstants).toHaveBeenCalledTimes(1)
    expect(mockReinitFileLogging).toHaveBeenCalledTimes(1)
    // 工作空间级运行时随根切换释放，避免旧根上下文继续存活。
    expect(mockReleaseDshRuntime).toHaveBeenCalledTimes(1)
    expect(listWebContents.send).toHaveBeenCalledWith(CH.SETTINGS_WORKSPACE_CHANGED)
    expect(sender.send).toHaveBeenCalledWith(CH.SETTINGS_WORKSPACE_CHANGED)
  })

  it('迁移后运行时释放失败只留痕，不回滚已成功的迁移', async () => {
    stubMigrationTargetOk()
    mockReadAppConfigStrict.mockResolvedValue({ workspaceRoot: '/old-root', novels: [], uiPreferences: {} })
    mockReleaseDshRuntime.mockRejectedValueOnce(new Error('释放失败'))

    await expect(getHandler(CH.SETTINGS_WORKSPACE_MIGRATE)({}, { toPath: TARGET })).resolves.toEqual({ success: true })
    await vi.waitFor(() => {
      expect(mockWriteLog).toHaveBeenCalledWith('warn', 'settings', expect.stringContaining('运行时释放失败'))
    })
  })

  it('窗口关闭后仍存活（渲染层未保存确认挂起）时中止迁移，且互斥标志复位', async () => {
    stubMigrationTargetOk()
    mockReadAppConfigStrict.mockResolvedValue({ workspaceRoot: '/old-root', novels: [{ id: 'n1' }], uiPreferences: {} })
    wm.getWebContents.mockReturnValue({ isDestroyed: vi.fn(() => false) })
    wm.getNovelIdByWebContents.mockReturnValue('n1')
    const win = { isDestroyed: vi.fn(() => false), close: vi.fn() }
    mockFromWebContents.mockReturnValue(win)

    await expect(getHandler(CH.SETTINGS_WORKSPACE_MIGRATE)({}, { toPath: TARGET }))
      .rejects.toThrow('小说窗口未能关闭')
    expect(mockMigrateWorkspace).not.toHaveBeenCalled()

    // finally 复位互斥标志：随后的迁移（无窗口场景）可正常执行
    mockReadAppConfigStrict.mockResolvedValue({ workspaceRoot: '/old-root', novels: [], uiPreferences: {} })
    await expect(getHandler(CH.SETTINGS_WORKSPACE_MIGRATE)({}, { toPath: TARGET }))
      .resolves.toEqual({ success: true })
  })

  it('webContents 缺失或已销毁时兜底走统一关闭路径', async () => {
    stubMigrationTargetOk()
    mockReadAppConfigStrict.mockResolvedValue({ workspaceRoot: '/old-root', novels: [{ id: 'n1' }, { id: 'n2' }], uiPreferences: {} })
    wm.getWebContents.mockImplementation((id: string) => (id === 'n1' ? null : { isDestroyed: vi.fn(() => true) }))

    await expect(getHandler(CH.SETTINGS_WORKSPACE_MIGRATE)({}, { toPath: TARGET })).resolves.toEqual({ success: true })
    expect(wm.closeNovelWindow.mock.calls).toEqual([['n1'], ['n2']])
    expect(mockFromWebContents).not.toHaveBeenCalled()
  })

  it('fromWebContents 返回 null 或窗口已销毁时同样兜底关闭', async () => {
    stubMigrationTargetOk()
    mockReadAppConfigStrict.mockResolvedValue({ workspaceRoot: '/old-root', novels: [{ id: 'n1' }, { id: 'n2' }], uiPreferences: {} })
    const alive1 = { isDestroyed: vi.fn(() => false) }
    const alive2 = { isDestroyed: vi.fn(() => false) }
    wm.getWebContents.mockImplementation((id: string) => (id === 'n1' ? alive1 : alive2))
    mockFromWebContents.mockImplementation((wc: unknown) =>
      wc === alive1 ? null : { isDestroyed: vi.fn(() => true), close: vi.fn() })

    await expect(getHandler(CH.SETTINGS_WORKSPACE_MIGRATE)({}, { toPath: TARGET })).resolves.toEqual({ success: true })
    expect(wm.closeNovelWindow.mock.calls).toEqual([['n1'], ['n2']])
    expect(mockMigrateWorkspace).toHaveBeenCalledWith('/old-root', TARGET)
  })

  it('列表窗口不存在且发起窗口缺失时跳过全部推送但迁移成功', async () => {
    stubMigrationTargetOk()
    wm.getListWebContents.mockReturnValue(null)

    await expect(getHandler(CH.SETTINGS_WORKSPACE_MIGRATE)({}, { toPath: TARGET })).resolves.toEqual({ success: true })
    expect(listWebContents.send).not.toHaveBeenCalled()
    expect(mockMigrateWorkspace).toHaveBeenCalledTimes(1)
  })

  it('发起窗口即列表窗口时不重复推送', async () => {
    stubMigrationTargetOk()
    const shared = { isDestroyed: vi.fn(() => false), send: vi.fn() }
    wm.getListWebContents.mockReturnValue(shared)

    await getHandler(CH.SETTINGS_WORKSPACE_MIGRATE)({ sender: shared }, { toPath: TARGET })
    expect(shared.send).toHaveBeenCalledTimes(1)
    expect(shared.send).toHaveBeenCalledWith(CH.SETTINGS_WORKSPACE_CHANGED)
  })

  it('发起窗口已销毁时仅向列表窗口推送', async () => {
    stubMigrationTargetOk()
    const sender = { isDestroyed: vi.fn(() => true), send: vi.fn() }

    await getHandler(CH.SETTINGS_WORKSPACE_MIGRATE)({ sender }, { toPath: TARGET })
    expect(listWebContents.send).toHaveBeenCalledWith(CH.SETTINGS_WORKSPACE_CHANGED)
    expect(sender.send).not.toHaveBeenCalled()
  })

  it('配置目录监听重挂失败只留痕：迁移本身照常成功', async () => {
    stubMigrationTargetOk()
    mockReadAppConfigStrict.mockResolvedValue({ workspaceRoot: '/old-root', novels: [], uiPreferences: {} })
    mockRestartWorkspaceConfigWatch.mockImplementationOnce(() => { throw new Error('重挂失败') })

    await expect(getHandler(CH.SETTINGS_WORKSPACE_MIGRATE)({}, { toPath: TARGET })).resolves.toEqual({ success: true })
    // 动态 import → then 回调抛错 → catch 留痕；失败不回滚用户裁决的工作空间
    await vi.waitFor(() => {
      expect(mockWriteLog).toHaveBeenCalledWith('warn', 'settings', expect.stringContaining('配置目录监听迁移重挂失败'))
    })
  })

  it('插件目录监听迁移重挂失败只留痕：迁移本身照常成功', async () => {
    stubMigrationTargetOk()
    mockReadAppConfigStrict.mockResolvedValue({ workspaceRoot: '/old-root', novels: [], uiPreferences: {} })
    mockStartPluginWatch.mockImplementationOnce(() => { throw new Error('插件监听失败') })

    await expect(getHandler(CH.SETTINGS_WORKSPACE_MIGRATE)({}, { toPath: TARGET })).resolves.toEqual({ success: true })
    await vi.waitFor(() => {
      expect(mockWriteLog).toHaveBeenCalledWith('warn', 'settings', expect.stringContaining('插件目录监听迁移重挂失败'))
    })
  })
})

describe('迁移目标的 IPC 协议常量保护已移除', () => {
  const TARGET = '/target-dir'

  // 迁移目标的 constants.json 覆盖层不再参与启动期协议标识核验：
  // ipcChannels 已在 app-config 的 LOADER_PROTECTED_PATHS 逐键禁覆盖（覆盖即回退内置并留痕），
  // 迁移侧再核一遍既无新增防护，又会把「出厂新增频道、旧工作空间快照缺该项」的正常升级路径
  // 误判成篡改并硬拦迁移（旧快照缺键 → 逐键比对失配 → 拒绝），用户表现为无法重新选回旧工作空间。
  it('覆盖层缺失/损坏/改写 ipcChannels 均不阻断迁移（协议标识归装载器兜底）', async () => {
    mockExistsSync.mockReturnValue(true)
    mockStatSync.mockReturnValue({ isDirectory: () => true })
    for (let i = 0; i < 3; i++) {
      await expect(getHandler(CH.SETTINGS_WORKSPACE_MIGRATE)({}, { toPath: TARGET })).resolves.toEqual({ success: true })
    }
    expect(mockMigrateWorkspace).toHaveBeenCalledTimes(3)
  })
})

describe('settings:theme:set / get', () => {
  it('非法主题取值拒绝', async () => {
    await expect(getHandler(CH.SETTINGS_THEME_SET)({}, { variant: 'blue' })).rejects.toThrow('主题取值无效')
    expect(mockApplyThemeVariant).not.toHaveBeenCalled()
  })

  it('非法配色取值拒绝（清单真源 = constants theme.palettes）', async () => {
    await expect(getHandler(CH.SETTINGS_THEME_SET)({}, { variant: 'light', palette: 'sepia' }))
      .rejects.toThrow('配色取值无效')
    expect(mockApplyThemeVariant).not.toHaveBeenCalled()
    expect(mockApplyThemePalette).not.toHaveBeenCalled()
  })

  it('dark 主题持久化并向其余窗口广播（携带发起窗口用于去重；两轴同载荷）', async () => {
    const sender = { id: 7 }
    const result = await getHandler(CH.SETTINGS_THEME_SET)({ sender }, { variant: 'dark' })
    expect(result).toEqual({ success: true })
    expect(mockApplyThemeVariant).toHaveBeenCalledWith('dark')
    // 未带 palette 时不改配色轴，但广播载荷仍带主进程当前配色（接收窗口按整包覆盖本地两轴）
    expect(mockApplyThemePalette).not.toHaveBeenCalled()
    expect(wm.broadcastThemeChange).toHaveBeenCalledWith({ variant: 'dark', palette: 'ink' }, sender)
  })

  it('落库配色合法时同时应用配色轴', async () => {
    await expect(getHandler(CH.SETTINGS_THEME_SET)({}, { variant: 'light', palette: 'teal' }))
      .resolves.toEqual({ success: true })
    expect(mockApplyThemePalette).toHaveBeenCalledWith('teal')
  })

  it('light 主题同样合法', async () => {
    await expect(getHandler(CH.SETTINGS_THEME_SET)({}, { variant: 'light' })).resolves.toEqual({ success: true })
    expect(mockApplyThemeVariant).toHaveBeenCalledWith('light')
  })

  it('读取当前主题返回主进程内存态权威值（两轴）', async () => {
    mockGetCurrentThemeVariant.mockReturnValue('dark')
    mockGetCurrentThemePalette.mockReturnValue('teal')
    await expect(getHandler(CH.SETTINGS_THEME_GET)()).resolves.toEqual({ variant: 'dark', palette: 'teal' })
  })
})

describe('settings:agent-presets:get', () => {
  it('全量返回 agent-presets.yml 的 base/agents（含 general）与长度上限', async () => {
    const persona = { prefix: '身份', suffix: '补充', complete: true, includeRuntimeContext: false }
    mockReadAgentPresetsFile.mockResolvedValue({ base: 'b', agents: { [GENERAL]: persona } })
    const result = await getHandler(CH.SETTINGS_AGENT_PRESETS_GET)()
    expect(result).toEqual({
      base: 'b',
      agents: { [GENERAL]: persona },
      promptMaxLength: PROMPT_MAX
    })
    expect(mockReadAgentPresetsFile).toHaveBeenCalledWith(INKMIND)
  })

  it('工作空间文件缺失时回退出厂默认照常下发长度上限', async () => {
    mockReadAgentPresetsFile.mockResolvedValue({ base: 'cb', agents: {} })
    const result = await getHandler(CH.SETTINGS_AGENT_PRESETS_GET)()
    expect(result.promptMaxLength).toBe(PROMPT_MAX)
    expect(result.agents).toEqual({})
  })
})

describe('settings:agent-presets:save', () => {
  it('基础提示词空白或非字符串拒绝，且不落盘', async () => {
    const handler = getHandler(CH.SETTINGS_AGENT_PRESETS_SAVE)
    await expect(handler({}, { base: '   ' })).rejects.toThrow('全局基础提示词不能为空')
    await expect(handler({}, { base: 123 })).rejects.toThrow('全局基础提示词不能为空')
    expect(mockWriteAgentPresetsFile).not.toHaveBeenCalled()
  })

  it('基础提示词超长拒绝（上限取常量真源）', async () => {
    await expect(getHandler(CH.SETTINGS_AGENT_PRESETS_SAVE)({}, { base: 'x'.repeat(PROMPT_MAX + 1) }))
      .rejects.toThrow('全局基础提示词超出长度上限')
    expect(mockWriteAgentPresetsFile).not.toHaveBeenCalled()
  })

  it('agents 非对象（null/字符串/数组）一律拒绝', async () => {
    const handler = getHandler(CH.SETTINGS_AGENT_PRESETS_SAVE)
    await expect(handler({}, { agents: null })).rejects.toThrow('代理 persona 必须为对象')
    await expect(handler({}, { agents: 'x' })).rejects.toThrow('代理 persona 必须为对象')
    await expect(handler({}, { agents: [] })).rejects.toThrow('代理 persona 必须为对象')
    expect(mockWriteAgentPresetsFile).not.toHaveBeenCalled()
  })

  it('未知代理拒绝（键面为内置 AgentId，general 在列）', async () => {
    await expect(getHandler(CH.SETTINGS_AGENT_PRESETS_SAVE)({}, { agents: { hacker: {} } }))
      .rejects.toThrow('未知代理：hacker')
    expect(mockWriteAgentPresetsFile).not.toHaveBeenCalled()
  })

  it('persona 条目非对象 / 字段类型错各自点名拒绝', async () => {
    const handler = getHandler(CH.SETTINGS_AGENT_PRESETS_SAVE)
    await expect(handler({}, { agents: { [WRITER]: 123 } })).rejects.toThrow(`代理 persona 必须为对象：${WRITER}`)
    await expect(handler({}, { agents: { [WRITER]: { prefix: 42 } } }))
      .rejects.toThrow(`代理 persona.prefix 必须为字符串：${WRITER}`)
    await expect(handler({}, { agents: { [WRITER]: { complete: 'yes' } } }))
      .rejects.toThrow(`代理 persona.complete 必须为布尔：${WRITER}`)
    expect(mockWriteAgentPresetsFile).not.toHaveBeenCalled()
  })

  it('persona 段超长时点名拒绝（身份段/收尾段各自上限）', async () => {
    const handler = getHandler(CH.SETTINGS_AGENT_PRESETS_SAVE)
    await expect(handler({}, { agents: { [WRITER]: { prefix: 'x'.repeat(PROMPT_MAX + 1) } } }))
      .rejects.toThrow(`代理身份段超出长度上限：${WRITER}`)
    await expect(handler({}, { agents: { [WRITER]: { suffix: 'x'.repeat(PROMPT_MAX + 1) } } }))
      .rejects.toThrow(`代理收尾段超出长度上限：${WRITER}`)
    expect(mockWriteAgentPresetsFile).not.toHaveBeenCalled()
  })

  it('缺省字段按官方缺省值归一：仅给 prefix 也落全字段', async () => {
    const result = await getHandler(CH.SETTINGS_AGENT_PRESETS_SAVE)({}, { agents: { [WRITER]: { prefix: '新人设' } } })
    expect(result).toEqual({ success: true })
    expect(mockWriteAgentPresetsFile).toHaveBeenCalledWith(INKMIND, {
      base: 'cb',
      agents: { [WRITER]: { prefix: '新人设', suffix: '', complete: false, includeRuntimeContext: true } }
    })
  })

  it('仅保存 base 时保留现有 agents（合并写不丢另一半）', async () => {
    const persona = { prefix: 'wp', suffix: '', complete: false, includeRuntimeContext: true }
    mockReadAgentPresetsFile.mockResolvedValue({ base: 'cb', agents: { [WRITER]: persona } })
    await getHandler(CH.SETTINGS_AGENT_PRESETS_SAVE)({}, { base: 'nb' })
    expect(mockWriteAgentPresetsFile).toHaveBeenCalledWith(INKMIND, { base: 'nb', agents: { [WRITER]: persona } })
  })

  it('组合保存：base 与 agents（含 general，两个开关透传）一次全量落盘', async () => {
    const result = await getHandler(CH.SETTINGS_AGENT_PRESETS_SAVE)({}, {
      base: 'nb',
      agents: {
        [GENERAL]: { prefix: 'go', suffix: 'gs', complete: true, includeRuntimeContext: false },
        [WRITER]: { prefix: 'wp' }
      }
    })
    expect(result).toEqual({ success: true })
    expect(mockWriteAgentPresetsFile).toHaveBeenCalledWith(INKMIND, {
      base: 'nb',
      agents: {
        [GENERAL]: { prefix: 'go', suffix: 'gs', complete: true, includeRuntimeContext: false },
        [WRITER]: { prefix: 'wp', suffix: '', complete: false, includeRuntimeContext: true }
      }
    })
  })

  it('未携带任何字段：空保存直接返回成功且不触碰代理配置文件', async () => {
    const result = await getHandler(CH.SETTINGS_AGENT_PRESETS_SAVE)({}, {})
    expect(result).toEqual({ success: true })
    expect(mockReadAgentPresetsFile).not.toHaveBeenCalled()
    expect(mockWriteAgentPresetsFile).not.toHaveBeenCalled()
  })
})

describe('settings:template:reset-defaults', () => {
  it('以内置模板全量重建并返回出厂列表', async () => {
    const tpl = { id: 'tpl-1', name: '出厂模板' }
    mockResetTemplatesToDefaults.mockResolvedValue([tpl])
    const result = await getHandler(CH.SETTINGS_TEMPLATE_DEFAULTS_RESET)()
    expect(result).toEqual({ success: true, templates: [tpl] })
    expect(mockResetTemplatesToDefaults).toHaveBeenCalledWith(INKMIND)
  })
})

describe('settings:template:merge-factory', () => {
  it('增量补齐出厂模板：回报新增条目与补齐后的完整清单', async () => {
    const added = { id: 'tpl-new', name: '新增出厂模板' }
    mockMergeFactoryTemplates.mockResolvedValue([added])
    mockListAllTemplates.mockResolvedValue([{ id: 'tpl-1', name: '原有模板' }, added])
    const result = await getHandler(CH.SETTINGS_TEMPLATE_FACTORY_MERGE)()
    expect(result).toEqual({
      success: true,
      templates: [{ id: 'tpl-1', name: '原有模板' }, added],
      added: ['tpl-new']
    })
    expect(mockMergeFactoryTemplates).toHaveBeenCalledWith(INKMIND)
  })
})

describe('settings:global:get', () => {
  it('指令文件缺失时归一空串，并返回双路径', async () => {
    mockReadMcpConfigText.mockResolvedValue('{"servers":{}}')
    const result = await getHandler(CH.SETTINGS_GLOBAL_GET)()
    expect(result).toEqual({
      instructions: '',
      mcp: '{"servers":{}}',
      instructionsPath: INSTRUCTIONS_PATH,
      mcpPath: MCP_PATH
    })
  })

  it('指令存在时原样返回', async () => {
    mockReadGlobalInstructions.mockResolvedValue('text')
    const result = await getHandler(CH.SETTINGS_GLOBAL_GET)()
    expect(result.instructions).toBe('text')
  })
})

describe('settings:global:save', () => {
  it('无任何可保存字段时拒绝，且不触发建目录', async () => {
    const handler = getHandler(CH.SETTINGS_GLOBAL_SAVE)
    await expect(handler({}, {})).rejects.toThrow('无保存内容')
    await expect(handler({}, { instructions: 123 })).rejects.toThrow('无保存内容')
    expect(mockMkdir).not.toHaveBeenCalled()
    expect(mockWriteTextAtomically).not.toHaveBeenCalled()
  })

  it('指令 trim 后原子落盘（保留用户格式仅去首尾空白）', async () => {
    const result = await getHandler(CH.SETTINGS_GLOBAL_SAVE)({}, { instructions: '  hi  ' })
    expect(result).toEqual({ success: true })
    expect(mockMkdir).toHaveBeenCalledWith(INKMIND, { recursive: true })
    expect(mockWriteTextAtomically).toHaveBeenCalledWith(INSTRUCTIONS_PATH, 'hi\n')
    expect(mockRm).not.toHaveBeenCalled()
  })

  it('CAS 基线一致：锁内比较通过后照常落盘', async () => {
    mockReadFile.mockResolvedValueOnce('装载时的磁盘原文')
    const result = await getHandler(CH.SETTINGS_GLOBAL_SAVE)({}, { instructions: '新内容', expectedInstructions: '装载时的磁盘原文' })
    expect(result).toEqual({ success: true })
    expect(mockWriteTextAtomically).toHaveBeenCalledWith(INSTRUCTIONS_PATH, '新内容\n')
  })

  it('CAS 基线不一致（保存期间文件已被模型改写）拒绝落盘并给冲突文案', async () => {
    mockReadFile.mockResolvedValueOnce('模型刚写下的版本')
    await expect(getHandler(CH.SETTINGS_GLOBAL_SAVE)({}, { instructions: '新内容', expectedInstructions: '装载时的磁盘原文' }))
      .rejects.toThrow(C().uiMessages.writeConflictDetected)
    expect(mockWriteTextAtomically).not.toHaveBeenCalled()
  })

  it('CAS 基线指向的文件已被删除（读回 null）同样拒绝落盘', async () => {
    mockReadFile.mockRejectedValueOnce(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }))
    await expect(getHandler(CH.SETTINGS_GLOBAL_SAVE)({}, { instructions: '新内容', expectedInstructions: '装载时的磁盘原文' }))
      .rejects.toThrow(C().uiMessages.writeConflictDetected)
    expect(mockWriteTextAtomically).not.toHaveBeenCalled()
  })

  it('CAS 基线读盘的非 ENOENT 故障原样上抛（fail-closed：读不到就不写）', async () => {
    mockReadFile.mockRejectedValueOnce(Object.assign(new Error('EACCES'), { code: 'EACCES' }))
    await expect(getHandler(CH.SETTINGS_GLOBAL_SAVE)({}, { instructions: '新内容', expectedInstructions: '装载时的磁盘原文' }))
      .rejects.toThrow('EACCES')
    expect(mockWriteTextAtomically).not.toHaveBeenCalled()
  })

  it('空基线（装载时文件缺失/为空）不做比较：初始指令保存不被并发新建误伤', async () => {
    const result = await getHandler(CH.SETTINGS_GLOBAL_SAVE)({}, { instructions: '  初始指令  ', expectedInstructions: '' })
    expect(result).toEqual({ success: true })
    expect(mockWriteTextAtomically).toHaveBeenCalledWith(INSTRUCTIONS_PATH, '初始指令\n')
  })

  it('指令为纯空白时删除文件而非落盘空文件', async () => {
    await expect(getHandler(CH.SETTINGS_GLOBAL_SAVE)({}, { instructions: '   ' })).resolves.toEqual({ success: true })
    expect(mockRm).toHaveBeenCalledWith(INSTRUCTIONS_PATH, { force: true })
    expect(mockWriteTextAtomically).not.toHaveBeenCalled()
  })

  it('清空指令同样执行 CAS 基线：并发写入后拒绝删除，基线一致才删除', async () => {
    mockReadFile.mockResolvedValueOnce('模型并发写入的新版本')
    await expect(getHandler(CH.SETTINGS_GLOBAL_SAVE)({}, { instructions: '   ', expectedInstructions: '装载时的旧版本' }))
      .rejects.toThrow(C().uiMessages.writeConflictDetected)
    expect(mockRm).not.toHaveBeenCalled()
    mockReadFile.mockResolvedValueOnce('装载时的旧版本')
    await expect(getHandler(CH.SETTINGS_GLOBAL_SAVE)({}, { instructions: '', expectedInstructions: '装载时的旧版本' }))
      .resolves.toEqual({ success: true })
    expect(mockRm).toHaveBeenCalledWith(INSTRUCTIONS_PATH, { force: true })
  })

  it('指令超过注入上限时拒绝保存（不制造「保存成功但整份指令被丢弃」）', async () => {
    const overLimit = '字'.repeat(Math.ceil(C().agentInstructions.maxBytes / 3) + 1)
    await expect(getHandler(CH.SETTINGS_GLOBAL_SAVE)({}, { instructions: overLimit }))
      .rejects.toThrow(/超过注入上限/)
    expect(mockWriteTextAtomically).not.toHaveBeenCalled()
  })

  it('mcp 非法 JSON 时拒绝且校验先于任何落盘', async () => {
    await expect(getHandler(CH.SETTINGS_GLOBAL_SAVE)({}, { instructions: 'x', mcp: 'not json' }))
      .rejects.toThrow(/MCP 配置不是合法 JSON/)
    expect(mockMkdir).not.toHaveBeenCalled()
    expect(mockWriteTextAtomically).not.toHaveBeenCalled()
    expect(mockSaveMcpConfigText).not.toHaveBeenCalled()
  })

  it('JSON.parse 抛非 Error 值时错误消息回退「解析失败」', async () => {
    vi.spyOn(JSON, 'parse').mockImplementationOnce(() => { throw '字符串故障' })
    await expect(getHandler(CH.SETTINGS_GLOBAL_SAVE)({}, { mcp: 'whatever' }))
      .rejects.toThrow('MCP 配置不是合法 JSON：解析失败')
  })

  it('mcp 顶层非对象（null/标量/数组）一律拒绝', async () => {
    const handler = getHandler(CH.SETTINGS_GLOBAL_SAVE)
    for (const raw of ['null', '123', '[]']) {
      await expect(handler({}, { mcp: raw })).rejects.toThrow('MCP 配置必须是 JSON 对象')
    }
    expect(mockWriteTextAtomically).not.toHaveBeenCalled()
  })

  it('mcp 缺少 servers 字段时拒绝', async () => {
    await expect(getHandler(CH.SETTINGS_GLOBAL_SAVE)({}, { mcp: '{}' }))
      .rejects.toThrow('MCP 配置缺少 servers 字段')
  })

  it('servers 非对象（null/标量/数组）时拒绝', async () => {
    const handler = getHandler(CH.SETTINGS_GLOBAL_SAVE)
    for (const raw of ['{"servers":null}', '{"servers":1}', '{"servers":[]}']) {
      await expect(handler({}, { mcp: raw })).rejects.toThrow('MCP 配置 servers 必须是对象')
    }
    expect(mockWriteTextAtomically).not.toHaveBeenCalled()
  })

  it('被 parseMcpConfig 剔除的条目点名拒绝落盘（stdio 型须含非空 command）', async () => {
    mockParseMcpConfig.mockReturnValue({ a: { command: 'x' } })
    await expect(getHandler(CH.SETTINGS_GLOBAL_SAVE)({}, { mcp: '{"servers":{"a":{"command":"x"},"b":1}}' }))
      .rejects.toThrow('MCP 服务器 b 配置无效：stdio 型须含非空 command 字段，streamable-http 型须含 http(s) url 字段')
    expect(mockSaveMcpConfigText).not.toHaveBeenCalled()
  })

  it('disabled 非布尔（字符串 "true"）的条目被剔除并点名拒绝落盘（启停语义不得静默翻转）', async () => {
    // 解析器口径：disabled 显式存在时必须是布尔，否则整条剔除（不静默按启用处理）
    mockParseMcpConfig.mockReturnValue({ a: { command: 'x' } })
    await expect(getHandler(CH.SETTINGS_GLOBAL_SAVE)({}, { mcp: '{"servers":{"a":{"command":"x"},"b":{"command":"y","disabled":"true"}}}' }))
      .rejects.toThrow('MCP 服务器 b 配置无效：stdio 型须含非空 command 字段，streamable-http 型须含 http(s) url 字段，disabled 须为布尔')
    expect(mockSaveMcpConfigText).not.toHaveBeenCalled()
  })

  it('原型链键名（toString）不误判为已接受条目（Object.hasOwn 判定）', async () => {
    mockParseMcpConfig.mockReturnValue({ a: { command: 'x' } })
    await expect(getHandler(CH.SETTINGS_GLOBAL_SAVE)({}, { mcp: '{"servers":{"a":{"command":"x"},"toString":1}}' }))
      .rejects.toThrow('MCP 服务器 toString 配置无效')
    expect(mockSaveMcpConfigText).not.toHaveBeenCalled()
  })

  it('合法 mcp 原文经 saveMcpConfigText 落 settings.yaml（保存即触发 settings 事件热重载）', async () => {
    const raw = '{"servers":{"a":{"command":"x"}}}'
    mockParseMcpConfig.mockReturnValue({ a: { command: 'x' } })
    await expect(getHandler(CH.SETTINGS_GLOBAL_SAVE)({}, { mcp: raw })).resolves.toEqual({ success: true })
    expect(mockSaveMcpConfigText).toHaveBeenCalledTimes(1)
    expect(mockSaveMcpConfigText).toHaveBeenCalledWith(raw)
    // 旧 mcp.json 文件写盘链路已删除：MCP 配置只落 settings.yaml namespace
    expect(mockWriteTextAtomically).not.toHaveBeenCalled()
  })

  it('mcp 为纯空白时按清除语义保存空配置（settings.yaml servers 置空）', async () => {
    await expect(getHandler(CH.SETTINGS_GLOBAL_SAVE)({}, { instructions: 'x', mcp: '   ' }))
      .resolves.toEqual({ success: true })
    expect(mockWriteTextAtomically).toHaveBeenCalledWith(INSTRUCTIONS_PATH, 'x\n')
    expect(mockSaveMcpConfigText).toHaveBeenCalledWith('')
    expect(mockRm).not.toHaveBeenCalledWith(MCP_PATH, { force: true })
  })
})

/** 导入回执期望形态（ImportSettingsResponse 扩展后的六字段 + 主进程生成的中文摘要）。
 *  摘要口径 = fileCount 为 0 时「无可安全导入的数据」，否则「已跳过 N 个」 */
function importReceipt(input: {
  fileCount: number
  skippedCount: number
  skippedUnsafeCount: number
  skippedExcludedCount: number
}) {
  const message = input.fileCount === 0
    ? C().settings.ui.importNoSafeData.replace('{count}', String(input.skippedCount))
    : C().settings.ui.importSkippedSummary.replace('{count}', String(input.skippedCount))
  return { canceled: false, success: true, message, ...input }
}

describe('settings:export', () => {
  const TRANSFER = C().transfer
  const DATE_PATTERN = new RegExp(`^${TRANSFER.settingsDefaultNamePrefix}-\\d{4}-\\d{2}-\\d{2}${TRANSFER.archiveExtension.replace('.', '\\.')}$`)
  const EXPECTED_FILTERS = [{ name: TRANSFER.settingsFilterName, extensions: [TRANSFER.archiveExtension.replace(/^\./, '')] }]

  it('父窗口存活时对话框挂父窗；导出携带界面偏好与应用版本', async () => {
    const parent = { isDestroyed: vi.fn(() => false) }
    mockFromWebContents.mockReturnValue(parent)
    mockShowSaveDialog.mockResolvedValue({ canceled: false, filePath: '/out/s.zip' })
    mockReadAppConfigStrict.mockResolvedValue({ workspaceRoot: ROOT, novels: [], uiPreferences: { themeVariant: 'dark' } })
    mockExportSettingsArchive.mockResolvedValue({ fileCount: 5 })
    mockResolveAppVersion.mockReturnValue('1.2.3')

    const result = await getHandler(CH.SETTINGS_EXPORT)({ sender: {} })

    expect(result).toEqual({ canceled: false, success: true, path: '/out/s.zip', fileCount: 5 })
    expect(mockShowSaveDialog).toHaveBeenCalledTimes(1)
    const [dialogParent, options] = mockShowSaveDialog.mock.calls[0]
    expect(dialogParent).toBe(parent)
    expect(options.defaultPath).toMatch(DATE_PATTERN)
    expect(options.filters).toEqual(EXPECTED_FILTERS)
    expect(mockExportSettingsArchive).toHaveBeenCalledWith(ROOT, '/out/s.zip', { themeVariant: 'dark' }, '1.2.3')
  })

  it('父窗口不存在时对话框独立弹出', async () => {
    mockFromWebContents.mockReturnValue(null)
    const result = await getHandler(CH.SETTINGS_EXPORT)({ sender: {} })
    expect(result).toEqual({ canceled: true })
    expect(mockShowSaveDialog.mock.calls[0]).toHaveLength(1)
    expect(mockShowSaveDialog.mock.calls[0][0].defaultPath).toMatch(DATE_PATTERN)
  })

  it('父窗口已销毁时对话框独立弹出', async () => {
    mockFromWebContents.mockReturnValue({ isDestroyed: vi.fn(() => true) })
    await getHandler(CH.SETTINGS_EXPORT)({ sender: {} })
    expect(mockShowSaveDialog.mock.calls[0]).toHaveLength(1)
  })

  it('用户取消或未给出路径时返回 canceled 且不打包', async () => {
    mockShowSaveDialog.mockResolvedValue({ canceled: true, filePath: '' })
    await expect(getHandler(CH.SETTINGS_EXPORT)({ sender: {} })).resolves.toEqual({ canceled: true })
    mockShowSaveDialog.mockResolvedValue({ canceled: false, filePath: '' })
    await expect(getHandler(CH.SETTINGS_EXPORT)({ sender: {} })).resolves.toEqual({ canceled: true })
    expect(mockExportSettingsArchive).not.toHaveBeenCalled()
  })

  it('应用版本解析回退占位值时清单版本如实为 0.0.0（不谎报版本）', async () => {
    mockShowSaveDialog.mockResolvedValue({ canceled: false, filePath: '/out/s.zip' })
    mockResolveAppVersion.mockReturnValue('0.0.0')
    await getHandler(CH.SETTINGS_EXPORT)({ sender: {} })
    expect(mockExportSettingsArchive).toHaveBeenCalledWith(ROOT, '/out/s.zip', expect.anything(), '0.0.0')
  })
})

describe('settings:import', () => {
  const TRANSFER = C().transfer
  const EXPECTED_FILTERS = [{ name: TRANSFER.settingsFilterName, extensions: [TRANSFER.archiveExtension.replace(/^\./, '')] }]

  it('用户取消或未选择文件时返回 canceled 且不回写', async () => {
    mockShowOpenDialog.mockResolvedValue({ canceled: true, filePaths: [] })
    await expect(getHandler(CH.SETTINGS_IMPORT)({ sender: {} })).resolves.toEqual({ canceled: true })
    mockShowOpenDialog.mockResolvedValue({ canceled: false, filePaths: [] })
    await expect(getHandler(CH.SETTINGS_IMPORT)({ sender: {} })).resolves.toEqual({ canceled: true })
    expect(mockImportSettingsArchive).not.toHaveBeenCalled()
  })

  it('最小导入：不触发常量/MCP/主题重载，仅逐域广播渲染层缓存失效', async () => {
    const parent = { isDestroyed: vi.fn(() => false) }
    mockFromWebContents.mockReturnValue(parent)
    mockShowOpenDialog.mockResolvedValue({ canceled: false, filePaths: ['/in/s.zip'] })
    mockImportSettingsArchive.mockResolvedValue({ fileCount: 3, wroteConstants: false })

    const result = await getHandler(CH.SETTINGS_IMPORT)({ sender: {} })

    // 导入回执扩展跳过统计与主进程生成的中文摘要（渲染层据此提示被跳过的条目）
    expect(result).toEqual(importReceipt({ fileCount: 3, skippedCount: 0, skippedUnsafeCount: 0, skippedExcludedCount: 0 }))
    expect(mockImportSettingsArchive).toHaveBeenCalledWith('/in/s.zip', ROOT)
    const [dialogParent, options] = mockShowOpenDialog.mock.calls[0]
    expect(dialogParent).toBe(parent)
    expect(options.properties).toEqual(['openFile'])
    expect(options.filters).toEqual(EXPECTED_FILTERS)
    expect(mockReloadAppConstants).not.toHaveBeenCalled()
    expect(mockApplyThemeVariant).not.toHaveBeenCalled()
    expect(wm.broadcastThemeChange).not.toHaveBeenCalled()
    // 设置包只覆盖界面偏好四域（transfer.settingsImportAllowedRelative）：广播 kind 与其同口径
    expect(wm.broadcastRendererConfigChanged.mock.calls.map(call => (call[0] as { kind: string }).kind)).toEqual([
      'selectionActions', 'agentSuggestions', 'modelBindings', 'fontSizes'
    ])
  })

  it('包内有被跳过条目：回执透传三类跳过计数与主进程中文摘要', async () => {
    mockShowOpenDialog.mockResolvedValue({ canceled: false, filePaths: ['/in/s.zip'] })
    mockImportSettingsArchive.mockResolvedValue({
      fileCount: 2, wroteConstants: false,
      skippedCount: 5, skippedUnsafeCount: 3, skippedExcludedCount: 2
    })

    const result = await getHandler(CH.SETTINGS_IMPORT)({ sender: {} })

    expect(result).toEqual(importReceipt({
      fileCount: 2, skippedCount: 5, skippedUnsafeCount: 3, skippedExcludedCount: 2
    }))
    expect((result as { message: string }).message).toBe(
      C().settings.ui.importSkippedSummary.replace('{count}', '5')
    )
  })

  it('导入含 model-bindings：按本机模型合法集清洗悬空引用（温度保留、变体随模型清空）', async () => {
    mockShowOpenDialog.mockResolvedValue({ canceled: false, filePaths: ['/in/s.zip'] })
    mockImportSettingsArchive.mockResolvedValue({
      fileCount: 1, wroteConstants: false,
      skippedCount: 0, skippedUnsafeCount: 0, skippedExcludedCount: 0,
      writtenRelPaths: [C().paths.modelBindingsFile],
    })
    mockReadJson.mockImplementation(async (path: string) => {
      if (path.endsWith(C().paths.modelBindingsFile)) {
        return {
          defaultModelId: 'gone:m1',
          defaultThinkingLevel: 'high',
          bindings: [
            { agentId: WRITER, modelId: 'gone:m1', thinkingLevel: 'high', temperature: 0.7 },
            { agentId: GENERAL, modelId: null, temperature: 0.3 },
          ],
        }
      }
      if (path.endsWith(C().paths.modelsFile)) return { providers: [] }
      return null
    })

    await getHandler(CH.SETTINGS_IMPORT)({ sender: {} })

    // 跨设备导入后绑定指向本机不存在的 provider：若不洗净，后续 BINDING_SAVE 会被整笔拒绝
    expect(mockWriteJson).toHaveBeenCalledWith(join(INKMIND, C().paths.modelBindingsFile), {
      defaultModelId: null,
      bindings: [
        { agentId: WRITER, modelId: null, temperature: 0.7 },
        { agentId: GENERAL, modelId: null, temperature: 0.3 },
      ],
    })
  })

  it('导入绑定：本机在册的引用与默认档位原样保留；未知/缺 agentId 的行与重复行一并清洗', async () => {
    mockShowOpenDialog.mockResolvedValue({ canceled: false, filePaths: ['/in/s.zip'] })
    mockImportSettingsArchive.mockResolvedValue({
      fileCount: 1, wroteConstants: false,
      skippedCount: 0, skippedUnsafeCount: 0, skippedExcludedCount: 0,
      writtenRelPaths: [C().paths.modelBindingsFile],
    })
    mockReadJson.mockImplementation(async (path: string) => {
      if (path.endsWith(C().paths.modelBindingsFile)) {
        return {
          defaultModelId: 'p1:m1',
          defaultThinkingLevel: 'high',
          bindings: [
            { agentId: WRITER, modelId: 'p1:m1', thinkingLevel: 'low', temperature: 0.5 },
            { agentId: 'ghost-agent', modelId: 'p1:m1' },
            { modelId: 'p1:m1' },
            { agentId: GENERAL, modelId: 'p1:m1', temperature: 0.2 },
          ],
        }
      }
      if (path.endsWith(C().paths.modelsFile)) return { providers: [{ id: 'p1', models: [{ id: 'm1' }] }] }
      return null
    })

    await getHandler(CH.SETTINGS_IMPORT)({ sender: {} })

    expect(mockWriteJson).toHaveBeenCalledWith(join(INKMIND, C().paths.modelBindingsFile), {
      defaultModelId: 'p1:m1',
      defaultThinkingLevel: 'high',
      bindings: [
        { agentId: WRITER, modelId: 'p1:m1', thinkingLevel: 'low', temperature: 0.5 },
        { agentId: GENERAL, modelId: 'p1:m1', temperature: 0.2 },
      ],
    })
  })

  it('导入绑定全量在场且无脏行：不回写文件（避免无意义重写与广播抖动）', async () => {
    mockShowOpenDialog.mockResolvedValue({ canceled: false, filePaths: ['/in/s.zip'] })
    mockImportSettingsArchive.mockResolvedValue({
      fileCount: 1, wroteConstants: false,
      skippedCount: 0, skippedUnsafeCount: 0, skippedExcludedCount: 0,
      writtenRelPaths: [C().paths.modelBindingsFile],
    })
    mockReadJson.mockImplementation(async (path: string) => {
      if (path.endsWith(C().paths.modelBindingsFile)) {
        return { defaultModelId: 'p1:m1', bindings: [{ agentId: WRITER, modelId: 'p1:m1' }] }
      }
      if (path.endsWith(C().paths.modelsFile)) return { providers: [{ id: 'p1', models: [{ id: 'm1' }] }] }
      return null
    })

    await getHandler(CH.SETTINGS_IMPORT)({ sender: {} })

    expect(mockWriteJson).not.toHaveBeenCalled()
  })

  it('绑定清洗失败不回滚导入：保留导入原文并留痕（导入是用户显式动作）', async () => {
    mockShowOpenDialog.mockResolvedValue({ canceled: false, filePaths: ['/in/s.zip'] })
    mockImportSettingsArchive.mockResolvedValue({
      fileCount: 1, wroteConstants: false,
      skippedCount: 0, skippedUnsafeCount: 0, skippedExcludedCount: 0,
      writtenRelPaths: [C().paths.modelBindingsFile],
    })
    mockReadJson.mockImplementation(async (path: string) => {
      if (path.endsWith(C().paths.modelBindingsFile)) throw new Error('磁盘故障')
      if (path.endsWith(C().paths.modelsFile)) return { providers: [] }
      return null
    })

    await expect(getHandler(CH.SETTINGS_IMPORT)({ sender: {} })).resolves.toMatchObject({ success: true })
    expect(mockWriteLog).toHaveBeenCalledWith('warn', 'settings', expect.stringContaining('绑定清洗失败'))
    expect(mockWriteJson).not.toHaveBeenCalled()
  })

  it('包内无可安全导入数据：fileCount 为 0 时摘要走「无可导入数据」口径', async () => {
    mockShowOpenDialog.mockResolvedValue({ canceled: false, filePaths: ['/in/s.zip'] })
    mockImportSettingsArchive.mockResolvedValue({
      fileCount: 0, wroteConstants: false,
      skippedCount: 4, skippedUnsafeCount: 4, skippedExcludedCount: 0
    })

    const result = await getHandler(CH.SETTINGS_IMPORT)({ sender: {} })

    expect((result as { message: string }).message).toBe(
      C().settings.ui.importNoSafeData.replace('{count}', '4')
    )
  })

  it('跳过计数缺失/非整数时归零（渲染层不得渲染出 NaN 或 undefined）', async () => {
    mockShowOpenDialog.mockResolvedValue({ canceled: false, filePaths: ['/in/s.zip'] })
    mockImportSettingsArchive.mockResolvedValue({
      fileCount: 1, wroteConstants: false,
      skippedCount: Number.NaN, skippedUnsafeCount: 'x' as unknown as number, skippedExcludedCount: null
    })

    const result = await getHandler(CH.SETTINGS_IMPORT)({ sender: {} })

    expect(result).toEqual(importReceipt({
      fileCount: 1, skippedCount: 0, skippedUnsafeCount: 0, skippedExcludedCount: 0
    }))
  })

  it('含暗色主题偏好的导入：应用并广播主题；常量/MCP 不在导入域故不重载', async () => {
    const sender = { id: 3 }
    mockShowOpenDialog.mockResolvedValue({ canceled: false, filePaths: ['/in/s.zip'] })
    mockImportSettingsArchive.mockResolvedValue({ fileCount: 9, wroteConstants: false, uiPreferences: { themeVariant: 'dark', themePalette: 'teal' } })

    const result = await getHandler(CH.SETTINGS_IMPORT)({ sender })

    expect(result).toEqual(importReceipt({
      fileCount: 9, skippedCount: 0, skippedUnsafeCount: 0, skippedExcludedCount: 0
    }))
    expect(mockApplyThemeVariant).toHaveBeenCalledWith('dark')
    // 设置包携带的两轴偏好一并应用（配色合法时），广播按整包下发
    expect(mockApplyThemePalette).toHaveBeenCalledWith('teal')
    expect(wm.broadcastThemeChange).toHaveBeenCalledWith({ variant: 'dark', palette: 'teal' }, sender)
    // 设置包只含界面偏好四域：启动期协议常量与 MCP 配置均在包外，不得触发重载
    expect(mockReloadAppConstants).not.toHaveBeenCalled()
    expect(mockSaveMcpConfigText).not.toHaveBeenCalled()
  })

  it('light 主题偏好同样应用并广播；包内配色非法时不应用配色轴', async () => {
    mockShowOpenDialog.mockResolvedValue({ canceled: false, filePaths: ['/in/s.zip'] })
    mockImportSettingsArchive.mockResolvedValue({ fileCount: 1, wroteConstants: false, uiPreferences: { themeVariant: 'light', themePalette: 'sepia' } })
    await getHandler(CH.SETTINGS_IMPORT)({ sender: {} })
    expect(mockApplyThemeVariant).toHaveBeenCalledWith('light')
    // 非法配色不改内存态：广播载荷取主进程当前配色（分支里由 getCurrentThemePalette 现读）
    expect(mockApplyThemePalette).not.toHaveBeenCalled()
    expect(wm.broadcastThemeChange).toHaveBeenCalledWith({ variant: 'light', palette: 'ink' }, expect.anything())
  })

  it('非法主题值不应用不广播（导入其余流程照常完成）', async () => {
    mockShowOpenDialog.mockResolvedValue({ canceled: false, filePaths: ['/in/s.zip'] })
    mockImportSettingsArchive.mockResolvedValue({ fileCount: 2, wroteConstants: false, uiPreferences: { themeVariant: 'blue' } })
    await expect(getHandler(CH.SETTINGS_IMPORT)({ sender: {} })).resolves.toEqual(importReceipt({
      fileCount: 2, skippedCount: 0, skippedUnsafeCount: 0, skippedExcludedCount: 0
    }))
    expect(mockApplyThemeVariant).not.toHaveBeenCalled()
    expect(wm.broadcastThemeChange).not.toHaveBeenCalled()
  })

  it('父窗口缺失或已销毁时对话框独立弹出', async () => {
    mockFromWebContents.mockReturnValue(null)
    await getHandler(CH.SETTINGS_IMPORT)({ sender: {} })
    mockFromWebContents.mockReturnValue({ isDestroyed: vi.fn(() => true) })
    await getHandler(CH.SETTINGS_IMPORT)({ sender: {} })
    expect(mockShowOpenDialog).toHaveBeenCalledTimes(2)
    expect(mockShowOpenDialog.mock.calls[0]).toHaveLength(1)
    expect(mockShowOpenDialog.mock.calls[1]).toHaveLength(1)
  })
})

describe('settings:author:get / save', () => {
  it('读取全局作者名：trim 首尾空白', async () => {
    mockReadAppConfigStrict.mockResolvedValue({ defaultAuthorName: '  张三  ' })
    await expect(getHandler(CH.SETTINGS_AUTHOR_GET)()).resolves.toEqual({ authorName: '张三' })
  })

  it('配置未设置作者名时返回空串', async () => {
    mockReadAppConfigStrict.mockResolvedValue({})
    await expect(getHandler(CH.SETTINGS_AUTHOR_GET)()).resolves.toEqual({ authorName: '' })
  })

  it('非字符串、超长、内嵌 NUL 的作者名一律拒绝', async () => {
    const handler = getHandler(CH.SETTINGS_AUTHOR_SAVE)
    await expect(handler({}, { authorName: 123 })).rejects.toThrow('作者名无效')
    await expect(handler({}, { authorName: 'x'.repeat(256) })).rejects.toThrow('作者名无效')
    await expect(handler({}, { authorName: 'a\0b' })).rejects.toThrow('作者名无效')
    expect(mockWriteAppConfig).not.toHaveBeenCalled()
  })

  it('保存时 trim 落盘并保留配置其余字段；空串清除全局默认', async () => {
    mockReadAppConfigStrict.mockResolvedValue({ novels: [{ id: 'n1' }], defaultAuthorName: '旧名' })
    const handler = getHandler(CH.SETTINGS_AUTHOR_SAVE)
    await expect(handler({}, { authorName: ' 李四 ' })).resolves.toEqual({ success: true })
    expect(mockWriteAppConfig).toHaveBeenCalledWith({ novels: [{ id: 'n1' }], defaultAuthorName: '李四' })
    await expect(handler({}, { authorName: '' })).resolves.toEqual({ success: true })
    expect(mockWriteAppConfig).toHaveBeenLastCalledWith({ novels: [{ id: 'n1' }], defaultAuthorName: '' })
  })
})
