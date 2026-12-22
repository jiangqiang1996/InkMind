<template>
  <n-modal
    :show="props.show"
    preset="card"
    :class="['provider-dialog', showCatalogPane ? 'ink-modal-2xl' : 'ink-modal-lg']"
    :title="dialogTitle"
    :aria-label="dialogTitle"
    :mask-closable="!props.submitting"
    :closable="!props.submitting"
    :close-on-esc="!props.submitting"
    @update:show="handleShowUpdate"
    @after-enter="focusFirstField"
  >
    <div class="provider-dialog-body">
      <!-- 接入方式（仅新建）：目录接入与自定义接入字段集不同，切换即重置草稿 -->
      <div v-if="!isEdit" class="provider-source">
        <span class="provider-source-label">{{ UI.sourceLabel }}</span>
        <n-radio-group :value="source" size="small" @update:value="handleSourceUpdate">
          <n-radio-button value="catalog">{{ UI.sourceCatalog }}</n-radio-button>
          <n-radio-button value="custom">{{ UI.sourceCustom }}</n-radio-button>
        </n-radio-group>
        <span v-if="source === 'custom'" class="provider-source-hint">{{ UI.customHint }}</span>
      </div>

      <div class="provider-layout" :class="{ 'with-catalog': showCatalogPane }">
        <!-- 左栏：官方目录清单（新建 + 目录模式）。条目自带元信息（模型数/是否要 Key/环境值/端点），
             选中前即可判断要填什么；已添加条目禁用并标注，避免重复添加 -->
        <aside v-if="showCatalogPane" class="catalog-pane">
          <div class="pane-head">
            <span class="pane-title">{{ UI.catalogSectionTitle }}</span>
            <span class="pane-count">{{ listCountText }}</span>
          </div>
          <n-input
            ref="catalogSearch"
            v-model:value="keyword"
            size="small"
            clearable
            :placeholder="UI.catalogSearchPlaceholder"
            class="catalog-search"
          >
            <template #prefix><n-icon :size="14"><Search /></n-icon></template>
          </n-input>
          <div class="catalog-list">
            <button
              v-for="option in filteredOptions"
              :key="option.id"
              type="button"
              class="catalog-item"
              :class="{ active: option.id === selectedId, added: option.configured }"
              :disabled="option.configured"
              :aria-pressed="option.id === selectedId"
              @click="selectCatalog(option)"
            >
              <span class="item-name">{{ option.name }}</span>
              <span class="item-meta">
                <span class="item-tag">{{ modelCountText(option.modelCount) }}</span>
                <span class="item-tag">{{ option.keyOptional ? UI.catalogKeyOptionalTag : UI.catalogKeyRequiredTag }}</span>
                <span v-if="option.envFields.length > 0" class="item-tag">{{ envCountText(option.envFields.length) }}</span>
                <span v-if="option.requiresBaseUrl" class="item-tag">{{ UI.catalogBaseUrlTag }}</span>
                <span v-if="option.configured" class="item-tag done">{{ UI.catalogAddedTag }}</span>
              </span>
            </button>
            <p v-if="filteredOptions.length === 0" class="catalog-empty">{{ UI.catalogListEmpty }}</p>
          </div>
          <div v-if="store.catalogProvidersError" class="catalog-error">
            <span class="catalog-error-text">{{ store.catalogProvidersError }}</span>
            <n-button size="tiny" @click="store.loadCatalogProviders()">{{ UI.retry }}</n-button>
          </div>
        </aside>

        <!-- 右栏：目录条目身份块 + 表单字段（目录模式未选中时为指引空态） -->
        <section class="detail-pane">
          <n-alert v-if="props.errors?.submit" :title="props.errors.submit" type="error" show-icon class="form-error" />
          <div v-if="catalogEmpty" class="detail-empty">
            <p class="empty-title">{{ UI.catalogPickFirst }}</p>
            <p class="empty-hint">{{ UI.catalogSectionHint }}</p>
          </div>
          <n-form
            v-else
            ref="formRef"
            :model="localForm"
            :rules="rules"
            label-placement="top"
            class="provider-form"
            @submit.prevent
          >
            <!-- 目录条目身份块：名称与端点/协议由目录提供（不可编辑），单行排布徽标 + 目录标识 + Key 获取入口 -->
            <div v-if="catalogMode" class="provider-identity">
              <span class="identity-name">{{ identityName }}</span>
              <n-tag size="small" type="success">{{ UI.catalogBadge }}</n-tag>
              <n-tag v-if="selectedOption?.keyOptional" size="small">{{ UI.catalogKeyOptionalTag }}</n-tag>
              <n-tag v-if="selectedOption?.requiresBaseUrl" size="small">{{ UI.catalogBaseUrlTag }}</n-tag>
              <span v-if="selectedOption" class="identity-meta">{{ modelCountText(selectedOption.modelCount) }}</span>
              <span class="identity-meta">{{ UI.catalogIdentityIdLabel }}：<code class="ink-mono">{{ selectedOption?.id ?? localForm.id }}</code></span>
              <a v-if="selectedOption?.helpUrl" :href="selectedOption.helpUrl" target="_blank" rel="noopener">{{ UI.keyHelp }} ↗</a>
              <p v-if="selectedOption?.keyOptional" class="identity-hint">{{ UI.catalogKeyOptionalHint }}</p>
              <p v-else-if="catalogMode && !selectedOption" class="identity-hint identity-drift">{{ UI.catalogIdentityDrift }}</p>
            </div>

            <!-- 基础字段：名称 / 端点 / 线协议 / 凭据（目录条目只留凭据与按需端点；
                 端点与凭据同为单行输入，有端点时并排成一行，不为短字段各占一行 -->
            <div class="field-grid">
              <n-form-item v-if="!catalogMode" :label="FORM.nameLabel" path="name">
                <n-input ref="nameInput" v-model:value="localForm.name" :placeholder="FORM.namePlaceholder" />
              </n-form-item>
              <n-form-item :label="FORM.baseUrlLabel" path="baseUrl">
                <div class="stack-field">
                  <n-input v-model:value="localForm.baseUrl" :placeholder="baseUrlPlaceholder" class="ink-mono" />
                  <p v-if="catalogMode && !catalogRequiresBaseUrl" class="hint">{{ UI.catalogBaseUrlHint }}</p>
                </div>
              </n-form-item>
              <n-form-item v-if="!catalogMode" :label="FORM.apiTypeLabel" path="api" class="field-wide">
                <n-select v-model:value="localForm.api" :placeholder="FORM.apiTypePlaceholder" class="full-width" :options="apiTypeOptions" />
              </n-form-item>
              <n-form-item :label="FORM.apiKeyLabel" path="apiKey">
                <div class="stack-field">
                  <ApiKeyInput v-model="localForm.apiKey" :has-key="props.provider?.hasApiKey === true" />
                  <p v-if="apiKeyHint" class="hint">{{ apiKeyHint }}</p>
                </div>
              </n-form-item>
            </div>

            <!-- 附加环境值：仅目录声明需要（或既有值待保留）的供应商展示，其余目录条目零附加表单项 -->
            <n-form-item v-if="envVisible" :label="UI.catalogEnvSectionLabel">
              <div class="stack-field">
                <div v-for="(row, index) in envRows" :key="row.uid" class="kv-row">
                  <n-input v-model:value="row.key" :placeholder="FORM.envKeyPlaceholder" class="ink-mono" />
                  <n-input v-model:value="row.value" :placeholder="FORM.envValuePlaceholder" class="ink-mono" />
                  <n-button size="small" @click="envRows.splice(index, 1)">{{ FORM.rowRemove }}</n-button>
                </div>
                <n-button size="small" @click="envRows.push({ key: '', value: '', uid: nextRowUid() })">{{ FORM.envAdd }}</n-button>
                <p class="hint">{{ envSectionHint }}</p>
              </div>
            </n-form-item>

            <!-- 高级区（请求头/容量覆盖/高级 JSON）仅手工供应商展示，默认折叠：
                 目录条目的协议兼容与模型清单由目录提供，既有值随表单数据原样提交（不展示不修改） -->
            <n-collapse v-if="!catalogMode" v-model:expanded="advancedExpanded" class="advanced-collapse">
              <n-collapse-item name="advanced" :title="UI.advancedSectionTitle">
                <template #header-extra>
                  <span v-if="advancedFilledCount > 0" class="advanced-badge">{{ advancedFilledText }}</span>
                </template>
                <div class="stack-field">
                  <div class="stack-label">{{ FORM.headersSectionLabel }}</div>
                  <div v-for="(row, index) in headerRows" :key="row.uid" class="kv-row">
                    <n-input v-model:value="row.key" :placeholder="FORM.headersKeyPlaceholder" class="ink-mono" @update:value="headersTouched = true" />
                    <n-input v-model:value="row.value" :placeholder="FORM.headersValuePlaceholder" class="ink-mono" @update:value="headersTouched = true" />
                    <n-button size="small" @click="headerRows.splice(index, 1); headersTouched = true">{{ FORM.rowRemove }}</n-button>
                  </div>
                  <n-button size="small" @click="headerRows.push({ key: '', value: '', uid: nextRowUid() }); headersTouched = true">{{ FORM.headersAdd }}</n-button>
                  <p class="hint">{{ FORM.headersSectionHint }}</p>
                </div>
                <div class="stack-field">
                  <div class="stack-label">{{ FORM.overridesSectionLabel }}</div>
                  <div v-for="(row, index) in overrideRows" :key="row.uid" class="kv-row">
                    <n-input v-model:value="row.modelId" :placeholder="FORM.overridesModelPlaceholder" class="ink-mono" @update:value="overridesTouched = true" />
                    <n-input v-model:value="row.contextWindow" :placeholder="UI.modelContextWindowPlaceholder" class="ink-mono" @update:value="overridesTouched = true" />
                    <n-input v-model:value="row.maxTokens" :placeholder="UI.modelMaxTokensPlaceholder" class="ink-mono" @update:value="overridesTouched = true" />
                    <n-button size="small" @click="overrideRows.splice(index, 1); overridesTouched = true">{{ FORM.rowRemove }}</n-button>
                  </div>
                  <n-button size="small" @click="overrideRows.push({ modelId: '', contextWindow: '', maxTokens: '', uid: nextRowUid() }); overridesTouched = true">{{ FORM.overridesAdd }}</n-button>
                  <p class="hint">{{ FORM.overridesSectionHint }}</p>
                </div>
                <div class="stack-field">
                  <div class="stack-label">{{ FORM.advancedLabel }}</div>
                  <n-input
                    v-model:value="advancedConfigText"
                    type="textarea"
                    :autosize="{ minRows: 4, maxRows: 10 }"
                    :placeholder="FORM.advancedPlaceholder"
                    class="ink-mono"
                  />
                  <p class="hint">{{ FORM.advancedHint }}</p>
                  <p class="hint">{{ FORM.advancedMergeHint }}</p>
                </div>
              </n-collapse-item>
            </n-collapse>
          </n-form>
        </section>
      </div>
    </div>
    <template #footer>
      <div class="provider-dialog-actions">
        <n-button :disabled="props.submitting" @click="handleCancel">{{ FORM.cancel }}</n-button>
        <n-button type="primary" :loading="props.submitting" :disabled="props.submitting" @click="handleSave">{{ FORM.save }}</n-button>
      </div>
    </template>
  </n-modal>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useMessage } from 'naive-ui'
