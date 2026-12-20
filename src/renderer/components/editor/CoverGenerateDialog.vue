<template>
  <n-modal
    :show="visible"
    preset="card"
    title="生成封面图"
    aria-label="生成封面图"
    class="ink-modal-md"
    :mask-closable="!generating"
    :closable="!generating"
    :close-on-esc="false"
    @update:show="handleShowUpdate"
    @after-enter="focusPrompt"
  >
    <n-spin :show="prefilling">
      <div class="cover-body">
        <!-- 结果视图：缩略图网格（经 editor.readImage 取 base64），支持在编辑区打开 -->
        <template v-if="resultFiles">
          <div class="cover-result-grid">
            <figure v-for="file in resultFiles" :key="file.path" class="cover-result-item">
              <div class="cover-thumb">
                <img v-if="thumbs.get(file.path)" :src="thumbs.get(file.path)" :alt="fileName(file.path)" />
                <!-- 缩略图读取失败（文件被删/移动/超大）：错误占位替代永久 spin（ImageResultCard 同款口径），
                     「在编辑区打开」出口仍在，title 说明失败原因 -->
                <span v-else-if="thumbFailed.has(file.path)" class="cover-thumb-failed" :title="`缩略图加载失败，仍可在编辑区打开 ${file.path}`">✕</span>
                <n-spin v-else size="small" />
              </div>
              <figcaption class="cover-result-name" :title="file.path">{{ fileName(file.path) }}</figcaption>
              <n-button size="tiny" @click="openInEditor(file)">在编辑区打开</n-button>
            </figure>
          </div>
          <p class="cover-result-model">模型：{{ resultModel }}</p>
          <p v-if="resultWarnings.length" class="cover-warnings">{{ resultWarnings.join('；') }}</p>
        </template>

        <!-- 表单视图 -->
        <template v-else>
          <label class="cover-field">
            <span class="cover-label">提示词</span>
            <n-input
              ref="promptInput"
              v-model:value="prompt"
              type="textarea"
              :rows="7"
              placeholder="描述封面画面…（来源文件含最终提示词块时自动预填）"
              @update:value="touched.prompt = true"
            />
          </label>
          <div class="cover-row">
            <label class="cover-field">
              <span class="cover-label">书名</span>
              <n-input v-model:value="title" placeholder="渲染到封面上的书名文字" @update:value="touched.title = true" />
            </label>
            <label class="cover-field">
              <span class="cover-label">作者名</span>
              <!-- 占位文案点明封面实际渲染形态是「作者名著」：用户填纯作者名即可，「著」字由文字约束追加 -->
              <n-input v-model:value="author" placeholder="填作者名，封面渲染为「作者名 著」" @update:value="touched.author = true" />
            </label>
          </div>
          <div class="cover-row">
            <label class="cover-field">
              <span class="cover-label">模型</span>
              <n-select v-model:value="modelId" :options="modelOptions" />
            </label>
            <label class="cover-field">
              <span class="cover-label">尺寸</span>
              <n-select v-model:value="size" :options="sizeOptions" />
            </label>
            <label class="cover-field cover-field-narrow">
              <span class="cover-label">张数</span>
              <n-input-number v-model:value="count" :min="1" :max="maxCandidates" />
            </label>
          </div>
          <n-collapse>
            <n-collapse-item title="高级选项" name="advanced">
              <label class="cover-field">
                <span class="cover-label">随机种子（留空为随机）</span>
                <!-- precision=0：提交前把键入的小数收敛为整数（n-input-number 在 blur 时按 fixPrecision 取整），
                     否则主进程 Number.isInteger 校验必然拒绝并回一条「随机种子必须是整数」 -->
                <n-input-number v-model:value="seed" :show-button="false" :precision="0" placeholder="seed" />
              </label>
            </n-collapse-item>
          </n-collapse>
          <p v-if="errorText" class="cover-error" role="alert">{{ errorText }}</p>
          <div v-if="generating" class="cover-progress" role="status">
            <n-spin size="small" />
            <span>正在生成封面图…</span>
            <n-button size="small" :disabled="!currentTaskId" :title="currentTaskId ? undefined : '任务注册中，请稍候…'" @click="handleCancelTask">取消</n-button>
          </div>
        </template>
      </div>
    </n-spin>

    <template #footer>
      <template v-if="resultFiles">
        <n-button @click="backToForm">继续调整</n-button>
        <n-button type="primary" @click="close">关闭</n-button>
      </template>
      <template v-else>
        <n-button :disabled="generating" @click="requestClose">取消</n-button>
        <n-button type="primary" :loading="generating" :disabled="!canSubmit" @click="handleGenerate">
          {{ generating ? '生成中…' : '生成' }}
        </n-button>
      </template>
    </template>
  </n-modal>
