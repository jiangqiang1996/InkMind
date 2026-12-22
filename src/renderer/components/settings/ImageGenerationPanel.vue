<template>
  <div class="image-panel">
    <div v-if="store.listState === 'loading'" class="image-loading"><n-skeleton text :repeat="3" /></div>
    <div v-else-if="store.listState === 'error'" class="image-error">
      <n-alert :title="store.listError || '加载图像供应商失败'" type="error" show-icon />
      <n-button size="small" @click="store.loadProviders">{{ UI.retry }}</n-button>
    </div>
    <template v-else>
      <!-- 空态引导：notConfiguredMessage 与封面入口/工具门控同一真源（constants imageGeneration 段） -->
      <SettingsEmpty v-if="store.providers.length === 0" :description="notConfiguredMessage">
        <n-button type="primary" @click="openCreateForm">{{ UI.addProvider }}</n-button>
      </SettingsEmpty>
      <template v-else>
        <div class="image-provider-list">
          <n-card v-for="provider in store.providers" :key="provider.id" class="image-provider-card">
            <div class="provider-card-head">
              <div class="provider-card-info">
                <span class="provider-card-name">{{ provider.name }}</span>
                <n-tag size="small" :bordered="false">{{ apiLabel(provider.api) }}</n-tag>
                <!-- 脱敏展示：剥离 URL 凭据、查询参数值打码 -->
                <span class="provider-card-url ink-mono" :title="maskBaseUrl(provider.baseUrl, provider.api)">{{ maskBaseUrl(provider.baseUrl, provider.api) }}</span>
                <n-tag :type="provider.hasKey ? 'success' : 'warning'" size="small">
                  {{ provider.hasKey ? '密钥已配置' : '密钥未配置' }}
                </n-tag>
                <span class="provider-model-count">模型（{{ provider.models.length }}）</span>
              </div>
              <div class="provider-card-actions">
                <n-button
                  size="small"
                  :loading="store.discoverState === 'fetching' && store.discoveredProviderId === provider.id"
                  :disabled="store.saving"
                  :data-testid="`image-provider-fetch-models-${provider.id}`"
                  @click="openFetchModels(provider)"
                >{{ UI.getModels }}</n-button>
                <n-button size="small" @click="openEditForm(provider)">编辑</n-button>
                <n-popconfirm
                  positive-text="删除"
                  negative-text="取消"
                  @positive-click="handleDelete(provider)"
                >
                  <template #trigger>
                    <n-button size="small" type="error" :disabled="store.saving">删除</n-button>
                  </template>
                  删除图像供应商「{{ provider.name }}」？其模型条目与默认图像模型指向将一并移除。
                </n-popconfirm>
              </div>
            </div>
            <div class="provider-card-models">
              <div class="model-tags">
                <span v-if="provider.models.length === 0" class="empty-models">暂无模型，点击「编辑」添加模型条目</span>
                <span
                  v-for="model in provider.models"
                  :key="model.id"
                  class="model-tag"
                  :title="`id: ${fullModelId(provider, model.id)}`"
                >
                  <span>{{ model.label || model.id }}</span>
                  <!-- 默认图像模型下拉：星标=当前默认（可清除），灰标=设为默认（image.saveDefault） -->
                  <n-dropdown
                    trigger="click"
                    :options="defaultMenuOptions(provider, model.id)"
                    @select="(key: string) => handleDefaultSelect(key, provider, model.id)"
                  >
                    <button
                      type="button"
                      class="default-badge"
                      :class="{ on: isDefault(provider, model.id) }"
                      :aria-label="isDefault(provider, model.id) ? `默认图像模型 ${model.label || model.id}，点击打开菜单可清除` : `将 ${model.label || model.id} 设为默认图像模型`"
                      :disabled="store.saving"
                    >{{ isDefault(provider, model.id) ? '★ 默认' : '☆ 设为默认' }}</button>
                  </n-dropdown>
                </span>
              </div>
            </div>
          </n-card>
        </div>
        <div class="panel-actions"><n-button type="primary" @click="openCreateForm">{{ UI.addProvider }}</n-button></div>
      </template>
    </template>

    <!-- 默认作者名（config.json defaultAuthorName）：封面图文字渲染的兜底作者名，
         单本小说作者名（创建小说对话框）优先于本全局默认；
         与图像供应商配置合并到「模型工具」页——主进程错误文案与建书占位符的引导路径（设置 → 模型工具 → 图像生成与编辑工具 → 默认作者名）与实际位置一致 -->
    <section class="author-section">
      <div class="author-section-head">
        <h3 class="author-section-title">默认作者名</h3>
        <n-button type="primary" size="small" :loading="store.authorSaving" :disabled="!authorDirty || store.authorSaving" @click="handleSaveAuthor">保存</n-button>
      </div>
      <p class="author-hint">
        用于封面图生成时在画面中渲染作者名文字。单本小说在创建时填写的作者名优先于此全局默认；
        两者均为空时封面不附加作者名渲染指令。留空并保存即清除。
      </p>
      <div v-if="store.authorState === 'loading'"><n-skeleton text :repeat="1" /></div>
      <div v-else-if="store.authorState === 'error'" class="author-error">
        <n-alert :title="store.authorError || '加载默认作者名失败'" type="error" show-icon />
        <n-button size="small" @click="store.loadAuthor">{{ UI.retry }}</n-button>
      </div>
      <n-input
        v-else
        v-model:value="authorDraft"
        placeholder="例如：墨客（留空表示未设置）"
        :maxlength="AUTHOR_NAME_MAX_LENGTH"
        :disabled="store.authorSaving"
        @update:value="store.clearAuthorSaveError()"
      />
      <n-alert
        v-if="store.authorState !== 'error' && store.authorError"
        :title="store.authorError"
        type="error"
        show-icon
        :closable="false"
        class="author-save-error"
      />
    </section>

    <!-- 提交期锁定关闭路径（对齐 SettingsLayout 供应商表单模态惯例）：在途保存失败时错误写回表单，不得被误关 -->
    <n-modal
      :show="showForm"
      preset="card"
      :title="form.id ? '编辑图像供应商' : '添加图像供应商'"
      :aria-label="form.id ? '编辑图像供应商' : '添加图像供应商'"
      class="ink-modal-md"
      :mask-closable="!submitting"
      :closable="!submitting"
      :close-on-esc="!submitting"
      @update:show="(value: boolean) => { if (!value) void closeForm() }"
    >
      <n-form
        ref="formRef"
        :model="form"
        :rules="rules"
        label-placement="left"
        label-width="90px"
        class="image-form"
        @submit.prevent
      >
        <n-alert v-if="formError" :title="formError" type="error" show-icon :closable="false" class="form-error" />
        <n-form-item :label="FORM.nameLabel" path="name">
          <n-input v-model:value="form.name" :placeholder="FORM.namePlaceholder" :maxlength="nameMaxLength" />
        </n-form-item>
        <n-form-item label="协议" path="api">
          <n-select v-model:value="form.api" :options="apiTypeOptions" class="full-width" placeholder="选择接口协议" />
        </n-form-item>
        <n-form-item :label="FORM.baseUrlLabel" path="baseUrl">
          <div class="field-stack">
            <n-input v-model:value="form.baseUrl" class="ink-mono" :maxlength="urlMaxLength" :placeholder="FORM.baseUrlPlaceholder" />
            <div v-if="isGoogleApi" class="hint">Google 协议可留空，留空使用官方端点</div>
          </div>
        </n-form-item>
        <n-form-item :label="FORM.apiKeyLabel" path="apiKey">
          <ApiKeyInput v-model="form.apiKey" :has-key="formHasKey" />
        </n-form-item>
        <n-form-item label="模型条目">
          <div class="model-rows">
            <div v-for="(row, index) in modelRows" :key="row.uid" class="model-row">
              <n-input v-model:value="row.id" placeholder="模型 ID（必填）" class="ink-mono row-id" :maxlength="nameMaxLength" />
              <n-input v-model:value="row.label" placeholder="显示名称（可选）" class="row-label" :maxlength="nameMaxLength" />
              <n-button
                size="small"
                quaternary
                type="error"
                :aria-label="`删除第 ${index + 1} 条模型条目`"
                @click="modelRows.splice(index, 1)"
              >删除</n-button>
            </div>
            <div class="model-row-actions">
              <n-button size="small" dashed @click="modelRows.push(newModelRow())">添加模型条目</n-button>
            </div>
            <div class="test-row">
              <n-button size="small" :loading="testState === 'testing'" :disabled="submitting" @click="handleTest">{{ UI.getModels }}</n-button>
              <span v-if="testState === 'testing'" class="test-status">获取中…</span>
              <span v-else-if="testState === 'error'" class="test-status error">{{ testError }}</span>
              <!-- 获取模型使用当前表单草稿（协议/Base URL/API Key/headers），无需先保存；编辑态 Key 留空回退已保存密钥 -->
              <span v-else class="hint">使用当前表单配置获取模型列表；编辑已有供应商时 API Key 留空将使用已保存密钥</span>
            </div>
            <div v-if="testState === 'success'" class="discovered">
              <div class="discovered-head">
                <span>发现 {{ discoveredModels.length }} 个模型：</span>
                <n-button v-if="discoveredModels.length" size="tiny" secondary @click="fillAllModels">{{ UI.fillAllModels }}</n-button>
              </div>
              <div v-if="discoveredModels.length === 0" class="hint">未发现可用模型，可继续手动填写条目</div>
              <div v-else class="discovered-list">
                <span v-for="discovered in discoveredModels" :key="discovered.id" class="discovered-item">
                  <span class="discovered-name ink-mono">{{ discovered.name || discovered.id }}</span>
                  <n-button size="tiny" :disabled="hasRow(discovered.id)" @click="fillModel(discovered)">
                    {{ hasRow(discovered.id) ? '已填入' : '填入' }}
                  </n-button>
                </span>
              </div>
            </div>
          </div>
        </n-form-item>
        <n-form-item label="高级请求头">
          <div class="field-stack">
            <n-input
              v-model:value="form.headers"
              type="textarea"
              :autosize="{ minRows: 3, maxRows: 6 }"
              class="headers-mono"
              placeholder='可选，JSON 对象，例如：{"X-Custom": "value"}'
            />
            <div class="hint">自定义请求头（JSON 对象，值必须全为字符串），留空表示无。</div>
          </div>
        </n-form-item>
        <n-form-item class="form-actions">
          <n-button :disabled="submitting" @click="void closeForm()">{{ FORM.cancel }}</n-button>
          <n-button type="primary" :loading="submitting" :disabled="submitting" @click="handleSave">{{ FORM.save }}</n-button>
        </n-form-item>
      </n-form>
    </n-modal>

    <!-- 获取模型弹窗（已保存供应商卡片入口）：复选后批量并入该供应商模型清单 -->
    <ImageModelFetchDialog
      v-if="activeFetchProvider"
      v-model:show="showFetchDialog"
      :provider="activeFetchProvider"
      :discover-state="store.discoverState"
      :discover-error="store.discoverError"
      :discovered-models="store.discoveredModels"
      :discovered-provider-id="store.discoveredProviderId"
      :on-save-selected="handleSaveDiscoveredModels"
      @discover="handleDiscover"
      @cancel-discover="handleCancelDiscover"
    />
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, reactive, ref, watch } from 'vue'
import { useMessage } from 'naive-ui'
import type { DropdownOption, FormInst, FormRules } from 'naive-ui'
import type { ImageProviderInfo } from '@shared/types/image'
import { C } from '@shared/app-config'
import { useImageSettingsStore } from '../../stores/image-settings'
import SettingsEmpty from './SettingsEmpty.vue'
import ApiKeyInput from './ApiKeyInput.vue'
import ImageModelFetchDialog from './ImageModelFetchDialog.vue'
import { useConfirmDialog } from '../../composables/useConfirmDialog'
import { usePanelDirtyFlag } from './useDraftPanel'

