<!-- MCP 接入面板（设置「MCP 接入」页）：双向接入两个方向各成一段。
     · 连接外部 MCP 服务器：JSON 配置（stdio / streamable-http），保存后由主进程落盘
       工作空间 settings.yaml 的 inkmind-mcp 段并即时热重载，服务器工具以
       mcp__服务器名__工具名 注入「代理配置 → 工具绑定」逐代理勾选；
     · 对外 MCP 服务：把本项目反向暴露给外部 AI 软件（仅本机回环 + 授权；
       令牌认证默认开启，可在面板显式关闭进入免认证模式）。
     两段共用同一面板但数据面独立（globalGet 与 mcpServer.status 各自加载）。 -->
<template>
  <div class="mcp-access-panel">
    <n-alert :title="UI.introTitle" type="info" :closable="false" show-icon>
      {{ UI.introBody }}
    </n-alert>

    <n-alert v-if="externalChangeNotice" type="warning" :closable="false" show-icon title="MCP 配置已在其他窗口修改">
      当前页有未保存的修改；直接保存会整份覆盖外部改动。
      <n-button size="small" @click="reloadDiscardingMcpDraft">重新加载（丢弃本页修改）</n-button>
    </n-alert>

    <!-- 连接外部 MCP 服务器 -->
    <section class="ma-section">
      <div class="ma-section-head">
        <h3 class="ma-section-title">{{ UI.serversTitle }}</h3>
        <n-button
          type="primary"
          size="small"
          :loading="store.globalSavingField === 'mcp'"
          :disabled="!mcpDirty || store.globalSavingField !== null"
          @click="handleSaveMcp"
        >
          {{ UI.save }}
        </n-button>
      </div>
      <p class="ma-hint">{{ UI.serversHint }}</p>
      <div v-if="store.globalState === 'loading'" class="ma-loading"><n-skeleton text :repeat="4" /></div>
      <div v-else-if="store.globalState === 'error'" class="ma-error">
        <n-alert :title="store.globalError || UI.loadFailed" type="error" show-icon />
        <n-button size="small" @click="store.loadGlobal">{{ settingsUi.retry }}</n-button>
      </div>
      <template v-else>
        <n-input
          v-model:value="mcpDraft"
          type="textarea"
          :placeholder="UI.placeholder"
          :autosize="{ minRows: 6, maxRows: 18 }"
          :disabled="store.globalSavingField !== null"
          class="ma-mono"
          data-testid="mcp-config-textarea"
        />
        <p v-if="store.globalMcpPath" class="ma-hint ma-file-path" data-testid="mcp-config-path">
          {{ fill(UI.fileLabel, '{path}', store.globalMcpPath) }}
        </p>
        <p class="ma-hint">{{ UI.emptyHint }}</p>
        <n-alert v-if="mcpError" :title="mcpError" type="error" show-icon :closable="false" />
      </template>
    </section>

    <!-- 对外 MCP 服务：外部 AI 软件按官方 MCP 协议调本项目（小说清单、文件读写、
         与任意代理对话、工作流、版本历史）；仅本机回环 + 授权，令牌认证默认开启 -->
    <section class="ma-section">
      <div class="ma-section-head">
        <h3 class="ma-section-title">{{ mcpUi.title }}</h3>
      </div>
      <div v-if="serverState === 'loading'" class="ma-loading"><n-skeleton text :repeat="3" /></div>
      <div v-else-if="serverState === 'error'" class="ma-error">
        <n-alert :title="serverError" type="error" show-icon />
        <n-button size="small" @click="loadServer">{{ settingsUi.retry }}</n-button>
      </div>
      <template v-else>
        <div class="ma-row">
          <span class="ma-label">{{ mcpUi.enabledLabel }}</span>
          <n-switch
            :value="serverEnabled"
            :disabled="serverBusy"
            :aria-label="mcpUi.enabledLabel"
            @update:value="handleToggleServer"
          />
        </div>
        <p class="ma-hint">{{ mcpUi.enabledHint }}</p>
        <div class="ma-row">
          <span class="ma-label">{{ mcpUi.authLabel }}</span>
          <n-switch
            :value="requireAuth"
            :disabled="serverBusy || serverState !== 'loaded'"
            :aria-label="mcpUi.authLabel"
            data-testid="mcp-auth-switch"
            @update:value="handleToggleAuth"
          />
        </div>
        <p class="ma-hint">{{ mcpUi.authHint }}</p>
        <n-alert v-if="!requireAuth" type="warning" :closable="false" show-icon>
          {{ mcpUi.authOffHint }}
        </n-alert>
        <div class="ma-row">
          <span class="ma-label">{{ mcpUi.modeLabel }}</span>
          <n-radio-group
            :value="serverMode"
            :disabled="serverBusy || serverState !== 'loaded'"
            @update:value="handleModeChange"
          >
            <n-radio-button value="internal">{{ mcpUi.modeInternal }}</n-radio-button>
            <n-radio-button value="external">{{ mcpUi.modeExternal }}</n-radio-button>
          </n-radio-group>
        </div>
        <p class="ma-hint">{{ serverMode === 'external' ? mcpUi.modeExternalHint : mcpUi.modeInternalHint }}</p>
        <n-alert v-if="serverMode === 'external'" type="info" :closable="false">
          {{ mcpUi.externalDocsHint }}
        </n-alert>
        <n-alert
          v-if="serverMode === 'external' && serverStatus?.running"
          type="warning"
          :closable="false"
        >
          {{ mcpUi.externalReconnectHint }}
        </n-alert>
        <n-alert v-if="serverStatus?.error" :title="fill(serverStatus.error, '{port}', String(serverStatus.port))" type="error" show-icon />
        <template v-if="serverStatus">
          <p class="ma-hint">{{ mcpUi.endpointLabel }}：<code class="ma-mono-inline">{{ serverStatus.endpoint }}</code></p>
          <p class="ma-hint">{{ mcpUi.tokenLabel }}：<code class="ma-mono-inline">{{ serverStatus.token }}</code></p>
          <p class="ma-hint">{{ statusText }}</p>
          <div class="ma-row">
            <n-button size="small" :disabled="serverBusy" @click="handleCopyEndpoint">{{ requireAuth ? mcpUi.copyEndpoint : mcpUi.copyEndpointNoAuth }}</n-button>
            <n-button size="small" :disabled="serverBusy" @click="handleRotateToken">{{ mcpUi.rotateToken }}</n-button>
          </div>
        </template>
        <p class="ma-hint">{{ requireAuth ? mcpUi.tokenHint : mcpUi.tokenHintNoAuth }}</p>
      </template>
    </section>
  </div>
