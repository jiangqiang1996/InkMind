<!-- 对话输入区外壳：两侧宿主共用同一实现（上下文用量 + 会话模型 + 上下文挂载 chip 行 + ChatInput）。
     上下文用量、会话模型、挂载 chip 的排布此前在小说窗（.panel-input）与全局助手（.ga-input）
     各写一份，行序与控件尺寸已经漂移；此处收为单一实现，宿主只提供挂载动作按钮与 chip 数据。

     会话模型下拉的差异（小说窗有「压缩会话」入口、全局助手没有）走 composible 插槽，
     不在本组件内按宿主分支。 -->
<template>
  <div class="chat-composer">
    <div class="chat-composer-options">
      <ContextUsage
        v-if="usage"
        class="chat-composer-usage"
        :usage="usage"
        :compressible="compressible"
        @compress="emit('compress')"
      />

      <!-- 会话模型：本次会话临时覆盖模型绑定，不切换时走代理绑定/全局默认的生效逻辑；
           同一会话内换模型继续对话、历史不断 -->
      <SessionModelSelect
        :value="sessionModelId"
        :effective-value="effectiveModelRef"
        :options="modelOptions"
        :disabled="modelDisabled"
        :loading="modelsLoading"
        class="chat-composer-model"
        @update:value="emit('update:session-model', $event)"
      />

      <!-- 本轮思考档位（临时覆盖，不改模型级与代理绑定的默认）：选项由生效模型的档位能力生成；
           未显式选档时回显该代理最终生效的档位（主进程与请求装配同真源解出） -->
      <div class="chat-composer-thinking">
        <span class="chat-composer-thinking-label">{{ UI.thinkingLabel }}</span>
        <ThinkingLevelSelect
          :model="thinkingModel"
          :value="thinkingLevel"
          :disabled="modelDisabled"
          @update:value="emit('update:thinking-level', $event)"
        />
      </div>

      <!-- 上下文挂载 chip 行：每枚 chip 是一份挂载单位（文件或文件夹）；工作空间按钮槽与
           外部挂载按钮槽由宿主提供（列表窗无目录树，故无「工作空间」入口） -->
      <div class="chat-composer-scope">
        <div v-if="scopeItems.length" class="scope-files">
          <n-tag
            v-for="item in scopeItems"
            :key="item.path"
            size="small"
            :title="item.path"
            :closable="true"
            @close="emit('remove-scope', item.path)"
          >
            <n-icon v-if="item.kind === 'directory'" size="12"><Folder /></n-icon>
            <span class="scope-name">{{ item.label }}</span>
          </n-tag>
        </div>
        <div class="chat-composer-scope-actions">
          <slot name="scope-actions" />
        </div>
      </div>

      <slot name="extras" />

      <!-- 输入区上方 dock 槽（官方 conversation.input.dock）：按官方排序 Queue（20）紧贴输入卡之前 -->
      <slot name="composer-dock" />

      <!-- 排队区汇总条：排队消息不进消息流，送达前可提升为插话或撤回 -->
      <PendingQueueDock
        v-if="pendingItems.length > 0"
        :items="pendingItems"
        :in-flight-ids="pendingInFlightIds"
        @promote="emit('promote-pending', $event)"
        @cancel="emit('cancel-pending', $event)"
      />
    </div>

    <ChatInput
      :chat-state="chatState"
      :current-agent="currentAgent"
      :skills="skills"
      :send-handler="sendHandler"
      :show-builtin-commands="showBuiltinCommands"
      :placeholder="placeholder"
      :maxlength="maxlength"
      :input-min-rows="inputMinRows"
      :input-max-rows="inputMaxRows"
      :prefill-request="prefillRequest"
      :draft-key="draftKey"
      @prefill-consumed="emit('prefill-consumed')"
      @abort="emit('abort')"
    />
  </div>
</template>

<script setup lang="ts">
import { NIcon, NTag } from 'naive-ui'
import { Folder } from '@vicons/tabler'
import ContextUsage from './ContextUsage.vue'
import SessionModelSelect from './SessionModelSelect.vue'
import ThinkingLevelSelect from '../settings/ThinkingLevelSelect.vue'
import ChatInput from './ChatInput.vue'
import PendingQueueDock from './PendingQueueDock.vue'
import { C } from '@shared/app-config'
import type { ChatState, PendingDelivery, PendingQueueItem } from '@shared/types'
import type { AgentMeta, ContextUsagePayload } from '@shared/types/agent'
import type { SkillManifest } from '@shared/types/skills'
import type { SessionModelOption } from '../../utils/session-model'

/** 对话界面文案（真源 defaults/constants.json settings.ui；档位选择器共用同一词表） */
const UI = C().settings.ui

/** 挂载单位（文件或文件夹）：chip 形态由宿主数据决定 */
export interface ComposerScopeItem {
  path: string
  label: string
  kind: 'file' | 'directory'
}

