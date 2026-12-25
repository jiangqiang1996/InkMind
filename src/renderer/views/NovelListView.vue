<template>
  <main class="novel-list-view">
    <AppHeader
      :workspace-path="store.workspacePath"
      :importing="store.importing"
      :assistant-open="assistant.panelOpen"
      :assistant-badge="fabBadgeCount"
      :create-label="store.listKind === 'screenplay' ? LIST_UI.header.createScreenplayLabel : LIST_UI.header.createNovelLabel"
      :show-external-import="store.listKind === 'novel'"
      @create-novel="handleCreate"
      @import-novel="handleImport"
      @import-external="handleImportExternal"
      @open-settings="handleOpenSettings"
      @toggle-assistant="assistant.setPanelOpen(!assistant.panelOpen)"
    />
    <!-- 双栏体（工作空间 .workspace-body 同源：左侧列表主区 + 右侧助手抽屉同级 flex 项，非覆盖层） -->
    <div class="list-body">
      <div class="list-main">
        <!-- 内容带：宽窗（2K/带鱼屏）下把标题、工具条与卡片网格收进一条可扫读的内容带并居中，
             副标题不再被 space-between 推到窗口另一端，卡片网格不再横跨整块屏 -->
        <div class="list-content" :style="{ maxWidth: `${LIST_UI.contentMaxWidthPx}px` }">
          <header class="page-intro">
            <div class="page-intro-text">
              <div class="list-kind-tabs" role="tablist" aria-label="作品类型列表">
                <button
                  v-for="kind in (['novel', 'screenplay'] as const)"
                  :key="kind"
                  type="button"
                  role="tab"
                  class="list-kind-tab"
                  :class="{ active: store.listKind === kind }"
                  :aria-selected="store.listKind === kind"
                  :data-testid="`list-kind-tab-${kind}`"
                  @click="store.setListKind(kind)"
                >
                  {{ LIST_UI.listKinds[kind] }}
                  <span class="list-kind-count">{{ kindCounts[kind] }}</span>
                </button>
              </div>
              <h1>{{ LIST_UI.pageTitle }}</h1>
              <p>{{ LIST_UI.pageSubtitle }}</p>
            </div>
            <!-- 统计条：按当前页签作品类型实时求和 -->
            <div v-if="listStatusForKind === 'loaded'" class="page-intro-stats">
              <div class="stat">
                <b>{{ kindNovels.length }}</b>
                <span>{{ store.listKind === 'screenplay' ? LIST_UI.stats.screenplaysLabel : LIST_UI.stats.novelsLabel }}</span>
              </div>
              <div class="stat">
                <b>{{ totalChapters.toLocaleString() }}</b>
                <span>{{ store.listKind === 'screenplay' ? LIST_UI.stats.episodesLabel : LIST_UI.stats.chaptersLabel }}</span>
              </div>
            </div>
          </header>

          <LoadingSkeleton v-if="store.pathStatus === 'loading'" label="正在加载工作空间" />
          <ErrorState v-else-if="store.pathStatus === 'error'" title="工作空间读取失败" :message="store.pathError" @retry="handleRetryPath" />
          <!-- 兜底引导：常规首启由路由门禁（router/index.ts beforeEach）强制落在 WelcomeView，
               本分支只覆盖守卫放行后路径又变空的竞态（如守卫 fail-open 后 getPath 恢复返回空） -->
          <section v-else-if="!store.workspacePath" class="workspace-guide" aria-label="全局工作空间设置引导">
            <div class="workspace-guide-icon" aria-hidden="true">墨</div>
            <div class="workspace-guide-title">先设置工作空间</div>
            <p class="workspace-guide-subtitle">所有作品都会保存在这个目录下，之后可在设置中修改。</p>
            <n-button type="primary" :loading="pickingDirectory" @click="handlePickDirectory">
              选择目录
            </n-button>
          </section>

          <template v-else>
            <LoadingSkeleton v-if="listStatusForKind === 'loading'" label="正在加载作品列表" />
            <ErrorState v-else-if="listStatusForKind === 'error'" title="作品列表加载失败" :message="store.listError" @retry="store.loadNovels" />
            <NovelEmptyState v-else-if="listStatusForKind === 'empty'" :kind="store.listKind" :scanning="store.scanning" @create="handleCreate" @scan="handleScan" />
            <template v-else>
              <!-- 工具条常驻列表态：过滤 + 排序 + 计数 + 批量删除 + 工作空间扫描
                   （列表是检索型界面，卡片数一多必须能收窄；删除与扫描都是列表级动作，落在常驻工具条上）。
                   粘顶：滚动容器是 .list-main，工具条在 .list-content 内 sticky 到容器顶，
                   滚到列表深处仍能改查询与排序——过滤框滚走等于寻址入口消失。
                   不用固定定位：fixed 会脱离 .list-main 的裁剪区，横向拖不出内容带边界 -->
              <NovelListToolbar
                v-model:query="novelQuery"
                v-model:sort-key="novelSortKey"
                v-model:select-all="allVisibleSelected"
                :matched-count="visibleNovels.length"
                :total-count="kindNovels.length"
                :selected-count="selectedNovels.length"
                :scanning="store.scanning"
                :kind="store.listKind"
                @clear-selection="clearSelection"
                @delete-selected="handleDeleteSelected"
                @scan="handleScan"
              />
              <!-- 过滤零命中空态：与「没有小说」空态区分，给出可回退的清搜索出口 -->
              <section v-if="visibleNovels.length === 0" class="list-no-result" aria-label="搜索无结果">
                <p class="list-no-result-text">{{ LIST_UI.toolbar.searchNoResult }}</p>
                <n-button size="small" @click="novelQuery = ''">{{ LIST_UI.toolbar.searchClearLabel }}</n-button>
              </section>
              <NovelList
                v-else
                :novels="visibleNovels"
                :opening-novel-ids="store.openingNovelIds"
                :exporting-novel-ids="store.exportingNovelIds"
                :export-progress="store.exportProgress"
                :fallback-author="fallbackAuthor"
                :selected-ids="selectedIds"
                @select="handleSelect"
                @delete="handleDelete"
                @export="handleExport"
                @toggle-select="handleToggleSelect"
                @rename="handleRename"
                @update-author="handleUpdateAuthor"
              />
            </template>
          </template>

          <CreateNovelDialog
            v-model:visible="store.createDialogVisible"
            :submitting="store.createDialogStatus === 'submitting' || store.createDialogStatus === 'closing'"
            :error="store.createDialogError"
            :initial-kind="store.listKind"
            :projects="store.novels"
            @confirm="handleCreateConfirm"
            @cancel="store.hideCreateDialog"
          />
          <DeleteConfirmDialog
            v-model:visible="store.deleteDialogVisible"
            :novels="store.novelsToDelete"
            :submitting="store.deleteDialogStatus === 'submitting' || store.deleteDialogStatus === 'closing'"
            :error="store.deleteDialogError"
            @confirm="handleDeleteConfirm"
            @cancel="store.hideDeleteDialog"
          />
        </div>
      </div>

      <!-- 全局助手：按需挂载（面板 v-show），全局会话流式事件只投递本窗。
           默认折叠时不加载聊天/工具卡/事件汇聚整条依赖链，列表首屏只付列表本身的解析成本；
           面板打开或有在途任务/待确认卡时挂载（任务期间保持挂载，事件订阅不中断）。 -->
      <GlobalAssistantPanel v-if="assistantMounted" />
      <!-- 导入外部小说弹窗：仅小说列表可用（头部按钮唤起，确定后全局助手直接开始导入任务） -->
      <ImportExternalDialog v-if="store.listKind === 'novel'" v-model:show="importDialogOpen" />
      <!-- 全局助手边缘图标轨（工作空间 collapsed-rail--right 同源：48px 贴右缘常驻，点击展开；
           类名 ga-fab 保留供 e2e 入口断言） -->
      <button
        v-show="!assistant.panelOpen"
        type="button"
        class="ga-fab"
        :class="{ running: assistant.activeDelegateCount > 0 || assistant.hasActiveChat }"
        :title="assistant.activeDelegateCount > 0 ? '后台导入/建书任务执行中，点击查看进度' : assistant.hasActiveChat ? 'AI 正在回复，点击查看进度或中止' : `${fabLabel} · 展开面板`"
        :aria-label="fabBadgeCount ? `展开${fabLabel}（${fabBadgeCount} 条待处理）` : `展开${fabLabel}`"
        @click="assistant.setPanelOpen(true)"
      >
        <n-icon :size="18"><ChevronsLeft /></n-icon>
        <n-icon :size="18"><MessageCircle /></n-icon>
        <!-- 待处理徽标：确认卡、在途问答卡与在途委派执行合并计数（面板收起时是唯一提示） -->
        <span v-if="fabBadgeCount" class="ga-fab-badge">{{ fabBadgeCount }}</span>
      </button>
    </div>
  </main>
