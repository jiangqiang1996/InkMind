<template>
  <SettingsSection :title="C().settings.ui.nav.items.workspace">
    <div class="workspace-panel">
      <div class="workspace-path-row">
        <div class="workspace-path-info">
          <div class="workspace-label">当前路径</div>
          <div class="workspace-path ink-mono">{{ currentPath || '尚未设置' }}</div>
        </div>
        <n-button :disabled="saving || picking" :loading="picking" @click="pickPath">选择目录</n-button>
      </div>
      <!-- 已选新目录：明示迁移目标路径，与当前路径对照后再确认，选择器关闭后用户不再面对「选了什么看不见」的盲确认 -->
      <div v-if="selectedPath && selectedPath !== currentPath" class="workspace-pending">
        <div class="workspace-pending-arrow">↓</div>
        <div class="workspace-path-info">
          <div class="workspace-label">迁移到新路径</div>
          <div class="workspace-path ink-mono">{{ selectedPath }}</div>
        </div>
        <n-button quaternary size="small" :disabled="saving" @click="cancelSelection">撤销选择</n-button>
      </div>
      <n-alert
        v-if="selectedPath && selectedPath !== currentPath"
        title="保存前必须确认迁移；已有小说将迁移到新路径。"
        type="warning"
        :closable="false"
        show-icon
      />
      <div v-if="message" class="workspace-message" :class="messageType">{{ message }}</div>
      <div class="workspace-actions">
        <!-- 运行日志落在工作空间 logs/（未配置工作空间回退应用配置目录），目录解析在 main 侧与 logger 写入口径同源 -->
        <n-button :disabled="saving" :loading="openingLogs" @click="openLogsDir">打开日志目录</n-button>
        <n-button
          :disabled="saving || picking"
          :loading="exportingDiagnostics"
          @click="showDiagnosticsModal = true"
        >导出诊断包</n-button>
        <n-button
          type="primary"
          :disabled="!selectedPath || selectedPath === currentPath"
          :loading="saving"
          @click="savePath"
        >保存并迁移</n-button>
      </div>
    </div>

    <n-modal
      v-model:show="showDiagnosticsModal"
      preset="card"
      title="导出诊断包"
      class="ink-modal-md"
      :mask-closable="!exportingDiagnostics"
      :closable="!exportingDiagnostics"
      :close-on-esc="!exportingDiagnostics"
    >
      <div class="diagnostics-modal">
        <p class="diagnostics-hint">
          由本地程序自动收集并打包，用于排查模型对话与软件运行逻辑问题；不调用模型、不发起网络请求。
        </p>
        <n-radio-group v-model:value="diagnosticsMode" :disabled="exportingDiagnostics" class="diagnostics-options">
          <div class="diagnostics-option">
            <n-radio value="full">完整诊断（推荐）</n-radio>
            <div class="diagnostics-option-desc">
              完整日志、完整对话原文（含创作内容）、模型/代理/技能/工作流配置现场、环境与工作空间现场。仅建议发送给可信人员。
            </div>
          </div>
          <div class="diagnostics-option">
            <n-radio value="minimal">精简诊断</n-radio>
            <div class="diagnostics-option-desc">
              不含对话正文、创作内容、作者名/作品名与代理提示词，仅脱敏日志、结构化事件与配置摘要。
            </div>
          </div>
        </n-radio-group>
        <n-alert type="info" :closable="false" show-icon title="密钥保护">
          auth.json、API Key 与配置中的 headers/敏感字段值永不导出；已配置密钥若出现在日志/对话原文中会替换为 ***。
        </n-alert>
        <div v-if="diagnosticsError" class="diagnostics-error">{{ diagnosticsError }}</div>
      </div>
      <template #footer>
        <n-button :disabled="exportingDiagnostics" @click="showDiagnosticsModal = false">取消</n-button>
        <n-button type="primary" :loading="exportingDiagnostics" @click="exportDiagnostics">开始导出</n-button>
      </template>
    </n-modal>
  </SettingsSection>
</template>

