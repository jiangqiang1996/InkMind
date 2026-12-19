<script setup lang="ts">
// 流水线工坊（抽屉外壳）
//
// 三块内容：左侧流水线列表 + 模板创建，中间运行时间线 + 干跑/运行摘要，右侧运行历史。
// 编排（区块树）与运行（时间线）是两套视图，按「先编排后运行」在同一个抽屉里切换，
// 作者不需要在「配置」与「监控」之间来回跳。

import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import { registerPendingSave } from '../../utils/pending-saves'
import { storeToRefs } from 'pinia'
import {
  NAlert,
  NButton,
  NEmpty,
  NIcon,
  NInput,
  NModal,
  NPopconfirm,
  NProgress,
  NSpin,
  NTag,
  useMessage,
} from 'naive-ui'
import {
  Clock,
  History,
  PlayerPause,
  PlayerPlay,
  Plus,
  Settings,
  Template,
  Trash,
} from '@vicons/tabler'
import type { AgentMeta } from '@shared/types/agent'
import type { FileChangeSummary } from '@shared/types'
import type { PipelineAuthoringPhase, PipelineBlock, PipelineDefinition, PipelineRunParams, PipelineTemplate, PipelineUnitResult } from '@shared/types/pipeline'
import { C } from '@shared/app-config'
import { replacePlaceholder } from '@shared/text-template'
import { usePipelineStore } from '../../stores/pipeline'
import {
  formatRunClock,
  historyTime,
  isPausedRunStatus,
  pauseReasonLabel,
  pipelineRunMeta,
  prefillRunInput,
} from '../../utils/pipeline-meta'
import { validateBlockDraft } from '../../utils/block-tree-editor'
import { clonePlain } from '../../utils/plain-clone'
import { usePipelineDrawer } from '../../composables/usePipelineDrawer'
import { describeThrown } from '../../utils/errors'
import { registerEscapeLayer } from '../../utils/escape-layers'
import BlockTreeEditor from './BlockTreeEditor.vue'
import RunTimeline from './RunTimeline.vue'
import RuntimeScopeControls from './RuntimeScopeControls.vue'
import TemplateCardGrid from './TemplateCardGrid.vue'
import TemplateManager from './TemplateManager.vue'
import { templateScopeOf } from '@shared/work-kind'
import UnitDetailDialog from './UnitDetailDialog.vue'

const props = defineProps<{ novelId: string }>()

const emit = defineEmits<{
  /** 版本恢复交由宿主统一处理（确认 + 内容保护） */
  rollback: [versionId: string, filePath: string]
}>()

const message = useMessage()
const store = usePipelineStore()
const { pipelines, templates, factoryMissingTemplates, activeRun, activePipeline, loading, panelOpen, hasActiveRun, unitProgress, unitElapsed, error: storeError } = storeToRefs(store)

const ui = C().pipeline.ui
const runMeta = pipelineRunMeta
/** 暂停中的运行持有小说级软锁：必须先继续或中止，才能启动新运行 */
const hasPausedRun = computed(() => store.runs.some(run => run.status === 'paused'))
/** 名称/说明的长度上限（主进程同名校验同源，避免本地拦下后又被主进程拒） */
const nameMaxLength = computed(() => C().pipeline.nameMaxLength)
const descriptionMaxLength = computed(() => C().pipeline.descriptionMaxLength)

// ── 书名展示与作品类型（流水线模板按作品类型隔离）────────────────────
const novelDisplayName = ref('')
const projectKind = ref<import('@shared/work-kind').WorkKind>('novel')
async function loadNovelDisplayName(): Promise<void> {
  novelDisplayName.value = ''
  projectKind.value = 'novel'
  if (!props.novelId) return
  try {
    const result = await window.inkmind.workspace.getNovel({ novelId: props.novelId })
    novelDisplayName.value = result.novel?.name?.trim() || ''
    projectKind.value = result.novel?.kind ?? 'novel'
  } catch {
    // 展示名读取失败不阻断面板：头部回退 novelId
  }
}
watch(() => props.novelId, () => { void loadNovelDisplayName() }, { immediate: true })

// ── 代理清单（区块编辑器的下拉源） ───────────────────────────────────
const agents = ref<AgentMeta[]>([])
const agentsError = ref<string | null>(null)
const defaultAgentId = computed(() => projectKind.value === 'screenplay' ? 'screenwriter' : C().agents.writerId)
const agentLabel = (agentId: string): string => agents.value.find(a => a.agentId === agentId)?.label ?? agentId

async function loadAgents(): Promise<void> {
  try {
    const result = await window.inkmind.agent.list()
    agents.value = result.agents
    agentsError.value = null
  } catch (e) {
    // 代理列表加载失败不阻断面板，但区块编辑器的代理下拉会为空：置错误标记由编辑器渲染错误行
    agentsError.value = describeThrown(e, '代理列表加载失败')
  }
}

// ── 视图切换 ─────────────────────────────────────────────────────────
type ViewMode = 'run' | 'author'
const view = ref<ViewMode>('run')

// ── 编排面（流水线定义的全部编辑都在这一面）─────────────────────────
// 编排页即编辑面：名称、说明、区块树都在条目内就地改，改动自动落盘。
// 此前另有一个「流水线编排」弹窗（名称 + 说明 + 同一棵区块树 + 保存），
// 与编排页的区块树是同一份数据的两个编辑面，且保存口径相反（弹窗显式保存、
// 编排页自动落盘）——同一棵树出现两处、哪份是权威说不清，编辑流水线时
// 弹窗与右侧各摊一份内容。故弹窗整体退役：区块树只在编排页，名称与说明
// 改为条目内就地编辑（同一套自动落盘口径），「另存为模板」下沉到条目头部。

// ── 编排视图自动落盘 ────────────────────────────────────────────────
// 编排视图没有「保存」钮：改动（区块树 / 名称 / 说明）都直接落盘。宿主对定义的非空校验是权威闸门
// （任务目标不可为空），而「刚添加的任务」「刚清空的目标框」都是合法的编辑中间态——
// 直接把中间态发出去会被主进程拒绝（作者看到的是「Error invoking remote method
// 'pipeline:update': Error: 任务目标无效」这类调 IPC 报错，而不是可读的中文原因），
// 且失败后 store 不更新，输入框的内容会被下一次成功落盘悄悄回退。
// 故此处三级处理：① 改动先落本地草稿并立即上屏（BlockTreeEditor 是受控组件，
// 显示数据源若只取 store，一旦落盘被拦，作者敲的字会在下一次渲染里被悄悄回退）；
// ② 按 authoringPersistDebounceMs 合并击键，中间态不出口；
// ③ 落盘前用 validateBlockDraft（宿主校验的镜像）自检，不通过就不发 IPC，
// 原因就地显示在对应流水线下方，等作者补齐后自动恢复落盘。
// 落盘成功后交还 store 副本为显示真源（宿主归一后的形态以此为准）。
//
// 名称/说明与区块树分两条落盘通道：名称/说明不携带 blocks，编辑名称不会被
// 「运行中的流水线不能修改定义」与「任务目标为空」两道区块闸门连带拦下。
const authoringDrafts = ref<Record<string, PipelineBlock[]>>({})
/** 另存为模板的在途标记：双击会生成两个不同 id 的同内容模板，必须同步禁用 */
const savingAsTemplateId = ref<string | null>(null)
/** 名称/说明的未落盘草稿（与区块树草稿分开：两者互不牵连，各自去抖各自落盘） */
const authoringMetaDrafts = ref<Record<string, { name: string; description: string }>>({})
/** 未落盘原因：按「流水线 id | 通道」记账，区块树与名称/说明各占一条，互不覆盖 */
const authoringViolations = ref<Record<string, string>>({})
const authoringTimers = new Map<string, ReturnType<typeof setTimeout>>()
const authoringMetaTimers = new Map<string, ReturnType<typeof setTimeout>>()

/** 区块树的显示数据源：未落盘的编辑草稿优先，落盘后回落 store 副本 */
function authoringBlocksOf(pipeline: PipelineDefinition): PipelineBlock[] {
  return authoringDrafts.value[pipeline.id] ?? pipeline.blocks
}

/** 名称/说明的显示数据源：未落盘的编辑草稿优先，落盘后回落 store 副本 */
function authoringMetaOf(pipeline: PipelineDefinition): { name: string; description: string } {
  return authoringMetaDrafts.value[pipeline.id] ?? { name: pipeline.name, description: pipeline.description ?? '' }
}

function dropAuthoringDraft(pipelineId: string): void {
  if (authoringDrafts.value[pipelineId] === undefined) return
  const next = { ...authoringDrafts.value }
  delete next[pipelineId]
  authoringDrafts.value = next
}

function dropAuthoringMetaDraft(pipelineId: string): void {
  if (authoringMetaDrafts.value[pipelineId] === undefined) return
  const next = { ...authoringMetaDrafts.value }
  delete next[pipelineId]
  authoringMetaDrafts.value = next
}

function setAuthoringViolation(pipelineId: string, channel: 'blocks' | 'meta', reason: string): void {
  authoringViolations.value = { ...authoringViolations.value, [`${pipelineId}|${channel}`]: reason }
}

