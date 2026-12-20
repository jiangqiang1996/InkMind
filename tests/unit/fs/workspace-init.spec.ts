/**
 * 工作空间初始化单元测试
 *
 * 测试 getAppConfigDir / getAppConfigPath / initWorkspace / getWorkspaceRoot /
 * readAppConfig / writeAppConfig / migrateWorkspace
 * （ensureWorkspaceStructure 为模块私有函数，经 initWorkspace/migrateWorkspace 间接覆盖）
 * 新契约：选择工作空间时出厂捆绑 defaults/ 一次性种子进工作空间——.inkmind/ 内落全量配置
 * （agent-presets.yml / models.json /
 * agents 四配置 / .seed-marker.json），skills/ 种子全部捆绑技能，工作空间根落 AGENTS.md，
 * 此后工作空间副本即运行时真源；种子标记存在则重启不再种子（用户删除的内容不复活）；
 * workspaceRoot 指向已删除目录（卷仍可达）= 恢复出厂（清空配置，下次启动重新引导选择）；
 * 所在卷不可达（Windows 拔盘/网络盘掉线）= 保留配置并中止启动
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtemp, mkdir, writeFile, readFile, readdir } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir, homedir } from 'node:os'
import { rmWithRetry } from '../../helpers/cleanup'

// Mock electron's app.getPath（与下方 mockWriteJson 一致经 vi.hoisted 获取：mock 工厂引用的变量必须提升，
// 当前惰性箭头引用虽可工作，但直接引用会触发 TDZ/vitest 告警）
const { mockGetPath } = vi.hoisted(() => ({ mockGetPath: vi.fn() }))
vi.mock('electron', () => ({
  app: {
    getPath: (...args: unknown[]) => mockGetPath(...args)
  }
}))

// Mock writeJson to allow controlled failure in migrateWorkspace tests
const { mockWriteJson } = vi.hoisted(() => ({
  mockWriteJson: vi.fn()
}))
vi.mock('../../../src/main/fs/json-ops.js', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../../../src/main/fs/json-ops.js')>()
  mockWriteJson.mockImplementation((...args: Parameters<typeof mod.writeJson>) => mod.writeJson(...args))
  return {
    ...mod,
    writeJson: mockWriteJson
  }
})

// 导入态自愈桩化：正常时零新增零写盘；失败路径由「启动不阻断」用例显式触发
const { mockHeal } = vi.hoisted(() => ({ mockHeal: vi.fn(async () => 0) }))
vi.mock('../../../src/main/fs/novel-ops.js', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../../../src/main/fs/novel-ops.js')>()
  return { ...mod, healStalledImportStates: mockHeal }
})

import {
  getAppConfigDir,
  getAppConfigPath,
  initWorkspace,
  getWorkspaceRoot,
  readAppConfig,
  writeAppConfig,
  migrateWorkspace,
  type InkMindConfig,
} from '../../../src/main/fs/workspace-init'
import {
  listBundledSkills,
  readBundledAgentPresets,
} from '../../../src/main/fs/builtin-defaults'
import { C } from '../../../src/shared/app-config'

// 期望值真源：出厂捆绑 defaults/（代理配置文本与模板全量列表，动态读取不硬编码）
const BUNDLED_AGENT_PRESETS = await readBundledAgentPresets()

/**
 * 断言工作空间已完成一次性出厂种子（新契约的完整落盘集合）：
 * .inkmind/ 全量配置文件 + 种子标记 + 工作空间根 AGENTS.md + skills/ 全部捆绑技能
 */
async function expectFullySeeded(wsRoot: string): Promise<void> {
  const inkmindDir = join(wsRoot, '.inkmind')
  const seededFiles = [
    C().paths.agentPresetsFile,
    C().paths.modelsFile,
    join(C().paths.agentDir, C().paths.toolBindingsFile),
    join(C().paths.agentDir, C().paths.skillBindingsFile),
    join(C().paths.agentDir, C().paths.directoryMappingFile),
    join(C().paths.agentDir, C().paths.scopeMatrixFile),
    C().paths.workspaceSeedMarkerFile,
  ]
  for (const rel of seededFiles) {
    expect(existsSync(join(inkmindDir, rel)), `种子文件缺失: ${rel}`).toBe(true)
  }
  // 工作空间级代理指令种子到工作空间根（AGENTS.md 指令插件的项目根基线）
  expect(existsSync(join(wsRoot, 'AGENTS.md'))).toBe(true)
  // 出厂技能全部种子进 .inkmind/skills/（与 listBundledSkills 捆绑同源断言，勿硬编码技能清单）
  const bundled = await listBundledSkills()
  expect(bundled.length).toBeGreaterThan(0)
  const skillDirs = new Set(
    (await readdir(join(inkmindDir, 'skills'), { withFileTypes: true }))
      .filter(entry => entry.isDirectory())
      .map(entry => entry.name),
  )
  for (const skill of bundled) {
    expect(skillDirs.has(skill.id), `出厂技能未种子: ${skill.id}`).toBe(true)
  }
}

