<template>
  <div class="binding-panel">
    <!-- 无模型引导由 SettingsLayout 面板顶部单点承担（默认模型选择位替换为引导），此处只渲染绑定清单 -->
    <div v-if="localBindings.length === 0" class="binding-empty">
      <span>{{ UI.agentBindingEmpty }}</span>
      <n-button size="small" @click="emit('reload')">{{ UI.refresh }}</n-button>
    </div>
    <div v-for="binding in localBindings" :key="binding.agentId" class="binding-panel-item">
      <span class="binding-panel-agent-name">{{ binding.agentName }}</span>
      <n-select :value="binding.modelId" placeholder="使用默认模型" clearable size="small" :disabled="saving" :options="modelOptions" @update:value="handleModelChange(binding, $event)" />
      <div class="binding-panel-controls">
        <!-- 思考变体：仅在该代理**自选模型**时出现（未自选即使用默认模型，其变体在默认模型行统一设置）；
             标签即选项，选项跟随所选模型的能力表，点击即落该代理的 thinkingLevel -->
        <div v-if="binding.modelId" class="binding-panel-thinking">
          <span class="binding-panel-thinking-label">{{ UI.thinkingLabel }}</span>
          <ThinkingLevelTags
            :model="bindingModelFor(binding)"
            :value="binding.thinkingLevel"
            :disabled="saving"
            @update:value="handleThinkingLevel(binding, $event)"
          />
        </div>
        <span v-else class="binding-panel-thinking-follow">{{ UI.bindingThinkingFollowDefault }}</span>
        <!-- 采样温度：与模型绑定解耦（换模型不清），清空 = 未设置（不注入 temperature）。
             取值域单一真源 C().agents.temperature，主进程装配走同一个归一函数 -->
        <div class="binding-panel-temperature">
          <span class="binding-panel-thinking-label">{{ UI.temperatureLabel }}</span>
          <n-input-number
            :value="binding.temperature ?? null"
            :min="TEMPERATURE_RANGE.min"
            :max="temperatureMaxFor(binding)"
            :step="TEMPERATURE_RANGE.step"
            :placeholder="UI.temperatureUnset"
            size="small"
            clearable
            @update:value="handleTemperature(binding, $event)"
            @blur="flushPendingSave"
          >
            <template #minus-icon><span role="img" aria-label="降低采样温度" title="降低采样温度">−</span></template>
            <template #add-icon><span role="img" aria-label="提高采样温度" title="提高采样温度">+</span></template>
          </n-input-number>
        </div>
      </div>
    </div>
    <div v-if="localBindings.length > 0" class="binding-panel-note">{{ UI.bindingsNote }}</div>
  </div>
</template>

<script setup lang="ts">
import { ref, computed, watch, onBeforeUnmount, effectScope, getCurrentInstance } from 'vue'
import type { AgentModelBinding, Model } from '@shared/types'
import { C } from '@shared/app-config'
import ThinkingLevelTags from './ThinkingLevelTags.vue'
import { usePanelDirtyFlag } from './useDraftPanel'
import { useSettingsStore } from '../../stores/settings'
/** 档位偏好归一与 main 装配同口径（单源 @shared/model-thinking） */
import { THINKING_AUTO, normalizeThinkingPreference } from '@shared/model-thinking'
/** 温度归一与 main 装配同口径（单源 @shared/model-temperature）：界面与请求携带值不得漂移 */
import { clampTemperatureForApi, normalizeAgentTemperature, temperatureRangeForApi } from '@shared/model-temperature'

/** 设置窗口界面文案（真源 defaults/constants.json settings.ui）：空态与重试按钮不硬编码 */
const UI = C().settings.ui
/** 温度输入框取值域（真源 defaults/constants.json agents.temperature） */
const TEMPERATURE_RANGE = C().agents.temperature