/** 清掉一条流水线的未落盘原因（补齐后或落盘成功后） */
function clearAuthoringViolation(pipelineId: string, channel: 'blocks' | 'meta'): void {
  const key = `${pipelineId}|${channel}`
  if (authoringViolations.value[key] === undefined) return
  const next = { ...authoringViolations.value }
  delete next[key]
  authoringViolations.value = next
}

/** 条目下方的未落盘原因文案（两条通道的原因合并成一句） */
function authoringViolationTextOf(pipelineId: string): string {
  const parts = [
    authoringViolations.value[`${pipelineId}|blocks`],
    authoringViolations.value[`${pipelineId}|meta`],
  ].filter((reason): reason is string => Boolean(reason))
  return parts.join('；')
}

function flushAuthoringPersist(pipelineId: string): void {
  const timer = authoringTimers.get(pipelineId)
  if (timer !== undefined) {
    clearTimeout(timer)
    authoringTimers.delete(pipelineId)
  }
}

/** 丢弃一条流水线的全部编排内存态（删除流水线时用）：在途防抖定时器不清会对已删除 id
 *  发一次 update（留下永不渲染、永不清理的未落盘原因），草稿与违规记账也会随 id 残留。 */
function dropAuthoringState(pipelineId: string): void {
  flushAuthoringPersist(pipelineId)
  const metaTimer = authoringMetaTimers.get(pipelineId)
  if (metaTimer !== undefined) {
    clearTimeout(metaTimer)
    authoringMetaTimers.delete(pipelineId)
  }
  dropAuthoringDraft(pipelineId)
  dropAuthoringMetaDraft(pipelineId)
  clearAuthoringViolation(pipelineId, 'blocks')
  clearAuthoringViolation(pipelineId, 'meta')
}

function handleAuthoringChange(pipelineId: string, next: PipelineBlock[]): void {
  // 先上屏再谈落盘：编辑内容与落盘成败解耦，任何拦截都不吞作者的输入
  authoringDrafts.value = { ...authoringDrafts.value, [pipelineId]: next }
  flushAuthoringPersist(pipelineId)
  authoringTimers.set(pipelineId, setTimeout(() => {
    authoringTimers.delete(pipelineId)
    void persistAuthoringBlocks(pipelineId, next)
  }, C().pipeline.authoringPersistDebounceMs))
}

async function persistAuthoringBlocks(pipelineId: string, next: PipelineBlock[]): Promise<void> {
  const violation = validateBlockDraft(next, '流水线', { allowEmpty: true })
  if (violation) {
    setAuthoringViolation(pipelineId, 'blocks', violation)
    return
  }
  try {
    await store.updatePipeline(props.novelId, pipelineId, { blocks: next })
    // 只有本地草稿仍是我们刚落盘的那一份时才交还 store 副本：若作者在此期间又改了
    // （草稿已被换成更新的那一份），保留新草稿继续自动落盘，否则这期间的输入会被回退
    if (authoringDrafts.value[pipelineId] === next) dropAuthoringDraft(pipelineId)
    clearAuthoringViolation(pipelineId, 'blocks')
  } catch (e) {
    // 落盘失败保留本地草稿（作者的改动一字不丢），原因就地可见且可重试
    setAuthoringViolation(pipelineId, 'blocks', describeThrown(e, '保存编排失败'))
  }
}

/** 名称/说明改动：先上屏，再去抖落盘（与区块树同一套口径，只是各自一条通道） */
function handleAuthoringMeta(pipelineId: string, patch: Partial<{ name: string; description: string }>): void {
  const pipeline = pipelines.value.find(item => item.id === pipelineId)
  if (!pipeline) return
  const current = authoringMetaOf(pipeline)
  const next = { name: patch.name ?? current.name, description: patch.description ?? current.description }
  authoringMetaDrafts.value = { ...authoringMetaDrafts.value, [pipelineId]: next }
  const timer = authoringMetaTimers.get(pipelineId)
  if (timer !== undefined) {
    clearTimeout(timer)
    authoringMetaTimers.delete(pipelineId)
  }
  authoringMetaTimers.set(pipelineId, setTimeout(() => {
    authoringMetaTimers.delete(pipelineId)
    void persistAuthoringMeta(pipelineId, next)
  }, C().pipeline.authoringPersistDebounceMs))
}

async function persistAuthoringMeta(pipelineId: string, next: { name: string; description: string }): Promise<void> {
  const pipeline = pipelines.value.find(item => item.id === pipelineId)
  if (!pipeline) return
  const name = next.name.trim()
  // 名称不可为空（主进程口径）：空名不出口，留在草稿里等作者补齐
  if (!name) {
    setAuthoringViolation(pipelineId, 'meta', '流水线名称不能为空')
    return
  }
  const description = next.description.trim()
  const updates: { name?: string; description?: string } = {}
  if (name !== pipeline.name) updates.name = name
  if (description !== (pipeline.description ?? '')) updates.description = description
  if (!Object.keys(updates).length) {
    clearAuthoringViolation(pipelineId, 'meta')
    dropAuthoringMetaDraft(pipelineId)
    return
  }
  try {
    await store.updatePipeline(props.novelId, pipelineId, updates)
    if (authoringMetaDrafts.value[pipelineId] === next) dropAuthoringMetaDraft(pipelineId)
    clearAuthoringViolation(pipelineId, 'meta')
  } catch (e) {
    setAuthoringViolation(pipelineId, 'meta', describeThrown(e, '保存流水线信息失败'))
  }
}

/** 编排视图销毁前把在途的自动落盘收口：定时器不清会让句柄泄漏、且切换视图后仍在写盘；
 *  收口方式是立即落盘而非丢弃——丢弃等于作者最后一次击键的改动凭空消失 */
function flushAuthoringTimers(): void {
  const pending = new Set([...authoringTimers.keys(), ...authoringMetaTimers.keys()])
  authoringTimers.clear()
  authoringMetaTimers.clear()
  for (const pipelineId of pending) retryAuthoringPersist(pipelineId)
}

/** 是否有未落盘的编排编辑（定时器或本地草稿） */
function hasPendingAuthoring(): boolean {
  return authoringTimers.size > 0
    || authoringMetaTimers.size > 0
    || Object.keys(authoringDrafts.value).length > 0
    || Object.keys(authoringMetaDrafts.value).length > 0
}

/** 关窗/切书前真正等待落盘完成（宿主 beforeunload 只等这个 promise）：定时器清掉后
 *  仍以本地草稿为准各发一次保存，失败留在未落盘原因里供作者重试。 */
async function flushPendingAuthoring(): Promise<boolean> {
  const pending = new Set([
    ...authoringTimers.keys(),
    ...authoringMetaTimers.keys(),
    ...Object.keys(authoringDrafts.value),
    ...Object.keys(authoringMetaDrafts.value),
  ])
  authoringTimers.clear()
  authoringMetaTimers.clear()
  await Promise.allSettled([...pending].map(async pipelineId => {
    const draft = authoringDrafts.value[pipelineId]
    if (draft) await persistAuthoringBlocks(pipelineId, draft)
    const meta = authoringMetaDrafts.value[pipelineId]
    if (meta) await persistAuthoringMeta(pipelineId, meta)
  }))
  // 任一草稿因校验/写盘失败仍留在本地时返回 false：宿主中止关窗/路由离开并保留重试入口
  return !hasPendingAuthoring()
}

const unregisterPendingSave = registerPendingSave({
  hasPending: hasPendingAuthoring,
  flush: flushPendingAuthoring,
})

/** 未落盘原因的「重试落盘」按钮：拿本地草稿重新走一次自检 + 落盘（区块树与名称/说明两条通道都试） */
function retryAuthoringPersist(pipelineId: string): void {
  flushAuthoringPersist(pipelineId)
  const draft = authoringDrafts.value[pipelineId]
  if (draft) void persistAuthoringBlocks(pipelineId, draft)
  const meta = authoringMetaDrafts.value[pipelineId]
  if (meta) void persistAuthoringMeta(pipelineId, meta)
}

/** 流水线反向保存为模板（与作者自建模板同权，可迁移）：取当前编排草稿，未落盘的改动也一并带进模板 */
async function savePipelineAsTemplate(pipeline: PipelineDefinition): Promise<void> {
  if (savingAsTemplateId.value !== null) return
  const blocks = authoringBlocksOf(pipeline)
  const violation = validateBlockDraft(blocks, '模板', { allowEmpty: true })
  if (violation) {
    message.error(violation)
    return
  }
  const meta = authoringMetaOf(pipeline)
  const id = `template-${Date.now().toString(36)}`
  savingAsTemplateId.value = pipeline.id
  try {
    await store.saveTemplate({
      id,
      name: meta.name.trim() || '未命名模板',
      description: meta.description.trim(),
      blocks: clonePlain(blocks),
      ...(pipeline.authoring ? { authoring: clonePlain(pipeline.authoring) } : {}),
    })
    message.success('已另存为模板，可在「管理模板」中查看')
  } catch (e) {
    message.error(describeThrown(e, '另存为模板失败'))
  } finally {
    savingAsTemplateId.value = null
  }
}

// ── 模板 ─────────────────────────────────────────────────────────────
const templatePickerVisible = ref(false)
const templateManagerVisible = ref(false)
const applyingTemplateId = ref<string | null>(null)
/** 空白流水线创建在途闸：默认名取自尚未刷新的列表，双击会建出两条同名空流水线 */
const creatingBlank = ref(false)
/** 选择器里选中的模板 id（空串 = 未选）：与建书弹窗同形——先选中，再由底部按钮确认创建 */
const pickerTemplateId = ref('')

