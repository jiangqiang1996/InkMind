<template>
  <n-modal
    v-model:show="visible"
    preset="card"
    title="批量生成章节"
    aria-label="批量生成章节"
    class="ink-modal-md"
    :mask-closable="false"
    :closable="true"
    :close-on-esc="false"
  >
    <div class="batch-body">
      <p class="batch-hint">从章纲中选择要生成的章节，AI 将按顺序逐个生成正文内容。</p>

      <!-- 目标列表 -->
      <div class="batch-targets">
        <div class="batch-toolbar">
          <n-checkbox
            :checked="allChecked"
            :indeterminate="someChecked"
            :disabled="writing.isBatchRunning"
            @update:checked="writing.setAllTargets($event)"
          >
            全选 ({{ writing.batchCheckedCount }}/{{ writing.batchTargets.length }})
          </n-checkbox>
        </div>
        <div class="batch-list">
          <!-- 行容器承载点击切换：naive-ui Checkbox 渲染为 div[role=checkbox]（无原生 input），
               label 包裹无转发目标、点击章节名不切换勾选；checkbox 自身点击 .stop 防与行点击双触发 -->
          <div
            v-for="target in writing.batchTargets"
            :key="target.path"
            class="batch-item"
            @click="toggleRow(target)"
          >
            <n-checkbox
              :checked="target.checked"
              :disabled="writing.isBatchRunning"
              @click.stop
              @update:checked="writing.toggleTarget(target.path, $event)"
            />
            <span class="batch-item-name" :title="target.path">{{ target.description || target.path }}</span>
          </div>
          <p v-if="writing.batchTargets.length === 0" class="batch-empty">章纲目录下暂无章节文件。</p>
        </div>
      </div>

      <!-- 生成指令 -->
      <div class="batch-instruction">
        <label class="batch-label" for="batch-instruction-input">生成指令（可选）</label>
        <n-input
          :input-props="{ id: 'batch-instruction-input' }"
          v-model:value="instruction"
          type="textarea"
          :rows="3"
          placeholder="例如：严格依据章纲要点展开正文，保持人物口吻一致。"
          :disabled="writing.isBatchRunning"
        />
      </div>

      <!-- 进度 -->
      <div v-if="writing.isBatchRunning || writing.batchProgress" class="batch-progress">
        <n-progress
          type="line"
          :percentage="writing.batchProgressPercent"
          :height="8"
          indicator-placement="inside"
        />
        <p class="batch-progress-text">
          {{ progressText }}
        </p>
        <p v-if="writing.isBatchRunning" class="batch-background-hint">
          可关闭对话框，任务在后台继续；编辑区顶部任务条可查看进度并中止。
        </p>
        <n-button v-if="writing.isBatchRunning" size="small" @click="handleStop">停止生成</n-button>
      </div>

      <n-alert v-if="writing.batchError" type="error">{{ writing.batchError }}</n-alert>
    </div>

    <template #footer>
      <span v-if="!chat.currentAgent?.agentId" class="batch-no-agent">需先在 AI 面板选择智能体</span>
      <n-button @click="handleCancel">{{ writing.isBatchRunning ? '关闭' : '取消' }}</n-button>
      <n-button
        type="primary"
        :disabled="!canStart || writing.isBatchRunning"
        :loading="writing.isBatchRunning"
        @click="handleStart"
      >
        {{ writing.isBatchRunning ? '生成中…' : '开始生成' }}
      </n-button>
    </template>
  </n-modal>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useMessage } from 'naive-ui'
import { useWritingStore } from '../../stores/writing'
import { useChatStore } from '../../stores/chat'
import { useEscapeClose } from '../../composables/useEscapeClose'

const message = useMessage()
const writing = useWritingStore()
const chat = useChatStore()

const instruction = ref('')

const visible = computed({
  get: () => writing.batchDialogOpen,
  set: (v: boolean) => { writing.batchDialogOpen = v },
})
// 运行中也可关闭对话框：批量任务是后台任务，进度与中止入口由编辑区顶部任务条承接，
// 不应让一个长任务把整个工作台锁在遮罩后面。Esc 始终关闭本对话框。
useEscapeClose(() => visible.value, () => { visible.value = false })

const allChecked = computed(() =>
  writing.batchTargets.length > 0 && writing.batchCheckedCount === writing.batchTargets.length,
)
const someChecked = computed(() =>
  writing.batchCheckedCount > 0 && writing.batchCheckedCount < writing.batchTargets.length,
)
const canStart = computed(() =>
  writing.batchCheckedCount > 0 && Boolean(chat.currentAgent?.agentId),
)

// 用户主动点击「停止生成」：cancelBatch 后主进程补发的 settled 帧被 store 事件过滤器拒收，
// batchError 保持 null，终态文案需靠本地标记区分，避免中止被误报为「已完成」
// 声明必须早于下方 immediate watch：watch 回调在 setup 期同步执行，粘滞门懒挂载时
// visible 已为 true，回调体内的 cancelledByUser 引用会命中 const 的暂时性死区
// （Cannot access 'cancelledByUser' before initialization → setup 抛错 → 渲染进程崩溃）
const cancelledByUser = ref(false)

