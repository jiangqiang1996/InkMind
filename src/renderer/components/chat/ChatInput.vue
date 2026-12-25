<template>
  <div class="chat-input">
    <div class="input-row">
      <div ref="inputWrapRef" class="input-wrap">
        <!-- 斜杠智能提示：内置命令（/compact）+ /技能名（只列出当前代理可用的技能） -->
        <div v-if="slashItems && !isDisabled" id="chat-slash-menu" class="slash-menu" role="listbox" aria-label="命令与技能提示">
          <div class="slash-menu-header">命令与技能 · {{ currentAgent?.label ?? '' }}（↑↓ 选择，Enter/Tab 补全，Esc 关闭）</div>
          <button
            v-for="(item, idx) in slashItems"
            :id="`chat-slash-option-${idx}`"
            :key="`${item.kind}:${item.id}`"
            type="button"
            class="slash-item"
            :class="{ active: idx === slashIndex }"
            role="option"
            :aria-selected="idx === slashIndex"
            @mousedown.prevent
            @click="selectSlashItem(item)"
          >
            <span class="slash-cmd">/{{ item.id }}</span>
            <span class="slash-name">{{ item.name }}</span>
            <span v-if="item.description" class="slash-desc">{{ item.description }}</span>
          </button>
        </div>
        <n-input
          ref="inputRef"
          v-model:value="messageText"
           type="textarea"
           :bordered="false"
           :autosize="{ minRows: inputMinRows, maxRows: inputMaxRows }"
           :placeholder="placeholder"
           :disabled="isDisabled"
           :maxlength="maxlength"
           :show-count="showCount"
           class="chat-textarea"
          role="combobox"
          aria-autocomplete="list"
          :aria-expanded="slashItems !== null && !isDisabled"
          :aria-controls="slashItems !== null && !isDisabled ? 'chat-slash-menu' : undefined"
          :aria-activedescendant="slashItems && slashItems.length > 0 ? `chat-slash-option-${slashIndex}` : undefined"
          @keydown="handleKeydown"
        />
      </div>
    </div>
    <!-- 底部工具行（对齐官方 composer 的 Input_Bottom chrome：左侧档位、右侧发送）：
         审批方式是**输入侧档位**，落在这里而不是面板表头；菜单向上弹，紧贴输入框下沿 -->
    <div class="input-footer">
      <ChatApprovalSelect />
      <div class="input-actions">
        <div class="send-group">
          <n-button
            type="primary"
            :disabled="!canSend || submitting"
            :loading="submitting"
            :bordered="false"
            class="send-btn"
            :aria-label="resolvedSendAriaLabel"
            @click="handleSend('steer')"
          >
            <n-icon><Send /></n-icon>
          </n-button>
          <!-- 运行态发送方式菜单：主钮点击=插话（默认），菜单可显式选择排队发送 -->
          <n-dropdown
            v-if="isRunning"
            trigger="click"
            placement="top-end"
            :options="deliveryOptions"
            :disabled="!canSend"
            @select="handleDeliverySelect"
          >
            <n-button
              :bordered="false"
              class="delivery-btn"
              :disabled="!canSend"
              :aria-label="deliveryMenuLabel"
              :title="deliveryMenuLabel"
            >
              <n-icon><ChevronDown /></n-icon>
            </n-button>
          </n-dropdown>
        </div>
        <n-button
          v-if="showAbortButton"
          type="info"
          :bordered="false"
          class="abort-btn"
          :aria-label="abortAriaLabel"
          @click="handleAbort"
        >
          <n-icon><PlayerPause /></n-icon>
        </n-button>
      </div>
    </div>
    <!-- 运行态发送方式提示：Enter=插话（下一步送达）、Ctrl+Enter=排队（本轮结束后送达） -->
    <div v-if="isRunning" class="delivery-hint" role="note">{{ deliveryHint }}</div>
  </div>
</template>

