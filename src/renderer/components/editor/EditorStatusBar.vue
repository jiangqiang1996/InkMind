<template>
  <footer class="editor-status-bar" aria-label="编辑器状态栏">
    <div class="editor-status-left">
      <span class="editor-status-item" title="字数统计">
        <n-icon><File /></n-icon>
        {{ wordCount }} 字
      </span>
      <span class="editor-status-item status-lines" title="行数统计">
        <n-icon><List /></n-icon>
        {{ lineCount }} 行
      </span>
      <div class="daily-goal-group">
        <span
          ref="goalTriggerRef"
          class="editor-status-item daily-goal-trigger"
          title="点击设置每日写作目标"
          role="button"
          tabindex="0"
          @click.stop="toggleGoalSetting"
          @keydown.enter.stop.prevent="toggleGoalSetting"
          @keydown.space.stop.prevent="toggleGoalSetting"
        >
          <n-icon><Pencil /></n-icon>
          今日 {{ writing.dailyWords }} 字
          <template v-if="writing.dailyGoal > 0">
            <span class="goal-ratio"> / {{ writing.dailyGoal }}</span>
            <n-icon v-if="goalReached" class="goal-check-icon" :size="14"><Trophy /></n-icon>
          </template>
        </span>
        <div v-if="writing.dailyGoal > 0" class="daily-progress-bar">
          <div
            class="daily-progress-fill"
            :class="{ 'is-complete': goalReached }"
            :style="{ width: writing.dailyProgress + '%' }"
          />
        </div>
        <div v-if="writing.showGoalSetting" class="goal-setting-popover" @click.stop>
          <label class="goal-setting-label" for="daily-goal-input">每日写作目标</label>
          <div class="goal-setting-row">
            <input
              id="daily-goal-input"
              ref="goalInputRef"
              v-model.number="goalInput"
              type="number"
              min="1"
              :max="dailyGoalMaxWords"
              class="goal-setting-input"
              :placeholder="String(dailyGoalDefaultWords)"
              @keyup.enter="applyGoal"
            />
            <span class="goal-setting-unit">字</span>
            <button class="goal-setting-btn" @click="applyGoal">确定</button>
          </div>
        </div>
      </div>
    </div>
    <div class="editor-status-center">
      <span v-if="isLocked" class="editor-status-item lock-indicator" title="该文件已锁定，禁止修改">
        <n-icon><Lock /></n-icon>
        已锁定
      </span>
      <span class="editor-status-item save-state" :class="`save-state-${saveState}`" role="status">
        <n-icon v-if="saveState === 'saving'"><Loader /></n-icon>
        <n-icon v-else-if="saveState === 'saved'"><Check /></n-icon>
        <n-icon v-else-if="saveState === 'dirty'"><Pencil /></n-icon>
        <n-icon v-else><CircleCheck /></n-icon>
        {{ saveStateText }}
      </span>
    </div>
    <div class="editor-status-right">
      <div class="pomodoro-group">
        <span
          class="editor-status-item pomodoro-timer"
          :class="{
            'pomodoro-running': pomodoroRunning,
            'pomodoro-break': pomodoroOnBreak,
            'pomodoro-completed': pomodoroCompleted
          }"
          :style="{ '--pomodoro-flash-ms': `${POMODORO_COMPLETION_FLASH_MS}ms` }"
          :title="pomodoroOnBreak ? '休息时间' : '番茄钟计时器'"
          role="button"
          tabindex="0"
          @click="pomodoroRunning ? pomodoro.pause() : pomodoro.start()"
          @keydown.enter.prevent="pomodoroRunning ? pomodoro.pause() : pomodoro.start()"
          @keydown.space.prevent="pomodoroRunning ? pomodoro.pause() : pomodoro.start()"
        >
          <span class="pomodoro-icon">{{ pomodoroOnBreak ? '☕' : '🍅' }}</span>
          <span class="pomodoro-time">{{ pomodoroDisplay }}</span>
        </span>
        <span
          ref="pomodoroTriggerRef"
          class="editor-status-item pomodoro-setting-trigger"
          title="番茄钟设置"
          role="button"
          tabindex="0"
          @click.stop="togglePomodoroSetting"
          @keydown.enter.stop.prevent="togglePomodoroSetting"
          @keydown.space.stop.prevent="togglePomodoroSetting"
        >
          <n-icon><Settings /></n-icon>
        </span>
        <div v-if="showPomodoroSetting" class="pomodoro-setting-popover" @click.stop>
          <label class="pomodoro-setting-label">番茄钟时长（分钟）</label>
          <div class="pomodoro-setting-row">
            <span class="pomodoro-setting-unit">工作</span>
            <input v-model.number="workInput" type="number" min="1" :max="pomodoroMaxMinutes" class="pomodoro-setting-input" aria-label="工作时长（分钟）" @keyup.enter="applyPomodoroDurations" />
            <span class="pomodoro-setting-unit">休息</span>
            <input v-model.number="breakInput" type="number" min="1" :max="pomodoroMaxMinutes" class="pomodoro-setting-input" aria-label="休息时长（分钟）" @keyup.enter="applyPomodoroDurations" />
            <button class="pomodoro-setting-btn" @click="applyPomodoroDurations">确定</button>
          </div>
          <div class="pomodoro-setting-row">
            <button class="pomodoro-setting-btn pomodoro-setting-btn-ghost" :disabled="!pomodoroRunning" @click="pomodoro.skip()">跳过阶段</button>
            <button class="pomodoro-setting-btn pomodoro-setting-btn-ghost" @click="pomodoro.reset()">重置</button>
          </div>
        </div>
      </div>
      <span class="editor-status-item typewriter-toggle" :class="{ active: typewriterEnabled }" :title="typewriterEnabled ? '关闭打字机音效' : '开启打字机音效'" :aria-label="typewriterEnabled ? '关闭打字机音效' : '开启打字机音效'" :aria-pressed="typewriterEnabled" role="button" tabindex="0" @click="typewriterSound.toggle()" @keydown.enter.prevent="typewriterSound.toggle()" @keydown.space.prevent="typewriterSound.toggle()">
        <n-icon><EarOff v-if="!typewriterEnabled" /><Volume v-else /></n-icon>
      </span>
    </div>
  </footer>