</template>

<script setup lang="ts">
import { computed, onMounted, onUnmounted, reactive, ref, watch } from 'vue'
import { NButton, NCollapse, NCollapseItem, NInput, NInputNumber, NModal, NSelect, NSpin } from 'naive-ui'
import type { InputInst } from 'naive-ui'
import { C } from '@shared/app-config'
import type { GeneratedImageFile } from '@shared/types/image'
import type { NovelItem } from '@shared/types'
import { useCoverGeneration } from '../../composables/useCoverGeneration'
import { useConfirmDialog } from '../../composables/useConfirmDialog'
import { useEscapeClose } from '../../composables/useEscapeClose'
import { useModalAutofocus } from '../../composables/useModalAutofocus'
import { useEditorStore } from '../../stores/editor'
import { describeThrown } from '../../utils/errors'
import { baseName as fileName } from '../../utils/editor-paths'

const props = defineProps<{ novelId: string }>()

const editor = useEditorStore()
const cover = useCoverGeneration()
const { confirm } = useConfirmDialog()
// 对话框开关与配置快照来自模块级单例（入口 openFor 已做过未配置拦截，此处直接绑定）
const visible = cover.visible

const maxCandidates = C().imageGeneration.maxCandidates

// ── 表单状态 ──
const prompt = ref('')
const promptInput = ref<InputInst>()
/** 打开即聚焦提示词框（主操作）；打开瞬间 resultFiles 已重置为 null，表单视图必在场 */
const focusPrompt = useModalAutofocus(promptInput)
const title = ref('')
const author = ref('')
const modelId = ref<string | null>(null)
const size = ref(C().imageGeneration.defaultSize)
/** n-input-number 清空后 blur 会 emit null：类型如实声明，提交时 ?? 1 兜底 */
const count = ref<number | null>(1)
const seed = ref<number | null>(null)
/** 预填期间用户是否已开始编辑：异步回填只写「未触碰」的字段，不覆盖用户当场输入 */
const touched = reactive({ prompt: false, title: false, author: false })
/** 本次打开的表单基线（预填后的默认值）：关闭前据此判断是否真的丢了用户改动 */
let formBaseline = ''

// ── 运行/结果状态 ──
const prefilling = ref(false)
/** 预填会话令牌：每次打开递增，异步结果落地前校验令牌仍是当前会话——
 *  快速关闭再打开时旧 prefill 的 resolveNovel/authorGet/readFile 可能晚于新会话完成，
 *  无令牌会让旧结果覆盖新会话刚重置/填写的标题、作者、提示词。 */
let prefillToken = 0
const generating = ref(false)
// 生成中不允许关闭（关闭会丢任务跟踪与停止入口）；其余关闭路径统一走 requestClose（含未保存确认）
useEscapeClose(() => visible.value && !generating.value, () => { void requestClose() })
const errorText = ref('')
const resultFiles = ref<GeneratedImageFile[] | null>(null)
const resultModel = ref('')
const resultWarnings = ref<string[]>([])
/** 结果缩略图（path → data URL）：Map 承载，路径键不经原型链查找 */
const thumbs = reactive(new Map<string, string>())
/** 缩略图失败集合（path）：readImage 抛错或 success:false 时记入，模板以错误占位替代永久 spin */
const thumbFailed = reactive(new Set<string>())
/** UI 路径任务 id（IMAGE_TASK_REGISTERED 推送获得，取消用）；settle 后清空 */
const currentTaskId = ref<string | null>(null)

