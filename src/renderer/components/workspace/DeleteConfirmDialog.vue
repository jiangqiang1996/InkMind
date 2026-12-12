<template>
  <n-modal
    v-model:show="dialogVisible"
    preset="card"
    :title="DIALOG.title"
    :aria-label="DIALOG.title"
    class="ink-modal-sm"
    :mask-closable="false"
    :closable="!submitting"
    :close-on-esc="!submitting"
  >
    <!-- displayedNovels 为空时不渲染内容区（对话框已开但目标被清空：避免展示空书名号与空清单） -->
    <div v-if="displayedNovels.length > 0" class="delete-confirm-content">
      <n-icon class="delete-confirm-icon" :size="48"><AlertTriangle /></n-icon>
      <p class="delete-confirm-text">{{ summaryText }}</p>
      <!-- 待删清单：批量删除时逐本列出（同名书按完整目录路径区分，随机 ID 目录名全局唯一） -->
      <div v-if="isBatch" class="delete-confirm-list-block">
        <p class="delete-confirm-list-label">{{ DIALOG.targetsLabel }}</p>
        <ul class="delete-confirm-list" :style="{ maxHeight: `${DIALOG.namesMaxHeightPx}px` }">
          <li
            v-for="novel in displayedNovels"
            :key="novel.id"
            class="delete-confirm-list-item"
            :aria-label="fill(fill(DIALOG.targetAria, '{name}', novel.name), '{path}', novel.path)"
          >
            <span class="delete-confirm-list-name">《{{ novel.name }}》</span>
            <span v-if="novel.path" class="delete-confirm-list-path">{{ novel.path }}</span>
          </li>
        </ul>
      </div>
      <!-- 单本删除的同名书区分面：完整目录路径（随机 ID 目录名全局唯一），杜绝删错同名书 -->
      <p v-else-if="displayedNovels[0]?.path" class="delete-confirm-path">{{ displayedNovels[0].path }}</p>
      <div class="delete-files-field">
        <n-checkbox v-model:checked="deleteFiles" :disabled="submitting" :class="{ 'delete-files-warn': deleteFiles }">
          {{ DIALOG.deleteFilesLabel }}
        </n-checkbox>
        <p class="delete-files-hint">{{ deleteFiles ? DIALOG.deleteFilesHintDelete : DIALOG.deleteFilesHintKeep }}</p>
      </div>
      <n-alert
        v-if="error"
        :title="error"
        type="error"
        :closable="false"
        show-icon
      />
      <!-- 提交期对话框锁定（closable/ESC 均禁用，防误关丢状态），必须给可见进度反馈，
           否则 IPC 耗时长时用户会误判为卡死；样式与 EditorLayout replace-overlay 口径一致 -->
      <p v-if="submitting" class="delete-submitting-status" role="status" aria-live="polite">
        <n-spin size="small" />
        <span>{{ DIALOG.submittingLabel }}</span>
      </p>
    </div>
    <template #footer>
      <span class="dialog-footer">
        <n-button :disabled="submitting" @click="handleCancel">{{ DIALOG.cancelLabel }}</n-button>
        <n-button
          type="error"
          :loading="submitting"
          :disabled="submitting"
          @click="handleConfirm"
        >
          {{ DIALOG.confirmLabel }}
        </n-button>
      </span>
    </template>
  </n-modal>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { AlertTriangle } from '@vicons/tabler'
import { C } from '@shared/app-config'
import { replacePlaceholder } from '@shared/text-template'
import type { NovelItem } from '@shared/types'

/** 占位符填充（shared 单源 replacePlaceholder 的本面板别名） */
const fill = replacePlaceholder

export interface DeleteNovelFormData {
  /** 待删除小说 ID 列表（单本删除即长度为 1） */
  novelIds: string[]
  deleteFiles: boolean
}

interface Props {
  visible: boolean
  /** 待删除小说（单本与批量共用同一对话框） */
  novels: readonly NovelItem[]
  submitting?: boolean
  error?: string
}

const props = defineProps<Props>()

const emit = defineEmits<{
  confirm: [data: DeleteNovelFormData]
  cancel: []
  'update:visible': [value: boolean]
}>()

/** 对话框文案（真源 defaults/constants.json novelListUi.deleteDialog） */
const DIALOG = C().novelListUi.deleteDialog

