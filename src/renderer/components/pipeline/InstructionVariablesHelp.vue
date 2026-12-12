<script setup lang="ts">
// 可用变量一行提示（目标与产出路径里的占位符；完整表在 title 悬浮里）
//
// 单一实现：区块编辑器与运行弹窗共用；占位符清单真源 constants.pipeline.instructionVariables，
// 新增/改占位符只改常量一处，两处说明同步更新。长表折叠已删除：常态只占一行。
import { computed } from 'vue'
import { C } from '@shared/app-config'

const ui = C().pipeline.ui
const items = C().pipeline.instructionVariables.items

/** 一行提示：变量语法并列（点开悬浮看每个变量的含义与适用范围） */
const syntaxLine = computed(() => items.map(item => item.syntax).join('、'))
/** 悬浮完整表：每行「语法 含义（适用范围）」 */
const fullTable = computed(() => items
  .map(item => `${item.syntax}：${item.meaning}（${item.available}）`)
  .join('\n'))
const tipTitle = computed(() => `${ui.variablesHint}\n\n${fullTable.value}`)
</script>

<template>
  <p class="instruction-variables-tip" :title="tipTitle">
    <span class="instruction-variables-title">{{ ui.variablesTitle }}：</span>{{ syntaxLine }}
  </p>
</template>

<style scoped>
.instruction-variables-tip {
  margin: 0;
  overflow: hidden;
  color: var(--ink-text-disabled);
  font-size: var(--ink-fs-xs);
  line-height: 1.5;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.instruction-variables-title { margin-right: var(--ink-sp-1); color: var(--ink-text-sub); font-weight: 700; }
</style>