// visible 单源 watch：打开时清理已结束任务的残留进度与错误（运行中保留实时进度）；
// 关闭时清空本次会话的指令。immediate：粘滞门 v-if 懒挂载时组件可能在 visible 已为 true
// 之后才创建，非 immediate 的 watch 永不触发 → 首开缺残留态清理
watch(visible, open => {
  if (open) {
    if (!writing.isBatchRunning) {
      writing.batchProgress = null
      writing.batchError = null
      cancelledByUser.value = false
    }
  } else {
    instruction.value = ''
  }
}, { immediate: true })

function handleStop() {
  // 受理窗口期（taskId 未返回）同样可停：store 的 cancelBatch 以世代标记复位本地态，
  // startBatch 响应返回后世代失配自行定向 abort（writing.ts batchGeneration）
  cancelledByUser.value = true
  void writing.cancelBatch()
}

const progressText = computed(() => {
  const progress = writing.batchProgress
  if (!progress) return writing.isBatchRunning ? '正在准备…' : ''
  const tally = `${progress.completedFiles}/${progress.totalFiles}`
  // 终态帧（settled，或全部落盘后 store 已结束运行态）：输出完成/失败文案并按 batchError/用户取消区分——
  // 否则任务结束后仍持续显示「正在处理」进行时文案，失败终态还与下方错误 alert 同屏矛盾
  if (progress.settled || !writing.isBatchRunning) {
    return (writing.batchError || cancelledByUser.value) ? `已终止（${tally}）` : `已完成（${tally}）`
  }
  const current = progress.currentFile
    ? `${progress.currentFile}（${tally}）`
    : tally
  return `正在处理：${current}`
})

async function handleStart() {
  const agentId = chat.currentAgent?.agentId
  // 「开始生成」已由 canStart 禁用兜底，此守卫仅作类型收窄，不再弹提示
  if (!agentId) return
  cancelledByUser.value = false
  // startBatch 返回受理结果三态（store 内部捕获全部异常从不重抛）：
  // accepted = 在途；settled = 受理窗口内已跑完（进度区按终态收口，不弹红字）；
  // rejected = 入口守卫/互斥/预检/受理前取消被拒，原因取 store 写入的 batchError
  const outcome = await writing.startBatch(agentId, instruction.value.trim())
  if (outcome === 'settled') return
  if (outcome === 'rejected') {
    // 受理窗口期被用户停止：静默收场，中止即用户意图
    if (!cancelledByUser.value) message.error(writing.batchError ?? '批量生成未能启动，请稍后重试。')
    return
  }
  message.success('批量生成任务已启动，进度将实时显示。')
}

// 关闭对话框不中止任务（运行时进度与中止由编辑区顶部任务条承接）；「停止生成」单独走 handleStop
function handleCancel() {
  writing.batchDialogOpen = false
}

/** 整行点击切换勾选（与 checkbox 同语义）：运行中拒绝（对齐 checkbox disabled 口径） */
function toggleRow(target: { path: string; checked: boolean }): void {
  if (writing.isBatchRunning) return
  writing.toggleTarget(target.path, !target.checked)
}

</script>

<style scoped>
.batch-body {
  display: grid;
  gap: var(--ink-sp-4);
  max-height: 62vh;
  overflow: auto;
  padding-right: var(--ink-sp-1);
}

.batch-hint {
  margin: 0;
  color: var(--ink-text-sub);
  font-size: var(--ink-fs-sm);
}

.batch-targets {
  display: grid;
  gap: var(--ink-sp-2);
}

.batch-toolbar {
  display: flex;
  align-items: center;
  gap: var(--ink-sp-3);
}

.batch-list {
  display: grid;
  gap: var(--ink-sp-1);
  max-height: 220px;
  overflow: auto;
  overscroll-behavior: contain;
  padding: var(--ink-sp-2);
  border: 1px solid var(--ink-line);
  border-radius: var(--ink-radius-md);
  background: var(--ink-panel-sub);
}

.batch-item {
  display: flex;
  align-items: center;
  gap: var(--ink-sp-2);
  padding: var(--ink-sp-1) var(--ink-sp-2);
  border-radius: var(--ink-radius-sm);
  cursor: pointer;
}

.batch-item:hover {
  background: var(--ink-surface-hover);
}

.batch-item-name {
  color: var(--ink-text);
  font-size: var(--ink-fs-sm);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.batch-empty {
  margin: 0;
  padding: var(--ink-sp-2);
  color: var(--ink-text-sub);
  font-size: var(--ink-fs-sm);
  text-align: center;
}

.batch-instruction {
  display: grid;
  gap: var(--ink-sp-1);
}

.batch-label {
  color: var(--ink-text);
  font-size: var(--ink-fs-sm);
  font-weight: 600;
}

.batch-progress {
  display: grid;
  gap: var(--ink-sp-2);
  padding: var(--ink-sp-3);
  border: 1px solid var(--ink-accent-line);
  border-radius: var(--ink-radius-md);
  background: var(--ink-accent-soft);
}

.batch-progress-text {
  margin: 0;
  color: var(--ink-text-sub);
  font-size: var(--ink-fs-sm);
}
.batch-background-hint {
  margin: 0;
  color: var(--ink-text-sub);
  font-size: var(--ink-fs-xs);
  line-height: 1.5;
}

/* 「开始生成」因未选智能体被禁用时的原因提示 */
.batch-no-agent {
  margin-right: auto;
  align-self: center;
  color: var(--ink-text-sub);
  font-size: var(--ink-fs-sm);
}
</style>