/** 当前作品类型可见的模板（小说项目不出现剧本专属模板，剧本项目不出现小说专属模板；shared 通用可见） */
const kindTemplates = computed(() => templates.value.filter(template => {
  const scope = templateScopeOf(template.kind)
  return scope === 'shared' || scope === projectKind.value
}))
const kindFactoryMissingTemplates = computed(() => factoryMissingTemplates.value.filter(template => {
  const scope = templateScopeOf(template.kind)
  return scope === 'shared' || scope === projectKind.value
}))
/** 可应用的模板：空白骨架（零区块）落盘后跑不出东西，不进选择器 */
const applicableTemplates = computed(() => kindTemplates.value.filter(template => template.blocks.length > 0))

/** 打开选择器时清掉上次的选中：上一次的选择对新一次打开没有意义，留着会让人以为已选好 */
function openTemplatePicker(): void {
  pickerTemplateId.value = ''
  templatePickerVisible.value = true
}

// ── 新建空白流水线（编排页从零编排的入口）────────────────────────────
// 编排页的「添加任务 / 添加循环 / 添加分组」都挂在一棵区块树上，没有流水线就没有树可挂。
// 此前建流水线的唯一入口是「从模板创建」，作者无法从零起手（空白骨架模板只建书不建流水线），
// 于是编排页在零流水线时只剩一句空态说明，三个新增按钮无处可点。
const authoringRef = ref<HTMLElement | null>(null)

/** 新流水线的缺省名：同名则加序号（名字在左侧列表与编排页同源显示） */
function blankPipelineName(): string {
  const base = ui.newPipelineName
  const taken = new Set(pipelines.value.map(pipeline => pipeline.name))
  if (!taken.has(base)) return base
  for (let index = 2; index <= 99; index += 1) {
    const candidate = `${base} ${index}`
    if (!taken.has(candidate)) return candidate
  }
  return base
}

async function createBlankPipeline(): Promise<void> {
  if (creatingBlank.value) return
  creatingBlank.value = true
  try {
    const created = await store.createPipeline(props.novelId, blankPipelineName(), '', [])
    view.value = 'author'
    // 流水线名是用户自由文本：占位符替换单源 replacePlaceholder
    message.success(replacePlaceholder(ui.newPipelineCreated, '{name}', created.name))
    await nextTick()
    // 新流水线的区块树滚进视野：空树只有一行新增按钮，不滚动会落在视野外
    revealAuthoringEntry(created.id)
  } catch (e) {
    message.error(describeThrown(e, '新建流水线失败'))
  } finally {
    creatingBlank.value = false
  }
}

/** 把编排页滚到指定流水线的条目：左侧列表的「编排」按钮与新建流水线都走这里，
 *  避免同一段定位逻辑散在两处（滚动目标、聚焦时机各不相同） */
async function revealAuthoringEntry(pipelineId: string, focusName = false): Promise<void> {
  view.value = 'author'
  await nextTick()
  const entry = authoringRef.value?.querySelector<HTMLElement>(`.pipeline-authoring-entry[data-pipeline-id="${pipelineId}"]`)
  entry?.scrollIntoView({ block: 'nearest' })
  if (focusName) {
    const input = entry?.querySelector<HTMLInputElement>('.pipeline-authoring-name input')
    input?.focus()
  }
}

async function applySelectedTemplate(): Promise<void> {
  const template = applicableTemplates.value.find(item => item.id === pickerTemplateId.value)
  if (!template || applyingTemplateId.value !== null) return
  applyingTemplateId.value = template.id
  try {
    // 脱离响应式代理后再过 IPC：Proxy 无法结构化克隆（DataCloneError）
    const blocks = clonePlain(template.blocks)
    // 模板名上限即流水线名上限，拼接日期后缀会超限被主进程拒绝——按后缀长度预截断
    const suffix = ` · ${new Date().toLocaleDateString('zh-CN')}`
    const name = `${template.name.slice(0, C().pipeline.nameMaxLength - suffix.length)}${suffix}`
    const created = await store.createPipeline(
      props.novelId,
      name,
      template.description,
      blocks,
      template.authoring ? clonePlain(template.authoring) : undefined,
    )
    templatePickerVisible.value = false
    message.success(`已从模板创建「${created.name}」`)
  } catch (e) {
    message.error(describeThrown(e, '创建流水线失败'))
  } finally {
    applyingTemplateId.value = null
  }
}

async function handleSaveTemplate(template: PipelineTemplate, done: (ok: boolean) => void): Promise<void> {
  try {
    await store.saveTemplate(template)
    message.success('模板已保存')
    done(true)
  } catch (e) {
    message.error(describeThrown(e, '保存模板失败'))
    done(false)
  }
}

async function handleDeleteTemplate(templateId: string): Promise<void> {
  try {
    await store.deleteTemplate(templateId)
    message.success('已删除模板')
  } catch (e) {
    message.error(describeThrown(e, '删除模板失败'))
  }
}

async function handleRestoreTemplateDefaults(): Promise<void> {
  try {
    await window.inkmind.settings.templateDefaultsReset()
    await store.loadTemplates()
    message.success('已恢复出厂流水线模板')
  } catch (e) {
    message.error(describeThrown(e, '恢复默认模板失败'))
  }
}

/** 出厂模板增量补齐（只加不改：已有条目一律不动） */
async function handleMergeFactoryTemplates(): Promise<void> {
  try {
    const added = await store.mergeFactoryTemplates()
    message.success(replacePlaceholder(ui.factoryTemplatesMerged, '{count}', String(added.length)))
  } catch (e) {
    message.error(describeThrown(e, '补齐出厂模板失败'))
  }
}

async function handleDelete(pipeline: PipelineDefinition): Promise<void> {
  if (hasActiveRun.value && activeRun.value?.pipelineId === pipeline.id) {
    message.warning('该流水线正在运行，请先中止运行再删除')
    return
  }
  try {
    await store.deletePipeline(props.novelId, pipeline.id)
    // 磁盘删除已成功：编排草稿/在途防抖/未落盘原因一并清掉（见 dropAuthoringState）
    dropAuthoringState(pipeline.id)
    message.success('已删除流水线')
  } catch (e) {
    message.error(describeThrown(e, '删除失败'))
  }
}

// ── 运行 ─────────────────────────────────────────────────────────────
const runDialogVisible = ref(false)
const runDialogPipeline = ref<PipelineDefinition | null>(null)
const runDialogResume = ref<string | undefined>(undefined)
/** 任务输入草稿按流水线分槽（面板内存态，不落盘；取消后重开仍在） */
const runInputs = ref<Record<string, string>>({})

function openRunDialog(pipeline: PipelineDefinition): void {
  if (store.hasActiveRun) return
  if (hasPausedRun.value) {
    message.warning('有暂停中的运行，请先继续或中止后再启动新运行')
    return
  }
  runDialogPipeline.value = pipeline
  runDialogResume.value = undefined
  if (runInputs.value[pipeline.id] === undefined && store.runsLoadedFor(props.novelId)) {
    runInputs.value = { ...runInputs.value, [pipeline.id]: prefillRunInput(store.runs, pipeline.id) }
  }
  runDialogVisible.value = true
  view.value = 'run'
}

/** 只重跑失败单元：来源运行须有失败、被中断或被跳过的单元（主进程复核） */
function openRetryFailedDialog(runId: string): void {
  if (store.hasActiveRun) return
  if (hasPausedRun.value) {
    message.warning('有暂停中的运行，请先继续或中止后再重跑')
    return
  }
  const source = store.runs.find(run => run.runId === runId)
  const pipeline = source ? pipelines.value.find(item => item.id === source.pipelineId) : null
  if (!pipeline) {
    message.error('流水线定义不存在，无法续跑')
    return
  }
  runDialogPipeline.value = pipeline
  runDialogResume.value = runId
  if (runInputs.value[pipeline.id] === undefined && source?.params?.input) {
    runInputs.value = { ...runInputs.value, [pipeline.id]: source.params.input }
  }
  runDialogVisible.value = true
}

async function confirmRun(params: PipelineRunParams, resumeFromRunId: string | undefined, done: (ok: boolean) => void): Promise<void> {
  const pipeline = runDialogPipeline.value
  if (!pipeline) {
    done(false)
    return
  }
  // 运行输入的唯一真源 = 本次弹窗提交的 params：runInputs 只是「上次运行预填」，
  // 用户把输入框删空后 params 不带 input，旧实现会把预填值重新合并进来，删掉的文本被静默复原并提交
  const input = params.input?.trim() ?? ''
  runInputs.value = { ...runInputs.value, [pipeline.id]: input }
  try {
    await store.runPipeline(
      props.novelId,
      pipeline.id,
      { ...params, input: input || undefined },
      resumeFromRunId,
    )
    message.success(resumeFromRunId ? `已续跑流水线「${pipeline.name}」` : `已启动流水线「${pipeline.name}」`)
    done(true)
  } catch (e) {
    message.error(describeThrown(e, resumeFromRunId ? '续跑流水线失败' : '启动流水线失败'))
    done(false)
  }
}

