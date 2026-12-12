<template>
  <!-- 目标状态条：对话面板消息流顶部的胶囊行。
       - phase=blocked 整条转红色警示；
       - 动作面与官方 GoalBar（packages/client/ui-goal）对齐：编辑 / 清除 / 暂停·继续，
         active 但 activation=disarmed（resume/fork 后官方恒置）时按钮显为「继续」；
       - complete 相位整条隐藏（目标已终结，不再占位）。
       role=status：目标相位/轮次变化对读屏用户即时播报 -->
  <div
    v-if="visible"
    class="goal-status"
    :class="{ 'is-blocked': isBlocked }"
    role="status"
    :aria-label="`长期目标：${goal.objective}，${phaseLabel}`"
    data-testid="goal-status"
  >
    <!-- 就地编辑态：目标文本换成输入框 + 保存/取消（官方 InlineEditor 同款语义） -->
    <template v-if="editing">
      <n-input
        v-model:value="draft"
        size="tiny"
        class="goal-edit-input"
        :placeholder="UI.goalEdit"
        data-testid="goal-edit-input"
        @keydown.enter.prevent="handleSaveEdit"
        @keydown.esc.prevent="cancelEdit"
      />
      <n-button
        size="tiny"
        type="primary"
        :loading="busy"
        :disabled="!draft.trim()"
        data-testid="goal-save-btn"
        @click="handleSaveEdit"
      >{{ UI.goalSave }}</n-button>
      <n-button size="tiny" secondary :disabled="busy" data-testid="goal-cancel-btn" @click="cancelEdit">{{ UI.goalCancel }}</n-button>
    </template>

    <template v-else>
      <span class="goal-pill goal-objective" :title="goal.objective">🎯 {{ goal.objective }}</span>
      <span class="goal-pill">{{ phaseLabel }}</span>
      <span class="goal-pill">{{ roundsLabel }}</span>
      <span v-if="goal.blocker" class="goal-pill goal-blocker" :title="goal.blocker">{{ goal.blocker }}</span>

      <div class="goal-actions">
        <n-button size="tiny" secondary :disabled="busy" :title="UI.goalEdit" :aria-label="UI.goalEdit" data-testid="goal-edit-btn" @click="startEdit">
          {{ UI.goalEdit }}
        </n-button>
        <n-button size="tiny" secondary :disabled="busy" :title="UI.goalClear" :aria-label="UI.goalClear" data-testid="goal-clear-btn" @click="handleClear">
          {{ UI.goalClear }}
        </n-button>
        <!-- 暂停/继续二选一：resume 判据与官方一致（非 active，或 active 但已解除续行） -->
        <n-button
          size="tiny"
          secondary
          :type="resume ? 'primary' : 'default'"
          :loading="busy"
          :disabled="busy"
          :title="resume ? UI.goalResume : UI.goalPause"
          :aria-label="resume ? UI.goalResume : UI.goalPause"
          :data-testid="resume ? 'goal-resume-btn' : 'goal-pause-btn'"
          @click="handleToggle"
        >{{ resume ? UI.goalResume : UI.goalPause }}</n-button>
      </div>
    </template>
  </div>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { NButton, NInput, useMessage } from 'naive-ui'
import type { AgentGoalStatePayload } from '@shared/types/agent'
import { useAgentGoalStore } from '../../stores/agent-goal'
import { C } from '@shared/app-config'
import { replacePlaceholder } from '@shared/text-template'
import { describeThrown } from '../../utils/errors'
import { useConfirmDialog } from '../../composables/useConfirmDialog'

const props = defineProps<{
  goal: AgentGoalStatePayload
  sessionId: string
}>()

const agentGoal = useAgentGoalStore()
const message = useMessage()
const { confirm } = useConfirmDialog()
const UI = C().uiMessages

/** 动作在途：整条动作面置灰，防连点把同一 CAS 提交两次（官方 pendingRef 同款） */
const busy = ref(false)
const editing = ref(false)
const draft = ref('')

/** 相位中文标签（dsh-goal GoalPhase 四值 + 未知相位回退原文，主进程扩展相位时不致显示空白）。
 *  Object.hasOwn 守卫：phase 为透传 string，'constructor' 等原型链键不得命中（会渲染函数源码） */
