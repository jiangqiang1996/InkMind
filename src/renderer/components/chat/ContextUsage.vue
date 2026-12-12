<template>
  <section class="context-usage" aria-label="上下文用量">
    <!-- 头行兼折叠开关：右侧栏窄（缺省 360px），明细行 6 段读数折成 2~3 行常驻会吃掉
         四分之一的输入区高度。收成「图标 + 标题 + 读数 + 明细钮」单行后，token 明细
         收进一次点击——压力档（warning/critical）时读数本身已染色，压缩按钮与进度条
         不受折叠影响，用户不会因此错过该做的处置 -->
    <div class="context-usage-head">
      <div class="context-usage-title" :title="C().ui.contextUsage.readingHint">
        <n-icon size="14"><ChartDonut /></n-icon>
        <span>{{ C().ui.contextUsage.titleLabel }}</span>
      </div>
      <span class="context-usage-value" :class="pressureClass">
        {{ usedLabel }}<template v-if="maxLabel"> / {{ maxLabel }}</template>
        <template v-if="usedTokens !== null && contextWindow !== null"> · {{ percentageLabel }}</template>
      </span>
      <!-- 压力出口（§二-19）：warning/critical 档点亮压缩按钮，点击执行 /compact 释放压力 -->
      <n-button
        v-if="compressible && pressureClass"
        size="tiny"
        quaternary
        type="warning"
        :title="C().ui.contextUsage.compressTitle"
        :aria-label="C().ui.contextUsage.compressLabel"
        @click="$emit('compress')"
      >{{ C().ui.contextUsage.compressLabel }}</n-button>
      <button
        type="button"
        class="context-usage-toggle"
        :aria-expanded="detailsOpen"
        :aria-label="C().ui.contextUsage.detailsToggleLabel"
        :title="detailsOpen ? C().ui.contextUsage.hideDetailsLabel : C().ui.contextUsage.showDetailsLabel"
        data-testid="context-usage-toggle"
        @click="detailsOpen = !detailsOpen"
      >
        <n-icon size="14" :class="{ 'is-open': detailsOpen }"><ChevronDown /></n-icon>
      </button>
    </div>

    <div
      class="context-usage-track"
      role="progressbar"
      aria-label="上下文占用比例"
      :aria-valuenow="Math.min(100, Math.max(0, percentage))"
      aria-valuemin="0"
      :aria-valuemax="100"
      :aria-valuetext="ariaValueText"
    >
      <span class="context-usage-fill" :class="pressureClass" :style="{ width: fillWidth }" />
    </div>

    <div v-show="detailsOpen" class="context-usage-details" data-testid="context-usage-details">
      <!-- 供应商/模型标签：任务期为本轮实际调用（context_usage 携带），空闲期为会话前预览（代理生效模型） -->
      <span v-if="modelLabel" class="context-usage-model" :title="modelLabel">{{ modelLabel }}</span>
      <!-- 明细行为 token 数（与头部同值）：标签「请求」易误读为请求次数，改「输入」对齐 usedTokens=input+cache 的语义 -->
      <span v-if="hasUsage">输入 {{ formatTokens(usedTokens ?? 0) }}</span>
      <span v-else>{{ C().ui.contextUsage.waitingLabel }}</span>
      <span v-if="cacheTokens > 0">缓存 {{ formatTokens(cacheTokens) }}</span>
      <span v-if="outputTokens !== null">输出 {{ formatTokens(outputTokens) }}</span>
      <!-- 思考 token（reasoning 计费段）：provider 上报且 >0 才显示，避免「思考 0」噪音 -->
      <span v-if="reasoningTokens !== null">思考 {{ formatTokens(reasoningTokens) }}</span>
      <span v-if="!contextWindow">{{ C().ui.contextUsage.noWindowLabel }}</span>
    </div>
  </section>
</template>

<script lang="ts">
/** token 数千分位格式化器（模块级单例）：Intl.NumberFormat 构造成本高，
 *  流式期间每个用量帧多次调用，不得逐实例/逐调用新建 */
const TOKEN_NUMBER_FORMAT = new Intl.NumberFormat('en-US')
</script>

<script setup lang="ts">
import { computed, ref } from 'vue'
import { ChartDonut, ChevronDown } from '@vicons/tabler'
import type { ContextUsagePayload } from '@shared/types/agent'
import { C } from '@shared/app-config'

const props = defineProps<{ usage: ContextUsagePayload | null; compressible?: boolean }>()
defineEmits<{ compress: [] }>()

/**
 * 明细行折叠态（组件内状态，不落盘）。
 * 折叠是纯呈现选择：把 6 段 token 读数收进一次点击，为消息流腾出高度；
 * 占用读数与压力进度条留在头行常驻，判定「要不要处置」不依赖明细。
 */
const detailsOpen = ref(false)

const usage = computed(() => props.usage)
/** 载荷存在（任务用量或会话前预览）即有可展示的用量语义：请求数按 0 计；
 *  完全无载荷（未配置模型/加载未完成）保留「等待模型用量」空态文案 */