const aborting = ref(false)
const pausing = ref(false)
const resuming = ref(false)

async function handlePause(mode: 'graceful' | 'force'): Promise<void> {
  if (!activeRun.value || pausing.value) return
  pausing.value = true
  try {
    await store.pauseRun(props.novelId, activeRun.value.runId, mode)
    message.info('已请求暂停，等待在途单元收尾')
  } catch (e) {
    message.error(describeThrown(e, '暂停失败'))
  } finally {
    pausing.value = false
  }
}

async function handleResume(): Promise<void> {
  if (!activeRun.value || resuming.value) return
  await resumeRunId(activeRun.value.runId)
}

async function resumeRunId(runId: string): Promise<void> {
  if (resuming.value) return
  resuming.value = true
  try {
    await store.resumeRun(props.novelId, runId)
    historyRunDialogId.value = null
    message.success('已继续运行')
  } catch (e) {
    message.error(describeThrown(e, '继续失败'))
  } finally {
    resuming.value = false
  }
}

async function handleAbort(): Promise<void> {
  if (!activeRun.value || aborting.value) return
  aborting.value = true
  try {
    await store.abortRun(props.novelId, activeRun.value.runId)
    message.info('已请求中止运行')
  } catch (e) {
    message.error(describeThrown(e, '中止失败'))
  } finally {
    aborting.value = false
  }
}

/** 人工闸已整体删除：运行全程无人值守，单元失败不阻断后续，失败项由「只重跑失败单元」续跑 */

// ── 单元详情 ─────────────────────────────────────────────────────────
const unitDialogVisible = ref(false)
/** 当前详情打开的单元坐标：状态从 store 现算，事件替换单元对象后详情不会停在旧引用上 */
const unitDialogRunId = ref<string | null>(null)
const unitDialogKey = ref<string | null>(null)
const unitDialogFallback = ref<PipelineUnitResult | null>(null)
const unitDialogUnit = computed<PipelineUnitResult | null>(() => {
  const runId = unitDialogRunId.value
  const key = unitDialogKey.value
  if (!runId || !key) return unitDialogFallback.value
  const active = activeRun.value?.runId === runId && activeRun.value.novelId === props.novelId ? activeRun.value : null
  const listed = store.runs.find(run => run.runId === runId && run.novelId === props.novelId)
  return active?.units[key] ?? listed?.units[key] ?? unitDialogFallback.value
})
const unitDialogLoading = ref(false)
let unitLoadSeq = 0
/** 历史运行详情（按运行渲染完整 RunTimeline，而不是只打开首个单元） */
const historyRunDialogId = ref<string | null>(null)
const historyRunDetail = computed(() => store.runs.find(run => run.runId === historyRunDialogId.value) ?? null)

async function openUnitDetail(unitKey: string, runId: string | undefined = activeRun.value?.runId): Promise<void> {
  // 历史行可查看任意一条运行：runId 显式传入；无单元的空运行直接不响应（按钮已禁用）
  if (!runId || !unitKey) return
  const seq = ++unitLoadSeq
  const liveUnits = activeRun.value?.runId === runId ? activeRun.value.units : undefined
  unitDialogRunId.value = runId
  unitDialogKey.value = unitKey
  unitDialogFallback.value = liveUnits?.[unitKey]
    ?? store.runs.find(item => item.runId === runId)?.units[unitKey]
    ?? null
  unitDialogLoading.value = true
  unitDialogVisible.value = true
  try {
    const detail = await store.loadUnitDetail(props.novelId, runId, unitKey)
    if (seq === unitLoadSeq) unitDialogFallback.value = detail
  } catch (e) {
    if (seq === unitLoadSeq) message.warning(describeThrown(e, '单元详情加载失败'))
  } finally {
    if (seq === unitLoadSeq) unitDialogLoading.value = false
  }
}

// ── 运行历史 ─────────────────────────────────────────────────────────
const runsExpanded = ref(false)
const visibleRuns = computed(() => runsExpanded.value ? store.runs : store.runs.slice(0, C().pipeline.runsVisibleMax))

/** 该历史运行是否有可重跑的单元（与主进程续跑裁决同口径：failed / interrupted / skipped——
 *  deadline 收口的运行可能零失败但残留 skipped，入口必须找回） */
function hasRetryable(runId: string): boolean {
  const run = store.runs.find(item => item.runId === runId)
  if (!run) return false
  return Object.values(run.units).some(unit => unit.status === 'failed' || unit.status === 'interrupted' || unit.status === 'skipped')
}

/** 最近一条仍有失败/中断单元的运行（历史列表的「只重跑失败单元」入口；不能固定取 store.runs[0]——
 *  最新一条可能是别的流水线的干净运行，固定取首项会重跑错对象或让入口凭空消失）。 */
const retryableRun = computed(() => store.runs.find(run => hasRetryable(run.runId)))

const progressPercent = computed(() => unitProgress.value.total > 0
  ? Math.round(unitProgress.value.current / unitProgress.value.total * 100)
  : 0)

// ── 自动创作运行态 ───────────────────────────────────────────────────
const AUTHORING_PHASE_LABELS: Record<PipelineAuthoringPhase, string> = {
  worldview: '世界观',
  characters: '角色',
  outline: '大纲',
  body: '正文',
  review: '审阅',
  publish: '发布',
}
const activeAuthoring = computed(() => activeRun.value?.authoring)
const automaticRun = computed(() => Boolean(activeAuthoring.value || activePipeline.value?.authoring))
const hasVisibleRunUnits = computed(() => Boolean(activeRun.value && Object.keys(activeRun.value.units).length > 0))
const authoringMaxGenerations = computed(() => activeAuthoring.value?.definition.authoring.maxGenerations ?? activePipeline.value?.authoring?.maxGenerations ?? 0)
const authoringFinished = computed(() => activeRun.value?.status === 'completed' || activeRun.value?.status === 'completed_with_warnings')
const authoringGeneration = computed(() => Math.min(
  activeAuthoring.value?.history.length
    ? activeAuthoring.value.generation
    : activeAuthoring.value?.generation ?? 1,
  authoringMaxGenerations.value || Number.MAX_SAFE_INTEGER,
))
const authoringStageText = computed(() => {
  const state = activeAuthoring.value
  if (authoringFinished.value) return '已完成'
  if (!state) return '规划中'
  if (state.completionRequested) return '完成核验'
  if (!state.selectedStages.length) return state.currentPlan.units.length > 0 ? '规划中' : '重新规划'
  return state.selectedStages.map(phase => AUTHORING_PHASE_LABELS[phase] ?? phase).join(' → ')
})
const authoringBatchText = computed(() => {
  const state = activeAuthoring.value
  if (authoringFinished.value) return '已完成'
  return state && state.selectedStages.length > 0 ? `第 ${state.batchIndex + 1} 批` : ''
})
/** 当前代次的实时单元进度：只统计已激活的代次计划，不把编译期静态占位计划当成实时单元 */
const authoringUnitProgress = computed(() => {
  const state = activeAuthoring.value
  if (!state || (!state.selectedStages.length && !state.completionRequested && !state.completionVerificationPending)) return { current: 0, total: 0 }
  const units = state.currentPlan.units
  const current = units.filter(plan => {
    const status = activeRun.value?.units[plan.key]?.status
    return status === 'completed' || status === 'satisfied'
  }).length
  return { current, total: units.length }
})
const authoringProgressPercent = computed(() => authoringUnitProgress.value.total > 0
  ? Math.round(authoringUnitProgress.value.current / authoringUnitProgress.value.total * 100)
  : 0)
const authoringPlanningText = computed(() => authoringFinished.value
  ? '自动创作已完成'
  : authoringUnitProgress.value.total > 0
    ? '本代单元已规划，等待执行'
    : '正在读取项目实际文件并规划下一代')

// ── 计时与抽屉几何 ───────────────────────────────────────────────────
const { drawerWidth, resizingDrawer, startDrawerResize, handleDrawerResizeKey } = usePipelineDrawer()
/** 抽屉关闭钮：打开时把焦点送进来（抽屉 Teleport 到 body，不聚焦则 Tab 仍从背后工作区开始） */
const drawerCloseRef = ref<HTMLButtonElement | null>(null)
const DRAWER_VIEWPORT_GAP_PX = C().pipeline.drawerViewportGap
let elapsedTimer: number | undefined
function startTicking(): void {
  stopTicking()
  elapsedTimer = window.setInterval(() => store.refreshElapsed(), C().pipeline.elapsedTickIntervalMs)
}
function stopTicking(): void {
  if (elapsedTimer !== undefined) {
    window.clearInterval(elapsedTimer)
    elapsedTimer = undefined
  }
}
watch([hasActiveRun, panelOpen], ([running, open]) => {
  if (running && open) startTicking()
  else stopTicking()
}, { immediate: true })

const anyModalOpen = computed(() =>
  templatePickerVisible.value || templateManagerVisible.value
  || runDialogVisible.value || unitDialogVisible.value || historyRunDialogId.value !== null)

/** Escape（仲裁栈层）：抽屉展开且其上无模态（模板选择/管理器/运行/单元对话框）时收起抽屉；
 *  高优先浮层（命令面板/右键菜单/全局搜索/原生模态遮罩）在栈上更高或按其存在让位 */