</template>

<script setup lang="ts">
import { describeThrown } from '../../utils/errors'
import { computed, ref, watch, nextTick, onMounted, onUnmounted } from 'vue'
import { File, List, Loader, Check, Pencil, CircleCheck, Trophy, Volume, EarOff, Lock, Settings } from '@vicons/tabler'
import { useWritingStore } from '../../stores/writing'
import { useTypewriterSound } from '../../composables/useTypewriterSound'
import { SAVE_STATE_LABELS } from '../../utils/save-state'
import type { SaveState } from '../../stores/editor'
import { discreteMessage } from '../../composables/discrete'
import { notify } from '../../composables/useNotifications'
import { registerEscapeLayer } from '../../utils/escape-layers'
import { C } from '@shared/app-config'
import { usePomodoro, validateMinutes } from '../../composables/usePomodoro'

// 模板 :max/placeholder 与 applyGoal 校验共用（真源 defaults/constants.json limits/pomodoro 段）
const dailyGoalMaxWords = C().limits.dailyGoalMaxWords
const dailyGoalDefaultWords = C().limits.dailyGoalDefaultWords
const pomodoroMaxMinutes = C().pomodoro.maxMinutes
// 番茄钟完成闪烁持续时长（毫秒）：到点闪烁反馈的视觉驻留窗口（真源 constants pomodoro.completionFlashMs）
const POMODORO_COMPLETION_FLASH_MS = C().pomodoro.completionFlashMs
interface Props {
  wordCount: number
  lineCount: number
  saveState: SaveState
  isLocked?: boolean
}

const props = withDefaults(defineProps<Props>(), {
  isLocked: false
})

const writing = useWritingStore()

const typewriterSound = useTypewriterSound()
const typewriterEnabled = computed(() => typewriterSound.isEnabled.value)

const pomodoroCompleted = ref(false)
let flashTimer: ReturnType<typeof setTimeout> | null = null

