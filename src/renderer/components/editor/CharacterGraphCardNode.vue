<template>
  <div
    class="cgraph-card"
    :class="{ 'is-unregistered': !data.node.registered, 'is-selected': selected, 'is-toned': tone !== null }"
    :style="toneStyle"
    :title="tooltip"
  >
    <Handle type="target" :position="Position.Left" />
    <p class="cgraph-card-name">{{ cardNode.card.name }}</p>
    <p v-if="metaLine !== ''" class="cgraph-card-meta">{{ metaLine }}</p>
    <p v-if="digest !== ''" class="cgraph-card-digest">{{ digest }}</p>
    <p v-if="!data.node.registered" class="cgraph-card-foot">
      <span class="cgraph-card-badge">未登记</span>
    </p>
    <Handle type="source" :position="Position.Right" />
  </div>
</template>

<script setup lang="ts">
// 角色关系图画布节点（角色卡）：名称 + 定位/阵营行 + 未登记徽标；悬停给完整档案摘要。
// 不显示关系数量等可由画布直接看出的派生统计（连线条数即关系数量）——节点只留不可推导的信息。
// 数据经 Vue Flow 的 node.data.node 传递（CharacterGraphCardNode 投影记录，响应式引用）。
// 节点色＝阵营色（颜色即数据）：faction 哈希到分类色相，无 faction 回退 role，未登记保持中性。
import { computed } from 'vue'
import { Handle, Position } from '@vue-flow/core'
import { bodyDigestOf } from '@shared/character-card-format'
import { categoricalHueOf, categoricalVar } from '../../utils/categorical-color'
import type { CharacterGraphCardNode } from '@shared/types/character-graph'

const props = defineProps<{
  id: string
  data: { node: CharacterGraphCardNode }
  selected?: boolean
}>()

/** 取色关键词：阵营优先（同阵营同色），其次角色定位；两者皆空（未登记）不着色 */
const toneKeyword = computed(() => props.data.node.card.faction.trim() || props.data.node.card.role.trim())
const tone = computed(() => (toneKeyword.value ? categoricalHueOf(toneKeyword.value) : null))
const toneStyle = computed(() => tone.value
  ? { '--cgraph-hue': categoricalVar(tone.value, 'fg'), '--cgraph-hue-soft': categoricalVar(tone.value, 'soft') }
  : {})

const cardNode = computed(() => props.data.node)
const metaLine = computed(() => {
  const parts = [cardNode.value.card.role, cardNode.value.card.faction].filter(part => part !== '')
  return parts.join(' · ')
})
const digest = computed(() => bodyDigestOf(cardNode.value.body))
const tooltip = computed(() => {
  const lines = [cardNode.value.card.name]
  if (metaLine.value !== '') lines.push(metaLine.value)
  if (cardNode.value.card.aliases.length > 0) lines.push(`别名：${cardNode.value.card.aliases.join('、')}`)
  if (cardNode.value.card.tags.length > 0) lines.push(`标签：${cardNode.value.card.tags.join('、')}`)
  if (digest.value !== '') lines.push(digest.value)
  if (!cardNode.value.registered) lines.push('未登记：双击画布右键「登记此卡」写入元数据块')
  return lines.join('\n')
})
</script>

<style scoped>
/* 节点色 = 阵营色（颜色即数据）：faction 有值时按阵营名哈希取分类色相（同阵营恒同色），
   无阵营回退角色名，仍未登记则保持中性。色相经内联 --cgraph-hue / --cgraph-hue-soft 注入。 */
.cgraph-card {
  position: relative;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 2px;
  min-width: 110px;
  max-width: 200px;
  padding: var(--ink-sp-2) var(--ink-sp-3);
  border: 1px solid var(--ink-border);
  border-left: 3px solid var(--cgraph-hue, var(--ink-border));
  border-radius: var(--ink-radius-md);
  background: var(--ink-panel);
  box-shadow: var(--ink-shadow-sm);
  text-align: center;
}
.cgraph-card.is-toned { background: var(--cgraph-hue-soft, var(--ink-panel)); }
.cgraph-card.is-selected { border-color: var(--ink-accent); box-shadow: 0 0 0 3px var(--ink-accent-soft); }
.cgraph-card.is-unregistered { border-style: dashed; border-color: var(--ink-warning); }
.cgraph-card-name { margin: 0; font-size: var(--ink-fs-base); font-weight: 600; color: var(--ink-text); overflow-wrap: anywhere; }
.cgraph-card.is-toned .cgraph-card-name { color: var(--cgraph-hue, var(--ink-text)); }
.cgraph-card-meta { margin: 0; font-size: var(--ink-fs-xs); color: var(--ink-text-sub); overflow-wrap: anywhere; }
.cgraph-card-digest { margin: 0; max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: var(--ink-fs-micro); color: var(--ink-text-disabled); }
.cgraph-card-foot { display: flex; align-items: center; gap: var(--ink-sp-1); margin: 0; min-height: 14px; }
.cgraph-card-badge { font-size: var(--ink-fs-micro); color: var(--ink-warning); }
.cgraph-card :deep(.vue-flow__handle) {
  width: 10px;
  height: 10px;
  background: var(--ink-panel);
  border: 1px solid var(--ink-text-sub);
  opacity: 1;
}
</style>