const hasUsage = computed(() => props.usage !== null)
/** 有限数值归一化：provider 上报 NaN/Infinity 时按 0 计，与 usedTokens 防御标准一致 */
function finiteOrZero(value: number | undefined): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0
}
const contextWindow = computed(() => {
  const value = usage.value?.contextWindow
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null
})
const usedTokens = computed(() => {
  const current = usage.value
  if (!current || typeof current.inputTokens !== 'number' || !Number.isFinite(current.inputTokens)) return null
  return Math.max(0, current.inputTokens + finiteOrZero(current.cacheReadTokens) + finiteOrZero(current.cacheWriteTokens))
})
const cacheTokens = computed(() => finiteOrZero(usage.value?.cacheReadTokens) + finiteOrZero(usage.value?.cacheWriteTokens))
const outputTokens = computed(() => {
  const value = usage.value?.outputTokens
  return typeof value === 'number' && Number.isFinite(value) ? value : null
})
/** 思考 token：仅上报为有限正数时显示（0/缺失视为无思考段，不渲染） */
const reasoningTokens = computed(() => {
  const value = usage.value?.reasoningTokens
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null
})
const percentage = computed(() => {
  // 上下文尚无数据时占比按 0 计（对话开始时进度条从 0% 展示）
  if (usedTokens.value === null || contextWindow.value === null) return 0
  return usedTokens.value / contextWindow.value * 100
})
const pressureClass = computed(() => {
  if (percentage.value >= C().limits.contextPressureCriticalPercent) return 'is-critical'
  if (percentage.value >= C().limits.contextPressureWarningPercent) return 'is-warning'
  return ''
})
const usedLabel = computed(() => usedTokens.value === null ? '0' : formatTokens(usedTokens.value))
const maxLabel = computed(() => contextWindow.value === null ? '' : formatTokens(contextWindow.value))
const percentageLabel = computed(() => `${formatPercentage(percentage.value)}%`)
/** 供应商/模型展示标签：供应商优先展示名字（provider 为内部 id，仅作回退），两者都缺时为空（不渲染） */
const modelLabel = computed(() => {
  const provider = usage.value?.providerName || usage.value?.provider
  const model = usage.value?.model
  if (provider && model) return `${provider} / ${model}`
  return model || provider || ''
})
const fillWidth = computed(() => `${Math.min(100, Math.max(0, percentage.value))}%`)
const ariaValueText = computed(() => {
  if (usedTokens.value === null || contextWindow.value === null) return '尚无模型用量数据，占比 0%'
  return `${percentageLabel.value}，已使用 ${usedLabel.value}，最大 ${maxLabel.value || '未知'}`
})

function formatTokens(value: number): string {
  return TOKEN_NUMBER_FORMAT.format(Math.round(value))
}

function formatPercentage(value: number): string {
  if (value === 0) return '0'
  return value < 10 ? value.toFixed(1) : Math.round(value).toString()
}
</script>

<style scoped>
.context-usage {
  display: flex;
  min-width: 0;
  flex-direction: column;
  gap: var(--ink-sp-2);
  padding: var(--ink-sp-2) 0 var(--ink-sp-2);
  border-bottom: 1px solid var(--ink-border-light);
}
.context-usage-head {
  display: flex;
  min-width: 0;
  align-items: center;
  justify-content: space-between;
  gap: var(--ink-sp-2);
}
.context-usage-title {
  display: inline-flex;
  flex: 0 0 auto;
  align-items: center;
  gap: var(--ink-sp-1);
  color: var(--ink-text-sub);
  font-size: var(--ink-fs-micro);
  font-weight: 600;
}
/* 明细折叠钮：贴着读数右侧，24x24 点击面（naive 文字按钮下限 16px 偏难点）；
   常态压低存在感（跟随文字色），hover/focus 才显形，避免与压缩按钮抢注意力 */
.context-usage-toggle {
  display: inline-flex;
  flex: 0 0 auto;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 24px;
  padding: 0;
  border: none;
  border-radius: var(--ink-radius-xs);
  background: transparent;
  color: var(--ink-text-sub);
  cursor: pointer;
  transition: background-color var(--ink-duration-fast) var(--ink-ease-out);
}
.context-usage-toggle:hover { background: var(--ink-surface-hover); color: var(--ink-text); }
.context-usage-toggle:focus-visible { outline: 2px solid var(--ink-accent); outline-offset: -2px; }
/* 箭头朝下：展开态旋转 180° 指向收起方向，旋转走 transition 与面板其余动效同族 */
.context-usage-toggle :deep(.is-open) { transform: rotate(180deg); transition: transform var(--ink-duration-fast) var(--ink-ease-out); }
.context-usage-value {
  min-width: 0;
  overflow-wrap: anywhere;
  color: var(--ink-text-sub);
  font-family: var(--ink-font-mono);
  font-size: var(--ink-fs-micro);
  font-variant-numeric: tabular-nums;
  text-align: right;
}
.context-usage-value.is-warning { color: var(--ink-warning); }
.context-usage-value.is-critical { color: var(--ink-error); }
.context-usage-track {
  position: relative;
  width: 100%;
  height: 5px;
  overflow: hidden;
  border-radius: var(--ink-radius-pill);
  background: var(--ink-border-light);
}
.context-usage-fill {
  display: block;
  height: 100%;
  min-width: 0;
  border-radius: inherit;
  background: var(--ink-accent);
  transition: width var(--ink-duration-fast) var(--ink-ease-out), background-color var(--ink-duration-fast);
}
.context-usage-fill.is-warning { background: var(--ink-warning); }
.context-usage-fill.is-critical { background: var(--ink-error); }
.context-usage-details {
  display: flex;
  min-width: 0;
  flex-wrap: wrap;
  gap: var(--ink-sp-0) var(--ink-sp-2);
  /* 「等待模型用量 / 最大窗口未提供」是常驻读数而非禁用态：
     --ink-text-disabled 压在面板底上仅 2.84:1（暗色 2.93:1） */
  color: var(--ink-text-sub);
  font-size: var(--ink-fs-micro);
  line-height: 1.35;
}
.context-usage-model {
  max-width: 100%;
  overflow: hidden;
  color: var(--ink-accent);
  font-family: var(--ink-font-mono);
  text-overflow: ellipsis;
  white-space: nowrap;
}
.context-usage-details span {
  max-width: 100%;
  overflow-wrap: anywhere;
}
</style>
