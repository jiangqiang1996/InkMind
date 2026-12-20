/**
 * 应用常量装载器补充单元测试(src/main/app-config.ts):
 * 既有 app-config.spec.ts 未覆盖的内置真源读取失败包装(cause 保留)、内置文件形态无效、
 * 空数组内置键的整体替换覆盖(元素类型校验跳过路径)、工作空间根非真值字符串时忽略覆盖层。
 * 夹具与既有 spec 同构:electron/logger 经 vi.mock 隔离,内置真源经 INKMIND_DEFAULTS_DIR 注入。
 */
import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest'
import { mkdtemp, writeFile, mkdir } from 'node:fs/promises'
import { join, resolve, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import type { AppConstants } from '../../../src/shared/app-constants'
import { rmWithRetry } from '../../helpers/cleanup'

// electron mock:app.getPath('userData') → 临时目录;ipcMain 通道注册捕获(本文件不断言通道行为)
const h = vi.hoisted(() => ({
  userDataDir: '',
  channels: [] as string[],
  listeners: [] as Array<(event: { returnValue?: unknown }) => void>
}))
vi.mock('electron', () => ({
  app: { getPath: () => h.userDataDir },
  ipcMain: {
    on: (channel: string, listener: (event: { returnValue?: unknown }) => void) => {
      h.channels.push(channel)
      h.listeners.push(listener)
    },
    removeAllListeners: vi.fn(() => {
      h.listeners.length = 0
    })
  }
}))

// logger mock:writeLog 捕获告警(断言回退留痕行为,不依赖日志文件落盘)
const mockWriteLog = vi.hoisted(() => vi.fn())
vi.mock('../../../src/main/logger.js', () => ({ writeLog: mockWriteLog }))

// 出厂常量真源(与被测代码读取的 defaults/constants.json 同一文件)
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')
const DEFAULTS_DIR = join(REPO_ROOT, 'defaults')
const FACTORY = JSON.parse(readFileSync(join(DEFAULTS_DIR, 'constants.json'), 'utf-8')) as AppConstants

let workspaceRoot: string
let fakeDefaultsDir: string

beforeEach(async () => {
  h.userDataDir = await mkdtemp(join(tmpdir(), 'inkmind-cfg-x-'))
  fakeDefaultsDir = await mkdtemp(join(tmpdir(), 'inkmind-defaults-'))
  workspaceRoot = join(h.userDataDir, 'workspace')
  h.channels.length = 0
  h.listeners.length = 0
  mockWriteLog.mockClear()
  process.env.INKMIND_DEFAULTS_DIR = DEFAULTS_DIR
})

afterEach(async () => {
  await rmWithRetry(h.userDataDir)
  await rmWithRetry(fakeDefaultsDir)
})

afterAll(() => {
  delete process.env.INKMIND_DEFAULTS_DIR
})

type MainConfig = typeof import('../../../src/main/app-config.js')

/** 取全新模块实例(bundledCache/mergedSnapshot 为模块级单例,resetModules 防状态泄漏) */
async function loadMain(): Promise<MainConfig> {
  vi.resetModules()
  return await import('../../../src/main/app-config.js')
}

/** 写入 userData/config.json(原始 JSON 文本,用于非字符串 workspaceRoot 形态) */
async function writeConfigJson(raw: string): Promise<void> {
  await writeFile(join(h.userDataDir, 'config.json'), raw, 'utf-8')
}

/** 写入工作空间覆盖层 .inkmind/constants.json */
async function writeOverride(content: unknown): Promise<void> {
  const dir = join(workspaceRoot, '.inkmind')
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'constants.json'), JSON.stringify(content), 'utf-8')
}

function warnMessages(): string[] {
  return mockWriteLog.mock.calls
    .filter(([level]) => level === 'warn')
    .map(([, , message]) => String(message))
}