<script setup lang="ts">
import { shortcut } from '@renderer/utils/shortcut'
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import { Send, PlayerPause, ChevronDown } from '@vicons/tabler'
import type { ChatState, PendingDelivery } from '@shared/types'
import { SESSION_COMMANDS, type AgentMeta, type AgentRunCommandRequest, type SessionCommand } from '@shared/types/agent'
import type { SkillManifest } from '@shared/types/skills'
import { C, compiledRegex } from '@shared/app-config'
import { useChatStore } from '../../stores/chat'
import { useEditorStore } from '../../stores/editor'
import { runBuiltinCommand } from '../../composables/useBuiltinCommand'
import { discreteMessage } from '../../composables/discrete'
import { isImeComposing } from '../../utils/ime'
import { readChatDraft, writeChatDraft } from '../../utils/chat-drafts'
import ChatApprovalSelect from './ChatApprovalSelect.vue'

interface Props {
  chatState: ChatState
  currentAgent: AgentMeta | null
  skills?: readonly SkillManifest[]
  sendHandler?: (text: string, delivery: PendingDelivery) => Promise<boolean>
  placeholder?: string
  maxlength?: number
  showCount?: boolean
  inputMinRows?: number
  inputMaxRows?: number
  showBuiltinCommands?: boolean
  sendAriaLabel?: string
  abortAriaLabel?: string
  /** 受控预填请求（父级持有状态；全局助手走这条，消费后经 prefill-consumed 由父级清空） */
  prefillRequest?: { text: string; seq: number } | null
  /** 未发送草稿槽位（同窗口内宿主卸载/重挂时恢复；缺省单槽，两个宿主各自传稳定键） */
  draftKey?: string
}

const props = withDefaults(defineProps<Props>(), {
  placeholder: '',
  // 与主进程 AGENT_CHAT 的 requireString 上限同源：输入侧先截断，避免发送后只收到通用「对话内容无效」
  maxlength: () => C().validation.chatTextMaxLength,
  showCount: false,
  inputMinRows: 3,
  inputMaxRows: 8,
  showBuiltinCommands: true,
  sendAriaLabel: '发送消息',
  abortAriaLabel: '中止生成',
  prefillRequest: undefined,
  draftKey: 'chat',
})

const emit = defineEmits<{
  abort: []
  /** 受控预填已被消费（父级据此清空 prefillRequest，保持单次消费语义） */
  'prefill-consumed': []
}>()

const chatStore = useChatStore()
// 工作台当前打开的可编辑文件：随每次发送作为 sourcePath 上报。主进程据此在本轮任务开始时
// 登记该文件基线（漂移即拒绝），AI 才能安全修改用户正在看的文件——否则未登记目标一律按
// 「本轮开始时不存在」处理，对已存在文件的写入全被 CAS 拒绝（模型只会看到「文件已被改动」）。
// 列表窗全局助手没有打开的标签 → 自然为空；视觉标签（diff/图片）不是文件编辑目标，同样跳过。
const editorStore = useEditorStore()
function activeSourcePath(): string | undefined {
  return editorStore.activeFilePath
}
const messageText = ref(readChatDraft(props.draftKey))
// 输入即入草稿槽：宿主卸载（切历史会话/关助手面板）后重挂原样恢复；清空即删除条目
watch(messageText, value => writeChatDraft(props.draftKey, value))
// 槽位切换（宿主换会话/代理）：先保存旧槽，再载入新槽——不把 A 的草稿带进 B
watch(() => props.draftKey, (next, previous) => {
  writeChatDraft(previous, messageText.value)
  messageText.value = readChatDraft(next)
})
const inputRef = ref<{ focus: () => void } | null>(null)
/** 提交在途闸：IPC round-trip 期间输入框不禁用（运行态允许插话），但同一次提交不得因双击/回车
 *  连发被当成两条消息（第二次会在 chatState 已置 sending 后走插话分支，模型收到两份同样指令）。 */
const submitting = ref(false)
const slashIndex = ref(0)
const slashDismissed = ref(false)

// 输入框仅在无代理时禁用：sending/streaming 期间用户可继续打字并发送（补充消息排入追问队列，
// 模型在当前轮收尾后的下一轮消费），也可随时点中止叫停。
// chat store 保证所有异常路径（发送失败/流式错误/中止/会话切换/排队被拒）
// 都会把 chatState 置回 error/aborted/idle/done，不会永久卡在 sending/streaming
const isDisabled = computed(() => !props.currentAgent)

const placeholder = computed(() => {
  if (props.placeholder) return props.placeholder
  if (!props.currentAgent) {
    return '请先选择代理'
  }
  return `与${props.currentAgent.label}对话，Enter 发送，Shift+Enter 换行；输入 / 调用命令与技能...`
})