/** Google 图像协议标识：与 C().imageGeneration.apiTypes 中对应项全等。
 *  constants.json 未为该协议名单独设键（该文件由父代理统一维护、本任务禁改），
 *  按惯例本地定义并注释说明；apiTypes 清单变更时须同步此值 */
const GOOGLE_IMAGE_API = 'google-generative-ai'

const store = useImageSettingsStore()
const message = useMessage()
const { confirm } = useConfirmDialog()

const notConfiguredMessage = C().imageGeneration.notConfiguredMessage
const nameMaxLength = C().validation.providerNameMaxLength
const urlMaxLength = C().validation.providerUrlMaxLength
// 文案真源：settings.ui（按钮/动作）与 settings.form（表单标签/占位符/校验消息，与文本供应商表单同源）
const UI = C().settings.ui
const FORM = C().settings.form

const apiTypeOptions = computed(() => C().imageGeneration.apiTypes.map(api => ({
  label: C().imageGeneration.apiTypeLabels[api] ?? api,
  value: api
})))

function apiLabel(api: string): string {
  return C().imageGeneration.apiTypeLabels[api] ?? api
}

/** baseUrl 脱敏展示：剥离 URL 内嵌凭据（user:pass@ → ***@）、查询参数值统一打码
 *  （部分供应商允许把密钥挂在 query 上），主机与路径保留明文供辨识；非法 URL 一律显示固定占位，绝不回显原始值 */