describe('内置真源读取异常', () => {
  it('内置常量文件不可读时抛包装错误并保留 cause', async () => {
    // 环境变量指向不存在目录:readFileSync ENOENT → 包装为「读取失败」且 cause 为原始错误
    process.env.INKMIND_DEFAULTS_DIR = join(fakeDefaultsDir, 'missing')
    const main = await loadMain()

    let caught: unknown = null
    try {
      main.loadAppConstants()
    } catch (err) {
      caught = err
    }
    expect(caught).toBeInstanceOf(Error)
    expect((caught as Error).message).toContain('内置常量文件读取失败')
    expect((caught as Error).cause).toBeInstanceOf(Error)
  })

  it('内置常量文件非 JSON 对象时抛形态无效错误', async () => {
    await writeFile(join(fakeDefaultsDir, 'constants.json'), '[1,2]', 'utf-8')
    process.env.INKMIND_DEFAULTS_DIR = fakeDefaultsDir
    const main = await loadMain()

    expect(() => main.loadAppConstants()).toThrow('内置常量文件形态无效')
  })

  it('内置正则源不可编译时引导期显式失败（不带着坏常量运行）', async () => {
    const broken = JSON.parse(JSON.stringify(FACTORY)) as Record<string, unknown>
    ;(broken.validation as Record<string, unknown>).pathTraversalPattern = { pattern: '(', flags: '' }
    await writeFile(join(fakeDefaultsDir, 'constants.json'), JSON.stringify(broken), 'utf-8')
    process.env.INKMIND_DEFAULTS_DIR = fakeDefaultsDir
    const main = await loadMain()

    expect(() => main.loadAppConstants()).toThrow(/pathTraversalPattern/)
  })
})

describe('配置文件读取异常留痕', () => {
  it('config.json 读取失败（非 ENOENT）留痕并按未配置处理', async () => {
    // 同名路径占位成目录：readFileSync 抛 EISDIR（非 ENOENT），不得静默当成「未配置」
    await mkdir(join(h.userDataDir, 'config.json'), { recursive: true })
    const main = await loadMain()
    expect(main.loadAppConstants()).toBeDefined()
    expect(mockWriteLog).toHaveBeenCalledWith('warn', 'main', expect.stringContaining('工作空间根配置读取失败'))
  })

  it('工作空间常量覆盖路径为目录时留痕并回退内置配置', async () => {
    await writeFile(join(h.userDataDir, 'config.json'), JSON.stringify({ workspaceRoot }), 'utf-8')
    await mkdir(join(workspaceRoot, '.inkmind', 'constants.json'), { recursive: true })
    const main = await loadMain()
    expect(main.loadAppConstants()).toBeDefined()
    expect(mockWriteLog).toHaveBeenCalledWith('warn', 'main', expect.stringContaining('工作空间常量覆盖文件读取失败'))
  })
})

describe('覆盖层合并边界', () => {
  it('内置空数组键接受任意元素类型的整体替换且不留痕', async () => {
    // 出厂真源无空数组键:注入含空数组的捆绑副本,覆盖层替换时跳过元素类型校验(无警告)
    const modified = JSON.parse(JSON.stringify(FACTORY)) as Record<string, unknown>
    const app = modified.app as Record<string, unknown>
    app.apiTypes = []
    await writeFile(join(fakeDefaultsDir, 'constants.json'), JSON.stringify(modified), 'utf-8')
    process.env.INKMIND_DEFAULTS_DIR = fakeDefaultsDir
    await writeConfigJson(JSON.stringify({ workspaceRoot }))
    await writeOverride({ app: { apiTypes: ['brand-new-type'] } })
    const main = await loadMain()

    const snapshot = main.loadAppConstants()
    expect(snapshot.app.apiTypes).toEqual(['brand-new-type'])
    expect(warnMessages()).toHaveLength(0)
  })

  it('config.json 的 workspaceRoot 为空串时忽略工作空间覆盖层', async () => {
    // 覆盖层存在但工作空间根非真值字符串:仅内置值生效,不读取覆盖文件
    await writeOverride({ app: { name: '应被忽略的覆盖' } })
    await writeConfigJson(JSON.stringify({ workspaceRoot: '' }))
    const main = await loadMain()

    const snapshot = main.loadAppConstants()
    expect(snapshot.app.name).toBe(FACTORY.app.name)
    expect(warnMessages()).toHaveLength(0)
  })
})

