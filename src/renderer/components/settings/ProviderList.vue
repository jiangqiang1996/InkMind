<template>
  <div class="provider-list">
    <div v-if="providers.length === 0" class="provider-list-empty">
      <SettingsEmpty description="尚未配置供应商">
          <n-button type="primary" @click="$emit('create')">{{ C().settings.ui.addProvider }}</n-button>
      </SettingsEmpty>
    </div>
    <div v-else class="provider-list-content">
      <div v-for="provider in providers" :key="provider.id" class="provider-list-item">
        <ProviderCard
          :provider="provider"
          :models="modelsByProvider.get(provider.id) ?? []"
          :discover-state="discoverState"
          :discover-error="discoverError"
          :discovered-models="discoveredModels"
          :discovered-provider-id="discoveredProviderId"
          :testing-provider-id="testingProviderId"
          :test-progress="testProgress"
          @edit="id => $emit('edit', id)"
          @delete="id => $emit('delete', id)"
          @discover="providerId => $emit('discover', providerId)"
          @test="providerId => $emit('test', providerId)"
          @cancel-discover="$emit('cancelDiscover')"
          :on-add-model="onAddModel"
          :on-add-models="onAddModels"
          :on-update-model="onUpdateModel"
          :on-toggle-enabled="onToggleEnabled"
          @remove-model="(providerId, modelId) => $emit('removeModel', providerId, modelId)"
        />
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { C } from '@shared/app-config'
import type { Provider, Model, ProviderModelTree } from '@shared/types'
import type { DiscoverState } from '../../stores/settings'
import SettingsEmpty from './SettingsEmpty.vue'
import ProviderCard from './ProviderCard.vue'

interface Props {
  providers: Provider[]
  providerModelTree: ProviderModelTree[]
  discoverState: DiscoverState
  /** 模型发现失败的真实原因，ProviderCard 内联展示 */
  discoverError: string
  discoveredModels: Model[]
  discoveredProviderId: string | null
  /** 透传 ProviderCard 的可等待保存回调（SettingsLayout.handleAddModel），返回值决定对话框是否关闭 */
  onAddModel: (data: Partial<Model> & { providerId: string; label: string; modelId?: string }) => Promise<boolean>
  /** 透传批量保存回调（获取模型弹窗勾选后一次落盘） */
  onAddModels: (providerId: string, models: Model[]) => Promise<boolean>
  /** 透传 ProviderCard 的可等待编辑保存回调（SettingsLayout.handleUpdateModel），返回值决定对话框是否关闭 */
  onUpdateModel: (originalModelId: string, data: Partial<Model> & { providerId: string; label: string; modelId?: string }) => Promise<boolean>
  onToggleEnabled: (providerId: string, enabled: boolean) => Promise<void>
  /** 当前正在测试的供应商（全局串行）与进度 */
  testingProviderId: string | null
  testProgress: { done: number; total: number } | null
}

const props = defineProps<Props>()

defineEmits<{
  (e: 'create'): void
  (e: 'edit', id: string): void
  (e: 'delete', id: string): void
  (e: 'discover', providerId: string): void
  (e: 'test', providerId: string): void
  (e: 'cancelDiscover'): void
  (e: 'removeModel', providerId: string, modelId: string): void
}>()
const modelsByProvider = computed(() => new Map(props.providerModelTree.map(t => [t.providerId, t.models])))
</script>

<style scoped>
.provider-list {
  width: 100%;
}
/* 空态垂直节奏由 SettingsEmpty 自带 padding 承担：外层再叠 margin 会让空态悬空、下方留白过大 */
.provider-list-empty {
  margin: 0;
}
.provider-list-content {
  display: flex;
  flex-direction: column;
  gap: var(--ink-sp-4);
}
.provider-list-item {
  width: 100%;
  min-width: 0;
}
</style>
