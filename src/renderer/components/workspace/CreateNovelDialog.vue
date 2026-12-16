<template>
  <n-modal
    v-model:show="dialogVisible"
    preset="card"
    title="创建新作品"
    aria-label="创建新作品"
    class="ink-modal-fluid create-novel-modal"
    :mask-closable="false"
    :closable="!submitting"
    :close-on-esc="!submitting"
    :segmented="true"
    @after-enter="handleOpened"
  >
    <!-- Enter 提交：表单内含两个文本字段、且「创建」按钮在 #footer 插槽（不在该 <form> 内），
         按 HTML 隐式提交规则（无 submit 按钮 + 多阻塞字段）Enter 不会触发 submit——
         故在名称输入框显式挂 @keydown.enter，与点击「创建」同路径（提交在途守卫防重复 emit） -->
    <n-form
      ref="formRef"
      class="create-novel-form"
      :model="form"
      label-placement="top"
      @submit.prevent="handleConfirm"
    >
      <n-form-item label="作品类型" path="kind">
        <n-radio-group v-model:value="form.kind" name="work-kind" class="create-track-group" @update:value="onKindChange">
          <n-radio-button value="novel">小说</n-radio-button>
          <n-radio-button value="screenplay">剧本</n-radio-button>
        </n-radio-group>
        <template #feedback>
          小说与剧本是两个独立列表与独立项目，类型只用于筛选下方流水线模板并确定新项目的目录结构，创建后不能互相转换；可基于已有反类型作品新建，源作品必要产物会复制到新项目 资料库/ 作为参考。
        </template>
      </n-form-item>
      <n-form-item label="作品名称" path="name">
        <n-input
          v-model:value="form.name"
          ref="inputRef"
          placeholder="可选，留空稍后在工作台命名"
          :maxlength="NOVEL_NAME_MAX_LENGTH"
          size="large"
          show-count
          @keydown.enter="handleNameEnter"
        />
      </n-form-item>
      <n-form-item label="流水线模板" path="templateId">
        <!-- 模板档位卡：卡片比下拉更易扫读（每项带一行说明，选择即所见）。
             键盘/读屏语义仍是一组互斥单选。17 套出厂模板两列排开会把弹窗撑得比屏幕还高，
             故走共享的模板卡网格：列数随弹窗宽度铺开、超高内部滚动、附名称/说明过滤。 -->
        <TemplateCardGrid
          v-model:selected-id="form.templateId"
          :templates="visibleTemplates"
          aria-label="流水线模板"
          testid="novel-create-template-group"
          card-testid-prefix="novel-create-template"
          :empty-text="templatesLoading ? '正在读取模板…' : templatesError ? '模板读取失败，将按空白骨架建书' : '未读到模板，将按空白骨架建书'"
        />
        <n-alert v-if="templatesError" type="warning" size="small" class="dialog-template-error" :closable="false">
          {{ templatesError }}
          <n-button size="tiny" quaternary type="primary" :loading="templatesLoading" @click="loadTemplates">重试</n-button>
        </n-alert>
        <template #feedback>
          模板只用来快速初始化流水线的区块树，建书后可随时增删改；也可以自己在流水线面板从零搭。
        </template>
      </n-form-item>
      <n-form-item v-if="sourceOptions.length > 0" :label="sourceLabel" path="sourceNovelId">
        <n-select
          v-model:value="form.sourceNovelId"
          :options="sourceOptions"
          :placeholder="sourcePlaceholder"
          clearable
          :data-testid="`novel-create-source-${form.kind}`"
        />
        <template #feedback>
          选择后会新建一个{{ form.kind === 'screenplay' ? '剧本' : '小说' }}项目，并把来源{{ form.kind === 'screenplay' ? '小说' : '剧本' }}的设计、大纲与正文等必要产物复制到新项目 资料库/{{ form.kind === 'screenplay' ? '来源小说' : '来源剧本' }}/ 作为创作参考；原作品不会被修改。
        </template>
      </n-form-item>
      <n-form-item label="作者名" path="author">
        <n-input
          v-model:value="form.author"
          :placeholder="authorPlaceholder"
          :maxlength="AUTHOR_NAME_MAX_LENGTH"
          size="large"
        />
      </n-form-item>
      <n-alert
        v-if="error"
        class="dialog-error"
        :title="error"
        type="error"
        :closable="false"
        show-icon
      />
    </n-form>
    <template #footer>
      <span class="dialog-footer">
        <n-button :disabled="submitting" @click="handleCancel">取消</n-button>
        <n-button
          type="primary"
          :loading="submitting"
          @click="handleConfirm"
        >
          创建
        </n-button>
      </span>
    </template>
  </n-modal>
