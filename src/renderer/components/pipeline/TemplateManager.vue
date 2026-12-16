<script setup lang="ts">
// 模板管理器（增删改查 + 恢复出厂 + 区块树编辑）
//
// 模板与流水线定义同构：同一份 BlockTreeEditor、同一份 validateBlockDraft、同一套 IPC。
// 空白骨架模板的区块树合法为空，应用后只建书不建流水线。

import { computed, ref, watch } from 'vue'
import { NAlert, NButton, NEmpty, NIcon, NInput, NModal, NPopconfirm, NTag, useMessage } from 'naive-ui'
import { Pencil, Plus, Trash } from '@vicons/tabler'
import type { AgentMeta } from '@shared/types/agent'
import type { PipelineAuthoringConfig, PipelineBlock, PipelineTemplate, PipelineTemplateKind } from '@shared/types/pipeline'
import { C } from '@shared/app-config'
import { replacePlaceholder } from '@shared/text-template'
import { draftBlockId, validateBlockDraft } from '../../utils/block-tree-editor'
import { clonePlain } from '../../utils/plain-clone'
import { useConfirmDialog } from '../../composables/useConfirmDialog'
import { useEscapeClose } from '../../composables/useEscapeClose'
import BlockTreeEditor from './BlockTreeEditor.vue'

/** 占位符填充（shared 单源 replacePlaceholder 的本面板别名） */
const fill = replacePlaceholder

const props = defineProps<{
  show: boolean
  templates: readonly PipelineTemplate[]
  /** 出厂有、工作空间还没有的模板（升级新增；面板据此提示补齐） */
  factoryMissing: readonly PipelineTemplate[]
  agents: readonly AgentMeta[]
  agentsError: string | null
  defaultAgentId: string
  /** 新建模板的默认适用作品类型（跟随当前项目类型） */
  defaultKind?: PipelineTemplateKind
}>()

const emit = defineEmits<{
  'update:show': [value: boolean]
  /** 保存模板（done(true) = 已落盘；子组件据此决定是否关闭编辑器，失败时保留草稿供重试） */
  save: [template: PipelineTemplate, done: (ok: boolean) => void]
  /** 删除模板（结果由宿主统一 toast；本组件没有待收尾的局部状态） */
  remove: [templateId: string]
  restoreDefaults: []
  mergeFactory: []
  /** 打开时按磁盘事实重读模板清单 */
  refresh: []
}>()

const message = useMessage()
const { confirm } = useConfirmDialog()
const ui = C().pipeline.ui
const nameMaxLength = computed(() => C().pipeline.nameMaxLength)
const descriptionMaxLength = computed(() => C().pipeline.descriptionMaxLength)

/** 打开即按磁盘事实重读模板清单：面板是粘滞挂载的，模板文件被外部改过（出厂升级、用户手改）
 *  后不重读就看不到差异（「出厂新模板缺失」的差集也会停在旧值）。 */
watch(() => props.show, show => { if (show) emit('refresh') })

interface TemplateDraft {
  id: string
  name: string
  description: string
  kind?: PipelineTemplateKind
  blocks: PipelineBlock[]
  /** 自动创作配置不在此编辑器展开，但必须随模板原样保留 */
  authoring?: PipelineAuthoringConfig
  isNew: boolean
}

const draft = ref<TemplateDraft | null>(null)
const editorVisible = ref(false)
const saving = ref(false)
const duplicateTemplateIdHint = '模板 ID 已存在，新建模板不能覆盖既有模板'
/** 新建时 ID 是用户可编辑的落盘主键；复用既有 ID 只能走编辑入口，不能在新建时静默覆盖。 */
const duplicateTemplateId = computed(() => {
  const current = draft.value
  if (!current?.isNew) return false
  const id = current.id.trim()
  return id.length > 0 && props.templates.some(template => template.id === id)
})
let baseline = ''