const PHASE_LABELS: Record<string, string> = {
  active: UI.goalPhaseActive,
  paused: UI.goalPhasePaused,
  blocked: UI.goalPhaseBlocked,
  complete: UI.goalPhaseComplete,
}
const rawPhaseLabel = computed(() => (Object.hasOwn(PHASE_LABELS, props.goal.phase) ? PHASE_LABELS[props.goal.phase] : props.goal.phase))
const isBlocked = computed(() => props.goal.phase === 'blocked')
/** active 但续行已解除（resume/fork 之后）：这是「目标还在、但不会自动跑」的唯一可读信号 */
const disarmed = computed(() => props.goal.phase === 'active' && props.goal.activation === 'disarmed')
const phaseLabel = computed(() => (disarmed.value ? `${rawPhaseLabel.value}${UI.goalDisarmedSuffix}` : rawPhaseLabel.value))
const roundsLabel = computed(() => replacePlaceholder(
  replacePlaceholder(UI.goalRounds, '{rounds}', String(props.goal.roundsStarted)),
  '{max}', String(props.goal.maxGoalRounds),
))
/** 暂停/继续的当前语义：非 active 或已解除续行 → 显示「继续」 */
const resume = computed(() => props.goal.phase !== 'active' || disarmed.value)
/** complete 不渲染状态条（与官方 GoalBar 一致：目标已终结，创建走 /goal） */
const visible = computed(() => props.goal.phase !== 'complete')

// 目标身份变化（切换/清除/被替换）时丢弃就地编辑草稿与在途标记：
// 否则残留 draft 的 Enter 会写到新目标上（官方按 goalId 复位同款）
watch(() => props.goal.id, () => {
  editing.value = false
  draft.value = ''
  busy.value = false
})

function startEdit(): void {
  draft.value = props.goal.objective
  editing.value = true
}

function cancelEdit(): void {
  editing.value = false
  draft.value = ''
}

/** 统一动作执行壳：并发守卫 + 中文失败回执（命令面 error 已是对用户可读的原因） */
async function runAction(input: string, successText: string, failureText: string): Promise<boolean> {
  if (busy.value) {
    message.warning(UI.goalActionBusy)
    return false
  }
  busy.value = true
  try {
    const result = await agentGoal.runCommand({ sessionId: props.sessionId, command: 'goal', input })
    if (result.success) {
      message.success(successText)
      return true
    }
    message.error(result.error || failureText)
    return false
  } catch (error) {
    message.error(describeThrown(error, failureText))
    return false
  } finally {
    busy.value = false
  }
}

async function handleSaveEdit(): Promise<void> {
  const objective = draft.value.trim()
  if (!objective || busy.value) return
  // `/goal edit <objective>`：官方控制词只在占满完整输入时生效，故目标文本作为 edit 的参数
  if (await runAction(`edit ${objective}`, UI.goalEdited, UI.goalActionFailed)) editing.value = false
}

async function handleToggle(): Promise<void> {
  if (resume.value) await runAction('resume', UI.goalResumed, UI.goalActionFailed)
  else await runAction('pause', UI.goalPaused, UI.goalActionFailed)
}

async function handleClear(): Promise<void> {
  if (busy.value) return
  const ok = await confirm({
    title: UI.goalClearConfirmTitle,
    content: UI.goalClearConfirmBody,
    positiveText: UI.goalClear,
    negativeText: UI.goalCancel,
  })
  if (!ok) return
  await runAction('clear', UI.goalCleared, UI.goalActionFailed)
}
</script>

<style scoped>
.goal-status {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--ink-sp-1);
  padding: var(--ink-sp-1) var(--ink-sp-3);
  border-bottom: 1px solid var(--ink-line);
  background: var(--ink-panel-raised);
}
.goal-status.is-blocked { background: var(--ink-surface-error); border-bottom-color: var(--ink-error); }

/* 胶囊：全圆角 token（variables.scss 暴露 --ink-radius-pill） */
.goal-pill {
  display: inline-flex;
  max-width: 100%;
  align-items: center;
  padding: 1px var(--ink-sp-2);
  border: 1px solid var(--ink-line);
  border-radius: var(--ink-radius-pill);
  background: var(--ink-surface-chip);
  color: var(--ink-text-sub);
  font-size: var(--ink-fs-sm);
  line-height: 1.6;
  white-space: nowrap;
}
.goal-status.is-blocked .goal-pill { border-color: var(--ink-error); color: var(--ink-error); background: var(--ink-surface-error-strong); }

/* objective/blocker 可长文本：截断省略，完整内容走 title 提示 */
.goal-objective { min-width: 0; overflow: hidden; text-overflow: ellipsis; color: var(--ink-text); font-weight: 600; }
.goal-status.is-blocked .goal-objective { color: var(--ink-error); }
.goal-blocker { min-width: 0; overflow: hidden; text-overflow: ellipsis; }

/* 动作簇：固定贴右，不参与胶囊换行挤压 */
.goal-actions { display: flex; flex: 0 0 auto; align-items: center; gap: var(--ink-sp-1); margin-left: auto; }
.goal-edit-input { flex: 1 1 auto; min-width: 0; }
</style>