import type { FormInst, FormRules, InputInst } from 'naive-ui'
import { Search } from '@vicons/tabler'
import type { CatalogProviderOption, Provider, ProviderFormData } from '@shared/types'
import { C } from '@shared/app-config'
import { replacePlaceholder } from '@shared/text-template'
import { useSettingsStore } from '../../stores/settings'
import { useConfirmDialog } from '../../composables/useConfirmDialog'
import { useModalAutofocus } from '../../composables/useModalAutofocus'
import { usePanelDirtyFlag } from './useDraftPanel'
import ApiKeyInput from './ApiKeyInput.vue'
import {
  headerRowsFrom,
  overrideRowsFrom,
  validateHeaderRows,
  headersFromRows,
  validateOverrideRows,
  overridesFromRows,
  isAdvancedObject,
  parseAdvancedJson,
  keyValueRowsFrom,
  validateKeyValueRows,
  keyValueFromRows,
  type HeaderRow,
  type OverrideRow,
} from '@shared/provider-advanced'

interface Props {
  /** 弹窗开关（受控于父级 SettingsLayout） */
  show: boolean
  /** 编辑目标（null = 新建）；条目类型（官方目录 / 手工）由它决定，父级不再传模式 */
  provider: Provider | null
  /** 保存中：锁定关闭路径与重复提交（in-flight 失败会写回已关闭表单） */
  submitting?: boolean
  /** 提交失败原因（父级 store 的 providerFormErrors） */
  errors?: Record<string, string>
}