function maskBaseUrl(raw: string, api: string): string {
  if (!raw) return api === GOOGLE_IMAGE_API ? '（官方端点）' : '（未填写）'
  try {
    const url = new URL(raw)
    const auth = url.username || url.password ? '***@' : ''
    const path = url.pathname === '/' ? '' : url.pathname
    const search = url.search
      ? `?${[...url.searchParams.keys()].map(key => `${key}=***`).join('&')}`
      : ''
    return `${url.protocol}//${auth}${url.host}${path}${search}`
  } catch {
    // URL 校验失败时禁止回显原始值：输入可能含 user:pass、query token 等敏感内容。
    return '（地址格式无效）'
  }
}

function fullModelId(provider: ImageProviderInfo, modelId: string): string {
  return `${provider.id}:${modelId}`
}

function isDefault(provider: ImageProviderInfo, modelId: string): boolean {
  return store.defaultImageModelId === fullModelId(provider, modelId)
}

function defaultMenuOptions(provider: ImageProviderInfo, modelId: string): DropdownOption[] {
  return isDefault(provider, modelId)
    ? [{ label: '清除默认图像模型', key: 'clear' }]
    : [{ label: '设为默认图像模型', key: 'set' }]
}

async function handleDefaultSelect(key: string, provider: ImageProviderInfo, modelId: string) {
  const target = key === 'set' ? fullModelId(provider, modelId) : null
  const result = await store.saveDefault(target)
  if (result.success) {
    message.success(key === 'set' ? '默认图像模型已更新' : '默认图像模型已清除')
  } else {
    message.error(result.reason || '默认图像模型保存失败')
  }
}

