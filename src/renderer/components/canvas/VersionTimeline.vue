<template>
  <section class="version-timeline" aria-label="版本历史">
    <header class="version-header">
      <strong>版本历史</strong>
      <select v-model="sourceFilter" aria-label="版本来源筛选">
        <option value="all">全部来源</option><option value="ai">AI 写入</option><option value="user">用户保存</option><option value="rollback">回滚</option>
      </select>
      <div class="version-view-toggle" role="group" aria-label="版本聚合视图">
        <button type="button" :class="{ active: view === 'time' }" :aria-pressed="view === 'time'" @click="view = 'time'">时间</button>
        <button type="button" :class="{ active: view === 'task' }" :aria-pressed="view === 'task'" @click="view = 'task'">任务</button>
      </div>
      <span class="version-count">已加载 {{ versions.length }} 个版本</span>
      <button type="button" :disabled="loading" @click="load(false)">{{ loading ? '同步中…' : '刷新' }}</button>
    </header>
    <!-- 错误态分层：列表为空时无数据可操作，错误独占展示；已有数据时旧列表继续展示（load() 失败不清空），
         错误条叠加在主体顶部，「刷新」重试入口保持可用（全量刷新失败会清空分页游标，
         「加载更早版本」随之隐藏，避免旧游标对新筛选发混合分页请求） -->
    <div v-if="error && !versions.length" class="version-empty version-error" role="alert">{{ error }}</div>
    <template v-else>
    <div v-if="error" class="version-error-bar" role="alert">{{ error }}</div>
    <div class="version-body">
      <!-- 左栏：变更文件列表（服务端全量统计），点击锁定右栏到该文件 -->
      <nav class="version-files" aria-label="变更文件列表">
        <button type="button" class="version-file-row" :class="{ active: !fileFilter }" @click="selectFile(null)">
          <span class="version-file-name">全部文件</span>
          <span class="version-file-meta">{{ fileStats.length }} 个文件</span>
        </button>
        <button v-for="stat in fileStats" :key="stat.filePath" type="button" class="version-file-row" :class="{ active: fileFilter === stat.filePath }" :title="stat.filePath" @click="selectFile(stat.filePath)">
          <span class="version-file-name">{{ baseName(stat.filePath) }}</span>
          <span class="version-file-meta">{{ stat.count }} 次 · {{ shortTime(stat.latestTimestamp) }}</span>
        </button>
      </nav>
      <!-- 右栏：选中范围的时间轴，按时间/任务聚合，单行紧凑条目 -->
      <div class="version-groups">
        <div v-if="!groups.length" class="version-empty">{{ loading ? '正在读取持久化历史…' : '当前筛选下暂无版本记录' }}</div>
        <template v-else>
        <div class="version-list">
        <section v-for="group in groups" :key="group.key" class="version-group">
          <header class="version-group-title">{{ group.title }}<small v-if="group.meta">{{ group.meta }}</small></header>
          <div v-for="version in group.items" :key="version.versionId" class="version-entry">
          <article
            class="version-node"
            :data-version-id="version.versionId"
            title="点击行展开该版本的内联差异预览"
            role="button"
            tabindex="0"
            :aria-expanded="previewId === version.versionId"
            @click="togglePreview(version)"
            @keydown.enter="handleVersionKeydown($event, version)"
            @keydown.space="handleVersionKeydown($event, version)"
          >
            <span class="version-source" :data-source="version.source">{{ sourceLabels[version.source] }}</span>
            <time>{{ timeOf(version.timestamp) }}</time>
            <span v-if="!fileFilter || view === 'task'" class="version-path" :title="version.filePath">{{ view === 'task' ? baseName(version.filePath) : version.filePath }}</span>
            <span class="version-lines"><em>+{{ version.addedLines }}</em><i>−{{ version.removedLines }}</i></span>
            <small v-if="version.isCurrent" class="version-current">当前</small>
            <span class="version-actions">
              <button type="button" :disabled="busy" @click.stop="emit('view-diff', version.versionId)">查看差异</button>
              <button type="button" :disabled="busy" @click.stop="emit('restore', version)">恢复此版本</button>
              <button v-if="version.isCurrent" type="button" :disabled="busy" @click.stop="emit('view-current', version.filePath)">查看当前版本</button>
            </span>
          </article>
          <div v-if="previewId === version.versionId" class="version-preview">
            <div v-if="previewLoading" class="version-preview-empty">正在读取差异…</div>
            <div v-else-if="previewError" class="version-preview-empty version-error">{{ previewError }}</div>
            <template v-else-if="preview">
              <div v-if="!preview.lines.length" class="version-preview-empty">无行级改动（前后内容全等）</div>
              <div v-else class="version-preview-lines">
                <div v-for="(line, index) in preview.lines" :key="index" class="version-preview-line" :data-kind="line.kind">{{ previewMark(line.kind) }}{{ line.text }}</div>
              </div>
              <button v-if="preview.omitted > 0" type="button" class="version-preview-more" @click="emit('view-diff', version.versionId)">另有 {{ preview.omitted }} 行改动未展示，在编辑区打开全量对比</button>
            </template>
          </div>
          </div>
        </section>
        <button v-if="nextCursor" class="version-more" type="button" :disabled="loading" @click="load(true)">{{ loading ? '同步中…' : '加载更早版本' }}</button>
        </div>
        </template>
      </div>
    </div>
    </template>
  </section>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import type { VersionFileStat, VersionListItem } from '@shared/types/version'
