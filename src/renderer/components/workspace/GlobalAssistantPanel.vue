<!-- 全局助手抽屉：工作空间列表窗常驻挂载（面板 v-show），全局会话流式事件只投递本窗。
     与小说工作台右栏共用同一套外壳：ChatPanelHeader（表头）+ ChatActionDock（交互坞）
     + ChatComposer（输入区）+ PanelResizeHandle（左缘手柄），布局与交互逐项对齐。

     宽度：面板不设自己的最大宽度，上限由左侧小说列表的最小宽度反推（usePanelWidth）——
     拖到极限时列表恰好停在保底宽度，既能拖到接近全屏又不会把列表挤没。
     列表窗此前没有任何左侧保底、也没有视口收敛逻辑，只能靠 maxWidth 收窄，两处已删除。 -->
<template>
  <Transition name="ga-drawer">
    <div v-show="store.panelOpen" class="ga-drawer" :style="drawerStyle">
      <!-- 左缘宽度拖拽手柄：与小说工作台右栏同一组件 -->
      <PanelResizeHandle
        :width="panelWidth"
        :min-width="gaMinWidth"
        :max-width="maxPanelWidth()"
        :dragging="dragging"
        :label="panelLabel"
        testid="ga-resize-handle"
        @drag="startDrag"
        @key="handleResizeKey"
      />
      <aside
        class="ga-panel"
        :class="{ 'is-resizing': dragging }"
        :style="panelStyle"
        role="dialog"
        :aria-label="panelLabel"
        data-testid="ga-panel"
      >
        <ChatPanelHeader
          :title="panelLabel"
          :agents="store.agents"
          :current-agent-id="store.currentAgent?.agentId ?? null"
          :agent-disabled="store.hasActiveChat"
          :agents-error="store.agentsError"
          :retry-load-agents="store.loadAgents"
          @collapse="store.setPanelOpen(false)"
          @switch-agent="handleSwitchAgent"
        >
          <template #actions>
            <n-button size="tiny" quaternary data-testid="ga-history-btn" @click="handleToggleHistory">{{ historyUi.buttonLabel }}</n-button>
            <button type="button" class="ga-panel-btn" :title="sessionUi.newSessionLabel" :aria-label="sessionUi.newSessionLabel" :disabled="newSessionBusy" @click="handleNewSession">
              <n-icon :size="16"><Plus /></n-icon>
            </button>
          </template>
        </ChatPanelHeader>

        <!-- 历史会话（所有会话及其子会话记录）：列表态独占消息区，输入区隐藏；
             交互坞不随历史态隐藏（阻塞型卡片必须可答，与小说工作台同构） -->
        <div v-if="store.historyOpen && store.hasActiveChat" class="ga-history-running">
          <span>当前对话仍在生成…</span>
          <n-button size="tiny" @click="store.abortChat">停止</n-button>
        </div>
        <SessionHistoryList
          v-if="store.historyOpen"
          class="ga-history"
          testid="ga-history"
          :entries="store.historyEntries"
          :current-session-id="store.sessionId"
          :error="store.historyError"
          @close="store.closeHistory()"
          @switch="handleSwitchHistory"
          @remove="store.removeHistorySession"
          @clear-all="store.clearHistoryAll()"
        />

        <template v-else>
          <ChatMessageList
            ref="chatListRef"
            class="ga-messages"
            :messages="store.messages"
            :chat-state="store.chatState"
            :active-task-id="store.activeTaskId"
            :session-key="store.sessionId"
            :suggestions="globalSuggestions"
            :empty-text="inputUi.emptyText"
            :empty-hint="inputUi.emptyHint"
            empty-class="ga-empty"
            :fork-enabled="true"
            :actions-blocked="store.actionBlocked"
            @retry="handleRetry"
            @regenerate-from="message => store.requestUserAction('regenerate', message)"
            @rewind="message => store.requestUserAction('rewind', message)"
            @branch="message => store.requestUserAction('branch', message)"
            @edit-resend="(message, text) => store.requestUserAction('edit', message, text)"
            @rollback="handleRollbackHint"
            @rollback-batch="handleRollbackBatchHint"
            @quick-send="handleQuickSend"
            :reply-handler="handleReplySubSession"
            @pending-action="(action, pendingId) => store.updatePending(pendingId, action)"
            :actions="store.actions"
            :actions-error="store.actionsError"
            :action-busy-id="store.actionBusyId"
            @confirm-action="handleConfirm"
            @discard-action="store.discardAction"
            @reload-actions="handleReloadActions"
          />
        </template>

        <!-- 输入区接管席位（两宿主共用）：有问答/审批卡时单卡接管输入区（官方 composer chain 语义），
             无待处理交互时渲染普通输入区；历史会话列表态只保留阻塞型卡片入口 -->
        <ChatActionDock :history-open="store.historyOpen">
          <ChatComposer
            :chat-state="store.chatState"
            :current-agent="store.currentAgent"
            :skills="store.skillsForAgent"
            :send-handler="handleSend"
            :usage="store.displayedContextUsage"
            :session-model-id="store.sessionModelId"
            :thinking-level="store.displayedThinkingLevel"
            :thinking-model="store.sessionThinkingModel"
            :effective-model-ref="store.effectiveModelRef"
            :model-options="store.sessionModelOptions"
            :model-disabled="store.hasActiveChat"
            :models-loading="store.sessionModelsLoading"
            :show-builtin-commands="false"
            draft-key="global-assistant"
            :scope-items="store.fileScope"
            :pending-items="store.pendingQueue"
            :pending-in-flight-ids="store.pendingActionsInFlight"
            :input-min-rows="inputMinRows"
            :input-max-rows="inputMaxRows"
            :prefill-request="store.prefillRequest"
            @abort="store.abortChat"
            @prefill-consumed="store.clearPrefill()"
            @update:session-model="store.setSessionModelId"
            @update:thinking-level="store.setSessionThinkingLevel"
            @remove-scope="store.removeFileScope"
            @promote-pending="id => store.updatePending(id, 'promote')"
            @cancel-pending="id => store.updatePending(id, 'cancel')"
          >
            <!-- 上下文挂载入口：与小说工作台同一组按钮、同一份样式（.ink-scope-action 在 global.scss）。
                 列表窗无目录树，故没有「工作空间」入口，只有外部两枚 -->
            <template #scope-actions>
              <button
                class="ink-scope-action"
                type="button"
                :aria-label="SCOPE_BAR.externalFileAria"
                :title="SCOPE_BAR.externalFileTitle"
                @click="store.addExternalFiles"
              >
                <n-icon size="14"><FileImport /></n-icon>
                <span>{{ SCOPE_BAR.externalFileLabel }}</span>
              </button>
              <button
                class="ink-scope-action"
                type="button"
                :aria-label="SCOPE_BAR.externalDirectoryAria"
                :title="SCOPE_BAR.externalDirectoryTitle"
                @click="store.addExternalDirectory"
              >
                <n-icon size="14"><Folder /></n-icon>
                <span>{{ SCOPE_BAR.externalDirectoryLabel }}</span>
              </button>
            </template>
          </ChatComposer>
        </ChatActionDock>

        <!-- 消息操作的文件影响面板：列表窗无编辑器缓冲与回滚执行器，面板降级为信息 + 仅丢弃对话 -->
        <MessageImpactDialog
          :show="store.pendingImpact !== null"
          :plan="store.pendingImpact?.plan ?? null"
          :rollback-available="store.fileRollbackAvailable"
          @confirm="rollback => store.resolvePendingImpact(rollback)"
          @cancel="store.cancelPendingImpact()"
        />
      </aside>
    </div>
  </Transition>
