<!-- 全局变更确认卡（列表窗全局助手交互坞内）。
     两形态：待确认/执行中 = 完整卡（预览清单 + 操作钮）；终态 = 单行回执（dsh-web ToolRow 同款披露行）。

     为什么终态要收成单行：交互坞是 flex:0 0 auto 的常驻段（不参与压缩），卡一旦建成书/改设置就
     永远留在坞里。终态卡不再接受任何操作，却按完整卡渲染——预览清单逐行展开，一次建书就吃掉
     上百像素对话区，且随会话推进越积越多，正文被挤到只剩一条缝。收成单行后回看信息仍在（点击
     展开），坞体回到「无在途卡即零高度」，对话区让位给正文。 -->
<template>
  <!-- 终态：单行回执（点击展开完整预览与结果） -->
  <article
    v-if="terminal"
    class="action-card action-card-settled"
    :class="`status-${action.status}`"
    :data-action-id="action.id"
  >
    <button
      type="button"
      class="settled-row"
      :aria-expanded="expanded"
      :aria-label="`${action.label} ${statusLabel}`"
      @click="expanded = !expanded"
    >
      <span class="settled-chevron" :class="{ open: expanded }" aria-hidden="true">&#8250;</span>
      <span class="action-card-status" :class="`badge-${action.status}`">{{ statusLabel }}</span>
      <strong class="settled-label">{{ action.label }}</strong>
      <span class="settled-sep" aria-hidden="true" />
      <span class="settled-summary">{{ resultText }}</span>
    </button>
    <div v-if="expanded" class="settled-body">
      <ul class="action-card-preview">
        <li v-for="(line, index) in action.preview" :key="index">{{ line }}</li>
      </ul>
      <p v-if="action.result" class="action-card-result" :class="action.result.ok ? 'ok' : 'bad'">{{ action.result.message }}</p>
    </div>
  </article>

  <!-- 在途：完整卡（预览清单 + 确认/放弃/中止） -->
  <article v-else class="action-card" :class="`status-${action.status}`" :data-action-id="action.id">
    <header class="action-card-head">
      <strong class="action-card-label">{{ action.label }}</strong>
      <span class="action-card-status" :class="`badge-${action.status}`">{{ statusLabel }}</span>
    </header>
    <ul class="action-card-preview">
      <li v-for="(line, index) in action.preview" :key="index">{{ line }}</li>
    </ul>
    <p v-if="action.result" class="action-card-result" :class="action.result.ok ? 'ok' : 'bad'">{{ action.result.message }}</p>
    <footer class="action-card-actions">
      <!-- pending 态放弃不可恢复（卡片从队列移除），popconfirm 二次确认 -->
      <n-popconfirm v-if="action.status === 'pending'" @positive-click="emit('discard', action.id)">
        <template #trigger>
          <n-button size="tiny" :disabled="busy || disabled">放弃</n-button>
        </template>
        放弃后该操作卡不可恢复，确定放弃？
      </n-popconfirm>
      <!-- executing 态中止执行：只对有真实中止通道的卡种开放（建书后置任务/导入在途委派经
           abortDelegatedRun 同步中止）。设置/MCP/技能三类执行器无控制器，放弃只会让卡片消失
           而执行继续落盘——按不提供误导入口处理，由执行器跑完回执终态。 -->
      <n-popconfirm v-else-if="abortable" @positive-click="emit('discard', action.id)">
        <template #trigger>
          <n-button size="tiny" type="warning" :loading="busy" :disabled="disabled">中止执行</n-button>
        </template>
        将同步中止正在执行的后台任务，确定中止？
      </n-popconfirm>
      <n-button v-if="action.status === 'pending'" size="tiny" type="primary" :loading="busy" :disabled="disabled" @click="handleConfirm">确认执行</n-button>
    </footer>
  </article>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue'
import { isTerminalActionStatus } from '@shared/types/global-assistant'
import type { GlobalActionCard } from '@shared/types/global-assistant'

const props = defineProps<{
  action: GlobalActionCard
  /** 本卡正在执行（loading） */
  busy?: boolean
  /** 队列里有其它卡正在执行：本卡的操作一律置灰——store 只受理单张在途卡，
   *  不禁用会出现「可点但静默无效」的假入口 */
  disabled?: boolean
}>()

const emit = defineEmits<{
  confirm: [actionId: string]
  discard: [actionId: string]
}>()

/** 状态徽标文案查表：键为自有枚举字面量，用 Object.hasOwn 守卫——status 源自 IPC/模型产出，
 *  运行时可能是 'constructor'/'toString' 等原型键，裸索引会命中原型成员（渲染成函数）而非回落原值 */
