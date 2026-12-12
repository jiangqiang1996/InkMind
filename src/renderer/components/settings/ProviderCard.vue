<template>
  <n-card class="provider-card" :data-testid="`provider-card-${provider.id}`">
    <!-- 卡片头部 -->
    <div class="provider-card-head">
      <div class="provider-card-info">
        <span class="provider-card-name">{{ provider.name }}</span>
        <span v-if="provider.baseUrl" class="provider-card-url ink-mono">{{ provider.baseUrl }}</span>
        <n-tag v-if="provider.enabled === false" type="warning" size="small" data-testid="provider-disabled-tag">{{ UI.providerDisabledTag }}</n-tag>
        <n-tag v-if="provider.catalog" type="success" size="small">{{ UI.catalogBadge }}</n-tag>
        <!-- Key 状态：目录免 Key 条目不报「未配置」；手工供应商未填 Key 用信息色「未填 API Key」，避免本地免密服务被误判为配置失败 -->
        <n-tag v-if="provider.enabled !== false && provider.keyOptional && !provider.hasApiKey" type="info" size="small">{{ UI.catalogKeyOptionalTag }}</n-tag>
        <n-tag v-else-if="provider.enabled !== false && provider.hasApiKey" type="success" size="small">{{ UI.providerConfiguredTag }}</n-tag>
        <n-tag v-else-if="provider.enabled !== false && provider.catalog" type="warning" size="small">{{ UI.providerNotConfiguredTag }}</n-tag>
        <n-tag v-else-if="provider.enabled !== false" type="info" size="small" :title="UI.providerKeyMissingHint">{{ UI.providerKeyMissingTag }}</n-tag>
      </div>

        <!-- 停用开关（普通供应商卡）：关闭 = 配置保留但不可用（模型不出现在任何选择处，悬空绑定由会话门拒绝）；
             编辑/删除在停用态仍可用（配置维护不依赖供应商参与模型供给）；测试连接/获取模型/添加模型需先启用
             （运行时按 enabled=false 不挂载该供应商，且停用态模型清单不出现在渲染层） -->
        <span class="provider-enable-control">
          <span class="provider-control-label provider-control-label-strong">{{ UI.providerEnableSwitchLabel }}</span>
          <n-switch
            :value="provider.enabled !== false"
            :loading="enabledSaving"
            :aria-label="UI.providerEnableSwitchLabel"
            :title="UI.providerEnableSwitchLabel"
            :data-testid="`provider-enabled-switch-${provider.id}`"
            @update:value="handleEnabledToggle"
          />
        </span>
        <!-- 测试连接：对该供应商下已保存的全部模型逐个发起最小对话请求（结果见模型标签绿点/红点） -->
        <n-button
          v-if="!provider.catalog"
          size="small"
          :loading="isTesting"
          :disabled="testButtonDisabled"
          :title="testButtonTitle"
          :data-testid="`provider-test-${provider.id}`"
          @click="$emit('test', provider.id)"
        >{{ testButtonText }}</n-button>
        <!-- 获取模型：独立弹窗，打开即拉取清单，勾选后批量保存 -->
        <n-button
          v-if="!provider.catalog"
          size="small"
          :disabled="modelActionDisabled"
          :title="modelActionTitle"
          :data-testid="`provider-fetch-models-${provider.id}`"
          @click="openFetchDialog"
        >{{ UI.getModels }}</n-button>
        <n-button v-if="!provider.catalog" size="small" :disabled="modelActionDisabled" :title="modelActionTitle" @click="openAddModelDialog">{{ UI.addModel }}</n-button>
        <n-button size="small" @click="$emit('edit', provider.id)">编辑</n-button>
        <n-button size="small" type="error" @click="$emit('delete', provider.id)">删除</n-button>
    </div>

    <!-- 内嵌模型标签 -->
    <div class="provider-card-models">
      <div class="card-models-label">模型（{{ models.length }}）</div>
      <div class="model-tags">
        <template v-if="models.length === 0">
          <span class="empty-models">{{ emptyModelsText }}</span>
        </template>
        <template v-else>
          <span
            v-for="model in models"
            :key="model.id"
            class="model-tag"
            :title="`id: ${displayModelId(model.id)}`"
          >
            <!-- 测试连接结果：通过绿点 / 失败红点（悬停看原因）；未测试不显示 -->
            <span
              v-if="model.testStatus"
              class="model-health-dot"
              :class="model.testStatus"
              role="img"
              :title="healthTitle(model)"
              :aria-label="healthTitle(model)"
            />
            <span class="model-tag-name">{{ model.label || model.name || model.id }}</span>
            <!-- 线协议徽标：模型生效协议（模型级覆盖优先，其次供应商级），
                 与 dsh-runtime 挂载拆分同源（MODEL_LIST 下发的 api 字段） -->
            <span
              v-if="modelProtoApi(model)"
              class="proto-badge"
              :title="`线协议：${modelProtoApi(model)}`"
            >{{ modelProtoLabel(model) }}</span>
            <!-- 思考变体（只读标签：一眼看清该模型支持哪些变体）：
                 选项由该模型的目录/声明能力表生成（零 model_id 写死）；本页只展示能力，
                 变体选择归模型绑定页（代理默认）与对话输入区（本轮临时）；
                 能力不可知时退化为单枚说明标签，不给伪选项 -->
            <ThinkingLevelTags
              class="model-thinking"
              :model="model"
              readonly
            />
            <button
              v-if="canEditModel"
              type="button"
              class="model-edit"
              :title="`编辑模型 ${model.label || model.name || model.id}`"
              :aria-label="`编辑模型 ${model.label || model.name || model.id}`"
              @click="openEditModelDialog(model)"
            >编辑</button>
            <n-popconfirm
              v-if="canEditModel"
              positive-text="删除"
              negative-text="取消"
              @positive-click="handleRemoveModel(model.id)"
            >
              <template #trigger>
                <button type="button" class="x" title="删除该模型" aria-label="删除该模型">×</button>
              </template>
              删除模型「{{ model.label || model.name || model.id }}」？
            </n-popconfirm>
          </span>
        </template>
      </div>
    </div>

    <!-- 获取模型：自动拉取 + 复选批量保存 -->
    <ProviderModelFetchDialog
      v-model:show="fetchDialogVisible"
      :provider="provider"
      :models="models"
      :discover-state="discoverState"
      :discover-error="discoverError"
      :discovered-models="discoveredModels"
      :discovered-provider-id="discoveredProviderId"
      :on-save-selected="onAddModels"
      @discover="id => $emit('discover', id)"
      @cancel-discover="$emit('cancelDiscover')"
      @manual="switchToManual"
    />

    <!-- 手动添加/编辑模型：只保留手工表单，不再有获取模型入口 -->
    <ProviderModelDialog
      v-model:show="modelDialogVisible"
      :provider="provider"
      :models="models"
      :model="editingModel"
      :on-add-model="onAddModel"
      :on-update-model="onUpdateModel"
    />
  </n-card>
