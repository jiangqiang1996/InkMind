<template>
  <!-- ESC 关闭独立于 :closable（naive Modal closeOnEsc 默认 true）：提交中同样禁用，与 CreateNovelDialog/DeleteConfirmDialog 约定一致 -->
  <n-modal
    v-model:show="dialogVisible"
    preset="card"
    class="ink-modal-md"
    :title="type === 'file' ? '新建文件' : '新建目录'"
    :aria-label="type === 'file' ? '新建文件' : '新建目录'"
    :mask-closable="false"
    :closable="!submitting"
    :close-on-esc="!submitting"
    @after-leave="handleClosed"
  >
    <!-- 文件创建：自由命名（扩展名原样保留，主进程不再收敛） -->
    <!-- @submit.prevent：n-form 渲染原生 <form>，隐式提交会以当前文档 URL 为目标导航，
         window-manager 的 isAllowed 放行该地址 → 整个小说窗口 reload，未保存编辑与在途 IPC 全丢 -->
    <n-form
      v-if="type === 'file'"
      ref="formRef"
      :model="form"
      :rules="rules"
      label-width="80px"
      @submit.prevent
    >
      <!-- 目标位置：新建落在哪个目录（根目录显示小说根目录），避免误建到别处 -->
      <p class="create-position">
        <span class="create-position-label">{{ ui.positionLabel }}</span>
        <span class="create-position-value">{{ positionText }}</span>
      </p>
      <n-form-item :label="ui.fileNameLabel" path="name">
        <n-input
          v-model:value="form.name"
          :placeholder="namePlaceholder"
          :input-props="{ 'aria-label': ui.fileNameLabel }"
          ref="inputRef"
          :maxlength="ENTRY_NAME_MAX_LENGTH"
          show-count
          @keydown="handleKeydown"
        />
      </n-form-item>
      <div class="format-preview">
        <span class="format-preview-label">{{ ui.finalNameLabel }}</span>
        <code class="format-preview-value">{{ finalFileName }}</code>
        <span v-if="customExtension" class="format-preview-note">{{ ui.customExtensionNote }}</span>
      </div>
      <!-- 目录推荐格式快捷选择：正文/→.txt；角色设计域→角色卡/思维导图/关系图；
           大纲域→Markdown/思维导图/时间轴；其余目录→Markdown/思维导图。
           选择只是补后缀的快捷方式，用户也可直接输入完整后缀创建 -->
      <div v-if="formatOptions && formatOptions.length > 0" class="format-choice">
        <p class="format-choice-hint">{{ ui.formatTitle }}：{{ ui.formatHint }}</p>
        <div class="format-choice-grid">
          <button
            v-for="option in formatOptions"
            :key="option.kind"
            type="button"
            class="format-choice-chip"
            :class="{ selected: selectedFormat === option.kind }"
            @click="selectedFormat = option.kind"
          >
            <span class="format-choice-label">{{ option.label }}<code class="format-choice-ext">{{ option.ext }}</code></span>
            <span class="format-choice-desc">{{ option.description }}</span>
          </button>
        </div>
      </div>
    </n-form>

    <!-- 目录创建：预设目录（含作用描述） + 自定义名称 -->
    <div v-else class="directory-options">
      <p class="directory-options-hint">
        预设目录：点击选择，或输入自定义名称
        <span class="directory-options-parent">{{ parentPath }}</span>
      </p>
      <template v-if="optionsLoading">
        <div class="directory-options-loading">
          <n-icon class="is-loading"><Loader /></n-icon>
          <span>读取可选目录…</span>
        </div>
      </template>
      <template v-else-if="options.length > 0">
        <div class="directory-options-grid">
          <button
            v-for="option in options"
            :key="option.name"
            type="button"
            class="directory-option-chip"
            :class="{ selected: selectedOption === option.name }"
            :title="option.description"
            @click="selectOption(option.name)"
          >
            <span class="directory-option-name">{{ option.name }}</span>
            <span class="directory-option-desc">{{ option.description }}</span>
          </button>
        </div>
      </template>
      <div v-else class="directory-options-empty">
        <n-icon><Folder /></n-icon>
        <p>此目录没有预设子目录</p>
        <p class="directory-options-empty-sub">可直接输入自定义名称创建，仍可在此目录下新建文件</p>
      </div>
      <!-- 自定义名称输入（@submit.prevent 同上：阻止原生表单提交导致的窗口 reload） -->
      <n-form ref="dirFormRef" :model="dirForm" :rules="dirRules" label-width="80px" @submit.prevent>
        <n-form-item :label="ui.dirNameLabel" path="name">
          <n-input
            v-model:value="dirForm.name"
            placeholder="输入自定义目录名（可选）"
            :input-props="{ 'aria-label': ui.dirNameLabel }"
            :maxlength="ENTRY_NAME_MAX_LENGTH"
            show-count
            @keydown="handleKeydown"
            @update:value="clearSelection"
          />
        </n-form-item>
      </n-form>
    </div>

    <!-- 创建失败提示：文件/目录两种模式共用，避免文件模式下静默失败 -->
    <n-alert
      v-if="error"
      type="error"
      :bordered="false"
      class="dialog-error"
    >
      {{ error }}
    </n-alert>

    <template #footer>
      <span class="dialog-footer">
        <n-button :disabled="submitting" @click="handleCancel">取消</n-button>
        <n-button
          type="primary"
          :loading="submitting"
          :disabled="confirmationDisabled"
          @click="handleConfirm"
        >
          创建
        </n-button>
      </span>
    </template>
  </n-modal>