const STATUS_LABELS: Record<string, string> = {
  pending: '待确认',
  executing: '执行中',
  executed: '已完成',
  failed: '失败',
  discarded: '已放弃',
}
const statusLabel = computed(() =>
  Object.hasOwn(STATUS_LABELS, props.action.status) ? STATUS_LABELS[props.action.status] : props.action.status,
)

/** 终态判定的单一来源（shared/types/global-assistant）：与 store 的终态不回退守卫同口径 */
const terminal = computed(() => isTerminalActionStatus(props.action.status))
/** 终态单行默认收起：结果一句话已足够回看，清单要点开才看 */
const expanded = ref(false)
/** 单行摘要取执行器回执；无回执（异常终态）回落标签，恒不渲染空摘要位 */
const resultText = computed(() => props.action.result?.message ?? props.action.label)

/** 可中止卡种：建书带后置任务在主进程登记了委派控制器（global-delegate abortDelegatedRun）；
 *  其余三类执行器（设置/MCP/技能）无控制器，中止按钮会给出「已中止」的假象 */
const abortable = computed(() => props.action.kind === 'createNovel' || props.action.kind === 'createScreenplay')

function handleConfirm(): void {
  emit('confirm', props.action.id)
}
</script>

<style scoped>
.action-card {
  border: 1px solid var(--ink-border);
  border-radius: var(--ink-radius-md);
  background: var(--ink-bg-sub);
  padding: var(--ink-sp-3);
  display: flex;
  flex-direction: column;
  gap: var(--ink-sp-2);
}
.action-card.status-executed { border-color: var(--ink-success); }
.action-card.status-failed { border-color: var(--ink-error); }
.action-card-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--ink-sp-2);
}
.action-card-label { color: var(--ink-text); font-size: var(--ink-fs-sm); }
.action-card-status { font-size: var(--ink-fs-micro); color: var(--ink-text-sub); }
.badge-pending { color: var(--ink-warning); }
.badge-executing { color: var(--ink-accent); }
.badge-executed { color: var(--ink-success); }
.badge-failed { color: var(--ink-error); }
.badge-discarded { color: var(--ink-text-disabled); }
.action-card-preview {
  margin: 0;
  padding-left: var(--ink-sp-4);
  color: var(--ink-text-sub);
  font-size: var(--ink-fs-sm);
  display: flex;
  flex-direction: column;
  gap: 2px;
  word-break: break-all;
}
.action-card-result { margin: 0; font-size: var(--ink-fs-sm); }
.action-card-result.ok { color: var(--ink-success); }
.action-card-result.bad { color: var(--ink-error); }
.action-card-actions { display: flex; justify-content: flex-end; gap: var(--ink-sp-2); }

/* ── 终态单行回执（dsh-web ToolRow 披露行几何，与工具行/思考行同族） ── */
.action-card-settled {
  flex-direction: column;
  gap: var(--ink-sp-1);
  padding: var(--ink-sp-1);
  border-color: var(--ink-line-strong);
  background: transparent;
}
.settled-row {
  display: flex;
  align-items: center;
  gap: var(--ink-sp-1);
  min-width: 0;
  min-height: 24px;
  padding: var(--ink-sp-0) var(--ink-sp-1);
  border: 0;
  border-radius: var(--ink-radius-sm);
  background: transparent;
  color: var(--ink-text-sub);
  cursor: pointer;
  font-size: var(--ink-fs-xs);
  text-align: left;
}
.settled-row:hover { background: var(--ink-surface-hover); }
.settled-row:focus-visible { outline: 2px solid var(--ink-accent); outline-offset: -2px; }
.settled-chevron { flex: 0 0 auto; display: inline-flex; transition: transform var(--ink-duration-fast) var(--ink-ease-out); }
.settled-chevron.open { transform: rotate(90deg); }
/* 徽标在单行里是主要的状态识别位，提到标签之前：单行没有「标题在左、徽标在右」的整行空间 */
.settled-row .action-card-status { flex: 0 0 auto; order: -1; }
.settled-label { flex: 0 0 auto; font-weight: 400; color: var(--ink-text-sub); }
.settled-sep { flex: none; width: 2px; height: 2px; border-radius: 1px; background: var(--ink-text-disabled); }
.settled-summary {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  color: var(--ink-text-sub);
  line-height: 24px;
  text-overflow: ellipsis;
  white-space: nowrap;
}
/* 展开体：复用预览/结果既有样式，仅补缩进与行距使其读作披露行之下游 */
.settled-body { display: flex; flex-direction: column; gap: var(--ink-sp-1); padding: var(--ink-sp-1) 0 var(--ink-sp-1) 22px; }
</style>