const canSend = computed(() => {
  return props.currentAgent !== null && messageText.value.trim().length > 0
})

// 发送钮常驻（空闲=发送、运行态=插话发送，按钮语义由 sendAriaLabel 区分）；中止钮仅在途时出现
const showAbortButton = computed(() => props.chatState === 'sending' || props.chatState === 'streaming')
/** 运行态：存在可插话/排队的宿主任务（发送方式菜单与提示行仅此时出现） */
const isRunning = computed(() => props.chatState === 'sending' || props.chatState === 'streaming')
const resolvedSendAriaLabel = computed(() => isRunning.value ? C().uiMessages.deliverySteerSend : props.sendAriaLabel)
const deliveryMenuLabel = computed(() => C().uiMessages.deliveryMenuLabel)
const deliveryHint = computed(() => C().uiMessages.deliveryHint)
/** 发送方式菜单项：插话（默认）/ 排队 / 结束后发送；键位提示与提示行同源 */
const deliveryOptions = computed(() => [
  { key: 'steer', label: `${C().uiMessages.deliverySteerSend}（Enter）` },
  { key: 'queue', label: `${C().uiMessages.deliveryQueueSend}（${shortcut('Ctrl+Enter')}）` },
  { key: 'after', label: C().uiMessages.deliveryAfterSend },
])
function handleDeliverySelect(key: string): void {
  void handleSend(key === 'queue' ? 'queue' : key === 'after' ? 'after' : 'steer')
}

// ── 斜杠命令与技能智能提示 ──
/** 内置命令文案真源 = constants.json commands.slashBuiltins；id 以 shared/types/agent 的
 *  SESSION_COMMANDS（主进程 agent:command-run 同一白名单）收窄——覆盖层混入未知 id 时静默剔除 */
const BUILTIN_COMMANDS: Array<{ id: SessionCommand; name: string; description: string }> =
  C().commands.slashBuiltins.flatMap(cmd => {
    const id = SESSION_COMMANDS.find(name => name === cmd.id)
    return id ? [{ id, name: cmd.name, description: cmd.description }] : []
  })
type SlashEntry = { kind: 'command' | 'skill'; id: string; name: string; description: string }
const slashItems = computed<SlashEntry[] | null>(() => {
  if (slashDismissed.value) return null
  const value = messageText.value
  if (!value.startsWith('/')) return null
  const firstWhitespace = value.search(/\s/) // 任意空白（空格/换行）都视为命令词结束，覆盖 Shift+Enter 换行
  if (firstWhitespace >= 0) return null // 命令词已敲完，进入参数输入阶段
  const token = value.slice(1).toLowerCase()
  const commands: SlashEntry[] = props.showBuiltinCommands
    ? BUILTIN_COMMANDS
      .filter(cmd => !token || cmd.id.includes(token) || cmd.name.includes(token))
      .map(cmd => ({ kind: 'command', id: cmd.id, name: cmd.name, description: cmd.description }))
    : []
  const availableSkills = props.skills ?? chatStore.skillsForAgent
  const skills: SlashEntry[] = availableSkills
    .filter(skill => !token || skill.id.toLowerCase().includes(token) || skill.name.toLowerCase().includes(token))
    .map(skill => ({ kind: 'skill', id: skill.id, name: skill.name, description: skill.description }))
  const merged = [...commands, ...skills]
  // 空结果不渲染空菜单：[] 是 truthy，会让 listbox 以「展开但无选项」的形态出现，
  // 并让 ↑/↓/Enter 被一个没有任何命令的菜单拦截（技能清单异步加载未回时尤其明显）。
  return merged.length > 0 ? merged : null
})

watch(messageText, () => {
  slashIndex.value = 0
  // dismissed 复位条件（有意设计，注释固化）：Esc 的关闭语义绑定「当前斜杠命令词」——
  // 文本仍以 / 开头时命令词内继续编辑不复活菜单（避免打断输入）；一旦删除前导 /
  // （文本不再以 / 开头）即视为离开命令语境并复位，此后重新键入 / 菜单恢复。
  // selectSlashItem 选中后的手动复位保证补全不被旧 dismissed 状态影响
  if (!messageText.value.startsWith('/')) slashDismissed.value = false
})