describe('getAppConfigDir', () => {
  it('electron app.getPath 正常时返回 userData 路径', () => {
    mockGetPath.mockReturnValue('/test/userData')
    expect(getAppConfigDir()).toBe('/test/userData')
  })

  it('electron app.getPath 抛出异常时回退到 ~/.inkmind', () => {
    mockGetPath.mockImplementation(() => { throw new Error('not ready') })
    const fallback = join(homedir(), '.inkmind')
    expect(getAppConfigDir()).toBe(fallback)
  })
})

describe('getAppConfigPath', () => {
  it('返回 configDir/config.json', () => {
    mockGetPath.mockReturnValue('/test/userData')
    const result = getAppConfigPath()
    expect(result).toBe(join('/test/userData', 'config.json'))
  })
})

describe('initWorkspace', () => {
  let tmpDir: string

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'workspace-init-test-'))
    mockGetPath.mockReturnValue(tmpDir)
  })

  afterEach(async () => {
    await rmWithRetry(tmpDir)
  })

  it('首次初始化时创建配置文件并种子完整出厂结构', async () => {
    // Set up a workspace root that exists
    const wsRoot = join(tmpDir, 'workspace')
    await mkdir(wsRoot, { recursive: true })

    // Write a config with workspaceRoot set
    const configPath = join(tmpDir, 'config.json')
    await writeFile(configPath, JSON.stringify({ workspaceRoot: wsRoot, novels: [], uiPreferences: {} }), 'utf-8')

    await initWorkspace()

    // 目录结构 + 一次性出厂种子（全量配置文件、全部捆绑技能、AGENTS.md、种子标记）
    expect(existsSync(join(wsRoot, '.inkmind'))).toBe(true)
    expect(existsSync(join(wsRoot, '.inkmind', 'agents'))).toBe(true)
    await expectFullySeeded(wsRoot)
  }, 15_000)

  it('不覆盖已存在的用户定制（种子跳过已存在文件）', async () => {
    const wsRoot = join(tmpDir, 'workspace')
    const inkmindDir = join(wsRoot, '.inkmind')
    await mkdir(inkmindDir, { recursive: true })
    await writeFile(
      join(tmpDir, 'config.json'),
      JSON.stringify({ workspaceRoot: wsRoot, novels: [], uiPreferences: {} }),
      'utf-8',
    )
    // 用户已定制的代理配置文件：初始化不得用出厂种子覆盖（结构合法，配置修复也判完好）
    const customPresets = [
      '- id: inkmind-system-prompt',
      "  name: '@deepseek-ai/dsh-system-prompt'",
      '  config:',
      "    personaSuffix: '我自定义的基础提示词'",
    ].join('\n')
    await writeFile(join(inkmindDir, C().paths.agentPresetsFile), customPresets, 'utf-8')

    await initWorkspace()

    expect(await readFile(join(inkmindDir, C().paths.agentPresetsFile), 'utf-8')).toBe(customPresets)
    // 种子确实发生：其余缺失的出厂文件与种子标记照常落盘
    expect(existsSync(join(inkmindDir, '.seed-marker.json'))).toBe(true)
  }, 15_000)

  it('导入态自愈失败只留 warn 痕，不阻断启动（工作空间照常起）', async () => {
    const wsRoot = join(tmpDir, 'workspace')
    await mkdir(wsRoot, { recursive: true })
    await writeFile(
      join(tmpDir, 'config.json'),
      JSON.stringify({ workspaceRoot: wsRoot, novels: [], uiPreferences: {} }),
      'utf-8',
    )
    mockHeal.mockRejectedValueOnce(new Error('应用配置损坏'))
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})

    await initWorkspace()

    expect(warnSpy).toHaveBeenCalledWith('[workspace-init] 导入态自愈失败（不影响启动）:', expect.any(Error))
    // 自愈失败不影响出厂结构落地
    expect(existsSync(join(wsRoot, '.inkmind'))).toBe(true)
    warnSpy.mockRestore()
  }, 15_000)

  it('自愈正常时不留痕（导入态由 novel-ops 自身用例验真）', async () => {
    const wsRoot = join(tmpDir, 'workspace')
    await mkdir(wsRoot, { recursive: true })
    await writeFile(
      join(tmpDir, 'config.json'),
      JSON.stringify({ workspaceRoot: wsRoot, novels: [], uiPreferences: {} }),
      'utf-8',
    )
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    await initWorkspace()
    expect(mockHeal).toHaveBeenCalled()
    expect(warnSpy).not.toHaveBeenCalledWith(expect.stringContaining('导入态自愈失败'), expect.anything())
    warnSpy.mockRestore()
  }, 15_000)

  it('CLI 初始化不自愈导入态，避免覆盖另一桌面进程的在途导入', async () => {
    const wsRoot = join(tmpDir, 'workspace')
    await mkdir(wsRoot, { recursive: true })
    await writeFile(join(tmpDir, 'config.json'), JSON.stringify({ workspaceRoot: wsRoot, novels: [], uiPreferences: {} }), 'utf-8')
    await initWorkspace({ healImportStates: false })
    expect(mockHeal).not.toHaveBeenCalled()
  }, 15_000)

  it('config.workspaceRoot 指向已删除目录时重置配置且不抛错（跨平台恢复出厂，下次重新引导）', async () => {
    const goneRoot = join(tmpDir, 'deleted-workspace')
    await writeFile(
      join(tmpDir, 'config.json'),
      JSON.stringify({
        workspaceRoot: goneRoot,
        novels: [{ id: 'n1', name: 'Novel 1', path: join(goneRoot, 'n1'), createdAt: '2024-01-01', updatedAt: '2024-01-02' }],
        uiPreferences: { themeVariant: 'dark' },
      }),
      'utf-8',
    )

    await expect(initWorkspace()).resolves.toBeUndefined()

    // 配置被清空回未初始化状态并落盘（workspaceRoot null、novels 空）
    const config = JSON.parse(await readFile(join(tmpDir, 'config.json'), 'utf-8'))
    expect(config.workspaceRoot).toBeNull()
    expect(config.novels).toEqual([])
  })

  it('config.workspaceRoot 所在卷不可达时保留配置并抛中文错误（拔盘/网络盘掉线不得误判为删除）', async () => {
    // 卷根判定只对 Windows 盘符/UNC 形态生效（POSIX 卷根恒为 /），非 Windows 无从构造「卷根 ENOENT」
    if (process.platform !== 'win32') return
    const unusedDrive = ['Z', 'Y', 'X', 'W', 'V', 'U', 'T', 'S', 'R', 'Q', 'P', 'O', 'N', 'M', 'L', 'K', 'J', 'I', 'H', 'G', 'F', 'E', 'D']
      .find(letter => !existsSync(`${letter}:\\`))
    if (!unusedDrive) return
    const goneRoot = `${unusedDrive}:\\novels`
    const original = {
      workspaceRoot: goneRoot,
      novels: [{ id: 'n1', name: 'Novel 1', path: join(goneRoot, 'n1'), createdAt: '2024-01-01', updatedAt: '2024-01-02' }],
      uiPreferences: { themeVariant: 'dark' },
      defaultAuthorName: '作者',
    }
    await writeFile(join(tmpDir, 'config.json'), JSON.stringify(original), 'utf-8')

    await expect(initWorkspace()).rejects.toThrow('暂时不可达')

    // 配置原样保留：卷恢复后直接可用，不得清空 workspaceRoot / novels / 偏好
    expect(JSON.parse(await readFile(join(tmpDir, 'config.json'), 'utf-8'))).toEqual(original)
  })

  it('配置文件不存在时创建默认配置', async () => {
    await initWorkspace()
    const configPath = join(tmpDir, 'config.json')
    expect(existsSync(configPath)).toBe(true)
    const raw = await readFile(configPath, 'utf-8')
    const config = JSON.parse(raw)
    expect(config.workspaceRoot).toBeNull()
    expect(config.novels).toEqual([])
  }, 15_000)

  it('配置文件损坏时抛出错误', async () => {
    await writeFile(join(tmpDir, 'config.json'), 'not valid json{{{', 'utf-8')
    await expect(initWorkspace()).rejects.toThrow('配置文件损坏')
  })

  it('configDir 不存在时自动创建', async () => {
    // Remove tmpDir and let initWorkspace create it
    await rmWithRetry(tmpDir)
    await initWorkspace()
    const configPath = join(tmpDir, 'config.json')
    expect(existsSync(configPath)).toBe(true)
  }, 15_000)
})