const pomodoro = usePomodoro({
  onComplete() {
    triggerFlash()
    // 系统通知：窗口失焦时闪烁反馈不可见，对齐工作流完成通知先例（stores/workflow.ts）
    void notify('番茄钟', '工作期结束，休息一下')
  },
  onBreakEnd() {
    triggerFlash()
    void notify('番茄钟', '休息结束，继续写作')
  }
})

function triggerFlash() {
  pomodoroCompleted.value = true
  if (flashTimer) clearTimeout(flashTimer)
  flashTimer = setTimeout(() => {
    pomodoroCompleted.value = false
    flashTimer = null
  }, POMODORO_COMPLETION_FLASH_MS)
}

const pomodoroDisplay = computed(() => {
  const mins = Math.floor(pomodoro.timeLeft.value / 60)
  const secs = pomodoro.timeLeft.value % 60
  const timeStr = `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`
  return pomodoro.isBreak.value ? `休息 ${timeStr}` : timeStr
})
// 模板统一经 computed 访问 composable 的裸 ref（与 typewriterEnabled 风格一致）
const pomodoroRunning = computed(() => pomodoro.isRunning.value)
const pomodoroOnBreak = computed(() => pomodoro.isBreak.value)
// 番茄钟设置弹窗状态：时长输入草稿与开关（对齐每日目标 popover 的本地草稿 + 打开时同步模式）
const showPomodoroSetting = ref(false)
const workInput = ref(Math.round(pomodoro.workDuration.value / 60))
const breakInput = ref(Math.round(pomodoro.breakDuration.value / 60))

function applyPomodoroDurations() {
  // 双预校验后再依次 set：validateMinutes 抛错即拒绝，避免"工作时长生效、休息时长失败"的
  // 部分生效不回滚（setter 无事务性）；错误文案由 validateMinutes 提供（中文）。
  // 取整口径与打开面板回填（Math.round 秒→分）及 validateMinutes 的秒化（Math.round）统一：
  // 键入小数按四舍五入到最近分钟，而非截断静默丢弃小数部分
  const work = Math.round(Number(workInput.value))
  const breakMinutes = Math.round(Number(breakInput.value))
  try {
    validateMinutes(work)
    validateMinutes(breakMinutes)
  } catch (error) {
    discreteMessage.warning(`番茄钟时长设置无效：${describeThrown(error)}`)
    return
  }
  pomodoro.setWorkDuration(work)
  pomodoro.setBreakDuration(breakMinutes)
  showPomodoroSetting.value = false
}

watch(showPomodoroSetting, (open) => {
  if (open) {
    workInput.value = Math.round(pomodoro.workDuration.value / 60)
    breakInput.value = Math.round(pomodoro.breakDuration.value / 60)
  }
})


const goalInputRef = ref<HTMLInputElement | null>(null)
/** 两个设置弹层的触发器：关闭（Esc / 回车应用 / 点外）后焦点归位处 */
const goalTriggerRef = ref<HTMLElement | null>(null)
const pomodoroTriggerRef = ref<HTMLElement | null>(null)
const goalInput = ref(writing.dailyGoal)

const goalReached = computed(() => writing.dailyGoal > 0 && writing.dailyProgress >= 100)

const saveStateText = computed(() => SAVE_STATE_LABELS[props.saveState])

function applyGoal() {
  // 取整对齐 loadDailyGoal 的 parseInt 口径：type=number 未设 step=1，键入小数（如 1500.5）
  // 会在当次会话显示小数目标、重载后被截断，前后两次会话目标值不一致
  const next = Math.trunc(Number(goalInput.value))
  // v-model.number 输入为空时得到空串/NaN；store 仅钳制下限不校验 NaN，此处统一拦截
  if (!Number.isFinite(next) || next <= 0) {
    discreteMessage.warning('请输入大于 0 的每日目标字数')
    return
  }
  // 上限校验与输入框 :max 同源（C().limits.dailyGoalMaxWords，主进程校验共用单一来源）：
  // :max 仅约束步进器与表单 validity UI，键盘直输超限值仍会到达这里，须显式拒绝
  if (next > dailyGoalMaxWords) {
    discreteMessage.warning(`每日目标字数不能超过 ${dailyGoalMaxWords}`)
    return
  }
  writing.setDailyGoal(next)
}