async function handleDelete(provider: ImageProviderInfo) {
  const result = await store.deleteProvider(provider.id)
  if (result.success) {
    message.success('图像供应商已删除')
  } else {
    message.error(result.reason || '删除图像供应商失败')
  }
}

// ── 新增/编辑表单 ──
/** uid = 行级稳定 key（splice 删除中间行时避免 :key=index 令焦点/输入法状态落错行），不参与保存载荷 */
interface ModelRow { id: string; label: string; uid: number }

let modelRowUid = 0
function newModelRow(id = '', label = ''): ModelRow {
  return { id, label, uid: ++modelRowUid }
}

const showForm = ref(false)
const submitting = ref(false)
const formRef = ref<FormInst>()
const formError = ref('')
/** 编辑目标的既有密钥状态（ApiKeyInput 的「已配置/未配置」徽标与留空=不修改语义） */
const formHasKey = ref(false)
const form = reactive({
  id: null as string | null,
  name: '',
  api: C().imageGeneration.apiTypes[0] ?? '',
  baseUrl: '',
  apiKey: '',
  headers: ''
})
const modelRows = ref<ModelRow[]>([])

const isGoogleApi = computed(() => form.api === GOOGLE_IMAGE_API)

const rules: FormRules = {
  name: [{ required: true, whitespace: true, message: FORM.nameRequired, trigger: ['blur'] }],
  api: [{ required: true, message: '请选择接口协议', trigger: ['blur', 'change'] }],
  baseUrl: [{
    validator: (_rule: unknown, value: string) => {
      const trimmed = (value ?? '').trim()
      // Google 协议允许留空（用官方端点）；其余协议必填
      if (!trimmed) return isGoogleApi.value ? true : new Error(FORM.baseUrlRequired)
      try {
        const url = new URL(trimmed)
        if (!['http:', 'https:'].includes(url.protocol)) return new Error(FORM.urlInvalid)
        return true
      } catch {
        return new Error(FORM.urlInvalid)
      }
    },
    trigger: ['blur']
  }],
  // 创建模式必填（与供应商表单弹窗同款口径）；编辑模式留空=保留既有密钥
  apiKey: [{
    validator: (_rule: unknown, value: string) => {
      if (!form.id && !formHasKey.value && !(value ?? '').trim()) return new Error(FORM.apiKeyRequired)
      return true
    },
    trigger: ['blur']
  }]
}