import { buildVersionPreview, type VersionPreview } from '@shared/version-preview'
import { describeThrown } from '../../utils/errors'
import { baseName } from '../../utils/editor-paths'

const props = defineProps<{ revision: number; busy: boolean }>()
const emit = defineEmits<{
  /** 在编辑区 diff 标签查看该版本改动（IDEA 式 diff editor） */
  'view-diff': [versionId: string]
  /** 恢复到此版本写入前的内容；宿主负责确认与内容保护。 */
  restore: [version: VersionListItem]
  'view-current': [filePath: string]
}>()
const sourceLabels = { ai: 'AI 写入', user: '用户保存', rollback: '回滚' }
const versions = ref<VersionListItem[]>([])
const fileStats = ref<VersionFileStat[]>([])
const sourceFilter = ref<'all' | VersionListItem['source']>('all')
// 左栏文件选中即服务端 filePath 过滤；null = 全部文件
const fileFilter = ref<string | null>(null)
// 聚合视图：时间（按日期分组）/ 任务（按 taskId 分组，AI 写作任务的多文件改动一目了然）
const view = ref<'time' | 'task'>('time')
const nextCursor = ref<string>()
const loading = ref(false)
const error = ref('')
let requestSequence = 0

interface VersionGroup { key: string; title: string; meta?: string; items: VersionListItem[] }

/** 分组 key：完整本地日期。分页累积可跨年，仅「月日」会把不同年份的同月日并入同组；
 *  无效时间戳归入单一「未知日期」组（与 ChatMessage.formatTime 的 NaN 守卫同口径，不产 Invalid Date） */
function dayKey(timestamp: string): string {
  const date = new Date(timestamp)
  if (Number.isNaN(date.valueOf())) return 'invalid'
  return `${date.getFullYear()}-${date.getMonth() + 1}-${date.getDate()}`
}

/** 分组标题：今天/昨天/同年「N月N日」/跨年「YYYY年N月N日」（仅展示用，分组一律走 dayKey）；无效时间戳显示占位 */
function dayTitle(timestamp: string): string {
  const date = new Date(timestamp)
  if (Number.isNaN(date.valueOf())) return '未知日期'
  const today = new Date()
  const startOf = (value: Date) => new Date(value.getFullYear(), value.getMonth(), value.getDate()).getTime()
  const days = Math.round((startOf(today) - startOf(date)) / 86_400_000)
  if (days === 0) return '今天'
  if (days === 1) return '昨天'
  if (date.getFullYear() === today.getFullYear()) return `${date.getMonth() + 1}月${date.getDate()}日`
  return `${date.getFullYear()}年${date.getMonth() + 1}月${date.getDate()}日`
}

