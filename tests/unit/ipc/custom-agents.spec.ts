/**
 * 自定义代理 CRUD IPC（settings:customagent:list/save/delete）单元测试。
 *
 * 校验与落盘真源（fs/custom-agent-store.ts）接入真实实现 + 真实临时工作空间：
 * 断言面为 IPC 的中文失败回执、注册表可见性（LIST 观测）与跨窗口广播契约。
 * 删除引用防护以真实 .inkmind/pipeline-templates.json 与 <novel>/.inkmind/pipelines/*.json 为输入，
 * fail-closed 口径：扫描未覆盖全部来源（目录列举/文件读取/JSON 解析故障、templates 非数组、工作空间根缺失）
 * 一律留痕并阻止删除并回传中文原因；仅「目录不存在」与「模板文件缺失」属正常态不阻断。
 * store 侧路径围栏以 .inkmind 为根，故每个用例的工作空间需先建出该配置目录（生产由 ensureWorkspaceStructure 保证）。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { join } from 'node:path'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import type { WindowManager } from '../../../src/main/window-manager.js'
import { C } from '../../../src/shared/app-config.js'
import { INKMIND_DIR } from '../../../src/shared/protocol.js'
import { rmWithRetry } from '../../helpers/cleanup'

// handler 返回类型各通道不同：调用点按通道自报结构（测试 seam 的窄化断言）
const handlers = vi.hoisted(() => new Map<string, (...args: unknown[]) => unknown>())

vi.mock('electron', () => ({
  ipcMain: {
    handle: vi.fn((channel: string, handler: (...args: unknown[]) => unknown) => {
      handlers.set(channel, handler)
    })
  }
}))

const { mockGetWorkspaceRoot, configPathState } = vi.hoisted(() => ({ mockGetWorkspaceRoot: vi.fn(), configPathState: { path: '' } }))
vi.mock('../../../src/main/fs/workspace-init.js', () => ({
  getWorkspaceRoot: mockGetWorkspaceRoot,
  // 引用清单的展示名通道：指向本次临时工作空间下的应用配置（novels 记录真源）
  getAppConfigPath: () => configPathState.path,
}))

const { mockWriteLog } = vi.hoisted(() => ({ mockWriteLog: vi.fn() }))
vi.mock('../../../src/main/logger.js', () => ({ writeLog: mockWriteLog }))

/** 目录列举失败（权限/占用/IO）在真实 FS 上无法稳定构造：仅对 readdir 注入故障，
 *  其余 fs 调用保持真实（store 的读改写与临时工作空间同源）。
 *  failNextReaddir 命中首次调用（小说根目录列举）；failReaddirPaths 按路径后缀精确命中
 *  （各小说下的 <novel>/.inkmind/pipelines 子目录列举，两者是不同分支） */
const fsFault = vi.hoisted(() => ({ failNextReaddir: false, failReaddirPaths: [] as string[] }))
vi.mock('node:fs/promises', async importOriginal => {
  const mod = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...mod,
    readdir: (async (...args: Parameters<typeof mod.readdir>) => {
      if (fsFault.failNextReaddir) {
        fsFault.failNextReaddir = false
        throw Object.assign(new Error('EBUSY: 目录被占用'), { code: 'EBUSY' })
      }
      const target = String(args[0])
      if (fsFault.failReaddirPaths.some(suffix => target.endsWith(suffix))) {
        throw Object.assign(new Error('EBUSY: 目录被占用'), { code: 'EBUSY' })
      }
      return mod.readdir(...args)
    }) as typeof mod.readdir
  }
})

import { registerCustomAgentsIpc } from '../../../src/main/ipc/custom-agents.js'

const broadcast = vi.fn()
const mockWindowManager = { broadcastRendererConfigChanged: broadcast } as unknown as WindowManager

const MESSAGES = () => C().customAgent.messages