</template>

<script setup lang="ts">
import { describeThrown } from '../utils/errors'
import { useMacMenu } from '../composables/useMacMenu'
import { useTheme } from '../composables/useTheme'
import { computed, defineAsyncComponent, ref, onMounted, onUnmounted, watch } from 'vue'
import { ChevronsLeft, MessageCircle } from '@vicons/tabler'
import AppHeader from '../components/workspace/AppHeader.vue'
import NovelList from '../components/workspace/NovelList.vue'
import NovelListToolbar from '../components/workspace/NovelListToolbar.vue'
import NovelEmptyState from '../components/workspace/NovelEmptyState.vue'
import LoadingSkeleton from '../components/workspace/LoadingSkeleton.vue'
import ErrorState from '../components/workspace/ErrorState.vue'
// 三个模态对话框懒挂载（与编辑区 EditorLayout 的弹窗口径一致）：仅「建书/删除/导入」
// 点击才渲染，首屏不随列表视图 chunk 解析执行；表单类型经 import type 静态擦除
const CreateNovelDialog = defineAsyncComponent(() => import('../components/workspace/CreateNovelDialog.vue'))
const DeleteConfirmDialog = defineAsyncComponent(() => import('../components/workspace/DeleteConfirmDialog.vue'))
const ImportExternalDialog = defineAsyncComponent(() => import('../components/workspace/ImportExternalDialog.vue'))
import type { CreateNovelFormData } from '../components/workspace/CreateNovelDialog.vue'
import type { DeleteNovelFormData } from '../components/workspace/DeleteConfirmDialog.vue'
import { useWorkspaceStore } from '../stores/workspace'
import { discreteMessage } from '../composables/discrete'
const GlobalAssistantPanel = defineAsyncComponent(() => import('../components/workspace/GlobalAssistantPanel.vue'))
import { useGlobalAssistantStore } from '../stores/globalAssistant'
import { useQuestionsStore } from '../stores/questions'
import { useApprovalStore } from '../stores/approval'
import { filterNovels, sortNovels } from '../utils/novel-list'
import type { NovelItem, WorkTrack } from '@shared/types'
import type { NovelListSortKey } from '@shared/app-constants'
import { C } from '@shared/app-config'

