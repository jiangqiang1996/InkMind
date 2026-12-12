<template>
  <SettingsSection :title="C().settings.ui.nav.items.transfer">
    <div class="transfer-panel">
      <div class="transfer-card">
        <div class="transfer-info">
          <div class="transfer-label">{{ T_UI.exportLabel }}</div>
          <div class="transfer-desc">
            {{ T_UI.exportDesc }}
          </div>
        </div>
        <n-button :loading="exporting" :disabled="exporting || importing || resetting" data-testid="settings-export-btn" @click="handleExport">
          {{ T_UI.exportAction }}
        </n-button>
      </div>
      <div class="transfer-card">
        <div class="transfer-info">
          <div class="transfer-label">{{ T_UI.importLabel }}</div>
          <div class="transfer-desc">
            {{ T_UI.importDesc }}
          </div>
        </div>
        <n-button :loading="importing" :disabled="exporting || importing || resetting" data-testid="settings-import-btn" @click="handleImport">
          {{ T_UI.importAction }}
        </n-button>
      </div>
      <!-- 恢复出厂设置：危险操作卡（错误色描边与主按钮区分于前两张数据迁移卡）；两段式执行——
           清盘成功后本窗口清空共享 localStorage 与草稿脏标记，再调重启段由主进程调度自动重启 -->
      <div class="transfer-card transfer-card-danger">
        <div class="transfer-info">
          <div class="transfer-label">{{ FR_UI.cardLabel }}</div>
          <div class="transfer-desc">{{ FR_UI.cardDesc }}</div>
        </div>
        <n-button type="error" :loading="resetting" :disabled="exporting || importing || resetting" data-testid="settings-factory-reset-btn" @click="handleFactoryReset">
          {{ FR_UI.actionLabel }}
        </n-button>
      </div>
      <div v-if="message" class="transfer-message" :class="messageType">{{ message }}</div>
    </div>
  </SettingsSection>
</template>

<script setup lang="ts">
import { ref } from 'vue'
import SettingsSection from './SettingsSection.vue'
import { useConfirmDialog } from '../../composables/useConfirmDialog'
import { useSettingsStore } from '../../stores/settings'
import { useSelectionActionsStore } from '../../stores/selectionActions'
import { useAgentSuggestionsStore } from '../../stores/agentSuggestions'
import { useFontSizeStore } from '../../stores/fontSize'
import { describeThrown } from '../../utils/errors'
import { C } from '@shared/app-config'
import { replacePlaceholder } from '@shared/text-template'

/** 传输面板文案（真源 defaults/constants.json transfer.ui 段） */
const T_UI = C().transfer.ui
/** 恢复出厂设置文案（真源 defaults/constants.json factoryReset.ui 段） */
const FR_UI = C().factoryReset.ui

const store = useSettingsStore()
const selectionActionsStore = useSelectionActionsStore()
const agentSuggestionsStore = useAgentSuggestionsStore()
const fontSizeStore = useFontSizeStore()
const { confirm } = useConfirmDialog()
const exporting = ref(false)
const importing = ref(false)
/** 恢复出厂设置执行态：置位期间导出/导入/重置按钮全部禁用（清盘后重启在途） */
const resetting = ref(false)
const message = ref('')
const messageType = ref<'success' | 'error'>('success')

function showMessage(type: 'success' | 'error', text: string) {
  messageType.value = type
  message.value = text
}

async function handleExport() {
  if (exporting.value || importing.value || resetting.value) return
  exporting.value = true
  message.value = ''
  try {
    const result = await window.inkmind.settings.exportAll()
    // 用户在系统保存对话框取消：静默清场，不提示错误
    if (!result.canceled) showMessage('success', `${T_UI.exportDone}：${result.path}`)
  } catch (error) {
    showMessage('error', describeThrown(error, '导出设置失败'))
  } finally {
    exporting.value = false
  }
}

/**
 * 恢复出厂设置（两段式）：先清盘并重种子（主进程），成功后本窗口清空共享 localStorage 与全部
 * 草稿脏标记，再调重启段由主进程延迟调度自动重启。
 * 顺序纪律：localStorage.clear() 必须先于重启调用——重启会 destroy 窗口（不触发 beforeunload），
 * 先调度后清理会让清理代码来不及执行；清空后再调重启也给存储提交留出余量。
 * 生产态成功提示为「即将重启」，测试会话（restarted:false）换「已恢复」提示且进程继续存活。
 */
async function handleFactoryReset() {
  if (exporting.value || importing.value || resetting.value) return
  const confirmed = await confirm({
    title: FR_UI.confirmTitle,
    content: FR_UI.confirmContent,
    positiveText: FR_UI.confirmAction,
    negativeText: C().settings.ui.cancel
  })
  if (!confirmed) return
  resetting.value = true
  message.value = ''
  try {
    await window.inkmind.settings.factoryReset()
    // localStorage 为全应用共享（file:// 同源）：一个窗口清空即覆盖全部窗口的界面偏好与对话转录
    try {
      window.localStorage.clear()
    } catch {
      // localStorage 不可用（隐私模式等）：主进程已复位 config.json 的界面偏好，重启后仍以主进程为准
    }
    // 草稿脏标记清空：设置文件已被出清，草稿没有保留意义；同时让设置窗 beforeunload 守卫放行自动重启
    for (const panel of Object.keys(store.dirtyPanels) as Array<keyof typeof store.dirtyPanels>) {
      store.setPanelDirty(panel, false)
    }
    const result = await window.inkmind.settings.factoryResetRestart()
    showMessage('success', result.restarted ? FR_UI.restarting : FR_UI.done)
  } catch (error) {
    showMessage('error', describeThrown(error, '恢复出厂设置失败'))
  } finally {
    resetting.value = false
  }
}

