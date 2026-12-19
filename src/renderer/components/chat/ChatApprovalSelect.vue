<!-- 权限模式选择器（对话输入区底部工具行左侧，与官方 composer 的 permission 控件同落位）。

     落位契约：本控件是**输入区的一部分**，不属于面板头部——官方 `ui-permission-presets` 的
     `PermissionSelect` 也挂在 `conversation.input.permission` 槽位（InputBar 底部工具行内，
     菜单向上弹 side="top"），而不是对话表头。表头只留会话级动作（历史/新建），
     权限这种「下一次工具调用起生效」的输入侧档位与模型、思考档位、上下文挂载同层。

     四档与官方逐字对齐（仅可查看 / 工作区内修改 / 完全权限 / 自动审查 EXP）：
     前三档由文件沙箱模式落地（主进程写入口执法），自动审查是无沙箱 + 逐调用模型审查。
     完全权限与自动审查在选择前必须过一次风险确认（官方同款），其余档位直接生效。 -->
<template>
  <n-dropdown
    trigger="click"
    placement="top-start"
    :options="approvalOptions"
    :render-label="renderApprovalOption"
    :disabled="approval.saving"
    @select="handleModeSelect"
  >
    <button
      type="button"
      class="chat-approval-select"
      :class="{ 'is-restricted': isRestricted, 'is-open-danger': isDanger }"
      :title="currentHint"
      :aria-label="selectorAria"
      aria-haspopup="menu"
      :aria-busy="approval.saving"
      data-testid="approval-mode-toggle"
    >
      <n-icon :size="14" class="chat-approval-select-icon">
        <Eye v-if="approval.mode === 'read-only'" />
        <ShieldCheck v-else-if="approval.mode === 'danger-full-access'" />
        <Robot v-else />
      </n-icon>
      <span class="chat-approval-select-label">{{ selectorLabel }}</span>
      <n-icon :size="14" class="chat-approval-select-caret"><ChevronDown /></n-icon>
    </button>
  </n-dropdown>

  <!-- 风险确认（官方 RiskConfirmation 同款）：勾选「我已了解风险」后才可确认 -->
  <n-modal
    :show="pendingConfirm !== null"
    preset="card"
    class="ink-modal-md"
    :title="confirmTitle"
    :bordered="false"
    :mask-closable="false"
    data-testid="approval-risk-dialog"
    @update:show="value => { if (!value) cancelConfirm() }"
  >
    <p class="approval-risk-body">{{ confirmBody }}</p>
    <n-checkbox v-model:checked="acknowledged" data-testid="approval-risk-ack">
      {{ confirmAck }}
    </n-checkbox>
    <template #footer>
      <div class="approval-risk-footer">
        <n-button secondary :disabled="approval.saving" @click="cancelConfirm">{{ approvalUi.cancel }}</n-button>
        <n-button
          type="warning"
          :disabled="!acknowledged || approval.saving"
          :loading="approval.saving"
          data-testid="approval-risk-confirm"
          @click="confirmSelection"
        >{{ confirmEnable }}</n-button>
      </div>
    </template>
  </n-modal>
</template>

<script setup lang="ts">
import { NButton, NCheckbox, NDropdown, NIcon, NModal } from 'naive-ui'
import type { DropdownOption } from 'naive-ui'
import { ChevronDown, Eye, Robot, ShieldCheck } from '@vicons/tabler'
import { computed, onMounted, ref, type VNodeChild } from 'vue'
import { C } from '@shared/app-config'
import { requiresRiskConfirmation, type ApprovalMode } from '@shared/types/approval'
import { useEscapeClose } from '../../composables/useEscapeClose'
import { useApprovalStore } from '../../stores/approval'
import { buildApprovalOptions, hintFor, renderApprovalLabel, type ApprovalMenuText } from './approval-menu'

const approvalUi = C().approval.ui
const approval = useApprovalStore()
onMounted(() => approval.init())

/** 按钮文案 = 当前生效档位名（官方 composer 控件只显示模式名，不带「权限：」前缀） */
const selectorLabel = computed(() => C().approval.modes[approval.mode] ?? approval.mode)
/** 无障碍名带上当前档位（与官方「访问模式，当前：X」同口径）：aria-label 会覆盖按钮文本，
 *  不补当前值则读屏只得「选择权限模式」，读不出此刻生效的是哪一档 */
const selectorAria = computed(() => approvalUi.ariaCurrent.replace('{name}', selectorLabel.value))

const menuText = computed<ApprovalMenuText>(() => ({
  modes: C().approval.modes,
  hints: {
    'read-only': approvalUi.readOnlyHint,
    'workspace-write': approvalUi.workspaceWriteHint,
    'danger-full-access': approvalUi.fullAccessHint,
    auto: approvalUi.autoHint,
  },
  currentBadge: approvalUi.currentBadge,
  expBadge: C().approval.expBadge,
  experimentalModes: C().approval.experimentalModes,
}))

