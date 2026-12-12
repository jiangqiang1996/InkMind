<template>
  <SettingsSection :title="ui.title">
    <section class="usage-panel" :aria-label="ui.title">
    <header class="usage-toolbar">
      <n-date-picker
        v-model:value="range"
        type="daterange"
        clearable
        :placeholder="ui.rangePlaceholder"
        class="usage-range"
      />
      <div class="usage-toolbar-actions">
        <n-button :loading="loading" :disabled="scopeBlocked || !hasRange" @click="load">{{ ui.query }}</n-button>
      </div>
    </header>
    <!-- 统计范围：全部 / 单本小说 / 单个代理三态；收敛态必须再选定 scopeId 才放行查询 -->
    <div class="usage-scope">
      <span class="usage-scope-label">{{ ui.scopeLabel }}</span>
      <n-radio-group v-model:value="scope" size="small">
        <n-radio value="all">{{ ui.scopeAll }}</n-radio>
        <n-radio value="novel">{{ ui.scopeNovel }}</n-radio>
        <n-radio value="agent">{{ ui.scopeAgent }}</n-radio>
      </n-radio-group>
      <n-select
        v-if="scope === 'novel'"
        v-model:value="scopeId"
        class="usage-scope-select"
        :options="novelOptions"
        :loading="workspace.listStatus === 'loading'"
        :placeholder="ui.scopeNovel"
        clearable
        filterable
      />
      <n-select
        v-else-if="scope === 'agent'"
        v-model:value="scopeId"
        class="usage-scope-select"
        :options="agentOptions"
        :placeholder="ui.scopeAgent"
        clearable
        filterable
      />
    </div>
    <n-alert v-if="error" type="error" :title="ui.loadFailed">{{ error }}</n-alert>
    <!-- 范围收敛但未选定 scopeId：查询按钮禁用，此处留中文提示（文案全部取自常量键） -->
    <p v-else-if="scopeBlocked" class="hint">{{ scopeHint }}</p>
    <!-- 前置校验未通过（如日期范围被清空）：走 hint 通道而非 error 红槽，校验提示不是加载失败 -->
    <p v-else-if="validationHint" class="hint">{{ validationHint }}</p>
    <n-spin :show="loading">
      <!-- 指标卡：请求数/输入/输出恒显；缓存读取仅在区间内存在非零值时出现（技术上可统计才展示） -->
      <div v-if="totals" class="usage-cards">
        <article v-for="card in cards" :key="card.label" class="usage-card">
          <span class="usage-card-label">{{ card.label }}</span>
          <strong class="usage-card-value">{{ card.value }}</strong>
        </article>
      </div>
      <!-- 维度分段：各维度独立统计、独立表格，组合键不再拼接 -->
      <div v-if="totals" class="usage-dims" role="tablist" :aria-label="ui.title">
        <button
          v-for="dim in dimensions"
          :key="dim.value"
          type="button"
          role="tab"
          class="usage-dim-tab"
          :class="{ active: activeDim === dim.value }"
          :aria-selected="activeDim === dim.value"
          @click="activeDim = dim.value"
        >{{ dim.label }}</button>
      </div>
      <!-- 空结果单一空态：count=0 时隐藏表格（其自带「暂无数据」占位）只留自定义文案，避免双空态叠放 -->
      <n-data-table v-if="totals && totals.count > 0" :columns="columns" :data="activeRows" :bordered="false" size="small" />
      <p v-if="!loading && totals && totals.count === 0" class="empty">{{ ui.empty }}</p>
      <p class="hint">{{ C().usage.coverExcludedMessage }}</p>
    </n-spin>
  </section>
  </SettingsSection>
</template>

<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { type DataTableColumns } from 'naive-ui'
import { C } from '@shared/app-config'
import type { UsageGroupBy, UsageQuery, UsageSummary } from '@shared/types/usage'
import SettingsSection from './SettingsSection.vue'
import { describeThrown } from '../../utils/errors'
import { useWorkspaceStore } from '../../stores/workspace'
import { useCustomAgentsStore } from '../../stores/custom-agents'

/** 主进程注入展示名后的聚合行（label 缺失回退原始键） */
type LabeledSummary = UsageSummary & { label?: string }

type DateRange = [number, number]
const ui = C().usage.ui
const range = ref<DateRange | null>([Date.now() - C().usage.defaultRangeDays * C().usage.millisecondsPerDay, Date.now()])
const hasRange = computed(() => range.value !== null && range.value.every(Number.isFinite))
const dimensions = (Object.keys(ui.dimensions) as UsageGroupBy[]).map(value => ({ label: ui.dimensions[value], value }))
const activeDim = ref<UsageGroupBy>('day')
/** 七个维度一次并行取回，分段切换零等待 */
const dimensionRows = ref<Partial<Record<UsageGroupBy, LabeledSummary[]>>>({})
const loading = ref(false)
const error = ref('')
/** 请求版本守卫：查询 A 在途时发出 B（切范围再点查询），A 的晚到响应与 finally
 *  不得覆盖 B 的结果或提前解锁 loading——写回前版本不符即整批丢弃 */