function resetForm() {
  form.id = null
  form.name = ''
  form.api = C().imageGeneration.apiTypes[0] ?? ''
  form.baseUrl = ''
  form.apiKey = ''
  form.headers = ''
  formHasKey.value = false
  modelRows.value = [newModelRow()]
  formError.value = ''
  resetTestState()
}

function openCreateForm() {
  resetForm()
  formBaseline = formSignature()
  showForm.value = true
}

function openEditForm(provider: ImageProviderInfo) {
  resetForm()
  form.id = provider.id
  form.name = provider.name
  form.api = provider.api
  form.baseUrl = provider.baseUrl ?? ''
  formHasKey.value = provider.hasKey
  const headers = provider.headers ?? {}
  form.headers = Object.keys(headers).length > 0 ? JSON.stringify(headers, null, 2) : ''
  modelRows.value = provider.models.length > 0
    ? provider.models.map(model => newModelRow(model.id, model.label ?? ''))
    : [newModelRow()]
  formBaseline = formSignature()
  showForm.value = true
}

/** 打开时的表单快照：模型条目/自定义头/长文本误点关闭即丢，关闭前必须能看出「改过」 */
let formBaseline = ''

function formSignature(): string {
  return JSON.stringify({ form, models: modelRows.value })
}

/** 表单弹窗草稿纳入 dirtyPanels：窗口关闭/切页守卫只认该映射，否则 Alt+F4 直接丢输入 */
const imageFormDirty = computed(() => showForm.value && formSignature() !== formBaseline)
usePanelDirtyFlag('model-tools', () => imageFormDirty.value)

/** 统一关闭出口（X/遮罩/Esc/取消）：有未保存改动先确认；保存在途时不可关闭（closable 已禁用） */
async function closeForm(): Promise<void> {
  if (!showForm.value || submitting.value) return
  if (formSignature() !== formBaseline) {
    const ok = await confirm({
      title: '放弃编辑',
      content: '图像供应商有未保存的修改，确定放弃并关闭？',
      positiveText: '放弃',
      negativeText: '继续编辑',
    })
    if (!ok) return
  }
  showForm.value = false
}

// ── 获取模型（编辑弹窗草稿态） ──
type TestState = 'idle' | 'testing' | 'success' | 'error'
const testState = ref<TestState>('idle')
const testError = ref('')
const discoveredModels = ref<Array<{ id: string; name?: string }>>([])

let testRequestId = 0
function resetTestState() {
  testRequestId++
  testState.value = 'idle'
  testError.value = ''
  discoveredModels.value = []
}

/** 解析表单高级请求头草稿：留空=无；非法 JSON/非字符串值返回错误文案（不发起网络请求） */
function parseDraftHeaders(): { ok: true; headers?: Record<string, string> } | { ok: false; error: string } {
  const raw = form.headers.trim()
  if (!raw) return { ok: true }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return { ok: false, error: '高级请求头不是合法 JSON，请检查语法（常见原因：多余/缺失逗号、引号未闭合）' }
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)
    || Object.values(parsed as Record<string, unknown>).some(value => typeof value !== 'string')) {
    return { ok: false, error: '高级请求头必须是值全为字符串的 JSON 对象' }
  }
  return { ok: true, headers: parsed as Record<string, string> }
}

async function handleTest() {
  if (testState.value === 'testing' || submitting.value) return
  const parsedHeaders = parseDraftHeaders()
  if (!parsedHeaders.ok) {
    testState.value = 'error'
    testError.value = parsedHeaders.error
    return
  }
  const id = ++testRequestId
  const providerId = form.id
  testState.value = 'testing'
  testError.value = ''
  discoveredModels.value = []
  const apiKey = form.apiKey.trim()
  const baseUrl = form.baseUrl.trim()
  const result = await store.discoverProviderModels({
    ...(providerId ? { providerId } : {}),
    api: form.api,
    ...(baseUrl ? { baseUrl } : {}),
    ...(apiKey ? { apiKey } : {}),
    ...(parsedHeaders.headers ? { headers: parsedHeaders.headers } : {})
  })
  if (id !== testRequestId || form.id !== providerId || !showForm.value) return
  if (result.success) {
    testState.value = 'success'
    discoveredModels.value = result.models ?? []
    if (discoveredModels.value.length === 0) message.info('未发现可用模型，可继续手动填写条目')
  } else {
    testState.value = 'error'
    testError.value = result.reason
    message.warning(result.reason)
  }
}