</template>

<script setup lang="ts">
import { ref, reactive, computed, watch, nextTick } from 'vue'
import { Loader, Folder } from '@vicons/tabler'
import type { FormInst, FormItemRule, FormRules } from 'naive-ui'
import type { InputInst } from 'naive-ui'
import { isImeComposing } from '../../utils/ime'
import { useEscapeClose } from '../../composables/useEscapeClose'
import { C } from '@shared/app-config'
import { hasKnownFileExtension } from '@shared/text-files'
import { createEntryNamePlaceholder, createEntryPositionText } from '../../utils/create-entry'
import { type OutlineFormatOption, type FileFormatKind } from '@shared/outline-formats'
// 文件/目录名长度上限：主进程 validateEntryName（file-ops.ts）当前仅校验分隔符/非法字符，
// 不强制长度——本常量为纯 UI 约束（真源 defaults/constants.json ui.entryNameMaxLength）
const ENTRY_NAME_MAX_LENGTH = C().ui.entryNameMaxLength

interface Props {
  visible: boolean
  type: 'file' | 'directory'
  parentPath: string
  submitting?: boolean
  error?: string
  /** 目录创建时的预设子目录（含作用描述） */
  directoryOptions?: Array<{ name: string; description: string }>
  /** 目录预设列表加载中 */
  directoryOptionsLoading?: boolean
  /** 父目录下已存在的兄弟条目名（重名即时校验；主进程 existsSync 拒绝为最终防线） */
  siblingNames?: string[]
  /** 目录推荐的新建文件格式候选项（正文→.txt；总纲/卷纲/章纲→三格式；其余目录为 null） */
  formatOptions?: OutlineFormatOption[] | null
  /** 作品类型：小说与剧本顶层同用 正文/，命名示例按类型区分 */
  projectKind?: 'novel' | 'screenplay' | null
}

const props = defineProps<Props>()

const emit = defineEmits<{
  confirm: [data: { name: string; type: 'file' | 'directory'; formatKind?: FileFormatKind }]
  'update:visible': [value: boolean]
}>()

