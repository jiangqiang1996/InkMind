// 流水线 IPC 处理器（区块编排 + 单元执行）
//
// 频道族：
//   invoke  list / create / update / delete / plan / run / abort / pause / resume / templates / runs / run-detail
//   send    unit-start / unit-done / unit-error / complete / progress
//
// 入口纪律：
//   1. 静态编排合法性由编译器在烧 token 之前验证；持续创作只传空启动计划，实际计划由 planner 按代次生成；
//   2. 并发互斥：IPC 层预检只为给出可读中文原因，权威互斥由引擎在 begin 内同步认领
//      （双击窗口内两条 invocation 都能过预检，真正的裁决点是引擎构造时的活动表写入）。
import { ipcMain } from 'electron'
import { join } from 'node:path'
import { C } from '../../shared/app-config.js'
import { INKMIND_DIR } from '../../shared/protocol.js'
import type { WindowManager } from '../window-manager.js'
import { hasActiveRunForPipeline, liveRun } from '../pipeline/run-registry.js'
import { abortPipeline, ensurePipelineStartAllowed, pausePipeline, resumePipeline, startPipeline } from '../pipeline/command-bus.js'
import { compilePlan } from '../pipeline/compile.js'
import {
  assertBlockAgentsRegistered,
  assertPipelineRunInput,
  createAuthoringPlan,
  createPipeline,
  deletePipeline,
  getPipeline,
  listPipelines,
  updatePipeline,
  validatePipelineBlocks,
} from '../pipeline/definition-store.js'
import { listAllTemplates, listFactoryTemplateGaps } from '../pipeline/template-store.js'
import { getBundledTemplates } from '../pipeline/templates.js'
import { newRunId, readRun, readRunUnit, stripRunConversations } from '../pipeline/records.js'
import { listRunsWithLive } from '../pipeline/run-query.js'
import { getWorkspaceRoot } from '../fs/workspace-init.js'
import { writeLog } from '../logger.js'
import { requireRecord, requireSafeId, requireUnitKey } from './validation.js'
import { requireInkmindDir } from './workspace-dir.js'
import type {
  PipelineAbortResponse,
  PipelineCreateResponse,
  PipelineDeleteResponse,
  PipelineListResponse,
  PipelinePauseResponse,
  PipelinePlanResponse,
  PipelineResumeResponse,
  PipelineRun,
  PipelineRunParams,
  PipelineRunDetailResponse,
  PipelineRunResponse,
  PipelineRunsListResponse,
  PipelineTemplatesResponse,
  PipelineUnitResult,
  PipelineUpdateResponse,
} from '../../shared/types/pipeline.js'

/** 名称校验（trim 非空 + 长度上限 + \0 拒绝；CREATE / UPDATE 同一来源）。 */
function optionalName(value: unknown): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string' || !value.trim() || value.length > C().pipeline.nameMaxLength || value.includes('\0')) throw new Error('流水线名称无效')
  return value.trim()
}

/** 运行参数校验（trim 后为空即视为缺省；长度上限与 NUL 由 compilePlan 入口统一裁决） */
function optionalRunInput(value: unknown): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string') throw new Error('任务输入无效')
  const trimmed = value.trim()
  if (!trimmed) return undefined
  return trimmed
}

/** 范围覆盖校验（运行确认弹窗的范围控件；缺省即用模板默认值）。
 *  `limit` = 数量（前 N / 后 N / 区间长度），`from` = 1 基起点（只给 from 不给 limit = 后 N 项）。 */
function optionalRange(value: Record<string, unknown>): { limit?: number; from?: number; only?: PipelineRunParams['only'] } {
  const out: { limit?: number; from?: number; only?: PipelineRunParams['only'] } = {}
  const intAtLeast = (raw: unknown, minimum: number, label: string): number | undefined => {
    if (raw === undefined) return undefined
    if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < minimum) throw new Error(label)
    return raw
  }
  // limit=0 是合法的「本次不写任何章节」（D1 先产设计层），不得按正数拒绝；
  // from 仍是 1 基起点，必须 >=1。
  const limit = intAtLeast(value.limit, 0, '运行范围数量无效')
  if (limit !== undefined) out.limit = limit
  const from = intAtLeast(value.from, 1, '运行范围起点无效')
  if (from !== undefined) out.from = from
  const only = value.only
  if (only !== undefined) {
    if (only !== 'all' && only !== 'missing' && only !== 'unsatisfied') throw new Error('运行范围模式无效')
    out.only = only
  }
  return out
}

