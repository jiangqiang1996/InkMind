/**
 * runtime-settings 单测（.inkmind/settings.yaml 文件通道，宿主唯一读写入口）：
 * - 读写走文件：写入后广播监听者；文件缺失视为未配置，损坏/形态异常读取与写入均失败关闭
 *  （写入先备份 .bak 再拒绝覆盖）；
 * - 免密搜索覆盖段（free-search namespace）逐键形状校验，非法值丢弃并留痕；
 * - 联网搜索总开关已下线：模块不再读写 inkmind-websearch 段；workflow 工具启停段同样退役
 *   （工具按代理绑定表开放），settings.yaml 只保留 inkmind-mcp / inkmind-builtin-tools /
 *   inkmind-writing / free-search 等真正需要持久化的段。
 * 断言面：读写结果、落盘内容、监听者收到的 namespace、留痕告警。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtemp, mkdir, readFile, writeFile, stat } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import YAML from 'yaml'
import { rmWithRetry } from '../../helpers/cleanup'

const h = vi.hoisted(() => ({
  root: null as string | null,
  writeLog: vi.fn(),
  statError: null as Error | null,
}))

vi.mock('../../../src/main/fs/workspace-init.js', () => ({ getWorkspaceRoot: async () => h.root }))
vi.mock('../../../src/main/logger.js', () => ({ writeLog: h.writeLog }))

vi.mock('node:fs/promises', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...actual,
    stat: async (...args: Parameters<typeof actual.stat>) => {
      if (h.statError) {
        const error = h.statError
        h.statError = null
        throw error
      }
      return await actual.stat(...args)
    },
  }
})

import {
  getApprovalMode,
  getBuiltinToolIntents,
  getChapterWordsSetting,
  getScreenplayRangesSetting,
  getCompactionSummarizer,
  getMcpServerSettings,
  getMcpServers,
  getModelGatewaySettings,
  getSection,
  mcpNamespace,
  onSettingsUpdated,
  readFreeSearchSettings,
  saveApprovalMode,
  saveBuiltinToolIntent,
  saveCompactionSummarizer,
  saveMcpServerSettings,
  saveMcpServers,
  saveModelGatewaySettings,
  settingsFilePath,
  getPublicSettingsSection,
  savePublicSettingsSection,
  getStoredToolVariables,
  saveStoredToolVariables,
  readWritingParams,
  saveWritingParams,
} from '../../../src/main/settings/runtime-settings.js'
import { INKMIND_DIR } from '../../../src/shared/protocol.js'
import { C, setAppConstants } from '../../../src/shared/app-config.js'

/** settings.yaml 落盘内容（YAML 解析后；文件不存在返回 null） */
async function readYamlFile(): Promise<Record<string, unknown> | null> {
  const path = await settingsFilePath()
  if (!existsSync(path)) return null
  return YAML.parse(await readFile(path, 'utf-8')) as Record<string, unknown>
}

/** 直写 settings.yaml 文档（构造损坏/异常形态用） */
async function writeYamlDoc(text: string): Promise<void> {
  await writeFile(await settingsFilePath(), text, 'utf-8')
}

let dir: string

beforeEach(async () => {
  vi.resetAllMocks()
  dir = await mkdtemp(join(tmpdir(), 'inkmind-runtime-settings-'))
  await mkdir(join(dir, INKMIND_DIR), { recursive: true })
  h.root = dir
})

afterEach(async () => {
  h.root = null
  await rmWithRetry(dir)
})