</template>

<script setup lang="ts">
import { computed, ref, reactive, watch } from 'vue'
import { C } from '@shared/app-config'
import { isImeComposing } from '../../utils/ime'
import { describeThrown } from '../../utils/errors'
import type { FormInst, InputInst } from 'naive-ui'
import type { PipelineTemplate } from '@shared/types/pipeline'
import type { NovelItem, WorkTrack } from '@shared/types'
import { templateScopeOf, type WorkKind } from '@shared/work-kind'
import TemplateCardGrid from '../pipeline/TemplateCardGrid.vue'
/** 小说名称长度上限（模板 :maxlength 消费；真源 defaults/constants.json validation.novelNameMaxLength） */
const NOVEL_NAME_MAX_LENGTH = C().validation.novelNameMaxLength
/** 作者名长度上限：真源 defaults/constants.json validation.authorNameMaxLength（与主进程 SETTINGS_AUTHOR_SAVE / novel-ops 校验同源） */
const AUTHOR_NAME_MAX_LENGTH = C().validation.authorNameMaxLength

export interface CreateNovelFormData {
  name: string
  /** 建书时选用的流水线模板 id；空串 = 空白骨架（只建书，区块树由作者自建） */
  templateId: string
  /** 本作品作者名；留空使用全局默认作者名（封面图文字渲染等消费） */
  author: string
  /** 作品类型（创建后固化，不可转换） */
  kind: WorkKind
  /** 兼容 tracks 形态：单元素 [kind] */
  tracks: WorkTrack[]
  /** 基于已有反类型作品新建时的来源作品 ID（可选） */
  sourceNovelId?: string
}

interface Props {
  visible: boolean
  submitting?: boolean
  error?: string
  /** 打开弹窗时的默认作品类型（跟随当前列表页签） */
  initialKind?: WorkKind
  /** 工作空间全部作品（用于筛选反类型来源项目） */
  projects?: NovelItem[]
}

const props = withDefaults(defineProps<Props>(), { initialKind: 'novel', projects: () => [] })

const emit = defineEmits<{
  confirm: [data: CreateNovelFormData]
  cancel: []
  'update:visible': [value: boolean]
}>()

/** 弹窗可见性：单一状态源是宿主 props.visible，本地不再镜像 ref（镜像需 watch 双向同步，
 * 存在 props 更新与本地写竞态）。写侧统一 emit update:visible 驱动宿主，
 * 并覆盖 X/Esc/遮罩等用户关闭路径的 cancel 归位（成功路径宿主已先归位 props.visible，跳过） */
const dialogVisible = computed({
  get: () => props.visible,
  set: (value: boolean) => {
    emit('update:visible', value)
    // 用户关闭路径：dialogVisible 写 false 时 props.visible 仍为 true（宿主尚未归位），
    // emit cancel 驱动宿主 hideCreateDialog 归位状态机（createDialogStatus）；
    // 成功路径（宿主 handleCreateConfirm 主动关）到达时 props.visible 已为 false、
    // store 已归位，跳过 cancel，避免 hideCreateDialog 冗余双调
    if (!value && props.visible) emit('cancel')
  },
})
const formRef = ref<FormInst>()
const inputRef = ref<InputInst>()

/** 模板候选：出厂/工作空间模板全集（模板对所有小说通用，无任何按篇幅或类型的过滤）。
 *  读取失败落空列表并置空 templateId = 空白骨架，不阻断建书。
 *  形状保留整条模板（含区块数）：卡片要显示「N 个区块」，且 value 即模板 id
 *  （主进程 createPipelineFromTemplate 按 id 查模板，name 只作展示） */