const props = defineProps<Props>()

const emit = defineEmits<{
  (e: 'update:show', value: boolean): void
  (e: 'save', data: ProviderFormData): void
}>()

const store = useSettingsStore()
const message = useMessage()
const { confirm } = useConfirmDialog()
/** 表单标签与校验文案（真源 defaults/constants.json settings.form；主进程 validateProvider 同键读取，消除双源） */
const FORM = C().settings.form
/** 设置窗口界面文案（真源 defaults/constants.json settings.ui） */
const UI = C().settings.ui

const apiTypeOptions = computed(() => C().app.apiTypes.map(item => ({ label: C().app.apiTypeLabels[item] ?? item, value: item })))

// 基础表单字段；其余字段一律视为高级配置，以高级 JSON 文本框为唯一事实源
// （主进程 providerSave 仅持久化 headers/compat/modelOverrides 白名单键，
//  其余自定义键保存后被丢弃——placeholder/hint 已向用户声明该口径）。
// 同源锚定：清单与 shared/types ProviderFormData 的基础字段（id/hasApiKey/name/apiKey/baseUrl/api/catalog/env）
// 一一对应，新增基础字段须同步类型、本清单与主进程持久化逻辑三处，否则新字段会被当作高级配置剥离
const BASIC_FORM_KEYS = ['id', 'hasApiKey', 'name', 'apiKey', 'baseUrl', 'api', 'catalog', 'env']

const source = ref<'catalog' | 'custom'>('catalog')
const localForm = ref<ProviderFormData>({ name: '', apiKey: '', baseUrl: '' })
const advancedConfigText = ref('')
/** 结构化行编辑（请求头/容量覆盖/目录环境值）：打开弹窗时由条目回填；行变动即脏标记，
 *  保存时脏分区覆盖文本框同名字段，未动过的分区以文本框为准（e2e 直填 JSON 路径不受影响） */
const headerRows = ref<Array<HeaderRow & { uid: number }>>([])
const overrideRows = ref<Array<OverrideRow & { uid: number }>>([])
const envRows = ref<Array<HeaderRow & { uid: number }>>([])
let rowUidSeq = 0
const nextRowUid = (): number => ++rowUidSeq
/** 行稳定键：删除中间行时避免 :key=index 让焦点/输入法状态落错行（与 ImageGenerationPanel 同口径） */
const withRowUids = <T,>(rows: T[]): Array<T & { uid: number }> => rows.map(row => ({ ...row, uid: nextRowUid() }))
const headersTouched = ref(false)
const overridesTouched = ref(false)
const keyword = ref('')
const advancedExpanded = ref(false)
const formRef = ref<FormInst>()