describe('文件通道（宿主唯一读写入口）', () => {
  it('settings.yaml 路径取自工作空间，根缺失时显式报错', async () => {
    expect(await settingsFilePath()).toBe(join(dir, INKMIND_DIR, C().paths.settingsFile))
    h.root = null
    await expect(settingsFilePath()).rejects.toThrow('工作空间未初始化')
  })

  it('MCP 段写入后读回，其他 namespace 段保留（整段替换 servers 键）', async () => {
    const path = await settingsFilePath()
    await writeFile(path, YAML.stringify({ 'other-ns': { keep: true }, [mcpNamespace()]: { servers: { old: { command: 'old' } } } }), 'utf-8')

    await saveMcpServers({ fresh: { command: 'node', args: ['server.js'] } })

    expect(await getMcpServers()).toEqual({ fresh: { command: 'node', args: ['server.js'] } })
    const doc = await readYamlFile()
    expect(doc?.['other-ns']).toEqual({ keep: true })
  })

  it('MCP 段写入保留段内其它手写键（只替换 servers，不整段覆盖）', async () => {
    await writeYamlDoc([
      `${mcpNamespace()}:`,
      '  servers:',
      '    old:',
      '      command: old',
      '  handWritten: keep-me',
      '',
    ].join('\n'))

    await saveMcpServers({ fresh: { command: 'node' } })

    expect(await getMcpServers()).toEqual({ fresh: { command: 'node' } })
    const doc = await readYamlFile()
    expect(doc?.[mcpNamespace()]).toEqual({ servers: { fresh: { command: 'node' } }, handWritten: 'keep-me' })
  })

  it('文件缺失是常态：读取返回空对象且不落盘', async () => {
    expect(await getMcpServers()).toEqual({})
    expect(existsSync(await settingsFilePath())).toBe(false)
  })

  it('解析结果按 mtime/size 缓存；文件删除后缓存失效并回退空段（不返回陈旧值）', async () => {
    await writeYamlDoc(YAML.stringify({ [mcpNamespace()]: { servers: { s1: { command: 'node' } } } }))
    expect(await getMcpServers()).toEqual({ s1: { command: 'node' } })

    await rmWithRetry(await settingsFilePath())
    expect(await getMcpServers()).toEqual({})
  })

  it('getSection 返回浅拷贝：调用方改顶层键不污染 (path, mtime, size) 缓存', async () => {
    await writeYamlDoc(YAML.stringify({ [mcpNamespace()]: { servers: { s1: { command: 'node' } } } }))
    const first = await getSection(mcpNamespace())
    first.injected = 'should-not-leak'
    const second = await getSection(mcpNamespace())
    expect(second).not.toHaveProperty('injected')
    expect(second).toEqual({ servers: { s1: { command: 'node' } } })
  })

  it('stat 非 ENOENT 故障原样上抛（不得伪装成「未配置」返回空段）', async () => {
    h.statError = new Error('EACCES: 权限不足')
    await expect(getMcpServers()).rejects.toThrow('EACCES')
  })

  it('YAML 损坏：读取失败关闭抛中文错误，写入先备份 .bak 再拒绝覆盖', async () => {
    const path = await settingsFilePath()
    const corrupt = 'servers: [unclosed'
    await writeFile(path, corrupt, 'utf-8')

    // 读取失败关闭：损坏档回退空对象会让 MCP/联网搜索静默按未配置运行，改为抛中文错误
    await expect(getMcpServers()).rejects.toThrow('settings.yaml 文件损坏，已保留原文件并拒绝覆盖')
    expect(h.writeLog).toHaveBeenCalledWith('error', 'main', expect.stringContaining('settings.yaml 解析失败，已拒绝读取'))

    // 写入：先备份原档再拒绝覆盖（不销毁其余 namespace 段的用户手写内容）
    await expect(saveMcpServers({ s1: { command: 'node' } })).rejects.toThrow('settings.yaml 文件损坏，已保留原文件并拒绝覆盖')
    expect(await readFile(`${path}.bak`, 'utf-8')).toBe(corrupt)
    expect(await readFile(path, 'utf-8')).toBe(corrupt)
    expect(h.writeLog).toHaveBeenCalledWith('error', 'main', expect.stringContaining('已备份至'))
  })

  it('文档形态异常（顶层标量 / namespace 段非对象）读取失败关闭抛中文错误', async () => {
    const path = await settingsFilePath()
    await writeFile(path, 'just-a-scalar\n', 'utf-8')
    await expect(getMcpServers()).rejects.toThrow('settings.yaml 文件损坏，已保留原文件并拒绝覆盖')
    expect(h.writeLog).toHaveBeenCalledWith('error', 'main', expect.stringContaining('settings.yaml 顶层形状非法'))

    // namespace 段为数组：形状非法同样拒绝读取（缺省段缺席才算未配置）
    await writeFile(path, YAML.stringify({ [mcpNamespace()]: ['not', 'a', 'section'] }), 'utf-8')
    await expect(getMcpServers()).rejects.toThrow('settings.yaml 文件损坏，已保留原文件并拒绝覆盖')
    expect(h.writeLog).toHaveBeenCalledWith('error', 'main', expect.stringContaining('settings.yaml namespace 形状非法'))
    // 写作参数读自身 namespace（段缺席）不受 MCP 段损坏影响
    expect(await getChapterWordsSetting()).toBeNull()
  })

  it('写作参数形状非法（非字符串值）：读取返回 null 并按出厂缺省留痕', async () => {
    const path = await settingsFilePath()
    // 手改 yaml 把区间写成数字：解析可过但形状非法，读取侧须回退出厂缺省并留痕（不抛给调用方）
    await writeFile(path, YAML.stringify({
      [C().writing.settingsNamespace]: { [C().writing.chapterWordsKey]: 2100 },
    }), 'utf-8')

    expect(await getChapterWordsSetting()).toBeNull()
    expect(h.writeLog).toHaveBeenCalledWith('error', 'main', expect.stringContaining('章节字数区间形状非法'))
  })

  it('短剧三区间读写：落盘、读回、形状非法按缺省回退', async () => {
    const keys = C().writing.screenplay
    await saveWritingParams({ seconds: '60-120', words: '300-600', scenes: '3-6' })
    expect(await getScreenplayRangesSetting()).toEqual({ seconds: '60-120', words: '300-600', scenes: '3-6' })
    const doc = await readYamlFile()
    expect(doc?.[C().writing.settingsNamespace]).toMatchObject({
      [keys.episodeSecondsKey]: '60-120',
      [keys.episodeWordsKey]: '300-600',
      [keys.sceneCountKey]: '3-6',
    })

    const path = await settingsFilePath()
    await writeFile(path, YAML.stringify({
      [C().writing.settingsNamespace]: {
        [keys.episodeSecondsKey]: 90,
        [keys.episodeWordsKey]: '300-600',
        [keys.sceneCountKey]: '3-6',
      },
    }), 'utf-8')
    expect(await getScreenplayRangesSetting()).toEqual({ seconds: null, words: '300-600', scenes: '3-6' })
  })

  it('写作参数生效值：四键读写、缺省回退、非法项逐项回退', async () => {
    expect(await readWritingParams()).toEqual({
      chapterWords: C().writing.defaultChapterWords,
      screenplay: {
        seconds: C().writing.screenplay.defaultEpisodeSeconds,
        words: C().writing.screenplay.defaultEpisodeWords,
        scenes: C().writing.screenplay.defaultSceneCount,
      },
    })

    await saveWritingParams({
      chapterWords: '1800-2200',
      seconds: '90-150',
      words: '350-650',
      scenes: '4-7',
    })
    expect(await readWritingParams()).toEqual({
      chapterWords: '1800-2200',
      screenplay: { seconds: '90-150', words: '350-650', scenes: '4-7' },
    })

    const path = await settingsFilePath()
    const keys = C().writing
    await writeFile(path, YAML.stringify({
      [keys.settingsNamespace]: {
        [keys.chapterWordsKey]: 'bad',
        [keys.screenplay.episodeSecondsKey]: '120-60',
        [keys.screenplay.episodeWordsKey]: '350-650',
        [keys.screenplay.sceneCountKey]: 6,
      },
    }), 'utf-8')
    expect(await readWritingParams()).toEqual({
      chapterWords: C().writing.defaultChapterWords,
      screenplay: {
        seconds: C().writing.screenplay.defaultEpisodeSeconds,
        words: '350-650',
        scenes: C().writing.screenplay.defaultSceneCount,
      },
    })
  })

  it('通用工具变量段：缺省/形状非法回空、字符串过滤、整工具替换与段内其它工具保留', async () => {
    expect(await getStoredToolVariables('ghost')).toEqual({})
    const path = await settingsFilePath()
    await writeFile(path, YAML.stringify({
      [C().builtinTools.variablesNamespace]: {
        ghost: 'not-a-map',
        keep: { a: '1', b: 2 },
      },
    }), 'utf-8')
    expect(await getStoredToolVariables('ghost')).toEqual({})
    expect(await getStoredToolVariables('keep')).toEqual({ a: '1' })

    await saveStoredToolVariables('ghost', { level: '3', enabled: 'true' })
    expect(await getStoredToolVariables('ghost')).toEqual({ level: '3', enabled: 'true' })
    const doc = await readYamlFile()
    expect(doc?.[C().builtinTools.variablesNamespace]).toMatchObject({
      ghost: { level: '3', enabled: 'true' },
      keep: { a: '1', b: 2 },
    })
  })

  it('内置工具启停意图段：逐工具往返、同段手写键保留、并发保存互不覆盖', async () => {
    const ns = C().builtinTools.settingsNamespace
    // 预置一个工具 + 一段用户手写扩展：保存另一个工具时两者都必须原样保留
    await writeYamlDoc([
      `${ns}:`,
      '  enabled:',
      '    jiang_de_kuai: false',
      '  handWritten: keep-me',
      '',
    ].join('\n'))

    // 并发保存两条不同工具的开关：锁外的「读→改→写」会让后写者以旧快照覆盖前者
    await Promise.all([
      saveBuiltinToolIntent('jiang_de_kuai', true),
      saveBuiltinToolIntent('zhuque', true),
    ])

    expect(await getBuiltinToolIntents()).toEqual({ jiang_de_kuai: true, zhuque: true })
    const doc = await readYamlFile()
    expect(doc?.[ns]).toEqual({
      enabled: { jiang_de_kuai: true, zhuque: true },
      handWritten: 'keep-me',
    })
  })

  it.each([
    ['null', null],
    ['字符串标量', 'enabled'],
    ['数字标量', 1],
    ['布尔标量', false],
    ['数组', ['humanize_text']],
  ])('内置工具 enabled 为%s时按空映射处理并留痕', async (_label, raw) => {
    const ns = C().builtinTools.settingsNamespace
    await writeYamlDoc(YAML.stringify({ [ns]: { enabled: raw } }))

    expect(await getBuiltinToolIntents()).toEqual({})
    expect(h.writeLog).toHaveBeenCalledWith(
      'error',
      'main',
      `settings.yaml 内置工具开关映射形状非法，已按出厂缺省处理：namespace=${ns} key=enabled`,
    )
  })

  it.each(['read-only', 'workspace-write', 'danger-full-access', 'auto'] as const)('审批模式 %s 可持久化并原样读回', async mode => {
    await saveApprovalMode(mode)

    expect(await getApprovalMode()).toBe(mode)
    expect((await readYamlFile())?.[C().approval.settingsNamespace]).toEqual({ mode })
  })

  it('审批模式写入拒绝非法值且不落盘', async () => {
    await expect(saveApprovalMode('unknown' as never)).rejects.toThrow(C().approval.ui.saveFailed)
    expect(await readYamlFile()).toBeNull()
  })

  it('审批模式取值非法时回退出厂模式并留痕', async () => {
    await writeYamlDoc(YAML.stringify({ [C().approval.settingsNamespace]: { mode: 'unknown' } }))

    expect(await getApprovalMode()).toBe(C().approval.defaultMode)
    expect(h.writeLog).toHaveBeenCalledWith(
      'error',
      'main',
      'settings.yaml 审批模式取值非法，已按出厂缺省处理：unknown',
    )
  })

  it('联网搜索段已下线：读写两入口都不存在，settings.yaml 只保留 mcp / builtin-tools / writing / free-search 四段', async () => {
    // 联网工具常驻挂载、可见性按代理工具绑定逐项勾选，不再有总开关段
    const mod = await import('../../../src/main/settings/runtime-settings.js')
    expect('getWebsearchSettings' in mod).toBe(false)
    expect('saveWebsearchSettings' in mod).toBe(false)
    expect('websearchNamespace' in mod).toBe(false)
    // 真源常量里的 namespace 名保留（仅作历史标识），但没有任何读写入口消费它
    expect(C().websearch.settingsNamespace).toBeTruthy()

    // 预置文档只含「联网开关段 + 免密搜索覆盖段」，两段都不是任何写入口的产物
    await writeYamlDoc([
      `${C().websearch.settingsNamespace}:`,
      '  enabled: false',
      `${C().websearch.freeSearch.settingsNamespace}:`,
      '  provider: searxng',
      '',
    ].join('\n'))

    await saveMcpServers({ s1: { command: 'node' } })
    await saveWritingParams({ chapterWords: '2100-2500' })

    const doc = (await readYamlFile()) ?? {}
    // 免密搜索覆盖段仍可被读出复用（联网后端引擎覆盖不受影响）
    expect(await readFreeSearchSettings()).toEqual({ provider: 'searxng' })
    // 遗留的联网开关段既不被写入入口改写也不被清除：整档读-改-写只碰目标 namespace
    expect(doc[C().websearch.settingsNamespace]).toEqual({ enabled: false })
    // 全仓写入入口只有 mcp / writing / free-search（后者只读）三处，故键集恰为这四段
    expect(Object.keys(doc).sort()).toEqual(
      [mcpNamespace(), C().writing.settingsNamespace, C().websearch.freeSearch.settingsNamespace, C().websearch.settingsNamespace].sort()
    )
    expect(await getMcpServers()).toEqual({ s1: { command: 'node' } })
    expect(await getChapterWordsSetting()).toBe('2100-2500')
  })

  it('写队列单次失败不毒化后续写入：根缺失报错后恢复根即可继续保存', async () => {
    h.root = null
    await expect(saveMcpServers({ s1: { command: 'node' } })).rejects.toThrow('工作空间未初始化')

    h.root = dir
    await saveMcpServers({ s2: { command: 'node' } })
    expect(await getMcpServers()).toEqual({ s2: { command: 'node' } })
  })

  it('MCP 与写作参数两写入口共用一条 YAML 写队列：并发保存互不丢段', async () => {
    // 两条入口各自「读全档 → 改本 namespace 段 → 整档写回」；无锁并发时后写者以旧档为基线，
    // 先写者的 namespace 段被整档覆盖丢失（后写者读到的旧档里没有那一段）
    const path = await settingsFilePath()
    await writeFile(path, YAML.stringify({ 'other-ns': { keep: true } }), 'utf-8')

    await Promise.all([
      saveMcpServers({ s1: { command: 'node' } }),
      saveWritingParams({ chapterWords: '2100-2500' }),
    ])

    const doc = await readYamlFile()
    expect(doc?.[mcpNamespace()]).toEqual({ servers: { s1: { command: 'node' } } })
    expect(doc?.[C().writing.settingsNamespace]).toEqual({ [C().writing.chapterWordsKey]: '2100-2500' })
    expect(doc?.['other-ns']).toEqual({ keep: true })
  })

  it('settings.yaml 不可读（路径被目录占位）：读取与写入均失败关闭，不误判为未配置', async () => {
    // 目录占位使 readFile 抛 EISDIR（非 ENOENT）：既不得回退「未配置」，
    // 也不得在读档失败时按空文档整档覆盖（会摧毁用户手写段）
    await mkdir(await settingsFilePath(), { recursive: true })

    await expect(getMcpServers()).rejects.toThrow(/EISDIR|illegal operation on a directory/i)
    await expect(saveMcpServers({ s1: { command: 'node' } })).rejects.toThrow(/EISDIR|illegal operation on a directory/i)
    // 占位目录未被写入通道触碰（无 .bak 备份、无内容改写）
    expect(existsSync(`${await settingsFilePath()}.bak`)).toBe(false)
    expect((await stat(await settingsFilePath())).isDirectory()).toBe(true)
  })

  it('YAML 可解析但顶层为数组：写入先备份 .bak 再拒绝整档覆盖', async () => {
    const path = await settingsFilePath()
    const scalarArray = '- 顶层数组\n- 第二项\n'
    await writeFile(path, scalarArray, 'utf-8')

    await expect(saveMcpServers({ s1: { command: 'node' } })).rejects.toThrow('settings.yaml 文件损坏，已保留原文件并拒绝覆盖')

    // 顶层形状非法（合法 YAML 但非映射）同样不得被整档覆盖：原档与备份都保留
    expect(await readFile(`${path}.bak`, 'utf-8')).toBe(scalarArray)
    expect(await readFile(path, 'utf-8')).toBe(scalarArray)
    expect(h.writeLog).toHaveBeenCalledWith('error', 'main', expect.stringContaining('顶层形状非法'))
  })

  // ── 对外 MCP 服务设置（启停意图 + 运行模式 + 接入认证；出厂缺省关闭/internal/要求令牌）──
  describe('对外 MCP 服务设置段', () => {
    const ns = C().mcpServer.settingsNamespace

    it('出厂缺省为关闭 + internal + 要求令牌：段缺失时按缺省裁决且不写盘（未手动开启过就不占端口）', async () => {
      expect(C().mcpServer.defaultEnabled).toBe(false)
      expect(C().mcpServer.defaultMode).toBe('internal')
      expect(C().mcpServer.defaultRequireAuth).toBe(true)
      expect(await getMcpServerSettings()).toEqual({ enabled: false, mode: 'internal', requireAuth: true })
      expect(existsSync(await settingsFilePath())).toBe(false)
    })

    it('写入启停/模式/认证后往返一致，且只动本段（不碰 MCP 服务器段与其他段）', async () => {
      const path = await settingsFilePath()
      await writeFile(path, YAML.stringify({ 'other-ns': { keep: true }, [mcpNamespace()]: { servers: { s1: { command: 'node' } } } }), 'utf-8')

      await saveMcpServerSettings({ enabled: true, mode: 'external', requireAuth: false })

      expect(await getMcpServerSettings()).toEqual({ enabled: true, mode: 'external', requireAuth: false })
      const doc = await readYamlFile()
      expect(doc?.[ns]).toEqual({ enabled: true, mode: 'external', requireAuth: false })
      expect(doc?.['other-ns']).toEqual({ keep: true })
      expect(await getMcpServers()).toEqual({ s1: { command: 'node' } })

      await saveMcpServerSettings({ enabled: false })
      expect(await getMcpServerSettings()).toEqual({ enabled: false, mode: 'external', requireAuth: false })
    })

    it('形状非法（非布尔/非法模式/非布尔认证）按出厂缺省裁决并留痕，不把非法值当开启或免认证', async () => {
      await writeYamlDoc([`${ns}:`, '  enabled: "yes"', '  mode: both', '  requireAuth: "no"', ''].join('\n'))

      expect(await getMcpServerSettings()).toEqual({ enabled: false, mode: 'internal', requireAuth: true })
      expect(h.writeLog).toHaveBeenCalledWith('error', 'main', expect.stringContaining('启停意图形状非法'))
      expect(h.writeLog).toHaveBeenCalledWith('error', 'main', expect.stringContaining('模式形状非法'))
      expect(h.writeLog).toHaveBeenCalledWith('error', 'main', expect.stringContaining('认证开关形状非法'))
    })

    it('段形状非法（非对象）读取失败关闭抛错：启动路径据此按未开启处理', async () => {
      await writeYamlDoc([`${ns}: true`, ''].join('\n'))
      await expect(getMcpServerSettings()).rejects.toThrow(C().settings.form.transactionCorrupt.replace('{kind}', 'settings.yaml'))
    })
  })

  // ── 模型网关设置（启停 + 外放模型 + 接入边界 + 监听端口）──
  describe('模型网关设置段', () => {
    const ns = C().modelGateway.settingsNamespace
    const defaults = () => ({
      enabled: C().modelGateway.defaultEnabled,
      providerId: '',
      modelId: '',
      requireAuth: C().modelGateway.defaultRequireAuth,
      lan: C().modelGateway.defaultLan,
      port: C().modelGateway.defaultPort,
    })

    it('出厂缺省为关闭 + 回环 + 要求令牌：段缺失时按缺省裁决且不写盘', async () => {
      expect(await getModelGatewaySettings()).toEqual(defaults())
      expect(existsSync(await settingsFilePath())).toBe(false)
    })

    it('完整配置写入后往返一致，且监听者收到 modelGateway namespace', async () => {
      const settings = {
        enabled: true,
        providerId: 'provider-a',
        modelId: 'model-a',
        requireAuth: false,
        lan: true,
        port: 32123,
      }
      const listener = vi.fn()
      const off = onSettingsUpdated(listener)
      try {
        await saveModelGatewaySettings(settings)
        expect(await getModelGatewaySettings()).toEqual(settings)
        expect((await readYamlFile())?.[ns]).toEqual(settings)
        expect(listener).toHaveBeenCalledWith(ns)
      } finally {
        off()
      }
    })

    it('部分 patch 保留同段未提交键、手写键和其它 namespace', async () => {
      await writeYamlDoc(YAML.stringify({
        'other-ns': { keep: true },
        [ns]: {
          enabled: true,
          providerId: 'provider-a',
          modelId: 'model-a',
          requireAuth: false,
          lan: true,
          port: 32123,
          handWritten: 'keep-me',
        },
      }))

      await saveModelGatewaySettings({ port: 40000 })

      expect(await getModelGatewaySettings()).toEqual({
        enabled: true,
        providerId: 'provider-a',
        modelId: 'model-a',
        requireAuth: false,
        lan: true,
        port: 40000,
      })
      const doc = await readYamlFile()
      expect(doc?.[ns]).toEqual({
        enabled: true,
        providerId: 'provider-a',
        modelId: 'model-a',
        requireAuth: false,
        lan: true,
        port: 40000,
        handWritten: 'keep-me',
      })
      expect(doc?.['other-ns']).toEqual({ keep: true })
    })

    it('并发部分 patch 与 MCP 写共用 YAML 队列，互不覆盖', async () => {
      await Promise.all([
        saveModelGatewaySettings({ enabled: true, providerId: 'provider-a' }),
        saveModelGatewaySettings({ modelId: 'model-a', port: 40000 }),
        saveMcpServers({ s1: { command: 'node' } }),
      ])

      expect(await getModelGatewaySettings()).toEqual({ ...defaults(), enabled: true, providerId: 'provider-a', modelId: 'model-a', port: 40000 })
      const doc = await readYamlFile()
      expect(doc?.[ns]).toEqual({ enabled: true, providerId: 'provider-a', modelId: 'model-a', port: 40000 })
      expect(doc?.[mcpNamespace()]).toEqual({ servers: { s1: { command: 'node' } } })
    })

    it('坏 enabled/requireAuth/lan 回退出厂默认并逐项留痕', async () => {
      await writeYamlDoc([`${ns}:`, '  enabled: "yes"', '  requireAuth: "no"', '  lan: 1', ''].join('\n'))

      expect(await getModelGatewaySettings()).toEqual(defaults())
      expect(h.writeLog).toHaveBeenCalledTimes(3)
      expect(h.writeLog).toHaveBeenCalledWith(
        'error',
        'main',
        `模型网关设置形状非法，已按出厂缺省处理：namespace=${ns}`,
      )
    })

    it('坏 providerId/modelId 回退空串，不泄露非字符串值', async () => {
      await writeYamlDoc(YAML.stringify({ [ns]: { providerId: 42, modelId: ['model-a'] } }))

      expect(await getModelGatewaySettings()).toEqual(defaults())
    })

    it.each([
      ['非数字', '32123'],
      ['非整数', 32123.5],
      ['零', 0],
      ['超上限', 65536],
    ])('坏 port（%s）回退出厂默认端口', async (_label, raw) => {
      await writeYamlDoc(YAML.stringify({ [ns]: { port: raw } }))

      expect((await getModelGatewaySettings()).port).toBe(C().modelGateway.defaultPort)
    })

    it.each([1, 65535])('合法 port 边界 %s 写入后原样读回', async port => {
      await saveModelGatewaySettings({ port })

      expect((await getModelGatewaySettings()).port).toBe(port)
      expect((await readYamlFile())?.[ns]).toEqual({ port })
    })
  })

  it('损坏原档备份失败（.bak 路径被目录占用）时留痕并拒绝覆盖', async () => {
    const path = await settingsFilePath()
    await writeFile(path, 'servers: [unclosed', 'utf-8')
    await mkdir(`${path}.bak`, { recursive: true })

    await expect(saveMcpServers({ s1: { command: 'node' } })).rejects.toThrow('settings.yaml 文件损坏且原文件备份失败，已拒绝覆盖')

    expect(h.writeLog).toHaveBeenCalledWith('error', 'main', expect.stringContaining('备份失败，拒绝覆盖'))
    // 原档保持原样：备份失败即无恢复点，覆盖写等于销毁用户手写段
    expect(await readFile(path, 'utf-8')).toBe('servers: [unclosed')
  })
})