const unregisterEscapeDrawer = registerEscapeLayer(() => {
  if (!store.panelOpen || anyModalOpen.value) return false
  if (document.querySelector('.tree-context-menu, .command-palette, .n-modal-mask, .n-popconfirm, .global-search-panel')) return false
  store.setPanelOpen(false)
  return true
})

/** 模板选择模态：独立注册一层，避免背景的全局搜索/抽屉层先吞掉 Esc（模板选择叠在抽屉之上）。 */
const unregisterEscapeTemplatePicker = registerEscapeLayer(() => {
  if (!templatePickerVisible.value) return false
  templatePickerVisible.value = false
  return true
})

/** 历史运行详情模态：同层约定（先关本层，不误关背景抽屉）。 */
const unregisterEscapeHistoryRun = registerEscapeLayer(() => {
  if (historyRunDialogId.value === null) return false
  historyRunDialogId.value = null
  return true
})

/** 版本恢复后的对话卡片补记（与旧面板同口径：已落盘对话里的文件变更卡片同步到恢复后的版本） */
function appendVersionChange(change: FileChangeSummary): void {
  if (!change.restoredFromVersionId) return
  for (const run of [activeRun.value, ...store.runs]) {
    for (const unit of Object.values(run?.units ?? {})) {
      for (const message of unit.conversation ?? []) {
        if (message.fileChanges?.some(item => item.versionId === change.restoredFromVersionId)
          && !message.fileChanges.some(item => item.versionId === change.versionId)) message.fileChanges.push(change)
      }
    }
  }
}

function retryStoreLoads(): void {
  void loadAgents()
  void store.loadPipelines(props.novelId)
  void store.loadTemplates()
  void store.loadRuns(props.novelId)
}

onMounted(() => {
  unsubscribeVersionChanges = window.inkmind.agent.onFileChange(appendVersionChange)
  void loadAgents()
  void store.loadPipelines(props.novelId)
  void store.loadTemplates()
  void store.loadRuns(props.novelId)
})

// 抽屉每次打开都重读模板清单：面板是粘滞挂载的（关闭不卸载），不重读则
// 「出厂新模板缺失」的差集与外部改过的模板文件在打开时都是旧值。
watch(panelOpen, open => {
  if (open) {
    void store.loadTemplates()
    // 运行可能由全局助手/MCP 启动（本窗口没有种子事件）：每次打开重读运行历史
    void store.loadRuns(props.novelId)
    // 抽屉是 Teleport 到 body 的非模态浮层：打开时焦点必须进抽屉，否则键盘用户从被遮挡的
    // 工作区开始 Tab；关闭后焦点自然回到触发按钮（浏览器焦点链）
    void nextTick(() => drawerCloseRef.value?.focus())
  }
})

// 运行结束后刷新历史（订阅未激活 / 事件丢失时的 running→终态迁移兜底）
watch(
  () => activeRun.value?.status,
  (status, previous) => {
    if (previous === 'running' && status && status !== 'running' && status !== 'pending') {
      void store.loadRuns(props.novelId)
    }
  }
)

// 预填时序门补填：历史加载完成时弹窗在开且输入槽未触碰（undefined）则补预填
watch(
  () => store.runsLoadedFor(props.novelId),
  loaded => {
    if (!loaded || !runDialogPipeline.value) return
    const id = runDialogPipeline.value.id
    if (runInputs.value[id] === undefined) {
      runInputs.value = { ...runInputs.value, [id]: prefillRunInput(store.runs, id) }
    }
  }
)

let unsubscribeVersionChanges: (() => void) | undefined
onUnmounted(() => {
  unregisterPendingSave()
  unsubscribeVersionChanges?.()
  stopTicking()
  flushAuthoringTimers()
  unregisterEscapeDrawer()
  unregisterEscapeTemplatePicker()
  unregisterEscapeHistoryRun()
})
</script>