const isEdit = computed(() => props.provider !== null)
const dialogTitle = computed(() => (isEdit.value ? UI.editProvider : UI.addProvider))
/** 目录模式：编辑按条目类型、新建跟随接入方式（未选中条目时右栏渲染指引空态，不误落自定义字段） */
const catalogMode = computed(() => (isEdit.value ? props.provider?.catalog === true : source.value === 'catalog'))
/** 目录清单只在「新建 + 目录模式」下出现：编辑既有条目无需再选目录 */
const showCatalogPane = computed(() => !isEdit.value && source.value === 'catalog')
const selectedId = computed<string | null>(() => (catalogMode.value ? (localForm.value.id ?? null) : null))
const selectedOption = computed<CatalogProviderOption | null>(() => {
  if (!catalogMode.value || !localForm.value.id) return null
  return store.catalogProviders.find(option => option.id === localForm.value.id) ?? null
})
const identityName = computed(() => selectedOption.value?.name ?? localForm.value.name)
const catalogEmpty = computed(() => catalogMode.value && !localForm.value.id)

// 打开即聚焦首个可交互控件：目录模式聚焦清单搜索框，自定义/编辑聚焦名称框；
// 目录条目编辑（两处都无）静默跳过，焦点留在原处
const catalogSearch = ref<InputInst>()
const nameInput = ref<InputInst>()
const firstField = computed(() => (showCatalogPane.value ? catalogSearch.value : nameInput.value))
const focusFirstField = useModalAutofocus(firstField)

/** 清单过滤：按名称或条目标识匹配（40+ 条虚拟滚动不适用，这里是常驻列表 + 搜索框） */
const filteredOptions = computed(() => {
  const needle = keyword.value.trim().toLowerCase()
  if (!needle) return store.catalogProviders
  return store.catalogProviders.filter(option => option.name.toLowerCase().includes(needle) || option.id.toLowerCase().includes(needle))
})
const listCountText = computed(() => replacePlaceholder(
  replacePlaceholder(
    UI.catalogListCount,
    '{available}', String(store.catalogProviders.filter(option => !option.configured).length),
  ),
  '{configured}', String(store.catalogProviders.filter(option => option.configured).length),
))

function modelCountText(count: number) {
  return replacePlaceholder(UI.catalogModelCount, '{count}', String(count))
}
function envCountText(count: number) {
  return replacePlaceholder(UI.catalogEnvCountTag, '{count}', String(count))
}

/** 端点：目录条目均可自定义，留空即继承目录官方端点；requiresBaseUrl（Azure 等）仍必填 */
const catalogRequiresBaseUrl = computed(() => selectedOption.value?.requiresBaseUrl === true)
/** 端点占位符：目录条目展示官方端点（留空即使用该地址），手工接入用通用示例 */
const baseUrlPlaceholder = computed(() => selectedOption.value?.baseUrl ?? FORM.baseUrlPlaceholder)
/** 端点格式守卫：空值放行（必填由 required 规则裁决），非空时只接受 http/https URL */
function validateBaseUrl(_rule: unknown, value: string) {
  if (!value) return true
  try {
    const url = new URL(value)
    if (!['http:', 'https:'].includes(url.protocol)) return new Error(FORM.urlInvalid)
    return true
  } catch { return new Error(FORM.urlInvalid) }
}
/** 环境值可见性：仅目录声明需要该供应商的环境字段（或既有环境值待保留——不展示即无从维护，
 *  且保存以表单单据为准会静默清空既有键）时展示；普通目录条目零附加表单项 */
const envVisible = computed(() => catalogMode.value && ((selectedOption.value?.envFields.length ?? 0) > 0 || envRows.value.length > 0))
/** Key 字段下方的按需说明：目录条目按声明给「免 Key / 需 Key」口径；手工条目恒提示可留空 */
const apiKeyHint = computed(() => {
  const option = selectedOption.value
  // 目录条目已从目录消失（依赖升级漂移）时不给 Key 结论，避免按未知形态误导
  if (!catalogMode.value || !option) return FORM.apiKeyOptionalHint
  return option.keyOptional ? UI.catalogKeyOptionalHint : UI.catalogKeyRequiredHint
})
/** 环境值分区提示：基础口径 + 该供应商声明的必需环境名（目录覆盖层） */
const envSectionHint = computed(() => {
  const names = selectedOption.value?.envFields.map(field => field.name) ?? []
  return names.length > 0 ? `${UI.catalogEnvSectionHint}（该供应商需要：${names.join('、')}）` : UI.catalogEnvSectionHint
})
/** 高级区已填项计数（请求头行 + 容量覆盖行 + 高级 JSON）：折叠状态下也让用户看见里面填过东西 */
const advancedFilledCount = computed(() => headerRows.value.length + overrideRows.value.length + (advancedConfigText.value.trim() ? 1 : 0))
const advancedFilledText = computed(() => UI.advancedFilledBadge.replace('{count}', String(advancedFilledCount.value)))

