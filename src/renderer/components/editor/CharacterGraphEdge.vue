<template>
  <BaseEdge
    :id="id"
    :path="path"
    :marker-start="markerStart"
    :marker-end="markerEnd"
    :interaction-width="interactionWidth"
  />
  <line
    v-if="leader"
    :x1="labelX"
    :y1="labelY"
    :x2="textX"
    :y2="textY"
    class="cgraph-label-leader"
  />
  <EdgeText
    v-if="label !== undefined && label !== ''"
    :x="textX"
    :y="textY"
    :label="label"
    :label-style="labelStyle"
    :label-show-bg="labelShowBg"
    :label-bg-style="labelBgStyle"
    :label-bg-padding="labelBgPadding"
    :label-bg-border-radius="labelBgBorderRadius"
  />
</template>

<script setup lang="ts">
// 角色关系图自定义边：走线与默认 smoothstep 完全一致，只把标签从路径中点挪到避让布局
// 算出的位置（data.labelOffset）；偏移较大时画一条虚线牵引到真实中点，保证「标签归哪条边」
// 仍然一眼可读。标签仍用官方 EdgeText 渲染——外部样式与既有 e2e 的 .vue-flow__edge-text
// 契约保持不变。
import { computed } from 'vue'
import { BaseEdge, EdgeText, getSmoothStepPath, type EdgeProps } from '@vue-flow/core'

interface LabelPosition {
  x: number
  y: number
  leader: boolean
}

const props = defineProps<EdgeProps & { data: { labelPosition?: LabelPosition } }>()

const geometry = computed(() => getSmoothStepPath({
  sourceX: props.sourceX,
  sourceY: props.sourceY,
  sourcePosition: props.sourcePosition,
  targetX: props.targetX,
  targetY: props.targetY,
  targetPosition: props.targetPosition,
  borderRadius: 12,
}))
const path = computed(() => geometry.value[0])
const labelX = computed(() => geometry.value[1])
const labelY = computed(() => geometry.value[2])
const position = computed<LabelPosition | null>(() => props.data?.labelPosition ?? null)
const textX = computed(() => position.value?.x ?? labelX.value)
const textY = computed(() => position.value?.y ?? labelY.value)
const leader = computed(() => position.value?.leader === true)
</script>
