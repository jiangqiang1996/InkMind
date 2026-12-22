<template>
  <!-- 对齐 DeepSeek Harness MarkdownText：流式期间每次文本增长都立即渲染最新源码，
       不做按字符步长的旧 HTML 扣留（旧实现会把 <48 字的短回复段冻结在首块数个字上）。
       时间线按文本段拆分成独立组件，历史段源码不变时 computed 自动复用，仅当前尾段重解析。 -->
  <span class="markdown-segment" :class="{ compact }" v-html="html"></span>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { renderMarkdown } from '../../utils/markdown'

const props = withDefaults(defineProps<{
  text: string
  /** 紧凑排版：推理正文使用（Harness ReasoningRow compact Markdown 正文） */
  compact?: boolean
}>(), { compact: false })

const html = computed(() => renderMarkdown(props.text))
</script>

<style scoped>
.markdown-segment {
  display: block;
  min-width: 0;
}
.markdown-segment :deep(p) { margin: 0 0 var(--ink-sp-2); }
.markdown-segment :deep(p:last-child) { margin-bottom: 0; }
.markdown-segment :deep(ul),
.markdown-segment :deep(ol) { margin: var(--ink-sp-2) 0; padding-left: var(--ink-sp-5); }
.markdown-segment :deep(li) { margin: var(--ink-sp-0) 0; }
.markdown-segment :deep(pre) {
  margin: var(--ink-sp-2) 0;
  padding: var(--ink-sp-2);
  overflow-x: auto;
  border: 1px solid var(--ink-line-strong);
  border-radius: var(--ink-radius-md);
  background: var(--ink-surface-code);
  font: var(--ink-fs-xs)/1.55 var(--ink-font-mono);
}
.markdown-segment :deep(code) {
  padding: var(--ink-sp-0) var(--ink-sp-1);
  border-radius: var(--ink-radius-xs);
  background: var(--ink-surface-code);
  color: var(--ink-accent);
  font: var(--ink-fs-xs)/1 var(--ink-font-mono);
}
.markdown-segment :deep(pre code) { padding: 0; background: transparent; color: inherit; }
.markdown-segment :deep(blockquote) {
  margin: var(--ink-sp-2) 0;
  padding-left: var(--ink-sp-3);
  border-left: 2px solid var(--ink-line-strong);
  color: var(--ink-text-sub);
}
.markdown-segment :deep(h1),
.markdown-segment :deep(h2),
.markdown-segment :deep(h3),
.markdown-segment :deep(h4),
.markdown-segment :deep(h5),
.markdown-segment :deep(h6) { margin: var(--ink-sp-2) 0 var(--ink-sp-1); line-height: 1.5; }
.markdown-segment :deep(h1) { font-size: var(--ink-fs-xl); }
.markdown-segment :deep(h2) { font-size: var(--ink-fs-lg); }
.markdown-segment :deep(h3) { font-size: var(--ink-fs-base); }
.markdown-segment :deep(h4),
.markdown-segment :deep(h5),
.markdown-segment :deep(h6) { font-size: var(--ink-fs-sm); }
.markdown-segment :deep(a.md-link) { color: var(--ink-accent); text-decoration: underline; }
.markdown-segment :deep(hr) { margin: var(--ink-sp-3) 0; border: 0; border-top: 1px solid var(--ink-line); }
.markdown-segment :deep(.md-table-wrap) { margin: var(--ink-sp-2) 0; overflow-x: auto; }
.markdown-segment :deep(.md-table) { border-collapse: collapse; font-size: var(--ink-fs-sm); }
.markdown-segment :deep(.md-table th),
.markdown-segment :deep(.md-table td) { padding: var(--ink-sp-1) var(--ink-sp-2); border: 1px solid var(--ink-line); }
.markdown-segment :deep(.mermaid-diagram) {
  margin: var(--ink-sp-2) 0;
  padding: var(--ink-sp-2);
  overflow-x: auto;
  border-radius: var(--ink-radius-md);
  background: var(--ink-surface-code);
  text-align: center;
}
.markdown-segment :deep(.mermaid-diagram > pre) { display: none; margin: 0; padding: 0; border: none; background: transparent; }
.markdown-segment :deep(.mermaid-diagram svg) { max-width: 100%; max-height: none; }

/* Harness ReasoningRow：展开的思考正文使用紧凑次级排版（13px/20px） */
.markdown-segment.compact {
  color: var(--ink-text-sub);
  font-size: var(--ink-fs-base);
  line-height: 20px;
}
.markdown-segment.compact :deep(p) { margin: 0 0 var(--ink-sp-1); }
.markdown-segment.compact :deep(ul),
.markdown-segment.compact :deep(ol) { margin: var(--ink-sp-1) 0; padding-left: var(--ink-sp-4); }
.markdown-segment.compact :deep(pre) { margin: var(--ink-sp-1) 0; padding: var(--ink-sp-1) var(--ink-sp-2); font-size: var(--ink-fs-xs); }
.markdown-segment.compact :deep(h1),
.markdown-segment.compact :deep(h2),
.markdown-segment.compact :deep(h3),
.markdown-segment.compact :deep(h4),
.markdown-segment.compact :deep(h5),
.markdown-segment.compact :deep(h6) { margin: var(--ink-sp-1) 0; font-size: var(--ink-fs-base); }
</style>