<template>
  <Teleport to="body">
    <Transition name="pipeline-drawer">
      <section
        v-if="panelOpen"
        class="pipeline-drawer"
        :style="{ '--pipeline-drawer-w': drawerWidth + 'px', '--pipeline-drawer-gap': DRAWER_VIEWPORT_GAP_PX + 'px' }"
        aria-label="流水线工坊"
        role="complementary"
      >
        <div
          class="pipeline-resize"
          :class="{ 'is-dragging': resizingDrawer }"
          role="separator"
          aria-orientation="vertical"
          tabindex="0"
          :aria-label="`调整流水线工坊宽度（当前 ${Math.round(drawerWidth)} 像素）`"
          :aria-valuenow="Math.round(drawerWidth)"
          :aria-valuemin="C().pipeline.drawerMinWidth"
          title="拖动调整宽度（←/→ 调整，Home 复位）"
          @mousedown.prevent="startDrawerResize"
          @keydown="handleDrawerResizeKey"
        />
        <header class="pipeline-header">
          <div class="pipeline-title">
            <span class="pipeline-eyebrow">流水线工坊</span>
            <strong>流水线自动化</strong>
          </div>
          <div class="pipeline-header-actions">
            <span class="pipeline-novel">《{{ novelDisplayName || props.novelId }}》</span>
            <button ref="drawerCloseRef" class="ink-icon-button" type="button" aria-label="关闭流水线工坊" @click="store.setPanelOpen(false)">×</button>
          </div>
        </header>

        <div class="pipeline-body">
          <!-- 左侧：流水线列表 + 模板创建 -->
          <aside class="pipeline-side">
            <div class="pipeline-side-head">
              <span class="pipeline-side-title">我的流水线</span>
              <n-button size="tiny" quaternary type="primary" @click="openTemplatePicker">
                <template #icon><n-icon><Template /></n-icon></template>从模板创建
              </n-button>
            </div>

            <n-alert v-if="storeError" class="pipeline-side-error" type="error" size="small" :title="storeError">
              <n-button size="tiny" @click="retryStoreLoads">重试</n-button>
            </n-alert>

            <n-spin :show="loading">
              <div v-if="pipelines.length" class="pipeline-list">
                <article v-for="pipeline in pipelines" :key="pipeline.id" class="pipeline-card">
                  <div class="pipeline-card-head">
                    <strong>{{ authoringMetaOf(pipeline).name }}</strong>
                    <n-tag
                      :type="activeRun?.pipelineId === pipeline.id ? runMeta(activeRun.status).type : 'default'"
                      size="small"
                      round
                    >
                      {{ activeRun?.pipelineId === pipeline.id ? runMeta(activeRun.status).label : '待运行' }}
                    </n-tag>
                  </div>
                  <p v-if="authoringMetaOf(pipeline).description" class="pipeline-card-desc">{{ authoringMetaOf(pipeline).description }}</p>
                  <div class="pipeline-card-actions">
                    <n-button
                      size="tiny" type="primary"
                      :disabled="hasActiveRun || hasPausedRun"
                      :title="hasActiveRun ? C().pipeline.ui.activeRunHint : hasPausedRun ? '有暂停中的运行，请先继续或中止' : undefined"
                      @click="openRunDialog(pipeline)"
                    >
                      <template #icon><n-icon><PlayerPlay /></n-icon></template>运行
                    </n-button>
                    <n-button
                      size="tiny"
                      quaternary
                      @click="revealAuthoringEntry(pipeline.id, true)"
                    >
                      <template #icon><n-icon><Settings /></n-icon></template>{{ ui.authoringLocate }}
                    </n-button>
                    <span class="pipeline-card-actions-spacer" />
                    <n-popconfirm @positive-click="handleDelete(pipeline)">
                      <template #trigger>
                        <n-button size="tiny" quaternary type="error" aria-label="删除流水线">
                          <template #icon><n-icon><Trash /></n-icon></template>
                        </n-button>
                      </template>
                      删除流水线「{{ pipeline.name }}」？删除后不可恢复。
                    </n-popconfirm>
                  </div>
                </article>
              </div>
              <n-empty v-else description="暂无流水线，点击上方「从模板创建」开始" class="pipeline-side-empty" />
            </n-spin>
          </aside>

          <!-- 中间：运行时间线 / 区块编排 -->
          <section class="pipeline-hero">
            <div class="pipeline-hero-head">
              <div class="pipeline-view-tabs" role="tablist">
                <button
                  type="button"
                  role="tab"
                  class="pipeline-view-tab"
                  :class="{ active: view === 'run' }"
                  :aria-selected="view === 'run'"
                  @click="view = 'run'"
                >运行</button>
                <button
                  type="button"
                  role="tab"
                  class="pipeline-view-tab"
                  :class="{ active: view === 'author' }"
                  :aria-selected="view === 'author'"
                  @click="view = 'author'"
                >编排</button>
              </div>
              <n-button size="tiny" quaternary @click="templateManagerVisible = true">管理模板</n-button>
            </div>

            <!-- 运行视图 -->
            <template v-if="view === 'run'">
              <template v-if="activeRun">
                <div class="pipeline-hero-title">
                  <strong>{{ activePipeline?.name ?? '未命名流水线' }}</strong>
                  <n-tag :type="runMeta(activeRun.status).type" size="small" round>{{ runMeta(activeRun.status).label }}</n-tag>
                </div>

                <section v-if="automaticRun" class="pipeline-auto-run" aria-label="自动创作运行状态">
                  <div class="pipeline-auto-run-head">
                    <n-tag type="primary" size="small" round>自动创作</n-tag>
                    <span v-if="authoringUnitProgress.total === 0" class="pipeline-auto-run-planning" role="status">{{ authoringPlanningText }}</span>
                  </div>
                  <dl class="pipeline-auto-run-metrics">
                    <div>
                      <dt>代次</dt>
                      <dd>{{ authoringGeneration }}/{{ authoringMaxGenerations }}</dd>
                    </div>
                    <div>
                      <dt>当前阶段</dt>
                      <dd>{{ authoringStageText }}</dd>
                    </div>
                    <div>
                      <dt>批量</dt>
                      <dd>{{ authoringBatchText || '待规划' }}</dd>
                    </div>
                    <div>
                      <dt>实时单元进度</dt>
                      <dd>{{ authoringFinished ? '已完成' : authoringUnitProgress.total > 0 ? `${authoringUnitProgress.current}/${authoringUnitProgress.total}` : '待规划' }}</dd>
                    </div>
                  </dl>
                  <n-progress
                    v-if="authoringUnitProgress.total > 0"
                    type="line"
                    :percentage="authoringProgressPercent"
                    :height="6"
                    :show-indicator="false"
                    :status="activeRun.status === 'failed' ? 'error' : 'success'"
                  />
                </section>

                <div class="pipeline-progress">
                  <div class="pipeline-progress-row">
                    <span v-if="!automaticRun">单元进度 {{ unitProgress.current }}/{{ unitProgress.total }}</span>
                    <span v-else>自动创作按代次执行，单元进度见上方运行卡</span>
                    <span class="pipeline-progress-row-right">
                      <span class="pipeline-elapsed"><n-icon><Clock /></n-icon>{{ formatRunClock(unitElapsed) }}</span>
                      <n-button v-if="hasActiveRun" size="tiny" quaternary :loading="pausing" @click="handlePause('graceful')">
                        <template #icon><n-icon><PlayerPause /></n-icon></template>暂停
                      </n-button>
                      <n-button v-if="hasActiveRun" size="tiny" quaternary :loading="pausing" @click="handlePause('force')">强制暂停</n-button>
                      <n-button v-if="activeRun && isPausedRunStatus(activeRun.status)" size="tiny" type="primary" :loading="resuming" @click="handleResume">
                        <template #icon><n-icon><PlayerPlay /></n-icon></template>继续
                      </n-button>
                      <n-popconfirm v-if="hasActiveRun || (activeRun && isPausedRunStatus(activeRun.status))" positive-text="中止" negative-text="继续运行" @positive-click="handleAbort">
                        <template #trigger>
                          <n-button size="tiny" type="error" quaternary :loading="aborting">
                            <template #icon><n-icon><PlayerPause /></n-icon></template>中止运行
                          </n-button>
                        </template>
                        中止后当前单元已生成的内容与对话记录将保留，确定中止当前运行？
                      </n-popconfirm>
                    </span>
                  </div>
                  <n-progress
                    v-if="!automaticRun"
                    type="line"
                    :percentage="progressPercent"
                    :height="6"
                    :show-indicator="false"
                    :status="activeRun.status === 'failed' ? 'error' : 'default'"
                  />
                  <p v-if="activeRun.pauseReason" class="pipeline-terminal-reason">
                    {{ pauseReasonLabel(activeRun.pauseReason) }}<span v-if="activeRun.retryAt"> · 下次重试 {{ historyTime(activeRun.retryAt) }}</span>
                  </p>
                  <p v-if="activeRun.terminalReason" class="pipeline-terminal-reason">{{ activeRun.terminalReason }}</p>
                  <ul class="pipeline-stat-row">
                    <li>{{ ui.tokensLabel }} {{ activeRun.stats.tokens.input + activeRun.stats.tokens.output + activeRun.stats.tokens.cacheRead }}</li>
                    <li>{{ ui.modelCallsLabel }} {{ activeRun.stats.modelCalls }}</li>
                    <li>{{ ui.repairRoundsLabel }} {{ activeRun.stats.repairRounds }}</li>
                    <li>警告 {{ Object.values(activeRun.units).reduce((sum, unit) => sum + (unit.warnings?.length ?? 0), 0) }}</li>
                  </ul>
                </div>

                <RunTimeline v-if="hasVisibleRunUnits || !automaticRun" :run="activeRun" :agent-label="agentLabel" @open-unit="openUnitDetail" />
              </template>
              <div v-else class="pipeline-hero-empty">
                <n-empty description="还没有正在运行的流水线；在左侧选择一条流水线并点击「运行」" />
              </div>
            </template>

            <!-- 编排视图 -->
            <div v-else ref="authoringRef" class="pipeline-authoring">
              <n-alert v-if="agentsError" type="error" size="small" :title="agentsError" />
              <div class="pipeline-authoring-head">
                <p class="pipeline-authoring-hint">{{ ui.authoringHint }}</p>
                <div class="pipeline-authoring-ops">
                  <n-button size="tiny" quaternary type="primary" :loading="creatingBlank" :disabled="creatingBlank" @click="createBlankPipeline">
                    <template #icon><n-icon><Plus /></n-icon></template>{{ ui.newPipeline }}
                  </n-button>
                  <n-button size="tiny" quaternary @click="openTemplatePicker">
                    <template #icon><n-icon><Template /></n-icon></template>从模板创建
                  </n-button>
                </div>
              </div>
              <!-- 每条流水线一块：名称、说明与区块树都在这一块里就地编辑（改动自动落盘）。
                   区块树只有这一处编辑面——此前另有一个「流水线编排」弹窗摊同一棵树，
                   两处保存口径相反，编辑流水线时弹窗与右侧各摊一份内容。 -->
              <div v-for="pipeline in pipelines" :key="pipeline.id" class="pipeline-authoring-entry" :data-pipeline-id="pipeline.id">
                <div class="pipeline-authoring-entry-head">
                  <n-input
                    class="pipeline-authoring-name"
                    size="small"
                    :bordered="false"
                    :value="authoringMetaOf(pipeline).name"
                    :maxlength="nameMaxLength"
                    :placeholder="ui.authoringNamePlaceholder"
                    @update:value="value => handleAuthoringMeta(pipeline.id, { name: value })"
                  />
                  <span class="pipeline-authoring-entry-count">{{ authoringBlocksOf(pipeline).length }} 个区块</span>
                  <n-button
                    size="tiny"
                    quaternary
                    :loading="savingAsTemplateId === pipeline.id"
                    :disabled="savingAsTemplateId !== null"
                    @click="savePipelineAsTemplate(pipeline)"
                  >
                    {{ ui.authoringSaveAsTemplate }}
                  </n-button>
                </div>
                <n-input
                  class="pipeline-authoring-desc"
                  type="textarea"
                  size="small"
                  :bordered="false"
                  :autosize="{ minRows: 1, maxRows: 3 }"
                  :value="authoringMetaOf(pipeline).description"
                  :maxlength="descriptionMaxLength"
                  :placeholder="ui.authoringDescriptionPlaceholder"
                  @update:value="value => handleAuthoringMeta(pipeline.id, { description: value })"
                />
                <BlockTreeEditor
                  class="pipeline-authoring-item"
                  :blocks="authoringBlocksOf(pipeline)"
                  :agents="agents"
                  :agents-error="agentsError"
                  :default-agent-id="defaultAgentId"
                  @change="next => handleAuthoringChange(pipeline.id, next)"
                />
                <n-alert
                  v-if="authoringViolationTextOf(pipeline.id)"
                  type="warning"
                  size="small"
                  class="pipeline-authoring-violation"
                  :title="`编排尚未落盘：${authoringViolationTextOf(pipeline.id)}`"
                >
                  <div class="pipeline-authoring-violation-actions">
                    <n-button size="tiny" @click="retryAuthoringPersist(pipeline.id)">重试落盘</n-button>
                  </div>
                </n-alert>
              </div>
              <!-- 空态可操作：零流水线时编排页必须给出「怎么开始」的入口，而不是一句无从落地的说明 -->
              <div v-if="!pipelines.length" class="pipeline-authoring-empty">
                <strong>{{ ui.emptyPipelines }}</strong>
                <p class="pipeline-authoring-empty-hint">{{ ui.emptyPipelinesHint }}</p>
                <div class="pipeline-authoring-empty-ops">
                  <n-button size="small" type="primary" :loading="creatingBlank" :disabled="creatingBlank" @click="createBlankPipeline">
                    <template #icon><n-icon><Plus /></n-icon></template>{{ ui.newPipeline }}
                  </n-button>
                  <n-button size="small" quaternary @click="openTemplatePicker">
                    <template #icon><n-icon><Template /></n-icon></template>从模板创建
                  </n-button>
                </div>
              </div>
            </div>

            <!-- 运行历史 -->
            <section v-if="store.runs.length" class="runs-history">
              <div class="runs-history-head">
                <span class="runs-history-title"><n-icon><History /></n-icon>运行历史</span>
                <span class="runs-history-count">{{ store.runs.length }}</span>
              </div>
              <button
                v-for="run in visibleRuns"
                :key="run.runId"
                type="button"
                class="run-history-row"
                :disabled="Object.keys(run.units).length === 0"
                :title="Object.keys(run.units).length === 0 ? '该运行没有单元记录' : '查看该运行的完整单元时间线'"
                @click="historyRunDialogId = run.runId"
              >
                <n-tag :type="runMeta(run.status).type" size="tiny" round>{{ runMeta(run.status).label }}</n-tag>
                <span class="run-history-name">{{ run.pipelineName ?? run.pipelineId }}</span>
                <span class="run-history-input">{{ run.params?.input ? run.params.input : '' }}</span>
                <span class="run-history-time">{{ historyTime(run.startedAt) }}</span>
              </button>
              <n-button
                v-if="store.runs.length > C().pipeline.runsVisibleMax"
                size="tiny"
                quaternary
                class="runs-history-toggle"
                @click="runsExpanded = !runsExpanded"
              >{{ runsExpanded ? '收起' : '展开全部' }}</n-button>
              <n-button
                v-if="!hasActiveRun && retryableRun"
                size="tiny"
                type="primary"
                quaternary
                class="runs-history-retry"
                @click="openRetryFailedDialog(retryableRun.runId)"
              >{{ ui.retryFailedUnits }}</n-button>
            </section>
          </section>
        </div>

        <!-- 历史运行详情：完整单元时间线（点击任一层进入单元详情），不把历史运行缩成首个单元 -->
        <n-modal
          :show="historyRunDialogId !== null"
          preset="card"
          class="ink-modal-wide history-run-modal"
          aria-label="运行详情"
          :closable="true"
          :close-on-esc="false"
          @update:show="value => { if (!value) historyRunDialogId = null }"
        >
          <template #header><strong>运行详情</strong></template>
          <RunTimeline
            v-if="historyRunDetail"
            :run="historyRunDetail"
            :agent-label="agentLabel"
            @open-unit="key => openUnitDetail(key, historyRunDetail?.runId)"
          />
          <template #footer>
            <div class="history-run-footer">
              <n-button
                v-if="historyRunDetail?.status === 'paused'"
                size="small"
                type="primary"
                :loading="resuming"
                @click="resumeRunId(historyRunDetail.runId)"
              >继续运行</n-button>
              <n-button
                v-if="!hasActiveRun && historyRunDetail && hasRetryable(historyRunDetail.runId)"
                size="small"
                type="primary"
                @click="openRetryFailedDialog(historyRunDetail.runId)"
              >{{ ui.retryFailedUnits }}</n-button>
              <n-button size="small" @click="historyRunDialogId = null">关闭</n-button>
            </div>
          </template>
        </n-modal>

        <!-- 模板选择：宽度随屏幕伸缩，列数随之铺开；选中后由底部按钮确认创建 -->
        <n-modal
          :show="templatePickerVisible"
          preset="card"
          class="ink-modal-fluid-wide template-picker-modal"
          aria-label="从模板创建"
          :closable="true"
          :close-on-esc="false"
          @update:show="value => { templatePickerVisible = value }"
        >
          <template #header><strong>{{ ui.templatePickerTitle }}</strong></template>
          <TemplateCardGrid
            v-model:selected-id="pickerTemplateId"
            :templates="applicableTemplates"
            aria-label="流水线模板"
            empty-text="暂无可用模板"
          />
          <template #footer>
            <div class="template-picker-footer">
              <span class="template-picker-hint">{{ ui.templatePickerHint }}</span>
              <n-button size="small" @click="templatePickerVisible = false">取消</n-button>
              <n-button
                size="small"
                type="primary"
                :disabled="!pickerTemplateId"
                :loading="applyingTemplateId !== null"
                @click="applySelectedTemplate"
              >{{ ui.templateCreateConfirm }}</n-button>
            </div>
          </template>
        </n-modal>

        <TemplateManager
          :show="templateManagerVisible"
          :templates="kindTemplates"
          :factory-missing="kindFactoryMissingTemplates"
          :default-kind="projectKind"
          :agents="agents"
          :agents-error="agentsError"
          :default-agent-id="defaultAgentId"
          @update:show="value => { templateManagerVisible = value }"
          @save="handleSaveTemplate"
          @remove="handleDeleteTemplate"
          @restore-defaults="handleRestoreTemplateDefaults"
          @merge-factory="handleMergeFactoryTemplates"
          @refresh="store.loadTemplates()"
        />

        <RuntimeScopeControls
          :show="runDialogVisible"
          :novel-id="props.novelId"
          :pipeline="runDialogPipeline"
          :resume-from-run-id="runDialogResume"
          :initial-input="runDialogPipeline ? (runInputs[runDialogPipeline.id] ?? '') : ''"
          @update:show="value => { runDialogVisible = value }"
          @update:input="value => { if (runDialogPipeline) runInputs = { ...runInputs, [runDialogPipeline.id]: value } }"
          @submit="confirmRun"
        />

        <UnitDetailDialog
          :show="unitDialogVisible"
          :unit="unitDialogUnit"
          :loading="unitDialogLoading"
          :live="activeRun?.status === 'running' && unitDialogUnit?.status === 'running'"
          :agent-label="agentLabel"
          @update:show="value => { unitDialogVisible = value }"
          @rollback="(versionId, filePath) => emit('rollback', versionId, filePath)"
        />
      </section>
    </Transition>
  </Teleport>