const groups = computed<VersionGroup[]>(() => {
  const grouped: VersionGroup[] = []
  const index = new Map<string, VersionGroup>()
  for (const version of versions.value) {
    let key: string
    let title: string
    let meta: string | undefined
    if (view.value === 'time') {
      key = dayKey(version.timestamp)
      title = dayTitle(version.timestamp)
    } else {
      key = version.taskId || `manual:${version.source}`
      title = version.taskId ? `任务 ${version.taskId}` : sourceLabels[version.source]
      meta = version.taskId && version.agentId ? version.agentId : undefined
    }
    let group = index.get(key)
    if (!group) {
      group = { key, title, meta, items: [] }
      index.set(key, group)
      grouped.push(group)
    }
    group.items.push(version)
  }
  // 任务组补充聚合信息：涉及文件数与总行数变化
  if (view.value === 'task') {
    for (const group of grouped) {
      if (!group.items[0]?.taskId) continue
      const files = new Set(group.items.map(item => item.filePath))
      const added = group.items.reduce((sum, item) => sum + item.addedLines, 0)
      const removed = group.items.reduce((sum, item) => sum + item.removedLines, 0)
      group.meta = `${group.meta ? `${group.meta} · ` : ''}${files.size} 个文件 · +${added} −${removed}`
    }
  }
  return grouped
})

function timeOf(timestamp: string): string {
  const date = new Date(timestamp)
  // 无效时间戳守卫：toLocaleTimeString 对 Invalid Date 直出 "Invalid Date" 字样，改空串占位
  if (Number.isNaN(date.valueOf())) return ''
  return date.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })
}
function shortTime(timestamp: string): string {
  const date = new Date(timestamp)
  if (Number.isNaN(date.valueOf())) return ''
  return dayTitle(timestamp) === '今天' ? timeOf(timestamp) : `${date.getMonth() + 1}/${date.getDate()}`
}

/** 折叠态摘要（宿主 EditorLayout 的 44px 摘要条消费）：版本数 + 最近一次保存时刻。
 *  文案口径与列表内时间列同源（shortTime），空列表/加载中返回空串由宿主降级为「暂无版本记录」 */
const summary = computed(() => {
  if (loading.value || !versions.value.length) return ''
  const latest = versions.value[0]
  return `${versions.value.length} 个版本 · 最近 ${shortTime(latest.timestamp)}`
})

function selectFile(filePath: string | null) {
  fileFilter.value = filePath
}

// 内联预览：点击版本行就地展开 hunk（前端 diffLines 抽上下文）；「查看差异」按钮仍开编辑区全量 diff 标签
const previewId = ref<string | null>(null)
const preview = ref<VersionPreview | null>(null)
const previewLoading = ref(false)
const previewError = ref('')
let previewSequence = 0

function previewMark(kind: 'ctx' | 'add' | 'del' | 'gap'): string {
  if (kind === 'add') return '+ '
  if (kind === 'del') return '- '
  return kind === 'gap' ? '' : '  '
}

function handleVersionKeydown(event: KeyboardEvent, version: VersionListItem): void {
  // 行内操作按钮拥有自己的键盘契约（Enter/Space 原生激活 click），事件冒泡到此不得拦截；
  // 模板未加 .prevent，故由本函数在确认目标不是按钮后显式 preventDefault
  if ((event.target as HTMLElement).closest('button')) return
  event.preventDefault()
  void togglePreview(version)
}