</template>

<script setup lang="ts">
import { computed, ref, watch, onMounted, onUnmounted } from 'vue'
import { useMessage } from 'naive-ui'
import type { McpServerStatus } from '@shared/types/plan-features'
import type { McpServerMode } from '@shared/types/mcp'
import { useSettingsStore } from '../../stores/settings'
import { C } from '@shared/app-config'
import { replacePlaceholder } from '@shared/text-template'
import { describeThrown } from '../../utils/errors'
import { copyTextToClipboard } from '../../utils/clipboard'
import { useConfirmDialog } from '../../composables/useConfirmDialog'
import { useDraftPanel } from './useDraftPanel'

/** 占位符填充（shared 单源 replacePlaceholder 的本面板别名） */
const fill = replacePlaceholder

const store = useSettingsStore()
const message = useMessage()
const { confirm } = useConfirmDialog()
const mcpUi = C().mcpServer.ui
/** 设置窗口界面文案（真源 defaults/constants.json settings.ui）：重试按钮不硬编码 */
const settingsUi = C().settings.ui
/** MCP 接入页文案（顶部说明与外部服务器配置段） */
const UI = C().settings.ui.mcpAccess

// 草稿/dirty/脏标记同步/loadGlobal 触发样板：useDraftPanel（与 GlobalInstructionsPanel 共用机制、各持独立面板键）
const { draft: mcpDraft, dirty: mcpDirty } = useDraftPanel('mcp-access', () => store.globalMcp)

/** 外部窗口改过 settings.yaml（列表窗助手/MCP 的 set_setting 会广播 skillBindings）：
 *  本页有草稿时只立警示，避免保存时整份覆盖外部写入；干净时静默重载。 */