<script setup lang="ts">
import { describeThrown } from '../../utils/errors'
import { onMounted, onUnmounted, ref } from 'vue'
import { C } from '@shared/app-config'
import SettingsSection from './SettingsSection.vue'
import { useConfirmDialog } from '../../composables/useConfirmDialog'
const currentPath = ref('')
const selectedPath = ref('')
const { confirm } = useConfirmDialog()
const message = ref('')
const messageType = ref<'success' | 'error'>('success')
const saving = ref(false)
const picking = ref(false)
const openingLogs = ref(false)
const exportingDiagnostics = ref(false)
const showDiagnosticsModal = ref(false)
const diagnosticsMode = ref<'full' | 'minimal'>('full')
const diagnosticsError = ref('')

// 列表窗口发起迁移后主进程推送 workspace-changed：本面板路径显示随之刷新（与 NovelListView 订阅模式一致）
let unsubscribeWorkspaceChanged: (() => void) | null = null

onMounted(() => {
  void loadPath()
  unsubscribeWorkspaceChanged = window.inkmind.settings.onWorkspaceChanged(() => { void loadPath() })
})

onUnmounted(() => {
  unsubscribeWorkspaceChanged?.()
})

/** keepError：迁移失败后重拉若同样失败，保留更有价值的迁移错误原因，不覆盖为加载失败文案 */
async function loadPath(keepError = false) {
  try {
    const response = await window.inkmind.settings.workspaceGet()
    const previousCurrent = currentPath.value
    currentPath.value = response.path || ''
    // 用户已挑选新目标（与上次当前路径不同）时不让后台推送把它重置：选择是有价值的输入，
    // 重置会让「保存并迁移」重新禁用、重试需再走一遍目录选择器；未改选则跟随当前路径
    if (!selectedPath.value || selectedPath.value === previousCurrent) selectedPath.value = currentPath.value
  } catch (error) {
    if (keepError && message.value) return
    messageType.value = 'error'
    // 与 savePath/openLogsDir 同口径：经 describeThrown 保留底层失败原因，固定文案仅作兜底
    message.value = describeThrown(error, '加载工作空间路径失败。')
  }
}

async function pickPath() {
  // 选择目录按钮 :disabled="saving || picking" 原生防重入；picking 仅本函数置位，首次点击后 await 期间按钮已禁用
  picking.value = true
  try {
    const response = await window.inkmind.workspace.pickDirectory()
    if (response.path) {
      selectedPath.value = response.path
      // 新选择落地即清空旧提示：残留的迁移成功/失败文案与当前操作脱节
      message.value = ''
    }
  } catch (error) {
    messageType.value = 'error'
    // 与 loadPath/savePath/openLogsDir 同口径：经 describeThrown 保留底层失败原因，固定文案仅作兜底
    message.value = describeThrown(error, '选择工作空间目录失败。')
  } finally {
    picking.value = false
  }
}

/** 撤销选择：回到当前路径并清空旧提示。不用 watch(selectedPath) 统一清空——
 *  savePath 失败路径在 loadPath 后会程序化恢复 selectedPath，watch 会误清正在展示的迁移失败错误 */
function cancelSelection() {
  selectedPath.value = currentPath.value
  message.value = ''
}

async function savePath() {
  // 保存并迁移按钮的 :disabled="!selectedPath || selectedPath === currentPath" 与 :loading="saving" 逐字覆盖守卫三条件（naive Button 在 loading 时 handleClick 直接返回），且确认框为模态 dialog（useConfirmDialog），await 期间背景不可点
  const confirmed = await confirm({ title: '确认工作空间迁移', content: '已有小说将迁移到新路径，确认后才会开始迁移。', positiveText: '确认迁移', negativeText: '取消' })
  if (!confirmed) return
  // confirm 返回后复检 selectedPath：await 期间列表窗口迁移触发的 workspace-changed 推送
  // 可能已经 loadPath 重置 selectedPath/currentPath，盲提交会向陈旧目标或原地发起无效迁移
  const target = selectedPath.value
  if (!target || target === currentPath.value) return
  saving.value = true
  message.value = ''
  let failed = false
  try {
    const migration = await window.inkmind.settings.workspaceMigrate({ toPath: target })
    // 契约声明 success 标志：软失败（false）同样按失败处理；主进程迁移失败当前一律 throw，
    // 此处软失败分支是契约防御（与 NovelListView 的失败处理目标一致：不静默刷新出旧工作空间数据）
    if (!migration.success) throw new Error('工作空间迁移失败')
    currentPath.value = target
    messageType.value = 'success'
    message.value = '工作空间迁移完成。'
  } catch (error) {
    failed = true
    messageType.value = 'error'
    message.value = describeThrown(error, '工作空间迁移失败，请检查数据完整性。')
  } finally {
    saving.value = false
    // 无论成败都重新拉取主进程真实路径，避免迁移非原子失败时 UI 与磁盘状态脱节
    await loadPath(true)
    // 失败时恢复用户刚选择的目标目录（用复检后的快照 target：saving 期间 workspace-changed 推送可能已改写 selectedPath）：
    // loadPath 会把 selectedPath 重置回 currentPath，导致「保存并迁移」重新禁用、重试需再走一遍目录选择器；成功后则与真实路径同步
    if (failed) selectedPath.value = target
  }
}