const dialogVisible = ref(props.visible)
// 模态框打开期间由 Escape 仲裁栈接管关闭（提交中让位给下层/忽略）：
// 否则下层树菜单等先消费按键，模态框收不到 Esc。
useEscapeClose(() => dialogVisible.value && !props.submitting, () => { dialogVisible.value = false })
const formRef = ref<FormInst>()
const dirFormRef = ref<FormInst>()
const inputRef = ref<InputInst>()

const form = reactive({
  name: ''
})

const dirForm = reactive({
  name: ''
})

const selectedOption = ref<string>('')
/** 新建文件的格式选择（仅 formatOptions 存在时有意义）：缺省取第一项（各目录的推荐格式） */
const selectedFormat = ref<FileFormatKind>('markdown')

/** 新建条目对话框文案（真源 defaults/constants.json ui.createEntry） */
const ui = computed(() => C().ui.createEntry)

/** 目标位置文案：根目录显示小说根目录，其余显示父目录路径 */
const positionText = computed(() => createEntryPositionText(props.parentPath))

/** 文件名输入提示：按父目录给贴合场景的示例（章节名 / 角色名 / 大纲名 / 通用文件名） */
const namePlaceholder = computed(() => createEntryNamePlaceholder(props.parentPath, props.projectKind))

/** 用户已手写后缀：按输入创建，不再追加所选格式的扩展名 */
const customExtension = computed(() => {
  const name = form.name.trim()
  return name !== '' && hasKnownFileExtension(name)
})

/** 最终落盘名（预览、重名校验、提交可用性三处同源）：文件按所选格式补扩展名，目录原样。
 *  重名校验必须用最终名——输入「第1章」而磁盘已有「第1章.txt」时，按原始输入比对不会命中。 */
function resolvedEntryName(raw: string): string {
  const name = raw.trim()
  if (!name) return ''
  if (props.type !== 'file') return name
  const opts = props.formatOptions
  if (opts && opts.length > 0 && !hasKnownFileExtension(name)) {
    const chosen = opts.find(option => option.kind === selectedFormat.value) ?? opts[0]
    return `${name}${chosen.ext}`
  }
  return name
}

const finalFileName = computed(() => {
  const name = resolvedEntryName(form.name)
  return name || '（请输入文件名）'
})

const options = computed(() => props.directoryOptions ?? [])
const optionsLoading = computed(() => props.directoryOptionsLoading ?? false)
const siblings = computed(() => new Set((props.siblingNames ?? []).map(name => name.toLowerCase())))

/** 重名校验规则（文件/目录共用）：父目录下同名条目已存在时提交必被主进程拒绝，
 *  即时给出可见反馈优于提交后弹错误条；大小写不敏感比对对齐 Windows 文件系统语义 */
const duplicateRule: FormItemRule = {
  validator: (_rule: unknown, value: string) => {
    const name = resolvedEntryName(value ?? '')
    if (name && siblings.value.has(name.toLowerCase())) return new Error('同名文件或目录已存在')
    return true
  },
  trigger: ['input', 'blur'],
}

/** 目录类型：选中预设或输入自定义名称后允许创建 */
const confirmationDisabled = computed(() => {
  // 空名与重名一并禁用提交：重名提交必被主进程拒绝，禁用 + 行内校验反馈双通道
  const name = props.type === 'file' ? resolvedEntryName(form.name) : (selectedOption.value || dirForm.name.trim())
  if (!name) return true
  return siblings.value.has(name.toLowerCase())
})

const rules: FormRules = {
  name: [
    { required: true, message: '名称不能为空', trigger: ['blur'] },
    { max: ENTRY_NAME_MAX_LENGTH, message: `名称不能超过${ENTRY_NAME_MAX_LENGTH}个字符`, trigger: ['blur'] },
    duplicateRule,
  ],
}

const dirRules: FormRules = {
  name: [
    { max: ENTRY_NAME_MAX_LENGTH, message: `名称不能超过${ENTRY_NAME_MAX_LENGTH}个字符`, trigger: ['blur'] },
    duplicateRule,
  ],
}