describe('getWorkspaceRoot', () => {
  let tmpDir: string

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'workspace-init-test-'))
    mockGetPath.mockReturnValue(tmpDir)
  })

  afterEach(async () => {
    await rmWithRetry(tmpDir)
  })

  it('配置文件存在时返回 workspaceRoot', async () => {
    await writeFile(join(tmpDir, 'config.json'), JSON.stringify({ workspaceRoot: '/my/workspace', novels: [], uiPreferences: {} }), 'utf-8')
    const root = await getWorkspaceRoot()
    expect(root).toBe('/my/workspace')
  })

  it('配置文件不存在时返回 null', async () => {
    const root = await getWorkspaceRoot()
    expect(root).toBeNull()
  })

  it('配置文件损坏时返回 null', async () => {
    await writeFile(join(tmpDir, 'config.json'), 'corrupted', 'utf-8')
    const root = await getWorkspaceRoot()
    expect(root).toBeNull()
  })
})

describe('migrateWorkspace 首次设置（oldRoot 为 null）的种子路径', () => {
  let tmpDir: string

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'workspace-init-test-'))
    mockGetPath.mockReturnValue(tmpDir)
  })

  afterEach(async () => {
    await rmWithRetry(tmpDir)
  })

  it('设置工作空间根目录并种子完整出厂结构', async () => {
    const wsRoot = join(tmpDir, 'new-workspace')
    await migrateWorkspace(null, wsRoot)
    expect(existsSync(join(wsRoot, '.inkmind'))).toBe(true)
    expect(existsSync(join(wsRoot, '.inkmind', 'agents'))).toBe(true)
    expect(existsSync(join(wsRoot, '.inkmind', 'skills'))).toBe(true)
    expect(existsSync(join(wsRoot, '.inkmind', 'local'))).toBe(true)
    // 新契约：出厂数据一次性种子，工作空间副本即运行时真源（全量文件 + 技能 + AGENTS.md + 种子标记）
    await expectFullySeeded(wsRoot)

    const configPath = join(tmpDir, 'config.json')
    const raw = await readFile(configPath, 'utf-8')
    const config = JSON.parse(raw)
    expect(config.workspaceRoot).toBe(wsRoot)
  }, 15_000)

  it('种子内容与出厂捆绑一致：代理配置/模板全量落盘与 local 凭据目录', async () => {
    const wsRoot = join(tmpDir, 'cfg-workspace')
    await migrateWorkspace(null, wsRoot)
    const inkmindDir = join(wsRoot, '.inkmind')
    // 代理配置文件：种子内容与出厂捆绑逐字一致（文本原样复制保留 YAML 注释）
    const presetsPath = join(inkmindDir, C().paths.agentPresetsFile)
    expect(existsSync(presetsPath)).toBe(true)
    expect(await readFile(presetsPath, 'utf-8')).toBe(BUNDLED_AGENT_PRESETS)
    // local/ 凭据目录（用户环境绑定文件与可迁移配置分离）
    expect(existsSync(join(inkmindDir, 'local'))).toBe(true)
  }, 15_000)

  it('覆盖已存在的 workspaceRoot', async () => {
    const wsRoot1 = join(tmpDir, 'ws1')
    const wsRoot2 = join(tmpDir, 'ws2')
    await migrateWorkspace(null, wsRoot1)
    await migrateWorkspace(null, wsRoot2)
    const configPath = join(tmpDir, 'config.json')
    const raw = await readFile(configPath, 'utf-8')
    const config = JSON.parse(raw)
    expect(config.workspaceRoot).toBe(wsRoot2)
  }, 15_000)
})