const rules = computed<FormRules>(() => ({
  name: [{ required: true, message: FORM.nameRequired, trigger: ['blur'] }],
  apiKey: catalogMode.value && !isEdit.value && selectedOption.value && !selectedOption.value.keyOptional
    ? [{ required: true, message: UI.catalogKeyRequiredHint, trigger: 'blur' }]
    : [],
  // 端点：目录条目均可自定义（留空继承官方端点），requiresBaseUrl 与手工接入必填
  baseUrl: (catalogMode.value && !catalogRequiresBaseUrl.value)
    ? [{ validator: validateBaseUrl, trigger: ['blur'] }]
    : [
        { required: true, message: catalogRequiresBaseUrl.value ? FORM.catalogBaseUrlRequired : FORM.baseUrlRequired, trigger: ['blur'] },
        { validator: validateBaseUrl, trigger: ['blur'] },
      ],
  // 模板 path="api" 需配套规则才有内联校验：主进程对创建/编辑均强制 API 类型合法（app.apiTypes.includes(data.api)），
  // 缺失时创建模式可通过 validate() 再经 IPC 报「API 类型无效」顶部 alert，字段无内联定位；
  // 目录条目协议由目录提供，无该字段也无该规则
  api: catalogMode.value ? [] : [{ required: true, message: FORM.apiTypeRequired, trigger: ['blur', 'change'] }],
}))

/**
 * 未保存改动签名：只看用户可输入项。
 * 「仅选中目录条目」不算改动——那是导航而非输入，不据此追问丢弃确认；
 * 目录条目预填的环境值行同样不算（键名由目录给出，用户尚未填值）。
 */
const inputSignature = computed(() => JSON.stringify({
  // 目录条目的名称由目录给出（选中即填），不是用户输入，不计入脏判定
  name: catalogMode.value ? '' : localForm.value.name,
  baseUrl: localForm.value.baseUrl,
  api: localForm.value.api ?? '',
  apiKey: localForm.value.apiKey.trim(),
  env: envRows.value.filter(row => row.value.trim() || envRowIsUserTyped(row)).map(row => [row.key, row.value]),
  headers: headerRows.value,
  overrides: overrideRows.value,
  advanced: advancedConfigText.value.trim(),
}))
/** 环境值行是否被用户动过（预填行的键名来自目录，仅键名变化不算输入） */
function envRowIsUserTyped(row: HeaderRow) {
  return !selectedOption.value?.envFields.some(field => field.name === row.key)
}
const baselineSignature = ref('')
const dirty = computed(() => props.show && inputSignature.value !== baselineSignature.value)
// 设置窗关窗/切页守卫只认 dirtyPanels：弹窗内草稿也必须登记，否则 Alt+F4 会直接丢失输入
usePanelDirtyFlag('providers', () => dirty.value)

/** 打开即按目标重建草稿并落基线签名（弹窗常驻挂载，靠 show 翻转重建，避免上次草稿带入） */
function resetDraft() {
  const provider = props.provider
  source.value = 'catalog'
  keyword.value = ''
  advancedExpanded.value = false
  const seed: ProviderFormData = provider
    ? {
        id: provider.id,
        hasApiKey: provider.hasApiKey,
        name: provider.name,
        apiKey: '',
        baseUrl: provider.baseUrl,
        api: provider.api,
        catalog: provider.catalog,
        env: provider.env,
        headers: provider.headers,
        compat: provider.compat,
        modelOverrides: provider.modelOverrides,
      }
    : { name: '', apiKey: '', baseUrl: '' }
  localForm.value = { ...seed }
  const advanced: Record<string, unknown> = {}
  Object.entries(seed).forEach(([key, value]) => {
    if (!BASIC_FORM_KEYS.includes(key) && value !== undefined) advanced[key] = value
  })
  // 回填高级配置 JSON：除基础表单字段外全部序列化（当前数据源只含白名单键 + apiKey 派生字段）
  try {
    advancedConfigText.value = Object.keys(advanced).length > 0 ? JSON.stringify(advanced, null, 2) : ''
  } catch {
    advancedConfigText.value = ''
  }
  headerRows.value = withRowUids(headerRowsFrom(seed.headers))
  overrideRows.value = withRowUids(overrideRowsFrom(seed.modelOverrides))
  envRows.value = withRowUids(keyValueRowsFrom(seed.env))
  headersTouched.value = false
  overridesTouched.value = false
  formRef.value?.restoreValidation()
  baselineSignature.value = inputSignature.value
}

// 不开 deep:true——父级只在开关翻转时给新值，引用变更即触发；
// 深监听反而会在本地编辑期反复重建草稿、丢失用户输入
watch(() => props.show, visible => { if (visible) resetDraft() })

/** 接入方式切换（仅新建）：两模式字段集不同，切换即重置草稿（保留半套输入会误导提交）。
 *  已填内容会被清空，先让用户确认；切换后基线同步到空表单，避免「什么都没填却提示未保存」。 */
async function handleSourceUpdate(value: string | number) {
  const next = value === 'custom' ? 'custom' : 'catalog'
  if (next === source.value) return
  if (dirty.value) {
    const discard = await confirm({
      title: '切换接入方式',
      content: '切换接入方式会清空当前已填的供应商信息，确定继续？',
      positiveText: '切换',
      negativeText: '取消',
    })
    if (!discard) return
  }
  source.value = next
  localForm.value = { name: '', apiKey: '', baseUrl: '' }
  advancedConfigText.value = ''
  headerRows.value = []
  overrideRows.value = []
  envRows.value = []
  headersTouched.value = false
  overridesTouched.value = false
  keyword.value = ''
  formRef.value?.restoreValidation()
  baselineSignature.value = inputSignature.value
}

