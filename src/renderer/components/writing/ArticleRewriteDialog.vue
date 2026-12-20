<template>
  <n-modal
    v-model:show="visible"
    preset="card"
    title="文章重写设置"
    aria-label="文章重写设置"
    class="ink-modal-md"
    :mask-closable="false"
    :closable="!submitting"
    :close-on-esc="!submitting"
    @after-leave="handleClose"
  >
    <div class="rewrite-body">
      <!-- 风格 -->
      <fieldset class="rewrite-group">
        <legend class="rewrite-legend">风格</legend>
        <div class="rewrite-options">
          <label
            v-for="opt in styleOptions"
            :key="opt.value"
            class="rewrite-card"
            :class="{ active: writing.rewriteOptions.style === opt.value }"
          >
            <input
              type="radio"
              name="rewrite-style"
              :value="opt.value"
              :checked="writing.rewriteOptions.style === opt.value"
              @change="writing.rewriteOptions.style = opt.value"
            />
            <span class="rewrite-card-label">{{ opt.label }}</span>
            <span class="rewrite-card-hint">{{ opt.hint }}</span>
          </label>
        </div>
      </fieldset>

      <!-- 视角 -->
      <fieldset class="rewrite-group">
        <legend class="rewrite-legend">视角</legend>
        <div class="rewrite-options">
          <label
            v-for="opt in perspectiveOptions"
            :key="opt.value"
            class="rewrite-card"
            :class="{ active: writing.rewriteOptions.perspective === opt.value }"
          >
            <input
              type="radio"
              name="rewrite-perspective"
              :value="opt.value"
              :checked="writing.rewriteOptions.perspective === opt.value"
              @change="writing.rewriteOptions.perspective = opt.value"
            />
            <span class="rewrite-card-label">{{ opt.label }}</span>
            <span class="rewrite-card-hint">{{ opt.hint }}</span>
          </label>
        </div>
      </fieldset>

      <!-- 时态 -->
      <fieldset class="rewrite-group">
        <legend class="rewrite-legend">时态</legend>
        <div class="rewrite-options">
          <label
            v-for="opt in tenseOptions"
            :key="opt.value"
            class="rewrite-card"
            :class="{ active: writing.rewriteOptions.tense === opt.value }"
          >
            <input
              type="radio"
              name="rewrite-tense"
              :value="opt.value"
              :checked="writing.rewriteOptions.tense === opt.value"
              @change="writing.rewriteOptions.tense = opt.value"
            />
            <span class="rewrite-card-label">{{ opt.label }}</span>
            <span class="rewrite-card-hint">{{ opt.hint }}</span>
          </label>
        </div>
      </fieldset>

      <!-- 长度控制 -->
      <fieldset class="rewrite-group">
        <legend class="rewrite-legend">长度控制</legend>
        <div class="rewrite-options">
          <label
            v-for="opt in lengthOptions"
            :key="opt.value"
            class="rewrite-card"
            :class="{ active: writing.rewriteOptions.lengthControl === opt.value }"
          >
            <input
              type="radio"
              name="rewrite-length"
              :value="opt.value"
              :checked="writing.rewriteOptions.lengthControl === opt.value"
              @change="writing.rewriteOptions.lengthControl = opt.value"
            />
            <span class="rewrite-card-label">{{ opt.label }}</span>
            <span class="rewrite-card-hint">{{ opt.hint }}</span>
          </label>
        </div>
        <div
          v-if="writing.rewriteOptions.lengthControl === 'custom'"
          class="rewrite-slider-area"
        >
          <n-slider
            :value="writing.rewriteOptions.customLengthPercent ?? CUSTOM_LENGTH_DEFAULT"
            :min="CUSTOM_LENGTH_MIN"
            :max="CUSTOM_LENGTH_MAX"
            :step="5"
            :format-tooltip="(v: number) => `${v}%`"
            @update:value="(v: number) => { writing.rewriteOptions.customLengthPercent = v }"
          />
          <span class="rewrite-slider-label">
            {{ writing.rewriteOptions.customLengthPercent ?? CUSTOM_LENGTH_DEFAULT }}%
          </span>
        </div>
      </fieldset>
    </div>

    <template #footer>
      <n-button :disabled="submitting" @click="handleCancel">取消</n-button>
      <n-button type="primary" :disabled="!canSubmit" :loading="submitting" @click="handleConfirm">开始重写</n-button>
    </template>
  </n-modal>