// Escape 仲裁：外层模板管理与会话内模板编辑器各注册一层（先外后内 → 内层在栈顶）。
// 内层关闭走 closeEditor（含未保存确认）；外层在编辑器打开时把关闭让给内层，避免嵌套模态同时响应。
useEscapeClose(() => props.show && !editorVisible.value, () => { emit('update:show', false) })
useEscapeClose(() => editorVisible.value && !saving.value, () => { void closeEditor() })

function openEditor(template?: PipelineTemplate): void {
  draft.value = template
    ? {
        id: template.id,
        name: template.name,
        description: template.description,
        ...(template.kind ? { kind: template.kind } : {}),
        blocks: clonePlain(template.blocks),
        ...(template.authoring ? { authoring: clonePlain(template.authoring) } : {}),
        isNew: false,
      }
    : { id: draftBlockId('template', new Set(props.templates.map(item => item.id))), name: '', description: '', kind: props.defaultKind ?? 'shared', blocks: [], isNew: true }
  baseline = JSON.stringify(draft.value)
  editorVisible.value = true
}

/** 未保存变更的二次确认（遮罩 / Esc / 右上角 X / 取消统一入口） */
async function closeEditor(): Promise<void> {
  if (!editorVisible.value || !draft.value) return
  // 保存在途时禁止关闭：after-leave 会清空草稿，保存随后失败就没有可重试的内容了
  if (saving.value) return
  if (JSON.stringify(draft.value) !== baseline) {
    const ok = await confirm({ title: '放弃编辑', content: '模板有未保存的修改，确定放弃并关闭编辑器？', positiveText: '放弃', negativeText: '继续编辑' })
    if (!ok) return
  }
  editorVisible.value = false
}

async function save(): Promise<void> {
  const current = draft.value
  if (!current) return
  if (duplicateTemplateId.value) {
    message.error(duplicateTemplateIdHint)
    return
  }
  const violation = validateBlockDraft(current.blocks, '模板', { allowEmpty: true })
  if (violation) {
    message.error(violation)
    return
  }
  if (!current.name.trim()) {
    message.error('模板名称无效')
    return
  }
  saving.value = true
  try {
    // 等宿主真正落盘再关编辑器：emit 本身不返回 Promise，用回调把结果带回来——
    // 旧实现发完就关，保存失败时草稿已被 after-leave 清空，用户只能全部重敲
    const saved = await new Promise<boolean>(resolve => {
      emit('save', {
        id: current.id,
        name: current.name.trim(),
        description: current.description.trim().slice(0, descriptionMaxLength.value),
        ...(current.kind ? { kind: current.kind } : {}),
        blocks: clonePlain(current.blocks),
        ...(current.authoring ? { authoring: clonePlain(current.authoring) } : {}),
      }, resolve)
    })
    // 同一性守卫：保存 IPC 在途时用户可能已取消并打开另一编辑会话，旧保存返回不得关掉新草稿
    if (saved && draft.value === current) editorVisible.value = false
  } finally {
    saving.value = false
  }
}

function confirmRemove(template: PipelineTemplate): void {
  // 结果回执由宿主统一 toast（子组件不再抢先报成功，避免与失败提示叠成两条相反消息）
  emit('remove', template.id)
}

async function restoreDefaults(): Promise<void> {
  const ok = await confirm({
    title: '恢复出厂模板',
    content: '将以捆绑内容全量覆盖工作空间模板文件，你自己新增与修改的模板会全部丢失。确定继续？',
    positiveText: '覆盖恢复',
    negativeText: '取消',
  })
  if (!ok) return
  emit('restoreDefaults')
}

// 草稿清空挂在编辑器的 @after-leave（模板）上，不放 watch(editorVisible)：退场动画期间
// `v-if="draft"` 必须保持挂载，否则卡片先塌缩成空壳再淡出（空壳闪烁回归）。
// 唯一清空入口就是这个 after-leave，禁止再补 watch 捷径。
function clearDraftAfterLeave(): void {
  draft.value = null
}
</script>