</template>

<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import { NButton, NIcon } from 'naive-ui'
import { Plus, FileImport, Folder } from '@vicons/tabler'
import ChatPanelHeader from '../chat/ChatPanelHeader.vue'
import ChatActionDock from '../chat/ChatActionDock.vue'
import ChatComposer from '../chat/ChatComposer.vue'
import ChatMessageList from '../chat/ChatMessageList.vue'
import MessageImpactDialog from '../chat/MessageImpactDialog.vue'
import SessionHistoryList from '../chat/SessionHistoryList.vue'
import PanelResizeHandle from '../chat/PanelResizeHandle.vue'
import { useGlobalAssistantStore } from '../../stores/globalAssistant'
import { useAgentSuggestionsStore } from '../../stores/agentSuggestions'
import { useQuestionsStore } from '../../stores/questions'
import { C } from '@shared/app-config'
import { usePanelWidth } from '../../composables/usePanelWidth'
import { loadPanelWidth } from '../../utils/panel-geometry'
import { useAgentEvents } from '../../composables/useAgentEvents'
import { useConfirmDialog } from '../../composables/useConfirmDialog'
import { discreteMessage } from '../../composables/discrete'
import { bindEscapeDispatcher } from '../../utils/escape-layers'
import type { PendingDelivery, SubSessionCard } from '@shared/types'

