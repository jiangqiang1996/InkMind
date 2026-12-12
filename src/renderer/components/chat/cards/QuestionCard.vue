<template>
  <!-- 问答卡（官方 dsh-tool-ask-user 宿主桥）：模型暂停等待人类作答，卡渲染在对话流尾部。
       单选=radio、多选=checkbox；每题附自由输入槽（官方语义「Other (type your own)」）。
       选项与自由输入互斥：写入输入即清掉本题已选选项，点选选项即清掉本题输入。
       不选不填可直接提交 = 官方语义的「跳过该题」（skipped：selected 为空且无 custom）。
       作答回填后卡经 SETTLED 推送出队。 -->
  <section class="qcard" :style="cardStyle" :aria-label="uiTitle" data-testid="question-card" @keydown="handleKeydown">
    <!-- 提问者标注：卡片由哪个代理发出、投递到哪个宿主面。主进程能可靠给出这两项，
         但拿不到「哪个子会话诱发了这次提问」的因果（问答卡经 hostSurface 路由，
         子会话又无提问权），故不做子会话归因猜测，只标注确实知道的事实 -->
    <header class="qcard-head">
      <strong>{{ uiTitle }}</strong>
      <span class="qcard-asker" :title="uiAskerTitle">{{ askerLabel }}</span>
    </header>
    <div v-for="(question, index) in payload.questions" :key="question.id" class="qcard-item">
      <p class="qcard-question">
        <!-- 多题时标题号：提交按题逐条作答，缺号时用户难以确认自己答到了第几题 -->
        <span v-if="payload.questions.length > 1" class="qcard-index">{{ index + 1 }}/{{ payload.questions.length }}</span>
        <span v-if="question.header" class="qcard-header">{{ question.header }}</span>
        {{ question.question }}
      </p>
      <p v-if="question.detail" class="qcard-detail">{{ question.detail }}</p>
      <div v-if="question.options?.length" class="qcard-options" :role="question.multiSelect ? 'group' : 'radiogroup'" :aria-label="question.question">
        <label v-for="option in question.options" :key="option.label" class="qcard-option">
          <input
            :type="question.multiSelect ? 'checkbox' : 'radio'"
            :name="`${payload.requestId}-${index}`"
            :checked="isSelected(index, option.label)"
            :disabled="submitting"
            @change="toggleOption(index, option.label, !!question.multiSelect)"
          />
          <span class="qcard-option-label">{{ option.label }}</span>
          <span v-if="option.description" class="qcard-option-desc">{{ option.description }}</span>
        </label>
      </div>
      <input
        v-model="customTexts[index]"
        class="qcard-custom"
        :placeholder="uiCustomPlaceholder"
        :aria-label="question.question"
        :disabled="submitting"
        :data-testid="`question-custom-${index}`"
        @input="handleCustomInput(index, $event)"
      />
    </div>
    <!-- 提交未送达的卡内回执：此前组件监听 busyId→null 就报「已提交」，而 busyId 在 invoke 的
         finally 里无论成功失败都会归零，作答失败也照样显示「已提交，助手正在处理你的答复」——
         假回执留在坞里直到下一次提问，把失败静默成「在处理中」。改由 store.answer 的真实返回值
         裁决：成功即经 SETTLED 出队，失败留在卡内报错并保留表单供重试。 -->
    <p v-if="submitFailed" class="qcard-submit-failed" role="alert">{{ uiSubmitFailed }}</p>
    <footer class="qcard-actions">
      <n-button size="small" type="primary" :loading="busy" :disabled="submitting" data-testid="question-submit" @click="submit">
        {{ uiSubmit }}
      </n-button>
    </footer>
  </section>
</template>

<script setup lang="ts">
import { computed, reactive, ref } from 'vue'
import type { QuestionAskedPayload, QuestionAnswerItem } from '@shared/types/agent'
import { agentLabels } from '@shared/types/agent'
import { useQuestionsStore } from '../../../stores/questions'
import { isImeComposing } from '../../../utils/ime'
import { C } from '@shared/app-config'