<template>
  <n-modal
    :show="props.show"
    preset="card"
    class="ink-modal-wide template-manager-modal"
    aria-label="流水线模板"
    :closable="true"
    :close-on-esc="false"
    @update:show="value => {
      if (value) return
      if (editorVisible) { void closeEditor(); return }
      emit('update:show', false)
    }"
  >
    <template #header><strong>流水线模板</strong></template>

    <div class="template-manager">
      <div class="template-manager-toolbar">
        <span class="template-manager-hint">模板是对所有小说通用的区块树；落地后与作者自建完全等价。</span>
        <div class="template-manager-ops">
          <n-button size="tiny" type="primary" @click="openEditor()">
            <template #icon><n-icon><Plus /></n-icon></template>新建模板
          </n-button>
          <n-button size="tiny" quaternary @click="restoreDefaults">恢复出厂模板</n-button>
        </div>
      </div>

      <div v-if="props.agentsError" class="template-manager-agents-error">
        <n-alert type="error" size="small" :title="props.agentsError" />
      </div>

      <!-- 出厂新模板增量入口：既有工作空间的模板文件是种子时的旧副本，
           升级新增的出厂模板不会自动出现；「恢复出厂模板」是全量覆盖（会连自建模板一起没），
           故增量走这条只做加法的通道。 -->
      <div v-if="props.factoryMissing.length" class="template-manager-gap">
        <n-alert
          type="info"
          size="small"
          :title="fill(ui.factoryTemplatesMissing, '{count}', String(props.factoryMissing.length))"
        >
          <div class="template-manager-gap-actions">
            <n-button size="tiny" type="primary" @click="emit('mergeFactory')">{{ ui.mergeFactoryTemplates }}</n-button>
          </div>
        </n-alert>
      </div>

      <div class="template-manager-list">
        <article v-for="template in props.templates" :key="template.id" class="template-manager-item">
          <header class="template-manager-item-head">
            <strong>{{ template.name }}</strong>
            <n-tag size="tiny" round>{{ template.blocks.length ? `${template.blocks.length} 个区块` : '空白骨架' }}</n-tag>
          </header>
          <p v-if="template.description" class="template-manager-desc">{{ template.description }}</p>
          <div class="template-manager-item-ops">
            <n-button size="tiny" quaternary @click="openEditor(template)">
              <template #icon><n-icon><Pencil /></n-icon></template>编辑
            </n-button>
            <n-popconfirm @positive-click="confirmRemove(template)">
              <template #trigger>
                <n-button size="tiny" quaternary type="error" aria-label="删除模板">
                  <template #icon><n-icon><Trash /></n-icon></template>
                </n-button>
              </template>
              删除模板「{{ template.name }}」？删除后不可恢复。
            </n-popconfirm>
          </div>
        </article>
        <n-empty v-if="!props.templates.length" description="暂无模板" />
      </div>
    </div>

    <!-- 模板编辑器：与流水线编辑器共用区块树与校验 -->
    <n-modal
      :show="editorVisible"
      preset="card"
      class="ink-modal-wide template-editor-modal"
      aria-label="模板编辑器"
      :closable="!saving"
      :close-on-esc="false"
      :mask-closable="false"
      @after-leave="clearDraftAfterLeave"
      @update:show="value => { if (!value) void closeEditor() }"
    >
      <template #header><strong>{{ draft?.isNew ? '新建模板' : `编辑模板｜${draft?.name ?? ''}` }}</strong></template>
      <div v-if="draft" class="template-editor">
        <label class="template-editor-field">
          <span>模板 ID</span>
          <n-input v-model:value="draft.id" size="small" :disabled="!draft.isNew" />
          <p class="template-editor-field-hint">{{ draft.isNew ? ui.templateIdHint : '模板 ID 是落盘主键，编辑既有模板时不可修改（需要改名请新建模板）。' }}</p>
          <p v-if="duplicateTemplateId" class="template-editor-field-error" role="alert">{{ duplicateTemplateIdHint }}</p>
        </label>
        <label class="template-editor-field">
          <span>名称</span>
          <n-input v-model:value="draft.name" size="small" :maxlength="nameMaxLength" />
        </label>
        <label class="template-editor-field">
          <span>说明</span>
          <n-input v-model:value="draft.description" type="textarea" size="small" :maxlength="descriptionMaxLength" :autosize="{ minRows: 2, maxRows: 4 }" />
          <p class="template-editor-field-hint">{{ ui.templateDescriptionHint }}</p>
        </label>
        <BlockTreeEditor
          :blocks="draft.blocks"
          :agents="props.agents"
          :agents-error="props.agentsError"
          :default-agent-id="props.defaultAgentId"
          @change="next => { if (draft) draft.blocks = next }"
        />
      </div>
      <template #footer>
        <div class="template-editor-footer">
          <span class="template-editor-hint">{{ ui.templateFooterHint }}</span>
          <n-button size="small" :disabled="saving" @click="closeEditor">取消</n-button>
          <n-button
            size="small"
            type="primary"
            :loading="saving"
            :disabled="saving || duplicateTemplateId"
            :title="duplicateTemplateId ? duplicateTemplateIdHint : undefined"
            @click="save"
          >保存</n-button>
        </div>
      </template>
    </n-modal>
  </n-modal>