describe('宿主监听者广播', () => {
  it('直写通道保存后按 namespace 广播，退订后不再收到', async () => {
    const first = vi.fn()
    const second = vi.fn()
    const offFirst = onSettingsUpdated(first)
    onSettingsUpdated(second)

    await saveMcpServers({ s1: { command: 'node' } })
    expect(first).toHaveBeenCalledWith(mcpNamespace())
    expect(second).toHaveBeenCalledWith(mcpNamespace())

    await saveWritingParams({ chapterWords: '2100-2500' })
    expect(first).toHaveBeenLastCalledWith(C().writing.settingsNamespace)

    offFirst()
    first.mockClear()
    await saveMcpServers({})
    expect(first).not.toHaveBeenCalled()
    expect(second).toHaveBeenLastCalledWith(mcpNamespace())
  })
})
describe('免密搜索覆盖段（free-search namespace）', () => {
  it('段缺失返回空覆盖（出厂引擎/实例地址原样生效）', async () => {
    expect(await readFreeSearchSettings()).toEqual({})
  })

  it('合法键读出；非法值逐条丢弃并留痕，实例地址过滤非串项', async () => {
    await writeYamlDoc([
      'free-search:',
      '  provider: searxng',
      '  bingMarket: 42',
      '  lang: ""',
      '  searxngInstances:',
      '    - http://127.0.0.1:9',
      '    - 17',
      '    - ""',
      '',
    ].join('\n'))

    expect(await readFreeSearchSettings()).toEqual({ provider: 'searxng', searxngInstances: ['http://127.0.0.1:9'] })
    const logged = h.writeLog.mock.calls.map(call => String(call[2] ?? ''))
    expect(logged.some(line => line.includes('bingMarket'))).toBe(true)
    expect(logged.some(line => line.includes('lang'))).toBe(true)
  })

  it('searxngInstances 整体形态非法（非数组）按未配置处理并留痕', async () => {
    await writeYamlDoc(['free-search:', '  searxngInstances: "http://127.0.0.1:9"', ''].join('\n'))

    expect(await readFreeSearchSettings()).toEqual({})
    const logged = h.writeLog.mock.calls.map(call => String(call[2] ?? ''))
    expect(logged.some(line => line.includes('searxngInstances'))).toBe(true)
  })

  it('段本体形状非法（标量/数组）读取失败关闭', async () => {
    await writeYamlDoc(['free-search: searxng', ''].join('\n'))
    await expect(readFreeSearchSettings()).rejects.toThrow(C().settings.form.transactionCorrupt.replace('{kind}', 'settings.yaml'))
  })
})

