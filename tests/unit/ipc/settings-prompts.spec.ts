/**
 * 07-settings 新增 IPC 处理器单元测试：代理配置（agent-presets）+ 模板管理
 *
 * 使用真实临时工作空间验证落盘行为（配置集中、文件即真源）。
 * 代理配置真源 = 工作空间 .inkmind/agent-presets.yml（官方 dsh 组合条目形态的 YAML）：
 * GET 全量下发 base/agents/promptMaxLength；SAVE 逐字段校验后经 writeAgentPresetsFile 全量落盘，
 * 断言经 readAgentPresetsFile 读回复核 + YAML 文件内容（行名/行序/字段形态）。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdir, mkdtemp, readFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const handlers = vi.hoisted(() => new Map<string, (...args: unknown[]) => unknown>())

vi.mock('electron', () => ({
  ipcMain: {
    handle: vi.fn((channel: string, handler: (...args: unknown[]) => unknown) => {
      handlers.set(channel, handler)
    })
  }
}))

const { mockGetWorkspaceRoot, mockReadAppConfig, mockReadAppConfigStrict, mockMigrateWorkspace, mockGetAppConfigDir } = vi.hoisted(() => ({
  mockGetWorkspaceRoot: vi.fn(),
  mockReadAppConfig: vi.fn(),
  mockReadAppConfigStrict: vi.fn(),
  mockMigrateWorkspace: vi.fn(),
  mockGetAppConfigDir: vi.fn()
}))

// mock 键与 settings.ts 顶部 workspace-init import 面对齐（getWorkspaceRoot/readAppConfigStrict/
// migrateWorkspace/getAppConfigDir）；readAppConfig（宽容版）由 theme.ts 只读路径导入，一并提供。
// resetAgentDefaults 已删除：恢复默认改由 settings.ts 直调 workspace-seed.reseedAgentConfig（真实 fs）
vi.mock('../../../src/main/fs/workspace-init.js', () => ({
  getWorkspaceRoot: mockGetWorkspaceRoot,
  readAppConfig: mockReadAppConfig,
  readAppConfigStrict: mockReadAppConfigStrict,
  migrateWorkspace: mockMigrateWorkspace,
  getAppConfigDir: mockGetAppConfigDir
}))

import { registerSettingsIpc } from '../../../src/main/ipc/settings.js'
import { readAgentPresetsFile } from '../../../src/main/agent/agent-presets.js'
import {
  AGENT_PRESET_ROW,
  PERSONA_ROW,
  SYSTEM_PROMPT_ROW,
} from '../../../src/main/fs/agent-presets-format.js'
import { agentIds, type AgentPersonaConfig } from '../../../src/shared/types/agent.js'
import { C } from '../../../src/shared/app-config.js'
import type { WindowManager } from '../../../src/main/window-manager.js'
import { rmWithRetry } from '../../helpers/cleanup'

const WRITER = C().agents.novelWriterId
const GENERAL = C().agents.novelGeneralId

interface AgentPresetsGetResult {
  base: string
  agents: Record<string, AgentPersonaConfig>
  promptMaxLength: number
}

describe('settings agent-presets / template IPC', () => {
  let wsRoot: string
  let inkmindDir: string
  let presetsPath: string

  beforeEach(async () => {
    handlers.clear()
    vi.clearAllMocks()
    wsRoot = await mkdtemp(join(tmpdir(), 'inkmind-settings-presets-'))
    inkmindDir = join(wsRoot, '.inkmind')
    presetsPath = join(inkmindDir, C().paths.agentPresetsFile)
    // 模板保存要经 assertStageAgentsRegistered → listCustomAgents，其路径围栏以 .inkmind 为根逐段 lstat：
    // 根目录须真实存在（种子/结构创建在工作空间初始化阶段，此处显式补齐以满足围栏前置条件）
    await mkdir(inkmindDir, { recursive: true })
    mockGetWorkspaceRoot.mockResolvedValue(wsRoot)
    // 桩对象仅用于注册处理器；本文件只测代理配置/模板落盘，不触发窗口逻辑（仓库测试桩统一以 as unknown as WindowManager 转型）
    registerSettingsIpc({ closeNovelWindow: vi.fn() } as unknown as WindowManager)
  })

  afterEach(async () => {
    await rmWithRetry(wsRoot)
  })

  function getHandler(channel: string) {
    const handler = handlers.get(channel)
    if (!handler) throw new Error(`Handler not found for channel: ${channel}`)
    return handler
  }

  const presetsGet = () => getHandler(C().ipcChannels.SETTINGS_AGENT_PRESETS_GET)
  const presetsSave = () => getHandler(C().ipcChannels.SETTINGS_AGENT_PRESETS_SAVE)

  describe('settings:agent-presets:get / save', () => {
    it('空工作空间回退出厂默认（全部内置代理 persona 齐全，含 general）', async () => {
      const result = await presetsGet()({}, undefined) as AgentPresetsGetResult
      expect(typeof result.base).toBe('string')
      expect(result.base.length).toBeGreaterThan(0)
      expect(result.promptMaxLength).toBe(C().misc.promptMaxLength)
      expect(Object.keys(result.agents).sort()).toEqual([...agentIds()].sort())
      expect(result.agents[GENERAL]!.prefix.length).toBeGreaterThan(0)
    })

    it('保存基础提示词与代理人设后全量落盘 agent-presets.yml 并可读回', async () => {
      await presetsSave()({}, {
        base: '新的基础提示词',
        agents: {
          [WRITER]: { prefix: '写作人设' },
          [GENERAL]: { prefix: '通用人设', suffix: '收尾补充', complete: true, includeRuntimeContext: false },
        },
      })
      // YAML 文件内容断言：官方组合条目形态（系统提示词行 + 逐代理预设行 + persona 行），
      // 且为序列化全量替换（出厂注释头与未提交条目不再保留）
      const raw = await readFile(presetsPath, 'utf-8')
      expect(raw.startsWith('- id: inkmind-system-prompt')).toBe(true)
      expect(raw).toContain(SYSTEM_PROMPT_ROW)
      expect(raw).toContain(`- id: inkmind-agent-${WRITER}`)
      expect(raw).toContain(AGENT_PRESET_ROW)
      expect(raw).toContain(PERSONA_ROW)
      expect(raw).toContain('新的基础提示词')
      expect(raw).toContain('写作人设')
      expect(raw).not.toContain('墨灵代理配置')
      // 落盘后经加载器复核：base 与 persona 字段（缺省值补齐）逐项往返一致
      const config = await readAgentPresetsFile(inkmindDir)
      expect(config.base).toBe('新的基础提示词')
      expect(config.agents).toEqual({
        [WRITER]: { prefix: '写作人设', suffix: '', complete: false, includeRuntimeContext: true },
        [GENERAL]: { prefix: '通用人设', suffix: '收尾补充', complete: true, includeRuntimeContext: false },
      })
      // agents 为全量替换：未提交的其余内置代理条目全部移除
      expect(Object.keys(config.agents).sort()).toEqual([WRITER, GENERAL].sort())

      const result = await presetsGet()({}, undefined) as AgentPresetsGetResult
      expect(result.base).toBe('新的基础提示词')
      expect(result.agents[WRITER]!.prefix).toBe('写作人设')
    })

    it('仅保存 base 时保留现有 agents（缺省基线 = 出厂全量映射）', async () => {
      await presetsSave()({}, { base: '仅换基础' })
      const config = await readAgentPresetsFile(inkmindDir)
      expect(config.base).toBe('仅换基础')
      expect(Object.keys(config.agents).sort()).toEqual([...agentIds()].sort())
    })

    it('仅保存 agents 时保留现有 base，且全量替换代理映射', async () => {
      await presetsSave()({}, { agents: { [WRITER]: { prefix: 'x' } } })
      const config = await readAgentPresetsFile(inkmindDir)
      expect(config.base.length).toBeGreaterThan(0)
      expect(Object.keys(config.agents)).toEqual([WRITER])
    })

    it('空白 prefix 合法（该代理仅保留全局基础），两个开关缺省取官方缺省值', async () => {
      await presetsSave()({}, { agents: { [WRITER]: { prefix: '   ' } } })
      const config = await readAgentPresetsFile(inkmindDir)
      expect(config.agents[WRITER]).toEqual({ prefix: '   ', suffix: '', complete: false, includeRuntimeContext: true })
    })

    it('空基础提示词被拒绝（纯空白/非字符串），且不落盘', async () => {
      const handler = presetsSave()
      await expect(handler({}, { base: '   ' })).rejects.toThrow('全局基础提示词不能为空')
      await expect(handler({}, { base: 123 })).rejects.toThrow('全局基础提示词不能为空')
      expect(existsSync(presetsPath)).toBe(false)
    })

    it('基础提示词超长被拒绝（上限取常量真源）', async () => {
      await expect(presetsSave()({}, { base: 'x'.repeat(C().misc.promptMaxLength + 1) }))
        .rejects.toThrow('全局基础提示词超出长度上限')
      expect(existsSync(presetsPath)).toBe(false)
    })

    it('agents 非对象（null/字符串/数组）一律拒绝', async () => {
      const handler = presetsSave()
      await expect(handler({}, { agents: null })).rejects.toThrow('代理 persona 必须为对象')
      await expect(handler({}, { agents: 'x' })).rejects.toThrow('代理 persona 必须为对象')
      await expect(handler({}, { agents: [] })).rejects.toThrow('代理 persona 必须为对象')
      expect(existsSync(presetsPath)).toBe(false)
    })

    it('persona 条目非对象、未知代理、字段类型错各自点名拒绝', async () => {
      const handler = presetsSave()
      await expect(handler({}, { agents: { [WRITER]: 123 } })).rejects.toThrow(`代理 persona 必须为对象：${WRITER}`)
      await expect(handler({}, { agents: { hacker: { prefix: 'x' } } })).rejects.toThrow('未知代理：hacker')
      await expect(handler({}, { agents: { [WRITER]: { prefix: 123 } } }))
        .rejects.toThrow(`代理 persona.prefix 必须为字符串：${WRITER}`)
      await expect(handler({}, { agents: { [WRITER]: { suffix: 123 } } }))
        .rejects.toThrow(`代理 persona.suffix 必须为字符串：${WRITER}`)
      await expect(handler({}, { agents: { [WRITER]: { complete: 'yes' } } }))
        .rejects.toThrow(`代理 persona.complete 必须为布尔：${WRITER}`)
      await expect(handler({}, { agents: { [WRITER]: { includeRuntimeContext: 1 } } }))
        .rejects.toThrow(`代理 persona.includeRuntimeContext 必须为布尔：${WRITER}`)
      expect(existsSync(presetsPath)).toBe(false)
    })

    it('persona 段超长时点名拒绝（身份段/收尾段各自上限）', async () => {
      const handler = presetsSave()
      const tooLong = 'x'.repeat(C().misc.promptMaxLength + 1)
      await expect(handler({}, { agents: { [WRITER]: { prefix: tooLong } } }))
        .rejects.toThrow(`代理身份段超出长度上限：${WRITER}`)
      await expect(handler({}, { agents: { [WRITER]: { suffix: tooLong } } }))
        .rejects.toThrow(`代理收尾段超出长度上限：${WRITER}`)
      expect(existsSync(presetsPath)).toBe(false)
    })

    it('保存参数非对象时拒绝（代理配置参数无效）', async () => {
      await expect(presetsSave()({}, undefined)).rejects.toThrow('代理配置参数无效')
      await expect(presetsSave()({}, 'x')).rejects.toThrow('代理配置参数无效')
    })

    it('未携带任何字段：空保存直接返回成功且不触碰代理配置文件', async () => {
      const result = await presetsSave()({}, {})
      expect(result).toEqual({ success: true })
      expect(existsSync(presetsPath)).toBe(false)
    })
  })

})