const templatesLoading = ref(false)
const templatesError = ref('')
const templateOptions = ref<PipelineTemplate[]>([])
/** 模板读取请求世代：弹窗每次打开都重读，快速开关时先发后到的旧响应不得覆盖新一轮结果/复位加载态 */
let templatesSeq = 0
async function loadTemplates(): Promise<void> {
  const seq = ++templatesSeq
  templatesLoading.value = true
  templatesError.value = ''
  try {
    const { templates } = await window.inkmind.pipeline.templates()
    if (seq !== templatesSeq) return
    templateOptions.value = templates
  } catch (error) {
    if (seq !== templatesSeq) return
    // 「读取失败」与「确实没有模板」是两种事实：静默塌成空白骨架会让用户以为模板本来就不存在
    templateOptions.value = []
    templatesError.value = `模板读取失败：${describeThrown(error)}`
  } finally {
    if (seq === templatesSeq) templatesLoading.value = false
  }
}

const form = reactive({
  name: '',
  templateId: '',
  author: '',
  kind: 'novel' as WorkKind,
  sourceNovelId: null as string | null,
})

/** 模板按作品类型筛选（shard 共用模板 + 对应类型专用模板） */
const visibleTemplates = computed(() => templateOptions.value.filter(template => {
  const scope = templateScopeOf(template.id, template.kind)
  return scope === 'shared' || scope === form.kind
}))
watch([() => form.kind, visibleTemplates], () => {
  if (form.templateId && !visibleTemplates.value.some(template => template.id === form.templateId)) {
    form.templateId = ''
  }
})

/** 来源项目选项：新建剧本可选已有小说，新建小说可选已有剧本 */
const sourceOptions = computed(() => props.projects
  .filter(item => (item.kind ?? item.tracks?.[0] ?? 'novel') !== form.kind)
  .map(item => {
    const kindLabel = (item.kind ?? item.tracks?.[0] ?? 'novel') === 'screenplay' ? '剧本' : '小说'
    return { label: `${item.name}（${kindLabel}）`, value: item.id }
  }))
const sourceLabel = computed(() => form.kind === 'screenplay' ? '基于已有小说（可选）' : '基于已有剧本（可选）')
const sourcePlaceholder = computed(() => form.kind === 'screenplay' ? '可选：从已识别的小说项目新建剧本' : '可选：从已识别的剧本项目新建小说')
function onKindChange(): void {
  form.sourceNovelId = null
}

// 作者名 placeholder 动态显示当前全局默认值（用户可见「留空将使用」的实际取值）；读取失败回退静态文案。
// 每次打开（@after-enter）重读：设置窗改默认作者名后列表窗不重建，setup 期一次性捕获会停留旧值
const AUTHOR_PLACEHOLDER_FALLBACK = '可选，留空使用全局默认作者名（设置 → 模型工具 → 图像生成与编辑工具 → 默认作者名）'
const authorPlaceholder = ref(AUTHOR_PLACEHOLDER_FALLBACK)
function refreshAuthorPlaceholder(): void {
  authorPlaceholder.value = AUTHOR_PLACEHOLDER_FALLBACK
  window.inkmind.image.authorGet()
    .then(result => {
      const name = result?.authorName?.trim()
      if (name) authorPlaceholder.value = `可选，留空将使用全局默认作者名「${name}」`
    })
    .catch(() => { /* 静态文案兜底 */ })
}

// 模板候选为空串（空白骨架）也是合法选择，无需 required 规则；
// 书名可选（书号解耦：留空落占位名，工作台内联重命名）——无 required 规则；
// 名称长度上限由 n-input :maxlength="NOVEL_NAME_MAX_LENGTH" 原生截断（与 main novel-ops 校验同源）
// 故本表单不声明任何校验规则（FormRules 恒空，validate() 无内联错误可展示）

// n-modal 内容经 Teleport/Transition 挂载，nextTick 可能早于输入框真实挂载；
// 改在 @after-enter（过渡完成、内容已挂载）后聚焦，保证首次打开自动聚焦稳定生效
const handleOpened = () => {
  inputRef.value?.focus()
  refreshAuthorPlaceholder()
  void loadTemplates()
}