async function handleImport() {
  if (exporting.value || importing.value || resetting.value) return
  // 覆盖性写入需显式确认：同名配置将被包内版本替换
  const confirmed = await confirm({
    title: T_UI.importConfirmTitle,
    content: T_UI.importConfirmContent,
    positiveText: T_UI.importConfirmAction,
    negativeText: C().settings.ui.cancel
  })
  if (!confirmed) return
  importing.value = true
  message.value = ''
  try {
    const result = await window.inkmind.settings.importAll()
    if (result.canceled) return
    // 共享错误槽清场（统一收口，禁止组件直接赋值 error=''）：各 load* 失败只写自身状态/错误槽，
    // 清场后残留的非空值即本批重载写入（无专属状态的模型重载按此归因，见 failedReloadDomains）
    store.clearError()
    // 设置包只覆盖界面偏好四域（模型绑定/快捷操作/代理建议/字号，真源 transfer.settingsImportAllowedRelative）：
    // 执行面配置（供应商与模型、代理矩阵、提示词、技能、MCP、流水线模板、自定义代理）不在包内，
    // 导入不会改动它们，故本窗口只重载这四域——重载无关域会让「未能刷新」清单指向本就不会变化的配置。
    // 三域走不复用在途请求的 reload（与广播订阅侧语义一致）：loadedOnce 置位后面板重挂载会跳过 load，
    // 不重载即展示旧草稿，再保存会以旧值整表覆盖导入内容（导入数据静默丢失）。
    // 自定义代理注册表不在导入域：广播 kind 列表含 'customAgents'，仅用于面板首次装载兜底。
    await Promise.all([
      store.loadBindings(),
      selectionActionsStore.reload(),
      agentSuggestionsStore.reload(),
      fontSizeStore.reload()
    ])
    // Promise.all 恒成功（各域内部 catch），失败只能按状态/错误槽核对：有域未刷新时不得给出成功回执——
    // 受影响面板滞留导入前旧值，此时在其上保存会以旧值整表覆盖刚导入的内容（正是上方注释要防的丢失路径）
    const failed = failedReloadDomains()
    if (failed.length) {
      showMessage('error', `${T_UI.importDone}（${replacePlaceholder(T_UI.importResult, '{count}', String(result.fileCount))}），${T_UI.reloadFailed}：${failed.join('、')}。${T_UI.reloadFailedHint}`)
    } else if (result.skippedCount > 0) {
      showMessage('error', `${T_UI.importDone}（${replacePlaceholder(T_UI.importResult, '{count}', String(result.fileCount))}），${result.message}`)
    } else {
      showMessage('success', `${T_UI.importDone}（${replacePlaceholder(T_UI.importResult, '{count}', String(result.fileCount))}）`)
    }
  } catch (error) {
    showMessage('error', describeThrown(error, '导入设置失败'))
  } finally {
    importing.value = false
  }
}

/** 导入后重载的失败域清单：各 load 系函数与 reload 内部 catch 且不外抛，Promise.all 永不 reject，
 *  只能按各域专属状态/错误槽核对（load 起始清槽，故非空即本次失败）。
 *  口径 = 导入实际覆盖的四域（transfer.settingsImportAllowedRelative），不核对包外执行面配置 */
function failedReloadDomains(): string[] {
  const failed: string[] = []
  if (store.bindingsState === 'error') failed.push(T_UI.domainBindings)
  if (selectionActionsStore.error) failed.push(T_UI.domainSelectionActions)
  if (agentSuggestionsStore.error) failed.push(T_UI.domainAgentSuggestions)
  if (fontSizeStore.error) failed.push(T_UI.domainFontSizes)
  return failed
}
</script>

<style scoped>
.transfer-panel { display: grid; gap: var(--ink-sp-4); }
.transfer-card { display: flex; align-items: center; justify-content: space-between; gap: var(--ink-sp-4); padding: var(--ink-sp-4); border: 1px solid var(--ink-border-light); border-radius: var(--ink-radius-md); background: var(--ink-panel-raised); }
/* 危险操作卡：错误色左缘线标记不可逆操作，与上方两张数据迁移卡视觉区分 */
.transfer-card-danger { border-left: 3px solid var(--ink-error); }
.transfer-info { min-width: 0; }
.transfer-label { color: var(--ink-text); font-size: var(--ink-fs-base); font-weight: 600; margin-bottom: var(--ink-sp-1); }
.transfer-desc { color: var(--ink-text-sub); font-size: var(--ink-fs-sm); line-height: 1.6; }
/* 结果提示补浅底：与面板其余卡片的底色块语言一致，纯彩色文字行可见性偏弱 */
.transfer-message { font-size: var(--ink-fs-base); word-break: break-all; padding: var(--ink-sp-2) var(--ink-sp-3); border-radius: var(--ink-radius-sm); }
.success { color: var(--ink-success); background: var(--ink-surface-success); }
.error { color: var(--ink-error); background: var(--ink-surface-error); }
</style>