const store = useWorkspaceStore()
const pickingDirectory = ref(false)
const importDialogOpen = ref(false)
const assistant = useGlobalAssistantStore()
const questions = useQuestionsStore()
const approvals = useApprovalStore()
/** 列表窗界面文案（真源 defaults/constants.json novelListUi） */
const LIST_UI = C().novelListUi
/** 工具条过滤串与排序档（组件状态，不落盘：排序偏好随工作空间语义变动，跨会话保留价值低，
    反而会让用户困惑「为什么昨天顺序不一样」——确定性由 recent 档 + 书名兜底保证） */
const novelQuery = ref('')
const novelSortKey = ref<NovelListSortKey>('recent')
/** 单本有效作者名（记录自有 → 全局默认回退），过滤「作者名」时与卡片副标题同口径 */
const effectiveAuthorOf = (novel: NovelItem): string => novel.author?.trim() || fallbackAuthor.value.trim()
/** 作品类型：列表记录由主进程归一，缺省按小说处理 */
const kindOf = (novel: NovelItem): WorkTrack => novel.kind ?? 'novel'
/** 当前页签作品集（小说 / 剧本两个独立列表） */
const kindNovels = computed(() => store.novels.filter(novel => kindOf(novel) === store.listKind))
/** 两个页签的数量角标 */
const kindCounts = computed(() => ({
  novel: store.novels.filter(novel => kindOf(novel) === 'novel').length,
  screenplay: store.novels.filter(novel => kindOf(novel) === 'screenplay').length,
}))
/** 当前页签列表状态：store 列表为空且无错误时按当前页签是否为空呈现空态 */
const listStatusForKind = computed(() => {
  if (store.listStatus === 'loading' || store.listStatus === 'error') return store.listStatus
  return kindNovels.value.length === 0 ? 'empty' : 'loaded'
})
/** 渲染用列表：当前页签 -> 过滤 -> 排序 */
const visibleNovels = computed(() => sortNovels(filterNovels(kindNovels.value, novelQuery.value, effectiveAuthorOf), novelSortKey.value))
/** 批量删除的勾选集（纯组件状态，不落盘：勾选是本轮操作意图，跨会话保留只会留下看不见的陈旧选中） */
const selectedIds = ref<string[]>([])
/** 统计条的总章节/总集数：仅对当前页签列表求和 */
const totalChapters = computed(() => kindNovels.value.reduce((sum, novel) => sum + (Number.isFinite(novel.chapterCount) ? novel.chapterCount : 0), 0))
watch(() => store.listKind, () => {
  selectedIds.value = []
  novelQuery.value = ''
})
/** 已勾选且仍在列表中的小说：只认当前筛选结果（勾选是「这一屏上要处理的几本」，
 *  过滤后仍指向看不见的书会让「删除所选」误删用户此刻没看到的条目）；
 *  经 novels 求交自愈——列表刷新后已删/已消失的条目自动退出勾选。 */