type AgentRow = { id: string; name: string; instructions: string; scope: string }
type ListResponse = { success: boolean; agents: AgentRow[]; reason?: string }
type SaveResponse = { success: boolean; agent?: AgentRow; reason?: string }
type DeleteResponse = { success: boolean; reason?: string }

/** 取注册的 handler：返回类型按通道自报（handlers 表存的是宽签名，调用点收窄到该通道契约） */
function getHandler<T>(channel: string): (...args: unknown[]) => Promise<T> {
  const handler = handlers.get(channel)
  if (!handler) throw new Error(`Handler not found for channel: ${channel}`)
  return handler as (...args: unknown[]) => Promise<T>
}

const listAgents = () => getHandler<ListResponse>(C().ipcChannels.SETTINGS_CUSTOMAGENT_LIST)()
const saveAgent = (data: unknown) => getHandler<SaveResponse>(C().ipcChannels.SETTINGS_CUSTOMAGENT_SAVE)({}, data)
const deleteAgent = (data: unknown) => getHandler<DeleteResponse>(C().ipcChannels.SETTINGS_CUSTOMAGENT_DELETE)({}, data)

/** 合法草稿（上限/形态真源 fs/custom-agent-store.validateDraft）：按用例覆盖字段 */
function draft(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'my-agent',
    name: '我的代理',
    description: '用于测试的自定义代理',
    instructions: '按我的风格写作',
    tools: [],
    skills: [],
    permissions: { read: [], write: [] },
    modelId: null,
    scope: 'novel',
    mcpTools: true,
    ...overrides
  }
}

let workspaceRoot: string
let inkmindDir: string

/** 播种一本小说的流水线定义目录（<novel>/.inkmind/pipelines/） */
async function seedPipelineDir(novel: string): Promise<string> {
  const dir = join(workspaceRoot, novel, INKMIND_DIR, C().paths.pipelinesDir)
  await mkdir(dir, { recursive: true })
  return dir
}

/** 播种工作空间模板文件（.inkmind/pipeline-templates.json）；字符串入参按原文落盘（损坏 JSON 用） */
async function seedTemplates(value: unknown): Promise<void> {
  await mkdir(inkmindDir, { recursive: true })
  await writeFile(join(inkmindDir, C().paths.pipelineTemplatesFile), typeof value === 'string' ? value : JSON.stringify(value), 'utf-8')
}

function pipelineJson(name: string | undefined, agentId: string): string {
  return JSON.stringify({
    ...(name === undefined ? {} : { name }),
    blocks: [{ kind: 'task', id: 't1', label: '任务', agentId, instruction: '做点事', reads: [], checks: [] }],
  })
}

beforeEach(async () => {
  handlers.clear()
  vi.clearAllMocks()
  fsFault.failNextReaddir = false
  fsFault.failReaddirPaths = []
  workspaceRoot = await mkdtemp(join(tmpdir(), 'inkmind-custom-agents-'))
  inkmindDir = join(workspaceRoot, INKMIND_DIR)
  configPathState.path = join(workspaceRoot, 'config.json')
  // store 的 canonical 围栏以 .inkmind 为根：根目录不存在时读取侧直接判失败（真实工作空间由 ensureWorkspaceStructure 建出）
  await mkdir(inkmindDir, { recursive: true })
  mockGetWorkspaceRoot.mockResolvedValue(workspaceRoot)
  registerCustomAgentsIpc(mockWindowManager)
})

afterEach(async () => {
  await rmWithRetry(workspaceRoot)
})

describe('settings:customagent:list', () => {
  it('工作空间未初始化时返回失败回执（空清单 + 中文原因）', async () => {
    mockGetWorkspaceRoot.mockResolvedValue(null)
    await expect(listAgents()).resolves.toEqual({
      success: false,
      agents: [],
      reason: C().uiMessages.workspaceNotReady
    })
  })

  it('空工作空间返回成功空清单', async () => {
    await expect(listAgents()).resolves.toEqual({ success: true, agents: [] })
  })

  it('保存后清单可见（真实落盘记录经 LIST 回读）', async () => {
    await saveAgent({ agent: draft() })
    const result = await listAgents()
    expect(result.success).toBe(true)
    expect(result.agents).toHaveLength(1)
    expect(result.agents[0]).toMatchObject({ id: 'my-agent', name: '我的代理', scope: 'novel' })
  })
})

