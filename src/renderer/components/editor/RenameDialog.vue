<template>
  <n-modal
    :show="visible"
    preset="card"
    :title="ui.title"
    :aria-label="ui.title"
    class="ink-modal-lg rename-book-modal"
    :mask-closable="!busy"
    :closable="!busy"
    :close-on-esc="!busy"
    @update:show="handleShowChange"
    @after-enter="focusNewName"
  >
    <!-- 应用结果报告（终态）：汇总 + 跳过清单；关闭后重开回到全新表单 -->
    <template v-if="report">
      <p class="rename-report-summary" role="status">{{ reportSummary }}</p>
      <template v-if="reportSkipped.length > 0">
        <p class="rename-section-title">{{ ui.skippedTitle }}</p>
        <ul class="rename-skipped-list">
          <li v-for="(item, index) in reportSkipped" :key="`${item.filePath}-${index}`">
            <span class="rename-skipped-path" :title="item.filePath">{{ item.filePath }}</span>
            <span class="rename-skipped-reason">{{ item.reason }}</span>
          </li>
        </ul>
      </template>
      <!-- 应用成功后已打开标签无需提示重开：主进程逐文件推送 AGENT_FILE_CHANGE，
           宿主 handleFileChange 回读磁盘刷新干净标签并 scheduleTreeRefresh；
           dirty 标签由宿主既有的磁盘分叉横幅告知；通知失败（notificationFailed）
           的文案本身含「请重新打开文件」指引，经下方 reason 展示抵达用户 -->
    </template>

    <!-- 扫描/预览视图：表单常驻顶部，命中面板随扫描结果展开；旧名变更即作废快照 -->
    <template v-else>
      <div class="rename-form">
        <n-input
          v-model:value="oldName"
          :placeholder="ui.oldNamePlaceholder"
          :maxlength="maxNameLength"
          :disabled="busy"
        />
        <n-input
          ref="newNameInput"
          v-model:value="newName"
          :placeholder="ui.newNamePlaceholder"
          :maxlength="maxNameLength"
          :disabled="busy"
          @keydown.enter="handleNewNameEnter"
        />
      </div>

      <n-alert v-if="errorText" type="error" :closable="false" show-icon class="rename-alert" role="alert">
        {{ errorText }}
      </n-alert>

      <template v-if="scan">
        <n-alert v-if="scan.truncated" type="warning" :closable="false" show-icon class="rename-alert">
          {{ ui.truncatedWarn }}
        </n-alert>
        <p class="rename-hit-summary">{{ hitSummary }}</p>

        <div v-if="scan.hits.length > 0" class="rename-hit-list" role="list">
          <div v-for="hit in scan.hits" :key="hit.id" class="rename-hit-row" role="listitem" :class="{ 'is-excluded': excludedSet.has(hit.id) }">
            <n-checkbox
              :checked="excludedSet.has(hit.id)"
              :disabled="applying"
              :title="ui.exclude"
              :aria-label="`${ui.exclude}：${hit.filePath}:${hit.line}`"
              @update:checked="(checked: boolean) => toggleExclude(hit.id, checked)"
            />
            <span class="rename-hit-loc" :title="hit.filePath">{{ hit.filePath }}:{{ hit.line }}</span>
            <span class="rename-hit-context" :title="hit.context">{{ hit.context }}</span>
          </div>
        </div>
        <p v-else class="rename-empty">{{ ui.noHits }}</p>

        <template v-if="scan.skipped.length > 0">
          <p class="rename-section-title">{{ ui.skippedTitle }}</p>
          <ul class="rename-skipped-list">
            <li v-for="item in scan.skipped" :key="item.filePath">
              <span class="rename-skipped-path" :title="item.filePath">{{ item.filePath }}</span>
              <span class="rename-skipped-reason">{{ mapReason(item.reason) }}</span>
            </li>
          </ul>
        </template>
      </template>
    </template>

    <template #footer>
      <template v-if="report">
        <n-button type="primary" @click="close">关闭</n-button>
      </template>
      <template v-else>
        <n-button :disabled="busy" @click="close">取消</n-button>
        <n-button
          :loading="scanning"
          :disabled="!canScan"
          @click="handleScan"
        >
          {{ scanning ? ui.scanning : ui.scan }}
        </n-button>
        <n-button
          type="primary"
          :loading="applying"
          :disabled="!canApply"
          @click="handleApply"
        >
          {{ applying ? ui.applying : ui.apply }}
        </n-button>
      </template>
    </template>
  </n-modal>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { NAlert, NButton, NCheckbox, NInput, NModal } from 'naive-ui'