// 弹层打开时同步 goalInput 草稿为当前目标值并聚焦输入框
watch(() => writing.showGoalSetting, (open) => {
  if (open) {
    goalInput.value = writing.dailyGoal
    nextTick(() => goalInputRef.value?.focus())
  }
})

// 两个设置 popover 互斥：触发器均 @click.stop，document 点击监听收不到事件，
// 打开其一时必须显式关闭另一个，否则左右两个 popover 可同时展开
function toggleGoalSetting() {
  showPomodoroSetting.value = false
  writing.showGoalSetting = !writing.showGoalSetting
}
function togglePomodoroSetting() {
  writing.showGoalSetting = false
  showPomodoroSetting.value = !showPomodoroSetting.value
}

// 点击弹层外部关闭（两个设置弹层共用同一出口）
function onDocumentClick() {
  if (writing.showGoalSetting) {
    writing.showGoalSetting = false
  }
  if (showPomodoroSetting.value) {
    showPomodoroSetting.value = false
  }
}

/** 关闭后焦点归位：radio/回车应用/点外关闭都会移除弹层 DOM，焦点落回 body 会让键盘用户丢失位置。
 *  仅在焦点确实因弹层移除而悬空（body/null）时接管；用户点去别的控件时不得抢焦点 */
function restoreTriggerFocus(trigger: HTMLElement | null): void {
  const active = document.activeElement
  if (active && active !== document.body && active.isConnected) return
  trigger?.focus()
}
watch(() => writing.showGoalSetting, (open, wasOpen) => {
  if (wasOpen && !open) void nextTick(() => restoreTriggerFocus(goalTriggerRef.value))
})
watch(showPomodoroSetting, (open, wasOpen) => {
  if (wasOpen && !open) void nextTick(() => restoreTriggerFocus(pomodoroTriggerRef.value))
})

/** Escape（仲裁栈层）：一次只关最上层弹层；与右侧面板/右键菜单同一条分发链，
 *  不再依赖「点外部」这一条鼠标专属出口 */
const unregisterEscapeLayer = registerEscapeLayer(() => {
  if (writing.showGoalSetting) {
    writing.showGoalSetting = false
    return true
  }
  if (showPomodoroSetting.value) {
    showPomodoroSetting.value = false
    return true
  }
  return false
})

onMounted(() => {
  document.addEventListener('click', onDocumentClick)
})

onUnmounted(() => {
  document.removeEventListener('click', onDocumentClick)
  unregisterEscapeLayer()
  // 闪烁窗口内卸载时清理定时器，避免回调在已卸载组件上执行
  if (flashTimer) {
    clearTimeout(flashTimer)
    flashTimer = null
  }
})
</script>

<style scoped>
.editor-status-bar {
  display: flex;
  min-height: 32px; /* 高度真源：宿主 EditorCanvas 不再 :deep 覆盖 */
  justify-content: space-between;
  align-items: center;
  padding: var(--ink-sp-1) var(--ink-sp-4);
  border-top: 1px solid var(--ink-border);
  font-size: var(--ink-fs-meta);
  color: var(--ink-text-sub);
  background: var(--ink-bg-sub);
  flex-shrink: 0;
  /* 中栏被双板挤压时按容器宽度逐级降级，替代永不触发的视口断点 */
  container-type: inline-size;
}
.editor-status-left,
.editor-status-center,
.editor-status-right {
  display: flex;
  min-width: 0;
  align-items: center;
  gap: var(--ink-sp-3);
}
.editor-status-item {
  display: inline-flex;
  align-items: center;
  gap: var(--ink-sp-1);
  white-space: nowrap;
}
/* 底栏里的可点 affordance（每日目标、番茄钟、打字机开关）原本只有 14~21px 高，
   低于 24px 舒适点击尺寸且彼此紧邻，密集操作时难点中。撑到 24px 高：底栏本身
   min-height 32px，容纳得下，不改变信息密度与视觉层级。 */