const modelOptions = computed(() => cover.providers.value.flatMap(provider =>
  (provider.models ?? []).map(model => ({
    label: `${provider.name || provider.id} / ${model.label || model.id}`,
    value: `${provider.id}:${model.id}`,
  }))
))
const sizeOptions = computed(() => C().imageGeneration.sizePresets.map(preset => ({ label: preset, value: preset })))
const canSubmit = computed(() => !prefilling.value && !generating.value && prompt.value.trim().length > 0)

// 打开即预填（每次打开重置为全新表单，上次结果不残留）。
// immediate：宿主粘滞门在 visible 置真后才挂载本组件，首开时 watch 注册晚于状态变化，
// 无 immediate 会错过首次预填
watch(visible, open => {
  if (open) void prefill()
}, { immediate: true })

async function prefill(): Promise<void> {
  const token = ++prefillToken
  prefilling.value = true
  errorText.value = ''
  resultFiles.value = null
  resultModel.value = ''
  resultWarnings.value = []
  // 缩略图两容器随会话重置：base64 数据体积可观，跨会话常驻只会无上限累积（旧路径永不复用）
  thumbs.clear()
  thumbFailed.clear()
  generating.value = false
  currentTaskId.value = null
  touched.prompt = false
  touched.title = false
  touched.author = false
  prompt.value = ''
  title.value = ''
  author.value = ''
  seed.value = null
  count.value = 1
  size.value = C().imageGeneration.defaultSize
  modelId.value = cover.defaultImageModelId.value
  formBaseline = formSnapshot()
  try {
    const [novel, globalAuthor, promptText] = await Promise.all([
      resolveNovel(),
      window.inkmind.image.authorGet().catch((e: unknown) => {
        console.warn('[CoverGenerateDialog] 全局默认作者名读取失败:', describeThrown(e))
        return null
      }),
      resolvePromptPrefill(),
    ])
    // 令牌失配 = 本次打开已被更新的会话取代（快速关闭重开）：丢弃旧结果，不覆盖新表单
    if (token !== prefillToken) return
    // 书号解耦：novelId 是随机目录 ID，不得回退为书名——记录缺失回退占位名
    const defaultTitle = novel?.name?.trim() || C().app.untitledNovelName
    // 有效作者名与主进程 getEffectiveNovelMeta 同序：单本 author → 全局默认 → 空
    const defaultAuthor = novel?.author?.trim() || globalAuthor?.authorName?.trim() || ''
    // 只回填未被用户触碰的字段：预填 IPC 往返期间用户已键入的内容不得被覆盖
    if (!touched.title) title.value = defaultTitle
    if (!touched.author) author.value = defaultAuthor
    if (!touched.prompt) prompt.value = promptText
    // 基线恒为「预填默认值」：用户抢跑输入与默认值的差异会因此保持 dirty，关闭时仍会提示
    formBaseline = JSON.stringify({
      prompt: promptText,
      title: defaultTitle,
      author: defaultAuthor,
      modelId: modelId.value,
      size: size.value,
      count: count.value,
      seed: seed.value,
    })
  } catch (e) {
    if (token !== prefillToken) return
    // 预填失败只留痕降级（表单可手填），错误文案由生成时的 reason 承担
    console.error('[CoverGenerateDialog] 预填失败:', e)
  } finally {
    // 仅当前会话复位 prefilling：旧会话迟到完成不得清掉新会话的 loading 态
    if (token === prefillToken) prefilling.value = false
  }
}