import type { InputInst } from 'naive-ui'
import { C } from '@shared/app-config'
import type { RenameApplyResponse, RenameFileResult, RenameHit, RenameSkippedFile } from '@shared/types/rename'
import { isImeComposing } from '../../utils/ime'
import { useEscapeClose } from '../../composables/useEscapeClose'
import { useModalAutofocus } from '../../composables/useModalAutofocus'

// 文案真源 defaults/constants.json rename 段（经 C() 读取）：业务文案零硬编码；
// footer 的「取消/关闭」为通用控件词，与 CreateEntryDialog/BatchGenerateDialog 同款约定
const ui = C().rename.ui
const messages = C().rename.messages
const maxNameLength = C().rename.maxNameLength

interface Props {
  visible: boolean
  /** 打开时预填的旧名（宿主传入当前编辑区选中文本；空串则留空手填） */
  initialOldName?: string
}

const props = withDefaults(defineProps<Props>(), {
  initialOldName: '',
})

const emit = defineEmits<{
  'update:visible': [value: boolean]
}>()

// ── 流程状态：表单（scan 空）→ 命中预览（scan 非空）→ 结果报告（report 非空，终态） ──

interface ScanState {
  scanId: string
  hits: RenameHit[]
  skipped: RenameSkippedFile[]
  truncated: boolean
}

const oldName = ref('')
const newName = ref('')
const newNameInput = ref<InputInst>()
/** 打开即聚焦新名输入框（主操作）；打开瞬间 report 已重置为 null，表单视图必在场 */
const focusNewName = useModalAutofocus(newNameInput)
const scanning = ref(false)
const applying = ref(false)
const scan = ref<ScanState | null>(null)
/** 已排除命中 id（apply 的 excludedHitIds 载荷；数组持有、Set 视图供模板 O(1) 判定） */
const excludedIds = ref<string[]>([])
const excludedSet = computed(() => new Set(excludedIds.value))
const report = ref<{ replacements: number; results: RenameFileResult[]; keptCount: number } | null>(null)
const errorText = ref('')

const busy = computed(() => scanning.value || applying.value)
// 模态框级 Esc：打开且非提交中时由仲裁栈先关这一层（一次按键只退一层），
// 不再依赖 naive 的 document 监听（宿主分发器可能先消费掉这次 Esc）
useEscapeClose(() => props.visible && !busy.value, () => { close() })

/** reason 展示兜底：主进程失败/跳过原因均由 rename.messages 构造（含「已知文案：底层详情」拼接形态），
 *  命中任一已知文案即原样展示；未知原因（IPC 传输层异常直传的英文 Error.message 等）一律回退
 *  invalidInput，不裸抛英文 */
function mapReason(reason: string | undefined | null): string {
  if (!reason) return messages.invalidInput
  return Object.values(messages).some(text => reason.includes(text)) ? reason : messages.invalidInput
}

/** ui 模板的 {count}/{files}/{skipped} 占位插值（真源 defaults/constants.json rename.ui）。
 *  判存用 hasOwnProperty 而非 `key in values`：原型链成员（{constructor}/{toString}）会被 in 命中，
 *  把函数源码经 String(...) 插进用户可见文案 */