const store = useGlobalAssistantStore()
const agentSuggestionsStore = useAgentSuggestionsStore()
const { confirm } = useConfirmDialog()
const questions = useQuestionsStore()
const inputUi = C().globalAssistant.inputUi
const sessionUi = C().globalAssistant.sessionUi
/** 上下文挂载入口文案（真源 constants ui.contextScopeBar；小说工作台右栏共用同一组） */
const SCOPE_BAR = C().ui.contextScopeBar
const panelLabel = C().globalAssistant.entryButtonLabel
/** ChatMessageList 的组件引用：子会话视图的进入/退出由它内部持有（inspectedSub 是唯一真源），
 *  坞里的来源 chip 与答复提交都经 expose 的单一入口命令式驱动 */
const chatListRef = ref<InstanceType<typeof ChatMessageList> | null>(null)
/** 输入框行数：与小说工作台右栏同款（此前全局助手为 2/5，两侧手感不一致） */
const inputMinRows = 3
const inputMaxRows = 8

// ── 历史会话（列表态独占消息区；切回由 store 换 sessionId + 代理身份并回填转录） ──
const historyUi = C().globalAssistant.historyUi
// 空态快捷建议按当前代理取表（与小说窗口右侧对话/悬浮窗同一 store 同一口径）：
// 切换代理即切换集合，自定义代理同样有表可取
const globalSuggestions = computed(() => agentSuggestionsStore.suggestionsFor(store.currentAgent?.agentId ?? null))

// ── 面板宽度：上限由左侧小说列表的最小宽度反推（不设绝对上限） ──
const gaMinWidth = C().globalAssistant.panelMinWidth
const listMinWidth = C().ui.chatPanel.listMinWidthPx
const handleWidth = C().ui.workspaceLayout.handleWidth
/** 2.0 抽屉右缘留白（与 .ga-drawer 2.0 样式 margin-right: 10px 同源） */
const GA_DRAWER_MARGIN_RIGHT = 10
/** 上限 = 视口宽 − 列表保底 − 手柄 − 抽屉右缘留白；下界保 minWidth（极窄视口下保底优先） */
function maxPanelWidth(): number {
  return window.innerWidth - listMinWidth - handleWidth - GA_DRAWER_MARGIN_RIGHT
}
// 宽度 ref 由本组件持有并传入控制器（usePanelWidth 只管拖拽/键盘/持久化/围栏）：
// 两侧水平面板在 EditorLayout 里同样如此，上限函数要读对方宽度时要求 ref 先于控制器存在
const panelWidth = ref(loadPanelWidth(C().storageKeys.globalAssistantWidth, C().globalAssistant.panelDefaultWidth, gaMinWidth))
const { dragging, startDrag, handleResizeKey } = usePanelWidth({
  width: panelWidth,
  storageKey: C().storageKeys.globalAssistantWidth,
  defaultWidth: C().globalAssistant.panelDefaultWidth,
  minWidth: gaMinWidth,
  maxWidth: maxPanelWidth,
})
// 手柄宽变量注入 .ga-drawer（手柄与 .ga-panel 的共同父级）而非 .ga-panel 自身：
// 手柄是 .ga-panel 的兄弟节点，变量挂在面板上时手柄解析不到，宽度塌成 0 整条手柄不可见
const drawerStyle = computed(() => ({ '--ink-panel-handle-width': `${handleWidth}px` }))
const panelStyle = computed(() => ({ width: `${panelWidth.value}px` }))

