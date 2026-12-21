<template>
  <!-- 过程组（对齐 DeepSeek Harness ui-chat ChatGroupSeat.tsx / ChatGroupSeat.module.css）：
       24px 组头 = [类别图标→悬停/聚焦变箭头，展开为向上箭头] + 组标题（运行中扫光）；
       组正文初始收起，展开限高 min(400px, 50vh) 内部滚动，上下 24px 渐隐；成员间距 4px。 -->
  <div class="process-group" :data-chat-group-key="group.key">
    <button
      type="button"
      class="process-group-header"
      :data-process-activity="activity"
      :aria-expanded="expanded"
      :aria-controls="bodyId"
      @click="toggle"
    >
      <span class="process-group-leading" aria-hidden="true">
        <component :is="iconComponent" class="activity-icon" :size="14" />
        <ChevronDown v-if="!expanded" class="chevron-icon" :size="14" />
        <ChevronUp v-else class="chevron-icon" :size="14" />
      </span>
      <span class="process-group-label" :class="{ 'text-shimmer': !group.closed }">{{ title }}</span>
    </button>
    <div
      :id="bodyId"
      ref="bodyRef"
      class="process-group-body"
      :hidden="!expanded"
      :class="{ 'fade-top': canScrollUp, 'fade-bottom': canScrollDown }"
      data-step-process-body
      @scroll.passive="onScroll"
    >
      <div class="process-group-content">
        <div
          v-for="member in group.members"
          :key="member.key"
          class="process-group-member"
          :data-chat-flow-kind="member.kind"
        >
          <ThinkCard v-if="member.kind === 'reasoning'" :reasoning="member.item.reasoning" />
          <template v-else-if="member.kind === 'tool'">
            <ToolCallCard :tool="member.item.tool" />
            <ImageResultCard
              v-if="member.item.tool.tool === imageResultTool && member.item.tool.success !== false"
              :tool="member.item.tool"
            />
          </template>
          <SubAgentCard v-else :sub="member.item.sub" @enter="emit('enter-sub-session', member.item.sub)" />
        </div>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, ref, useId, watch, type Component } from 'vue'
import {
  Bulb, ChevronDown, ChevronUp, Code, Edit, FileText, Help, Link, ListCheck,
  Photo, Search, Terminal2, Tool, Users, World, Writing,
} from '@vicons/tabler'
import ThinkCard from './ThinkCard.vue'
import ToolCallCard from './ToolCallCard.vue'
import ImageResultCard from './ImageResultCard.vue'
import SubAgentCard from './SubAgentCard.vue'
import {
  processGroupActivity,
  processGroupTitle,
  type ProcessActivity,
  type ProcessGroupData,
} from '../../../utils/chat-process'
import { C } from '@shared/app-config'
import type { SubSessionCard } from '@shared/types'

const props = defineProps<{ group: ProcessGroupData }>()
const emit = defineEmits<{ 'enter-sub-session': [sub: SubSessionCard] }>()

const imageResultTool = C().agents.imageResultTool

/** 类别图标（对应 Harness ChatGroupSeat PROCESS_ICONS；thinking 用思考图标）。 */
const ACTIVITY_ICONS: Readonly<Record<ProcessActivity | 'thinking', Component>> = {
  thinking: Bulb,
  read: FileText,
  readImage: Photo,
  search: Search,
  write: Writing,
  edit: Edit,
  commands: Terminal2,
  code: Code,
  webSearch: World,
  webFetch: Link,
  subagents: Users,
  plan: ListCheck,
  questions: Help,
  tools: Tool,
}

const bodyId = `process-group-body-${useId()}`

const expanded = ref(false)
const bodyRef = ref<HTMLElement>()
const canScrollUp = ref(false)
const canScrollDown = ref(false)
/** 展开的未结束组跟随底部增长（滚离底部暂停，滚回底部恢复）；已结束组从顶部开始不跟随。 */
const follow = ref(false)

const activity = computed(() => processGroupActivity(props.group.summary, props.group.closed))
const iconComponent = computed(() => ACTIVITY_ICONS[activity.value])
const title = computed(() => processGroupTitle(props.group.summary, props.group.closed, true))

/** 内容增长签名：驱动展开组的滚动跟随与渐隐边缘刷新。 */
const contentSignature = computed(() => props.group.members.map(member => {
  if (member.kind === 'reasoning') return `r:${member.item.reasoning.content.length}:${member.item.reasoning.loading ? 1 : 0}`
  if (member.kind === 'tool') {
    const tool = member.item.tool
    return `t:${tool.id}:${tool.loading ? 1 : 0}:${tool.paramsSummary?.length ?? 0}:${tool.resultSummary?.length ?? 0}`
  }
  const sub = member.item.sub
  return `s:${sub.subTaskId}:${sub.status}:${sub.text.length}:${sub.timeline?.length ?? 0}:${sub.toolEvents?.length ?? 0}`
}).join('|'))