/** 当前小说记录（书名/作者名来源）：小说窗口不经列表页，WORKSPACE_GET_NOVEL 单查记录（省全量列表） */
async function resolveNovel(): Promise<NovelItem | null> {
  try {
    const resp = await window.inkmind.workspace.getNovel({ novelId: props.novelId })
    return resp?.novel ?? null
  } catch (e) {
    console.warn('[CoverGenerateDialog] 小说记录读取失败:', describeThrown(e))
    return null
  }
}

/** 提示词预填：来源文件全文；无来源文件为空白 */
async function resolvePromptPrefill(): Promise<string> {
  const path = cover.sourcePath.value
  if (!path) return ''
  try {
    const result = await window.inkmind.editor.readFile(path)
    return result.content
  } catch (e) {
    console.warn('[CoverGenerateDialog] 提示词来源文件读取失败:', path, describeThrown(e))
    return ''
  }
}

async function handleGenerate(): Promise<void> {
  // 守卫同时挡生成中与预填中：canSubmit 已禁按钮，但快捷键/新增入口可绕过模板态直达此处
  if (generating.value || prefilling.value) return
  const text = prompt.value.trim()
  if (!text) {
    errorText.value = '请填写提示词'
    return
  }
  generating.value = true
  errorText.value = ''
  try {
    const resp = await window.inkmind.image.generate({
      novelId: props.novelId,
      prompt: text,
      ...(title.value.trim() ? { title: title.value.trim() } : {}),
      ...(author.value.trim() ? { author: author.value.trim() } : {}),
      ...(modelId.value ? { modelId: modelId.value } : {}),
      size: size.value,
      n: count.value ?? 1,
      ...(seed.value !== null ? { seed: seed.value } : {}),
    })
    if (resp.success) {
      resultFiles.value = resp.files
      resultModel.value = resp.model
      resultWarnings.value = resp.warnings ?? []
      void loadThumbs(resp.files)
    } else {
      errorText.value = resp.reason
    }
  } catch (e) {
    console.error('[CoverGenerateDialog] 封面生成失败:', e)
    errorText.value = describeThrown(e, '封面生成失败')
  } finally {
    generating.value = false
    currentTaskId.value = null
  }
}

/** 取消在途生成：taskId 来自 IMAGE_TASK_REGISTERED 推送；正常取消结果经 generate 响应（success:false）呈现。
 *  cancel 自身失败（任务已收尾的竞态/坏参，主进程按 {success:false,reason} 返回）必须可见反馈——
 *  静默 no-op 会让按钮瞬间「失灵」无从解释 */
async function handleCancelTask(): Promise<void> {
  const taskId = currentTaskId.value
  if (!taskId) return
  try {
    const resp = await window.inkmind.image.cancel({ taskId })
    if (!resp.success) errorText.value = `取消未生效：${resp.reason}`
  } catch (e) {
    console.warn('[CoverGenerateDialog] 取消请求失败:', describeThrown(e))
    errorText.value = describeThrown(e, '取消请求失败')
  }
}

async function loadThumbs(files: GeneratedImageFile[]): Promise<void> {
  const token = prefillToken
  for (const file of files) {
    if (token !== prefillToken) return
    if (thumbs.has(file.path) || thumbFailed.has(file.path)) continue
    try {
      const resp = await window.inkmind.editor.readImage({ path: file.path })
      if (token !== prefillToken) return
      if (resp.success) thumbs.set(file.path, `data:${resp.mediaType};base64,${resp.base64}`)
      else thumbFailed.add(file.path)
    } catch (e) {
      if (token !== prefillToken) return
      console.warn('[CoverGenerateDialog] 结果缩略图加载失败:', file.path, describeThrown(e))
      thumbFailed.add(file.path)
    }
  }
}

/** 在编辑区打开结果图：图片只读预览标签（store 全局单例直调）；成功打开后才收起对话框，取消/失败保留结果视图 */
async function openInEditor(file: GeneratedImageFile): Promise<void> {
  const opened = await editor.openImageTab({ path: file.path, name: fileName(file.path) })
  if (opened) close()
}

function backToForm(): void {
  resultFiles.value = null
  errorText.value = ''
}