// 菜单外点关闭：打开期间监听 document pointerdown，点击落在输入区（含菜单本体）之外
// 即置 dismissed 收起；菜单项自带 @mousedown.prevent 且位于输入区内，不受此监听误伤
const inputWrapRef = ref<HTMLElement | null>(null)
function handleDocumentPointerDown(event: MouseEvent) {
  if (!slashItems.value) return
  const wrap = inputWrapRef.value
  if (wrap && event.target instanceof Node && wrap.contains(event.target)) return
  slashDismissed.value = true
}
onMounted(() => document.addEventListener('pointerdown', handleDocumentPointerDown))
onUnmounted(() => document.removeEventListener('pointerdown', handleDocumentPointerDown))

function selectSlashItem(item: SlashEntry) {
  messageText.value = `/${item.id} `
  slashDismissed.value = false
  void nextTick(() => inputRef.value?.focus())
}

// 预填请求消费（单次消费语义）：面板收起时请求先行挂起，本组件挂载后的 immediate watch 兜住迟到消费；
// 填入草稿并聚焦，用户可编辑后再发送（不代发）。
// 通道分权：父级传入 prefillRequest（含显式 null = 受控）时优先走父级通道并由父级清空；
// 未提供（undefined）时回落 chat store（小说窗口右栏现状）
function consumePrefill() {
  // 文本非空才回填草稿；空文本是「只聚焦输入框」的轻量请求（如顶栏「问 AI」），不得清掉已有草稿
  const applyPrefill = (request: { text: string }): void => {
    if (request.text !== '') messageText.value = request.text
    void nextTick(() => inputRef.value?.focus())
  }
  if (props.prefillRequest !== undefined) {
    const request = props.prefillRequest
    if (!request) return
    emit('prefill-consumed')
    applyPrefill(request)
    return
  }
  // 外部发送宿（sendHandler）与 chat store 无预填契约，不再回落读取
  if (props.sendHandler) return
  const request = chatStore.prefillRequest
  if (!request) return
  chatStore.clearPrefill()
  applyPrefill(request)
}
watch(() => [props.prefillRequest, chatStore.prefillRequest], consumePrefill, { immediate: true })

/** 内置命令执行：输出经 chat store 以转录消息插入消息流；失败弹中文 toast 并保留输入草稿。
 *  返回 true 表示已受理（输入框可清空） */
async function runSlashCommand(rawText: string, command: AgentRunCommandRequest['command'], input?: string): Promise<boolean> {
  return runBuiltinCommand(chatStore, rawText, command, input)
}

async function handleSend(delivery: PendingDelivery = 'steer') {
  // 提交在途闸：await 期间输入框仍可编辑（运行态插话是产品能力），但同一次提交的重复触发
  // （双击发送/按住回车键重复）必须被吞掉——第二次调用时 chatState 已同步进入 sending，
  // 会被当成插话再推一条同样的用户消息。
  if (submitting.value) return
  // canSend 已含 trim().length > 0，且与下方 trim 之间无异步间隙，空文本不可能到达，无需再判 !text
  if (!canSend.value) return
  const text = messageText.value.trim()
  // 内置斜杠命令（/compact）不能排队：它们走命令面而非对话轮，等当前轮结束再执行没有语义。
  // 只在宿主提供内置命令面时成立：列表窗（showBuiltinCommands=false）里 /compact 是普通文本，
  // 按内置命令拦截会让用户永远无法排队以这个词开头的提示词。
  const commandMatch = compiledRegex(C().validation.slashCommandPattern).exec(text)
  const builtinId = commandMatch?.[1].toLowerCase()
  const builtinCommand = props.showBuiltinCommands && builtinId !== undefined
    ? BUILTIN_COMMANDS.find(cmd => cmd.id === builtinId)
    : undefined
  if (delivery !== 'steer' && builtinCommand) {
    discreteMessage?.warning(C().uiMessages.commandCannotQueue)
    return
  }
  submitting.value = true
  try {
    if (props.sendHandler) {
      const accepted = await props.sendHandler(text, delivery)
      if (accepted && messageText.value.trim() === text) messageText.value = ''
      void nextTick(() => inputRef.value?.focus())
      return
    }
    // 内置斜杠命令（/compact）不走对话链路：命令面由主进程直接处理，输出以转录消息插入消息流
    if (builtinCommand && commandMatch) {
      // 与下方 sendMessage 清空守卫同款：await 期间输入框未禁用，用户续敲的内容不得被整体清空——
      // 仅当输入仍是已发送文本时才清空（命令受理但草稿已被改动时保留草稿）
      if (await runSlashCommand(text, builtinCommand.id, commandMatch[2]?.trim() || undefined)
        && messageText.value.trim() === text) {
        messageText.value = ''
      }
      void nextTick(() => inputRef.value?.focus())
      return
    }
    // 发送被受理才清空输入框：互斥占用/无代理等守卫早退时保留用户草稿（与悬浮助手 handleSend 一致）；
    // await 期间输入框未禁用，用户继续敲入的内容不得被整体清空——仅当输入仍是已发送文本时清空
    if (await chatStore.sendMessage(text, { sourcePath: activeSourcePath() }, undefined, false, delivery) && messageText.value.trim() === text) {
      messageText.value = ''
    }
    void nextTick(() => inputRef.value?.focus())
  } finally {
    submitting.value = false
  }
}