const props = defineProps<{ payload: QuestionAskedPayload }>()

const store = useQuestionsStore()
const busy = computed(() => store.busyId === props.payload.requestId)
/** 提交互斥门：store 单飞行（busyId 非空时 answer 直接 return false，无提示无异常），
 *  同屏另一张卡在途时本卡必须一并禁用，否则点击表现为「点了没反应」 */
const submitting = computed(() => store.busyId !== null)
const uiTitle = C().uiMessages.questionCardTitle
const uiCustomPlaceholder = C().uiMessages.questionCustomPlaceholder
const uiSubmit = C().uiMessages.questionSubmit
const ui = C().questionCard
const uiAskerTitle = ui.askerTitle
const uiSubmitFailed = ui.submitFailed

/** 提问者标注：代理名 + 宿主面（列表窗/小说窗）。宿主面让用户在子会话视图里看到坞内问答卡时
 *  知道提问来自哪个窗口会话，而不是误读为当前子会话在问（跨书委派场景两者确实不同） */
const askerLabel = computed(() => {
  const agent = agentLabelOf(props.payload.agentId)
  const host = props.payload.hostSurface === 'list' ? ui.hostList : ui.hostNovel
  return `${ui.askerPrefix}${agent} · ${host}`
})

/** 代理展示名：自定义代理不在内置标签表内，按 id 原样回显 */
function agentLabelOf(agentId: string): string {
  const labels = agentLabels() as Readonly<Record<string, string>>
  return Object.hasOwn(labels, agentId) ? labels[agentId] ?? agentId : agentId
}
/** 卡体高度上限：面板列内的 flex 项，卡体随题数/选项描述暴涨时超出上限即转卡内滚动，
 *  提交行 sticky 常驻（见样式区）。上限之外仍可被 flex 压缩，输入区与消息流不会被挤出面板 */
const cardStyle = { maxHeight: `${C().uiMessages.questionCardMaxHeightPx}px` }

/** 每题作答草稿：selected 选项 label 集 + 自由输入文本 */
const selections = reactive<Array<Set<string>>>(props.payload.questions.map(() => new Set()))
const customTexts = reactive<string[]>(props.payload.questions.map(() => ''))

function isSelected(index: number, label: string): boolean {
  return selections[index]?.has(label) ?? false
}

function toggleOption(index: number, label: string, multi: boolean): void {
  const set = selections[index]
  if (!set) return
  // 互斥（选项侧）：点选选项即清掉本题自由输入（写输入清选项见 handleCustomInput）
  customTexts[index] = ''
  if (multi) {
    if (set.has(label)) set.delete(label)
    else set.add(label)
  } else {
    set.clear()
    set.add(label)
  }
}

/** 互斥（输入侧）：写入非空自由输入即清掉本题已选选项；清空输入不回填旧选项。
 *  用事件目标值而非 v-model 值：不依赖 v-model 监听与本处理器的执行顺序 */
function handleCustomInput(index: number, event: Event): void {
  if (!(event.target as HTMLInputElement).value) return
  selections[index]?.clear()
}

/** 提交门：不选不填也允许直接提交（官方语义的跳过该题：selected 为空且无 custom）；
 *  在途互斥由 submitting 挡（按钮禁用 + 本函数首行守卫） */
function submit(): void {
  if (submitting.value) return
  const answers: QuestionAnswerItem[] = props.payload.questions.map((question, index) => {
    const custom = customTexts[index].trim()
    return {
      id: question.id,
      selected: [...(selections[index] ?? [])],
      ...(custom ? { custom } : {}),
    }
  })
  submitFailed.value = false
  // 成功路径：store 内即 settle 出队（SETTLED 推送也会到），卡随 pending 移除，无需本地「已提交」态
  void store.answer(props.payload.requestId, answers).then((accepted) => {
    if (!accepted) submitFailed.value = true
  })
}