/** 导出完整/精简诊断包（主进程本地程序化打包；取消保存对话框静默留在弹窗） */
async function exportDiagnostics() {
  if (exportingDiagnostics.value) return
  exportingDiagnostics.value = true
  diagnosticsError.value = ''
  message.value = ''
  try {
    const result = await window.inkmind.settings.exportDiagnostics({ mode: diagnosticsMode.value })
    if (result.canceled) return
    showDiagnosticsModal.value = false
    messageType.value = 'success'
    message.value = `诊断包已导出到：${result.path}${result.skippedFiles > 0 ? `（跳过 ${result.skippedFiles} 个超限/不可读条目）` : ''}`
  } catch (error) {
    diagnosticsError.value = describeThrown(error, '导出诊断包失败')
    messageType.value = 'error'
    message.value = diagnosticsError.value
  } finally {
    exportingDiagnostics.value = false
  }
}

/** 打开运行日志目录（main 侧 shell.openPath）：软失败/异常统一落到面板 message 区 */
async function openLogsDir() {
  openingLogs.value = true
  message.value = ''
  try {
    const result = await window.inkmind.settings.openLogsDir()
    if (!result.success) throw new Error(result.reason || '打开日志目录失败')
  } catch (error) {
    messageType.value = 'error'
    message.value = describeThrown(error, '打开日志目录失败')
  } finally {
    openingLogs.value = false
  }
}
</script>

<style scoped>
.workspace-panel { display: grid; gap: var(--ink-sp-4); }
.workspace-path-row { display: flex; align-items: center; justify-content: space-between; gap: var(--ink-sp-4); padding: var(--ink-sp-4); border: 1px solid var(--ink-border); border-radius: var(--ink-radius-md); background: var(--ink-bg-sub); }
.workspace-path-info { min-width: 0; }
.workspace-label { color: var(--ink-text-sub); font-size: var(--ink-fs-sm); margin-bottom: var(--ink-sp-1); }
.workspace-path { color: var(--ink-text); font-size: var(--ink-fs-base); line-height: 1.5; word-break: break-all; }
/* 迁移目标预览卡：与当前路径卡片同构，强调色左边线标记「即将变更」 */
.workspace-pending { display: flex; align-items: center; gap: var(--ink-sp-3); padding: var(--ink-sp-3) var(--ink-sp-4); border: 1px solid var(--ink-accent-line); border-left: 3px solid var(--ink-accent); border-radius: var(--ink-radius-md); background: var(--ink-accent-soft); }
.workspace-pending-arrow { flex: 0 0 auto; color: var(--ink-accent); font-size: var(--ink-fs-lg); }
.workspace-pending .workspace-path-info { flex: 1; }
.workspace-pending .workspace-label { color: var(--ink-accent); }
.workspace-actions { display: flex; justify-content: flex-end; gap: var(--ink-sp-3); }
.workspace-message { font-size: var(--ink-fs-base); }
.success { color: var(--ink-success); }
.error { color: var(--ink-error); }
.diagnostics-modal { display: grid; gap: var(--ink-sp-4); }
.diagnostics-hint { margin: 0; color: var(--ink-text-sub); font-size: var(--ink-fs-sm); line-height: 1.6; }
.diagnostics-options { display: grid; gap: var(--ink-sp-3); align-items: start; }
.diagnostics-option { display: grid; gap: var(--ink-sp-1); }
.diagnostics-option-desc { margin-left: 24px; color: var(--ink-text-sub); font-size: var(--ink-fs-sm); line-height: 1.6; }
.diagnostics-error { color: var(--ink-error); font-size: var(--ink-fs-sm); }
</style>