const props = withDefaults(defineProps<{ bindings: AgentModelBinding[]; models?: Model[]; /** 保存请求在途：下拉/变体禁用，防止快速二次修改被回写丢弃（与同屏默认模型下拉同口径） */ saving?: boolean }>(), { models: () => [], saving: false })
const emit = defineEmits<{ (e: 'save', bindings: AgentModelBinding[]): void; (e: 'reload'): void }>()
const settingsStore = useSettingsStore()
const instance = getCurrentInstance()
const localBindings = ref<AgentModelBinding[]>(props.bindings.map(binding => clampBindingTemperature({ ...binding })))
/** 本地草稿与已落盘配置是否一致（温度在防抖窗口内也算未保存修改） */
function bindingsEqual(left: AgentModelBinding[], right: AgentModelBinding[]): boolean {
  return left.length === right.length &&
    left.every((binding, index) => {
      const other = right[index]
      return other !== undefined
        && binding.agentId === other.agentId && binding.agentName === other.agentName
        && binding.modelId === other.modelId
        && normalizeThinkingPreference(binding.thinkingLevel) === normalizeThinkingPreference(other.thinkingLevel)
        // 温度入同值比对：保存后的回写若只差温度也必须重置本地态，否则输入框显示旧值
        && binding.temperature === other.temperature
    })
}
// 温度防抖等自动保存的待落盘修改纳入设置窗守卫面（切面板/关窗拦截提示）
const localDirty = computed(() => !bindingsEqual(localBindings.value, props.bindings))
usePanelDirtyFlag('model-binding', () => localDirty.value)
// 父组件保存后会回写与本地内容一致的数组；内容比对一致时跳过重置，避免打断进行中的下拉/开关交互
watch(() => props.bindings, value => {
  if (bindingsEqual(localBindings.value, value)) return
  localBindings.value = value.map(binding => clampBindingTemperature({ ...binding }))
})
const modelOptions = computed(() => props.models.map(model => ({
  label: model.providerName ? `${model.providerName} / ${model.label}` : model.label,
  value: model.id
})))

/** 该代理自选模型的能力源：未自选即无变体选项（变体随默认模型，在默认模型行设置） */
function bindingModelFor(binding: AgentModelBinding): Model | undefined {
  if (!binding.modelId) return undefined
  return props.models.find(model => model.id === binding.modelId)
}
/** 该绑定生效模型的线协议：模型级覆盖优先，其次供应商级（未加载到供应商时按未知处理） */
function bindingApiFor(binding: AgentModelBinding): string | undefined {
  const model = bindingModelFor(binding)
  const provider = model === undefined ? undefined : settingsStore.providers.find(item => item.id === model.providerId)
  return model?.api ?? provider?.api
}
/** 温度输入框上限：协议硬约束（Anthropic ≤1）随所选模型变化，其余协议用全局取值域 */
function temperatureMaxFor(binding: AgentModelBinding): number {
  return temperatureRangeForApi(bindingApiFor(binding)).max
}
/** 越界（历史文件/换到 Anthropic 模型）就地钳到协议上限：界面不得展示必然被主进程拒绝的值 */
function clampBindingTemperature(binding: AgentModelBinding): AgentModelBinding {
  const clamped = clampTemperatureForApi(binding.temperature, bindingApiFor(binding))
  if (clamped === binding.temperature) return binding
  if (clamped === undefined) delete binding.temperature
  else binding.temperature = clamped
  return binding
}
/** 变体变更即改即存（与同屏模型下拉同口径）：'auto' 落「默认」 */
function handleThinkingLevel(binding: AgentModelBinding, level: string) {
  const normalized = normalizeThinkingPreference(level)
  if (normalizeThinkingPreference(binding.thinkingLevel) === normalized) return
  binding.thinkingLevel = normalized === THINKING_AUTO ? undefined : normalized
  queueSave(0)
}

/** 换模型即清该代理的变体（变体随模型：旧变体不属于新模型，留着只会被钳制误导）；
 *  清空模型即回到「跟随默认模型」，其变体由默认模型行统一设置。
 *  温度刻意不清：它与模型绑定解耦，是代理级采样配置。
 *  同值重选不触发（naive NSelect 点击已选项也会派发 update:value）：否则只是打开下拉
 *  再点当前模型就会把该代理的档位偏好静默清掉。 */
function handleModelChange(binding: AgentModelBinding, next: string | null) {
  const modelId = next ?? null
  if ((binding.modelId ?? null) === modelId) return
  binding.modelId = modelId
  binding.thinkingLevel = undefined
  // 温度不随模型清空，但协议上限可能更低（如切到 Anthropic）：越界即钳制后同批落盘
  clampBindingTemperature(binding)
  queueSave(0)
}

/** 温度草稿在输入期间只改本地值，去抖后落盘：naive 的数字框逐击键派发 update:value，
 *  即刻保存会让「正在输入 0.7」的第一个字符就触发一次保存，而保存态又会禁用控件。 */
function handleTemperature(binding: AgentModelBinding, value: number | null) {
  const next = clampTemperatureForApi(normalizeAgentTemperature(value), bindingApiFor(binding))
  if (next === binding.temperature) return
  binding.temperature = next
  queueSave(TEMPERATURE_SAVE_DEBOUNCE_MS)
}

/** 保存调度：同一时刻只保留一个待落盘批次；父级保存期间到达的改动等其结束后补投，
 *  避免 store.saveBindings 的「并发保存直接跳过 + 整份回滚」把用户刚输入的改动抹掉。 */
const TEMPERATURE_SAVE_DEBOUNCE_MS = 600
let saveTimer: ReturnType<typeof setTimeout> | null = null
let savePending = false