function interpolate(template: string, values: Record<string, number | string>): string {
  return template.replace(/\{(\w+)\}/g, (match, key: string) =>
    Object.prototype.hasOwnProperty.call(values, key) ? String(values[key]) : match)
}

// ── 扫描 ──

const canScan = computed(() => !busy.value && oldName.value.trim().length > 0)

async function handleScan() {
  const trimmedOld = oldName.value.trim()
  if (!trimmedOld || scanning.value) return
  scanning.value = true
  errorText.value = ''
  try {
    const response = await window.inkmind.rename.scan({ oldName: trimmedOld })
    if (!response.success) {
      scan.value = null
      errorText.value = mapReason(response.reason)
      return
    }
    scan.value = {
      scanId: response.scanId,
      hits: response.hits,
      skipped: response.skipped,
      truncated: response.truncated,
    }
    excludedIds.value = []
  } catch (error) {
    scan.value = null
    errorText.value = mapReason(error instanceof Error ? error.message : undefined)
  } finally {
    scanning.value = false
  }
}

// 旧名变化即作废当前快照：scanId 与旧名绑定，继续展示旧命中会误导确认（新名与报告不受影响）
watch(oldName, () => {
  scan.value = null
  excludedIds.value = []
  errorText.value = ''
})

// ── 预览/排除 ──

/** 命中汇总：处数 = 展示命中总数；文件数 = 去重路径数 */
const hitSummary = computed(() => {
  if (!scan.value) return ''
  const files = new Set(scan.value.hits.map(hit => hit.filePath)).size
  return interpolate(ui.hitSummary, { count: scan.value.hits.length, files })
})

function toggleExclude(hitId: string, excluded: boolean) {
  excludedIds.value = excluded
    ? [...excludedIds.value, hitId]
    : excludedIds.value.filter(id => id !== hitId)
}

/** 截断快照被主进程 apply 侧硬拒（messages.truncated），UI 同步禁用避免必败提交；
 *  零命中/全部排除同样无应用意义 */
const canApply = computed(() => {
  const current = scan.value
  if (!current || busy.value || current.truncated) return false
  return newName.value.trim().length > 0
    && current.hits.length > 0
    && excludedIds.value.length < current.hits.length
})

// ── 应用 ──

async function handleApply() {
  const current = scan.value
  const trimmedNew = newName.value.trim()
  if (!current || !trimmedNew || applying.value) return
  applying.value = true
  errorText.value = ''
  const keptCount = current.hits.length - excludedIds.value.length
  try {
    // excludedHitIds 缺省 = 确认全部展示命中（IPC 契约与 e2e 直调同形态），仅在有排除时传载荷
    const response: RenameApplyResponse = await window.inkmind.rename.apply({
      scanId: current.scanId,
      newName: trimmedNew,
      confirmed: true,
      ...(excludedIds.value.length > 0 ? { excludedHitIds: [...excludedIds.value] } : {}),
    })
    if (!response.success) {
      // invalidSnapshot（TTL 过期/已被消费）等失败后快照不可复用：清空命中面板强制重扫
      errorText.value = mapReason(response.reason)
      scan.value = null
      excludedIds.value = []
      return
    }
    report.value = { replacements: response.replacements, results: response.results, keptCount }
    scan.value = null
    excludedIds.value = []
  } catch (error) {
    errorText.value = mapReason(error instanceof Error ? error.message : undefined)
    scan.value = null
    excludedIds.value = []
  } finally {
    applying.value = false
  }
}

/** 新名输入框回车即应用；IME 合成期守卫（与宿主 handleRenameEnter 同款口径），
 *  否则中文输入法按 Enter 上屏候选词会被误判为提交 */
function handleNewNameEnter(event: Event) {
  if (isImeComposing(event as KeyboardEvent)) return
  if (canApply.value) void handleApply()
}

// ── 报告 ──