</template>

<style scoped>
.template-manager { display: grid; gap: var(--ink-sp-3); }
.template-manager-toolbar { display: flex; align-items: center; justify-content: space-between; gap: var(--ink-sp-3); flex-wrap: wrap; }
.template-manager-hint { color: var(--ink-text-sub); font-size: var(--ink-fs-xs); }
.template-manager-ops { display: flex; align-items: center; gap: var(--ink-sp-2); }
.template-manager-agents-error { margin: 0; }
.template-manager-gap { margin: 0; }
.template-manager-gap-actions { display: flex; justify-content: flex-end; }
.template-manager-list { display: grid; gap: var(--ink-sp-2); max-height: 56vh; overflow: auto; }
.template-manager-item { display: grid; gap: var(--ink-sp-1); padding: var(--ink-sp-2); border: 1px solid var(--ink-line); border-radius: var(--ink-radius-md); background: var(--ink-panel-sub); }
.template-manager-item-head { display: flex; align-items: center; justify-content: space-between; gap: var(--ink-sp-2); }
.template-manager-item-head strong { font-size: var(--ink-fs-base); }
.template-manager-desc { margin: 0; color: var(--ink-text-sub); font-size: var(--ink-fs-xs); }
.template-manager-item-ops { display: flex; align-items: center; gap: var(--ink-sp-2); justify-content: flex-end; }
.template-editor { display: grid; gap: var(--ink-sp-3); max-height: 68vh; overflow: auto; }
.template-editor-field { display: grid; grid-template-columns: 80px minmax(0, 1fr); align-items: center; gap: var(--ink-sp-3); }
.template-editor-field > span { color: var(--ink-text-sub); font-size: var(--ink-fs-sm); }
/* 字段含义说明：挂在控件下方（第二列），与控件保持贴身 */
.template-editor-field-hint {
  grid-column: 2;
  align-self: start;
  margin: calc(-1 * var(--ink-sp-2)) 0 0;
  color: var(--ink-text-disabled);
  font-size: var(--ink-fs-xs);
  line-height: 1.5;
}
.template-editor-field-error {
  grid-column: 2;
  margin: 0;
  color: var(--ink-error);
  font-size: var(--ink-fs-xs);
}
.template-editor-footer { display: flex; align-items: center; gap: var(--ink-sp-2); }
.template-editor-hint { flex: 1; color: var(--ink-text-disabled); font-size: var(--ink-fs-xs); }
</style>