import { defineStore } from 'pinia'
import { ref } from 'vue'
import type { ModelGatewaySettings, ModelGatewayState } from '@shared/types'
import { C } from '@shared/app-config'
import { describeThrown } from '../utils/errors'

interface ModelGatewayOption {
  providerId: string
  providerName: string
  modelId: string
  modelName: string
}

export const useModelGatewayStore = defineStore('model-gateway', () => {
  const state = ref<ModelGatewayState | null>(null)
  const options = ref<ModelGatewayOption[]>([])
  const draft = ref<ModelGatewaySettings>({ enabled: C().modelGateway.defaultEnabled, providerId: '', modelId: '', requireAuth: C().modelGateway.defaultRequireAuth, lan: C().modelGateway.defaultLan, port: C().modelGateway.defaultPort })
  const loading = ref(false)
  const saving = ref(false)
  const error = ref('')
  let loadVersion = 0

  async function load(): Promise<void> {
    const version = ++loadVersion
    loading.value = true
    error.value = ''
    try {
      const result = await window.inkmind.settings.modelGatewayGet()
      if (version !== loadVersion) return
      state.value = result.state
      options.value = result.options
      draft.value = { ...result.state.settings }
    } catch (cause) {
      if (version !== loadVersion) return
      error.value = describeThrown(cause)
    } finally {
      if (version === loadVersion) loading.value = false
    }
  }

  async function save(): Promise<ModelGatewayState | null> {
    if (saving.value) return null
    loadVersion++
    loading.value = false
    saving.value = true
    error.value = ''
    try {
      const next = await window.inkmind.settings.modelGatewaySet({ ...draft.value })
      state.value = next
      draft.value = { ...next.settings }
      return next
    } catch (cause) {
      error.value = describeThrown(cause)
      return null
    } finally {
      saving.value = false
    }
  }

  async function rotateKey(): Promise<ModelGatewayState | null> {
    if (saving.value) return null
    loadVersion++
    loading.value = false
    saving.value = true
    error.value = ''
    try {
      const next = await window.inkmind.settings.modelGatewayRotate()
      state.value = next
      return next
    } catch (cause) {
      error.value = describeThrown(cause)
      return null
    } finally {
      saving.value = false
    }
  }

  return { state, options, draft, loading, saving, error, load, save, rotateKey }
})