// immediate：宿主以粘滞门懒挂载本组件，首次创建时 props.visible 已为 true，
// 不加 immediate 则首开不触发、输入框不自动聚焦（第二次起才聚焦，行为不一致）
watch(() => props.visible, (newVal) => {
  dialogVisible.value = newVal
  if (newVal) {
    selectedOption.value = ''
    selectedFormat.value = props.formatOptions?.[0]?.kind ?? 'markdown'
    // 与 dirForm.name 对称：打开动画被打断时 after-leave 不触发，handleClosed 的兜底重置会失效，此处同步清残留
    form.name = ''
    dirForm.name = ''
    nextTick(() => {
      if (props.type === 'file') inputRef.value?.focus()
    })
  }
}, { immediate: true })

watch(dialogVisible, (newVal) => {
  emit('update:visible', newVal)
})

function handleKeydown(e: KeyboardEvent) {
  // Enter 直接提交（与重命名对话框同款）：IME 合成期的 Enter 为候选词确认，须放行
  if (isImeComposing(e)) return
  if (e.key === 'Enter') {
    // 同键同时走 @submit.prevent 的原生提交路径时（n-input 在 form 内）先截断默认行为：
    // 否则 Enter 既执行 handleConfirm 又触发隐式提交导航
    e.preventDefault()
    void handleConfirm()
  }
}

function selectOption(name: string) {
  selectedOption.value = name
  dirForm.name = ''
}

function clearSelection() {
  selectedOption.value = ''
}

async function handleConfirm() {
  // 两个入口共用同一守卫：「创建」按钮（:disabled="confirmationDisabled"）与输入框 Enter（handleKeydown）。
  // Enter 路径不经按钮 disabled，须在此显式拦截——否则空名/重名仍会 emit confirm，提交中可重复触发。
  // submitting 幂等防护：提交在途时 Enter 连击不产生第二次创建请求。
  if (props.submitting || confirmationDisabled.value) return
  // n-form 规则（必填/长度上限/重名）此前仅靠 blur 触发，Enter 直接提交路径永不校验：
  // 提交前显式 validate，规则失败即中止并把错误标进表单（失败时行内红字可见，不静默吞）
  const activeForm = props.type === 'file' ? formRef.value : dirFormRef.value
  if (activeForm) {
    try {
      await activeForm.validate()
    } catch {
      return
    }
  }
  const name = props.type === 'file' ? form.name.trim() : (selectedOption.value || dirForm.name.trim())
  const formatKind = props.type === 'file' && props.formatOptions && props.formatOptions.length > 0
    ? selectedFormat.value
    : undefined
  emit('confirm', { name, type: props.type, formatKind })
}

function handleCancel() {
  dialogVisible.value = false
}

function handleClosed() {
  if (formRef.value) {
    formRef.value.restoreValidation()
  }
  if (dirFormRef.value) {
    dirFormRef.value.restoreValidation()
  }
  form.name = ''
  dirForm.name = ''
  selectedOption.value = ''
}
</script>