/** 提交未送达的卡内回执（store.answer 返回 false：IPC 失败或归属不符）。重试前先清，
 *  成功出队后卡随 pending 移除，本地态不留残迹 */
const submitFailed = ref(false)
/** Ctrl/Cmd+Enter 提交：长按多行的输入区里「另一只手按 Ctrl+Enter」比移动到按钮更快 */
function handleKeydown(event: KeyboardEvent): void {
  // 输入法组合期 Ctrl+Enter 可能同时上屏半成品候选：让 IME 先处理，不提交。
  if (isImeComposing(event)) return
  if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
    event.preventDefault()
    submit()
  }
}
</script>

<style scoped>
/* 面板列（.workspace-panel / .ga-panel，overflow:hidden 裁剪区）内的独立滚动区：
   卡体自然高超过可用高度时（多题、长选项描述、矮分辨率/窄面板）转卡内滚动，
   提交行 sticky 常驻底部。缺这两条时 flex 项的 min-height:auto 会锁住内容高度，
   卡体撑破面板裁剪区——输入区被挤出视口、提交按钮裁在屏幕外，提问无法推进下一步 */
.qcard {
  display: flex;
  flex-direction: column;
  gap: var(--ink-sp-2);
  border: 1px solid var(--ink-primary);
  border-radius: var(--ink-radius-sm);
  padding: var(--ink-sp-2);
  background: var(--ink-bg-sub);
  min-height: 0;
  overflow-y: auto;
  overscroll-behavior: contain;
}
.qcard-head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: var(--ink-sp-2);
}
.qcard-head strong { color: var(--ink-text); font-size: var(--ink-fs-sm); }
/* 提问者标注：右对齐灰字，弱于标题但可读——卡片出现在子会话视图里时，
   用户靠它区分「提问来自宿主会话」与「当前子会话在问」 */
.qcard-asker { color: var(--ink-text-disabled); font-size: var(--ink-fs-micro); white-space: nowrap; }
/* 提交未送达回执：留在卡内而非坞外提示，用户视线不必离开正在作答的表单 */
.qcard-submit-failed { margin: 0; color: var(--ink-error); font-size: var(--ink-fs-xs); }
/* 多题序号：让用户知道提交要覆盖几题 */
.qcard-index { margin-inline-end: var(--ink-sp-1); color: var(--ink-text-disabled); font-size: var(--ink-fs-micro); font-variant-numeric: tabular-nums; }
.qcard-item { display: flex; flex-direction: column; gap: var(--ink-sp-1); }
.qcard-question { margin: 0; color: var(--ink-text); font-size: var(--ink-fs-sm); }
.qcard-header {
  margin-inline-end: var(--ink-sp-1);
  padding: 0 var(--ink-sp-1);
  border-radius: var(--ink-radius-pill);
  background: var(--ink-primary);
  color: var(--ink-bg);
  font-size: var(--ink-fs-micro);
}
.qcard-detail { margin: 0; color: var(--ink-text-sub); font-size: var(--ink-fs-micro); white-space: pre-wrap; }
.qcard-options { display: flex; flex-direction: column; gap: 2px; }
.qcard-option { display: flex; align-items: baseline; gap: var(--ink-sp-2); }
.qcard-option-label { color: var(--ink-text); font-size: var(--ink-fs-sm); white-space: nowrap; }
.qcard-option-desc { color: var(--ink-text-sub); font-size: var(--ink-fs-micro); }
.qcard-custom {
  padding: 2px var(--ink-sp-2);
  border: 1px solid var(--ink-line-strong);
  border-radius: var(--ink-radius-sm);
  background: var(--ink-panel);
  color: var(--ink-text);
  font-size: var(--ink-fs-sm);
}
/* 提交行 sticky 常驻滚动区底部：卡体再高也无需先滚到底才能点「提交」 */
.qcard-actions {
  position: sticky;
  bottom: 0;
  display: flex;
  justify-content: flex-end;
  padding: var(--ink-sp-1) 0;
  background: var(--ink-bg-sub);
}
</style>