async function togglePreview(version: VersionListItem) {
  const versionId = version.versionId
  if (previewId.value === versionId) {
    previewId.value = null
    preview.value = null
    return
  }
  const sequence = ++previewSequence
  previewId.value = versionId
  preview.value = null
  previewError.value = ''
  previewLoading.value = true
  try {
    const diff = await window.inkmind.agent.getVersionDiff({ versionId })
    if (sequence !== previewSequence) return
    preview.value = buildVersionPreview(diff.beforeContent, diff.afterContent)
  } catch (cause) {
    if (sequence !== previewSequence) return
    previewError.value = describeThrown(cause, '版本差异读取失败')
    // 渲染层 console.error 会被 e2e 会话判负（main.ts console 补丁仍转发原始实现），错误详情直落主进程日志
    void window.inkmind.log.write('error', `版本差异读取失败: ${previewError.value}`, 'version-timeline')
  } finally {
    if (sequence === previewSequence) previewLoading.value = false
  }
}

// 筛选/聚合视图切换后旧预览指向的行可能已不在列表中，收起避免悬挂；
// sourceFilter 同为服务端过滤（变更即重载列表），一并纳入重置源。
// previewSequence 必须同步递增：在途 diff 响应的代际比对据此失效，否则迟到响应仍把
// 已收起的预览内容写回 preview/previewError（脏状态在下次展开前一闪而过）
watch([fileFilter, view, sourceFilter], () => {
  previewSequence += 1
  previewId.value = null
  preview.value = null
  previewLoading.value = false
  previewError.value = ''
})

async function load(append: boolean) {
  const sequence = ++requestSequence
  loading.value = true
  error.value = ''
  // 全量刷新在本地累积、成功后一次性替换：刷新期间清空会让 .version-timeline 高度塌缩一帧，
  // 兄弟区（编辑区 CodeMirror 与右侧对话面板）随之 reflow 产生可见闪烁；失败时旧数据继续展示、错误行内提示
  const collected: VersionListItem[] = append ? [...versions.value] : []
  try {
    // 来源/文件筛选均为服务端过滤：一次分页即得当前筛选的连续页，游标随响应推进
    const page = await window.inkmind.agent.listVersions({
      filePath: fileFilter.value || undefined,
      source: sourceFilter.value === 'all' ? undefined : sourceFilter.value,
      cursor: append ? nextCursor.value : undefined,
    })
    if (sequence !== requestSequence) return
    const seen = new Set(collected.map(item => item.versionId))
    collected.push(...page.items.filter(item => !seen.has(item.versionId)))
    versions.value = collected
    fileStats.value = page.files
    nextCursor.value = page.nextCursor
  } catch (cause) {
    if (sequence !== requestSequence) return
    error.value = describeThrown(cause, '版本历史读取失败')
    // 全量刷新失败：旧游标属于上一筛选条件，保留会让「加载更早版本」发出「新筛选 + 旧游标」的
    // 混合分页请求，错位页 append 进旧列表——清空游标隐藏该入口，只留「刷新」重试
    if (!append) nextCursor.value = undefined
    // 同 preview 分支：console.error 会被 e2e 控制台审计判负，错误详情直落主进程日志（UI 由错误条承载）
    void window.inkmind.log.write('error', `版本历史读取失败: ${error.value}`, 'version-timeline')
  } finally {
    if (sequence === requestSequence) loading.value = false
  }
}

watch([() => props.revision, sourceFilter, fileFilter], () => { void load(false) })

// ── 加载结果暴露给宿主底栏：折叠态由 EditorLayout 持有（折叠入口与栏内容解耦），自动折叠判定读这两个值 ──
defineExpose({ versions, error, loading, summary })
onMounted(() => { void load(false) })
// 两条代际计数同步递增：卸载后返回的在途列表请求/内联预览请求都不再写组件状态
onBeforeUnmount(() => { requestSequence += 1; previewSequence += 1 })
</script>