let loadVersion = 0
/** 前置校验提示（hint 通道）：与加载失败 error 分槽，避免校验提示以红色错误态呈现；
 *  computed 派生自范围状态——按钮因 !hasRange 禁用时 load() 不可达，命令式 ref 会滞留过期提示 */
const validationHint = computed(() => hasRange.value ? '' : ui.selectRange)
/** 统计范围三态（IPC 契约另含 'workspace'，UI 暂不暴露该档）；收敛态 scopeId 必选 */
type ScopeChoice = Extract<UsageQuery['scope'], 'all' | 'novel' | 'agent'>
const workspace = useWorkspaceStore()
const customAgents = useCustomAgentsStore()
const scope = ref<ScopeChoice>('all')
const scopeId = ref<string | null>(null)
// 切换范围即清空已选 id：小说 id 与代理 id 分属不同域，残留会张冠李戴
watch(scope, () => { scopeId.value = null })
const scopeBlocked = computed(() => scope.value !== 'all' && !scopeId.value)
const scopeHint = computed(() => `${ui.scopeLabel}：${scope.value === 'agent' ? ui.scopeAgent : ui.scopeNovel}`)
/** 小说下拉：真源 = workspace store 列表（label 展示名、value 目录 id，与 novel 维度键同域） */
const novelOptions = computed(() => workspace.novels.map(novel => ({ label: novel.name, value: novel.id })))
/** 代理下拉：内置代理（常量 agents.labels）+ 自定义代理注册表合并；usage.agentId 域含自定义代理 id，仅内置无法收敛统计 */
const agentOptions = computed(() => [
  ...Object.entries(C().agents.labels).map(([value, label]) => ({ label, value })),
  ...customAgents.agents.map(agent => ({ label: agent.name || agent.id, value: agent.id })),
])
/** 自定义代理 id → 展示名：main 侧 label 解析只覆盖常量表（内置代理），自定义代理行会回落裸 id，
 *  与上方下拉的展示名口径不一致（同一实体两种名字）——面板侧按注册表补齐 */
const customAgentNames = computed(() => new Map(customAgents.agents.map(agent => [agent.id, agent.name || agent.id])))

/** 合计由当前维度各行累加：任一维度的行集合都覆盖同一记录筛选结果 */
const totals = computed(() => {
  if (!Object.keys(dimensionRows.value).length) return null
  const rows = dimensionRows.value[activeDim.value] ?? []
  return rows.reduce((acc, row) => ({
    count: acc.count + row.count,
    usage: {
      input: acc.usage.input + row.usage.input,
      output: acc.usage.output + row.usage.output,
      cacheRead: acc.usage.cacheRead + row.usage.cacheRead,
    },
  }), { count: 0, usage: { input: 0, output: 0, cacheRead: 0 } })
})
/** 缓存读取指标卡/列仅在区间内存在非零值时展示：网关不上报 cached_tokens 时不占界面 */
const hasCacheRead = computed(() => (totals.value?.usage.cacheRead ?? 0) > 0)
const cards = computed(() => {
  const total = totals.value
  if (!total) return []
  const list = [
    { label: ui.metrics.count, value: total.count.toLocaleString('en-US') },
    { label: ui.metrics.input, value: total.usage.input.toLocaleString('en-US') },
    { label: ui.metrics.output, value: total.usage.output.toLocaleString('en-US') },
  ]
  if (hasCacheRead.value) list.push({ label: ui.metrics.cacheRead, value: total.usage.cacheRead.toLocaleString('en-US') })
  return list
})
const activeRows = computed(() => dimensionRows.value[activeDim.value] ?? [])
/** 维度首列展示名：agent 维度优先取注册表名称（main 不解析自定义代理标签，会回落裸 id） */
function dimensionLabel(row: LabeledSummary): string {
  if (activeDim.value === 'agent') return customAgentNames.value.get(row.key) ?? row.label ?? row.key
  return row.label ?? row.key
}
const columns = computed<DataTableColumns<LabeledSummary>>(() => {
  const base: DataTableColumns<LabeledSummary> = [
    { title: ui.dimensions[activeDim.value], key: 'key', ellipsis: { tooltip: true }, render: row => dimensionLabel(row) },
    // 数值列右对齐：与指标卡 tabular-nums 同口径，量级对比无需逐位扫读
    { title: ui.metrics.count, key: 'count', width: 96, align: 'right' },
    { title: ui.metrics.input, key: 'input', width: 112, align: 'right', render: row => row.usage.input.toLocaleString('en-US') },
    { title: ui.metrics.output, key: 'output', width: 112, align: 'right', render: row => row.usage.output.toLocaleString('en-US') },
  ]
  if (hasCacheRead.value) base.push({ title: ui.metrics.cacheRead, key: 'cacheRead', width: 112, align: 'right', render: row => row.usage.cacheRead.toLocaleString('en-US') })
  return base
})