/** 当前表单快照（与基线同一字段集）：关闭前判断是否真的有用户改动 */
function formSnapshot(): string {
  return JSON.stringify({
    prompt: prompt.value,
    title: title.value,
    author: author.value,
    modelId: modelId.value,
    size: size.value,
    count: count.value,
    seed: seed.value,
  })
}

/** 统一关闭出口：X/遮罩/Esc/取消。生成中不可关；结果视图直接关；表单有改动先确认。 */
async function requestClose(): Promise<void> {
  if (generating.value) return
  if (resultFiles.value) {
    close()
    return
  }
  if (!prefilling.value && formBaseline !== '' && formSnapshot() !== formBaseline) {
    const discard = await confirm({
      title: '放弃封面提示词',
      content: '表单有未保存的修改，关闭后需要重新填写。确定放弃并关闭？',
      positiveText: '放弃',
      negativeText: '继续编辑',
    })
    if (!discard) return
  }
  close()
}

/** NModal 的 X / 遮罩更新：只拦截关闭方向，打开方向仍由 composable 单例控制 */
function handleShowUpdate(value: boolean): void {
  if (value) {
    visible.value = true
    return
  }
  void requestClose()
}

function close(): void {
  cover.close()
}

// ── UI 路径任务生命周期订阅（挂载期常驻，按 novelId 过滤）──
let unsubTaskRegistered: (() => void) | null = null
let unsubTaskSettled: (() => void) | null = null
onMounted(() => {
  unsubTaskRegistered = window.inkmind.image.onTaskRegistered(payload => {
    if (payload.novelId !== props.novelId) return
    // 只在本对话框生成在途时认领（取最近一次未 settle 的 taskId）
    if (generating.value) currentTaskId.value = payload.taskId
  })
  unsubTaskSettled = window.inkmind.image.onTaskSettled(payload => {
    if (payload.novelId !== props.novelId) return
    if (payload.taskId === currentTaskId.value) currentTaskId.value = null
  })
})
onUnmounted(() => {
  unsubTaskRegistered?.()
  unsubTaskSettled?.()
})
</script>

<style scoped>
.cover-body { display: flex; flex-direction: column; gap: var(--ink-sp-3); }
.cover-field { display: flex; flex: 1 1 0; min-width: 0; flex-direction: column; gap: var(--ink-sp-1); }
.cover-field-narrow { flex: 0 0 auto; min-width: 96px; }
.cover-label { color: var(--ink-text-sub); font-size: var(--ink-fs-sm); }
.cover-row { display: flex; gap: var(--ink-sp-3); }
.cover-error { margin: 0; color: var(--ink-error); font-size: var(--ink-fs-sm); }
.cover-progress { display: flex; align-items: center; gap: var(--ink-sp-2); color: var(--ink-text-sub); font-size: var(--ink-fs-sm); }
.cover-result-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(140px, 1fr)); gap: var(--ink-sp-3); }
.cover-result-item { display: flex; margin: 0; flex-direction: column; align-items: center; gap: var(--ink-sp-1); }
.cover-thumb {
  display: grid;
  width: 100%;
  aspect-ratio: 2 / 3;
  place-items: center;
  overflow: hidden;
  border: 1px solid var(--ink-line);
  border-radius: var(--ink-radius-md);
  background: var(--ink-panel-sub);
}
.cover-thumb-failed { color: var(--ink-text-disabled); font-size: var(--ink-fs-title); }
.cover-thumb img { width: 100%; height: 100%; object-fit: cover; }
.cover-result-name {
  max-width: 100%;
  overflow: hidden;
  color: var(--ink-text-sub);
  font-size: var(--ink-fs-xs);
  text-overflow: ellipsis;
  white-space: nowrap;
}
.cover-result-model { margin: 0; color: var(--ink-text-sub); font-size: var(--ink-fs-xs); }
.cover-warnings { margin: 0; color: var(--ink-warning); font-size: var(--ink-fs-xs); }
</style>
