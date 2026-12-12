<!-- 手动添加/编辑模型弹窗：只负责单个模型的手工表单（获取模型是供应商卡上的独立入口/弹窗）。 -->
<template>
  <n-modal
    :show="props.show"
    preset="card"
    :title="dialogTitle"
    :aria-label="dialogTitle"
    class="ink-modal-md"
    :mask-closable="false"
    :closable="!submitting"
    :close-on-esc="!submitting"
    @update:show="handleShowUpdate"
  >
    <div class="model-dialog-body">
      <div class="field">
        <label for="provider-model-id">模型 ID <span class="req">*</span></label>
        <n-input id="provider-model-id" v-model:value="modelId" placeholder="请输入模型 ID" />
      </div>
      <div class="field">
        <label for="provider-model-name">显示名称</label>
        <n-input id="provider-model-name" v-model:value="modelName" placeholder="留空使用模型 ID" />
      </div>
      <div v-if="showModelApiField" class="field">
        <label for="provider-model-api">线协议</label>
        <!-- naive 空串视为已选：沿用模型 ID 选择器的 null 映射口径；继承即不落盘模型级 api -->
        <n-select id="provider-model-api" :value="modelApi || null" class="full-width" placeholder="继承供应商" :options="modelApiOptions" @update:value="(v: string | null) => modelApi = v ?? ''" />
        <span class="model-discovery-status">留空沿用供应商协议；同供应商多协议时按官方端点表逐模型选择</span>
      </div>
      <div class="field">
        <label>{{ UI.modelReasoningEffortsLabel }}</label>
        <ThinkingEffortEditor v-model="modelEfforts" :hint="UI.modelReasoningEffortsHint" :disabled="submitting" />
      </div>
      <div class="field">
        <label for="provider-model-context-window">{{ UI.modelContextWindowLabel }}</label>
        <n-input id="provider-model-context-window" v-model:value="modelContextWindow" :placeholder="UI.modelContextWindowPlaceholder" class="ink-mono" />
        <span class="model-discovery-status">{{ UI.modelContextWindowHint }}</span>
      </div>
      <div class="field">
        <label for="provider-model-max-tokens">{{ UI.modelMaxTokensLabel }}</label>
        <n-input id="provider-model-max-tokens" v-model:value="modelMaxTokens" :placeholder="UI.modelMaxTokensPlaceholder" class="ink-mono" />
        <span class="model-discovery-status">{{ UI.modelMaxTokensHint }}</span>
      </div>
      <div class="field">
        <label for="provider-model-compat">{{ UI.modelCompatLabel }}</label>
        <n-input id="provider-model-compat" v-model:value="modelCompat" type="textarea" :autosize="{minRows:2, maxRows:5}" :placeholder="UI.modelCompatPlaceholder" class="ink-mono" />
        <span class="model-discovery-status">{{ UI.modelCompatHint }}</span>
      </div>
      <div v-if="dialogError" class="dup-hint" role="alert">{{ dialogError }}</div>
    </div>
    <template #footer>
      <n-button :disabled="submitting" @click="requestClose">{{ FORM.cancel }}</n-button>
      <n-button type="primary" :loading="submitting" :disabled="submitting" @click="handleSubmit">{{ props.model ? FORM.save : '添加' }}</n-button>
    </template>
  </n-modal>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import type { Model, Provider } from '@shared/types'
import { C } from '@shared/app-config'
/** 模型容量/JSON 字段解析与主进程白名单同口径（单源 @shared/provider-advanced） */
import { parseCapacityInput, parseJsonObjectInput } from '@shared/provider-advanced'
import { displayModelId as displayModelIdOf } from '../../utils/model-display'
import ThinkingEffortEditor from './ThinkingEffortEditor.vue'
import { useConfirmDialog } from '../../composables/useConfirmDialog'
import { usePanelDirtyFlag } from './useDraftPanel'

type ModelSaveData = Partial<Model> & { providerId: string; label: string; modelId?: string }

interface Props {
  show: boolean
  provider: Provider
  /** 该供应商当前全部模型（重名校验） */
  models: Model[]
  /** 编辑目标；null = 新建 */
  model: Model | null
  onAddModel: (data: ModelSaveData) => Promise<boolean>
  onUpdateModel: (originalModelId: string, data: ModelSaveData) => Promise<boolean>
}

const props = defineProps<Props>()
const emit = defineEmits<{ (e: 'update:show', value: boolean): void }>()

/** 设置窗口界面文案（真源 defaults/constants.json settings.ui） */
const UI = C().settings.ui
/** 表单按钮文案（真源 settings.form，与文本供应商表单同键） */
const FORM = C().settings.form
const { confirm } = useConfirmDialog()

const dialogTitle = computed(() => (props.model ? UI.editModel : UI.addModel))

