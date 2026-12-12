<template>
  <div class="settings-layout">
    <SettingsNav :active-tab="store.activePanel" @update:active-tab="handleNavChange" />
    <main class="settings-content">
      <div class="settings-header-row">
        <n-button text :aria-label="UI.backToList" @click="goBackToList">
          <template #icon><n-icon><ArrowLeft /></n-icon></template>
          {{ UI.backToList }}
        </n-button>
        <SettingsHeader :subtitle="currentSubtitle" />
        <!-- 截图贴图（全局快捷键之外的鼠标入口；与列表/工作台共用同一组件） -->
        <SnipCaptureButton />
        <!-- 明暗切换（设置窗独立 BrowserWindow，三窗口各挂同一 ThemeModeToggle 实现，同步由 useTheme 广播承担）；
             配色风格选择在本窗的「主题」面板 -->
        <ThemeModeToggle />
      </div>
      <div ref="scrollArea" class="settings-scroll">
        <div class="settings-band">
        <WorkspacePanel v-if="store.activePanel === 'workspace'" />
        <SettingsSection v-else-if="store.activePanel === 'providers'" :title="UI.sections.providers">
          <div v-if="store.providersState === 'loading'"><n-skeleton text :repeat="3" /></div>
          <!-- 错误态展示 main 侧中文错误（providersError 专属槽，不随共享 error 被挂载 toast 清空）并附引导：
               PROVIDER_LIST 在工作空间未初始化时统一抛错，「暂无供应商」空态仅在工作空间就绪后出现。
               包含式比较（IPC 错误消息可能带通道前缀，与 SelectionActionsPanel 工作空间未就绪判定同口径） -->
          <div v-else-if="store.providersState === 'error'" class="panel-error"><n-alert :title="store.providersError || UI.providersLoadFailed" type="error" show-icon><template v-if="store.providersError.includes(workspaceNotReadyMessage)">{{ UI.workspaceNotReadyGuide }}</template></n-alert><n-button @click="store.loadProviders()">{{ UI.retry }}</n-button></div>
          <template v-else>
            <!-- safeStorage 不可用时 API Key 以明文落盘：安全警示常驻供应商面板顶部（apiKeyStatus IPC 查询） -->
            <n-alert v-if="store.keyStorageAvailable === false" type="warning" :title="UI.keyStorageWarningTitle" class="storage-warning">
              {{ UI.keyStorageWarningBody }}
            </n-alert>
            <ProviderList
              :providers="store.providers"
              :provider-model-tree="store.providerModelTree"
              :discover-state="store.discoverState"
              :discover-error="store.discoverError"
              :discovered-models="store.discoveredModels"
              :discovered-provider-id="store.discoveredProviderId"
              @create="openCreateProviderForm"
              @edit="handleEditProvider"
              @delete="handleDeleteProvider"
              @discover="handleDiscoverModels"
              @test="handleTestProvider"
              @cancel-discover="handleCancelDiscover"
              :on-add-model="handleAddModel"
              :on-add-models="handleAddModels"
              :on-update-model="handleUpdateModel"
              :on-toggle-enabled="handleToggleProviderEnabled"
              :testing-provider-id="testingProviderId"
              :test-progress="testProgress"

              @remove-model="handleRemoveModel"
            />
            <div v-if="store.providers.length" class="panel-actions"><n-button type="primary" @click="openCreateProviderForm">{{ UI.addProvider }}</n-button></div>
          </template>
        </SettingsSection>
        <SettingsSection v-else-if="store.activePanel === 'model-binding'" :title="UI.sections.modelBinding">
          <div v-if="store.bindingsState === 'loading'"><n-skeleton text :repeat="3" /></div>
          <!-- 绑定加载失败：面板级 alert + 重试入口（对齐 providers/skills/global 面板的三态惯例，
               失败原因走 bindingsError 专属槽——共享 error 槽已被挂载流程消费清空） -->
          <div v-else-if="store.bindingsState === 'error'" class="panel-error">
            <n-alert :title="store.bindingsError || UI.bindingsLoadFailed" type="error" show-icon />
            <n-button @click="store.loadBindings">{{ UI.retry }}</n-button>
          </div>
          <template v-else>
            <!-- 模型加载失败（loadModels 无专属终态，失败经 loadModelsTracked 记入本地槽 modelsLoadError）：
                 错误 alert + 重试先于空态判定，否则失败时 models 保持空数组会被误读成「尚未添加任何模型」且无重试入口 -->
            <div v-if="modelsLoadError" class="panel-error">
              <n-alert :title="modelsLoadError" type="error" show-icon />
              <n-button @click="handleRetryModels">{{ UI.retry }}</n-button>
            </div>
            <div v-else-if="availableModels.length === 0" class="binding-empty-guide">
              <span>{{ UI.bindingEmptyText }}</span>
              <n-button size="small" @click="handleNavChange('providers')">{{ UI.goToProviders }}</n-button>
            </div>
            <div v-else class="binding-default">
              <label for="default-model">{{ UI.defaultModelLabel }}</label>
              <n-select
                id="default-model"
                v-model:value="defaultModelSelection"
                :disabled="store.saving"
                :options="defaultModelOptions"
                :placeholder="UI.defaultModelPlaceholder"
                class="ink-select-wide"
                @update:value="handleDefaultModelChange"
              />
              <!-- 默认模型的思考变体（必选，默认「默认」）：未自选模型的代理使用默认模型，
                   其变体随此处；选项跟随所选默认模型的能力表 -->
              <div v-if="store.defaultModelId" class="binding-default-thinking">
                <span class="binding-default-thinking-label">{{ UI.thinkingLabel }}</span>
                <ThinkingLevelTags
                  :model="defaultModelEntry"
                  :value="store.defaultThinkingLevel"
                  :disabled="store.saving"
                  @update:value="handleDefaultThinkingLevelChange"
                />
              </div>
            </div>
            <!-- 传入含 providerName 的 availableModels（与默认模型下拉同源）：不同供应商的同名模型在绑定下拉中可区分 -->
            <BindingPanel :bindings="store.agentBindings" :models="availableModels" :saving="store.saving" @save="handleSaveBindings" @reload="store.loadBindings()" />
          </template>
        </SettingsSection>
        <SettingsSection v-else-if="store.activePanel === 'model-gateway'" :title="UI.sections.modelGateway">
          <ModelGatewayPanel />
        </SettingsSection>
        <SettingsSection v-else-if="store.activePanel === 'compaction'" :title="UI.sections.compaction">
          <CompactionPanel />
        </SettingsSection>
        <SettingsSection v-else-if="store.activePanel === 'image-generation'" :title="UI.sections.imageGeneration">
          <ImageGenerationPanel />
        </SettingsSection>
        <SettingsSection v-else-if="store.activePanel === 'skills'" :title="UI.sections.skills">
          <SkillPanel />
        </SettingsSection>
        <SettingsSection v-else-if="store.activePanel === 'writing'" :title="UI.sections.writing">
          <WritingPanel />
        </SettingsSection>
        <SettingsSection v-else-if="store.activePanel === 'global'" :title="UI.sections.global">
          <GlobalInstructionsPanel />
        </SettingsSection>
        <SettingsSection v-else-if="store.activePanel === 'model-tools'" :title="UI.sections.modelTools">
          <ModelToolsPanel />
        </SettingsSection>
        <SettingsSection v-else-if="store.activePanel === 'mcp-access'" :title="UI.sections.mcpAccess">
          <McpAccessPanel />
        </SettingsSection>
        <SettingsSection v-else-if="store.activePanel === 'selection-actions'" :title="UI.sections.selectionActions">
          <SelectionActionsPanel />
        </SettingsSection>
        <SettingsSection v-else-if="store.activePanel === 'agent-suggestions'" :title="UI.sections.agentSuggestions">
          <AgentSuggestionsPanel />
        </SettingsSection>
        <SettingsSection v-else-if="store.activePanel === 'agents'" :title="UI.sections.agents">
          <AgentsPromptPanel />
        </SettingsSection>
        <SettingsSection v-else-if="store.activePanel === 'custom-agents'" :title="UI.sections.customAgents">
          <CustomAgentsPanel />
        </SettingsSection>
        <SettingsSection v-else-if="store.activePanel === 'font-sizes'" :title="UI.sections.fontSizes">
          <FontSizesPanel />
        </SettingsSection>
        <SettingsSection v-else-if="store.activePanel === 'theme'" :title="UI.sections.theme">
          <ThemePanel />
        </SettingsSection>
        <SettingsSection v-else-if="store.activePanel === 'tray'" :title="UI.sections.tray">
          <TrayPanel />
        </SettingsSection>
        <!-- TransferPanel/UsagePanel 自带 SettingsSection（title=备份与迁移/用量统计），同口径直接挂载 -->
        <TransferPanel v-else-if="store.activePanel === 'transfer'" />
        <UsagePanel v-else-if="store.activePanel === 'usage'" />
        <AboutPanel v-else-if="store.activePanel === 'about'" />
        </div>
      </div>
    </main>

    <!-- 添加/编辑供应商弹窗：主从布局（官方目录清单 + 身份块 + 表单字段）自洽于ProviderFormDialog，
         父级只负责开关与保存后的重载；提交期锁定关闭路径（对齐 ProviderCard 模型对话框惯例） -->
    <ProviderFormDialog
      v-model:show="showProviderForm"
      :provider="editingProvider"
      :submitting="store.providerFormState === 'submitting'"
      :errors="store.providerFormErrors"
      @save="handleSaveProvider"
    />
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import { useMessage } from 'naive-ui'
import { ArrowLeft } from '@vicons/tabler'
import { useSettingsStore, type SettingsPanel } from '../../stores/settings'
import { C } from '@shared/app-config'
import { replacePlaceholder } from '@shared/text-template'
import type { AgentModelBinding, Model, Provider, ProviderFormData } from '@shared/types'
import { useConfirmDialog } from '../../composables/useConfirmDialog'
import { bindEscapeDispatcher } from '../../utils/escape-layers'
import { describeThrown } from '../../utils/errors'
import SettingsNav from './SettingsNav.vue'
import ThinkingLevelTags from './ThinkingLevelTags.vue'
import SettingsHeader from './SettingsHeader.vue'
import SettingsSection from './SettingsSection.vue'
import ThemeModeToggle from '../theme/ThemeModeToggle.vue'
import SnipCaptureButton from '../snip/SnipCaptureButton.vue'
// 默认面板（workspace）保持同步：设置窗口首帧即呈现，异步会得到空内容闪烁。
// 其余面板按导航切换加载——模板中每个面板已由 v-else-if="store.activePanel === 'x'" 门控，
// defineAsyncComponent 在条件命中时才拉取 chunk，首帧只解析默认面板与共享外壳
import WorkspacePanel from './WorkspacePanel.vue'
const ProviderList = defineAsyncComponent(() => import('./ProviderList.vue'))
const BindingPanel = defineAsyncComponent(() => import('./BindingPanel.vue'))
const ModelGatewayPanel = defineAsyncComponent(() => import('./ModelGatewayPanel.vue'))
const AgentsPromptPanel = defineAsyncComponent(() => import('./AgentsPromptPanel.vue'))
const CustomAgentsPanel = defineAsyncComponent(() => import('./CustomAgentsPanel.vue'))
const SkillPanel = defineAsyncComponent(() => import('./SkillPanel.vue'))
const WritingPanel = defineAsyncComponent(() => import('./WritingPanel.vue'))
const GlobalInstructionsPanel = defineAsyncComponent(() => import('./GlobalInstructionsPanel.vue'))
const ModelToolsPanel = defineAsyncComponent(() => import('./ModelToolsPanel.vue'))
const McpAccessPanel = defineAsyncComponent(() => import('./McpAccessPanel.vue'))
const SelectionActionsPanel = defineAsyncComponent(() => import('./SelectionActionsPanel.vue'))
const AgentSuggestionsPanel = defineAsyncComponent(() => import('./AgentSuggestionsPanel.vue'))
const FontSizesPanel = defineAsyncComponent(() => import('./FontSizesPanel.vue'))
const ThemePanel = defineAsyncComponent(() => import('./ThemePanel.vue'))
const TrayPanel = defineAsyncComponent(() => import('./TrayPanel.vue'))
const ImageGenerationPanel = defineAsyncComponent(() => import('./ImageGenerationPanel.vue'))
const CompactionPanel = defineAsyncComponent(() => import('./CompactionPanel.vue'))
const UsagePanel = defineAsyncComponent(() => import('./UsagePanel.vue'))
const TransferPanel = defineAsyncComponent(() => import('./TransferPanel.vue'))
const AboutPanel = defineAsyncComponent(() => import('./AboutPanel.vue'))
// 供应商表单模态：n-modal show 门控，首次添加/编辑供应商时才加载
const ProviderFormDialog = defineAsyncComponent(() => import('./ProviderFormDialog.vue'))


