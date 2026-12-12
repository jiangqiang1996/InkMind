<template>
  <div class="global-instructions-panel">
    <!-- 原长句整体塞 alert 标题：改短标题 + 正文两档（存储位置/注入顺序两个事实保留） -->
    <n-alert title="代理指令是工作空间级基线" type="info" :closable="false" show-icon>
      文件为当前工作空间根 {{ instructionsFileName }}，作为全部代理每个会话的基线指令注入（含子代理）；更具体的小说级 {{ instructionsFileName }} 优先生效。
    </n-alert>

    <div v-if="store.globalState === 'loading'" class="instructions-loading"><n-skeleton text :repeat="4" /></div>
    <div v-else-if="store.globalState === 'error'" class="instructions-error">
      <n-alert :title="store.globalError || '加载全局设置失败'" type="error" show-icon />
      <n-button size="small" @click="store.loadGlobal">{{ settingsUi.retry }}</n-button>
    </div>
    <template v-else>
      <section class="instructions-section">
        <div class="instructions-section-head">
          <h3 class="instructions-section-title">指令内容</h3>
          <n-button type="primary" size="small" :loading="store.globalSavingField === 'instructions'" :disabled="!instructionsDirty || store.globalSavingField !== null" @click="handleSaveInstructions">保存指令</n-button>
        </div>
        <p class="instructions-hint">每个会话注入一次基线并随读写触发刷新（含子代理），作为工作空间基线；更具体的小说级 {{ instructionsFileName }} 优先生效。留空保存将删除文件。文件：{{ store.globalInstructionsPath }}</p>
        <n-input
          v-model:value="instructionsDraft"
          type="textarea"
          placeholder="例如：所有输出使用简体中文；涉及历史题材时先核对资料库。"
          :autosize="{ minRows: 8, maxRows: 24 }"
          :disabled="store.globalSavingField !== null"
        />
        <!-- 保存失败仅走 toast（handleSaveInstructions）：globalError 兜底 alert 会与 toast 同屏双份展示（单一错误通道） -->
      </section>
    </template>
  </div>
</template>

<script setup lang="ts">
import { useMessage } from 'naive-ui'
import { C } from '@shared/app-config'
import { useSettingsStore } from '../../stores/settings'
import { useDraftPanel } from './useDraftPanel'

const store = useSettingsStore()
const message = useMessage()
// 指令文件名真源 C().paths.workspaceInstructionsFile（主进程注入代理上下文消费同一键），文案不写死「AGENTS.md」
const instructionsFileName = C().paths.workspaceInstructionsFile
/** 设置窗口界面文案（真源 defaults/constants.json settings.ui）：重试按钮不硬编码 */
const settingsUi = C().settings.ui
// 草稿/dirty/脏标记同步/loadGlobal 触发样板：useDraftPanel（'global' 面板键；
// MCP 配置草稿在 McpAccessPanel 以 'mcp-access' 键独立注册，同一 loadGlobal 在途复用防重复 IPC）
const { draft: instructionsDraft, dirty: instructionsDirty } = useDraftPanel('global', () => store.globalInstructions)

async function handleSaveInstructions() {
  const ok = await store.saveGlobal({ instructions: instructionsDraft.value })
  if (ok) {
    // trim 单一实现在 store.saveGlobal（成功后回写 trim 值）：草稿对齐已保存值，
    // 否则草稿残留首尾空白会让 dirty 比对永真（保存后仍被守卫提示「未保存」）
    instructionsDraft.value = store.globalInstructions
    message.success('代理指令已保存')
  } else {
    message.error(store.globalError || '保存失败')
  }
}
</script>

<style scoped>
.global-instructions-panel { display: grid; gap: var(--ink-sp-4); }
.instructions-loading { padding: var(--ink-sp-2) 0; }
.instructions-error { display: grid; gap: var(--ink-sp-2); }
.instructions-section { display: grid; gap: var(--ink-sp-2); }
.instructions-section-head { display: flex; align-items: center; justify-content: space-between; gap: var(--ink-sp-3); }
/* 面板内分区标题 14px：低于页面分区标题 SettingsSection（16px） */
.instructions-section-title { font-size: var(--ink-fs-lg); font-weight: 600; color: var(--ink-text); margin: 0; }
.instructions-hint { color: var(--ink-text-sub); font-size: var(--ink-fs-sm); line-height: 1.6; margin: 0; }
</style>