function buildQuery(groupBy: UsageGroupBy[]): UsageQuery | null {
  if (!range.value || !hasRange.value) return null
  // 范围收敛且未选定 scopeId 时不生成查询（与按钮禁用态同口径，兜住程序化入口）
  if (scopeBlocked.value) return null
  const end = new Date(range.value[1])
  end.setTime(end.getTime() + C().usage.millisecondsPerDay)
  const query: UsageQuery = { startMs: range.value[0], endMs: end.getTime(), scope: scope.value, groupBy }
  if (scope.value !== 'all' && scopeId.value) query.scopeId = scopeId.value
  return query
}

async function load(): Promise<void> {
  const base = buildQuery([])
  // 前置校验不通过：模板已有 hint 通道（scopeHint / validationHint），不写 error 红槽
  if (!base) return
  const version = ++loadVersion
  loading.value = true
  error.value = ''
  try {
    // 各维度独立查询并行发出：分组键不再拼接，供应商等维度直接拿到展示名行
    const results = await Promise.all(dimensions.map(dim => window.inkmind.usage.query({ ...base, groupBy: [dim.value] })))
    // 已被更新的查询取代：丢弃本批结果，dimensionRows/loading 归最新版本所有
    if (version !== loadVersion) return
    const next: Partial<Record<UsageGroupBy, LabeledSummary[]>> = {}
    results.forEach((result, index) => {
      // 失败一律经 IPC reject（main 的 USAGE_QUERY 恒 { success: true }、参数非法即 throw），
      // 故无需再判 result.success；下方 catch + describeThrown 是唯一失败出口
      next[dimensions[index].value] = result.rows as LabeledSummary[]
    })
    dimensionRows.value = next
  } catch (cause) {
    if (version !== loadVersion) return
    error.value = describeThrown(cause, ui.loadFailed)
    // 失败清空维度行：旧范围指标卡/维度表与新错误同屏会误导读数（totals 依赖空对象判 null）
    dimensionRows.value = {}
  } finally {
    if (version === loadVersion) loading.value = false
  }
}


onMounted(() => {
  // 小说下拉数据源：直接进入设置页时列表可能尚未拉取，这里补一次（store 自带版本号防竞态）
  if (!workspace.novels.length) void workspace.loadNovels()
  // 自定义代理下拉数据源：store 尚未加载成功时补一次（load 内部 catch，不 reject；loaded 空表即真无条目）
  if (customAgents.state !== 'loaded') void customAgents.load()
  void load()
})
</script>

<style scoped>
.usage-panel { display: grid; gap: var(--ink-sp-4); }
.usage-toolbar { display: flex; align-items: center; justify-content: space-between; gap: var(--ink-sp-3); flex-wrap: wrap; }
.usage-range { width: 16rem; }
.usage-scope { display: flex; align-items: center; gap: var(--ink-sp-3); flex-wrap: wrap; }
.usage-scope-label { color: var(--ink-text-sub); font-size: var(--ink-fs-sm); }
.usage-scope-select { width: 16rem; }
.usage-toolbar-actions { display: flex; gap: var(--ink-sp-2); }
.usage-cards { display: grid; grid-template-columns: repeat(auto-fit, minmax(9rem, 1fr)); gap: var(--ink-sp-3); }
.usage-card {
  display: grid;
  gap: var(--ink-sp-1);
  padding: var(--ink-sp-3) var(--ink-sp-4);
  background: var(--ink-panel);
  border: 1px solid var(--ink-border-light);
  border-radius: var(--ink-radius-md);
}
.usage-card-label { color: var(--ink-text-sub); font-size: var(--ink-fs-sm); }
.usage-card-value { color: var(--ink-text); font-size: var(--ink-fs-xl); font-variant-numeric: tabular-nums; }
.usage-dims { display: flex; gap: var(--ink-sp-1); padding: var(--ink-sp-1); background: var(--ink-panel-sub); border-radius: var(--ink-radius-md); flex-wrap: wrap; }
.usage-dim-tab {
  padding: var(--ink-sp-1) var(--ink-sp-3);
  border: none;
  border-radius: var(--ink-radius-sm);
  background: transparent;
  color: var(--ink-text-sub);
  font-size: var(--ink-fs-sm);
  cursor: pointer;
}
.usage-dim-tab:hover { color: var(--ink-text); }
/* 选中态用强调文字色：--ink-primary 作文字压在面板底上仅 2.12:1 */
.usage-dim-tab.active { background: var(--ink-panel); color: var(--ink-accent); font-weight: 600; }
.empty, .hint { color: var(--ink-text-sub); }
</style>