/** 「工作空间未初始化」错误文案：main 抛出与渲染层包含式比较共用（uiMessages.workspaceNotReady） */
const workspaceNotReadyMessage = C().uiMessages.workspaceNotReady
/** 设置窗口界面文案（真源 defaults/constants.json settings.ui；区块标题复用 nav.items，副标题为 subtitles 映射） */
const UI = C().settings.ui
const store = useSettingsStore()
const message = useMessage()
const { confirm } = useConfirmDialog()
/** 可选择的模型（含供应商展示名）：按逐通道「只显示测试通过的模型」过滤开关裁剪
 *  （口径单源 shared/model-visibility；供应商卡仍展示全量模型——那里是看实测结果的地方） */
const availableModels = computed(() => store.selectableModelOptions)
/** 模型加载失败的本地态：loadModels 失败只写共享 error 槽、无专属终态（stores/settings.ts 不在本组件修改范围），
 *  经 loadModelsTracked 串行归因记录，供 model-binding 面板错误分支消费——区分「加载失败」与「尚未添加任何模型」空态 */
const modelsLoadError = ref('')

const defaultModelOptions = computed(() => availableModels.value.map(model => ({ label: `${model.providerName} / ${model.label}`, value: model.id })))
/** 默认模型的能力源（变体单选跟随所选默认模型；未选默认模型时该行不渲染） */
const defaultModelEntry = computed(() => availableModels.value.find(model => model.id === store.defaultModelId) ?? null)
const defaultModelSelection = ref<string | null>(null)
const showProviderForm = ref(false)
/** 供应商级「测试连接」：全局串行（同一时刻只测一个供应商），逐模型推进 */
const testingProviderId = ref<string | null>(null)
const testProgress = ref<{ done: number; total: number } | null>(null)
/** 跨窗口配置变更退订句柄（modelList kind 驱动通道状态与模型清单重载） */
let unsubscribeRendererConfig: (() => void) | null = null
/** Escape 分发器解绑（设置窗挂载期绑定一次） */
let unbindEscapeDispatcher: (() => void) | null = null
/** 编辑目标（null = 新建）：弹窗据此裁决目录/手工字段集，父级不再持有草稿与接入方式 */
const editingProvider = ref<Provider | null>(null)
const currentSubtitle = computed(() => UI.subtitles[store.activePanel] ?? '')
/** 设置内容滚动容器：切面板回到顶部（新面板从标题开始读，而不是停在旧面板的滚动深度） */
const scrollArea = ref<HTMLElement | null>(null)