</template>
<script setup lang="ts">
import { computed, ref } from 'vue'
import type { Provider, Model } from '@shared/types'
import type { DiscoverState } from '../../stores/settings'
import { C } from '@shared/app-config'
import { displayModelId as displayModelIdOf } from '../../utils/model-display'
import ThinkingLevelTags from './ThinkingLevelTags.vue'
import ProviderModelFetchDialog from './ProviderModelFetchDialog.vue'
import ProviderModelDialog from './ProviderModelDialog.vue'

interface ModelSaveData {
  providerId: string
  label: string
  modelId?: string
}

interface Props {
  provider: Provider
  models: Model[]
  discoverState: DiscoverState
  /** 模型发现失败的真实原因（main 侧中文错误，如「该供应商类型不支持自动发现」） */
  discoverError: string
  discoveredModels: Model[]
  discoveredProviderId: string | null
  /** 可等待的保存回调：返回 true 才关闭对话框，false 保持打开且不丢输入（失败 toast 由父级 handleAddModel 负责） */
  onAddModel: (data: Partial<Model> & ModelSaveData) => Promise<boolean>
  /** 可等待的批量保存回调：勾选的发现项一次落盘；返回值语义同 onAddModel */
  onAddModels: (providerId: string, models: Model[]) => Promise<boolean>
  /** 可等待的编辑保存回调：originalModelId 为编辑前模型 ID（重命名迁移依据）；返回值语义同 onAddModel */
  onUpdateModel: (originalModelId: string, data: Partial<Model> & ModelSaveData) => Promise<boolean>
  /** 可等待的停用开关回调：失败 reject（开关为受控值，不落盘不翻转），toast 由父级承担 */
  onToggleEnabled: (providerId: string, enabled: boolean) => Promise<void>
  /** 正在测试的供应商（全局串行；非本供应商时禁用测试按钮） */
  testingProviderId: string | null
  /** 当前测试进度（done/total） */
  testProgress: { done: number; total: number } | null
}