describe('settings:customagent:save', () => {
  it('入参非对象、agent 缺失或非对象时返回失败回执且不广播', async () => {
    for (const payload of [null, [], {}, { agent: 'x' }, { agent: [] }]) {
      await expect(saveAgent(payload)).resolves.toEqual({ success: false, reason: MESSAGES().invalidInput })
    }
    expect(broadcast).not.toHaveBeenCalled()
    expect((await listAgents()).agents).toEqual([])
  })

  it('ID 撞内置代理时拒绝落盘并回传 store 中文原因', async () => {
    const result = await saveAgent({ agent: draft({ id: C().agents.generalId }) })
    expect(result).toEqual({ success: false, reason: MESSAGES().duplicateId })
    expect(broadcast).not.toHaveBeenCalled()
    expect((await listAgents()).agents).toEqual([])
  })

  it('名称为空时拒绝', async () => {
    await expect(saveAgent({ agent: draft({ name: '   ' }) })).resolves.toEqual({ success: false, reason: MESSAGES().invalidName })
  })

  it('新建成功：返回落盘记录并广播 customAgents', async () => {
    const result = await saveAgent({ agent: draft() })
    expect(result.success).toBe(true)
    expect(result.agent).toMatchObject({ id: 'my-agent', name: '我的代理', instructions: '按我的风格写作' })
    expect(broadcast).toHaveBeenCalledTimes(1)
    expect(broadcast).toHaveBeenCalledWith({ kind: 'customAgents' })
  })

  it('改名（originalId）：新 ID 生效、旧 ID 从注册表消失', async () => {
    await saveAgent({ agent: draft({ id: 'old-agent' }) })
    const renamed = await saveAgent({ agent: draft({ id: 'new-agent' }), originalId: 'old-agent' })
    expect(renamed.success).toBe(true)
    expect((await listAgents()).agents.map(agent => agent.id)).toEqual(['new-agent'])
  })

  it('originalId 为空白串按新建口径（同 ID 重复即拒绝）', async () => {
    await saveAgent({ agent: draft({ id: 'dup-agent' }) })
    await expect(saveAgent({ agent: draft({ id: 'dup-agent' }), originalId: '   ' }))
      .resolves.toEqual({ success: false, reason: MESSAGES().duplicateId })
  })
})