// ── 获取模型（已保存供应商卡片弹窗：复选批量保存） ──
const fetchProviderId = ref<string | null>(null)
const showFetchDialog = ref(false)
const activeFetchProvider = computed(() => (
  fetchProviderId.value ? store.providers.find(provider => provider.id === fetchProviderId.value) ?? null : null
))

function openFetchModels(provider: ImageProviderInfo) {
  fetchProviderId.value = provider.id
  showFetchDialog.value = true
}

async function handleDiscover(providerId: string) {
  if (!providerId) {
    store.cancelDiscover()
    return
  }
  await store.discoverModels(providerId)
}

function handleCancelDiscover() {
  store.cancelDiscover()
  showFetchDialog.value = false
}

async function handleSaveDiscoveredModels(providerId: string, models: Array<{ id: string; name?: string }>): Promise<boolean> {
  const result = await store.addDiscoveredModels(providerId, models)
  if (!result.success) {
    message.error(result.reason || '保存图像模型失败')
    return false
  }
  if (result.added === 0) {
    message.info(UI.getModelsAllAdded)
  } else {
    message.success(
      result.defaultApplied
        ? `已添加 ${result.added} 个模型，唯一模型已自动设为默认图像模型`
        : `已添加 ${result.added} 个模型${result.skipped > 0 ? `，跳过 ${result.skipped} 个已存在/无效条目` : ''}`
    )
  }
  return true
}

function hasRow(modelId: string): boolean {
  return modelRows.value.some(row => row.id.trim() === modelId)
}

/** 发现的模型一键填入条目：显示名称取发现结果的 name（与 id 相同或缺省时留空，跟随 id 展示） */
function fillModel(discovered: { id: string; name?: string }) {
  if (hasRow(discovered.id)) return
  modelRows.value.push(newModelRow(
    discovered.id,
    discovered.name && discovered.name !== discovered.id ? discovered.name : '',
  ))
}

function fillAllModels() {
  discoveredModels.value.forEach(fillModel)
}

// ── 保存 ──
async function handleSave() {
  if (!formRef.value) return
  formError.value = ''
  // naive-ui 的 validate() 成功 resolve void、失败 reject：内联错误由 n-form-item 承担
  const valid = await formRef.value.validate().then(() => true).catch(() => false)
  if (!valid) return

  // 模型条目：整行空白跳过；有内容则 id 必填、不以冒号开头或结尾且不得重复（重复会让默认模型指向歧义）；至少一个模型（main validateImageProvider 同口径）
  const models: Array<{ id: string; label?: string }> = []
  const seen = new Set<string>()
  for (const row of modelRows.value) {
    const id = row.id.trim()
    const label = row.label.trim()
    if (!id && !label) continue
    if (!id) {
      formError.value = '模型条目的 ID 不能为空'
      return
    }
    // 完整引用为 providerId:modelId，解析端按首个冒号切分：模型段内的冒号合法，
    // 只挡首/尾冒号（会切出空模型段）——main validateImageProvider 同口径
    if (id.startsWith(':') || id.endsWith(':')) {
      formError.value = '模型 ID 不得以冒号开头或结尾'
      return
    }
    if (seen.has(id)) {
      formError.value = `模型 ID 重复：${id}`
      return
    }
    seen.add(id)
    models.push(label ? { id, label } : { id })
  }
  if (models.length === 0) {
    formError.value = '请至少填写一个模型 ID'
    return
  }

  // 高级请求头：留空=无；非空必须是值全为字符串的 JSON 对象（与主进程校验同口径，渲染侧先行拦截）
  let headers: Record<string, string> | undefined
  const rawHeaders = form.headers.trim()
  if (rawHeaders) {
    let parsed: unknown
    try {
      parsed = JSON.parse(rawHeaders)
    } catch {
      formError.value = '高级请求头不是合法 JSON，请检查语法（常见原因：多余/缺失逗号、引号未闭合）'
      return
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)
      || Object.values(parsed as Record<string, unknown>).some(value => typeof value !== 'string')) {
      formError.value = '高级请求头必须是值全为字符串的 JSON 对象'
      return
    }
    headers = parsed as Record<string, string>
  }

  const baseUrl = form.baseUrl.trim()
  const apiKey = form.apiKey.trim()
  submitting.value = true
  try {
    const response = await store.saveProvider({
      // id 缺省=新建（服务端生成）；apiKey 留空=保留既有密钥（契约口径），故仅在非空时携带
      ...(form.id ? { id: form.id } : {}),
      name: form.name.trim(),
      api: form.api,
      ...(baseUrl ? { baseUrl } : {}),
      ...(apiKey ? { apiKey } : {}),
      models,
      ...(headers ? { headers } : {})
    })
    if (response.success) {
      // 唯一模型场景由主进程补位默认（配置陷阱防护），提示语点明这步是自动发生的
      message.success(response.defaultApplied ? '图像供应商已保存，唯一模型已自动设为默认图像模型' : '图像供应商已保存')
      showForm.value = false
    } else {
      // 失败原因内联展示（对齐供应商表单弹窗 errors.submit 通道），表单保持打开、输入不丢
      formError.value = response.reason
    }
  } finally {
    submitting.value = false
  }
}