<style scoped>
.create-position { display: flex; align-items: baseline; gap: var(--ink-sp-2); margin: 0 0 var(--ink-sp-3) 80px; }
.create-position-label { font-size: var(--ink-fs-base); color: var(--ink-text-sub); white-space: nowrap; }
.create-position-value { font-family: var(--ink-font-mono); font-size: var(--ink-fs-base); color: var(--ink-text); word-break: break-all; }
.format-preview {
  display: flex; align-items: center; gap: var(--ink-sp-2); margin: calc(-1 * var(--ink-sp-2)) 0 var(--ink-sp-3) 80px; padding: var(--ink-sp-2) var(--ink-sp-2);
  background: var(--ink-bg-sub); border: 1px solid var(--ink-border-light); border-radius: var(--ink-radius-sm);
}
.format-preview-label { font-size: var(--ink-fs-base); color: var(--ink-text-sub); white-space: nowrap; }
.format-preview-value { font-family: var(--ink-font-mono); font-size: var(--ink-fs-base); color: var(--ink-accent); font-weight: 600; }
.format-preview-note { font-size: var(--ink-fs-micro); color: var(--ink-text-sub); white-space: nowrap; }
.format-choice { margin: calc(-1 * var(--ink-sp-1)) 0 var(--ink-sp-3) 80px; }
.format-choice-hint { margin: 0 0 var(--ink-sp-2); font-size: var(--ink-fs-base); color: var(--ink-text-sub); }
.format-choice-grid { display: flex; gap: var(--ink-sp-2); flex-wrap: wrap; }
.format-choice-chip {
  display: inline-flex; flex-direction: column; align-items: flex-start; gap: var(--ink-sp-0);
  padding: var(--ink-sp-2) var(--ink-sp-3); border: 1px solid var(--ink-border); border-radius: var(--ink-radius-sm);
  background: var(--ink-bg-sub); cursor: pointer; font-size: var(--ink-fs-base);
  transition: border-color var(--ink-duration-fast), background var(--ink-duration-fast);
}
.format-choice-chip:hover { border-color: var(--ink-primary); background: var(--ink-bg); }
.format-choice-chip.selected { border-color: var(--ink-primary); background: var(--ink-surface-tint); }
.format-choice-label { display: inline-flex; align-items: baseline; gap: var(--ink-sp-1); font-weight: 600; color: var(--ink-text); }
.format-choice-ext { font-family: var(--ink-font-mono); font-size: var(--ink-fs-micro); color: var(--ink-accent); }
.format-choice-desc { max-width: 160px; font-size: var(--ink-fs-micro); color: var(--ink-text-sub); }
.directory-options-hint { font-size: var(--ink-fs-base); color: var(--ink-text-sub); margin: 0 0 var(--ink-sp-2); }
.directory-options-parent { margin-left: var(--ink-sp-2); font-family: var(--ink-font-mono); color: var(--ink-accent); }
.directory-options-loading { display: flex; align-items: center; gap: var(--ink-sp-2); color: var(--ink-text-sub); font-size: var(--ink-fs-base); padding: var(--ink-sp-4) 0; }
.is-loading { animation: ink-rotate 1.2s linear infinite; }
@keyframes ink-rotate { from { transform: rotate(0); } to { transform: rotate(360deg); } }
.directory-options-grid { display: flex; gap: var(--ink-sp-2); flex-wrap: wrap; margin-bottom: var(--ink-sp-3); }
.directory-option-chip {
  display: inline-flex; flex-direction: column; align-items: flex-start; gap: var(--ink-sp-0);
  padding: var(--ink-sp-2) var(--ink-sp-3); border: 1px solid var(--ink-border); border-radius: var(--ink-radius-sm);
  background: var(--ink-bg-sub); cursor: pointer; font-size: var(--ink-fs-base);
  transition: border-color var(--ink-duration-fast), background var(--ink-duration-fast);
}
.directory-option-chip:hover { border-color: var(--ink-primary); background: var(--ink-bg); }
.directory-option-chip.selected { border-color: var(--ink-primary); background: var(--ink-surface-tint); }
.directory-option-name { font-weight: 600; color: var(--ink-text); }
.directory-option-desc { font-size: var(--ink-fs-micro); color: var(--ink-text-sub); max-width: 130px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.directory-options-empty { display: flex; flex-direction: column; align-items: center; gap: var(--ink-sp-1); padding: var(--ink-sp-4) 0; color: var(--ink-text-disabled); }
.directory-options-empty-sub { font-size: var(--ink-fs-sm); }
.dialog-error { margin-top: var(--ink-sp-2); }
.dialog-footer { display: flex; justify-content: flex-end; gap: var(--ink-sp-2); }
</style>