/** 悬停提示 = 当前档位的语义说明（与菜单 title 同一句话，避免两处口径漂移） */
const currentHint = computed(() => hintFor(approval.mode, menuText.value))
/** 仅可查看用弱化色（限制态不该看起来像可写）；完全权限/自动审查不额外高亮 */
const isRestricted = computed(() => approval.mode === 'read-only')
const isDanger = computed(() => approval.mode === 'danger-full-access' || approval.mode === 'auto')

const approvalOptions = computed(() => buildApprovalOptions(C().approval.modes))

/** 待确认的档位（完全权限 / 自动审查必须先过风险确认） */
const pendingConfirm = ref<ApprovalMode | null>(null)
const acknowledged = ref(false)

const confirmTitle = computed(() => (pendingConfirm.value === 'auto'
  ? approvalUi.confirmAutoTitle
  : approvalUi.confirmFullAccessTitle))
const confirmBody = computed(() => (pendingConfirm.value === 'auto'
  ? approvalUi.confirmAutoBody
  : approvalUi.confirmFullAccessBody))
const confirmAck = computed(() => (pendingConfirm.value === 'auto'
  ? approvalUi.confirmAutoOk
  : approvalUi.confirmFullAccessOk))
const confirmEnable = computed(() => (pendingConfirm.value === 'auto'
  ? approvalUi.enableAuto
  : approvalUi.enableFullAccess))

/**
 * 下拉项正文由渲染函数给出（naive-ui 没有普通选项的 `render` 字段）：菜单项只认
 * `title`/`label`，且仅 `title` 会经内部 `render()` 渲染，给 `label` 字符串会被原样丢弃。
 * 内容必须走 `render-label` 这个官方扩展点；选项与渲染函数的构造在 approval-menu.ts 单一真源。
 */
function renderApprovalOption(option: DropdownOption): VNodeChild {
  return renderApprovalLabel(option, approval.mode, menuText.value)
}

function handleModeSelect(key: string | number): void {
  const mode = key as ApprovalMode
  if (mode === approval.mode) return
  // 完全权限 / 自动审查：先过风险确认（官方对这两个可见选择都要求确认）
  if (requiresRiskConfirmation(mode)) {
    acknowledged.value = false
    pendingConfirm.value = mode
    return
  }
  void approval.setMode(mode)
}

function cancelConfirm(): void {
  pendingConfirm.value = null
  acknowledged.value = false
}

function confirmSelection(): void {
  const mode = pendingConfirm.value
  cancelConfirm()
  if (mode) void approval.setMode(mode)
}

// 风险确认弹窗接入仲裁 Esc 栈：一次 Esc 只收起最上层确认框（提交中不允许关闭）
useEscapeClose(() => pendingConfirm.value !== null && !approval.saving, () => { cancelConfirm() })
</script>

<style scoped>
/** 弱化 chip：与模型/思考档位同一层级的输入侧控件，不抢主按钮的视觉权重 */
.chat-approval-select {
  display: inline-flex;
  flex: 0 1 auto;
  align-items: center;
  gap: 4px;
  min-width: 0;
  max-width: 100%;
  height: 28px;
  padding: 0 var(--ink-sp-1) 0 var(--ink-sp-2);
  border: none;
  border-radius: var(--ink-radius-sm);
  background: transparent;
  color: var(--ink-text-sub);
  cursor: pointer;
  font-size: var(--ink-fs-sm);
  line-height: 1;
}
.chat-approval-select:hover { background: var(--ink-surface-hover); }
.chat-approval-select:focus-visible { box-shadow: 0 0 0 2px var(--ink-focus-ring); }
.chat-approval-select:disabled { color: var(--ink-text-disabled); cursor: default; }
.chat-approval-select-icon { display: inline-flex; flex: 0 0 auto; }
.chat-approval-select-label {
  min-width: 0;
  overflow: hidden;
  font-weight: 500;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.chat-approval-select-caret { flex: 0 0 auto; color: var(--ink-text-sub); }
/* 仅可查看：整颗 chip 变弱（限制态不该看起来像可写） */
.chat-approval-select.is-restricted { color: var(--ink-text-disabled); }
.chat-approval-select.is-restricted .chat-approval-select-caret { color: var(--ink-text-disabled); }

/* 风险确认正文：与官方说明同段落密度 */
.approval-risk-body {
  margin: 0 0 var(--ink-sp-3);
  color: var(--ink-text-sub);
  font-size: var(--ink-fs-sm);
  line-height: 1.7;
}
.approval-risk-footer { display: flex; justify-content: flex-end; gap: var(--ink-sp-2); }
</style>
