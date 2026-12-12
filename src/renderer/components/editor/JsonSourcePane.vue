<template>
  <div class="json-source-pane">
    <div v-if="errorList.length > 0" class="json-source-notice" role="alert">
      <p v-for="(item, index) in errorList" :key="index">{{ item }}</p>
    </div>
    <Codemirror
      v-model="draft"
      :extensions="extensions"
      :tab-size="2"
      :indent-with-tab="true"
      :autofocus="false"
      class="json-source-editor"
      :aria-label="label"
    />
    <div class="json-source-foot">
      <slot name="actions" />
      <span v-if="hint" class="json-source-hint">{{ hint }}</span>
      <span class="json-source-note">源码即磁盘实际存储格式；保存前必须有合法 JSON</span>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { basicSetup } from 'codemirror'
import { json } from '@codemirror/lang-json'
import { EditorView } from '@codemirror/view'
import { Codemirror } from 'vue-codemirror'
import { useTheme } from '../../composables/useTheme'

const props = defineProps<{
  modelValue: string
  /** 校验错误清单（空数组表示当前源码合法） */
  errors?: string[]
  label: string
  hint?: string
}>()

const emit = defineEmits<{ 'update:modelValue': [value: string] }>()

const errorList = computed(() => props.errors ?? [])

const draft = ref(props.modelValue)
watch(() => props.modelValue, value => {
  if (value !== draft.value) draft.value = value
})
watch(draft, value => {
  if (value !== props.modelValue) emit('update:modelValue', value)
})

const { theme } = useTheme()
const extensions = computed(() => [
  basicSetup,
  json(),
  EditorView.lineWrapping,
  EditorView.darkTheme.of(theme.value === 'dark'),
])
</script>

<style scoped>
.json-source-pane {
  display: flex;
  flex: 1 1 auto;
  min-width: 0;
  min-height: 0;
  flex-direction: column;
  overflow: hidden;
}
.json-source-notice {
  flex-shrink: 0;
  padding: var(--ink-sp-2) var(--ink-sp-3);
  border-bottom: 1px solid var(--ink-error);
  background: var(--ink-surface-error);
  color: var(--ink-error);
  font-size: var(--ink-fs-sm);
  line-height: 1.6;
  max-height: 30%;
  overflow-y: auto;
}
.json-source-notice p { margin: 0; }
/* vue-codemirror 根节点带内联 style="display:contents"：不夺回盒模型，本类的 flex/尺寸全部失效，
   .cm-editor 会按内容撑高、超出部分被 .json-source-pane 的 overflow:hidden 裁掉——源码一长就既看不到
   底栏也没有滚动条。display 须 !important 压过内联样式，高度约束再交给 .cm-editor（与 EditorCanvas 同款）。 */
.json-source-editor {
  display: block !important;
  flex: 1 1 auto;
  min-width: 0;
  min-height: 0;
}
.json-source-editor :deep(.cm-editor) {
  height: 100%;
  min-height: 0;
  outline: none;
}
.json-source-editor :deep(.cm-scroller) {
  overflow: auto;
}
.json-source-foot {
  display: flex;
  align-items: center;
  gap: var(--ink-sp-2);
  flex-shrink: 0;
  padding: var(--ink-sp-1) var(--ink-sp-3);
  border-top: 1px solid var(--ink-line);
  background: var(--ink-panel);
}
.json-source-hint { margin-inline-start: auto; font-size: var(--ink-fs-xs); color: var(--ink-text-sub); }
.json-source-note { font-size: var(--ink-fs-xs); color: var(--ink-text-disabled); }
</style>