.daily-goal-trigger,
.pomodoro-timer,
.pomodoro-setting-trigger,
.typewriter-toggle {
  min-width: 24px;
  justify-content: center;
  min-height: 24px;
}
.editor-status-center { flex-shrink: 1; overflow: hidden; }
.editor-status-right { flex-shrink: 0; }
@container (max-width: 760px) { .status-lines { display: none; } }
@container (max-width: 560px) { .pomodoro-time { display: none; } }

/* ── Daily Goal ── */
.daily-goal-group {
  position: relative;
  display: inline-flex;
  flex-direction: column;
  align-items: stretch;
}
.daily-goal-trigger {
  cursor: pointer;
  user-select: none;
  border-radius: var(--ink-radius-micro);
  padding: 0 var(--ink-sp-0);
  transition: background var(--ink-duration-fast);
}
.daily-goal-trigger:hover {
  background: var(--ink-border-light);
}
.goal-ratio {
  color: var(--ink-text-sub);
  font-size: var(--ink-fs-micro);
}
.goal-check-icon {
  color: var(--ink-success);
  margin-left: var(--ink-sp-0);
}

/* Progress bar */
.daily-progress-bar {
  width: 100%;
  height: 2px;
  border-radius: var(--ink-radius-micro);
  background: var(--ink-border-light);
  overflow: hidden;
  margin-top: 1px;
}
.daily-progress-fill {
  height: 100%;
  border-radius: var(--ink-radius-micro);
  background: var(--ink-primary);
  transition: width var(--ink-duration-slow) ease;
}
.daily-progress-fill.is-complete {
  background: var(--ink-success);
}

/* Goal setting popover */
.goal-setting-popover {
  position: absolute;
  bottom: calc(100% + var(--ink-sp-2));
  left: 0;
  background: var(--ink-bg);
  border: 1px solid var(--ink-border);
  border-radius: var(--ink-radius-sm);
  padding: var(--ink-sp-2) var(--ink-sp-3);
  box-shadow: var(--ink-shadow-md);
  z-index: var(--ink-z-overlay);
  white-space: nowrap;
}
.goal-setting-label {
  display: block;
  font-size: var(--ink-fs-micro);
  color: var(--ink-text-sub);
  margin-bottom: var(--ink-sp-2);
}
.goal-setting-row {
  display: flex;
  align-items: center;
  gap: var(--ink-sp-1);
}
.goal-setting-input {
  width: 80px;
  padding: var(--ink-sp-0) var(--ink-sp-2);
  border: 1px solid var(--ink-border);
  border-radius: var(--ink-radius-xs);
  font-size: var(--ink-fs-base);
  color: var(--ink-text);
  background: var(--ink-bg);
  outline: none;
}
.goal-setting-input:focus {
  border-color: var(--ink-primary);
}
.goal-setting-unit {
  font-size: var(--ink-fs-sm);
  color: var(--ink-text-sub);
}
.goal-setting-btn {
  padding: var(--ink-sp-0) var(--ink-sp-2);
  border: none;
  border-radius: var(--ink-radius-xs);
  font-size: var(--ink-fs-sm);
  color: var(--ink-on-primary);
  background: var(--ink-primary);
  cursor: pointer;
  transition: background var(--ink-duration-fast);
}
.goal-setting-btn:hover {
  background: var(--ink-primary-hover);
}

/* ── Save State ── */
.save-state-saving {
  color: var(--ink-primary);
}
.save-state-saved {
  color: var(--ink-success);
}
.save-state-dirty {
  color: var(--ink-accent);
}

/* ── Typewriter Sound Toggle ── */
.typewriter-toggle {
  cursor: pointer;
  user-select: none;
  border-radius: var(--ink-radius-micro);
  padding: var(--ink-sp-0) var(--ink-sp-1);
  transition: background var(--ink-duration-fast), color var(--ink-duration-fast);
  color: var(--ink-text-sub);
}
.typewriter-toggle:hover {
  background: var(--ink-border-light);
}
.typewriter-toggle.active {
  color: var(--ink-primary);
}