</template>

<style scoped>
.pipeline-drawer {
  position: fixed;
  z-index: var(--ink-z-modal);
  container-type: inline-size;
  container-name: pipeline-drawer;
  top: var(--ink-topbar-h);
  right: 0;
  bottom: 0;
  display: flex;
  width: min(var(--pipeline-drawer-w), calc(100vw - var(--pipeline-drawer-gap)));
  flex-direction: column;
  overflow: hidden;
  border-radius: var(--ink-radius-xl) 0 0 var(--ink-radius-xl);
  background: var(--ink-surface-glass-strong);
  box-shadow: var(--ink-shadow-lg), var(--ink-glow-subtle);
}
.pipeline-resize { position: absolute; z-index: 2; top: 0; bottom: 0; left: 0; width: 6px; cursor: col-resize; background: transparent; transition: background var(--ink-duration-fast); }
.pipeline-resize:hover, .pipeline-resize.is-dragging { background: var(--ink-accent); }
.pipeline-resize:focus-visible { background: var(--ink-accent); outline: 2px solid var(--ink-accent); outline-offset: -2px; }
.pipeline-resize::after { content: ''; position: absolute; inset: 0 -3px; }
.pipeline-header { display: flex; align-items: flex-start; justify-content: space-between; gap: var(--ink-sp-3); padding: var(--ink-sp-4) var(--ink-sp-4) var(--ink-sp-3); border-bottom: 1px solid var(--ink-line); }
.pipeline-title { display: grid; gap: var(--ink-sp-0); }
.pipeline-eyebrow { color: var(--ink-accent); font-size: var(--ink-fs-micro); font-weight: 700; letter-spacing: 0.08em; }
.pipeline-title strong { font-size: var(--ink-fs-lg); }
.pipeline-header-actions { display: flex; align-items: center; gap: var(--ink-sp-2); }
.pipeline-novel { max-width: 220px; overflow: hidden; color: var(--ink-text-sub); font-size: var(--ink-fs-sm); text-overflow: ellipsis; white-space: nowrap; }
.pipeline-body { display: grid; min-height: 0; flex: 1; grid-template-columns: 280px minmax(0, 1fr); }
.pipeline-side { display: flex; min-height: 0; flex-direction: column; padding: var(--ink-sp-3); border-right: 1px solid var(--ink-line); background: var(--ink-panel-sub); }
.pipeline-side :deep(.n-spin-container), .pipeline-side :deep(.n-spin-content) { display: flex; min-height: 0; flex: 1; flex-direction: column; }
.pipeline-side-error { flex: 0 0 auto; margin-bottom: var(--ink-sp-2); }
.pipeline-side-head { display: flex; align-items: center; justify-content: space-between; gap: var(--ink-sp-2); margin-bottom: var(--ink-sp-2); }
.pipeline-side-title { color: var(--ink-text-sub); font-size: var(--ink-fs-sm); font-weight: 700; white-space: nowrap; }
.pipeline-list { display: grid; gap: var(--ink-sp-2); overflow-y: auto; min-height: 0; flex: 1; align-content: start; }
.pipeline-card { display: grid; gap: var(--ink-sp-1); padding: var(--ink-sp-2); border: 1px solid var(--ink-line); border-radius: var(--ink-radius-md); background: var(--ink-surface-card); }
.pipeline-card-head { display: flex; align-items: center; justify-content: space-between; gap: var(--ink-sp-2); }
.pipeline-card-head strong { min-width: 0; overflow: hidden; font-size: var(--ink-fs-base); text-overflow: ellipsis; white-space: nowrap; }
.pipeline-card-desc { margin: 0; color: var(--ink-text-sub); font-size: var(--ink-fs-xs); }
.pipeline-card-actions { display: flex; align-items: center; gap: var(--ink-sp-1); }
.pipeline-card-actions-spacer { flex: 1; }
.pipeline-side-empty { margin-top: var(--ink-sp-6); }
.pipeline-hero { display: flex; min-width: 0; min-height: 0; flex-direction: column; gap: var(--ink-sp-3); padding: var(--ink-sp-4); overflow: auto; }
.pipeline-hero-head { display: flex; align-items: center; justify-content: space-between; gap: var(--ink-sp-3); }
.pipeline-view-tabs { display: flex; gap: var(--ink-sp-1); padding: 2px; border-radius: var(--ink-radius-md); background: var(--ink-panel-sub); }
.pipeline-view-tab { padding: 2px var(--ink-sp-3); border: none; border-radius: var(--ink-radius-sm); background: transparent; color: var(--ink-text-sub); font: inherit; font-size: var(--ink-fs-sm); cursor: pointer; }
.pipeline-view-tab.active { background: var(--ink-surface-card); color: var(--ink-text); font-weight: 700; }
.pipeline-hero-title { display: flex; align-items: center; gap: var(--ink-sp-2); min-width: 0; }
.pipeline-hero-title strong { overflow: hidden; font-size: var(--ink-fs-lg); text-overflow: ellipsis; white-space: nowrap; }
/* 自动创作运行卡：代次/阶段/批量/实时单元进度同屏，规划期不伪造 0/0 单元 */
.pipeline-auto-run { display: grid; gap: var(--ink-sp-2); padding: var(--ink-sp-3); border: 1px solid var(--ink-accent-line); border-radius: var(--ink-radius-lg); background: var(--ink-accent-soft); }
.pipeline-auto-run-head { display: flex; flex-wrap: wrap; align-items: center; gap: var(--ink-sp-2); }
.pipeline-auto-run-planning { color: var(--ink-text-sub); font-size: var(--ink-fs-xs); }
.pipeline-auto-run-metrics { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: var(--ink-sp-3); margin: 0; }
.pipeline-auto-run-metrics > div { min-width: 0; }
.pipeline-auto-run-metrics dt { color: var(--ink-text-sub); font-size: var(--ink-fs-xs); }
.pipeline-auto-run-metrics dd { margin: var(--ink-sp-1) 0 0; overflow-wrap: anywhere; color: var(--ink-text); font-size: var(--ink-fs-sm); font-weight: 700; font-variant-numeric: tabular-nums; }
.pipeline-progress { display: grid; gap: var(--ink-sp-2); padding: var(--ink-sp-3); border: 1px solid var(--ink-line); border-radius: var(--ink-radius-lg); background: var(--ink-panel-sub); }
.pipeline-progress-row { display: flex; align-items: center; justify-content: space-between; gap: var(--ink-sp-2); color: var(--ink-text-sub); font-size: var(--ink-fs-sm); }
.pipeline-progress-row-right { display: inline-flex; align-items: center; gap: var(--ink-sp-2); }
.pipeline-elapsed { display: inline-flex; align-items: center; gap: var(--ink-sp-1); font-variant-numeric: tabular-nums; }
.pipeline-terminal-reason { margin: 0; color: var(--ink-error); font-size: var(--ink-fs-xs); }
.pipeline-stat-row { display: flex; flex-wrap: wrap; gap: var(--ink-sp-3); margin: 0; padding: 0; list-style: none; color: var(--ink-text-disabled); font-size: var(--ink-fs-xs); }
.pipeline-hero-empty { display: grid; place-items: center; min-height: 260px; }
.pipeline-authoring { display: grid; gap: var(--ink-sp-3); }
.pipeline-authoring-hint { margin: 0; color: var(--ink-text-disabled); font-size: var(--ink-fs-xs); line-height: 1.5; }
/* 编排页头部：说明在左、两个入口在右（窄容器下换行，不裁按钮） */
.pipeline-authoring-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--ink-sp-2); }
.pipeline-authoring-ops { display: flex; flex-wrap: wrap; gap: var(--ink-sp-2); }
/* 每条流水线一块：区块树与「尚未落盘」原因条同属一个纵向单元，粘顶寻址入口不受影响 */
.pipeline-authoring-entry { display: grid; gap: var(--ink-sp-2); min-width: 0; }
/* 条目标题：多条流水线并存时，编排区必须能一眼分清正在编的是哪一条 */
.pipeline-authoring-entry-head { display: flex; align-items: center; gap: var(--ink-sp-2); min-width: 0; }
/* 名称就地编辑：无边框输入框，平时与标题文本同观感（悬停/聚焦才显出底色与下划线） */
.pipeline-authoring-name {
  flex: 1 1 auto;
  min-width: 0;
  background-color: transparent;
}
.pipeline-authoring-name:hover { background-color: var(--ink-surface-hover); }
.pipeline-authoring-name.n-input--focus {
  background-color: var(--ink-surface-hover);
  box-shadow: inset 0 -1px 0 0 var(--ink-accent);
}
.pipeline-authoring-name :deep(.n-input__input-el) { font-size: var(--ink-fs-base); font-weight: 600; }
.pipeline-authoring-entry-count { flex: 0 0 auto; color: var(--ink-text-disabled); font-size: var(--ink-fs-xs); white-space: nowrap; }
/* 说明就地编辑：单行起、按内容增高（最多三行），宽度铺满条目（与区块树同宽） */
.pipeline-authoring-desc {
  width: 100%;
  background-color: transparent;
}
.pipeline-authoring-desc:hover { background-color: var(--ink-surface-hover); }
.pipeline-authoring-desc.n-input--focus {
  background-color: var(--ink-surface-hover);
  box-shadow: inset 0 -1px 0 0 var(--ink-accent);
}
.pipeline-authoring-desc :deep(.n-input__textarea-el),
.pipeline-authoring-desc :deep(.n-input__input-el) { color: var(--ink-text-sub); font-size: var(--ink-fs-xs); }
.pipeline-authoring-item { min-width: 0; }
.pipeline-authoring-violation { margin: 0; }
.pipeline-authoring-violation-actions { display: flex; justify-content: flex-end; }
/* 零流水线时的可操作空态：给「怎么开始」两个真实入口，不是一句无从落地的说明 */
.pipeline-authoring-empty { display: grid; gap: var(--ink-sp-2); justify-items: start; padding: var(--ink-sp-4); border: 1px dashed var(--ink-line); border-radius: var(--ink-radius-lg); background: var(--ink-panel-sub); }
.pipeline-authoring-empty-hint { margin: 0; color: var(--ink-text-sub); font-size: var(--ink-fs-xs); line-height: 1.5; }
.pipeline-authoring-empty-ops { display: flex; flex-wrap: wrap; gap: var(--ink-sp-2); }
/* 模板选择弹窗：网格高度有上限（模板再多也不把弹窗撑出视口），底部一枚确认按钮 */
.template-picker-modal :deep(.template-card-grid-items) {
  --ink-template-grid-max-h: 46vh;
}
.template-picker-footer { display: flex; align-items: center; gap: var(--ink-sp-2); }
.history-run-footer { display: flex; align-items: center; justify-content: flex-end; gap: var(--ink-sp-2); }
.template-picker-hint { flex: 1; color: var(--ink-text-disabled); font-size: var(--ink-fs-xs); }
.runs-history { display: grid; gap: var(--ink-sp-1); margin-top: auto; padding-top: var(--ink-sp-2); border-top: 1px dashed var(--ink-line); }
.runs-history-head { display: flex; align-items: center; justify-content: space-between; }
.runs-history-title { display: inline-flex; align-items: center; gap: var(--ink-sp-1); color: var(--ink-text-sub); font-size: var(--ink-fs-sm); font-weight: 700; }
.runs-history-count { color: var(--ink-text-disabled); font-size: var(--ink-fs-xs); }
.run-history-row { display: flex; align-items: center; gap: var(--ink-sp-2); padding: var(--ink-sp-1) var(--ink-sp-2); border: none; border-radius: var(--ink-radius-md); background: var(--ink-panel-sub); font: inherit; cursor: pointer; text-align: left; }
.run-history-row:hover { background: var(--ink-surface-hover); }
.run-history-row:disabled { cursor: default; opacity: 0.6; }
.run-history-name { flex: 0 1 auto; min-width: 0; overflow: hidden; color: var(--ink-text); font-size: var(--ink-fs-sm); text-overflow: ellipsis; white-space: nowrap; }
.run-history-input { flex: 1 1 auto; min-width: 0; overflow: hidden; color: var(--ink-text-sub); font-size: var(--ink-fs-xs); text-overflow: ellipsis; white-space: nowrap; }
.run-history-time { color: var(--ink-text-disabled); font-size: var(--ink-fs-xs); white-space: nowrap; }
.runs-history-toggle, .runs-history-retry { justify-self: start; }
.pipeline-drawer-enter-active, .pipeline-drawer-leave-active { transition: opacity var(--ink-duration-base) var(--ink-ease-out), transform var(--ink-duration-base) var(--ink-ease-out); }
.pipeline-drawer-enter-from, .pipeline-drawer-leave-to { opacity: 0; transform: translateX(24px); }
@container pipeline-drawer (max-width: 900px) {
  .pipeline-body { grid-template-columns: 240px minmax(0, 1fr); }
  .pipeline-auto-run-metrics { grid-template-columns: repeat(2, minmax(0, 1fr)); }
}
@container pipeline-drawer (max-width: 620px) {
  .pipeline-body { grid-template-columns: minmax(0, 1fr); grid-template-rows: minmax(0, 40%) minmax(0, 1fr); }
  .pipeline-side { border-right: none; border-bottom: 1px solid var(--ink-line); }
}
</style>