withDefaults(defineProps<{
  chatState: ChatState
  currentAgent: AgentMeta | null
  skills?: readonly SkillManifest[]
  sendHandler?: (text: string, delivery: PendingDelivery) => Promise<boolean>
  /** 是否展示内置斜杠命令（/compact）：只有能真正执行命令面的宿主才开（全局助手无该通道） */
  showBuiltinCommands?: boolean
  pendingItems?: readonly PendingQueueItem[]
  /** 管理动作在途的条目 id（透传排队区，按钮据此禁用） */
  pendingInFlightIds?: ReadonlySet<string>
  usage?: ContextUsagePayload | null
  compressible?: boolean
  sessionModelId?: string | null
  /** 档位选择器展示值：本会话显式选档优先，未选档时回落该代理最终生效的档位（null = 回显「默认」）；
      选项由 thinkingModel 的能力表生成 */
  thinkingLevel?: string | null
  /** 档位能力源（生效模型明细；缺省时选择器只给「默认」） */
  thinkingModel?: { reasoningEfforts?: Record<string, string | null> } | null
  effectiveModelRef?: string | null
  modelOptions?: SessionModelOption[]
  modelDisabled?: boolean
  modelsLoading?: boolean
  scopeItems?: ComposerScopeItem[]
  placeholder?: string
  maxlength?: number
  inputMinRows?: number
  inputMaxRows?: number
  /** 受控预填请求：透传给 ChatInput（定义见 ChatInput）；未提供时回落 chat store 通道 */
  prefillRequest?: { text: string; seq: number } | null
  /** 未发送草稿槽位：宿主卸载/重挂时恢复（定义见 ChatInput） */
  draftKey?: string
}>(), {
  skills: undefined,
  sendHandler: undefined,
  showBuiltinCommands: true,
  pendingItems: () => [],
  pendingInFlightIds: () => new Set<string>(),
  usage: null,
  compressible: false,
  sessionModelId: null,
  thinkingLevel: null,
  thinkingModel: null,
  effectiveModelRef: null,
  modelOptions: () => [] as SessionModelOption[],
  modelDisabled: false,
  modelsLoading: false,
  scopeItems: () => [],
  placeholder: undefined,
  maxlength: undefined,
  inputMinRows: 3,
  inputMaxRows: 8,
  prefillRequest: undefined,
  draftKey: 'chat',
})

const emit = defineEmits<{
  abort: []
  compress: []
  'remove-scope': [path: string]
  'update:session-model': [value: string | null]
  'update:thinking-level': [value: string]
  'promote-pending': [pendingId: string]
  'cancel-pending': [pendingId: string]
  /** 受控预填已被 ChatInput 消费（宿主据此清空自己的 prefillRequest） */
  'prefill-consumed': []
}>();
</script>

<style scoped>
/* 只有选项区随面板高度收缩，输入和发送始终贴底。 */
/* 档位行：模型下拉同款单行（标签 + 选择器），与模型行同列宽 */
.chat-composer-thinking {
  display: flex;
  align-items: center;
  gap: var(--ink-sp-2);
}
.chat-composer-thinking-label {
  flex: 0 0 4em;
  font-size: var(--ink-fs-sm);
  color: var(--ink-text-sub);
}
.chat-composer-thinking :deep(.n-select) { flex: 1 1 auto; min-width: 0; }
.chat-composer {
  display: flex;
  flex: 0 1 auto;
  min-height: 0;
  flex-direction: column;
  gap: var(--ink-sp-2);
  padding: 12px 14px 14px;
  border-top: 1px solid var(--ink-border-light);
  min-width: 0;
}
.chat-composer-options {
  display: flex;
  flex-direction: column;
  gap: var(--ink-sp-2);
  min-height: 0;
  overflow-y: auto;
  overscroll-behavior: contain;
}
.chat-composer-options > *, .chat-input { flex-shrink: 0; }
.scope-files {
  display: flex;
  flex-wrap: wrap;
  gap: var(--ink-sp-1);
  min-width: 0;
  max-width: 100%;
  max-height: 108px;
  overflow-y: auto;
}
.chat-composer-scope :deep(.n-tag) { max-width: 100%; }
.chat-composer-scope :deep(.n-tag__close) { flex: none; }
.scope-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.chat-composer-usage { margin-bottom: var(--ink-sp-1); }
.chat-composer-model { max-width: 100%; }
/* 挂载 chip 行：可换行；动作簇固定贴右（对齐两个宿主的同款排布） */
.chat-composer-scope {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--ink-sp-1);
}
.chat-composer-scope :deep(.n-tag__content) {
  min-width: 0;
  overflow: hidden;
  display: inline-flex;
  align-items: center;
  gap: 2px;
}
.chat-composer-scope-actions {
  display: flex;
  flex-wrap: wrap;
  justify-content: flex-end;
  align-items: center;
  gap: var(--ink-sp-1);
  margin-left: auto;
}
@container assistant (max-height: 450px) {
  .chat-composer { padding: 6px 10px 10px; gap: 6px; }
  .chat-composer-options { gap: 4px; }
}
/* 只有版本栏占用大量高度时才合并两行选择器，挂载/排队仍各占一行。 */
@container assistant (max-height: 450px) and (min-width: 350px) {
  .chat-composer-options {
    display: grid;
    grid-template-columns: minmax(0, 1.2fr) minmax(0, 1fr);
    grid-auto-rows: max-content;
    column-gap: 10px;
  }
  .chat-composer-options > * { grid-column: 1 / -1; }
  .chat-composer-options > .chat-composer-model,
  .chat-composer-options > .chat-composer-thinking { grid-column: auto; }
  .chat-composer-model :deep(.session-model-label) { flex-basis: auto; }
}
</style>
