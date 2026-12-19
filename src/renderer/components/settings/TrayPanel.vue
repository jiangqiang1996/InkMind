<!-- 托盘面板（最小化到托盘模式）：唯一设置项 = 关闭主窗口时收进系统托盘。
     意图真源 = settings.yaml 托盘段（runtime-settings），main 侧 tray-manager 订阅变更
     即时创建/销毁托盘并派生关窗拦截位——面板只读写意图，不持有托盘状态。 -->
<template>
  <div class="tray-panel">
    <p class="tray-intro">{{ trayUi.closeToTrayHint }}</p>
    <div class="tray-row">
      <span class="tray-label">{{ trayUi.closeToTrayLabel }}</span>
      <!-- null = 尚未加载/加载失败：开关禁用，不呈现「已关闭」的假象 -->
      <n-switch
        :value="store.trayEnabled === true"
        :loading="store.traySaving"
        :disabled="store.trayEnabled === null"
        :aria-label="trayUi.closeToTrayLabel"
        data-testid="tray-close-switch"
        @update:value="(value: boolean) => handleToggle(value)"
      />
    </div>
    <div v-if="store.trayError" class="tray-error">
      <n-alert :title="store.trayError || trayUi.loadFailed" type="error" show-icon />
      <n-button size="small" @click="loadTray">{{ settingsUi.retry }}</n-button>
    </div>
  </div>
</template>

<script setup lang="ts">
import { onMounted } from 'vue'
import { useMessage } from 'naive-ui'
import { C } from '@shared/app-config'
import { useSettingsStore } from '../../stores/settings'
import { describeThrown } from '../../utils/errors'

const store = useSettingsStore()
const message = useMessage()
// 界面文案真源 defaults/constants.json tray.ui（禁硬编码）
const trayUi = C().tray.ui
const settingsUi = C().settings.ui

function loadTray(): void {
  void store.loadTraySettings()
}

onMounted(loadTray)

async function handleToggle(nextEnabled: boolean): Promise<void> {
  try {
    await store.saveTrayEnabled(nextEnabled)
    message.success(trayUi.saved)
  } catch (error) {
    message.error(describeThrown(error) || trayUi.saveFailed)
  }
}
</script>

<style scoped>
.tray-panel { display: grid; gap: var(--ink-sp-4); }
.tray-intro { margin: 0; color: var(--ink-text-sub); font-size: var(--ink-fs-sm); }
.tray-row { display: flex; align-items: center; justify-content: space-between; gap: var(--ink-sp-4); padding: var(--ink-sp-3); border: 1px solid var(--ink-border-light); border-radius: var(--ink-radius-md); background: var(--ink-panel-raised); }
.tray-label { color: var(--ink-text); font-size: var(--ink-fs-base); font-weight: 600; }
.tray-error { display: grid; gap: var(--ink-sp-2); }
</style>