/** 运行参数载荷归一（IPC 层只做形态与长度裁决，语义在编译器） */
function runParamsOf(raw: unknown): PipelineRunParams {
  if (raw === undefined) return {}
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('运行参数无效')
  const record = raw as Record<string, unknown>
  if (Object.keys(record).some(key => key !== 'input' && key !== 'limit' && key !== 'from' && key !== 'only')) throw new Error('运行参数包含未知字段')
  const input = optionalRunInput(record.input)
  return { ...(input ? { input } : {}), ...optionalRange(record) }
}

async function requireNovelContext(
  windowManager: WindowManager,
  event: Electron.IpcMainInvokeEvent | null | undefined,
  requestedNovelId: unknown,
): Promise<{ novelId: string; cwd: string }> {
  // 显式传入 novelId 时只接受该 id 已登记的小说窗口（失败即关闭，绝不静默回落到 sender 的小说：
  // 否则请求 nX 却被路由到 sender 的 n1，请求归属与执行对象分叉）；缺省才按 sender 反查
  let novelId: string | null = null
  if (requestedNovelId !== undefined && requestedNovelId !== null) {
    if (typeof requestedNovelId !== 'string' || !requestedNovelId || !windowManager.getNovelCwd(requestedNovelId)) {
      throw new Error('小说窗口未打开')
    }
    novelId = requestedNovelId
  } else if (event?.sender) {
    novelId = windowManager.getNovelIdByWebContents(event.sender)
  }
  if (!novelId) throw new Error('小说窗口未打开')
  const senderNovelId = event?.sender ? windowManager.getNovelIdByWebContents(event.sender) : null
  if (senderNovelId && senderNovelId !== novelId) throw new Error('无权操作其它小说')
  // 全局伪会话不是小说文件域：它的 cwd 是工作空间根，流水线定义/运行记录会落到根，
  // 正文产物也会越出书籍目录。真实小说只会登记为小说窗口 cwd 或后台任务 cwd（都在书目录内）。
  if (novelId === C().globalAssistant.sessionId) throw new Error('流水线只能在小说的文件域内操作')
  const root = await getWorkspaceRoot()
  if (!root) throw new Error(C().uiMessages.workspaceNotReady)
  const cwd = windowManager.getNovelCwd(novelId)
  if (!cwd) throw new Error('小说窗口未打开')
  return { novelId, cwd }
}