describe('readAppConfig', () => {
  let tmpDir: string

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'workspace-init-test-'))
    mockGetPath.mockReturnValue(tmpDir)
  })

  afterEach(async () => {
    await rmWithRetry(tmpDir)
  })

  it('正常读取配置文件', async () => {
    await writeFile(join(tmpDir, 'config.json'), JSON.stringify({
      workspaceRoot: '/test',
      novels: [{ id: 'n1', name: 'Novel 1', path: '/test/n1', createdAt: '2024-01-01', updatedAt: '2024-01-02' }],
      uiPreferences: { themeVariant: 'dark' }
    }), 'utf-8')
    const config = await readAppConfig()
    expect(config.workspaceRoot).toBe('/test')
    expect(config.novels).toHaveLength(1)
    expect(config.uiPreferences.themeVariant).toBe('dark')
  })

  it('配置文件不存在时返回默认配置', async () => {
    const config = await readAppConfig()
    expect(config.workspaceRoot).toBeNull()
    expect(config.novels).toEqual([])
    expect(config.uiPreferences).toEqual({})
  })

  it('配置文件缺少 novels 字段时返回空数组', async () => {
    await writeFile(join(tmpDir, 'config.json'), JSON.stringify({ workspaceRoot: '/test' }), 'utf-8')
    const config = await readAppConfig()
    expect(config.novels).toEqual([])
  })
})