const modelId = ref('')
const modelName = ref('')
/** 模型级协议覆盖（'' = 继承供应商，不落盘 api 字段；非空须为 pi-ai 线协议，主进程白名单校验） */
const modelApi = ref('')
/** 模型级额外参数（容量空串=沿用默认/删键，JSON 空串=无/删键；提交解析见 handleSubmit） */
const modelContextWindow = ref('')
const modelMaxTokens = ref('')
const modelCompat = ref('')
/** 思考变体编辑器草稿（档位 id → 该档实际发送的参数；undefined = 未声明），此处只持有草稿值。 */
const modelEfforts = ref<Record<string, string | null> | undefined>(undefined)
const dialogError = ref('')
const submitting = ref(false)

/** 打开时的表单快照：模型 ID/名称/协议/容量/自定义头误点 X/遮罩即丢，关闭前要能看出「改过」 */
function modelDialogSignature(): string {
  return JSON.stringify({
    id: modelId.value,
    name: modelName.value,
    api: modelApi.value,
    contextWindow: modelContextWindow.value,
    maxTokens: modelMaxTokens.value,
    compat: modelCompat.value,
    efforts: modelEfforts.value,
  })
}
let modelDialogBaseline = ''
const modelDialogDirty = computed(() => props.show && modelDialogSignature() !== modelDialogBaseline)
usePanelDirtyFlag('providers', () => modelDialogDirty.value)

/** DeepSeek 原生供应商走官方适配器独立路由，模型级协议无意义（主进程保存入口直接拒绝）：隐藏该字段。
 * 字面量与主进程 DEEPSEEK_NATIVE_API 同值，路由 id 契约变更时两处同步 */
const showModelApiField = computed(() => props.provider.api !== 'deepseek-native')
/** 供应商生效协议标签（模型对话框「继承供应商」选项的后缀说明） */
const providerProtoLabel = computed(() => {
  const api = props.provider.api
  if (!api) return ''
  return C().app.apiTypeLabels[api] ?? api
})
/** 模型级可选协议 = 文本三协议（排除 DeepSeek 原生，见上）；标签真源 app.apiTypeLabels */
const modelApiOptions = computed(() => {
  const labels = C().app.apiTypeLabels
  const suffix = providerProtoLabel.value ? `（${providerProtoLabel.value}）` : ''
  return [
    { label: `继承供应商${suffix}`, value: '' },
    ...C().app.apiTypes
      .filter(a => a !== 'deepseek-native')
      .map(a => ({ label: labels[a] ?? a, value: a })),
  ]
})

/** 展示用归一化：仅剥离**真正的** `providerId:` 前缀（单一实现见 utils/model-display）。 */
function displayModelId(id: string) {
  return displayModelIdOf(props.provider.id, id)
}

/** 打开即按目标重建草稿并落基线签名（弹窗常驻挂载，靠 show 翻转重建，避免上次草稿带入） */
function resetDraft() {
  const model = props.model
  // ID 回填去前缀形态：提交端经 displayModelId 归一化后再拼回完整 ID，编辑名称/思考声明时无需重输 ID
  modelId.value = model ? displayModelId(model.id) : ''
  // 名称回填真实当前值：main 侧 MODEL_LIST 的 label 派生自 name（name || id），两者通常相等，
  // 相等即「默认兜底值」的启发式会把用户自定义名称误判为兜底并清空；用户清空输入即表示跟随模型 ID
  modelName.value = model?.name ?? ''
  modelApi.value = model?.api ?? ''
  modelContextWindow.value = model?.contextWindow === undefined ? '' : String(model.contextWindow)
  modelMaxTokens.value = model?.maxTokens === undefined ? '' : String(model.maxTokens)
  modelCompat.value = model?.compat !== undefined ? JSON.stringify(model.compat) : ''
  modelEfforts.value = model?.reasoningEfforts ? { ...model.reasoningEfforts } : undefined
  dialogError.value = ''
  modelDialogBaseline = modelDialogSignature()
}

watch(() => props.show, visible => { if (visible) resetDraft() })
// 错误提示即时反馈：用户修改模型 ID 后即清除上次提交的错误，避免提示常驻到下次提交才消失
watch(modelId, () => {
  if (dialogError.value) dialogError.value = ''
})

/** 用户主动关闭（X/遮罩/Esc/取消）：有未保存改动先确认；保存成功走 force。 */
async function requestClose(): Promise<void> {
  if (!props.show || submitting.value) return
  if (modelDialogSignature() !== modelDialogBaseline) {
    const ok = await confirm({
      title: UI.dirtyTitle,
      content: UI.modelFormDirtyContent,
      positiveText: '放弃',
      negativeText: '继续编辑',
    })
    if (!ok) return
  }
  emit('update:show', false)
}

function handleShowUpdate(next: boolean): void {
  if (next) {
    emit('update:show', true)
    return
  }
  void requestClose()
}