/** 跳过处数 = 保留命中（展示 - 排除）- 实际改写处数：skipped 文件的命中与写入守卫失败的命中都计入 */
const reportSummary = computed(() => {
  if (!report.value) return ''
  const skipped = Math.max(0, report.value.keptCount - report.value.replacements)
  return interpolate(ui.resultSummary, { count: report.value.replacements, skipped })
})

/** 跳过/带伤写入清单：skipped 逐文件列出；writtenWithoutHistory（已落盘但版本记录失败）
 *  与 written 携告警（notificationFailed）同样有 reason，一并展示不吞（RenameApplyResponse 契约） */
const reportSkipped = computed(() => (report.value?.results ?? [])
  .filter(item => Boolean(item.reason))
  .map(item => ({ filePath: item.filePath, reason: mapReason(item.reason) })))

// ── 打开/关闭 ──

function close() {
  emit('update:visible', false)
}

function handleShowChange(value: boolean) {
  // busy 期遮罩/关闭钮/Esc 已禁用，此分支仅兜底 naive 的编程性关闭
  if (!value && !busy.value) close()
}

// 每次打开重置为全新表单（上次扫描/报告不残留），旧名预填宿主传入的选中文本；
// immediate：宿主粘滞挂载可能先置 visible=true 再挂载本组件（或挂载时已可见），
// 无 immediate 则首开跳过本回调，oldName 预填丢失（第二次打开起才正常）
watch(() => props.visible, visible => {
  if (!visible) return
  report.value = null
  scan.value = null
  excludedIds.value = []
  errorText.value = ''
  newName.value = ''
  oldName.value = props.initialOldName
}, { immediate: true })
</script>

<style scoped>
.rename-form {
  display: flex;
  flex-direction: column;
  gap: var(--ink-sp-2);
}

.rename-alert {
  margin-top: var(--ink-sp-3);
}

.rename-hit-summary {
  margin: var(--ink-sp-3) 0 var(--ink-sp-2);
  color: var(--ink-text);
  font-size: var(--ink-fs-base);
}

.rename-hit-list {
  display: flex;
  flex-direction: column;
  gap: var(--ink-sp-1);
  max-height: 320px;
  overflow-y: auto;
  margin-bottom: var(--ink-sp-2);
}

.rename-hit-row {
  display: flex;
  align-items: center;
  gap: var(--ink-sp-2);
  padding: var(--ink-sp-1) var(--ink-sp-2);
  border-radius: var(--ink-radius-sm);
  background: var(--ink-bg-sub);
  font-size: var(--ink-fs-sm);
}

.rename-hit-row.is-excluded {
  opacity: 0.55;
}

.rename-hit-row.is-excluded .rename-hit-context {
  text-decoration: line-through;
}

.rename-hit-loc {
  flex: none;
  max-width: 40%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--ink-text-sub);
}

.rename-hit-context {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--ink-text);
}

.rename-empty {
  margin: 0 0 var(--ink-sp-2);
  color: var(--ink-text-sub);
  font-size: var(--ink-fs-base);
}

.rename-report-summary {
  margin: 0 0 var(--ink-sp-2);
  color: var(--ink-text);
  font-size: var(--ink-fs-lg);
}

.rename-section-title {
  margin: var(--ink-sp-2) 0 var(--ink-sp-1);
  color: var(--ink-text-sub);
  font-size: var(--ink-fs-sm);
  font-weight: 600;
}

.rename-skipped-list {
  margin: 0;
  padding: 0;
  list-style: none;
  max-height: 200px;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: var(--ink-sp-1);
}

.rename-skipped-list li {
  display: flex;
  gap: var(--ink-sp-2);
  font-size: var(--ink-fs-sm);
}

.rename-skipped-path {
  flex: none;
  max-width: 55%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--ink-text-sub);
}

.rename-skipped-reason {
  flex: 1;
  min-width: 0;
  color: var(--ink-warning);
}
</style>