const props = defineProps<Props>()

const emit = defineEmits<{
  (e: 'edit', id: string): void
  (e: 'delete', id: string): void
  (e: 'discover', providerId: string): void
  (e: 'test', providerId: string): void
  (e: 'cancelDiscover'): void
  (e: 'removeModel', providerId: string, modelId: string): void
}>()

/** 设置窗口界面文案（真源 defaults/constants.json settings.ui） */
const UI = C().settings.ui

/** 供应商停用开关：await 父级落盘回执，失败时受控值不翻转（父级 toast 给原因） */
const enabledSaving = ref(false)
async function handleEnabledToggle(next: boolean): Promise<void> {
  if (enabledSaving.value) return
  enabledSaving.value = true
  try {
    await props.onToggleEnabled(props.provider.id, next)
  } finally {
    enabledSaving.value = false
  }
}

const fetchDialogVisible = ref(false)
const modelDialogVisible = ref(false)
const editingModel = ref<Model | null>(null)

const isDiscovering = computed(() => props.discoverState === 'fetching' && props.discoveredProviderId === props.provider.id)
const isTesting = computed(() => props.testingProviderId === props.provider.id)
/** 停用态不挂载供应商：获取/添加模型与测试连接一并禁用（模型清单此时也不在渲染层） */
const modelActionDisabled = computed(() => props.provider.enabled === false || isDiscovering.value || isTesting.value)
const modelActionTitle = computed(() => (props.provider.enabled === false ? UI.providerDisabledModelAction : ''))
const emptyModelsText = computed(() => {
  if (props.provider.enabled === false) return UI.modelsEmptyDisabled
  return props.provider.catalog ? UI.catalogManagedModels : UI.modelsEmptyHint
})
const testButtonDisabled = computed(() => (
  props.provider.enabled === false
  || props.models.length === 0
  || isDiscovering.value
  || (props.testingProviderId !== null && !isTesting.value)
))
const testButtonTitle = computed(() => {
  if (props.provider.enabled === false) return UI.modelTestDisabledProvider
  if (props.models.length === 0) return UI.modelTestNoModels
  return ''
})
const testButtonText = computed(() => {
  if (!isTesting.value) return UI.testConnection
  const progress = props.testProgress
  if (!progress) return UI.testConnection
  return UI.modelTestProgress
    .replace('{done}', String(progress.done))
    .replace('{total}', String(progress.total))
})

const canEditModel = computed(() => !props.provider.catalog)

/** 展示用归一化：仅剥离**真正的** `providerId:` 前缀（单一实现见 utils/model-display）。
 *  模型段本身可含冒号（网关模型名常见形态），故不能用「前缀匹配」直接当判据。 */
function displayModelId(id: string) {
  return displayModelIdOf(props.provider.id, id)
}

/** 模型生效协议（展示与挂载同源：MODEL_LIST 已按 resolveModelApi 解析）。 */
function modelProtoApi(model: Model): string | null {
  return model.api ?? props.provider.api ?? null
}
function modelProtoLabel(model: Model): string {
  const api = modelProtoApi(model)
  if (!api) return ''
  return C().app.apiTypeLabels[api] ?? api
}

/** 测试结果点的悬停文案（失败带原因；原因缺失时退化为「测试失败」） */
function healthTitle(model: Model): string {
  if (model.testStatus === 'passed') return UI.modelTestPassedTitle
  if (model.testStatus === 'failed') {
    return model.testReason ? UI.modelTestFailedTitle.replace('{reason}', model.testReason) : UI.modelTestFailedFallback
  }
  return ''
}

function openFetchDialog(): void {
  if (props.provider.catalog) return
  fetchDialogVisible.value = true
}

function openAddModelDialog(): void {
  editingModel.value = null
  modelDialogVisible.value = true
}

function openEditModelDialog(model: Model): void {
  editingModel.value = model
  modelDialogVisible.value = true
}

/** 获取模型为空/失败时的「手动添加」出口：关掉列表弹窗，打开手动表单 */
function switchToManual(): void {
  fetchDialogVisible.value = false
  editingModel.value = null
  modelDialogVisible.value = true
}

function handleRemoveModel(targetModelId: string) {
  // 重入防护在 store.removeModel（settings.ts）：popconfirm pending 期双击的第二次调用被 store 在途守卫静默吸收，
  // 组件侧不另设标志位——emit 为 fire-and-forget，删除失败时组件收不到信号，本地标志会永久卡死按钮
  emit('removeModel', props.provider.id, targetModelId)
}
</script>