describe('settings:customagent:delete', () => {
  it('无引用时删除成功并广播 customAgents', async () => {
    await saveAgent({ agent: draft() })
    broadcast.mockClear()
    await expect(deleteAgent({ id: 'my-agent' })).resolves.toEqual({ success: true })
    expect(broadcast).toHaveBeenCalledWith({ kind: 'customAgents' })
    expect((await listAgents()).agents).toEqual([])
  })

  it('小说流水线引用时拒绝删除并列出引用方名称', async () => {
    await saveAgent({ agent: draft() })
    const dir = await seedPipelineDir('小说甲')
    await writeFile(join(dir, '开篇.json'), pipelineJson('开篇流水线', 'my-agent'), 'utf-8')
    broadcast.mockClear()

    const result = await deleteAgent({ id: 'my-agent' })
    expect(result.success).toBe(false)
    expect(result.reason).toContain('小说 小说甲 流水线「开篇流水线」')
    expect(broadcast).not.toHaveBeenCalled()
    expect((await listAgents()).agents).toHaveLength(1)
  })

  it('流水线缺少名称字段时以目录标签列出引用方', async () => {
    await saveAgent({ agent: draft() })
    const dir = await seedPipelineDir('小说乙')
    await writeFile(join(dir, '无名.json'), pipelineJson(undefined, 'my-agent'), 'utf-8')

    const result = await deleteAgent({ id: 'my-agent' })
    expect(result.success).toBe(false)
    expect(result.reason).toContain('小说 小说乙 流水线')
    expect(result.reason).not.toContain('「')
  })

  it('模板文件引用时拒绝删除（名称缺失以 ? 占位）', async () => {
    await saveAgent({ agent: draft() })
    await seedTemplates({
      templates: [
        { name: '模板甲', blocks: [{ kind: 'task', agentId: 'my-agent' }] },
        { blocks: [{ kind: 'task', agentId: 'my-agent' }] },
      ],
    })

    const result = await deleteAgent({ id: 'my-agent' })
    expect(result.success).toBe(false)
    expect(result.reason).toContain('模板「模板甲」')
    expect(result.reason).toContain('模板「?」')
  })

  it('嵌套分区（分组 / 循环）里的任务区块同样命中引用（递归扫描区块树）', async () => {
    await saveAgent({ agent: draft() })
    const dir = await seedPipelineDir('小说壬')
    await writeFile(join(dir, '嵌套.json'), JSON.stringify({
      name: '嵌套流水线',
      blocks: [{
        kind: 'group', id: 'g1', label: '组', mode: 'sequence',
        children: [{
          kind: 'loop', id: 'l1', label: '循环', source: { kind: 'chapters', from: 'outline' },
          children: [{ kind: 'task', id: 't1', label: '任务', agentId: 'my-agent', instruction: '做点事', reads: [], checks: [] }],
        }],
      }],
    }), 'utf-8')

    const result = await deleteAgent({ id: 'my-agent' })
    expect(result.success).toBe(false)
    expect(result.reason).toContain('小说 小说壬 流水线「嵌套流水线」')
    expect((await listAgents()).agents).toHaveLength(1)
  })

  it('引用清单按小说记录里的展示名拼文案（目录名是随机 ID，用户看不懂）', async () => {
    await saveAgent({ agent: draft() })
    const dir = await seedPipelineDir('novel-a1b2c3d4')
    await writeFile(join(dir, '开篇.json'), pipelineJson('开篇流水线', 'my-agent'), 'utf-8')
    await writeFile(configPathState.path, JSON.stringify({
      novels: [{
        id: 'novel-a1b2c3d4',
        name: '甲之书',
        path: join(workspaceRoot, 'novel-a1b2c3d4'),
        createdAt: '2026-01-01T00:00:00.000Z',
        lastOpenedAt: null,
        chapterCount: 0,
      }],
    }), 'utf-8')

    const result = await deleteAgent({ id: 'my-agent' })
    expect(result.success).toBe(false)
    expect(result.reason).toContain('小说 甲之书 流水线「开篇流水线」')
    expect(result.reason).not.toContain('novel-a1b2c3d4')
  })

  it('入参 ID 带首尾空白仍受引用防护约束（与扫描/删除同一规范化 ID）', async () => {
    await saveAgent({ agent: draft() })
    const dir = await seedPipelineDir('小说丙')
    await writeFile(join(dir, '引用.json'), pipelineJson('引用流水线', 'my-agent'), 'utf-8')

    const result = await deleteAgent({ id: '  my-agent  ' })
    expect(result.success).toBe(false)
    expect(result.reason).toContain('代理仍被引用')
    expect((await listAgents()).agents).toHaveLength(1)
  })

  it('系统预设代理不可删除', async () => {
    await expect(deleteAgent({ id: C().agents.generalId }))
      .resolves.toEqual({ success: false, reason: MESSAGES().builtinDeleteRejected })
    expect(broadcast).not.toHaveBeenCalled()
  })

  it('不存在的 ID 删除被拒绝', async () => {
    await expect(deleteAgent({ id: 'ghost-agent' }))
      .resolves.toEqual({ success: false, reason: MESSAGES().notFound })
  })

  it('ID 非字符串时按无效 ID 拒绝（空 ID 不落入 store 删除）', async () => {
    await expect(deleteAgent({ id: 42 }))
      .resolves.toEqual({ success: false, reason: MESSAGES().invalidId })
    await expect(deleteAgent({}))
      .resolves.toEqual({ success: false, reason: MESSAGES().invalidId })
  })

  it('入参非对象时返回失败回执', async () => {
    await expect(deleteAgent(null)).resolves.toEqual({ success: false, reason: MESSAGES().invalidInput })
  })

  it('模板文件缺失（ENOENT）属正常态，不阻断删除', async () => {
    await saveAgent({ agent: draft() })
    await expect(deleteAgent({ id: 'my-agent' })).resolves.toEqual({ success: true })
  })

  it('模板文件损坏或 templates 非数组时判扫描不完整并阻止删除（fail-closed）', async () => {
    await saveAgent({ agent: draft() })
    broadcast.mockClear()
    await seedTemplates('{ 不是 JSON')
    const broken = await deleteAgent({ id: 'my-agent' })
    expect(broken).toEqual({
      success: false,
      reason: C().customAgent.messages.deleteScanIncomplete.replace('{count}', () => '1')
    })
    expect(mockWriteLog).toHaveBeenCalledWith('warn', 'ipc', expect.stringContaining('模板文件损坏'))
    expect(broadcast).not.toHaveBeenCalled()
    expect((await listAgents()).agents).toHaveLength(1)

    await seedTemplates({ templates: { 手改坏: true } })
    const nonArray = await deleteAgent({ id: 'my-agent' })
    expect(nonArray.success).toBe(false)
    expect(nonArray.reason).toContain('已阻止删除')
    expect(mockWriteLog).toHaveBeenCalledWith('warn', 'ipc', expect.stringContaining('templates 非数组'))
    expect((await listAgents()).agents).toHaveLength(1)
  })

  it('流水线目录缺失与非 .json 条目属正常态，不影响删除', async () => {
    await saveAgent({ agent: draft() })
    // 小说目录存在但无 pipelines 子目录（readdir ENOENT = 该小说没有流水线）
    await mkdir(join(workspaceRoot, '小说丁', INKMIND_DIR), { recursive: true })
    const dir = await seedPipelineDir('小说戊')
    await writeFile(join(dir, '无关.txt'), pipelineJson('忽略我', 'my-agent'), 'utf-8')

    await expect(deleteAgent({ id: 'my-agent' })).resolves.toEqual({ success: true })
  })

  it('流水线文件损坏或读取失败时判扫描不完整并阻止删除（fail-closed）', async () => {
    await saveAgent({ agent: draft() })
    broadcast.mockClear()
    const dir = await seedPipelineDir('小说己')
    await writeFile(join(dir, '损坏.json'), '{ 不是 JSON', 'utf-8')
    // 目录形态的 *.json：readFile 抛 EISDIR，走「读取失败」分支
    await mkdir(join(dir, '读不动.json'), { recursive: true })

    const result = await deleteAgent({ id: 'my-agent' })
    expect(result.success).toBe(false)
    expect(result.reason).toContain('无法完整核验流水线/模板引用（2 处读取或解析失败）')
    expect(mockWriteLog).toHaveBeenCalledWith('warn', 'ipc', expect.stringContaining('流水线文件损坏'))
    expect(mockWriteLog).toHaveBeenCalledWith('warn', 'ipc', expect.stringContaining('引用扫描读取失败'))
    expect(broadcast).not.toHaveBeenCalled()
    expect((await listAgents()).agents).toHaveLength(1)
  })

  it('引用与扫描不完整同时出现时优先回引用方清单', async () => {
    await saveAgent({ agent: draft() })
    const dir = await seedPipelineDir('小说庚')
    await writeFile(join(dir, '引用.json'), pipelineJson('引用流水线', 'my-agent'), 'utf-8')
    await writeFile(join(dir, '损坏.json'), '{ 不是 JSON', 'utf-8')

    const result = await deleteAgent({ id: 'my-agent' })
    expect(result.success).toBe(false)
    expect(result.reason).toContain('代理仍被引用')
    expect(result.reason).toContain('小说 小说庚 流水线「引用流水线」')
    expect((await listAgents()).agents).toHaveLength(1)
  })

  it('小说目录列举失败时留痕并阻止删除（扫描不完整不可放行）', async () => {
    await saveAgent({ agent: draft() })
    broadcast.mockClear()
    fsFault.failNextReaddir = true

    const result = await deleteAgent({ id: 'my-agent' })
    expect(result.success).toBe(false)
    expect(result.reason).toContain('无法完整核验流水线/模板引用（1 处读取或解析失败）')
    expect(mockWriteLog).toHaveBeenCalledWith('warn', 'ipc', expect.stringContaining('小说目录列举失败'))
    expect(mockWriteLog).toHaveBeenCalledWith('warn', 'main', expect.stringContaining('引用扫描未覆盖全部来源'))
    expect(broadcast).not.toHaveBeenCalled()
    expect((await listAgents()).agents).toHaveLength(1)
  })

  it('某小说流水线目录列举失败（非 ENOENT）时留痕并阻止删除：扫不到不等于没引用', async () => {
    await saveAgent({ agent: draft() })
    broadcast.mockClear()
    // 根目录列举正常（否则走另一分支），仅该小说的 pipelines 子目录被占用
    const dir = await seedPipelineDir('小说辛')
    fsFault.failReaddirPaths = [join('小说辛', INKMIND_DIR, C().paths.pipelinesDir)]

    const result = await deleteAgent({ id: 'my-agent' })
    expect(result.success).toBe(false)
    expect(result.reason).toBe(C().customAgent.messages.deleteScanIncomplete.replace('{count}', () => '1'))
    expect(mockWriteLog).toHaveBeenCalledWith('warn', 'ipc', expect.stringContaining('流水线目录列举失败'))
    expect(mockWriteLog).toHaveBeenCalledWith('warn', 'ipc', expect.stringContaining(dir))
    expect(broadcast).not.toHaveBeenCalled()
    expect((await listAgents()).agents).toHaveLength(1)
  })

  it('工作空间根二次读取缺失时留痕并阻止删除', async () => {
    await saveAgent({ agent: draft() })
    broadcast.mockClear()
    // requireInkmindDir 首次读取成功后根目录消失（防御性分支）：留痕并按 fail-closed 拒绝删除
    mockGetWorkspaceRoot.mockResolvedValueOnce(workspaceRoot).mockResolvedValueOnce(null)

    await expect(deleteAgent({ id: 'my-agent' })).resolves.toEqual({
      success: false,
      reason: C().customAgent.messages.deleteWorkspaceMissing
    })
    expect(mockWriteLog).toHaveBeenCalledWith('warn', 'main', expect.stringContaining('工作空间根缺失，拒绝删除'))
    expect(broadcast).not.toHaveBeenCalled()
    expect((await listAgents()).agents).toHaveLength(1)
  })

  it('模板文件读取失败（非 ENOENT）时留痕并阻止删除', async () => {
    await saveAgent({ agent: draft() })
    broadcast.mockClear()
    // 目录形态的 pipeline-templates.json：readFile 抛 EISDIR，属 IO 故障而非缺失
    await mkdir(join(inkmindDir, C().paths.pipelineTemplatesFile), { recursive: true })

    const result = await deleteAgent({ id: 'my-agent' })
    expect(result.success).toBe(false)
    expect(result.reason).toContain('无法完整核验流水线/模板引用（1 处读取或解析失败）')
    expect(mockWriteLog).toHaveBeenCalledWith('warn', 'ipc', expect.stringContaining('模板文件读取失败'))
    expect(broadcast).not.toHaveBeenCalled()
    expect((await listAgents()).agents).toHaveLength(1)
  })

  it('小说记录读取失败时引用清单回落目录名并留痕（展示名读不到不阻断引用裁决）', async () => {
    await saveAgent({ agent: draft() })
    broadcast.mockClear()
    const dir = await seedPipelineDir('小说癸')
    await writeFile(join(dir, '开篇.json'), pipelineJson('开篇流水线', 'my-agent'), 'utf-8')
    // novels 记录损坏：展示名读不出（回落目录名），但引用本身仍须扫出来并拦下删除
    await writeFile(configPathState.path, '{ 记录损坏', 'utf-8')

    const result = await deleteAgent({ id: 'my-agent' })
    expect(result.success).toBe(false)
    expect(result.reason).toContain('小说 小说癸 流水线「开篇流水线」')
    expect(mockWriteLog).toHaveBeenCalledWith('warn', 'ipc', expect.stringContaining('小说列表读取失败'))
    expect(broadcast).not.toHaveBeenCalled()
    expect((await listAgents()).agents).toHaveLength(1)
  })

  it('流水线区块树形态损坏（容器块缺 children）时扫不出任务：判不完整并阻止删除', async () => {
    await saveAgent({ agent: draft() })
    broadcast.mockClear()
    const dir = await seedPipelineDir('小说壬')
    // group 块缺 children：遍历任务子树时抛错，无法证明「没有引用该代理」
    await writeFile(join(dir, '坏树.json'), JSON.stringify({
      name: '坏树流水线',
      blocks: [{ kind: 'group', id: 'g1', label: '组', mode: 'sequence' }],
    }), 'utf-8')

    const result = await deleteAgent({ id: 'my-agent' })
    expect(result.success).toBe(false)
    expect(result.reason).toBe(MESSAGES().deleteScanIncomplete.replace('{count}', () => '1'))
    expect(mockWriteLog).toHaveBeenCalledWith('warn', 'ipc', expect.stringContaining('流水线区块树形态损坏'))
    expect(broadcast).not.toHaveBeenCalled()
    expect((await listAgents()).agents).toHaveLength(1)
  })

  it('模板区块树形态损坏时判不完整并阻止删除（坏块不连坐其余模板）', async () => {
    await saveAgent({ agent: draft() })
    broadcast.mockClear()
    await seedTemplates({
      templates: [
        { name: '坏树模板', blocks: [{ kind: 'group', id: 'g1' }] },
        { name: '无关模板', blocks: [{ kind: 'task', id: 't1', agentId: 'other-agent' }] },
      ],
    })

    const result = await deleteAgent({ id: 'my-agent' })
    // 形态良好的模板扫出「无引用」，坏模板进不完整清单 → 整轮按 fail-closed 收口
    expect(result.success).toBe(false)
    expect(result.reason).toBe(MESSAGES().deleteScanIncomplete.replace('{count}', () => '1'))
    expect(mockWriteLog).toHaveBeenCalledWith('warn', 'ipc', expect.stringContaining('模板区块树形态损坏'))
    expect(broadcast).not.toHaveBeenCalled()
    expect((await listAgents()).agents).toHaveLength(1)
  })

  it('异常非 Error 形态时回执 reason 仍为字符串', async () => {
    mockGetWorkspaceRoot.mockRejectedValue('根目录读取失败')
    await expect(listAgents()).resolves.toEqual({ success: false, agents: [], reason: '根目录读取失败' })
    await expect(saveAgent({ agent: draft() })).resolves.toEqual({ success: false, reason: '根目录读取失败' })
    await expect(deleteAgent({ id: 'my-agent' })).resolves.toEqual({ success: false, reason: '根目录读取失败' })
  })

  it('根目录下的文件条目与 .inkmind 目录不参与引用扫描', async () => {
    await saveAgent({ agent: draft() })
    await writeFile(join(workspaceRoot, 'notes.txt'), 'my-agent', 'utf-8')
    // .inkmind 目录自身被跳过；其内的模板文件另经模板分支扫描（此处无引用）
    await seedTemplates({ templates: [{ name: '无关模板', blocks: [{ kind: 'task', agentId: 'other' }] }] })

    await expect(deleteAgent({ id: 'my-agent' })).resolves.toEqual({ success: true })
  })
})