describe('数组元素形状校验与安全锚点', () => {
  /** 覆盖层生效前提：config.json 指向工作空间 */
  async function useOverride(override: unknown): Promise<void> {
    await writeConfigJson(JSON.stringify({ workspaceRoot }))
    await writeOverride(override)
  }

  /** 出厂目录清单首条（对象数组元素形状校验的样本；显式重建为可改写记录） */
  function catalogSample(): Record<string, unknown> {
    const sample = FACTORY.designCatalog[0]
    return { name: sample.name, autoCreate: sample.autoCreate, description: sample.description, children: sample.children }
  }

  it('对象数组元素与内置形状一致时整体替换生效且不留痕', async () => {
    const element = { ...catalogSample(), description: '设计（自定义）' }
    await useOverride({ designCatalog: [element] })
    const main = await loadMain()

    const snapshot = main.loadAppConstants()
    expect(snapshot.designCatalog).toEqual([element])
    expect(warnMessages()).toHaveLength(0)
  })

  it('对象数组元素缺内置字段时整键回退内置并留痕（含键路径）', async () => {
    const element = catalogSample()
    delete element.description
    await useOverride({ designCatalog: [element] })
    const main = await loadMain()

    const snapshot = main.loadAppConstants()
    expect(snapshot.designCatalog).toEqual(FACTORY.designCatalog)
    const messages = warnMessages()
    expect(messages.some(message => message.includes('designCatalog[0].description：缺少内置字段'))).toBe(true)
    expect(messages.some(message => message.includes('，已回退内置值'))).toBe(true)
  })

  it('对象数组元素内层类型不符时整键回退内置并留痕', async () => {
    await useOverride({ designCatalog: [{ ...catalogSample(), autoCreate: 'yes' }] })
    const main = await loadMain()

    const snapshot = main.loadAppConstants()
    expect(snapshot.designCatalog).toEqual(FACTORY.designCatalog)
    expect(warnMessages().some(message => message.includes('designCatalog[0].autoCreate：类型 string 与内置 boolean 不符'))).toBe(true)
  })

  it('对象内的数组位置给出非数组形态时回退内置并留痕', async () => {
    await useOverride({ designCatalog: '不是数组' })
    const main = await loadMain()

    const snapshot = main.loadAppConstants()
    expect(snapshot.designCatalog).toEqual(FACTORY.designCatalog)
    expect(warnMessages().some(message => message.includes('designCatalog：需要数组形态'))).toBe(true)
  })

  it('数组元素为 null 或非对象形态时整键回退内置并留痕', async () => {
    await useOverride({ designCatalog: [null, catalogSample()] })
    let main = await loadMain()
    expect(main.loadAppConstants().designCatalog).toEqual(FACTORY.designCatalog)
    expect(warnMessages().some(message => message.includes('designCatalog[0]：不允许 null/缺失'))).toBe(true)

    mockWriteLog.mockClear()
    await useOverride({ designCatalog: ['不是对象'] })
    main = await loadMain()
    expect(main.loadAppConstants().designCatalog).toEqual(FACTORY.designCatalog)
    expect(warnMessages().some(message => message.includes('designCatalog[0]：需要对象形态'))).toBe(true)
  })

  it('数组元素内的数组字段给出非数组形态时整键回退内置并留痕', async () => {
    const catalog = FACTORY.designCatalog[0]
    await useOverride({
      designCatalog: [{ name: catalog.name, autoCreate: catalog.autoCreate, description: catalog.description, children: '不是数组' }],
    })
    const main = await loadMain()

    const snapshot = main.loadAppConstants()
    expect(snapshot.designCatalog).toEqual(FACTORY.designCatalog)
    expect(warnMessages().some(message => message.includes('designCatalog[0].children：需要数组形态'))).toBe(true)
  })

  it('数组元素内的正则字段形态不符时整键回退（内置危险键跳过比对）', async () => {
    // 注入捆绑副本：数组元素内附带正则字段与危险键，逐字段形状校验按内置为真源
    const modified = JSON.parse(JSON.stringify(FACTORY)) as Record<string, unknown>
    // 注入副本的目录清单段：本地测试夹具形状，取值来源为出厂常量深拷贝
    const catalog = modified.designCatalog as Array<Record<string, unknown>>
    const base = catalog[0]
    base['constructor'] = { polluted: true }
    base.matchPattern = { pattern: '^设' }
    await writeFile(join(fakeDefaultsDir, 'constants.json'), JSON.stringify(modified), 'utf-8')
    process.env.INKMIND_DEFAULTS_DIR = fakeDefaultsDir
    const element = {
      name: base.name,
      autoCreate: base.autoCreate,
      description: '被覆盖',
      children: base.children,
      matchPattern: '不是正则',
    }
    await useOverride({ designCatalog: [element] })
    const main = await loadMain()

    const snapshot = main.loadAppConstants()
    expect(snapshot.designCatalog[0].description).toBe(base.description)
    expect(warnMessages().some(message => message.includes('designCatalog[0].matchPattern：需要 { pattern, flags? } 形态'))).toBe(true)
  })

  it('危险键（__proto__/constructor）一律拒绝并留痕，不污染原型', async () => {
    await useOverride({ ['__proto__']: { polluted: true }, constructor: { name: 'hacked' }, app: { name: '合法覆盖' } })
    const main = await loadMain()

    const snapshot = main.loadAppConstants()
    expect(snapshot.app.name).toBe('合法覆盖')
    expect(warnMessages().filter(message => message.includes('危险键禁止覆盖，已拒绝'))).toHaveLength(2)
    expect(({} as Record<string, unknown>).polluted).toBeUndefined()
    expect(({} as Record<string, unknown>).name).toBeUndefined()
  })

  it('安全锚点段（ipcChannels）禁止覆盖：整段回退内置并留痕', async () => {
    await useOverride({ ipcChannels: { agentChat: 'evil-channel' } })
    const main = await loadMain()

    const snapshot = main.loadAppConstants()
    expect(snapshot.ipcChannels).toEqual(FACTORY.ipcChannels)
    expect(warnMessages().some(message => message.includes('ipcChannels：受保护配置禁止覆盖，已回退内置值'))).toBe(true)
  })

  it('出厂工具词表已退役：agents 段不再有 allTools，覆盖它按未知键拒绝并留痕', async () => {
    // 工具全集来自本次运行的注册表（dsh tools.schemas()），宿主不持有工具名词表：
    // 出厂 allTools 词表退役后，「工具可见/可调用」的真源是绑定表 × 注册表求交，
    // 常量层不再需要词表，也就没有了词表缺项导致出厂新增工具静默失效的那条链。
    expect(FACTORY.agents).not.toHaveProperty('allTools')
    await useOverride({ agents: { allTools: ['read'] } })
    const main = await loadMain()

    const snapshot = main.loadAppConstants()
    expect(snapshot.agents).not.toHaveProperty('allTools')
    // agents 整段为受保护配置：覆盖在顶级段即被拒绝并留痕（不再等到未知键检查）
    expect(warnMessages().some(message => message.includes('agents：受保护配置禁止覆盖，已回退内置值'))).toBe(true)
  })

  it('治理词表 agents.webToolNames 禁止覆盖：联网族名不被工作空间旧快照裁剪', async () => {
    // 联网族名仍承担两处消费：设置面板分组归类与联网检索技能的绑定门控判定
    // （resolveSkillsForAgent 的 webToolsUnbound 一环）。工作空间副本是种子复制的出厂快照，
    // 覆盖裁剪会让既有工作空间漏掉出厂新增的联网工具名，技能门控随之把该代理判为「未绑定联网工具」。
    const stale = FACTORY.agents.webToolNames.filter(name => name !== 'web_search')
    expect(stale).not.toHaveLength(FACTORY.agents.webToolNames.length)
    await useOverride({ agents: { webToolNames: stale } })
    const main = await loadMain()

    const snapshot = main.loadAppConstants()
    expect(snapshot.agents.webToolNames).toEqual(FACTORY.agents.webToolNames)
    expect(snapshot.agents.webToolNames).toEqual(['web_search', 'web_fetch'])
    expect(warnMessages().some(message => message.includes('agents：受保护配置禁止覆盖，已回退内置值'))).toBe(true)
  })

  it('宿主硬规则段（读取范围/写作政策/产出指令）禁止覆盖：旧工作空间全量快照不得固化旧版本', async () => {
    await useOverride({
      agents: { readPolicy: { rules: '旧读取规则', defaultScopes: {}, fallbackDefault: 'x', customAgentDefault: 'y' } },
      writing: { writingPolicyInstruction: '旧写作政策' },
      fileOutputInstructions: { chat: '旧产出指令' },
    })
    const main = await loadMain()

    const snapshot = main.loadAppConstants()
    expect(snapshot.agents.readPolicy).toEqual(FACTORY.agents.readPolicy)
    expect(snapshot.writing.writingPolicyInstruction).toBe(FACTORY.writing.writingPolicyInstruction)
    expect(snapshot.fileOutputInstructions).toEqual(FACTORY.fileOutputInstructions)
    const warnings = warnMessages()
    expect(warnings.some(message => message.includes('agents：受保护配置禁止覆盖，已回退内置值'))).toBe(true)
    expect(warnings.some(message => message.includes('writing.writingPolicyInstruction：受保护配置禁止覆盖，已回退内置值'))).toBe(true)
    expect(warnings.some(message => message.includes('fileOutputInstructions：受保护配置禁止覆盖，已回退内置值'))).toBe(true)
  })

  it('非保护段仍是可覆盖偏好：theme / skillScript / editor 等偏好键照常生效且无告警', async () => {
    await useOverride({ theme: { darkBackground: '#010203' }, skillScript: { timeoutMs: 12345 } })
    const main = await loadMain()

    const snapshot = main.loadAppConstants()
    expect(snapshot.theme.darkBackground).toBe('#010203')
    expect(snapshot.skillScript.timeoutMs).toBe(12345)
    expect(warnMessages().filter(message => message.includes('受保护配置禁止覆盖'))).toEqual([])
  })

  it('agents 整段纳入保护：嵌套的 toolLabels 等键也随段回退内置并留痕', async () => {
    await useOverride({ agents: { toolLabels: { read: '自定义读文件' } } })
    const main = await loadMain()

    const snapshot = main.loadAppConstants()
    expect(snapshot.agents.toolLabels.read).toBe(FACTORY.agents.toolLabels.read)
    expect(snapshot.agents.webToolNames).toEqual(FACTORY.agents.webToolNames)
    expect(warnMessages().some(message => message.includes('agents：受保护配置禁止覆盖，已回退内置值'))).toBe(true)
  })

  it('isLoaderProtectedConfigPath：装载期安全锚点按前缀语义判定（工具面预检与装载期同一份清单）', async () => {
    const main = await loadMain()
    // 命中自身
    expect(main.isLoaderProtectedConfigPath('ipcChannels')).toBe(true)
    expect(main.isLoaderProtectedConfigPath('agents')).toBe(true)
    expect(main.isLoaderProtectedConfigPath('agents.webToolNames')).toBe(true)
    expect(main.isLoaderProtectedConfigPath('agents.readPolicy')).toBe(true)
    expect(main.isLoaderProtectedConfigPath('agents.readPolicy.defaultScopes.general')).toBe(true)
    expect(main.isLoaderProtectedConfigPath('agents.taskScopePolicy')).toBe(true)
    expect(main.isLoaderProtectedConfigPath('agents.taskScopePolicy.confirmFileThreshold')).toBe(true)
    expect(main.isLoaderProtectedConfigPath('writing.writingPolicyInstruction')).toBe(true)
    expect(main.isLoaderProtectedConfigPath('fileOutputInstructions.chat')).toBe(true)
    // 安全边界段整体受保护（审批/沙箱/工具/技能脚本/上限/对外服务/工作流等）
    for (const key of [
      'approval.autoReviewMaxTokens', 'builtinTools.defaultEnabled', 'dsh.sandbox.defaultMode',
      'files.maxOpenTabs', 'imageGeneration.timeoutMs', 'limits.readMaxBytes', 'mcp.maxServers',
      'mcpServer.external.maxResults', 'workflow.nameMaxLength',
      'security.maxPathLength', 'shell.timeoutMs', 'websearch.timeoutMs',
    ]) {
      expect(main.isLoaderProtectedConfigPath(key), key).toBe(true)
    }
    // 命中更深层键（前缀语义：锚点整棵子树都不可写）
    expect(main.isLoaderProtectedConfigPath('agents.webToolNames.0')).toBe(true)
    expect(main.isLoaderProtectedConfigPath('paths.workspaceInstructionsFile')).toBe(true)
    expect(main.isLoaderProtectedConfigPath('dirNames.temp')).toBe(false)
    expect(main.isLoaderProtectedConfigPath('ipcChannels.agentChat')).toBe(true)
    // agents 段其余键随整段受保护
    expect(main.isLoaderProtectedConfigPath('agents.toolLabels')).toBe(true)
    expect(main.isLoaderProtectedConfigPath('agents.delegationToolNames')).toBe(true)
    // 前缀按段边界匹配（同名前缀的其它键不误伤）
    expect(main.isLoaderProtectedConfigPath('agentsX.foo')).toBe(false)
    expect(main.isLoaderProtectedConfigPath('limitsX.foo')).toBe(false)
    // 其它可覆盖键照常放行
    expect(main.isLoaderProtectedConfigPath('theme.darkBackground')).toBe(false)
    expect(main.isLoaderProtectedConfigPath('skillScript.timeoutMs')).toBe(false)
  })

  it('数值覆盖为负数时回退内置并留痕', async () => {
    await useOverride({ usage: { retentionDays: -1 } })
    const main = await loadMain()

    const snapshot = main.loadAppConstants()
    expect(snapshot.usage.retentionDays).toBe(FACTORY.usage.retentionDays)
    expect(warnMessages().some(message => message.includes('usage.retentionDays：数值必须为非负有限数，已回退内置值'))).toBe(true)
  })
})