const selectedNovels = computed(() => visibleNovels.value.filter(novel => selectedIds.value.includes(novel.id)))
/** 全选开关的目标值（作用于当前筛选结果）：v-model:select-all 双向绑定的唯一真源 */
const allVisibleSelected = computed({
  get: () => visibleNovels.value.length > 0 && visibleNovels.value.every(novel => selectedIds.value.includes(novel.id)),
  set: (value: boolean) => {
    if (value) {
      selectedIds.value = visibleNovels.value.map(novel => novel.id)
      return
    }
    // 取消全选只撤当前可见项，不动（理论上不存在的）筛选外勾选
    const visible = new Set(visibleNovels.value.map(novel => novel.id))
    selectedIds.value = selectedIds.value.filter(id => !visible.has(id))
  }
})
// 过滤条件一变，勾选集立即收敛到新的可见集合：看不见的条目不得留在批量删除的目标里
watch(novelQuery, () => {
  const visible = new Set(visibleNovels.value.map(novel => novel.id))
  selectedIds.value = selectedIds.value.filter(id => visible.has(id))
})
const handleToggleSelect = (novelId: string, selected: boolean) => {
  selectedIds.value = selected
    ? [...new Set([...selectedIds.value, novelId])]
    : selectedIds.value.filter(id => id !== novelId)
}
const clearSelection = () => { selectedIds.value = [] }
/** 批量删除：与单本共用同一确认对话框（目标为当前勾选集） */
const handleDeleteSelected = () => {
  if (selectedNovels.value.length === 0) return
  store.showDeleteDialog(selectedNovels.value)
}
/** 工作空间扫描（找回「仅移除列表」删掉的书）：未配置工作空间时先走统一引导 */
const handleScan = async () => {
  if (!(await ensureWorkspace())) return
  await store.scanNovels()
}
// FAB 徽标合并计数：确认卡排队 + 在途问答卡（模型暂停等待作答时面板可能收起）+ 待审批请求
// + 在途委派执行（导入/建书后置）+ 主对话在途（普通对话没有待处理卡，但面板收起时必须能看出它还在跑并有停止入口）
const fabBadgeCount = computed(() =>
  assistant.pendingActions.length
  + questions.pending.length
  + approvals.pending.length
  + assistant.activeDelegateCount
  + (assistant.hasActiveChat ? 1 : 0),
)
/** 助手面板是否挂载：折叠且无在途任务/待确认卡时完全不加载聊天依赖链；
 *  任务期间保持挂载，流式事件订阅不会因收起面板中断。 */
const assistantMounted = computed(() =>
  assistant.panelOpen
  || assistant.pendingActions.length > 0
  || assistant.activeDelegateCount > 0
  || assistant.hasActiveChat
  // 排队消息、待答问答卡与待审批请求只在面板挂载时接收主进程推送：收起面板就卸载订阅
  // 会让它们静默丢失（审批卡渲染在面板内的 ChatActionDock，与问答卡同一防御口径）
  || assistant.pendingQueue.length > 0
  || questions.pending.length > 0
  || approvals.pending.length > 0
)
// 入口按钮文案消费常量真源（globalAssistant.entryButtonLabel）：C() 是 preload 引导期注入的
// 常量快照（主进程 reloadAppConstants 只刷主进程侧），setup 期一次性捕获即可——迁移后列表窗
// 不重建时重读 C() 恒返旧快照，文案类改动在窗口重建后生效（与 global-assistant.ts 口径一致）
const fabLabel = ref(C().globalAssistant.entryButtonLabel)
// 全局默认作者名（卡片副标题回退源）：经 IPC 向主进程实时读取（区别于 C() 常量快照，
// 迁移后无需窗口重建即可取到新值），在 refreshWorkspace 内重取；加载失败静默留痕（副标题只显示创建日期）
const fallbackAuthor = ref('')
/** 全局默认作者名读取世代：连续广播/刷新时仅采纳最后一次响应，乱序迟到响应不得覆盖新值。 */
let fallbackAuthorRequest = 0
function refreshFallbackAuthor(): void {
  const seq = ++fallbackAuthorRequest
  let pending: Promise<{ authorName?: string }>
  try {
    pending = window.inkmind.image.authorGet()
  } catch (e) {
    // preload 桥缺失或同步抛错：不得击穿工作空间刷新
    console.warn('[NovelListView] 全局默认作者名读取失败:', describeThrown(e))
    return
  }
  void pending.then(result => {
    if (seq === fallbackAuthorRequest) fallbackAuthor.value = result?.authorName ?? ''
  }, e => {
    console.warn('[NovelListView] 全局默认作者名读取失败:', describeThrown(e))
  })
}