describe('writeAppConfig', () => {
  let tmpDir: string

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'workspace-init-test-'))
    mockGetPath.mockReturnValue(tmpDir)
  })

  afterEach(async () => {
    await rmWithRetry(tmpDir)
  })

  it('正常写入配置', async () => {
    const config: InkMindConfig = {
      workspaceRoot: '/test',
      novels: [],
      uiPreferences: { themeVariant: 'light' }
    }
    await writeAppConfig(config)
    const raw = await readFile(join(tmpDir, 'config.json'), 'utf-8')
    const parsed = JSON.parse(raw)
    expect(parsed.workspaceRoot).toBe('/test')
    expect(parsed.uiPreferences.themeVariant).toBe('light')
  })
})

describe('migrateWorkspace', () => {
  let tmpDir: string

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'workspace-init-test-'))
    mockGetPath.mockReturnValue(tmpDir)
  })

  afterEach(async () => {
    await rmWithRetry(tmpDir)
  })

  it('newRoot 为空字符串时抛出错误', async () => {
    await expect(migrateWorkspace(null, '   ')).rejects.toThrow('不能为空')
  })

  it('首次设置工作空间（oldRoot 为 null）', async () => {
    const newRoot = join(tmpDir, 'first-workspace')
    await migrateWorkspace(null, newRoot)
    expect(existsSync(join(newRoot, '.inkmind'))).toBe(true)
    const config = await readAppConfig()
    expect(config.workspaceRoot).toBe(newRoot)
  })

  it('迁移已有小说到新工作空间', async () => {
    const oldRoot = join(tmpDir, 'old-ws')
    const newRoot = join(tmpDir, 'new-ws')

    await mkdir(oldRoot, { recursive: true })
    await mkdir(join(oldRoot, 'myNovel'), { recursive: true })
    await writeFile(join(oldRoot, 'myNovel', 'test.txt'), 'content', 'utf-8')

    await writeFile(join(tmpDir, 'config.json'), JSON.stringify({
      workspaceRoot: oldRoot,
      novels: [{ id: 'myNovel', name: 'myNovel', path: join(oldRoot, 'myNovel'), createdAt: '2024-01-01', updatedAt: '2024-01-01' }],
      uiPreferences: {}
    }), 'utf-8')

    await migrateWorkspace(oldRoot, newRoot)
    expect(existsSync(join(newRoot, 'myNovel'))).toBe(true)
    expect(existsSync(join(oldRoot, 'myNovel'))).toBe(false)
    const config = await readAppConfig()
    expect(config.workspaceRoot).toBe(newRoot)
  })

  it('新旧根仅大小写拼写不同（同一物理目录）：不触发配置目录冲突，仅规范化配置路径', async () => {
    const oldRoot = join(tmpDir, 'Same-Ws')
    const newRoot = join(tmpDir, 'same-ws')
    await mkdir(join(oldRoot, '.inkmind'), { recursive: true })
    await mkdir(join(oldRoot, 'myNovel'), { recursive: true })
    await writeFile(join(oldRoot, 'myNovel', 'test.txt'), 'content', 'utf-8')
    if (!existsSync(newRoot)) return
    await writeFile(join(tmpDir, 'config.json'), JSON.stringify({
      workspaceRoot: oldRoot,
      novels: [{ id: 'myNovel', name: 'myNovel', path: join(oldRoot, 'myNovel'), createdAt: '2024-01-01', updatedAt: '2024-01-01' }],
      uiPreferences: {}
    }), 'utf-8')

    await migrateWorkspace(oldRoot, newRoot)

    expect(existsSync(join(oldRoot, 'myNovel', 'test.txt'))).toBe(true)
    expect(existsSync(join(newRoot, '.inkmind'))).toBe(true)
    const config = await readAppConfig()
    expect(config.workspaceRoot).toBe(newRoot)
    expect(config.novels[0]?.path).toBe(join(oldRoot, 'myNovel'))
  })

  it('迁移失败时回滚', async () => {
    const oldRoot = join(tmpDir, 'old-ws2')
    const newRoot = join(tmpDir, 'new-ws2')

    await mkdir(oldRoot, { recursive: true })
    await mkdir(join(oldRoot, 'novel1'), { recursive: true })
    await writeFile(join(oldRoot, 'novel1', 'file.txt'), 'content', 'utf-8')

    await writeFile(join(tmpDir, 'config.json'), JSON.stringify({
      workspaceRoot: oldRoot,
      novels: [{ id: 'novel1', name: 'novel1', path: join(oldRoot, 'novel1'), createdAt: '2024-01-01', updatedAt: '2024-01-01' }],
      uiPreferences: {}
    }), 'utf-8')

    // 预创建目标小说目录：migrateWorkspace 检测到目标已存在即抛「目标小说目录已存在」，
    // 触发整体回滚（Windows 上目录 rename 到已存在目录同样失败，冲突检测先于底层 rename）
    await mkdir(join(newRoot, 'novel1'), { recursive: true })

    await expect(migrateWorkspace(oldRoot, newRoot)).rejects.toThrow('工作空间迁移失败')

    const config = await readAppConfig()
    expect(config.workspaceRoot).toBe(oldRoot)
    expect(existsSync(join(oldRoot, 'novel1'))).toBe(true)
  })

  it('迁移部分小说后失败时回滚已搬迁的 rename（newRoot 已存在则保留）', async () => {
    const oldRoot = join(tmpDir, 'old-ws3')
    const newRoot = join(tmpDir, 'new-ws3')

    await mkdir(oldRoot, { recursive: true })
    await mkdir(join(oldRoot, 'novelA'), { recursive: true })
    await writeFile(join(oldRoot, 'novelA', 'file.txt'), 'content', 'utf-8')
    await mkdir(join(oldRoot, 'novelB'), { recursive: true })
    await writeFile(join(oldRoot, 'novelB', 'file.txt'), 'content', 'utf-8')

    await writeFile(join(tmpDir, 'config.json'), JSON.stringify({
      workspaceRoot: oldRoot,
      novels: [
        { id: 'novelA', name: 'novelA', path: join(oldRoot, 'novelA'), createdAt: '2024-01-01', updatedAt: '2024-01-01' },
        { id: 'novelB', name: 'novelB', path: join(oldRoot, 'novelB'), createdAt: '2024-01-01', updatedAt: '2024-01-01' }
      ],
      uiPreferences: {}
    }), 'utf-8')

    // 预先创建 novelB 在 newRoot 中以触发冲突（在迁移 novelA 之后）
    await mkdir(join(newRoot, 'novelB'), { recursive: true })

    await expect(migrateWorkspace(oldRoot, newRoot)).rejects.toThrow('工作空间迁移失败')

    // novelA 应被回滚到 oldRoot
    expect(existsSync(join(oldRoot, 'novelA'))).toBe(true)
    const config = await readAppConfig()
    expect(config.workspaceRoot).toBe(oldRoot)
    // newRoot 已预创建 → 回滚路径不清理（仅 !newRootExisted 才 rm），反向钉住「已存在则保留」契约
    expect(existsSync(newRoot)).toBe(true)
  })

  it('迁移失败且 newRoot 未预创建时清理 newRoot', async () => {
    const oldRoot = join(tmpDir, 'old-ws5')
    const newRoot = join(tmpDir, 'new-ws5')

    await mkdir(oldRoot, { recursive: true })
    await mkdir(join(oldRoot, 'novelX'), { recursive: true })
    await writeFile(join(oldRoot, 'novelX', 'file.txt'), 'content', 'utf-8')

    await writeFile(join(tmpDir, 'config.json'), JSON.stringify({
      workspaceRoot: oldRoot,
      novels: [{ id: 'novelX', name: 'novelX', path: join(oldRoot, 'novelX'), createdAt: '2024-01-01', updatedAt: '2024-01-01' }],
      uiPreferences: {}
    }), 'utf-8')

    // Mock writeJson to fail during writeAppConfig call
    mockWriteJson.mockRejectedValueOnce(new Error('write failed'))

    await expect(migrateWorkspace(oldRoot, newRoot)).rejects.toThrow('工作空间迁移失败')

    // newRoot 应被清理掉（因为 newRootExisted 为 false）
    expect(existsSync(newRoot)).toBe(false)
    const config = await readAppConfig()
    expect(config.workspaceRoot).toBe(oldRoot)
  })
})