async function handleSubmit(): Promise<void> {
  const id = modelId.value.trim()
  // 前缀归一化与展示端共用 displayModelId 单一口径，避免前缀约定变更时单侧漂移
  const normalizedId = displayModelId(id)
  // 空输入或恰为「供应商ID:」前缀时归一化结果为空串：内联报错拦截，
  // 与本表单其余错误保持同一内联通道，不依赖 store.saveModel 抛错后的全局 toast
  if (!normalizedId) {
    dialogError.value = '请输入模型 ID'
    return
  }
  const fullId = `${props.provider.id}:${normalizedId}`
  // 编辑态重名校验排除自身：原 ID 未改是合法保存
  if (props.models.some(m => m.id === fullId && m.id !== props.model?.id)) {
    dialogError.value = '该模型 ID 已存在'
    return
  }
  submitting.value = true
  // 容量：空串=未配置（新增省略/编辑删键），非正整数 inline 拦截（与主进程白名单同口径）
  const rawContextWindow = parseCapacityInput(modelContextWindow.value)
  if (rawContextWindow !== undefined && !Number.isInteger(rawContextWindow)) {
    dialogError.value = UI.modelCapacityInvalid
    submitting.value = false
    return
  }
  const rawMaxTokens = parseCapacityInput(modelMaxTokens.value)
  if (rawMaxTokens !== undefined && !Number.isInteger(rawMaxTokens)) {
    dialogError.value = UI.modelCapacityInvalid
    submitting.value = false
    return
  }
  // JSON 对象：空串=无（新增省略/编辑删键），非对象或档位值非 string/null inline 拦截
  const compatParsed = parseJsonObjectInput(modelCompat.value)
  if ('invalid' in compatParsed) {
    dialogError.value = UI.modelJsonInvalid
    submitting.value = false
    return
  }
  // 变体声明：非 off 变体必须填常量（主进程 isReasoningEffortsShape 同口径，逐行 inline 拦截）
  // 值归一（去首尾空白）在此做：编辑器原样透传用户输入，不在输入途中吞空格
  const effortsValue = modelEfforts.value
    ? Object.fromEntries(Object.entries(modelEfforts.value).map(([level, wire]) => [level, wire === null ? null : wire.trim()]))
    : undefined
  const missingWire = effortsValue
    ? Object.entries(effortsValue).find(([level, wire]) => level !== 'off' && !String(wire ?? '').trim())
    : undefined
  if (missingWire) {
    dialogError.value = UI.modelReasoningEffortsHint
    submitting.value = false
    return
  }
  // 只声明「不思考」= 官方桥拒绝的声明（运行期不可能执行），主进程 MODEL_SAVE 同口径拒绝；
  // 在这里先拦一次，用户不必等一次落盘往返才知道表格无效
  if (effortsValue && Object.keys(effortsValue).every(level => level === 'off')) {
    dialogError.value = UI.modelReasoningEffortsNoThinking
    submitting.value = false
    return
  }
  try {
    // 等待父级保存结果：成功才关对话框；失败保持打开、输入不丢（错误提示由父级 toast）
    // 协议：新增时继承态省略 api 键；编辑时恒传 api（''→undefined 清掉旧覆盖，显式值落盘覆盖）
    const saved = props.model
      ? await props.onUpdateModel(props.model.id, {
        providerId: props.provider.id,
        modelId: normalizedId,
        label: modelName.value.trim() || normalizedId,
        name: modelName.value.trim() || normalizedId,
        api: modelApi.value || undefined,
        // 空输入回写 undefined 即清除旧值（store updateModel 删键，与 api 分支同口径）
        contextWindow: rawContextWindow,
        maxTokens: rawMaxTokens,
        compat: 'value' in compatParsed ? compatParsed.value : undefined,
        reasoningEfforts: effortsValue,
      })
      : await props.onAddModel({
        providerId: props.provider.id,
        modelId: normalizedId,
        label: modelName.value.trim() || normalizedId,
        name: modelName.value.trim() || normalizedId,
        ...(modelApi.value ? { api: modelApi.value } : {}),
        ...(rawContextWindow === undefined ? {} : { contextWindow: rawContextWindow }),
        ...(rawMaxTokens === undefined ? {} : { maxTokens: rawMaxTokens }),
        ...('value' in compatParsed ? { compat: compatParsed.value } : {}),
        ...(effortsValue === undefined ? {} : { reasoningEfforts: effortsValue }),
      })
    if (saved) emit('update:show', false)
  } finally {
    submitting.value = false
  }
}
</script>

<style scoped>
.model-dialog-body { display: grid; gap: var(--ink-sp-4); }
.field { display: grid; gap: var(--ink-sp-2); }
.req { color: var(--ink-error); }
.model-discovery-status { color: var(--ink-text-sub); font-size: var(--ink-fs-sm); }
.dup-hint {
  color: var(--ink-warning);
  font-size: var(--ink-fs-sm);
  line-height: 1.5;
  margin-top: var(--ink-sp-1);
}
.full-width { width: 100%; }
</style>