describe('上下文压缩摘要模型段（inkmind-compaction namespace）', () => {
  it('段缺失 + 出厂空对：跟随会话路由（官方默认）', async () => {
    expect(await getCompactionSummarizer()).toEqual({ provider: '', model: '' })
    expect(existsSync(await settingsFilePath())).toBe(false)
  })

  it('成对配置写入后读回一致（空对 = 恢复跟随路由）', async () => {
    await saveCompactionSummarizer('deepseek-official', 'deepseek-chat')
    expect(await getCompactionSummarizer()).toEqual({ provider: 'deepseek-official', model: 'deepseek-chat' })
    await saveCompactionSummarizer('', '')
    expect(await getCompactionSummarizer()).toEqual({ provider: '', model: '' })
    const doc = await readYamlFile()
    expect(doc?.[C().compaction.settingsNamespace]).toEqual({ summarizationProvider: '', summarizationModel: '' })
  })

  it('半对 / 非字符串按非法形状回退常量配置并留痕（半对不得下发进插件）', async () => {
    await writeYamlDoc([`${C().compaction.settingsNamespace}:`, '  summarizationProvider: deepseek-official', ''].join('\n'))
    expect(await getCompactionSummarizer()).toEqual({ provider: '', model: '' })
    expect(h.writeLog).toHaveBeenCalledWith('error', 'main', expect.stringContaining('摘要模型配置形状非法'))
    await writeYamlDoc([`${C().compaction.settingsNamespace}:`, '  summarizationProvider: 1', '  summarizationModel: 2', ''].join('\n'))
    expect(await getCompactionSummarizer()).toEqual({ provider: '', model: '' })
  })

  it('段缺失时回退出厂/工作空间常量对；段内空对为权威（显式恢复跟随路由）', async () => {
    const original = C()
    const overridden = structuredClone(original) as typeof original
    overridden.dsh.compaction.summarizationProvider = 'const-provider'
    overridden.dsh.compaction.summarizationModel = 'const-model'
    setAppConstants(overridden)
    try {
      expect(await getCompactionSummarizer()).toEqual({ provider: 'const-provider', model: 'const-model' })
      await saveCompactionSummarizer('', '')
      expect(await getCompactionSummarizer()).toEqual({ provider: '', model: '' })
    } finally {
      setAppConstants(original)
    }
  })
})