// ── 默认作者名（config.json defaultAuthorName）──
/** 作者名长度上限：真源 defaults/constants.json validation.authorNameMaxLength（与主进程 SETTINGS_AUTHOR_SAVE 校验同源） */
const AUTHOR_NAME_MAX_LENGTH = C().validation.authorNameMaxLength

// 作者名草稿：独立于 useDraftPanel（其绑定 settings store 的 loadGlobal/dirtyPanels 通道，
// 而作者名走 image-settings store）；简单单字段草稿 + dirty 比对
const authorDraft = ref('')
watch(() => store.authorName, (value, oldValue) => {
  // 在途输入保护：loadAuthor 返回时若用户已在旧值基础上键入，保留草稿（dirty 保持），不覆盖输入
  if (oldValue !== undefined && authorDraft.value !== oldValue && authorDraft.value.trim() !== value.trim()) return
  authorDraft.value = value
}, { immediate: true })
const authorDirty = computed(() => authorDraft.value.trim() !== store.authorName.trim())
// 作者名草稿纳入设置窗守卫面：否则切面板/关窗会静默丢掉未保存的输入（面板内其它草稿同款）
usePanelDirtyFlag('model-tools', () => authorDirty.value)

async function handleSaveAuthor() {
  const ok = await store.saveAuthor(authorDraft.value)
  if (ok) {
    // 回写 trim 值对齐已保存形态（saveAuthor 成功后 authorName 已 trim，此处同步草稿防 dirty 残留）
    authorDraft.value = store.authorName
    message.success('默认作者名已保存')
  } else {
    // 错误就地显示在输入框下方（面板不切走输入框），toast 只做即时提醒
    message.error(store.authorError || '保存失败')
  }
}

onMounted(() => { void store.loadProviders(); void store.loadAuthor() })
</script>