/** 导航切换守卫：当前面板存在未保存草稿时确认后再切换，取消则停留（丢弃的修改随面板卸载重建草稿） */
async function handleNavChange(next: SettingsPanel) {
  if (next === store.activePanel) return
  if (store.dirtyPanels[store.activePanel]) {
    const discard = await confirm({
      title: UI.dirtyTitle,
      content: UI.dirtyNavContent,
      positiveText: UI.dirtyNavPositive,
      negativeText: UI.cancel
    })
    if (!discard) return
    store.setPanelDirty(store.activePanel, false)
  }
  store.activePanel = next
  await nextTick()
  scrollArea.value?.scrollTo({ top: 0 })
}

watch(() => store.defaultModelId, modelId => {
  defaultModelSelection.value = modelId
}, { immediate: true })

/** 设置窗口关闭守卫（X/Alt+F4）：任一草稿面板存在未保存修改时拦截关闭，
 *  对齐小说窗口 EditorLayout 的 beforeunload 未保存确认模式——Electron 的 preventDefault
 *  只静默取消本次关闭，需再弹应用内确认；用户选择丢弃后放行标记 + window.close() 二次触发
 *  （此时守卫直接通过）。页签切换守卫（handleNavChange）仅覆盖导航路径，两者互补 */
let allowWindowClose = false
let windowClosePending = false
function handleBeforeUnload(event: BeforeUnloadEvent) {
  if (allowWindowClose) {
    // 放行标记一次性消费：window.close() 的二次 beforeunload 派发不在 close() 同步栈内
    // （同步复位会让二次派发重见 false 再拦截——确认框反复弹出且窗口不关），改在派发命中时消费；
    // 页面幸存（主进程 close 拦截等）时标记已消费，后续关闭恢复未保存确认
    allowWindowClose = false
    return
  }
  if (!Object.values(store.dirtyPanels).some(Boolean)) return
  event.preventDefault()
  event.returnValue = false
  if (windowClosePending) return
  windowClosePending = true
  void confirm({
    title: UI.dirtyTitle,
    content: UI.dirtyCloseContent,
    positiveText: UI.dirtyClosePositive,
    negativeText: UI.cancel
  }).then(discard => {
    if (discard) {
      // 丢弃即清除全部草稿面板脏标记：用户已明确放弃未保存修改，幸存场景再关闭不再追问
      for (const panel of Object.keys(store.dirtyPanels) as Array<keyof typeof store.dirtyPanels>) store.setPanelDirty(panel, false)
      allowWindowClose = true
      window.close()
    }
  }).finally(() => { windowClosePending = false })
}