</template>

<script setup lang="ts">
import { describeThrown } from '../../utils/errors'
import { computed, ref } from 'vue'
import { useMessage } from 'naive-ui'
import type { ArticleRewriteOptions } from '@shared/types/writing'
import { buildArticleRewriteInstruction, customLengthMin, customLengthMax, customLengthDefault } from '@shared/article-rewrite'
import { C } from '@shared/app-config'
import { useWritingStore } from '../../stores/writing'
import { useEditorStore } from '../../stores/editor'
import { useFloatingAssistantStore } from '../../stores/floatingAssistant'
import { useAiModeStore } from '../../stores/aiMode'
import { useEscapeClose } from '../../composables/useEscapeClose'

const message = useMessage()
// 滑块约束域（真源 constants articleRewrite.customLength*，shared 惰性函数取值）
const CUSTOM_LENGTH_MIN = customLengthMin()
const CUSTOM_LENGTH_MAX = customLengthMax()
const CUSTOM_LENGTH_DEFAULT = customLengthDefault()

interface StyleOption {
  value: ArticleRewriteOptions['style']
  label: string
  hint: string
}

interface PerspectiveOption {
  value: ArticleRewriteOptions['perspective']
  label: string
  hint: string
}

interface TenseOption {
  value: ArticleRewriteOptions['tense']
  label: string
  hint: string
}

interface LengthOption {
  value: ArticleRewriteOptions['lengthControl']
  label: string
  hint: string
}

const writing = useWritingStore()
const editor = useEditorStore()
const aiMode = useAiModeStore()
const floating = useFloatingAssistantStore()

const visible = computed({
  get: () => writing.rewriteDialogOpen,
  set: (v: boolean) => { writing.rewriteDialogOpen = v },
})
// 打开且非提交中：Esc 由仲裁栈先关本层（宿主分发器不会把按键让给 naive 的 modal）
useEscapeClose(() => visible.value && !submitting.value, () => { visible.value = false })

/* 选择卡片 label/hint 与 shared/article-rewrite.ts 的 *_LABELS 是有意双轨文案：
   卡片 label 求短（如「华丽」），LABELS 用于指令摘要求完整（如「华丽优美」）。
   修改任一侧文案时注意展示与指令摘要的语义对应，扩展枚举值须同步 shared 侧 Record（编译期穷尽检查）。 */
const styleOptions: StyleOption[] = [
  { value: 'preserve', label: '保持原意', hint: '不改变原文风格' },
  { value: 'ornate', label: '华丽', hint: '丰富修饰与修辞' },
  { value: 'concise', label: '简洁', hint: '精炼句式，去除冗余' },
  { value: 'modern', label: '现代', hint: '明快直接的白话风格' },
  { value: 'classic', label: '古典', hint: '厚重的文学性表达' },
]

const perspectiveOptions: PerspectiveOption[] = [
  { value: 'preserve', label: '保持', hint: '不改变当前视角' },
  { value: 'first-person', label: '第一人称', hint: '以「我」展开叙述' },
  { value: 'third-person', label: '第三人称', hint: '以「他/她」展开叙述' },
  { value: 'omniscient', label: '全知视角', hint: '上帝视角，洞悉一切' },
]

const tenseOptions: TenseOption[] = [
  { value: 'preserve', label: '保持', hint: '不改变当前时态' },
  { value: 'present', label: '现在时', hint: '使用现在时叙述' },
  { value: 'past', label: '过去时', hint: '使用过去时叙述' },
]

const lengthOptions: LengthOption[] = [
  { value: 'preserve', label: '保持', hint: '不改变篇幅' },
  { value: 'shorten', label: '缩短', hint: '精简至约 50%' },
  { value: 'expand', label: '扩展', hint: '扩展至约 150%' },
  { value: 'custom', label: '自定义', hint: '手动指定百分比' },
]

const submitting = ref(false)

/** 供悬浮窗对话展示的重写指令摘要：与主进程发给模型的指令共用 buildArticleRewriteInstruction 单一来源，杜绝标签/首行文案双写漂移 */
const rewritePromptText = computed(() => buildArticleRewriteInstruction(writing.rewriteOptions))
const canSubmit = computed(() => {
  const activeTab = editor.tabs.find(t => t.id === editor.activeTabId)
  return Boolean(activeTab?.path)
})