export function registerPipelineIpc(windowManager: WindowManager): void {
  ipcMain.handle(C().ipcChannels.PIPELINE_LIST, async (event, data: unknown): Promise<PipelineListResponse> => {
    const input = requireRecord(data, '流水线查询参数无效')
    const { novelId, cwd } = await requireNovelContext(windowManager, event, input.novelId)
    // 旧格式 / 损坏定义一律「失效即消失」：listPipelines 逐文件解析失败即跳过并留痕，
    // 文件留在盘上不删不备份（设计 §9 与「修复不考虑兼容」：不做迁移、不留兼容转换的车道）。
    return { pipelines: await listPipelines(cwd, novelId) }
  })

  ipcMain.handle(C().ipcChannels.PIPELINE_CREATE, async (event, data: unknown): Promise<PipelineCreateResponse> => {
    const input = requireRecord(data, '流水线创建参数无效')
    const { novelId, cwd } = await requireNovelContext(windowManager, event, input.novelId)
    const name = optionalName(input.name)
    if (name === undefined || input.blocks === undefined) throw new Error('流水线创建参数无效')
    if (input.description !== undefined && typeof input.description !== 'string') throw new Error('流水线描述无效')
    const blocks = validatePipelineBlocks(input.blocks, { allowEmpty: true })
    await assertBlockAgentsRegistered(await requireInkmindDir(), blocks)
    const pipeline = await createPipeline(cwd, {
      novelId,
      name,
      description: input.description,
      blocks,
      ...(input.authoring !== undefined ? { authoring: input.authoring } : {}),
    })
    return { pipeline }
  })

  ipcMain.handle(C().ipcChannels.PIPELINE_UPDATE, async (event, data: unknown): Promise<PipelineUpdateResponse> => {
    const input = requireRecord(data, '流水线更新参数无效')
    const { novelId, cwd } = await requireNovelContext(windowManager, event, input.novelId)
    const pipelineId = requireSafeId(input.pipelineId, '流水线 ID 无效')
    const name = optionalName(input.name)
    if (input.description !== undefined && typeof input.description !== 'string') throw new Error('流水线描述无效')
    // 纵深防御：运行中改定义会让面板与执行器口径分叉（引擎用启动快照），按引擎内存态拒绝
    if ((input.blocks !== undefined || input.authoring !== undefined) && hasActiveRunForPipeline(novelId, pipelineId)) {
      throw new Error('该流水线正在运行，请先中止运行再修改流水线定义')
    }
    const blocks = input.blocks === undefined ? undefined : validatePipelineBlocks(input.blocks, { allowEmpty: true })
    if (blocks) await assertBlockAgentsRegistered(await requireInkmindDir(), blocks)
    const pipeline = await updatePipeline(cwd, {
      novelId,
      pipelineId,
      name,
      description: input.description,
      blocks,
      ...(input.authoring !== undefined ? { authoring: input.authoring } : {}),
    })
    return { pipeline }
  })

  ipcMain.handle(C().ipcChannels.PIPELINE_DELETE, async (event, data: unknown): Promise<PipelineDeleteResponse> => {
    const input = requireRecord(data, '流水线删除参数无效')
    const { novelId, cwd } = await requireNovelContext(windowManager, event, input.novelId)
    const pipelineId = requireSafeId(input.pipelineId, '流水线 ID 无效')
    if (hasActiveRunForPipeline(novelId, pipelineId)) throw new Error('该流水线正在运行，请先中止运行再删除')
    const deleted = await deletePipeline(cwd, novelId, pipelineId)
    if (deleted) writeLog('info', 'pipeline', `pipeline_deleted novel=${novelId} pipeline=${pipelineId}`)
    return { deleted }
  })

  // 干跑预览：静态流水线编译实际计划；持续创作返回说明性空计划，不展开静态区块树。
  ipcMain.handle(C().ipcChannels.PIPELINE_PLAN, async (event, data: unknown): Promise<PipelinePlanResponse> => {
    const input = requireRecord(data, '流水线计划参数无效')
    const { novelId, cwd } = await requireNovelContext(windowManager, event, input.novelId)
    const pipelineId = requireSafeId(input.pipelineId, '流水线 ID 无效')
    const pipeline = await getPipeline(cwd, novelId, pipelineId)
    if (!pipeline) throw new Error('流水线不存在')
    const params = runParamsOf(input.params)
    const agentDir = await requireInkmindDir()
    if (pipeline.authoring) {
      await assertBlockAgentsRegistered(agentDir, pipeline.blocks)
      assertPipelineRunInput(params)
      return { plan: createAuthoringPlan(true) }
    }
    const compiled = await compilePlan(pipeline, cwd, params, { agentDir })
    return { plan: compiled.plan }
  })

  ipcMain.handle(C().ipcChannels.PIPELINE_RUN, async (event, data: unknown): Promise<PipelineRunResponse> => {
    const input = requireRecord(data, '流水线运行参数无效')
    const { novelId, cwd } = await requireNovelContext(windowManager, event, input.novelId)
    const pipelineId = requireSafeId(input.pipelineId, '流水线 ID 无效')
    const params = runParamsOf(input.params)
    // 续跑来源：归属、终态与可续跑单元由下方统一复核
    const resumeFromRunId = input.resumeFromRunId === undefined ? undefined : requireSafeId(input.resumeFromRunId, '来源运行 ID 无效')

    await ensurePipelineStartAllowed(cwd, novelId)
    const pipeline = await getPipeline(cwd, novelId, pipelineId)
    if (!pipeline) throw new Error('流水线不存在')
    const agentDir = await requireInkmindDir()
    // 运行启动前重新裁决代理成员资格与作用域（保存后被删除或改作用域的区块在此硬拒绝）
    await assertBlockAgentsRegistered(agentDir, pipeline.blocks)
    if (pipeline.authoring) assertPipelineRunInput(params)

    let reuseFrom: Record<string, PipelineUnitResult> | undefined
    let reuseAuthoring: PipelineRun['authoring']
    let retryable: PipelineUnitResult[] = []
    if (resumeFromRunId !== undefined) {
      const source = await readRun(cwd, novelId, resumeFromRunId)
      if (!source) throw new Error(C().pipeline.ui.resumeSourceMissing)
      if (source.pipelineId !== pipelineId) throw new Error('来源运行与当前流水线不一致，无法续跑')
      // 可重试集合含 skipped（与 CLI retry-failed 同口径）：deadline 收口的残留单元靠
      // 「只重跑失败单元」找回——设计 §3.2 的承诺；空工作集导致的 skipped 重跑无害
      retryable = Object.values(source.units).filter(unit => unit.status === 'failed' || unit.status === 'interrupted' || unit.status === 'skipped')
      if (retryable.length === 0) throw new Error(C().pipeline.ui.resumeNoRetryable)
      if (pipeline.authoring && !source.authoring) throw new Error('来源运行缺少持续创作状态，无法保留断点历史')
      reuseFrom = source.units
      reuseAuthoring = source.authoring
      writeLog('info', 'pipeline', `pipeline_resume run=${resumeFromRunId} retryable=${retryable.length}`)
    }
    // 先读续跑来源再编译：失败/中断单元所在的循环项必须进入计划，不能被 only=missing 过滤。
    const compiled = pipeline.authoring
      ? { plan: createAuthoringPlan() }
      : await compilePlan(pipeline, cwd, params, { agentDir, retryableUnits: retryable })

    const runId = newRunId()
    const started = await startPipeline({ windowManager, cwd, novelId, agentDir }, {
      runId,
      pipelineId,
      pipelineName: pipeline.name,
      compiled,
      params,
      ...(pipeline.authoring ? { authoringDefinition: pipeline } : {}),
      ...(reuseFrom ? { reuseFrom } : {}),
      ...(reuseAuthoring ? { reuseAuthoring } : {}),
    })
    writeLog('info', 'pipeline', `pipeline_run_started novel=${novelId} pipeline=${pipelineId} run=${runId} units=${compiled.plan.estimate.unitCount}`)
    return {
      runId,
      accepted: true,
      unitKeys: started.unitKeys,
      ...(reuseFrom
        ? {
            // 与引擎 init 的复用判据同源（状态达成 + 指纹一致）：来源运行之后指令被编辑过的单元
            // 会被引擎重跑，不能乐观下发为「复用」，否则时间线在 unit-started 前短暂失真
            reused: compiled.plan.units.flatMap(unit => {
              const prior = reuseFrom[unit.key]
              if (!prior || (prior.status !== 'completed' && prior.status !== 'satisfied') || prior.fingerprint !== unit.fingerprint) return []
              return [{ key: unit.key, status: prior.status }]
            }),
          }
        : {}),
    }
  })

  ipcMain.handle(C().ipcChannels.PIPELINE_ABORT, async (event, data: unknown): Promise<PipelineAbortResponse> => {
    const input = requireRecord(data, '流水线中止参数无效')
    const { novelId, cwd } = await requireNovelContext(windowManager, event, input.novelId)
    const runId = requireSafeId(input.runId, '运行 ID 无效')
    return { aborted: await abortPipeline(cwd, novelId, runId) }
  })

  ipcMain.handle(C().ipcChannels.PIPELINE_PAUSE, async (event, data: unknown): Promise<PipelinePauseResponse> => {
    const input = requireRecord(data, '流水线暂停参数无效')
    const { novelId, cwd } = await requireNovelContext(windowManager, event, input.novelId)
    const runId = requireSafeId(input.runId, '运行 ID 无效')
    if (input.mode !== undefined && input.mode !== 'force' && input.mode !== 'graceful') throw new Error('暂停模式无效')
    const mode = input.mode === 'force' ? 'force' as const : 'graceful' as const
    return { paused: await pausePipeline(cwd, novelId, runId, mode) }
  })

  ipcMain.handle(C().ipcChannels.PIPELINE_RESUME, async (event, data: unknown): Promise<PipelineResumeResponse> => {
    const input = requireRecord(data, '流水线继续参数无效')
    const { novelId, cwd } = await requireNovelContext(windowManager, event, input.novelId)
    const runId = requireSafeId(input.runId, '运行 ID 无效')
    const handle = await resumePipeline({ windowManager, cwd, novelId, agentDir: await requireInkmindDir() }, runId)
    if (!handle) throw new Error('只有已暂停的运行可以继续')
    return { resumed: true }
  })

  ipcMain.handle(C().ipcChannels.PIPELINE_TEMPLATES, async (event): Promise<PipelineTemplatesResponse> => {
    if (!windowManager.isKnownRenderer(event.sender)) throw new Error('窗口未授权访问流水线模板')
    const root = await getWorkspaceRoot()
    if (!root) return { templates: await getBundledTemplates() }
    const inkmindDir = join(root, INKMIND_DIR)
    // 模板清单只读一次：出厂差集直接复用同一份结果（原实现先读一遍算差集、再读一遍返回，双倍 I/O）
    const templates = await listAllTemplates(inkmindDir)
    // 出厂差集一并回给渲染层：既有工作空间的模板文件是种子时的旧副本，
    // 升级新增的出厂模板不会自动出现，界面据此提示「补齐出厂模板」（显式动作，不静默覆盖）
    // templates 已由 loadTemplates 逐条校验并按 id 去重（损坏整档恢复出厂），无需再做边界清洗
    const factoryMissing = await listFactoryTemplateGaps(inkmindDir, templates)
    return { templates, factoryMissing }
  })

  ipcMain.handle(C().ipcChannels.PIPELINE_RUNS_LIST, async (event, data: unknown): Promise<PipelineRunsListResponse> => {
    const input = requireRecord(data, '运行历史参数无效')
    const { novelId, cwd } = await requireNovelContext(windowManager, event, input.novelId)
    return { runs: await listRunsWithLive(cwd, novelId) }
  })

  // 单条运行详情：`unitKey` 缺省取整轮（含全部单元快照），给出则只取单个单元（分片按需加载）
  ipcMain.handle(C().ipcChannels.PIPELINE_RUN_DETAIL, async (event, data: unknown): Promise<PipelineRunDetailResponse> => {
    const input = requireRecord(data, '运行详情参数无效')
    const { novelId, cwd } = await requireNovelContext(windowManager, event, input.novelId)
    const runId = requireSafeId(input.runId, '运行 ID 无效')
    const live = liveRun(novelId, runId)
    if (live) {
      if (input.unitKey === undefined) return { run: stripRunConversations(live) }
      const unit = live.units[requireUnitKey(input.unitKey, '单元键无效')]
      return { run: stripRunConversations(live), ...(unit ? { unit } : {}) }
    }
    if (input.unitKey === undefined) {
      const run = await readRun(cwd, novelId, runId)
      return { run }
    }
    // 单单元视图只读目标分片：整轮全部对话一次性过桥会在长运行（数千单元）上造成内存峰值
    const detail = await readRunUnit(cwd, novelId, runId, requireUnitKey(input.unitKey, '单元键无效'))
    return detail ? { run: detail.run, ...(detail.unit ? { unit: detail.unit } : {}) } : { run: null }
  })
}