const handleConfirm = () => {
  // 提交在途守卫：输入框 Enter 路径绕过按钮 :loading/:disabled，无守卫会重复 emit（对齐 DeleteConfirmDialog 口径）
  if (props.submitting) return
  // 名称/作者名 trim 后再 emit：表单无校验规则（书名可选、模板可空），纯空白与两端空白均由
  // 此处 trim 归一——纯空白书名 trim 后落 '' 走占位名链路；作者名 trim 后为空串=使用全局默认
  const kind = form.kind
  emit('confirm', {
    name: form.name.trim(),
    templateId: form.templateId.trim(),
    author: form.author.trim(),
    kind,
    tracks: [kind],
    ...(form.sourceNovelId ? { sourceNovelId: form.sourceNovelId } : {}),
  })
}

/** 名称框 Enter 提交（IME 合成期放行：Enter 是候选词上屏键，不是建书确认） */
const handleNameEnter = (event: KeyboardEvent) => {
  if (isImeComposing(event)) return
  event.preventDefault()
  handleConfirm()
}

const handleCancel = () => {
  // cancel 事件由 dialogVisible 的 computed setter 统一发出（覆盖 X/Esc/v-model/取消按钮路径），此处只置关闭
  dialogVisible.value = false
}

function resetForm(): void {
  formRef.value?.restoreValidation()
  form.name = ''
  form.templateId = ''
  form.author = ''
  form.kind = props.initialKind
  form.sourceNovelId = null
}

// 每次打开前清空。旧 after-leave 清理存在重入竞态：closing 离场尚未完成时重新打开，
// 旧离场回调会晚到并清空新会话刚填入的作者名，故挂在 visible 上。
// flush:'sync'：默认 pre flush 会把重置排到微任务队列，「打开后立刻输入/选模板」的用户输入
// 可能落在重置之后而被清空。同步 flush 让重置在 visible 变化的那一刻完成，早于任何用户输入。
watch(() => props.visible, visible => {
  if (visible) resetForm()
}, { flush: 'sync' })
</script>

<style scoped>
/* ── 弹窗面板 ──
 * class 经 $attrs 落在 .n-card 根上，data-v 落在外层容器：
 * 必须用顶层 :deep() 才能命中卡片本体。
 * 宽度由全局工具类 .ink-modal-fluid 提供（随屏幕伸缩），此处只保留阴影差异。 */
:deep(.n-card.n-modal.create-novel-modal) {
  box-shadow: var(--ink-shadow-lg), var(--ink-glow-subtle);
}

:deep(.n-card.n-modal.create-novel-modal > .n-card-header) {
  padding: var(--ink-sp-5) var(--ink-sp-6) var(--ink-sp-4);
}

:deep(.n-card.n-modal.create-novel-modal > .n-card-header .n-card-header__main) {
  color: var(--ink-text);
  font-size: var(--ink-fs-xl);
  font-weight: 700;
}

:deep(.n-card.n-modal.create-novel-modal > .n-card-content) {
  padding: var(--ink-sp-4) var(--ink-sp-6) var(--ink-sp-4);
}

:deep(.n-card.n-modal.create-novel-modal > .n-card__footer) {
  padding: var(--ink-sp-4) var(--ink-sp-6) var(--ink-sp-5);
}

/* ── 表单 ── */
.create-novel-form {
  display: grid;
  gap: var(--ink-sp-2);
}

/* 模板网格的高度上限：模板越多弹窗越高，超出部分在网格内滚动，
   弹窗本体始终不越出视口（17 套出厂模板的两列排布曾把弹窗撑到屏幕之外） */
.create-novel-form :deep(.template-card-grid-items) {
  --ink-template-grid-max-h: 30vh;
}

.dialog-template-error {
  margin-top: var(--ink-sp-1);
}

.create-novel-form :deep(.n-form-item-label) {
  padding-bottom: var(--ink-sp-1);
}

.create-novel-form :deep(.n-form-item-label__text) {
  color: var(--ink-text);
  font-size: var(--ink-fs-lg);
  font-weight: 600;
}

.create-novel-form :deep(.n-form-item-feedback-wrapper) {
  min-height: 18px;
}

/* 类型选择：label 颜色对齐正文 */
.create-novel-form :deep(.n-select-selection__label) {
  color: var(--ink-text);
}

/* ── 底部操作 ── */
.dialog-footer {
  display: flex;
  justify-content: flex-end;
  gap: var(--ink-sp-3);
}

.dialog-footer :deep(.n-button) {
  min-width: 96px;
}
</style>