// 工作空间变更推送的退订句柄：组件卸载时退订，避免离开列表页后仍触发刷新
let unsubscribeWorkspaceChanged: (() => void) | null = null
// 小说记录变更推送（全局助手建书/导入、zip 导入、删除）：列表即时刷新
let unsubscribeNovelsChanged: (() => void) | null = null
// 跨窗口配置变更推送：设置窗保存/删除自定义代理或技能绑定变更后，本窗全局助手的
// 代理下拉与斜杠技能集即时刷新（面板 v-show 常驻挂载，不订阅则停留旧值直至窗口重建）
let unsubscribeRendererConfig: (() => void) | null = null

// 重载工作空间路径与小说列表（挂载与迁移推送共用）：在途 Promise 去重——
// 迁移推送与显式调用可能同刻到达，并发双刷新浪费 IPC 且列表可能闪烁两次。
// 在途期间到达的推送不直接丢弃：置 trailing 标记，在途完成后补跑一轮
// （推送可能晚于在途刷新的读盘时机到达，合并会让其后发生的迁移变更丢失）
let refreshInFlight: Promise<void> | null = null
let refreshTrailing = false
const refreshWorkspace = (): Promise<void> => {
  if (refreshInFlight) {
    refreshTrailing = true
    return refreshInFlight
  }
  let settled = false
  const run = (async () => {
    try {
      // 非关键路径（全局默认作者名）自带兜底：preload 桥缺失时 authorGet 会同步抛错，
      // 不得击穿工作空间刷新（句柄登记时序见下方）
      refreshFallbackAuthor()
      const hadContent = store.pathStatus === 'ready' && (store.listStatus === 'loaded' || store.listStatus === 'empty')
      await store.loadWorkspacePath({ silent: hadContent })
      if (store.workspacePath) await store.loadNovels({ silent: hadContent })
    } finally {
      settled = true
      refreshInFlight = null
      // 补跑在置空后进行：递归入口重新走「无在途即启动新一轮」路径
      if (refreshTrailing) {
        refreshTrailing = false
        void refreshWorkspace()
      }
    }
  })()
  // 结构兜底：loadWorkspacePath/loadNovels 的契约由 store 内部各自 catch 保证不拒（见下方迁移刷新注释），
  // 但订阅方一律 `void` 调用——契约破防时会变成 unhandled rejection，这里归一为告警留痕
  run.catch(e => console.warn('[NovelListView] 工作空间刷新失败:', describeThrown(e)))
  // 句柄登记晚于「finally 是否已同步跑完」的判定：IIFE 若在首个 await 前同步抛错，
  // finally 会同步执行（settled=true），此时再把已拒绝的 Promise 登记为去重句柄，
  // 之后每次刷新都会短路返回它，工作空间/列表刷新永久失效
  if (!settled) refreshInFlight = run
  return run
}

onMounted(async () => {
  // 审批卡订阅（幂等 init）：面板收起时 FAB 徽标仍要能看见待审批请求
  approvals.init()
  // 问答卡订阅（幂等 init）：跨书委派会话的提问按 hostSurface 投递列表窗，而全局助手面板
  // 懒挂载——若只在面板挂载时订阅，面板首开前到达的提问会落空（主进程只推一次），
  // 徽标与自动展开面板都依赖 pending，模型将无限等待。与 approvals 同口径窗口级订阅。
  questions.init()
  // 设置窗口完成迁移时主进程推送 settings:workspace-changed：AppHeader 路径与小说列表即时刷新
  unsubscribeWorkspaceChanged = window.inkmind.settings.onWorkspaceChanged(() => { void refreshWorkspace() })
  unsubscribeNovelsChanged = window.inkmind.workspace.onNovelsChanged(() => { void refreshWorkspace() })
  unsubscribeRendererConfig = window.inkmind.settings.onRendererConfigChanged(payload => {
    // 比照 EditorLayout 的分流口径：customAgents 重载代理清单（含缺省选中与技能重拉），
    // skillBindings 仅重拉当前代理的技能列表
    if (payload.kind === 'customAgents') void assistant.loadAgents()
    else if (payload.kind === 'skillBindings') void assistant.reloadSkills()
    else if (payload.kind === 'author') refreshFallbackAuthor()
  })
  // 模型清单不在列表首帧预取，避免为设置数据提前引导模型运行时；全局助手面板懒挂载时再加载。
  await refreshWorkspace()
})

onUnmounted(() => {
  unsubscribeWorkspaceChanged?.()
  unsubscribeNovelsChanged?.()
  unsubscribeRendererConfig?.()
  approvals.dispose()
  // 在途提问卡片有意保留（主进程只推一次，清掉模型会无限等待）；dispose 只退订
  questions.dispose()
})

