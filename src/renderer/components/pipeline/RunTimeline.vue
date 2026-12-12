<script setup lang="ts">
// 运行时间线（按作用域 → 循环项 → 单元三层分组）
//
// 分组口径来自单元键的区块路径：作用域 = 循环区块 id 序列，项 = 循环项标签。
// 逐章流水线的运行因此天然呈现「写章 → 第一卷/0001-开端 → 正文 / 语言质感重写 / …」的层级，
// 面板不需要作者理解「阶段」这个旧概念。

import { computed } from 'vue'
import { NCollapse, NCollapseItem, NEmpty, NProgress, NTag, NTimeline, NTimelineItem } from 'naive-ui'
import type { PipelineRun, PipelineUnitResult } from '@shared/types/pipeline'
import { C } from '@shared/app-config'
import { pipelineUnitMeta, timelineType } from '../../utils/pipeline-meta'

const props = defineProps<{
  run: PipelineRun
  agentLabel: (agentId: string) => string
}>()

const emit = defineEmits<{ openUnit: [unitKey: string] }>()

const ui = C().pipeline.ui
const unitMeta = pipelineUnitMeta

interface UnitGroup {
  /** 分组键（作用域 + 项标签） */
  key: string
  /** 分组标题：作用域名 + 项标签 */
  title: string
  /** 作用域名（无循环时即顶层作用域名） */
  scope: string
  item: string
  units: PipelineUnitResult[]
}

/** 单元 → 分组：作用域取区块路径末段（task 自身名归为「顶层」），项取循环项标签 */
const groups = computed<UnitGroup[]>(() => {
  const byKey = new Map<string, UnitGroup>()
  for (const unit of Object.values(props.run.units)) {
    const scope = unit.blockPath.length > 1 ? unit.blockPath[unit.blockPath.length - 2] : ui.scopeUnit
    const item = unit.itemLabel ?? ui.scopeItem
    const key = `${scope}::${item}`
    let group = byKey.get(key)
    if (!group) {
      group = { key, title: `${scope}｜${item}`, scope, item, units: [] }
      byKey.set(key, group)
    }
    group.units.push(unit)
  }
  return [...byKey.values()]
})

/** 分组状态（组内全达成 → completed；部分达成 → partial 观感由各单元标签承担） */
function groupRatio(group: UnitGroup): { done: number; total: number } {
  const total = group.units.length
  const done = group.units.filter(unit => unit.status === 'completed' || unit.status === 'satisfied').length
  return { done, total }
}

/** 运行是否仍在进行（时间线上 running 的单元用脉冲强调） */
const live = computed(() => props.run.status === 'running' || props.run.status === 'pending')

/** 尝试次数留痕：首轮不渲染，重试/修复过才显示 */
function attemptNote(unit: PipelineUnitResult): string {
  const attempts = unit.attempts ?? []
  if (attempts.length <= 1) return ''
  const repairs = attempts.filter(attempt => attempt.kind === 'repair').length
  const infra = attempts.filter(attempt => attempt.kind === 'infra').length
  const parts: string[] = []
  if (infra > 0) parts.push(`基础设施重试 ${infra} 次`)
  if (repairs > 0) parts.push(`修复 ${repairs} 回合`)
  return parts.join(' · ')
}
</script>

<template>
  <div class="run-timeline">
    <n-empty v-if="!groups.length" description="该运行没有单元记录" />
    <n-collapse v-else>
      <n-collapse-item v-for="group in groups" :key="group.key" :title="group.title" :name="group.key">
        <template #header-extra>
          <span class="run-timeline-group-count">{{ groupRatio(group).done }}/{{ groupRatio(group).total }}</span>
        </template>
        <n-progress
          type="line"
          :percentage="groupRatio(group).total > 0 ? Math.round(groupRatio(group).done / groupRatio(group).total * 100) : 0"
          :height="4"
          :show-indicator="false"
        />
        <n-timeline class="run-timeline-inner">
          <n-timeline-item
            v-for="unit in group.units"
            :key="unit.key"
            :type="timelineType(unit.status)"
          >
            <div class="run-unit" :class="{ running: live && unit.status === 'running' }">
              <n-tag :type="unitMeta(unit.status).type" size="tiny" round>{{ unitMeta(unit.status).label }}</n-tag>
              <button type="button" class="run-unit-label" @click="emit('openUnit', unit.key)">
                {{ unit.label }}
              </button>
              <span class="run-unit-agent">{{ unit.agentId ? agentLabel(unit.agentId) : '' }}</span>
              <span v-if="attemptNote(unit)" class="run-unit-meta">{{ attemptNote(unit) }}</span>
              <n-tag v-if="unit.warnings?.length" size="tiny" round>{{ unit.warnings.length }} 条警告</n-tag>
              <span v-if="unit.error" class="run-unit-error">{{ unit.error }}</span>
              <span v-else-if="unit.output" class="run-unit-output">{{ unit.output }}</span>
            </div>
          </n-timeline-item>
        </n-timeline>
      </n-collapse-item>
    </n-collapse>
  </div>
</template>

<style scoped>
.run-timeline { display: grid; gap: var(--ink-sp-2); min-width: 0; }
.run-timeline-group-count { color: var(--ink-text-disabled); font-size: var(--ink-fs-xs); font-variant-numeric: tabular-nums; }
.run-timeline-inner { margin-top: var(--ink-sp-2); padding-left: var(--ink-sp-1); }
.run-unit {
  display: flex;
  align-items: center;
  gap: var(--ink-sp-2);
  flex-wrap: wrap;
  min-width: 0;
}
.run-unit.running { border-radius: var(--ink-radius-sm); animation: run-unit-pulse 1.8s ease-in-out infinite; }
@keyframes run-unit-pulse {
  0%, 100% { background: transparent; }
  50% { background: var(--ink-accent-soft); }
}
@media (prefers-reduced-motion: reduce) {
  .run-unit.running { animation: none; background: var(--ink-accent-soft); }
}
.run-unit-label {
  padding: 0; border: none; background: none; color: var(--ink-text);
  font: inherit; cursor: pointer; text-align: left;
}
.run-unit-label:hover { color: var(--ink-accent); text-decoration: underline; }
.run-unit-agent, .run-unit-meta { color: var(--ink-text-disabled); font-size: var(--ink-fs-xs); }
.run-unit-error {
  flex: 1 1 100%; margin: 0; padding: var(--ink-sp-2); border-radius: var(--ink-radius-sm);
  background: var(--ink-surface-error); color: var(--ink-error); font-size: var(--ink-fs-xs);
  white-space: pre-wrap; word-break: break-word;
}
.run-unit-output {
  flex: 1 1 100%; margin: 0; padding: var(--ink-sp-2); border-radius: var(--ink-radius-sm);
  background: var(--ink-panel-sub); color: var(--ink-text-sub); font-size: var(--ink-fs-xs);
  line-height: 1.5; white-space: pre-wrap; word-break: break-word;
  max-height: 8em; overflow: auto;
}
</style>