const externalChangeNotice = ref(false)
let unsubscribeConfig: (() => void) | null = null
onMounted(() => {
  unsubscribeConfig = window.inkmind.settings.onRendererConfigChanged(payload => {
    if (payload.kind !== 'skillBindings') return
    if (store.globalSavingField !== null) return
    if (mcpDirty.value) {
      externalChangeNotice.value = true
      return
    }
    externalChangeNotice.value = false
    void store.loadGlobal()
  })
})
onUnmounted(() => { unsubscribeConfig?.(); unsubscribeConfig = null })

async function reloadDiscardingMcpDraft(): Promise<void> {
  externalChangeNotice.value = false
  await store.loadGlobal()
  // useDraftPanel 的在途输入保护会跳过被编辑过的草稿：这是用户显式放弃，需手动同步基线
  mcpDraft.value = store.globalMcp
}

// 渲染层 JSON 预校验错误：展示在 MCP textarea 正下方，编辑草稿即清除
const mcpError = ref('')
watch(mcpDraft, () => { mcpError.value = '' })

// ── 对外 MCP 服务：启停 / 状态 / 令牌轮换 ──
const serverStatus = ref<McpServerStatus | null>(null)
const serverState = ref<'loading' | 'loaded' | 'error'>('loading')
const serverError = ref('')
const serverBusy = ref(false)
const statusText = computed(() => {
  const status = serverStatus.value
  if (!status) return ''
  if (status.error) return fill(fill(mcpUi.listenFailed, '{port}', String(status.port)), '{reason}', status.error)
  return status.running ? fill(mcpUi.running, '{port}', String(status.port)) : mcpUi.stopped
})

async function loadServer(): Promise<void> {
  serverState.value = 'loading'
  serverError.value = ''
  try {
    serverStatus.value = await window.inkmind.mcpServer.status()
    serverState.value = 'loaded'
  } catch (error) {
    serverError.value = describeThrown(error)
    serverState.value = 'error'
  }
}

// 开关绑「用户意图」（enabled，来自 settings.yaml 权威真源），运行实况由 statusText 单独呈现：
// 意图为真但端口没起来时开关仍显示开启并由 error/listenFailed 说明实况——两者语义不可混用
const serverEnabled = computed({
  get: () => serverStatus.value?.enabled === true,
  // 受控开关：状态以后端回执为准（启停是异步的，本地先改只会闪一下假态）
  set: () => undefined,
})

/** 模式与启停同段落盘；状态未加载时按出厂缺省显示 */
const serverMode = computed<McpServerMode>(() => serverStatus.value?.mode ?? C().mcpServer.defaultMode)

/** 接入认证开关（出厂开启；只有后端明确回报 false 才是免认证模式） */
const requireAuth = computed(() => serverStatus.value?.requireAuth !== false)

async function handleToggleServer(enabled: boolean) {
  serverBusy.value = true
  try {
    serverStatus.value = await window.inkmind.mcpServer.setEnabled({ enabled, mode: serverMode.value })
    if (enabled && !serverStatus.value.running && serverStatus.value.error) message.error(serverStatus.value.error)
  } catch (error) {
    message.error(describeThrown(error))
  } finally {
    serverBusy.value = false
  }
}

/** 切换接入认证：关闭（免认证）是不可忽视的安全降级，先确认；
 *  该开关只影响请求侧令牌比对，端口不重启、下一次请求即按新口径裁决 */
async function handleToggleAuth(value: boolean) {
  if (serverBusy.value) return
  if (!value) {
    const ok = await confirm({
      title: mcpUi.authDisableConfirmTitle,
      content: mcpUi.authDisableConfirmContent,
      positiveText: mcpUi.authDisableConfirmAction,
      negativeText: C().settings.ui.cancel,
    })
    if (!ok) return
  }
  serverBusy.value = true
  try {
    serverStatus.value = await window.inkmind.mcpServer.setEnabled({
      enabled: serverStatus.value?.enabled === true,
      mode: serverMode.value,
      requireAuth: value,
    })
  } catch (error) {
    message.error(describeThrown(error))
  } finally {
    serverBusy.value = false
  }
}

