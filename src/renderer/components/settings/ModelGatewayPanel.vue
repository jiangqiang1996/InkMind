<template>
  <div class="model-gateway-panel">
    <n-alert :type="store.state?.online ? 'success' : 'info'" :title="statusTitle" show-icon>
      {{ UI.intro }}
    </n-alert>
    <n-alert v-if="store.error" type="error" :title="store.error" class="gateway-alert" />
    <n-spin :show="store.loading">
      <n-form label-placement="top" :disabled="store.saving">
        <n-form-item :label="UI.modelLabel">
          <n-select
            :value="selectedModel"
            :options="modelOptions"
            :placeholder="UI.modelHint"
            @update:value="selectModel"
          />
          <div class="field-hint">{{ UI.modelHint }}</div>
        </n-form-item>
        <n-form-item :label="UI.enabledLabel">
          <n-switch v-model:value="store.draft.enabled" />
          <div class="field-hint">{{ UI.enabledHint }}</div>
        </n-form-item>
        <div class="gateway-grid">
          <n-form-item :label="UI.portLabel">
            <n-input-number v-model:value="store.draft.port" :min="1" :max="65535" :precision="0" />
          </n-form-item>
          <n-form-item :label="UI.authLabel">
            <n-switch :value="store.draft.requireAuth" @update:value="changeAuth" />
          </n-form-item>
        </div>
        <n-form-item :label="UI.lanLabel">
          <n-switch v-model:value="store.draft.lan" />
          <div class="field-hint">{{ UI.lanHint }}</div>
        </n-form-item>
        <n-button type="primary" :loading="store.saving" :disabled="store.draft.enabled && !selectedModel" @click="save">
          {{ UI.save }}
        </n-button>
      </n-form>
    </n-spin>

    <template v-if="store.state">
      <n-divider />
      <n-descriptions :column="1" label-placement="top">
        <n-descriptions-item :label="UI.endpointLabel">
          <div class="endpoint-row">
            <code>{{ store.state.online ? store.state.endpoint : '' }}</code>
            <n-button v-if="store.state.online" size="small" @click="copy(store.state.endpoint)">{{ UI.copy }}</n-button>
          </div>
        </n-descriptions-item>
        <n-descriptions-item v-if="store.state.online && store.state.lanEndpoints.length" :label="UI.lanEndpointsLabel">
          <div v-for="endpoint in store.state.lanEndpoints" :key="endpoint" class="endpoint-row">
            <code>{{ endpoint }}</code>
            <n-button size="small" @click="copy(endpoint)">{{ UI.copy }}</n-button>
          </div>
        </n-descriptions-item>
        <n-descriptions-item v-if="store.state.key || store.state.settings.requireAuth" :label="UI.keyLabel">
          <n-input :value="store.state.key" type="textarea" readonly :autosize="{ minRows: 1, maxRows: 2 }" />
          <div class="field-hint">{{ UI.keyHint }}</div>
          <n-button size="small" :disabled="!store.state.key || store.saving" @click="copy(store.state.key)">{{ UI.copy }}</n-button>
          <n-button size="small" :disabled="store.saving || !store.state.online" @click="rotate">{{ UI.rotateKey }}</n-button>
        </n-descriptions-item>
      </n-descriptions>
      <n-alert v-if="store.state.error" type="error" :title="store.state.error" class="gateway-alert" />
    </template>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted } from 'vue'
import { useMessage } from 'naive-ui'
import { C } from '@shared/app-config'
import { useModelGatewayStore } from '../../stores/model-gateway'
import { useConfirmDialog } from '../../composables/useConfirmDialog'
import { copyTextToClipboard } from '../../utils/clipboard'

const UI = C().modelGateway.ui
const store = useModelGatewayStore()
const message = useMessage()
const { confirm } = useConfirmDialog()
const modelOptions = computed(() => store.options.map(option => ({
  label: `${option.providerName} / ${option.modelName}`,
  value: `${option.providerId}\u0000${option.modelId}`,
})))
const selectedModel = computed(() => store.draft.providerId && store.draft.modelId ? `${store.draft.providerId}\u0000${store.draft.modelId}` : null)
const statusTitle = computed(() => {
  if (!store.state) return UI.loadFailed
  if (store.state.online) return UI.running
  return UI[store.state.reason] || UI.offline
})

function selectModel(value: string | null): void {
  const [providerId = '', modelId = ''] = value?.split('\u0000') ?? []
  store.draft.providerId = providerId
  store.draft.modelId = modelId
}

async function save(): Promise<void> {
  const state = await store.save()
  if (state) message.success(UI.saved)
}

async function changeAuth(value: boolean): Promise<void> {
  if (!value) {
    const accepted = await confirm({ title: UI.authDisableConfirmTitle, content: UI.authDisableConfirmContent, positiveText: UI.authDisableConfirmAction })
    if (!accepted) return
  }
  store.draft.requireAuth = value
}

async function rotate(): Promise<void> {
  const accepted = await confirm({ title: UI.rotateConfirmTitle, content: UI.rotateConfirmContent, positiveText: UI.rotateConfirmAction })
  if (!accepted) return
  const state = await store.rotateKey()
  if (state) message.success(UI.saved)
}

async function copy(value: string): Promise<void> {
  if (await copyTextToClipboard(value) === 'failed') message.error(UI.copyFailed)
}

onMounted(() => { void store.load() })
</script>

<style scoped>
.model-gateway-panel { display: flex; flex-direction: column; gap: var(--ink-sp-4); container-type: inline-size; }
.gateway-alert { margin-top: 12px; }
.gateway-grid { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); gap: 16px; }
.field-hint { color: var(--ink-muted); font-size: 12px; line-height: 1.6; }
.endpoint-row { display: flex; align-items: center; gap: 8px; min-width: 0; }
.endpoint-row code { overflow-wrap: anywhere; }
@container (max-width: 480px) { .gateway-grid { grid-template-columns: 1fr; } }
</style>