function handleToggleHistory(): void {
  if (store.historyOpen) store.closeHistory()
  else store.openHistory()
}
/** 版本恢复宿主：列表窗无编辑器缓冲与版本宿主链路，指引到小说窗口对话（不得静默吞点击） */
function handleRollbackHint(_versionId: string, filePath: string): void {
  discreteMessage.info(`「${filePath}」的版本恢复请在对应小说窗口的对话中操作（列表窗无编辑器缓冲）。`)
}
/** 批量版本恢复宿主：同单文件，指引到小说窗口（列表窗无版本宿主链路） */
function handleRollbackBatchHint(items: Array<{ versionId: string; filePath: string }>): void {
  discreteMessage.info(`本轮 ${items.length} 个文件的批量版本恢复请在对应小说窗口的对话中操作（列表窗无编辑器缓冲）。`)
}


let ownTaskSnapshot: string | null = null
watch(() => store.activeTaskId, taskId => { if (taskId) ownTaskSnapshot = taskId })
function isOwnTask(taskId: string): boolean {
  return taskId === store.activeTaskId || taskId === ownTaskSnapshot
}

const bridge = useAgentEvents({
  isOwnTask,
  onTreeChanged: () => undefined,
  onTextDelta: payload => {
    store.handleTextDelta(payload)
    if (isOwnTask(payload.taskId)) bridge.noteChars(payload.cumulativeOffset)
  },
  onReasoning: payload => store.handleReasoning(payload),
  onToolEvent: payload => {
    store.handleToolEvent(payload)
    if (!isOwnTask(payload.taskId)) return
    if (payload.phase === 'start') bridge.noteToolStart(payload.tool, payload.callId)
    else bridge.noteToolEnd(payload.tool, payload.callId)
  },
  onDone: payload => store.handleDone(payload),
  onError: payload => store.handleError(payload),
  onContextUsage: payload => store.handleContextUsage(payload),
  onFileChange: () => undefined,
  onSubSessionEvent: payload => store.handleSubSessionEvent(payload),
  onCompaction: payload => store.handleCompaction(payload),
  onPendingDelivered: payload => store.handlePendingDelivered(payload),
  onPendingCancelled: payload => store.handlePendingCancelled(payload),
  onSessionPruned: () => discreteMessage.info(C().uiMessages.sessionPruned),
})

// 确认卡推送：模型经全局工具创建后主进程广播到列表窗
let unsubscribeActions: (() => void) | null = null
/** 渲染层配置变更广播退订句柄（模型清单 / 空态建议表 / 自定义代理三类 kind 驱动重载） */
let unsubscribeRendererConfig: (() => void) | null = null
/** 关窗冲刷：转录防抖尾部落盘（在途对话轮由会话管理器按窗口关闭流程中止，导入无独立登记面） */
function handleBeforeUnload(): void {
  store.flushPersistTranscript()
}
/** 列表窗的 Escape 唯一分发器：消息右键菜单等浮层的关闭层需要它才能被 Esc 消费
 *  （小说窗口由 EditorLayout 绑定；两窗各一个渲染进程，互不影响） */