onMounted(async () => {
  // 设置窗同样绑定唯一的 Escape 分发器：useConfirmDialog 等仲裁层在设置窗才真正可达
  // （此前只有小说窗/列表窗绑定，设置窗的层注册后永远不派发，Esc 行为跨窗口分裂）。
  unbindEscapeDispatcher = bindEscapeDispatcher(document)
  // beforeunload 守卫必须在任何 await 之前注册：加载期卸载时 onUnmounted 已执行，
  // await 后再挂监听会永不移除
  window.addEventListener('beforeunload', handleBeforeUnload)
  // 跨窗口清单变更订阅同样必须在任何 await 之前注册：模型或供应商配置变化都经 modelList
  // 广播下发；订阅挂在首次 loadModels() 之后会漏掉「挂载加载期间到达」的那一条 →
  // 供应商卡的模型区永久停在空快照，只有重开设置窗才恢复。并发重载由 loadModels 的版本闸
  //（modelsLoadVersion）裁决——后发起者胜出、先到响应被丢弃，重复触发不会写回旧快照。
  unsubscribeRendererConfig = window.inkmind.settings.onRendererConfigChanged(payload => {
    if (payload.kind !== 'modelList') return
    void store.loadModels()
    void store.loadProviders({ silent: true })
  })
  // 并行加载模型以外的挂载数据：load* 均内部 catch、从不 reject（stores/settings.ts loadProviders/
  // loadBindings/loadToolBindings/loadKeyStorageStatus），失败写入共享槽 store.error（各域另有专属终态），
  // allSettled 的 rejected 分支不可达——改为 await 后按共享槽给出可见提示（与 handleDiscoverModels 同模式）
  await Promise.all([
    store.loadProviders(),
    store.loadCatalogProviders(),
    store.loadBindings(),
    store.loadToolBindings(),
    store.loadKeyStorageStatus()
  ])
  // 供应商/绑定失败另有面板 n-alert + 重试兜底（providers 与 model-binding 模板的 error 分支），
  // 但默认面板是 workspace：任何一项失败都按共享错误槽补 toast，保证挂载期失败必有可见提示
  if (store.error) {
    message.error(store.error)
    // 对齐 reloadWithFeedback 口径：提示后清空共享错误槽，防止后续操作误报陈旧错误
    store.clearError()
  }
  // 模型在其后单独串行加载：loadModels 失败无专属终态，并行批次中其他域的失败会污染共享槽归因——
  // 上方消费清空后再加载并即读，modelsLoadError 的归因唯一；失败除 toast 外由 model-binding 面板错误分支就地接管
  await loadModelsTracked()
  if (modelsLoadError.value) message.error(modelsLoadError.value)
  store.clearError()
})