function queueSave(delayMs: number): void {
  savePending = true
  if (saveTimer !== null) clearTimeout(saveTimer)
  saveTimer = setTimeout(() => {
    saveTimer = null
    flushPendingSave()
  }, delayMs)
}

function snapshotBindings(): AgentModelBinding[] {
  return localBindings.value.map(binding => ({ ...binding }))
}

function flushPendingSave(): void {
  if (saveTimer !== null) {
    clearTimeout(saveTimer)
    saveTimer = null
  }
  if (!savePending) return
  if (props.saving) return
  savePending = false
  emit('save', snapshotBindings())
}

watch(() => props.saving, saving => {
  if (!saving) flushPendingSave()
})

/** 卸载后 Vue 的 emit 会被 isUnmounted 闸门丢弃：延迟补投时直接调用父级保存监听器 */
function deliverSaveAfterUnmount(bindings: AgentModelBinding[]): void {
  const handler = instance?.vnode.props?.onSave as
    | ((value: AgentModelBinding[]) => void)
    | Array<(value: AgentModelBinding[]) => void>
    | undefined
  if (typeof handler === 'function') handler(bindings)
  else if (Array.isArray(handler)) {
    for (const listener of handler) listener(bindings)
  }
}

onBeforeUnmount(() => {
  // 关闭设置页/切面板时把最后一次温度改动带出去（父级 store 仍存活，保存请求照常发出）。
  if (saveTimer !== null) {
    clearTimeout(saveTimer)
    saveTimer = null
  }
  if (!savePending) return
  savePending = false
  const pending = snapshotBindings()
  if (!props.saving) {
    emit('save', pending)
    return
  }
  if (!settingsStore.saving) {
    deliverSaveAfterUnmount(pending)
    return
  }
  // 上一次保存在途：立即 emit 会被并发守卫跳过并回滚。等 store.saving 归零后补投（脱离组件
  // effectScope 的独立 watcher，组件卸载不会中断等待；再让出一拍让前一笔保存的父级回滚先落定）
  const scope = effectScope(true)
  scope.run(() => {
    const stop = watch(() => settingsStore.saving, saving => {
      if (saving) return
      stop()
      window.setTimeout(() => {
        scope.stop()
        deliverSaveAfterUnmount(pending)
      }, 0)
    })
  })
})
</script>

<style scoped>
.binding-panel-item { display: grid; grid-template-columns: minmax(8em, max-content) 1fr auto; gap: var(--ink-sp-4); align-items: center; padding: var(--ink-sp-3) var(--ink-sp-2); border-radius: var(--ink-radius-sm); border-bottom: 1px solid var(--ink-border-light); }
/* 行整体不可点击（仅下拉/变体/温度控件可交互）：不设 hover 反馈（悬停态只属于可交互元素） */
.binding-panel-item:last-of-type { border-bottom: none; }
.binding-panel-agent-name { font-size: var(--ink-fs-lg); color: var(--ink-text); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.binding-panel-item :deep(.n-select) { justify-self: end; min-width: 240px; }
/* 变体与温度并入同一右侧单元：两控件靠右并排，窄档位整块换行 */
.binding-panel-controls { display: flex; align-items: center; justify-content: flex-end; gap: var(--ink-sp-4); flex-wrap: wrap; }
/* 变体标签靠右对齐（与模型下拉同排），允许换行；窄档位下整行下移由媒体查询接管 */
.binding-panel-thinking { display: flex; align-items: center; justify-content: flex-end; gap: var(--ink-sp-2); flex-wrap: wrap; }
.binding-panel-temperature { display: flex; align-items: center; justify-content: flex-end; gap: var(--ink-sp-2); }
.binding-panel-thinking-label { font-size: var(--ink-fs-base); color: var(--ink-text-sub); }
/* 未自选模型：不出现变体选项，给一行说明（变体随默认模型） */
.binding-panel-thinking-follow { justify-self: end; color: var(--ink-text-sub); font-size: var(--ink-fs-sm); }
.binding-empty { color: var(--ink-text-sub); font-size: var(--ink-fs-base); padding: var(--ink-sp-3) 0; }
.binding-panel-note { color: var(--ink-text-sub); font-size: var(--ink-fs-sm); padding: var(--ink-sp-4) 0 0; line-height: 1.6; border-top: 1px solid var(--ink-border-light); }
@media (max-width: 800px) { .binding-panel-item { grid-template-columns: minmax(6em, max-content) 1fr; } .binding-panel-controls { grid-column: 1 / -1; justify-self: end; } }
.binding-panel-temperature :deep(.n-button) { min-width: 24px; min-height: 24px; }
</style>
