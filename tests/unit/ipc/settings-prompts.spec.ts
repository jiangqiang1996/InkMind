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
import { readBundledPipelineTemplates } from '../../../src/main/fs/builtin-defaults.js'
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

// 模板与流水线定义同构（区块树）：applicableModes / stages 阶段序列模型已退役，
// 生产唯一契约是 blocks（task/loop/group 三形态嵌套）。
const VALID_TEMPLATE = {
  id: 'tpl-ipc-test',
  name: 'IPC 测试模板',
  description: '描述',
  blocks: [
    {
      kind: 'task',
      id: 'task-1',
      goal: '写正文',
      agentId: 'writer',
      writes: ['正文/0001-开端.txt'],
      enabled: true,
    },
  ],
}

// 代理 ID 真源（agents.labels 键派生）：测试数据不硬编码字面量
const WRITER = C().agents.writerId
const GENERAL = C().agents.generalId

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

  describe('settings:template:save / delete', () => {
    it('保存模板后全量落盘 pipeline-templates.json 并可查询', async () => {
      const result = await getHandler('settings:template:save')({}, VALID_TEMPLATE) as { template: { id: string } }
      expect(result.template.id).toBe('tpl-ipc-test')
      // 全量文件模型：工作空间文件缺失时以出厂列表为基线，保存 = 出厂全量 + 新模板（追加末尾）整体重写 { templates: [...] }
      const raw = JSON.parse(await readFile(join(wsRoot, '.inkmind', 'pipeline-templates.json'), 'utf-8')) as { templates: Array<{ id: string }> }
      expect(Array.isArray(raw.templates)).toBe(true)
      expect(raw.templates[raw.templates.length - 1].id).toBe('tpl-ipc-test')
      const factoryIds = (await readBundledPipelineTemplates()).map(t => t.id)
      for (const id of factoryIds) expect(raw.templates.some(t => t.id === id)).toBe(true)
    })

    it('非法模板被拒绝', async () => {
      await expect(getHandler('settings:template:save')({}, { ...VALID_TEMPLATE, id: '非法 id' }))
        .rejects.toThrow('模板 ID 无效')
    })

    it('旧阶段序列模型（stages）不再被接受：模板必须走区块树', async () => {
      // stages 不再是兜底入口：只有 stages 的模板按「区块参数无效」拒绝，不回退阶段序列
      const { blocks: _blocks, ...withoutBlocks } = VALID_TEMPLATE
      await expect(getHandler('settings:template:save')({}, { ...withoutBlocks, stages: [{ id: 's1', agentId: 'writer', label: '阶段一', instruction: '写正文' }] }))
        .rejects.toThrow('区块参数无效')
      // 携带 stages 的模板照常按 blocks 保存，stages 被静默丢弃（不得落进磁盘形成第二个真源）
      const result = await getHandler('settings:template:save')({}, {
        ...VALID_TEMPLATE, stages: [{ id: 's1', agentId: 'writer', label: '阶段一', instruction: '写正文' }],
      }) as { template: Record<string, unknown> }
      expect(result.template).not.toHaveProperty('stages')
      const raw = JSON.parse(await readFile(join(wsRoot, '.inkmind', 'pipeline-templates.json'), 'utf-8')) as { templates: Array<Record<string, unknown>> }
      expect(raw.templates.at(-1)).not.toHaveProperty('stages')
      expect(raw.templates.at(-1)?.blocks).toHaveLength(1)
    })

    it('空白骨架模板合法：零区块树可保存（作者自建全部区块）', async () => {
      const result = await getHandler('settings:template:save')({}, { ...VALID_TEMPLATE, id: 'tpl-blank', blocks: [] }) as { template: { blocks: unknown[] } }
      expect(result.template.blocks).toEqual([])
      const raw = JSON.parse(await readFile(join(wsRoot, '.inkmind', 'pipeline-templates.json'), 'utf-8')) as { templates: Array<{ id: string; blocks: unknown[] }> }
      expect(raw.templates.find(t => t.id === 'tpl-blank')?.blocks).toEqual([])
    })

    it('区块形态非法 / 代理不在注册表时拒绝落盘', async () => {
      await expect(getHandler('settings:template:save')({}, {
        ...VALID_TEMPLATE, blocks: [{ kind: 'stage', id: 'task-1', label: 'x' }],
      })).rejects.toThrow('区块形态无效')
      // 代理 id 形态非法：同步校验即拒（任务区块代理无效）
      await expect(getHandler('settings:template:save')({}, {
        ...VALID_TEMPLATE,
        blocks: [{ ...VALID_TEMPLATE.blocks[0], agentId: '非法 代理' }],
      })).rejects.toThrow('任务区块代理无效')
      // 形态合法但未注册：成员资格在异步入口裁决（内置 labels 键集 ∪ 自定义注册表）
      await expect(getHandler('settings:template:save')({}, {
        ...VALID_TEMPLATE,
        blocks: [{ ...VALID_TEMPLATE.blocks[0], agentId: 'hacker' }],
      })).rejects.toThrow('区块代理无效: hacker')
      expect(existsSync(join(wsRoot, '.inkmind', 'pipeline-templates.json'))).toBe(false)
    })

    it('删除唯一用户模板后文件保留且列表回到出厂全量', async () => {
      await getHandler('settings:template:save')({}, VALID_TEMPLATE)
      const result = await getHandler('settings:template:delete')({}, { id: 'tpl-ipc-test' }) as { deleted: boolean }
      expect(result.deleted).toBe(true)
      // 全量文件模型：删除 = 移除条目后全量重写；文件保留（回退出厂仅发生在文件缺失/损坏时）
      const templatesPath = join(wsRoot, '.inkmind', 'pipeline-templates.json')
      expect(existsSync(templatesPath)).toBe(true)
      const raw = JSON.parse(await readFile(templatesPath, 'utf-8')) as { templates: Array<{ id: string }> }
      expect(raw.templates.some(t => t.id === 'tpl-ipc-test')).toBe(false)
      // 保存时物化的出厂模板全部保留：文件内剩余列表恰为出厂全量集合
      const factoryIds = (await readBundledPipelineTemplates()).map(t => t.id).sort()
      expect(raw.templates.map(t => t.id).sort()).toEqual(factoryIds)
    })

    it('删除参数无效时抛错', async () => {
      await expect(getHandler('settings:template:delete')({}, {})).rejects.toThrow('模板删除参数无效')
    })
  })
})