// 路径读取失败的重试出口：与 ErrorState 的 retry 事件对接（区别于「未配置」引导路径）
const handleRetryPath = () => { void refreshWorkspace() }

/** 无工作空间时的统一引导（新建/导入/外部导入三入口共用）：info 提示 + 目录选择 + 再次判空，
 *  返回是否已具备工作空间。三入口同名守卫此前逐字手抄，改口径时极易漏改一处。
 *  前提：仅在「无工作空间」路径调用（内部据此依赖 handlePickDirectory 失败清空 workspacePath 的语义） */
const ensureWorkspace = async (): Promise<boolean> => {
  if (store.workspacePath) return true
  // 无工作空间时点击必须有可感知引导：直接弹系统目录选择器会让用户不明所以
  discreteMessage.info('请先选择工作空间目录')
  await handlePickDirectory()
  return Boolean(store.workspacePath)
}

const handleCreate = async () => {
  if (!(await ensureWorkspace())) return
  store.showCreateDialog()
}

const handleSelect = (novelId: string) => {
  void store.openNovel(novelId)
}

const handleOpenSettings = () => {
  // IPC 失败必须可感知：裸 void 的未处理拒绝只进日志，点击「设置」静默无响应
  window.inkmind.workspace.showSettings().catch(() => discreteMessage.error('打开设置失败，请重试'))
}

const handleExport = (novel: NovelItem) => {
  void store.exportNovel(novel.id)
}

// 卡片书名内联编辑提交（书号解耦：只动记录展示字段，成功后 store 内刷新列表）
const handleRename = async (novel: NovelItem, name: string) => {
  await store.updateNovelMeta(novel.id, { name })
}

/** 卡片作者名内联编辑（空串=清除回落全局默认）：与书名同走 updateNovelMeta 单一链路 */
const handleUpdateAuthor = async (novel: NovelItem, author: string) => {
  await store.updateNovelMeta(novel.id, { author })
}

const handleImport = async () => {
  // 导入需要已选工作空间作为落地根：与「新建」同口径先引导选择目录；
  // 选完目录后 await 续接导入（对齐 handleCreate），不再要求用户二次点击
  if (!(await ensureWorkspace())) return
  void store.importNovel()
}

const { toggleTheme } = useTheme()
useMacMenu<'library'>({
  'new-work': handleCreate,
  'import-work': () => { if (!store.importing) void handleImport() },
  'scan-workspace': () => { if (!store.scanning) void handleScan() },
  'toggle-panel': () => assistant.setPanelOpen(!assistant.panelOpen),
  'toggle-theme': toggleTheme,
}, () => pickingDirectory.value || store.createDialogVisible || store.deleteDialogVisible || importDialogOpen.value)

const handleImportExternal = async () => {
  // 弹窗选稿 + 档位 → 确定后全局助手直接开始导入任务（提示词路径的同语义快捷方式）
  if (!(await ensureWorkspace())) return
  importDialogOpen.value = true
}

const handlePickDirectory = async () => {
  if (pickingDirectory.value) return
  pickingDirectory.value = true
  try {
    const result = await window.inkmind.workspace.pickDirectory()
    if (result.path) {
      const migration = await window.inkmind.settings.workspaceMigrate({ toPath: result.path })
      // 契约声明 success 标志：软失败（false）同样按失败处理，避免静默刷新出旧工作空间数据；
      // 主进程迁移失败恒 throw 中文原因（契约无 reason 字段），此处固定文案兜底
      if (!migration.success) throw new Error('工作空间迁移失败')
      // 迁移成功后的刷新不会抛错：loadWorkspacePath/loadNovels 内部各自 catch（写入 listError/console），
      // 外层 catch 只可能由 pickDirectory/workspaceMigrate 失败（含软失败）触发，此时清空路径是正确的
      discreteMessage.success('工作空间已迁移')
      await refreshWorkspace()
    }
  } catch (error) {
    // 错误已由 discreteMessage 呈现；不再写入 store.listError（无工作空间时列表区不渲染，写入不可见）
    const msg = describeThrown(error, '选择工作空间失败')
    // 前提限定：本函数当前仅经 ensureWorkspace（无工作空间引导路径）调用——有工作空间时不进入选择，
    // 失败时清空 workspacePath 是安全的；若在已有工作空间的场景复用，须改为仅在原本为空时置空
    store.workspacePath = ''
    discreteMessage.error(msg)
  } finally {
    pickingDirectory.value = false
  }
}

const handleCreateConfirm = async (data: CreateNovelFormData) => {
  await store.createNovel(data)
  if (store.createDialogStatus === 'closing') store.hideCreateDialog()
}

const handleDelete = (novel: NovelItem) => {
  store.showDeleteDialog([novel])
}