onUnmounted(() => {
  window.removeEventListener('beforeunload', handleBeforeUnload)
  unsubscribeRendererConfig?.()
  unbindEscapeDispatcher?.()
  unbindEscapeDispatcher = null
})

/**
 * 变更操作成功后的重载带可见反馈：loadModels/loadBindings 内部 catch、从不 reject，
 * 失败仅写共享槽 store.error，外层 try/catch 不可达，且 providers/model-binding 面板不渲染该槽——
 * 不补 toast 的话「删除成功但重载失败」会静默留下指向已删实体的陈旧界面态（与 onMounted 的补 toast 同模式）。
 * 先清共享槽再重载，仅提示本轮重载产生的错误并清空防重复提示
 */
async function reloadWithFeedback(...loads: Array<() => Promise<void>>) {
  store.clearError()
  for (const load of loads) await load()
  if (store.error) {
    message.error(store.error)
    store.clearError()
  }
}

/** 模型加载/重载的唯一追踪出口：共享槽已由调用起点（onMounted/reloadWithFeedback/handleRetryModels）清空
 *  且本段仅 loadModels 写入——加载后即读，归因唯一；同步 modelsLoadError，成功清空、失败置入 */
async function loadModelsTracked() {
  await store.loadModels()
  modelsLoadError.value = store.error
}

/** model-binding 面板的模型重试：失败原因就地由 alert 展示（与 bindings 错误分支同口径，不再补 toast） */
async function handleRetryModels() {
  store.clearError()
  await loadModelsTracked()
  store.clearError()
}

function handleEditProvider(id: string) {
  // 打开前复位（与 closeProviderForm/openCreateProviderForm 同口径）：提交期经 X/遮罩/Esc 关闭后
  // 在途 saveProvider 失败写回的陈旧 submit 错误不得带入本次编辑
  closeProviderForm()
  const provider = store.providers.find(item => item.id === id)
  if (!provider) return
  editingProvider.value = provider
  showProviderForm.value = true
}

async function handleDeleteProvider(id: string) {
  const confirmed = await confirm({ title: UI.deleteProviderTitle, content: UI.deleteProviderContent })
  if (!confirmed) return
  try {
    await store.deleteProvider(id)
    // 主进程 PROVIDER_DELETE 已原子清理磁盘 model-bindings.json（被删模型的 defaultModelId/binding.modelId 置 null）：
    // 重载绑定同步渲染端状态，否则 defaultModelId/agentBindings 仍指向已删模型，后续任何绑定保存都会被主进程校验拒绝；
    // 目录清单同步刷新：删除目录条目后选择器应恢复可添加（configured 标记不下发会残留「已添加」禁用态）
    await reloadWithFeedback(loadModelsTracked, () => store.loadBindings(), () => store.loadCatalogProviders())
  } catch (error) {
    message.error(describeThrown(error))
  }
}