<style scoped>
/* 卡片整体不可点击（仅内部按钮可交互）：不设任何 hover 反馈——悬停态只属于可交互元素，
   只读容器因 hover 变色（无论描边还是底色）都会给出「整卡可点」的假暗示 */
.provider-card {
  border: 1px solid var(--ink-border);
  border-radius: var(--ink-radius-md);
  background: var(--ink-panel-raised);
}
.provider-card-head {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: var(--ink-sp-3);
  padding: var(--ink-sp-3) var(--ink-sp-4);
  flex-wrap: wrap;
}
.provider-card-info {
  display: flex;
  align-items: center;
  gap: var(--ink-sp-3);
  flex-wrap: wrap;
  min-width: 0;
}
.provider-card-name {
  font-weight: 600;
  font-size: var(--ink-fs-xl);
  color: var(--ink-text);
}
.provider-card-url {
  font-size: var(--ink-fs-sm);
  color: var(--ink-text-sub);
}
/* 供应商停用开关的主标签 */
.provider-control-label-strong {
  color: var(--ink-text);
  font-weight: 600;
}
.provider-card-models {
  padding: 0 var(--ink-sp-4) var(--ink-sp-4);
  border-top: 1px solid var(--ink-border-light);
}
.card-models-label {
  font-size: var(--ink-fs-sm);
  color: var(--ink-text-sub);
  margin: var(--ink-sp-3) 0 var(--ink-sp-2);
}
.model-tags {
  display: flex;
  flex-wrap: wrap;
  gap: var(--ink-sp-2);
}
.model-tag {
  display: inline-flex;
  align-items: center;
  gap: var(--ink-sp-1);
  padding: var(--ink-sp-0) var(--ink-sp-2);
  background: var(--ink-bg-sub);
  border: 1px solid var(--ink-border-light);
  border-radius: var(--ink-radius-sm);
  font-size: var(--ink-fs-sm);
  color: var(--ink-text);
  line-height: 1.8;
}
/* 测试连接结果点：6px 圆点，融入模型标签行首 */
.model-health-dot {
  display: inline-block;
  width: 6px;
  height: 6px;
  border-radius: 50%;
  flex: 0 0 auto;
}
.model-health-dot.passed { background: var(--ink-success); }
.model-health-dot.failed { background: var(--ink-error); }
.model-tag .x {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 18px;
  height: 18px;
  padding: 0;
  border: 0;
  border-radius: 50%;
  background: transparent;
  cursor: pointer;
  color: var(--ink-text-sub);
  font: inherit;
  font-size: var(--ink-fs-lg);
  line-height: 1;
}
.model-tag .x:hover {
  background: var(--ink-surface-error);
  color: var(--ink-error);
}
.empty-models {
  color: var(--ink-text-sub);
  font-size: var(--ink-fs-sm);
}
/* 模型行内的变体标签：与模型标签同行，允许换行（最多 7 枚） */
.model-thinking { flex: 0 1 auto; max-width: 100%; }
/* 线协议徽标：纯展示（非交互），描边实线浅底，与可点击的思考徽标区分 */
.proto-badge {
  display: inline-flex;
  align-items: center;
  padding: 0 var(--ink-sp-2);
  height: 18px;
  border: 1px solid var(--ink-border-light);
  border-radius: var(--ink-radius-pill);
  background: var(--ink-bg-sub);
  font-size: var(--ink-fs-xs);
  line-height: 1;
  color: var(--ink-text-sub);
  white-space: nowrap;
}
.model-edit {
  display: inline-flex;
  align-items: center;
  padding: 0 var(--ink-sp-2);
  height: 18px;
  border: 1px solid var(--ink-border-light);
  border-radius: var(--ink-radius-pill);
  background: transparent;
  cursor: pointer;
  font: inherit;
  font-size: var(--ink-fs-xs);
  line-height: 1;
  color: var(--ink-text-sub);
  transition: border-color var(--ink-duration-fast) var(--ink-ease-out), color var(--ink-duration-fast) var(--ink-ease-out);
}
.model-edit:hover {
  border-color: var(--ink-accent-line);
  color: var(--ink-accent);
}
@media (max-width: 1000px) {
  .provider-card-head {
    flex-direction: column;
    align-items: stretch;
  }
}
</style>
