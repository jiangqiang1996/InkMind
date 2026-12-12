<!-- 会话历史列表（右侧对话面板与列表页全局助手共用的唯一实现）：
     头部 + 条目列表 + 清空页脚。条目展示标题/代理/时间/消息数，「当前」条目带徽标且不提供切回与删除
     （当前会话正在使用中）。切回即接管实时视图（store 侧换 sessionId + 代理身份 + 回填转录），
     dsh 持久会话产物在轮换时未被删除，模型上下文随会话延续。 -->
<template>
  <div class="session-history" :data-testid="`${testid}-list`" :aria-label="historyUi.listTitle">
    <header class="sh-head">
      <strong class="sh-heading">{{ historyUi.listTitle }}</strong>
      <n-button size="tiny" quaternary :data-testid="`${testid}-close`" @click="$emit('close')">{{ historyUi.closeLabel }}</n-button>
    </header>
    <p class="sh-hint">{{ historyUi.switchHint }}</p>
    <p v-if="error" class="sh-error" role="alert">{{ error }}</p>
    <p v-if="entries.length === 0" class="sh-empty">{{ historyUi.emptyHint }}</p>
    <ul v-else class="sh-items">
      <li v-for="entry in entries" :key="entry.sessionId" class="sh-item" :data-testid="`${testid}-item-${entry.sessionId}`">
        <div class="sh-main">
          <span class="sh-title">{{ entry.title }}</span>
          <span class="sh-meta">
            <span>{{ entry.agentLabel || entry.agentId }}</span>
            <span>{{ formatTime(entry.updatedAt) }}</span>
            <span>{{ fill(historyUi.messageCount, '{count}', String(entry.messageCount)) }}</span>
            <em v-if="entry.sessionId === currentSessionId" class="sh-current">{{ historyUi.currentBadge }}</em>
          </span>
        </div>
        <div class="sh-ops">
          <n-button
            v-if="entry.sessionId !== currentSessionId"
            size="tiny"
            quaternary
            type="primary"
            :data-testid="`${testid}-switch-${entry.sessionId}`"
            @click="$emit('switch', entry.sessionId)"
          >
            {{ historyUi.switchLabel }}
          </n-button>
          <n-popconfirm v-if="entry.sessionId !== currentSessionId" @positive-click="$emit('remove', entry.sessionId)">
            <template #trigger>
              <n-button size="tiny" quaternary type="error" :data-testid="`${testid}-remove-${entry.sessionId}`">{{ historyUi.removeLabel }}</n-button>
            </template>
            {{ historyUi.removeConfirm }}
          </n-popconfirm>
        </div>
      </li>
    </ul>
    <footer v-if="entries.some(entry => entry.sessionId !== currentSessionId)" class="sh-foot">
      <n-popconfirm @positive-click="$emit('clear-all')">
        <template #trigger>
          <n-button size="tiny" quaternary type="error" :data-testid="`${testid}-clear`">{{ historyUi.clearAllLabel }}</n-button>
        </template>
        {{ historyUi.clearAllConfirm }}
      </n-popconfirm>
    </footer>
  </div>
</template>

<script setup lang="ts">
import { C } from '@shared/app-config'
import { replacePlaceholder } from '@shared/text-template'
import type { SessionHistoryEntry } from '../../utils/session-history'

/** 占位符填充（shared 单源 replacePlaceholder 的本面板别名） */
const fill = replacePlaceholder

withDefaults(defineProps<{
  entries: SessionHistoryEntry[]
  currentSessionId: string
  /** data-testid 前缀：两个宿主的测试定位互不串扰 */
  testid?: string
  /** 切换失败原因（store 侧裁决后回填；null=无错误） */
  error?: string | null
}>(), {
  testid: 'session-history',
  error: null,
})

defineEmits<{
  close: []
  switch: [sessionId: string]
  remove: [sessionId: string]
  'clear-all': []
}>()

const historyUi = C().globalAssistant.historyUi

/** 时间列（本地时区，分钟粒度）：非法时间戳原样呈现供排查 */
function formatTime(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}
</script>

<style scoped>
.session-history { display: flex; min-height: 0; flex: 1 1 auto; flex-direction: column; }
.sh-head { display: flex; align-items: center; gap: var(--ink-sp-2); padding: var(--ink-sp-2) var(--ink-sp-3); border-bottom: 1px solid var(--ink-line); }
.sh-heading { flex: 1 1 auto; font-size: var(--ink-fs-sm); color: var(--ink-text); }
.sh-hint { margin: 0; padding: var(--ink-sp-2) var(--ink-sp-3); color: var(--ink-text-disabled); font-size: var(--ink-fs-xs); }
.sh-error { margin: 0; padding: var(--ink-sp-2) var(--ink-sp-3); color: var(--ink-error); font-size: var(--ink-fs-xs); }
.sh-empty { padding: var(--ink-sp-3); color: var(--ink-text-sub); font-size: var(--ink-fs-sm); }
.sh-items { flex: 1 1 auto; min-height: 0; margin: 0; padding: 0; overflow-y: auto; list-style: none; }
.sh-item { display: flex; align-items: flex-start; gap: var(--ink-sp-2); padding: var(--ink-sp-2) var(--ink-sp-3); border-bottom: 1px solid var(--ink-line); }
.sh-main { display: flex; min-width: 0; flex: 1 1 auto; flex-direction: column; gap: 2px; }
.sh-title { overflow: hidden; color: var(--ink-text); font-size: var(--ink-fs-sm); text-overflow: ellipsis; white-space: nowrap; }
.sh-meta { display: flex; flex-wrap: wrap; gap: var(--ink-sp-2); color: var(--ink-text-disabled); font-size: var(--ink-fs-xs); }
.sh-current { color: var(--ink-accent); font-style: normal; }
.sh-ops { display: flex; flex: 0 0 auto; flex-direction: column; gap: 2px; }
.sh-foot { padding: var(--ink-sp-2) var(--ink-sp-3); border-top: 1px solid var(--ink-line); }
</style>