async function handleSaveProvider(data: ProviderFormData) {
  // store.saveProvider 内部捕获全部异常并写 providerFormState='error' + providerFormErrors.submit（从不 rethrow），
  // 失败原因经表单 :errors 展示；此处不再保留不可达的 try/catch
  await store.saveProvider(data)
  if (store.providerFormState === 'success') {
    closeProviderForm()
    // 目录清单同步刷新：新增目录条目后选择器应显示「已添加」并禁用（configured 标记由 main 实时合成）
    await reloadWithFeedback(loadModelsTracked, () => store.loadCatalogProviders())
  }
}

function closeProviderForm() {
  showProviderForm.value = false
  editingProvider.value = null
  // 复位表单错误与提交态：否则上次保存失败的 submit alert 会在下次打开表单时未提交先展示
  store.resetProviderFormErrors()
  store.providerFormState = 'empty'
}
function openCreateProviderForm() { closeProviderForm(); showProviderForm.value = true }

// 弹窗自身关闭（X/遮罩/Esc/取消）只翻转 show（草稿守卫在 ProviderFormDialog 内）：
// 统一监听复位，避免 editingProvider 残留导致下次「添加供应商」误走编辑并覆盖旧供应商
watch(showProviderForm, visible => {
  if (!visible) closeProviderForm()
})


/** ProviderCard 的可等待保存出口：返回 true 关闭添加模型对话框，false 保持打开且不丢用户输入 */
async function handleAddModel(data: Partial<Model> & { providerId: string; label: string; modelId?: string }): Promise<boolean> {
  try {
    // 先清共享错误槽再保存：saveModel/setDefaultModel 失败仅写 store.error，
    // 陈旧残留会被下方 warning 误报为本次操作的结果（对齐 reloadWithFeedback 口径）
    store.clearError()
    await store.saveModel(data)
    // saveModel 内部 setDefaultModel 失败不重抛、仅写共享 error 槽：此处透出，避免「添加成功但默认未设置」被静默吞掉
    if (store.error) message.warning(store.error)
    await reloadWithFeedback(loadModelsTracked)
    return true
  } catch (error) {
    message.error(describeThrown(error, UI.addModelFailed))
    return false
  }
}

/** ProviderCard 的可等待编辑保存出口：语义同 handleAddModel（true 关对话框，false 保持打开） */
async function handleUpdateModel(originalModelId: string, data: Partial<Model> & { providerId: string; label: string; modelId?: string }): Promise<boolean> {
  try {
    store.clearError()
    await store.updateModel(originalModelId, data)
    if (store.error) message.warning(store.error)
    await reloadWithFeedback(loadModelsTracked)
    return true
  } catch (error) {
    message.error(describeThrown(error, UI.editModelFailed))
    return false
  }
}

async function handleRemoveModel(providerId: string, modelId: string) {
  try {
    await store.removeModel(providerId, modelId)
    await reloadWithFeedback(loadModelsTracked)
  } catch (error) {
    message.error(describeThrown(error, UI.removeModelFailed))
  }
}

async function handleDiscoverModels(providerId: string) {
  if (!providerId) {
    store.discoverState = 'idle'
    store.discoveredProviderId = null
    return
  }
  // 获取模型弹窗自己展示失败原因（就地 alert），这里不再 toast：
  // store.discoverModels 内部捕获异常并置 discoverState='error'（从不 rethrow），错误经 discoverError 下发。
  await store.discoverModels(providerId)
}

/** 供应商停用开关（普通供应商卡）：失败 toast 原因；受控开关不落盘不翻转 */
async function handleToggleProviderEnabled(providerId: string, enabled: boolean) {
  try {
    await store.setProviderEnabled(providerId, enabled)
  } catch (error) {
    // main 侧中文原因直达（供应商不存在/通道路由不适用等）；受控开关不落盘不翻转
    message.error(describeThrown(error))
  }
}

/**
 * 供应商级「测试连接」：对该供应商下已经保存的全部模型逐个发起一次最小对话请求。
 * 单模型失败不阻断其余模型；结果点由 store.testModel 写回 models，模型标签即时更新。
 * 全局串行：同一时刻只测一个供应商，避免多供应商并发打满上游额度。
 */