<style scoped>
.image-panel { display: grid; gap: var(--ink-sp-4); }
.image-loading { padding: var(--ink-sp-2) 0; }
.image-error { display: grid; gap: var(--ink-sp-2); }
.image-provider-list { display: flex; flex-direction: column; gap: var(--ink-sp-4); }
/* 卡片视觉对齐 ProviderCard（同一 design token 组，禁硬编码色值）：只读卡片不设 hover 反馈 */
.image-provider-card {
  border: 1px solid var(--ink-border);
  border-radius: var(--ink-radius-md);
  background: var(--ink-panel-raised);
}
.provider-card-head {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: var(--ink-sp-3);
  padding: var(--ink-sp-3) var(--ink-sp-4);
  flex-wrap: wrap;
}
.provider-card-info {
  display: flex;
  align-items: center;
  gap: var(--ink-sp-3);
  flex-wrap: wrap;
  min-width: 0;
}
.provider-card-name {
  font-weight: 600;
  font-size: var(--ink-fs-xl);
  color: var(--ink-text);
}
.provider-card-url {
  font-size: var(--ink-fs-sm);
  color: var(--ink-text-sub);
}
.provider-model-count {
  font-size: var(--ink-fs-sm);
  color: var(--ink-text-sub);
}
.provider-card-actions {
  display: flex;
  gap: var(--ink-sp-2);
  align-items: center;
  flex-wrap: wrap;
}
.provider-card-models {
  padding: 0 var(--ink-sp-4) var(--ink-sp-4);
  border-top: 1px solid var(--ink-border-light);
}
.model-tags {
  display: flex;
  flex-wrap: wrap;
  gap: var(--ink-sp-2);
  margin-top: var(--ink-sp-3);
}
.model-tag {
  display: inline-flex;
  align-items: center;
  gap: var(--ink-sp-1);
  padding: var(--ink-sp-0) var(--ink-sp-2);
  background: var(--ink-bg-sub);
  border: 1px solid var(--ink-border-light);
  border-radius: var(--ink-radius-sm);
  font-size: var(--ink-fs-sm);
  color: var(--ink-text);
  line-height: 1.8;
}
.empty-models {
  color: var(--ink-text-sub);
  font-size: var(--ink-fs-sm);
  margin-top: var(--ink-sp-3);
}
/* 默认模型徽标：形态对齐 ProviderCard 的 think-badge（pill 小按钮，on 态 primary 底） */
.default-badge {
  display: inline-flex;
  align-items: center;
  padding: 0 var(--ink-sp-2);
  height: 18px;
  border: 1px solid var(--ink-border-light);
  border-radius: var(--ink-radius-pill);
  background: transparent;
  cursor: pointer;
  font: inherit;
  font-size: var(--ink-fs-xs);
  line-height: 1;
  color: var(--ink-text-sub);
  opacity: 0.75;
  transition: background-color var(--ink-duration-fast) var(--ink-ease-out), color var(--ink-duration-fast) var(--ink-ease-out), opacity var(--ink-duration-fast) var(--ink-ease-out);
}
.default-badge:hover { opacity: 1; }
.default-badge.on {
  background: var(--ink-primary);
  border-color: var(--ink-primary);
  color: var(--ink-on-primary);
  opacity: 1;
}
.panel-actions { display: flex; justify-content: flex-end; }
.image-form { padding: var(--ink-sp-1); }
.image-form :deep(.n-form-item) { margin-bottom: var(--ink-sp-4); }
.image-form :deep(.n-form-item:last-child) { margin-bottom: 0; }
.form-error { margin-bottom: var(--ink-sp-3); }
.form-actions {
  padding-top: var(--ink-sp-3);
  border-top: 1px solid var(--ink-border-light);
  margin-top: var(--ink-sp-1);
}
.form-actions :deep(.n-form-item-blank) {
  justify-content: flex-end;
  gap: var(--ink-sp-2);
}
.full-width { width: 100%; }
.field-stack { display: grid; gap: var(--ink-sp-1); width: 100%; }
.hint {
  font-size: var(--ink-fs-sm);
  line-height: 1.6;
  color: var(--ink-text-sub);
}
.model-rows { display: grid; gap: var(--ink-sp-2); width: 100%; }
.model-row { display: flex; gap: var(--ink-sp-2); align-items: center; }
.model-row .row-id { flex: 1 1 55%; }
.model-row .row-label { flex: 1 1 45%; }
.model-row-actions { display: flex; }
.test-row { display: flex; align-items: center; gap: var(--ink-sp-2); flex-wrap: wrap; }
.test-status { color: var(--ink-text-sub); font-size: var(--ink-fs-sm); }
.test-status.error { color: var(--ink-error); }
.discovered {
  border: 1px solid var(--ink-border-light);
  border-radius: var(--ink-radius-sm);
  padding: var(--ink-sp-2) var(--ink-sp-3);
  display: grid;
  gap: var(--ink-sp-2);
}
.discovered-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--ink-sp-2);
  color: var(--ink-text);
  font-size: var(--ink-fs-sm);
}
.discovered-list { display: flex; flex-direction: column; gap: var(--ink-sp-1); }
.discovered-item { display: flex; align-items: center; justify-content: space-between; gap: var(--ink-sp-2); }
.discovered-name { font-size: var(--ink-fs-sm); color: var(--ink-text-sub); }
.headers-mono :deep(textarea) { font-family: var(--ink-font-mono); font-size: var(--ink-fs-base); }
@media (max-width: 1000px) {
  .provider-card-head { flex-direction: column; align-items: stretch; }
  .provider-card-actions { justify-content: flex-end; }
  .model-row { flex-wrap: wrap; }
}
/* 默认作者名区块：与供应商清单用浅分隔线划界（空态/清单与作者名是两个语义分区） */
.author-section { display: grid; gap: var(--ink-sp-2); padding-top: var(--ink-sp-4); border-top: 1px solid var(--ink-border-light); }
.author-section-head { display: flex; align-items: center; justify-content: space-between; gap: var(--ink-sp-3); }
.author-section-title { font-size: var(--ink-fs-lg); font-weight: 600; color: var(--ink-text); margin: 0; }
.author-hint { color: var(--ink-text-sub); font-size: var(--ink-fs-sm); line-height: 1.6; margin: 0; }
.author-error { display: grid; gap: var(--ink-sp-2); }

</style>