/** 按文件路径解析对应目录映射代理（与悬浮助手一致）；未命中时回退到通用代理 */
async function resolveAgentForPath(path: string): Promise<string> {
  try {
    const result = await window.inkmind.agent.resolveByPath({ path })
    if (result.agentId) return result.agentId
  } catch (e) {
    console.warn('[ArticleRewrite] 目录映射解析失败，回退通用代理:', e)
  }
  return C().agents.novelGeneralId
}

/** 「任务已提交但绑定窗口内切换了文件」的用户可见提示：
 *  提交前 currentPath 复核与 adopt 前 boundPath 复核两处共用同一文案，杜绝双写漂移 */
const SWITCHED_FILE_WARNING = '文章重写任务已提交，但期间已切换文件，结果将不在悬浮窗中跟踪（可在对应文件的版本历史中查看本次改动）。'

async function handleConfirm() {
  if (submitting.value) return
  const activeTab = editor.tabs.find(t => t.id === editor.activeTabId)
  if (!activeTab?.path) return
  if (floating.hasActiveTask || (aiMode.activeMode && aiMode.activeMode !== 'assistant')) {
    message.warning(C().uiMessages.aiMutexEntry)
    return
  }

  // 先提交任务，成功后再绑定悬浮窗：避免提交失败时残留一个无任务的绑定；
  // submitting 防双击重复提交（floating.hasActiveTask 要到 adoptTask 之后才为真，拦不住提交窗口期）
  submitting.value = true
  let response: Awaited<ReturnType<typeof writing.submitArticleRewrite>>
  let promptText = ''
  try {
    const agentId = await resolveAgentForPath(activeTab.path)
    // 提交前同刻快照重写摘要：submitArticleRewrite 成功即关闭弹窗，after-leave 会重置选项，晚读只会得到默认文案
    promptText = rewritePromptText.value
    // 先登记待收编预期：主进程受理后事件可能早于 IPC 响应到达，分流层按此自动收编避免早到终态丢失
    floating.expectTaskAdoption(activeTab.path, promptText)
    response = await writing.submitArticleRewrite(activeTab.path, agentId)
  } catch (e) {
    floating.cancelExpectedAdoption()
    void window.inkmind.log.write('error', `文章重写提交失败: ${e}`, 'article-rewrite')
    message.error(describeThrown(e, '文章重写提交失败'))
    submitting.value = false
    return
  }
  // 提交成功后绑定/接管单独兜底：任务已在主进程运行，此阶段失败不得报「提交失败」误导用户。
  // TOCTOU 复核为有意设计（注释固化）：绑定跨多段 await，切标签竞态无法根除，
  // 只能以「提交前 currentPath + adopt 前 boundPath」双重复核收敛窗口；
  // 复核通过后仍存在的极小窗口内任务照常运行，仅浮窗跟踪落空，无数据损坏
  try {
    // submit IPC 窗口内切换标签的重读守卫：EditorLayout watch(activeTab?.path) 已把浮窗绑到
    // 新标签，此处若仍 bindToTab(旧path) 会把绑定改回旧文件并骗过下方 boundPath 复核，
    // 破坏「绑定永远跟随当前活动标签」不变式——重读当前活动标签，不一致时跳过绑定与 adopt
    const currentPath = editor.tabs.find(t => t.id === editor.activeTabId)?.path
    if (currentPath !== activeTab.path) {
      message.warning(SWITCHED_FILE_WARNING)
    } else {
      // 复用悬浮窗助手的写文件交互：绑定当前文件后以悬浮任务登记重写结果
      await floating.bindToTab(activeTab.path)
      // adopt 前复核 boundPath 仍指向提交的文件：bindToTab 的 resolveByPath IPC 窗口内切换标签
      // 会被 EditorLayout 绑定联动改写 boundPath，adoptTask 无路径校验，会把任务登记进错误文件的浮窗会话
      if (response?.taskId && floating.boundPath === activeTab.path) {
        // openDock：开始一次新的使用（清空上一轮对话与状态展示），随后由 adoptTask 登记本轮任务
        floating.openDock()
        // adoptTask 返回 boolean：hasActiveTask 守卫命中（预检后→adopt 前的数段 await 期间
        // 他任务抢先激活的窄窗口）时返回 false，弹可见提示闭环；任务本身已在主进程运行，
        // 结果仍可在版本历史中查看，仅浮窗跟踪落空，无数据损坏
        // 早到事件可能已按待收编预期完成收编（isFloatingTask 为真），此时不重复登记
        if (!floating.isFloatingTask(response.taskId) && !floating.adoptTask(response.taskId, promptText)) {
          message.warning('文章重写任务已提交，但悬浮窗正被其他任务占用，结果可在聊天消息的文件变更卡或版本历史中查看。')
        }
      } else {
        // 复核失败（IPC 窗口内切标签）：任务已在主进程运行但未登记进浮窗，
        // 其事件将落入 chat store 缓冲并在 DONE 时按孤儿任务丢弃；给用户可见反馈
        message.warning(SWITCHED_FILE_WARNING)
      }
    }
  } catch (e) {
    void window.inkmind.log.write('error', `文章重写悬浮窗绑定失败: ${e}`, 'article-rewrite')
    message.warning('文章重写任务已提交，但悬浮窗绑定失败，结果可能无法在悬浮窗中跟踪。')
  } finally {
    // 提交收尾：无论成功/复核失败都撤销待收编预期，防后续无关任务被旧预期误收编
    floating.cancelExpectedAdoption()
    submitting.value = false
  }
}