async function handleTestProvider(providerId: string) {
  if (testingProviderId.value) return
  const provider = store.providers.find(item => item.id === providerId)
  if (!provider) return
  if (provider.enabled === false) {
    message.warning(UI.modelTestDisabledProvider)
    return
  }
  const targets = store.models.filter(model => model.providerId === providerId)
  if (targets.length === 0) {
    message.warning(UI.modelTestNoModels)
    return
  }
  testingProviderId.value = providerId
  testProgress.value = { done: 0, total: targets.length }
  let passed = 0
  const failures: string[] = []
  try {
    for (const model of targets) {
      const result = await store.testModel(providerId, model.id)
      if (result.success) {
        passed += 1
      } else {
        const label = model.label || model.name || model.id
        const reason = (result.reason || '').replace(/\s+/g, ' ').trim()
        failures.push(reason ? `${label}：${reason.slice(0, 160)}` : label)
      }
      testProgress.value = { done: (testProgress.value?.done ?? 0) + 1, total: targets.length }
    }
  } finally {
    testingProviderId.value = null
    testProgress.value = null
  }
  if (failures.length === 0) {
    message.success(replacePlaceholder(UI.modelTestAllPassed, '{passed}', String(passed)))
    return
  }
  const summary = replacePlaceholder(
    replacePlaceholder(UI.modelTestSummary, '{passed}', String(passed)),
    '{failed}', String(failures.length),
  )
  // 汇总 + 首个失败原因：其余原因在模型标签红点 title 里逐条可查，不刷一屏 toast
  message.warning(`${summary}；${failures[0]}${failures.length > 1 ? '…' : ''}`)
}

/** 获取模型弹窗的批量保存出口：勾选的发现项逐个落盘、已存在 ID 跳过；循环内不重载，结束统一重载一次 */
async function handleAddModels(providerId: string, models: Model[]): Promise<boolean> {
  if (models.length === 0) return false
  const existing = new Set(store.models.filter(model => model.providerId === providerId).map(model => model.id))
  let added = 0
  let skipped = 0
  let interrupted = false
  for (const model of models) {
    if (existing.has(model.id)) {
      skipped += 1
      continue
    }
    // 不逐条走 handleAddModel：其内部 reloadWithFeedback 会为每个模型各发一次 MODEL_LIST 全量重载
    // 并重建供应商列表（N 个模型 = N 次冗余 IPC 与渲染）；saveModel 内部已对 models 乐观合并，
    // 循环结束统一重载一次即可
    store.clearError()
    try {
      await store.saveModel({
        providerId,
        id: model.id,
        label: model.label || model.name || model.id,
        name: model.name || model.label || model.id,
        // 发现阶段从上游拿到的元数据随条目落盘；缺失的键不写，沿用供应商/官方默认
        ...(model.contextWindow === undefined ? {} : { contextWindow: model.contextWindow }),
        ...(model.maxTokens === undefined ? {} : { maxTokens: model.maxTokens }),
        ...(model.reasoningEfforts === undefined ? {} : { reasoningEfforts: model.reasoningEfforts }),
      })
      // saveModel 内部 setDefaultModel 失败不重抛、仅写共享 error 槽：透出为警告，不计入中断
      if (store.error) message.warning(store.error)
      added += 1
      existing.add(model.id)
    } catch (error) {
      // 单条落盘失败即中断（后续条目大概率同因失败）：未尝试的条目必须与「已存在跳过」分开计数，
      // 否则剩余条目会被误报为「已存在跳过」并在成功回执下静默漏填
      message.error(describeThrown(error, UI.addModelFailed))
      interrupted = true
      break
    }
  }
  // 逐条保存期间未重载：循环后统一重载（乐观合并只覆盖成功条目，中断后更需回到磁盘真值）
  await reloadWithFeedback(loadModelsTracked)
  if (interrupted) {
    message.error(replacePlaceholder(UI.getModelsSavedPartial, '{added}', String(added)))
    return false
  }
  if (added === 0 && skipped > 0) {
    message.info(UI.getModelsAllAdded)
    return true
  }
  message.success(replacePlaceholder(
    replacePlaceholder(UI.getModelsSaved, '{added}', String(added)),
    '{skipped}', String(skipped),
  ))
  return true
}

function handleCancelDiscover() {
  store.discoverState = 'idle'
  store.discoverError = ''
  store.discoveredProviderId = null
}

function goBackToList() {
  // 窗口切换 IPC 失败必须可感知（与 EditorLayout 同口径）：静默 catch 会让按钮变死按钮
  window.inkmind.workspace.showList().catch(() => { message.error(UI.backToListFailed) })
}

async function handleDefaultModelChange(modelId: string | null) {
  const previousModelId = store.defaultModelId
  try {
    await store.setDefaultModel(modelId)
    message.success(UI.defaultModelSaved)
  } catch (error) {
    defaultModelSelection.value = previousModelId
    message.error(describeThrown(error, UI.defaultModelSaveFailed))
  }
}