function handleAbort() {
  emit('abort')
  // 中止按钮随流式态消失：不还焦点，键盘用户下一次键入会落到 body 上
  void nextTick(() => inputRef.value?.focus())
}

function handleKeydown(ke: KeyboardEvent) {
  if (isImeComposing(ke)) return
  // Ctrl/Cmd+Enter=排队发送：优先于斜杠补全菜单（菜单打开时先收起再发送，与提示行承诺一致）
  if ((ke.ctrlKey || ke.metaKey) && ke.key === 'Enter' && !ke.shiftKey) {
    ke.preventDefault()
    slashDismissed.value = true
    void handleSend('queue')
    return
  }
  // 斜杠菜单打开时接管 ↑↓/Enter/Tab/Esc
  if (slashItems.value) {
    if (ke.key === 'ArrowDown' && slashItems.value.length) {
      ke.preventDefault()
      slashIndex.value = (slashIndex.value + 1) % slashItems.value.length
      return
    }
    if (ke.key === 'ArrowUp' && slashItems.value.length) {
      ke.preventDefault()
      slashIndex.value = (slashIndex.value - 1 + slashItems.value.length) % slashItems.value.length
      return
    }
    if ((ke.key === 'Enter' || ke.key === 'Tab') && !ke.shiftKey && slashItems.value.length) {
      ke.preventDefault()
      selectSlashItem(slashItems.value[Math.min(slashIndex.value, slashItems.value.length - 1)])
      return
    }
    if (ke.key === 'Escape') {
      ke.preventDefault()
      slashDismissed.value = true
      return
    }
    // 零匹配的空菜单只接管 Esc；Enter 等按键放行到下方正常发送逻辑
    if (slashItems.value.length) return
  }
  if (ke.key !== 'Enter' || ke.shiftKey) return
  ke.preventDefault()
  void handleSend('steer')
}
</script>

<style scoped>
.chat-input {
  padding: 8px;
  border: 1px solid var(--ink-border);
  border-radius: 14px;
  background: var(--ink-surface-card);
  transition: border-color var(--ink-duration-fast), box-shadow var(--ink-duration-fast);
}
.chat-input:focus-within {
  border-color: var(--ink-accent-line);
  box-shadow: 0 0 0 3px var(--ink-focus-ring);
}
.input-row { display: flex; align-items: flex-end; gap: var(--ink-sp-2); }
.input-wrap { position: relative; flex: 1 1 auto; min-width: 0; }
.chat-textarea.n-input { background: transparent; box-shadow: none; }
.chat-textarea :deep(.n-input-wrapper) { padding-inline: 5px; }
.chat-textarea :deep(.n-input__textarea-el) { resize: none; }
/* naive-ui 的 placeholder 是独立绝对定位覆盖层（原生 ::placeholder 已被其置透明），
   显隐只看值空与 IME 合成、不看焦点，空值聚焦时光标与 placeholder 同屏。
   聚焦态类 .n-input--focus 与 .chat-textarea 同在 n-input 根元素：同元素复合后 :deep 收覆盖层，失焦恢复提示 */