/** 选中目录条目：身份与字段集一次到位（环境字段名由目录预填，用户只填值）。
 *  已填内容会被替换，先确认；选中是导航，基线同步到预填形态，避免误报未保存。 */
async function selectCatalog(option: CatalogProviderOption) {
  if (option.configured) return
  if (dirty.value) {
    const discard = await confirm({
      title: '切换供应商',
      content: '切换供应商会清空当前已填的 API Key 与自定义字段，确定继续？',
      positiveText: '切换',
      negativeText: '取消',
    })
    if (!discard) return
  }
  const env = option.envFields.length > 0
    ? Object.fromEntries(option.envFields.map(field => [field.name, '']))
    : undefined
  localForm.value = {
    id: option.id,
    name: option.name,
    apiKey: '',
    baseUrl: '',
    catalog: true,
    ...(env === undefined ? {} : { env }),
  }
  envRows.value = withRowUids(keyValueRowsFrom(env))
  // 关键词保留：同一厂商可能有多条线（网关/区域端点），连续添加不必反复清空搜索
  formRef.value?.restoreValidation()
  baselineSignature.value = inputSignature.value
}

/** 显式取消：用户已表明丢弃意图，不再追问未保存确认（追问只加在意外关闭路径上） */
function handleCancel() {
  emit('update:show', false)
}

/** 意外关闭（X / 遮罩 / Esc）：草稿有输入时先确认，避免已填的 Key 与环境值被无声丢弃。
 *  保留则不emit —— n-modal 的 show 受控于本组件的 props.show，不改即维持打开 */
async function requestClose() {
  if (props.submitting) return
  if (!dirty.value) {
    emit('update:show', false)
    return
  }
  const discard = await confirm({
    title: UI.dirtyTitle,
    content: UI.providerFormDirtyContent,
    positiveText: UI.dirtyClosePositive,
    negativeText: FORM.cancel
  })
  if (discard) emit('update:show', false)
}

function handleShowUpdate(next: boolean) {
  if (next) {
    emit('update:show', true)
    return
  }
  void requestClose()
}

async function handleSave() {
  // 目录模式未选中条目：唯一可点动作给出明确指引（保存按钮不禁用以保留失败原因反馈通道）
  // 判在 formRef 之前——空态下 n-form 根本不渲染，表单实例不存在
  if (catalogEmpty.value) {
    message.error(UI.catalogPickFirst)
    return
  }
  if (!formRef.value) return
  // naive-ui 的 validate() 成功时 resolve void（而非 true），失败时 reject
  const valid = await formRef.value.validate().then(() => true).catch(() => false)
  if (valid !== true) return
  let advanced: Record<string, unknown> | undefined
  if (advancedConfigText.value.trim()) {
    // 解析与形状判定单源 @shared/provider-advanced（与 ProviderCard 同口径，禁止本地自写）
    const parsed = parseAdvancedJson(advancedConfigText.value)
    if (!parsed.ok) {
      message.error(parsed.error === 'invalid-json' ? FORM.advancedJsonInvalid : FORM.advancedNotObject)
      return
    }
    advanced = parsed.value
    if (!validateAdvancedShape(advanced)) return
  }
  // 结构化行优先校验（即时中文反馈，与主进程 validateProvider 同口径）；
  // 脏分区覆盖文本框同名字段：空行组即删键（用户清空意图），未动分区保留文本框内容
  if (validateHeaderRows(headerRows.value) !== 'ok') {
    message.error(FORM.headersInvalid)
    return
  }
  const overrideCheck = validateOverrideRows(overrideRows.value)
  if (overrideCheck === 'bad-id') {
    message.error(FORM.modelOverridesInvalid)
    return
  }
  if (overrideCheck === 'bad-number') {
    message.error(FORM.modelOverridesNumbersInvalid)
    return
  }
  // 目录环境值行：名称缺失而值非空即形状错误（与主进程 envInvalid 同口径）
  if (catalogMode.value && validateKeyValueRows(envRows.value) !== 'ok') {
    message.error(FORM.envInvalid)
    return
  }
  if (headersTouched.value || overridesTouched.value) {
    const merged: Record<string, unknown> = advanced ?? {}
    if (headersTouched.value) {
      const built = headersFromRows(headerRows.value)
      if (built === undefined) delete merged.headers
      else merged.headers = built
    }
    if (overridesTouched.value) {
      const built = overridesFromRows(overrideRows.value)
      if (built === undefined) delete merged.modelOverrides
      else merged.modelOverrides = built
    }
    advanced = merged
  }
  // 以文本框为唯一事实源：先清除全部旧高级字段（含此前写入的其他键），再按解析结果回填
  const data: ProviderFormData & Record<string, unknown> = { ...localForm.value }
  Object.keys(data).forEach(key => {
    if (!BASIC_FORM_KEYS.includes(key)) delete data[key]
  })
  if (advanced) {
    Object.entries(advanced).forEach(([key, value]) => {
      // 跳过原型链危险键：JSON.parse 会把 __proto__ 产出为自有属性，
      // 但下标赋值仍触发原型 setter（原型污染反模式），直接丢弃
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') return
      if (!BASIC_FORM_KEYS.includes(key)) data[key] = value
    })
  }
  // 目录供应商：环境值以行编辑为唯一事实源（空行组即删键）；手工供应商不带 env 键
  if (catalogMode.value) {
    const env = keyValueFromRows(envRows.value)
    if (env) data.env = env
    else delete data.env
  } else {
    delete data.env
  }
  emit('save', data as ProviderFormData)
}

