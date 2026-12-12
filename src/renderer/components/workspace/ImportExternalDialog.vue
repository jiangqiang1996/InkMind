<template>
  <!-- 导入外部小说弹窗：列表页头部按钮唯一唤起入口；选稿 + 确定后主进程登记来源授权，
     再把「请导入小说到当前软件，原稿：<路径>」送进全局助手发起一轮对话，导入由模型在该轮内完成。
     手动在全局助手只写路径不会登记授权（import_novel 会被宿主拒绝）；必须先经本弹窗或 CLI 登记。 -->
  <n-modal
    :show="show"
    preset="card"
    :title="ui.title"
    :bordered="false"
    :mask-closable="!sending"
    :closable="!sending"
    :close-on-esc="!sending"
    class="import-dialog"
    data-testid="import-dialog"
    @update:show="emit('update:show', $event)"
  >
    <div class="import-dialog-body">
      <div v-if="sources.length" class="import-dialog-sources" data-testid="import-dialog-source-list">
        <n-tag
          v-for="source in sources"
          :key="source"
          size="small"
          closable
          :title="source"
          @close="removeSource(source)"
        >
          {{ baseName(source) }}
        </n-tag>
      </div>
      <p v-if="skippedSummary" class="import-dialog-skipped" role="note" data-testid="import-dialog-skipped">
        {{ skippedSummary }}
      </p>
      <p v-if="submitError" class="import-dialog-error" role="alert">
        {{ submitError }}
      </p>
    </div>
    <template #footer>
      <div class="import-dialog-actions">
        <n-button size="small" :disabled="sending" data-testid="import-dialog-pick-files-btn" @click="pick('files')">
          {{ ui.pickFilesLabel }}
        </n-button>
        <n-button size="small" :disabled="sending" data-testid="import-dialog-pick-dirs-btn" @click="pick('directories')">
          {{ ui.pickDirsLabel }}
        </n-button>
        <n-button size="small" :disabled="sending" data-testid="import-dialog-cancel-btn" @click="emit('update:show', false)">
          {{ ui.cancelLabel }}
        </n-button>
        <n-button size="small" type="primary" :loading="sending" data-testid="import-dialog-submit-btn" @click="submit">
          {{ ui.sendLabel }}
        </n-button>
      </div>
    </template>
  </n-modal>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { C } from '@shared/app-config'
import { replacePlaceholder } from '@shared/text-template'
import { useGlobalAssistantStore } from '../../stores/globalAssistant'
import { discreteMessage } from '../../composables/discrete'
import { describeThrown } from '../../utils/errors'
import { baseName } from '../../utils/editor-paths'

const props = defineProps<{ show: boolean }>()
const emit = defineEmits<{ (event: 'update:show', value: boolean): void }>()

const store = useGlobalAssistantStore()
const ui = C().novelImport.importDialog
const skipReasons = C().novelImport.skipReasons

// 弹窗自持选稿态（关闭即弃）：源 chips 累积去重、跳过清单回显
const sources = ref<string[]>([])
const skipped = ref<Array<{ path: string; reason: string }>>([])
const sending = ref(false)
const submitError = ref('')

const skippedSummary = computed(() => {
  if (skipped.value.length === 0) return ''
  const details = skipped.value
    .map(item => `${item.path}（${skipReasons[item.reason] ?? item.reason}）`)
    .join('；')
  return `${replacePlaceholder(ui.skippedSummary, '{count}', String(skipped.value.length))}：${details}`
})
// 源就绪即清除上次空源错误（错误只描述提交时刻的缺源态，不做常驻警示）
watch(sources, list => {
  if (list.length > 0) submitError.value = ''
})
// 关闭即弃（与上方契约一致）：弹窗在 NovelListView 常驻挂载，不主动清理会让取消后重开
// 仍显示上次 chips、上次空源错误跨工作空间/小说残留
watch(() => props.show, show => {
  if (show) return
  sources.value = []
  skipped.value = []
  submitError.value = ''
})

/** 选稿：文件/目录两个原生对话框（pick 四态真源 workspace IPC，Windows 混选不可靠故分设）。
 *  响应按档位取清单：files 档取 files、directories 档取 directories（目录整体作为导入来源，
 *  目录内文件由导入收编步递归处理，不在这里展开）。
 *  导入路径校验在确定时由主进程 resolveImportSources 统一裁决，选择期只做累积与跳过回显 */
async function pick(pickMode: 'files' | 'directories'): Promise<void> {
  if (sending.value) return
  try {
    const result = await window.inkmind.workspace.pickExternalFiles({ pick: pickMode })
    const picked = Array.isArray(result[pickMode])
      ? result[pickMode].filter((path): path is string => typeof path === 'string' && path.length > 0)
      : []
    const nextSkipped = Array.isArray(result.skipped) ? result.skipped : []
    // 跳过清单与源清单同口径累积（按 path 去重）：整体覆盖会让先前批次的跳过原因从摘要消失，
    // 而源清单仍在累积——用户可能误以为先前被跳过的项已进入清单
    skipped.value = [...new Map([...skipped.value, ...nextSkipped].map(item => [item.path, item])).values()]
    if (picked.length === 0) return
    sources.value = [...new Set([...sources.value, ...picked])]
    // 同一路径本次已成功入选：把历史跳过原因从摘要移除，避免「既在来源清单又在已跳过」的自相矛盾
    const selected = new Set(sources.value)
    skipped.value = skipped.value.filter(item => !selected.has(item.path))
  } catch (e) {
    discreteMessage?.error(describeThrown(e, '选择原稿失败'))
  }
}
function removeSource(path: string): void {
  sources.value = sources.value.filter(item => item !== path)
}
async function submit(): Promise<void> {
  if (sending.value) return
  if (sources.value.length === 0) {
    submitError.value = ui.emptyHint
    return
  }
  sending.value = true
  try {
    const started = await store.startImport([...sources.value])
    // 单次语义：导入已启动即收起弹窗并清空选稿，防 stale 重复发起
    if (started) {
      sources.value = []
      skipped.value = []
      emit('update:show', false)
    }
  } finally {
    sending.value = false
  }
}
</script>

<style scoped lang="scss">
.import-dialog-body {
  display: flex;
  flex-direction: column;
  gap: var(--ink-sp-2);
}
.import-dialog-sources {
  display: flex;
  flex-wrap: wrap;
  gap: var(--ink-sp-1);
}
.import-dialog-skipped {
  margin: 0;
  font-size: var(--ink-fs-xs);
  color: var(--ink-text-sub);
}
.import-dialog-error {
  margin: 0;
  font-size: var(--ink-fs-xs);
  color: var(--ink-error);
}
.import-dialog-actions {
  display: flex;
  justify-content: flex-end;
  gap: var(--ink-sp-2);
}
</style>