let unbindEscape: (() => void) | null = null
onMounted(() => {
  unbindEscape = bindEscapeDispatcher(document)
  bridge.start()
  store.markPanelReady()
  unsubscribeActions = window.inkmind.globalAssistant.onActionChanged(card => {
    store.upsertAction(card)
  })
  void store.loadAgents()
  void store.loadActions()
  // 空态快捷建议表（按代理取表，与小说窗口同源）；失败降级出厂默认，不阻塞对话
  void agentSuggestionsStore.load()
  // 会话临时模型下拉数据源（失败不阻塞对话）；模型配置变更后重载清单
  void store.loadSessionModels()
  unsubscribeRendererConfig = window.inkmind.settings.onRendererConfigChanged(payload => {
    if (payload.kind === 'modelBindings') {
      void store.loadSessionModels()
      store.refreshModelPreview()
    } else if (payload.kind === 'modelList') {
      // 模型清单变化：会话下拉重载
      void store.loadSessionModels()
      store.refreshModelPreview()
    } else if (payload.kind === 'agentSuggestions') {
      // 建议表键域含自定义代理：设置窗口改建议后本窗重载，空态按钮随当前代理换集合
      void agentSuggestionsStore.reload()
    } else if (payload.kind === 'customAgents') {
      // 自定义代理增删改：选择器清单与建议表键域同步（本窗发起的变更重复加载幂等）
      void store.loadAgents()
      void agentSuggestionsStore.reload()
    }
  })
  // 问答卡订阅（幂等 init）：面板收起/卸载有意不退订——提问推送只发一次，退订后面板重开
  // 将收不到新卡；徽标连续性（收起面板仍可见待答）同样依赖订阅随窗口存活
  questions.init()
  // 关窗前冲刷防抖在途的转录尾部（历史槽是唯一回看处，尽力而为的 800ms 防抖不够）；
  // 在途导入轮随关窗终态，同点位收口令半成品书进列表供断点续跑
  window.addEventListener('beforeunload', handleBeforeUnload)
})

onUnmounted(() => {
  store.markPanelGone()
  bridge.stop()
  unbindEscape?.()
  unbindEscape = null
  unsubscribeActions?.()
  unsubscribeRendererConfig?.()
  unsubscribeRendererConfig = null
  window.removeEventListener('beforeunload', handleBeforeUnload)
})

function handleQuickSend(text: string): void {
  void store.sendMessage(text)
}

async function handleSwitchAgent(agentId: string): Promise<void> {
  if (agentId === store.currentAgent?.agentId) return
  if (store.hasActiveChat || store.messages.length > 0) {
    const agent = store.agents.find(item => item.agentId === agentId)
    const ok = await confirm({
      title: sessionUi.switchAgentTitle,
      content: sessionUi.switchAgentContent.replaceAll('{agent}', () => agent?.label ?? agentId),
      positiveText: sessionUi.switchAgentTitle,
      negativeText: sessionUi.cancelLabel,
    })
    if (!ok) return
  }
  await store.switchAgent(agentId)
}

async function handleSwitchHistory(id: string): Promise<void> {
  if (store.hasActiveChat) {
    const ok = await confirm({
      title: historyUi.switchActiveTitle,
      content: historyUi.switchActiveConfirm,
      positiveText: historyUi.switchActivePositive,
      negativeText: sessionUi.cancelLabel,
    })
    if (!ok) return
  }
  await store.switchHistorySession(id)
}

const newSessionBusy = ref(false)
async function handleNewSession(): Promise<void> {
  // 连点/确认弹窗期间重入保护：避免并发两次 newSession 与重复确认
  if (newSessionBusy.value) return
  newSessionBusy.value = true
  try {
    if (store.hasActiveChat || store.messages.length > 0) {
      const ok = await confirm({
        title: sessionUi.newSessionTitle,
        content: store.hasActiveChat ? sessionUi.newSessionActiveContent : sessionUi.newSessionContent,
        positiveText: sessionUi.newSessionLabel,
        negativeText: sessionUi.cancelLabel,
      })
      if (!ok) return
    }
    await store.newSession()
  } finally {
    newSessionBusy.value = false
  }
}

function handleConfirm(actionId: string): void {
  void store.confirmAction(actionId)
}