const handleDeleteConfirm = async ({ novelIds, deleteFiles }: DeleteNovelFormData) => {
  await store.deleteNovels(novelIds, deleteFiles)
  if (store.deleteDialogStatus === 'closing') {
    // 已删条目不再需要留在勾选集：清空后批量操作段随计数归零而收起
    clearSelection()
    store.hideDeleteDialog()
  }
}
</script>

<style scoped>
.novel-list-view {
  display: flex;
  flex-direction: column;
  height: 100dvh;
  overflow: hidden;
  background: var(--ink-bg);
}
/* 双栏体（工作空间 .workspace-body 同源：行向 flex，抽屉开合仅挤压主区，无覆盖层级） */
.list-body {
  display: flex;
  flex: 1;
  min-height: 0;
  overflow: hidden;
}
.list-main {
  flex: 1;
  min-width: 0;
  overflow-y: auto;
  /* 容器查询锚点：助手抽屉拖宽会改本列宽度而视口不变，窄档必须按本容器宽度触发 */
  container-type: inline-size;
  container-name: list-main;
}
/* 内容带：宽窗下居中收窄（宽度上限走 :style 绑定的常量 novelListUi.contentMaxWidthPx），
   让标题、工具条与卡片网格共享同一条左边界，超宽屏右侧留白对称 */
.list-content {
  margin: 0 auto;
}
/* 搜索零命中空态：与「没有小说」空态（引导新建）区分，动词是回退到全量列表 */
.list-no-result {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: var(--ink-sp-3);
  padding: var(--ink-sp-7) var(--ink-sp-6);
  text-align: center;
}
.list-no-result-text {
  color: var(--ink-text-sub);
}
.workspace-guide {
  display: flex;
  min-height: 480px; /* 无 --ink-sp-* token 对应的视口级尺寸，保留字面量 */
  align-items: center;
  justify-content: center;
  padding: var(--ink-sp-6);
  flex-direction: column;
  gap: var(--ink-sp-4);
  text-align: center;
}
.workspace-guide-icon {
  display: grid;
  width: 64px;
  height: 64px;
  place-items: center;
  border-radius: var(--ink-radius-xl);
  background: linear-gradient(135deg, var(--ink-surface-empty-icon), var(--ink-panel-raised));
  border: 1px solid var(--ink-surface-empty-border);
  color: var(--ink-accent);
  font-family: var(--ink-font-serif);
  font-size: 26px;
  font-weight: 700;
}
.workspace-guide-title {
  font-size: var(--ink-fs-title);
  font-weight: 600;
}
.workspace-guide-subtitle {
  max-width: 400px;
  color: var(--ink-text-sub);
}
/* 页首：标题与副标题成组居左，右侧统计条同排。
   原先 justify-content: space-between 把副标题推到内容带另一端——宽屏下两者相隔上千像素，
   副标题成了一枚与标题无视觉关联的浮字。改为一组左对齐 + 统计条右对齐：副标题紧跟标题读作一句，
   窄屏（≤1023px）纵向堆叠的响应式契约保持不变。 */