/** 默认模型行右侧的变体单选：即改即存（与模型下拉同口径），失败给可见提示并重载绑定 */
async function handleDefaultThinkingLevelChange(level: string) {
  try {
    await store.setDefaultThinkingLevel(level === 'auto' ? null : level)
  } catch (error) {
    message.error(describeThrown(error))
    await reloadWithFeedback(loadModelsTracked, () => store.loadBindings())
  }
}

/** BindingPanel 的保存出口：saveBindings 并发进行中返回 false（跳过写入）、IPC 失败时抛出，
 * 两者都必须给用户可见反馈并回滚控件显示——失败时 store 内容未落盘，但 BindingPanel 的本地草稿
 * 仍停在用户刚改的值上（下拉/开关呈现「已保存」假象），故以保存前快照整份回写：
 * 快照内容与本地草稿必然不同，BindingPanel 的 props watch 据此重建 localBindings。
 * defaultModelId 一并快照回滚：并发窗口内其他保存流（setDefaultModel/remapBindingsAfterModelChange）
 * 可能已改写它，仅回滚 bindings 会留下「绑定=旧快照、默认模型=并发新值」的陈旧错配 */
async function handleSaveBindings(bindings: AgentModelBinding[]) {
  const snapshot = store.agentBindings.map(binding => ({ ...binding }))
  const snapshotDefaultModelId = store.defaultModelId
  try {
    const saved = await store.saveBindings(bindings)
    if (!saved) {
      message.error(UI.bindingsSaveSkipped)
      store.rollbackBindings(snapshot, snapshotDefaultModelId)
    }
  } catch (error) {
    message.error(describeThrown(error, UI.bindingsSaveFailed))
    store.rollbackBindings(snapshot, snapshotDefaultModelId)
  }
}
</script>

<style scoped>
.settings-layout { display: flex; flex: 1; min-height: 0; height: auto; background: var(--ink-bg); }
.settings-content { min-width: 0; flex: 1; display: flex; flex-direction: column; overflow: hidden; }
.settings-header-row { display: flex; align-items: center; gap: var(--ink-sp-4); padding: var(--ink-sp-4) var(--ink-sp-6) 0; }
.settings-header-row :deep(.settings-header) { flex: 1; min-width: 0; padding: 0 0 var(--ink-sp-3); border-bottom: none; }
.settings-header-row + .settings-scroll { border-top: 1px solid var(--ink-border); }
.settings-scroll { flex: 1; overflow: auto; padding: var(--ink-sp-6) var(--ink-sp-6) var(--ink-sp-8); }
/* 内容带居中收窄：设置是「读一栏配置」的语义，超宽窗下把表单拉到 2000px 宽会毁掉扫读。
   上限 860px 只约束内容带自身（可拖拽面板的「铺满」约束适用于工作台/助手面板，设置窗口不缩放）。 */
.settings-band {
  width: 100%;
  max-width: 860px;
  margin: 0 auto;
}
/* 各面板根节点一律铺满内容带：表单/清单自带内边距与分组，长行由内容级内滚与分组标签承担 */
.settings-band > * { width: 100%; }
.panel-error { display: grid; gap: var(--ink-sp-3); }
.storage-warning { margin-bottom: var(--ink-sp-4); }
.panel-actions { margin-top: var(--ink-sp-5); display: flex; justify-content: flex-end; }
.binding-default { display: flex; align-items: center; gap: var(--ink-sp-4); padding: var(--ink-sp-3) var(--ink-sp-2); margin-bottom: var(--ink-sp-2); border-bottom: 1px solid var(--ink-border-light); }
.binding-empty-guide { display: flex; flex-direction: column; align-items: center; gap: var(--ink-sp-3); padding: var(--ink-sp-8) var(--ink-sp-4); color: var(--ink-text-sub); font-size: var(--ink-fs-lg); text-align: center; }
.binding-default label { flex: 0 0 8em; color: var(--ink-text); font-size: var(--ink-fs-lg); font-weight: 600; white-space: nowrap; }
/* 窄屏导航布局由 SettingsNav.vue 自身媒体查询承担：settings-nav 类在子组件内部，
   本组件 scoped 样式无 :deep() 不会命中，此前同断点的 .settings-nav 声明为死规则已删。
   纵向堆叠仅在极端窄窗（<640px，导航降级为横滚条）时启用，中等窄窗保留侧栏布局 */
@media (max-width: 639px) { .settings-layout { flex-direction: column; } .settings-scroll { padding: var(--ink-sp-4); } }
</style>