function handleReloadActions(): void {
  void store.loadActions()
}

async function handleSend(text: string, delivery: PendingDelivery = 'steer'): Promise<boolean> {
  // 运行中不拦截：store 按投递方式入待送达台账（插话下一步送达 / 排队本轮结束后送达）
  if (!text.trim()) return false
  return store.sendMessage(text, undefined, false, delivery)
}

function handleRetry(message: Parameters<typeof store.retryMessage>[0]): void {
  void store.retryMessage(message)
}

async function handleReplySubSession(_sub: SubSessionCard, text: string): Promise<boolean> {
  const sent = await store.sendMessage(text)
  if (!sent) {
    discreteMessage.warning('答复未发出（当前代理无可用模型或会话已中止），请检查后重试。')
    return false
  }
  chatListRef.value?.leaveSubSession()
  return true
}
</script>

<style scoped>
.ga-drawer {
  display: flex;
  flex-direction: row;
  align-items: stretch;
  flex: 0 0 auto;
  min-width: 0;
}
/* 抽屉开合滑入滑出（工作空间右栏 width 过渡同 tokens：同方向、同 easing） */
.ga-drawer-enter-active,
.ga-drawer-leave-active {
  transition: transform var(--ink-duration-base) var(--ink-ease-out);
}
.ga-drawer-enter-from,
.ga-drawer-leave-to {
  transform: translateX(100%);
}
/* 同级模块分隔（工作空间 .workspace-panel.open 同源：仅左缘边框，无覆盖阴影；
   内边距下沉到表头/消息流/交互坞/输入四段，与右栏 panel-header/message-list/panel-input 同构。
   无 max-width：宽度上限由左侧列表保底反推，见 maxPanelWidth */
.ga-panel {
  display: flex;
  flex-direction: column;
  background: var(--ink-bg-sub);
  border-left: 1px solid var(--ink-border);
  min-width: 0;
  transition: width var(--ink-duration-base) var(--ink-ease-out);
}
/* 拖拽调宽期间禁用宽度过渡：与工作空间三栏 .is-resizing 同口径，逐帧内联 width 不叠加过渡滞后 */
.ga-panel.is-resizing { transition: none; }
/* 表头动作簇里的图标钮（与 ChatPanelHeader 的 .chat-panel-btn 同款几何） */
.ga-panel-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  border: none;
  border-radius: var(--ink-radius-sm);
  background: transparent;
  color: var(--ink-text-sub);
  cursor: pointer;
  flex: 0 0 auto;
}
.ga-panel-btn:hover { background: var(--ink-surface-hover); }
.ga-messages { flex: 1; min-height: 0; }
.ga-empty {
  color: var(--ink-text-sub);
  font-size: var(--ink-fs-sm);
  text-align: center;
}
/* ── 历史会话浏览（列表 + 详情头部 + 只读提示条；token 基线 variables.scss，禁硬编码色值） ── */
.ga-history { flex: 1; min-height: 0; overflow-y: auto; padding: var(--ink-sp-2) var(--ink-sp-3); display: flex; flex-direction: column; gap: var(--ink-sp-2); }
.ga-history-running {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--ink-sp-2);
  padding: var(--ink-sp-2) var(--ink-sp-3);
  border-bottom: 1px solid var(--ink-line);
  color: var(--ink-text-sub);
  font-size: var(--ink-fs-sm);
}

/* 墨灵 2.0：列表页助手抽屉与工作台右侧面板同款浮岛外观 */
.ga-drawer { margin: 10px 10px 10px 0; /* 10px 右缘留白与 GlobalAssistantPanel.maxPanelWidth 同源 */ }
.ga-panel {
  border: 1px solid var(--ink-border);
  border-radius: 18px;
  background: color-mix(in srgb, var(--ink-panel) 92%, transparent);
  box-shadow: var(--ink-shadow-xs);
  backdrop-filter: blur(var(--ink-panel-blur));
}
</style>