// 最小形状校验：非法时报错并中止（形状判定单源 @shared/provider-advanced isAdvancedObject）
function validateAdvancedShape(advanced: Record<string, unknown>): boolean {
  if (advanced.headers !== undefined && (!isAdvancedObject(advanced.headers) || Object.values(advanced.headers).some(v => typeof v !== 'string'))) {
    message.error(FORM.headersInvalid)
    return false
  }
  if (advanced.compat !== undefined && !isAdvancedObject(advanced.compat)) {
    message.error(FORM.compatInvalid)
    return false
  }
  if (advanced.modelOverrides !== undefined) {
    if (!isAdvancedObject(advanced.modelOverrides) || Object.values(advanced.modelOverrides).some(v => !isAdvancedObject(v))) {
      message.error(FORM.modelOverridesInvalid)
      return false
    }
    // 与主进程 validateProvider 同口径（main/ipc/settings.ts validateProvider modelOverrides 分支）：dsh-runtime 按数字消费
    // maxTokens/contextWindow，且 0/负数/小数无 token 容量语义——渲染侧即时拒绝为正整数，
    // 避免放行后提交才被 main 拒绝、错误经顶部 alert 而非字段内联定位
    const badOverride = Object.values(advanced.modelOverrides).some(v => {
      // 上一分支已保证每个覆盖项均为纯对象
      const override = v as Record<string, unknown>
      return ['maxTokens', 'contextWindow'].some(field => override[field] !== undefined && (!Number.isInteger(override[field]) || (override[field] as number) <= 0))
    })
    if (badOverride) {
      message.error(FORM.modelOverridesNumbersInvalid)
      return false
    }
  }
  return true
}
</script>

<style scoped>
.provider-dialog-body {
  display: grid;
  gap: var(--ink-sp-3);
}
/* 接入方式：单行排布（标签 + 分段控件 + 随模式变化的说明），说明文字可换行不挤控件 */
.provider-source {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: var(--ink-sp-2) var(--ink-sp-3);
}
.provider-source-label {
  color: var(--ink-text-sub);
  font-size: var(--ink-fs-xs);
}
.provider-source-hint {
  flex: 1 1 240px;
  min-width: 0;
  color: var(--ink-text-sub);
  font-size: var(--ink-fs-xs);
  line-height: 1.6;
}
/* 主从布局：目录模式左清单右表单（清单常驻可见，连加多家无需反复开下拉）；其余模式单列。
   stretch：右栏空态指引块与左栏清单等高，未选中时右侧不留半截空白 */
.provider-layout {
  display: grid;
  gap: var(--ink-sp-4);
  align-items: stretch;
}
.provider-layout.with-catalog {
  grid-template-columns: minmax(200px, 236px) minmax(0, 1fr);
}
@media (max-width: 720px) {
  .provider-layout.with-catalog { grid-template-columns: minmax(0, 1fr); }
}
/* 左栏目录清单：标题计数 + 搜索框 + 滚动条目（40+ 条按滚动收敛，不分页）。
   弹性列：清单吃掉多余高度（上限 40vh），右栏更高时空白留在清单内部而非栏内底部 */
.catalog-pane {
  display: flex;
  flex-direction: column;
  gap: var(--ink-sp-2);
  padding: var(--ink-sp-2);
  border: 1px solid var(--ink-border);
  border-radius: var(--ink-radius-md);
  background: var(--ink-panel-sub);
}
.pane-head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: var(--ink-sp-2);
}
.pane-title {
  color: var(--ink-text);
  font-size: var(--ink-fs-sm);
  font-weight: 700;
}
.pane-count {
  color: var(--ink-text-sub);
  font-size: var(--ink-fs-xs);
}
.catalog-list {
  display: grid;
  gap: 2px;
  align-content: start;
  flex: 1 1 auto;
  min-height: 0;
  max-height: min(40vh, 340px);
  overflow-y: auto;
  overscroll-behavior: contain;
}
/* 条目：名称一行 + 元信息标签一行；选中高亮，已添加整体禁用 */
.catalog-item {
  display: grid;
  gap: 1px;
  width: 100%;
  padding: var(--ink-sp-1) var(--ink-sp-2);
  border: 1px solid transparent;
  border-radius: var(--ink-radius-sm);
  background: var(--ink-panel);
  color: var(--ink-text);
  font: inherit;
  text-align: left;
  cursor: pointer;
}
.catalog-item:hover:not(:disabled) { background: var(--ink-surface-hover); }
.catalog-item.active {
  border-color: var(--ink-accent-line);
  background: var(--ink-accent-soft);
}
.catalog-item:disabled {
  color: var(--ink-text-disabled);
  cursor: not-allowed;
}
.item-name {
  font-size: var(--ink-fs-sm);
  font-weight: 600;
}
.item-meta {
  display: flex;
  flex-wrap: wrap;
  gap: var(--ink-sp-1);
}
.item-tag {
  padding: 0 var(--ink-sp-2);
  border-radius: var(--ink-radius-xs);
  background: var(--ink-surface-chip);
  color: var(--ink-text-sub);
  font-size: var(--ink-fs-micro);
  line-height: 1.7;
}
.item-tag.done { background: var(--ink-surface-success); color: var(--ink-success); }
.catalog-empty {
  padding: var(--ink-sp-4) 0;
  color: var(--ink-text-sub);
  font-size: var(--ink-fs-sm);
  text-align: center;
}
/* 清单加载失败：原因 + 就地重试（降级为空列表时用户仍可走自定义接入） */
.catalog-error {
  display: flex;
  align-items: center;
  gap: var(--ink-sp-2);
}
.catalog-error-text {
  flex: 1;
  min-width: 0;
  color: var(--ink-error);
  font-size: var(--ink-fs-xs);
  line-height: 1.5;
}
/* 右栏：未选中目录条目时的指引空态（不渲染字段，避免误以为要手工填端点/协议）。
   单列 grid + 内容垂直居中：指引块随左栏清单等高，不再是「一段文字 + 半截空白」 */