describe('对外自服务设置段（get_settings / set_setting 的单一映射层）', () => {
  it('工作空间未初始化时设置文件路径直接拒绝（不拼出半截路径）', async () => {
    const previous = h.root
    h.root = null
    try {
      await expect(settingsFilePath()).rejects.toThrow('工作空间未初始化')
    } finally {
      h.root = previous
    }
  })

  it('writing 公开标签写进 inkmind-writing，消费方读到同一值', async () => {
    await savePublicSettingsSection('writing', { [C().writing.chapterWordsKey]: '2000-3000' })
    expect(await getChapterWordsSetting()).toBe('2000-3000')
    expect(await getPublicSettingsSection('writing')).toEqual({ [C().writing.chapterWordsKey]: '2000-3000' })
    const doc = await readYamlFile()
    expect(doc?.[C().writing.settingsNamespace]).toEqual({ [C().writing.chapterWordsKey]: '2000-3000' })
  })

  it('未知键与非法值整单拒绝，不写影子段', async () => {
    await expect(savePublicSettingsSection('writing', { chapterWords: '3000' })).rejects.toThrow('下限-上限')
    await expect(savePublicSettingsSection('writing', { nope: 'x' })).rejects.toThrow('不支持键')
    expect(await getChapterWordsSetting()).toBeNull()
    expect(await readYamlFile()).toBeNull()
  })

  it('builtin-tools 按工具 id 合并开关（不抹掉未提交的既有键）', async () => {
    await saveBuiltinToolIntent('humanize_text', true)
    await savePublicSettingsSection('builtin-tools', { enabled: { detect_ai_text: false } })
    expect(await getBuiltinToolIntents()).toEqual({ humanize_text: true, detect_ai_text: false })
  })

  it('mcp 段走与设置页同源的条目校验：非法条目整单拒绝', async () => {
    await expect(savePublicSettingsSection('mcp', { servers: { bad: { transport: 'stdio' } } })).rejects.toThrow('配置无效')
    await expect(savePublicSettingsSection('mcp', { servers: { bad: '非对象条目' } })).rejects.toThrow('配置无效')
    await savePublicSettingsSection('mcp', { servers: { ok: { command: 'npx', args: ['-y', 'demo'] } } })
    expect(Object.keys(await getMcpServers())).toEqual(['ok'])
  })

  it('mcp 公开读取脱敏 headers/env、保留畸形条目；写回省略凭据字段时保留既有值，显式 {} 才清空', async () => {
    await saveMcpServers({
      secret: { command: 'node', args: ['s.js'], env: { TOKEN: 't' } },
      remote: { transport: 'streamable-http', url: 'https://mcp.example/v1', headers: { Authorization: 'Bearer x' } },
      clean: { command: 'node' },
    })
    // 直写一个非对象条目以覆盖脱敏器的原样透传分支（手工编辑/损坏段形态）
    const path = await settingsFilePath()
    const doc = YAML.parse(await readFile(path, 'utf-8')) as Record<string, unknown>
    const ns = mcpNamespace()
    ;(doc[ns] as { servers: Record<string, unknown> }).servers.malformed = 'raw'
    await writeFile(path, YAML.stringify(doc), 'utf-8')

    const publicSection = await getPublicSettingsSection('mcp')
    const servers = publicSection.servers as Record<string, Record<string, unknown> | string>
    expect(servers.secret).toEqual({ command: 'node', args: ['s.js'] })
    expect(servers.remote).toEqual({ transport: 'streamable-http', url: 'https://mcp.example/v1' })
    expect(servers.clean).toEqual({ command: 'node' })
    expect(servers.malformed).toBe('raw')

    // 回写省略 env/headers：沿用既有凭据
    await savePublicSettingsSection('mcp', {
      servers: {
        secret: { command: 'node', args: ['s2.js'] },
        remote: { transport: 'streamable-http', url: 'https://mcp.example/v1' },
      },
    })
    expect(await getMcpServers()).toEqual({
      secret: { transport: 'stdio', command: 'node', args: ['s2.js'], env: { TOKEN: 't' }, disabled: false },
      remote: { transport: 'streamable-http', url: 'https://mcp.example/v1', headers: { Authorization: 'Bearer x' }, disabled: false },
    })

    // 显式 {}：清空凭据
    await savePublicSettingsSection('mcp', {
      servers: {
        secret: { command: 'node', args: ['s2.js'], env: {} },
        remote: { transport: 'streamable-http', url: 'https://mcp.example/v1', headers: {} },
      },
    })
    expect(await getMcpServers()).toEqual({
      secret: { transport: 'stdio', command: 'node', args: ['s2.js'], env: {}, disabled: false },
      remote: { transport: 'streamable-http', url: 'https://mcp.example/v1', headers: {}, disabled: false },
    })
  })

  it('未知设置段与非法段形状一律中文拒绝', async () => {
    await expect(getPublicSettingsSection('nope')).rejects.toThrow('未知设置段')
    await expect(savePublicSettingsSection('nope', {})).rejects.toThrow('未知设置段')
    await expect(savePublicSettingsSection('builtin-tools', { enabled: [] })).rejects.toThrow('enabled 对象')
    await expect(savePublicSettingsSection('builtin-tools', { enabled: { humanize_text: 'on' } })).rejects.toThrow('布尔值')
    await expect(savePublicSettingsSection('websearch', { provider: '' })).rejects.toThrow('非空字符串')
    await expect(savePublicSettingsSection('websearch', { searxngInstances: ['ok', ''] })).rejects.toThrow('字符串数组')
    await expect(savePublicSettingsSection('mcp', {})).rejects.toThrow('servers 对象')
  })

  it('联网搜索段写入免费搜索覆盖段（provider / bingMarket / lang / searxngInstances）', async () => {
    await savePublicSettingsSection('websearch', {
      provider: 'bing',
      bingMarket: 'zh-CN',
      lang: 'zh',
      searxngInstances: [' http://127.0.0.1:8080 '],
    })
    expect(await readFreeSearchSettings()).toEqual({
      provider: 'bing',
      bingMarket: 'zh-CN',
      lang: 'zh',
      searxngInstances: ['http://127.0.0.1:8080'],
    })
  })

  it('联网搜索段只更新提交的键，不覆盖未提交的同段键', async () => {
    await savePublicSettingsSection('websearch', {
      provider: 'bing',
      bingMarket: 'zh-CN',
      lang: 'zh',
      searxngInstances: ['http://127.0.0.1:8080'],
    })
    await savePublicSettingsSection('websearch', { provider: 'searxng' })
    expect(await readFreeSearchSettings()).toEqual({
      provider: 'searxng',
      bingMarket: 'zh-CN',
      lang: 'zh',
      searxngInstances: ['http://127.0.0.1:8080'],
    })
  })
})