/** 切换模式：启停状态保持不变；已运行时下一次请求即按新模式注册工具（客户端需重连刷新清单） */
async function handleModeChange(value: string) {
  const mode = value === 'external' ? 'external' : 'internal'
  if (mode === serverMode.value) return
  serverBusy.value = true
  try {
    serverStatus.value = await window.inkmind.mcpServer.setEnabled({
      enabled: serverStatus.value?.enabled === true,
      mode,
    })
    if (serverStatus.value.running) message.success(C().mcpServer.ui.externalReconnectHint)
  } catch (error) {
    message.error(describeThrown(error))
  } finally {
    serverBusy.value = false
  }
}

async function handleRotateToken() {
  if (serverBusy.value) return
  // 轮换会让所有外部客户端的旧令牌立即失效（不可撤销的外部副作用）：与其他破坏性操作同一确认口径
  const ok = await confirm({
    title: mcpUi.rotateConfirmTitle,
    content: mcpUi.rotateConfirmContent,
    positiveText: mcpUi.rotateConfirmAction,
    negativeText: C().settings.ui.cancel,
  })
  if (!ok) return
  serverBusy.value = true
  try {
    serverStatus.value = await window.inkmind.mcpServer.rotateToken()
    message.success(mcpUi.rotatedOk)
  } catch (error) {
    message.error(describeThrown(error))
  } finally {
    serverBusy.value = false
  }
}

async function handleCopyEndpoint() {
  const status = serverStatus.value
  if (!status) return
  // 免认证模式下令牌不参与校验：只复制地址，避免把「必须带令牌」的错觉带给外部软件
  const text = requireAuth.value ? `${status.endpoint}\nBearer ${status.token}` : status.endpoint
  const outcome = await copyTextToClipboard(text)
  if (outcome === 'ok') {
    message.success(mcpUi.copied)
    return
  }
  if (outcome === 'failed') {
    // 剪贴板权限被拒/不可用：给出可见失败反馈，不产生未处理的 Promise rejection
    console.warn('[mcp] 复制接入信息失败：剪贴板不可用')
    message.error(mcpUi.copyFailed)
  }
}

async function handleSaveMcp() {
  // 保存前渲染层预校验：空串=删除配置的合法语义（主进程同口径），非空必须是合法 JSON
  const raw = mcpDraft.value.trim()
  if (raw) {
    try {
      JSON.parse(raw)
    } catch {
      mcpError.value = UI.invalidJson
      return
    }
  }
  const ok = await store.saveGlobal({ mcp: mcpDraft.value })
  if (ok) {
    // trim 单一实现在 store.saveGlobal（成功后回写 trim 值）：草稿对齐已保存值，
    // 否则草稿残留首尾空白会让 dirty 比对永真，导航/关闭守卫误报「未保存修改」
    mcpDraft.value = store.globalMcp
    message.success(UI.saved)
  } else {
    message.error(store.globalError || UI.saveFailed)
  }
}

onMounted(() => {
  void loadServer()
})
</script>

<style scoped>
.mcp-access-panel { display: grid; gap: var(--ink-sp-5); width: 100%; min-width: 0; }
.ma-section { display: grid; gap: var(--ink-sp-2); }
.ma-section-head { display: flex; align-items: center; justify-content: space-between; gap: var(--ink-sp-3); }
/* 面板内分区标题 14px：低于页面分区标题 SettingsSection（16px） */
.ma-section-title { font-size: var(--ink-fs-lg); font-weight: 600; color: var(--ink-text); margin: 0; }
.ma-hint { color: var(--ink-text-sub); font-size: var(--ink-fs-sm); line-height: 1.6; margin: 0; }
.ma-loading { padding: var(--ink-sp-2) 0; }
.ma-error { display: grid; gap: var(--ink-sp-2); }
/* JSON 编辑面 13px：12px 等宽字在长配置下辨识吃力；宽度铺满面板（编码约定：不按固定上限封顶） */
.ma-mono :deep(textarea), .ma-mono :deep(input) { font-family: var(--ink-font-mono); font-size: var(--ink-fs-base); }
.ma-mono { width: 100%; min-width: 0; }
.ma-mono-inline { font-family: var(--ink-font-mono); font-size: var(--ink-fs-sm); }
.ma-file-path { word-break: break-all; }

/* 对外 MCP 服务行：标签列固定宽 + 控件列上限宽 */
.ma-row { display: flex; align-items: center; gap: var(--ink-sp-3); }
.ma-label { flex: 0 0 88px; color: var(--ink-text-sub); font-size: var(--ink-fs-sm); }
</style>