function handleCancel() {
  // 提交在途时取消意图会被静默忽略（任务照常提交并 adoptTask）：入口已禁用，此处为守卫兜底
  if (submitting.value) return
  writing.rewriteDialogOpen = false
}

function handleClose() {
  writing.resetRewriteOptions()
}
</script>

<style scoped>
.rewrite-body {
  display: grid;
  gap: var(--ink-sp-4);
  max-height: 62vh;
  overflow: auto;
  padding-right: var(--ink-sp-1);
}

.rewrite-group {
  margin: 0;
  padding: 0;
  border: 0;
}

.rewrite-legend {
  margin-bottom: var(--ink-sp-2);
  padding: 0;
  color: var(--ink-text);
  font-size: var(--ink-fs-base);
  font-weight: 600;
}

.rewrite-options {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(112px, 1fr));
  gap: var(--ink-sp-2);
}

.rewrite-card {
  position: relative;
  display: grid;
  gap: var(--ink-sp-0);
  padding: var(--ink-sp-2);
  border: 1px solid var(--ink-line);
  border-radius: var(--ink-radius-md);
  background: var(--ink-panel-sub);
  cursor: pointer;
  transition: border-color var(--ink-duration-fast) var(--ink-ease-out),
    background var(--ink-duration-fast) var(--ink-ease-out);
}

.rewrite-card:hover {
  border-color: var(--ink-accent-line);
  background: var(--ink-surface-hover);
}

.rewrite-card.active {
  border-color: var(--ink-accent);
  background: var(--ink-accent-soft);
}

/* radio 本体视觉隐藏（opacity: 0），键盘 Tab 焦点落在 input 上：
   以 :focus-within 在卡片上呈现可见焦点环，保证键盘可达性 */
.rewrite-card:focus-within {
  border-color: var(--ink-accent-line);
  outline: 2px solid var(--ink-accent);
  outline-offset: 2px;
}

.rewrite-card input {
  position: absolute;
  opacity: 0;
  pointer-events: none;
}

.rewrite-card-label {
  color: var(--ink-text);
  font-size: var(--ink-fs-sm);
  font-weight: 600;
}

.rewrite-card-hint {
  color: var(--ink-text-sub);
  font-size: var(--ink-fs-micro);
}

.rewrite-slider-area {
  display: flex;
  align-items: center;
  gap: var(--ink-sp-3);
  margin-top: var(--ink-sp-2);
  padding: 0 var(--ink-sp-1);
}

.rewrite-slider-area :deep(.n-slider) {
  flex: 1;
}

.rewrite-slider-label {
  color: var(--ink-accent);
  font-size: var(--ink-fs-base);
  font-weight: 700;
  min-width: var(--ink-sp-8);
  text-align: right;
}
</style>