.chat-textarea.n-input--focus :deep(.n-input__placeholder) { display: none; }
/* 底部工具行：左 = 输入侧档位（审批方式），右 = 发送/中止（与官方 composer 的
   Input_Bottom chrome 同构：档位贴左、动作贴右，同一水平带） */
.input-footer {
  display: flex;
  align-items: center;
  gap: var(--ink-sp-2);
  margin-top: var(--ink-sp-2);
  min-width: 0;
}
.input-actions { display: flex; flex: 0 0 auto; align-items: center; gap: var(--ink-sp-1); margin-left: auto; }
.send-group { display: flex; align-items: center; gap: 2px; }
.delivery-btn {
  display: grid;
  width: 22px;
  background: transparent;
  height: 32px;
  border: 0;
  place-items: center;
  padding: 0;
  border-radius: var(--ink-radius-md);
  color: var(--ink-text-sub);
}
.delivery-btn:hover { background: var(--ink-surface-hover); color: var(--ink-accent); }
.delivery-hint { margin-top: var(--ink-sp-2); color: var(--ink-text-disabled); font-size: var(--ink-fs-micro); }
.send-btn,
.abort-btn {
  display: grid;
  width: 32px;
  height: 32px;
  border: 0;
  place-items: center;
  padding: 0;
  border-radius: 50%;
}
/* 发送钮 = 实心主色块（与主按钮同一品牌动作层，不再叠加金色渐变与辉光） */
.send-btn { border-color: transparent; background: var(--ink-primary); color: var(--ink-on-primary); box-shadow: var(--ink-shadow-xs); }
.send-btn:hover { background: var(--ink-primary-hover); transform: translateY(-1px); }
.send-btn:disabled { border-color: transparent; background: var(--ink-line-strong); box-shadow: none; color: var(--ink-text-disabled); transform: none; }
.abort-btn { border-color: transparent; background: var(--ink-surface-error); color: var(--ink-error); }
.abort-btn:hover { background: var(--ink-surface-error-strong); }

/* ── 斜杠技能菜单 ── */
.slash-menu {
  position: absolute;
  z-index: var(--ink-z-dropdown);
  bottom: calc(100% + var(--ink-sp-2));
  left: 0;
  right: 0;
  max-height: 260px;
  overflow: auto;
  border: 1px solid var(--ink-line-strong);
  border-radius: var(--ink-radius-md);
  background: var(--ink-panel-raised);
  box-shadow: var(--ink-shadow-md);
  backdrop-filter: blur(var(--ink-panel-blur));
}
.slash-menu-header { padding: var(--ink-sp-2) var(--ink-sp-3) var(--ink-sp-1); color: var(--ink-text-disabled); font-size: var(--ink-fs-micro); }
.slash-item { display: flex; width: 100%; align-items: baseline; gap: var(--ink-sp-2); padding: var(--ink-sp-2) var(--ink-sp-3); border: 0; background: transparent; color: var(--ink-text); cursor: pointer; font-size: var(--ink-fs-sm); text-align: left; }
.slash-item:hover, .slash-item.active { background: var(--ink-accent-soft); }
.slash-cmd { flex: 0 0 auto; color: var(--ink-accent); font: 700 var(--ink-fs-sm) var(--ink-font-mono), monospace; }
.slash-name { flex: 0 0 auto; font-weight: 600; }
.slash-desc { flex: 1; min-width: 0; overflow: hidden; color: var(--ink-text-sub); font-size: var(--ink-fs-xs); text-overflow: ellipsis; white-space: nowrap; }

@container assistant (max-height: 450px) {
  .chat-input { padding: 6px; }
  /* Naive UI 将自动行数写到镜像的内联样式。拖动分栏只改变高度时，
     直接按实际行高限幅，既不重挂输入框也不打断中文输入。 */
  .chat-textarea :deep(.n-input__textarea-el),
  .chat-textarea :deep(.n-input__textarea-mirror) { padding-block: 0; }
  .chat-textarea :deep(.n-input__textarea-mirror) {
    min-height: 2lh !important;
    max-height: 3lh !important;
  }
  .input-footer { margin-top: 4px; }
  .slash-menu { max-height: min(260px, 45cqh); }
}
@container assistant (max-height: 330px) {
  .chat-textarea :deep(.n-input__textarea-mirror) {
    min-height: 1lh !important;
    max-height: 1lh !important;
  }
}
</style>