<style scoped>
.version-timeline { display: flex; min-width: 0; min-height: 0; flex: 1 1 auto; flex-direction: column; }
.version-header { display: flex; min-width: 0; align-items: center; flex: 0 0 auto; flex-wrap: wrap; gap: var(--ink-sp-2); padding: var(--ink-sp-1) var(--ink-sp-3); }
.version-header strong { color: var(--ink-text); font-size: var(--ink-fs-sm); white-space: nowrap; }
.version-header select { min-width: 0; padding: var(--ink-sp-0) var(--ink-sp-1); border: 1px solid var(--ink-line); border-radius: var(--ink-radius-xs); background: var(--ink-panel); color: var(--ink-text-sub); font-size: var(--ink-fs-xs); }
.version-view-toggle { display: flex; overflow: hidden; border: 1px solid var(--ink-line); border-radius: var(--ink-radius-xs); }
.version-view-toggle button { padding: var(--ink-sp-0) var(--ink-sp-2); border: 0; background: var(--ink-panel); color: var(--ink-text-sub); font-size: var(--ink-fs-xs); cursor: pointer; }
.version-view-toggle button.active { background: var(--ink-accent-soft); color: var(--ink-accent); font-weight: 600; }
.version-count { margin-left: auto; color: var(--ink-text-sub); font-size: var(--ink-fs-micro); white-space: nowrap; }
.version-header > button { padding: var(--ink-sp-0) var(--ink-sp-1); border: 0; background: transparent; color: var(--ink-accent); font-size: var(--ink-fs-micro); cursor: pointer; white-space: nowrap; }
.version-header > button:disabled { color: var(--ink-text-disabled); cursor: default; }
.version-body { display: flex; min-width: 0; min-height: 0; flex: 1 1 auto; }
.version-empty { padding: var(--ink-sp-2) var(--ink-sp-3); color: var(--ink-text-sub); font-size: var(--ink-fs-xs); }
.version-error { color: var(--ink-error); }
/* 行内错误条：叠加在主体顶部，不阻断旧列表与重试入口 */
.version-error-bar { flex: 0 0 auto; padding: var(--ink-sp-1) var(--ink-sp-3); color: var(--ink-error); font-size: var(--ink-fs-xs); }
/* 左栏：变更文件列表 */
.version-files { display: flex; flex: 0 0 240px; min-height: 0; flex-direction: column; gap: 1px; padding: var(--ink-sp-1) var(--ink-sp-2); border-right: 1px solid var(--ink-line); overflow-y: auto; }
.version-file-row { display: flex; min-width: 0; flex-direction: column; gap: 1px; padding: var(--ink-sp-1) var(--ink-sp-2); border: 0; border-radius: var(--ink-radius-xs); background: transparent; text-align: left; cursor: pointer; }
.version-file-row:hover { background: var(--ink-panel); }
.version-file-row.active { background: var(--ink-accent-soft); }
.version-file-name { overflow: hidden; color: var(--ink-text); font-size: var(--ink-fs-xs); text-overflow: ellipsis; white-space: nowrap; }
.version-file-row.active .version-file-name { color: var(--ink-accent); font-weight: 600; }
.version-file-meta { color: var(--ink-text-sub); font-size: var(--ink-fs-micro); white-space: nowrap; }
/* 右栏：聚合时间轴 */
.version-groups { display: flex; min-width: 420px; min-height: 0; flex: 1 1 auto; flex-direction: column; padding: 0 var(--ink-sp-3) var(--ink-sp-2); overflow-y: auto; }
/* 宽屏不做居中内容岛：两栏撑满面板、行内容左靠（操作按钮紧跟差异数），避免 2K/4K 下两侧大片空白 */
.version-list { display: flex; width: 100%; min-height: 0; flex-direction: column; }
.version-group { flex: 0 0 auto; }
.version-group-title { position: sticky; top: 0; z-index: 1; padding: var(--ink-sp-0) 0; color: var(--ink-text-sub); font-size: var(--ink-fs-micro); font-weight: 600; background: var(--ink-panel-sub-solid); }
.version-group-title small { margin-left: var(--ink-sp-2); font-weight: 400; }
.version-node { display: flex; min-width: 0; flex-wrap: wrap; align-items: center; gap: var(--ink-sp-1) var(--ink-sp-2); padding: var(--ink-sp-1) var(--ink-sp-1); border-radius: var(--ink-radius-xs); cursor: pointer; }
.version-node:hover { background: var(--ink-panel); }
.version-source { flex: 0 0 auto; padding: 0 var(--ink-sp-1); border-radius: var(--ink-radius-pill); font-size: var(--ink-fs-micro); }
.version-source[data-source='ai'] { background: var(--ink-accent-soft); color: var(--ink-accent); }
.version-source[data-source='user'] { background: var(--ink-surface-success); color: var(--ink-success); }
.version-source[data-source='rollback'] { background: var(--ink-surface-error); color: var(--ink-error); }
.version-node time { flex: 0 0 auto; color: var(--ink-text-sub); font-size: var(--ink-fs-micro); font-variant-numeric: tabular-nums; }
.version-path { flex: 0 1 auto; min-width: 0; max-width: min(46%, 340px); overflow: hidden; color: var(--ink-text); font-size: var(--ink-fs-xs); text-overflow: ellipsis; white-space: nowrap; }
.version-lines { flex: 0 0 auto; font: var(--ink-fs-micro) var(--ink-font-mono); white-space: nowrap; }
.version-lines em { color: var(--ink-success); font-style: normal; }
.version-lines i { color: var(--ink-error); font-style: normal; }
.version-current { flex: 0 0 auto; padding: 0 var(--ink-sp-1); border: 1px solid var(--ink-accent-line); border-radius: var(--ink-radius-pill); color: var(--ink-accent); font-size: var(--ink-fs-micro); }
.version-actions { display: flex; flex: 0 0 auto; gap: var(--ink-sp-1); }
.version-actions button { padding: var(--ink-sp-0) var(--ink-sp-1); border: 0; border-radius: var(--ink-radius-xs); background: transparent; color: var(--ink-accent); font-size: var(--ink-fs-micro); cursor: pointer; white-space: nowrap; }
.version-actions button:hover:not(:disabled) { background: var(--ink-accent-soft); }
.version-actions button:disabled { color: var(--ink-text-disabled); cursor: default; }
.version-more { flex: 0 0 auto; align-self: flex-start; padding: var(--ink-sp-1) 0; border: 0; background: transparent; color: var(--ink-accent); font-size: var(--ink-fs-micro); cursor: pointer; }
.version-more:disabled { color: var(--ink-text-disabled); cursor: default; }
/* 行内联差异预览：点击版本行展开，等宽小字 + 增删着色，gap 行斜体弱化 */
.version-entry { flex: 0 0 auto; }
.version-preview { margin: 0 0 var(--ink-sp-1) var(--ink-sp-2); border-left: 2px solid var(--ink-line); padding: var(--ink-sp-1) 0 var(--ink-sp-1) var(--ink-sp-2); }
.version-preview-lines { max-height: 132px; overflow-y: auto; overscroll-behavior: contain; }
.version-preview-line { font: var(--ink-fs-micro)/1.5 var(--ink-font-mono); white-space: pre-wrap; word-break: break-all; }
.version-preview-line[data-kind='add'] { color: var(--ink-success); }
.version-preview-line[data-kind='del'] { color: var(--ink-error); }
.version-preview-line[data-kind='gap'] { color: var(--ink-text-disabled); font-style: italic; }
.version-preview-line[data-kind='ctx'] { color: var(--ink-text-sub); }
.version-preview-empty { padding: var(--ink-sp-1) 0; color: var(--ink-text-sub); font-size: var(--ink-fs-micro); }
.version-preview-more { display: block; margin-top: var(--ink-sp-1); padding: 0; border: 0; background: transparent; color: var(--ink-accent); font-size: var(--ink-fs-micro); cursor: pointer; text-align: left; }
</style>