.list-kind-tabs {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 3px;
  margin-bottom: var(--ink-sp-2);
  border: 1px solid var(--ink-border-light);
  border-radius: var(--ink-radius-md);
  background: var(--ink-panel-sub);
}
.list-kind-tab {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 5px 14px;
  border: none;
  border-radius: var(--ink-radius-sm);
  background: transparent;
  color: var(--ink-text-sub);
  font-size: var(--ink-fs-base);
  cursor: pointer;
}
.list-kind-tab:hover { color: var(--ink-text); }
.list-kind-tab.active {
  background: var(--ink-panel-raised);
  color: var(--ink-accent);
  font-weight: 700;
  box-shadow: var(--ink-shadow-xs);
}
.list-kind-count { font-size: var(--ink-fs-xs); color: var(--ink-text-muted); }
.page-intro {
  display: flex;
  align-items: flex-end;
  justify-content: space-between;
  gap: var(--ink-sp-4);
  /* 水平 sp-8=40：与 .novel-list 的网格 padding 同一条左边界（消除原先 16px 的水平差） */
  padding: var(--ink-sp-7) var(--ink-sp-8) var(--ink-sp-5);
}
.page-intro-text {
  display: flex;
  align-items: baseline;
  gap: var(--ink-sp-4);
  min-width: 0;
}
.page-intro h1 {
  color: var(--ink-text);
  font-size: var(--ink-fs-hero);
  font-weight: 600;
  letter-spacing: -0.015em;
  line-height: 1.25;
}
.page-intro p {
  color: var(--ink-text-sub);
}
.page-intro-stats {
  display: flex;
  gap: var(--ink-sp-5);
  flex: none;
}
.page-intro-stats .stat {
  display: flex;
  flex-direction: column;
  gap: var(--ink-sp-0);
}
.page-intro-stats b {
  color: var(--ink-text);
  font-size: 19px;
  font-weight: 600;
  letter-spacing: -0.01em;
  line-height: 1.1;
}
.page-intro-stats span {
  color: var(--ink-text-sub);
  font-size: var(--ink-fs-xs);
}
@container list-main (max-width: 1023px) {
  .page-intro {
    align-items: flex-start;
    flex-direction: column;
    gap: var(--ink-sp-3);
    padding-inline: var(--ink-sp-6);
  }
  .page-intro-text {
    align-items: flex-start;
    flex-direction: column;
    gap: var(--ink-sp-2);
  }
}
.ga-fab {
  position: relative;
  display: flex;
  /* 48px 图标轨：可点、可聚焦、带徽标；比竖排 11px 文字 + 2px 字距更易点中 */
  flex: 0 0 var(--ink-rail-w);
  min-width: 0;
  flex-direction: column;
  align-items: center;
  justify-content: flex-start;
  gap: var(--ink-sp-3);
  padding: var(--ink-sp-4) 0;
  border: 0;
  border-left: 1px solid var(--ink-line);
  background: var(--ink-panel);
  color: var(--ink-text-sub);
  cursor: pointer;
}
.ga-fab:hover { background: var(--ink-surface-hover); color: var(--ink-text); }
.ga-fab:focus-visible { outline: 2px solid var(--ink-accent); outline-offset: -2px; }
/* 后台委派执行中（导入/建书后置）：图标轨呼吸提示，后台还有任务在跑 */
.ga-fab.running { color: var(--ink-accent); animation: ga-fab-pulse 1.2s ease-in-out infinite; }
@keyframes ga-fab-pulse { 0%, 100% { background: var(--ink-panel); } 50% { background: var(--ink-accent-soft); } }
.ga-fab-badge {
  position: absolute;
  top: calc(var(--ink-sp-3) - 4px);
  right: var(--ink-sp-3);
  display: inline-block;
  min-width: 15px;
  padding: 0 3px;
  border-radius: var(--ink-radius-pill);
  background: var(--ink-accent);
  /* 前景取 --ink-on-primary（亮色下 --ink-bg 压主色仅 ~2:1，低于全仓徽标同款 ≥4.5:1 口径） */
  color: var(--ink-on-primary);
  font-size: var(--ink-fs-micro);
  line-height: 1.5;
  text-align: center;
}

/* 墨灵 2.0：作品列表页——柔光背景 + 杂志感页首 + 统计气泡 */
.novel-list-view {
  background:
    radial-gradient(1100px 520px at 14% -18%, color-mix(in srgb, var(--ink-accent) 10%, transparent), transparent 68%),
    radial-gradient(900px 480px at 96% 2%, color-mix(in srgb, var(--ink-primary) 6%, transparent), transparent 70%),
    var(--ink-bg);
}
.list-main {
  background:
    radial-gradient(circle at 1px 1px, color-mix(in srgb, var(--ink-text) 4%, transparent) 1px, transparent 0);
  background-size: 24px 24px;
}
.page-intro {
  align-items: center;
  padding-top: var(--ink-sp-8);
  padding-bottom: var(--ink-sp-6);
}
.page-intro h1 {
  font-size: 34px;
  font-weight: 700;
  letter-spacing: -0.025em;
}
.page-intro p { max-width: 36em; text-wrap: balance; }
.page-intro-stats { gap: var(--ink-sp-3); }
.page-intro-stats .stat {
  min-width: 92px;
  padding: 10px 14px;
  border: 1px solid var(--ink-border);
  border-radius: 14px;
  background: color-mix(in srgb, var(--ink-panel-raised) 78%, transparent);
  box-shadow: var(--ink-shadow-xs);
  backdrop-filter: blur(var(--ink-panel-blur));
}
.page-intro-stats b { font-size: 22px; }
.list-kind-tabs {
  padding: 4px;
  border-radius: 999px;
  border-color: var(--ink-border);
  background: color-mix(in srgb, var(--ink-panel-raised) 74%, transparent);
  backdrop-filter: blur(var(--ink-panel-blur));
}
.list-kind-tab { border-radius: 999px; padding: 6px 16px; }
.list-kind-tab.active { box-shadow: var(--ink-shadow-sm); }
.ga-fab {
  border: 1px solid var(--ink-border);
  border-radius: 14px;
  margin: 10px 10px 10px 0;
  background: color-mix(in srgb, var(--ink-panel-raised) 82%, transparent);
  box-shadow: var(--ink-shadow-xs);
}
</style>