// props.visible 是唯一真源；setter 是用户关闭路径（取消按钮/ESC/X）的统一出口：
// 置 false 时一并 emit cancel，保证父级 store 归位逻辑在所有关闭路径执行且仅执行一次。
// 父级主动关闭（确认成功后 hideDeleteDialog）走 prop 变化、不触发 setter，不会误发 cancel
const dialogVisible = computed({
  get: () => props.visible,
  set: (value: boolean) => {
    emit('update:visible', value)
    if (!value) emit('cancel')
  },
})
const deleteFiles = ref(false)
// 内容区快照：删除成功后宿主立即置 novels=[]，若不快照则离场动画期间内容区塌空；
// 打开时同步 props.novels，关闭动画期间保持最后内容不动
const displayedNovels = ref<NovelItem[]>([])
const isBatch = computed(() => displayedNovels.value.length > 1)
const summaryText = computed(() => isBatch.value
  ? fill(DIALOG.multipleText, '{count}', String(displayedNovels.value.length))
  : fill(DIALOG.singleText, '{name}', displayedNovels.value[0]?.name ?? ''))
watch(
  () => props.visible,
  (visible) => {
    if (visible) {
      deleteFiles.value = false
      displayedNovels.value = [...props.novels]
    }
  },
)

const handleConfirm = () => {
  // 提交期重入守卫：naive Button 的 :disabled/:loading 已在组件层拦截点击（loading 态 handleClick 直接返回，
  // 与 WorkspacePanel.vue 注释同口径），此处为源头兜底，双击不会触发第二次 confirm
  if (props.submitting) return
  // 内容区已有 v-if 守卫；此处保留类型兜底，无待删目标时不发 confirm
  if (displayedNovels.value.length === 0) return
  emit('confirm', {
    novelIds: displayedNovels.value.map(novel => novel.id),
    deleteFiles: deleteFiles.value
  })
}

const handleCancel = () => {
  dialogVisible.value = false
}
</script>

<style scoped>
.delete-confirm-content {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: var(--ink-sp-3);
  padding: var(--ink-sp-4) 0;
}
.delete-confirm-icon {
  color: var(--ink-warning);
}
.delete-confirm-text {
  font-size: var(--ink-fs-lg);
  color: var(--ink-text);
  text-align: center;
  line-height: 1.6;
  margin: 0;
}
.dialog-footer {
  display: flex;
  justify-content: flex-end;
  gap: var(--ink-sp-2);
}
.delete-confirm-path {
  margin: calc(-1 * var(--ink-sp-2)) 0 0;
  color: var(--ink-text-sub);
  font-size: var(--ink-fs-sm);
  font-family: var(--ink-font-mono);
  text-align: center;
  word-break: break-all;
}
/* 批量待删清单：有界滚动区（批量几十本时对话框不被撑出视口），书名与目录路径两行成对 */
.delete-confirm-list-block {
  align-self: stretch;
  display: flex;
  flex-direction: column;
  gap: var(--ink-sp-1);
}
.delete-confirm-list-label {
  margin: 0;
  color: var(--ink-text-sub);
  font-size: var(--ink-fs-sm);
}
.delete-confirm-list {
  list-style: none;
  margin: 0;
  padding: var(--ink-sp-2);
  overflow-y: auto;
  overscroll-behavior: contain;
  display: flex;
  flex-direction: column;
  gap: var(--ink-sp-2);
  border: 1px solid var(--ink-border);
  border-radius: var(--ink-radius-sm);
  background: var(--ink-bg-sub);
}
.delete-confirm-list-item {
  display: flex;
  flex-direction: column;
  min-width: 0;
}
.delete-confirm-list-name {
  color: var(--ink-text);
  font-size: var(--ink-fs-base);
}
.delete-confirm-list-path {
  color: var(--ink-text-sub);
  font-size: var(--ink-fs-sm);
  font-family: var(--ink-font-mono);
  word-break: break-all;
}
.delete-files-field { display: flex; flex-direction: column; gap: var(--ink-sp-1); align-self: stretch; }
.delete-files-hint { margin: 0; color: var(--ink-text-sub); font-size: var(--ink-fs-sm); }
.delete-files-warn :deep(.n-checkbox__label) { color: var(--ink-error); }
.delete-submitting-status { display: flex; align-items: center; gap: var(--ink-sp-2); margin: 0; color: var(--ink-text-sub); font-size: var(--ink-fs-base); }
</style>