.detail-pane {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  min-width: 0;
}
.detail-empty {
  display: grid;
  gap: var(--ink-sp-1);
  align-content: center;
  padding: var(--ink-sp-5) var(--ink-sp-4);
  border: 1px dashed var(--ink-line-strong);
  border-radius: var(--ink-radius-md);
  background: var(--ink-panel-sub);
  text-align: center;
}
.empty-title {
  color: var(--ink-text);
  font-size: var(--ink-fs-base);
  font-weight: 600;
}
.empty-hint {
  max-width: 46em;
  margin: 0 auto;
  color: var(--ink-text-sub);
  font-size: var(--ink-fs-sm);
  line-height: 1.6;
}
/* 目录条目身份块：单行排布（名称 + 徽标 + 模型数 + 目录标识 + 获取 Key），按需说明另起一行 */
.provider-identity {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: var(--ink-sp-1) var(--ink-sp-3);
  padding: var(--ink-sp-2) var(--ink-sp-3);
  margin-bottom: var(--ink-sp-3);
  border: 1px solid var(--ink-border);
  border-radius: var(--ink-radius-md);
  background: var(--ink-panel-sub);
}
.identity-name {
  color: var(--ink-text);
  font-size: var(--ink-fs-base);
  font-weight: 700;
}
.identity-meta {
  color: var(--ink-text-sub);
  font-size: var(--ink-fs-xs);
}
.provider-identity a { color: var(--ink-primary); font-size: var(--ink-fs-xs); }
/* 按需说明占整行：单行排布下靠 100% 宽度换行 */
.identity-hint {
  flex: 1 0 100%;
  margin: 0;
  color: var(--ink-text-sub);
  font-size: var(--ink-fs-xs);
  line-height: 1.6;
}
.identity-drift { color: var(--ink-warning); }
/* 标签置顶布局：短字段两列（名称/端点），整行字段（协议/凭据/环境值）跨列。
   字段列封顶 560px——主从布局右栏最宽近 560px，再宽只会把单行输入拉成一条长带 */
.provider-form :deep(.n-form-item) { margin-bottom: var(--ink-sp-3); }
.field-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 0 var(--ink-sp-4);
  max-width: 560px;
}
.field-grid > .field-wide { grid-column: 1 / -1; }
@media (max-width: 560px) {
  .field-grid { grid-template-columns: minmax(0, 1fr); }
}
/* 纵向堆叠区（环境值行 / 高级三分区）：输入与说明同宽竖排，不被 naive 的横向 blank 压成窄条 */
.stack-field {
  display: flex;
  flex-direction: column;
  gap: var(--ink-sp-2);
  width: 100%;
  min-width: 0;
  max-width: 560px;
}
.stack-field + .stack-field { margin-top: var(--ink-sp-4); }
.stack-label {
  color: var(--ink-text);
  font-size: var(--ink-fs-sm);
  font-weight: 600;
}
.kv-row {
  display: flex;
  gap: var(--ink-sp-2);
  align-items: center;
}
.kv-row > .n-input {
  flex: 1 1 0;
  min-width: 0;
}
.full-width { width: 100%; }
/* 高级配置默认折叠：折叠头右侧显示已填项数，展开后依次是请求头/容量覆盖/高级 JSON */
.advanced-collapse {
  margin-top: var(--ink-sp-1);
}
.advanced-badge {
  padding: 0 var(--ink-sp-2);
  border-radius: var(--ink-radius-pill);
  background: var(--ink-accent-soft);
  color: var(--ink-primary);
  font-size: var(--ink-fs-micro);
}
.provider-dialog-actions {
  display: flex;
  justify-content: flex-end;
  gap: var(--ink-sp-2);
}
.form-error { margin-bottom: var(--ink-sp-3); }
.hint {
  color: var(--ink-text-sub);
  font-size: var(--ink-fs-xs);
  line-height: 1.6;
}
</style>