/* ── Pomodoro Timer ── */
.pomodoro-timer {
  cursor: pointer;
  user-select: none;
  padding: 1px var(--ink-sp-2);
  border-radius: var(--ink-radius-pill);
  background: var(--ink-border-light);
  transition: background var(--ink-duration-fast) var(--ink-ease-out), transform var(--ink-duration-fast);
  font-variant-numeric: tabular-nums;
}
.pomodoro-timer:hover {
  background: var(--ink-border);
}
.pomodoro-timer:active {
  transform: scale(0.95);
}
.pomodoro-running {
  background: var(--ink-surface-tint);
  color: var(--ink-primary);
}
.pomodoro-break {
  background: var(--ink-surface-success);
  color: var(--ink-success);
}
.pomodoro-icon {
  margin-right: var(--ink-sp-1);
}
.pomodoro-time {
  font-weight: 500;
}
.pomodoro-completed {
  /* 闪烁总时长由 JS 侧 :style 绑定的 --pomodoro-flash-ms（C().pomodoro.completionFlashMs）承载，
     单次时长 = 总时长 / 3 次迭代；类移除定时器（triggerFlash）与动画共用同一配置源，
     constants 改动两侧自动同步，杜绝 JS/CSS 时长漂移 */
  animation: pomodoro-flash calc(var(--pomodoro-flash-ms) / 3) ease-in-out 3;
}
@keyframes pomodoro-flash {
  0%, 100% { opacity: 1; }
  50% { opacity: 0.35; }
}

/* ── Pomodoro Setting Popover（对齐 goal-setting-popover 的绝对定位样式） ── */
.pomodoro-group {
  position: relative;
  display: inline-flex;
  align-items: center;
  gap: var(--ink-sp-1);
}
.pomodoro-setting-trigger {
  cursor: pointer;
  user-select: none;
  color: var(--ink-text-sub);
  padding: 1px var(--ink-sp-1);
  border-radius: var(--ink-radius-micro);
  transition: background var(--ink-duration-fast), color var(--ink-duration-fast);
}
.pomodoro-setting-trigger:hover {
  background: var(--ink-border-light);
  color: var(--ink-text);
}
.pomodoro-setting-popover {
  position: absolute;
  bottom: calc(100% + var(--ink-sp-2));
  right: 0;
  background: var(--ink-bg);
  border: 1px solid var(--ink-border);
  border-radius: var(--ink-radius-sm);
  padding: var(--ink-sp-2) var(--ink-sp-3);
  box-shadow: var(--ink-shadow-md);
  z-index: var(--ink-z-overlay);
  white-space: nowrap;
}
.pomodoro-setting-label {
  display: block;
  font-size: var(--ink-fs-micro);
  color: var(--ink-text-sub);
  margin-bottom: var(--ink-sp-2);
}
.pomodoro-setting-row {
  display: flex;
  align-items: center;
  gap: var(--ink-sp-1);
}
.pomodoro-setting-row + .pomodoro-setting-row {
  margin-top: var(--ink-sp-2);
}
.pomodoro-setting-input {
  width: 64px;
  padding: var(--ink-sp-0) var(--ink-sp-2);
  border: 1px solid var(--ink-border);
  border-radius: var(--ink-radius-xs);
  font-size: var(--ink-fs-base);
  color: var(--ink-text);
  background: var(--ink-bg);
  outline: none;
}
.pomodoro-setting-input:focus {
  border-color: var(--ink-primary);
}
.pomodoro-setting-unit {
  font-size: var(--ink-fs-sm);
  color: var(--ink-text-sub);
}
.pomodoro-setting-btn {
  padding: var(--ink-sp-0) var(--ink-sp-2);
  border: none;
  border-radius: var(--ink-radius-xs);
  font-size: var(--ink-fs-sm);
  color: var(--ink-on-primary);
  background: var(--ink-primary);
  cursor: pointer;
  transition: background var(--ink-duration-fast);
}
.pomodoro-setting-btn:hover {
  background: var(--ink-primary-hover);
}
.pomodoro-setting-btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}
.pomodoro-setting-btn-ghost {
  color: var(--ink-text);
  background: var(--ink-border-light);
}
.pomodoro-setting-btn-ghost:hover {
  background: var(--ink-border);
}
</style>