function updateEdges(): void {
  const el = bodyRef.value
  if (!el) return
  canScrollUp.value = el.scrollTop > 1
  canScrollDown.value = el.scrollHeight - el.scrollTop - el.clientHeight > 1
}

function scrollToBottom(): void {
  const el = bodyRef.value
  if (!el) return
  el.scrollTop = el.scrollHeight
  updateEdges()
}

function onScroll(): void {
  const el = bodyRef.value
  if (!el) return
  // 已展开的未结束组仅在滚动位置处于底部时跟随增长；已结束组保持读者位置
  if (!props.group.closed) {
    follow.value = el.scrollHeight - el.scrollTop - el.clientHeight <= 1
  }
  updateEdges()
}

function toggle(): void {
  if (expanded.value) {
    expanded.value = false
    return
  }
  expanded.value = true
  // Harness：手动展开未关闭组时定位到底部并跟随；已关闭组从顶部开始且不启用跟随
  follow.value = !props.group.closed
  void nextTick(() => {
    if (!expanded.value) return
    if (props.group.closed) {
      if (bodyRef.value) bodyRef.value.scrollTop = 0
      updateEdges()
    } else {
      scrollToBottom()
    }
  })
}

watch(contentSignature, async () => {
  if (!expanded.value) return
  await nextTick()
  if (!expanded.value) return
  if (follow.value && !props.group.closed) scrollToBottom()
  else updateEdges()
})

watch(() => props.group.closed, closed => {
  if (closed) follow.value = false
})
</script>

<style scoped>
.process-group { min-width: 0; }
.process-group-header {
  display: flex;
  align-items: center;
  gap: 6px;
  width: 100%;
  max-width: 100%;
  height: 24px;
  padding: 0;
  border: 0;
  background: none;
  color: var(--ink-text-sub);
  font: inherit;
  font-size: var(--ink-fs-base);
  line-height: 24px;
  text-align: left;
  cursor: pointer;
  transition: color 100ms ease;
}
.process-group-header:hover { color: var(--ink-text); }
.process-group-header:focus-visible { outline: 2px solid var(--ink-accent); outline-offset: -2px; }
.process-group-header[aria-expanded='true'] { padding-bottom: 8px; height: auto; min-height: 24px; align-items: flex-start; }
.process-group-leading {
  position: relative;
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 16px;
  height: 16px;
  margin-top: 4px;
  color: inherit;
}
.process-group-header:not([aria-expanded='true']) .process-group-leading { margin-top: 0; }
.activity-icon,
.chevron-icon {
  position: absolute;
  inset: 0;
  margin: auto;
  transition: opacity 100ms ease;
}
.activity-icon { opacity: 1; }
.chevron-icon { opacity: 0; }
.process-group-header:hover .activity-icon,
.process-group-header:focus-visible .activity-icon { opacity: 0; }
.process-group-header:hover .chevron-icon,
.process-group-header:focus-visible .chevron-icon { opacity: 1; }
.process-group-header[aria-expanded='true'] .activity-icon { opacity: 0; }
.process-group-header[aria-expanded='true'] .chevron-icon { opacity: 1; }
.process-group-label {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.process-group-body {
  /* Harness：展开正文限高 min(400px, 50vh)，内部滚动吸收长过程 */
  max-height: min(400px, 50vh);
  overflow-y: auto;
  overscroll-behavior-y: auto;
  scrollbar-gutter: stable;
}
.process-group-body[hidden] { display: none; }
.fade-top { mask-image: linear-gradient(to bottom, transparent 0, var(--ink-text) 24px, var(--ink-text) 100%); }
.fade-bottom { mask-image: linear-gradient(to bottom, var(--ink-text) 0, var(--ink-text) calc(100% - 24px), transparent 100%); }
.fade-top.fade-bottom {
  mask-image: linear-gradient(to bottom, transparent 0, var(--ink-text) 24px, var(--ink-text) calc(100% - 24px), transparent 100%);
}
.process-group-content { display: flex; flex-direction: column; }
.process-group-member { flex-shrink: 0; min-width: 0; }
.process-group-member + .process-group-member { margin-top: 4px; }
@media (prefers-reduced-motion: reduce) {
  .process-group-header, .activity-icon, .chevron-icon { transition: none; }
}
</style>
