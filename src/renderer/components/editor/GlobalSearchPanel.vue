<template>
  <div
    v-if="visible"
    class="global-search-panel"
    role="dialog"
    :aria-label="mode === 'replace' ? '在工作空间中替换' : '在工作空间中查找'"
    @keydown="handleKeydown"
  >
    <!-- 行1：查找 + 开关 + File mask + 关闭 -->
    <div class="gsp-row">
      <div class="gsp-field">
        <input
          ref="queryInput"
          v-model="query"
          type="text"
          class="gsp-input"
          :class="{ 'is-invalid': !!error }"
          placeholder="在工作空间中查找"
          aria-label="查找内容"
        />
        <button type="button" class="gsp-history-btn" title="历史" aria-label="查找历史" @click.stop="toggleHistory('find')">▾</button>
        <!-- 无 @keydown.stop：handleKeydown 的 Enter 分支已对 button 放行（原生激活），
             拦截会让焦点在下拉内时 Esc 关不掉历史（面板级 Esc 分支不可达） -->
        <div v-if="historyOpen === 'find'" class="gsp-history-list">
          <button
            v-for="item in findHistory.entries.value"
            :key="item"
            type="button"
            class="gsp-history-item"
            @click="applyHistory('find', item)"
          >{{ item }}</button>
        </div>
      </div>
      <div class="gsp-mode-tabs" role="group" aria-label="查找或替换模式">
        <button type="button" :class="{ 'is-active': mode === 'find' }" :aria-pressed="mode === 'find'" :title="shortcut('在工作空间中查找（Ctrl+Shift+F）')" @click="mode = 'find'">查找</button>
        <button type="button" :class="{ 'is-active': mode === 'replace' }" :aria-pressed="mode === 'replace'" :title="shortcut('在工作空间中替换（Ctrl+Shift+R）')" @click="mode = 'replace'">替换</button>
      </div>
      <button
        v-for="opt in MATCH_OPTION_DEFS"
        :key="opt.key"
        type="button"
        class="gsp-toggle"
        :class="{ 'is-active': options[opt.key] }"
        :aria-pressed="options[opt.key]"
        :title="opt.title"
        @click="toggleOption(opt.key)"
      >{{ opt.label }}</button>
      <input
        v-model="mask"
        type="text"
        class="gsp-input gsp-mask"
        :placeholder="maskPlaceholder"
        aria-label="文件掩码"
        title="IDEA File mask：逗号分隔；无 ! 前缀为包含 glob，! 前缀为排除（优先）。含 / 的包含项按全路径匹配，否则按文件名匹配"
      />
      <button type="button" class="gsp-btn" title="关闭（Esc）" aria-label="关闭" @click="close">✕</button>
    </div>

    <!-- 行2：替换（仅 replace 模式） -->
    <div v-if="mode === 'replace'" class="gsp-row">
      <div class="gsp-field">
        <input
          v-model="replacement"
          type="text"
          class="gsp-input"
          placeholder="替换为（正则模式支持 $1/$&）"
          aria-label="替换内容"
        />
        <button type="button" class="gsp-history-btn" title="历史" aria-label="替换历史" @click.stop="toggleHistory('replace')">▾</button>
        <div v-if="historyOpen === 'replace'" class="gsp-history-list">
          <button
            v-for="item in replaceHistory.entries.value"
            :key="item"
            type="button"
            class="gsp-history-item"
            @click="applyHistory('replace', item)"
          >{{ item }}</button>
        </div>
      </div>
      <button
        type="button"
        class="gsp-btn gsp-primary"
        :disabled="replacing || replaceTotal === 0"
        @click="executeReplace(checkedPaths)"
      >全部替换 ({{ replaceTotal }})</button>
    </div>

    <!-- 行3：状态 -->
    <div class="gsp-status" aria-live="polite">
      <span v-if="loading">搜索中…</span>
      <span v-else-if="error" class="gsp-error">{{ error }}</span>
      <template v-else-if="result">
        <span>{{ result.totalMatches }} 个匹配，共 {{ result.totalFiles }} 个文件</span>
        <span v-if="result.truncated" class="gsp-warning">⚠ 已截断，请缩小范围</span>
        <span v-if="result.skippedOversize.length" class="gsp-warning">⚠ {{ result.skippedOversize.length }} 个超大文件已跳过</span>
        <span v-if="result.skippedErrors?.length" class="gsp-warning" :title="skippedErrorDetail">
          ⚠ {{ result.skippedErrors.length }} 个文件读取失败已跳过
        </span>
      </template>
      <span v-else class="gsp-hint">输入以搜索（范围：左侧目录树可见的文本文件）</span>
    </div>

    <!-- 结果区 -->
    <div ref="resultsEl" class="gsp-results" role="tree">
      <template v-for="group in groups" :key="group.name">
        <div
          class="gsp-group"
          role="treeitem"
          :aria-expanded="!collapsed.has(`group:${group.name}`)"
          tabindex="0"
          @click="toggleCollapse(`group:${group.name}`)"
          @keydown.enter.prevent="toggleCollapse(`group:${group.name}`)"
          @keydown.space.prevent="toggleCollapse(`group:${group.name}`)"
        >
          <span class="gsp-arrow">{{ collapsed.has(`group:${group.name}`) ? '▶' : '▼' }}</span>
          <span class="gsp-group-name">{{ group.name }}</span>
          <span class="gsp-count">({{ group.matchCount }})</span>
        </div>
        <div v-if="!collapsed.has(`group:${group.name}`)" role="group">
          <div v-for="file in group.files" :key="file.path" class="gsp-file">
            <input
              v-if="mode === 'replace'"
              type="checkbox"
              class="gsp-check"
              :checked="checked.has(file.path)"
              :disabled="file.locked || !!fileWarning(file.path)"
              :aria-label="`勾选 ${file.path}`"
              @change="toggleChecked(file.path)"
            />
            <span
              class="gsp-file-name"
              role="treeitem"
              tabindex="-1"
              :title="file.path"
              @click="toggleCollapse(file.path)"
              @dblclick="openFile(file.path)"
            >
              {{ fileName(file.path) }}
              <span v-if="file.locked" class="gsp-lock" title="文件已锁定，禁止替换">🔒</span>
              <span v-if="fileWarning(file.path)" class="gsp-warning" :title="fileWarning(file.path)">⚠</span>
            </span>
            <span class="gsp-count">({{ file.matchCount }})</span>
            <button
              v-if="mode === 'replace'"
              type="button"
              class="gsp-btn gsp-file-replace"
              :disabled="replacing || file.locked || !!fileWarning(file.path) || replaceableCount(file.path) === 0"
              :title="replaceableCount(file.path) === 0 ? '该文件命中已全部排除' : undefined"
              @click="executeReplace([file.path])"
            >替换此文件</button>
            <div v-if="!collapsed.has(file.path)" role="group">
              <div
                v-for="match in file.matches"
                :key="`${file.path}#${match.index}`"
                class="gsp-match"
                :class="{ 'is-active': isActive(file.path, match), 'is-excluded': isExcluded(file.path, match) }"
                role="treeitem"
                tabindex="-1"
                :title="matchTitle(match)"
                @click="previewMatch(file.path, match)"
                @dblclick="jumpToMatch(file.path, match)"
              >
                <span class="gsp-line">{{ match.line === match.endLine ? match.line : `${match.line}-${match.endLine}` }}</span>
                <span class="gsp-preview">{{ match.preview.before }}<mark>{{ match.preview.match }}</mark>{{ match.preview.after }}</span>
                <span v-if="mode === 'replace' && match.replacedPreview !== undefined && match.replacedPreview !== null" class="gsp-replaced" :title="`替换为：${match.replacedPreview}`">→ {{ match.replacedPreview }}</span>
                <button
                  v-if="mode === 'replace'"
                  type="button"
                  class="gsp-btn gsp-exclude"
                  :title="isExcluded(file.path, match) ? '恢复此命中' : '排除此命中（不参与替换）'"
                  @click.stop="toggleExclude(file.path, match)"
                >{{ isExcluded(file.path, match) ? '恢复' : '排除' }}</button>
              </div>
            </div>
          </div>
        </div>
      </template>
    </div>
  </div>
</template>

<script setup lang="ts">
import { shortcut } from '@renderer/utils/shortcut'
// IDEA「Find in Files」弹出面板：非模态，编辑区顶部悬浮。
// 作用域单一事实源在主进程（search-ops 当场 readTree 展平），本组件只传查询条件与勾选结果。
// 即输即搜（editor.searchInputDebounceMs 防抖：query/replacement/mask；开关与 mode 变更立即重搜）；↑↓ 命中级导航、Enter 跳转、Esc 关闭、Alt+C/W/X 切换开关。
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
import type {
  SearchInFilesResult,
  SearchFileResult,
  SearchMatch,
  ReplaceInFilesInput,
  ReplaceFileResult,
} from '@shared/types/search'
import { useFindHistory, useReplaceHistory } from '../../composables/useSearchHistory'
import { useConfirmDialog } from '../../composables/useConfirmDialog'
import { discreteWarnThrottled } from '../../composables/discrete'
import { isImeComposing } from '../../utils/ime'
import { describeThrown } from '../../utils/errors'
import { baseName as fileName } from '../../utils/editor-paths'
import { MATCH_OPTION_DEFS, matchOptionForAltKey, type MatchOptionKey } from '../../utils/search-options'
import { C } from '@shared/app-config'


// 掩码输入框示例文案：排除目录示例取自共享常量（design-catalog 改名后示例不失配）
const maskPlaceholder = `File mask: *.md,!${C().dirNames.material}/`

const emit = defineEmits<{
  /** 单击命中：编辑器内预览（面板保持打开） */
  preview: [payload: { path: string; match: SearchMatch }]
  /** Enter/双击命中：跳转并关闭面板 */
  jump: [payload: { path: string; match: SearchMatch }]
  /** 面板已关闭（Esc/✕/跳转）：宿主据此把焦点归还编辑器，避免焦点落到 body 后键入丢失 */
  closed: []
  /** 替换执行：编排（masked 剔除/flush/遮罩/IPC/标签同步/结果报告）由 EditorLayout 承接 */
  'execute-replace': [payload: { input: ReplaceInFilesInput }]
}>()

const visible = ref(false)
const mode = ref<'find' | 'replace'>('find')
const query = ref('')
const replacement = ref('')
const mask = ref('')
const options = reactive<Record<MatchOptionKey, boolean>>({ caseSensitive: false, wholeWord: false, regex: false })

const result = ref<SearchInFilesResult | null>(null)
const loading = ref(false)
const error = ref('')
const replacing = ref(false)
const { confirm } = useConfirmDialog()
const warnings = reactive(new Map<string, string>())

const checked = ref(new Set<string>())
const excludes = reactive(new Set<string>())
const collapsed = reactive(new Set<string>())
const activeKey = ref<string | null>(null)

const queryInput = ref<HTMLInputElement | null>(null)
const resultsEl = ref<HTMLElement | null>(null)
const historyOpen = ref<'find' | 'replace' | null>(null)

const findHistory = useFindHistory()
const replaceHistory = useReplaceHistory()

const excludeKey = (path: string, match: SearchMatch) => `${path}#${match.index}`

interface MatchGroup {
  name: string
  files: SearchFileResult[]
  matchCount: number
}

/** 顶层虚拟目录 → 文件 → 命中三级分组（IDEA module/directory 分组样式） */
const groups = computed<MatchGroup[]>(() => {
  const files = result.value?.files ?? []
  const byTop = new Map<string, SearchFileResult[]>()
  for (const file of files) {
    const top = file.path.split('/')[0]
    const list = byTop.get(top)
    if (list) list.push(file)
    else byTop.set(top, [file])
  }
  return [...byTop.entries()].map(([name, groupFiles]) => ({
    name,
    files: groupFiles,
    matchCount: groupFiles.reduce((sum, file) => sum + file.matchCount, 0),
  }))
})

/** 键盘导航用的扁平命中序列（跨文件连续，忽略折叠态，IDEA 同） */
const flatMatches = computed<Array<{ path: string; match: SearchMatch }>>(() => {
  const out: Array<{ path: string; match: SearchMatch }> = []
  for (const group of groups.value) {
    for (const file of group.files) {
      for (const match of file.matches) out.push({ path: file.path, match })
    }
  }
  return out
})

const checkedPaths = computed(() => {
  const files = result.value?.files ?? []
  return files.filter(file => checked.value.has(file.path)).map(file => file.path)
})

/** 读取失败跳过项的逐文件明细（悬停提示）：主进程已把详细原因写入文件日志，此处只回显可读摘要 */
const skippedErrorDetail = computed(() => (result.value?.skippedErrors ?? [])
  .map(item => `${item.path}：${item.reason}`)
  .join('\n'))

/** 行2 按钮计数：勾选文件命中总数扣除 excludes */
const replaceTotal = computed(() => {
  const files = result.value?.files ?? []
  let total = 0
  for (const file of files) {
    if (!checked.value.has(file.path)) continue
    total += file.matches.filter(match => !excludes.has(excludeKey(file.path, match))).length
  }
  return total
})

// ── 搜索执行（即输即搜：query/replacement/mask 防抖，开关/mode 立即） ──

let searchSeq = 0
let debounceTimer: number | undefined
/** 上一轮结果的文件路径集：区分「新出现的文件（默认勾选）」与「用户此前取消勾选的文件（保留取消）」 */
let previousPaths = new Set<string>()

/** 终止在途防抖排程并同步复位句柄：clearTimeout 不改写变量，外部清除后残留的旧句柄
 *  会让 executeReplace 的收敛判定（debounceTimer !== undefined）误判『防抖排程中』、
 *  多做一轮全工作空间扫描。外部清除点统一走本函数；防抖回调本体自清 */
function clearDebounce(): void {
  window.clearTimeout(debounceTimer)
  debounceTimer = undefined
}

/** 替换飞行期（executeReplace 收敛 + 宿主编排）冻结重搜：丢弃的排程登记在此，
 *  收敛循环与 markResults 据此补搜——「丢排程处必有补搜」是本文件的不变量，
 *  否则面板展示旧结果而输入框已是新文本，替换会按新查询匹配旧文件集 */
let reschedulePending = false
function deferSearchWhileReplacing(): boolean {
  if (!replacing.value) return false
  reschedulePending = true
  return true
}

async function runSearch(): Promise<void> {
  const text = query.value
  if (!text) {
    // 作废在途请求：清空查询后旧响应迟到会覆盖已复位的结果区（seq 校验失败即丢弃）
    searchSeq++
    result.value = null
    error.value = ''
    loading.value = false
    return
  }
  const seq = ++searchSeq
  loading.value = true
  error.value = ''
  try {
    const input = {
      query: text,
      regex: options.regex,
      caseSensitive: options.caseSensitive,
      wholeWord: options.wholeWord,
      mask: mask.value || undefined,
      mode: mode.value,
      replacement: mode.value === 'replace' ? replacement.value : undefined,
    }
    const response = await window.inkmind.editor.searchInFiles(input)
    if (seq !== searchSeq) return
    result.value = response
    // 搜索代际更替：警示与排除按代际整体清空——excludes 以命中序号为键，跨代际漂移会
    // 静默丢失用户排除或错误沿用旧排除；warnings 粘滞会让瞬态跳过（CAS 漂移/瞬时占用）
    // 永久锁死该文件勾选与替换。跳过详情由宿主 replaceReportVisible 报告承载
    warnings.clear()
    excludes.clear()
    // 勾选集收敛到本次结果：新出现的非锁定文件默认勾选，用户此前的取消勾选保留
    const next = new Set<string>()
    for (const file of response.files) {
      if (file.locked) continue
      if (checked.value.has(file.path) || !previousPaths.has(file.path)) next.add(file.path)
    }
    checked.value = next
    previousPaths = new Set(response.files.map(file => file.path))
    activeKey.value = flatMatches.value.length > 0 ? excludeKey(flatMatches.value[0].path, flatMatches.value[0].match) : null
  } catch (e) {
    if (seq !== searchSeq) return
    error.value = describeThrown(e)
    result.value = null
  } finally {
    if (seq === searchSeq) loading.value = false
  }
}

watch([query, replacement], () => {
  // replacing 飞行期冻结重搜：replaceTotal 与按钮禁用态须锚定 executeReplace emit 时的
  // 结果快照，飞行中刷新会让按钮状态与实际替换范围漂移；丢弃的排程登记为待补搜，
  // 由 executeReplace 的收敛循环（收敛期）与 markResults（宿主编排期）按最新输入统一补搜
  if (deferSearchWhileReplacing()) return
  // query 与 replacement 均防抖（replacement 仅影响逐命中替换预览，无需每键即时重搜）
  clearDebounce()
  debounceTimer = window.setTimeout(() => { debounceTimer = undefined; void runSearch() }, C().editor.searchInputDebounceMs)
})
/** open() 进行中标志：mode 变更触发的 watcher 搜索由 open 的 nextTick 显式搜索承担，防双重全量扫描 */
let openSearchPending = false
watch([options, mode], () => {
  clearDebounce()
  // open() 切换 mode 触发的本次 watcher 由 open 的 nextTick 显式搜索统一承担：
  // 不跳过则每次换模式打开都对全工作空间多做一次完整正则扫描（与注释声明的意图矛盾）
  if (openSearchPending) return
  // replacing 飞行期冻结重搜（与 query/replacement 防抖 watcher 同口径）
  if (deferSearchWhileReplacing()) return
  if (visible.value) void runSearch()
})
// File mask 是自由文本输入（`*.md,!资料库/` 这类掩码逐键都会变），落在立即重搜组里会逐键触发
// 一次全工作空间扫描，且每次响应都清空 excludes/warnings 并重置 activeKey；与同为自由文本的
// replacement 同口径防抖（开关与 mode 仍立即生效，见上一个 watcher）
watch(mask, () => {
  if (deferSearchWhileReplacing()) return
  clearDebounce()
  debounceTimer = window.setTimeout(() => { debounceTimer = undefined; void runSearch() }, C().editor.searchInputDebounceMs)
})

// ── 打开/关闭 ──

function open(nextMode: 'find' | 'replace', prefill?: string): void {
  openSearchPending = true
  visible.value = true
  mode.value = nextMode
  historyOpen.value = null
  // 不复位 replacing：飞行期 close 已被拦截、宿主 handleGlobalReplace 全分支必调 markResults
  // 复位，replacing=true 恒为真实在途——若在此复位，飞行期经快捷键重新 open 会提前解除关闭拦截
  if (prefill !== undefined && prefill !== query.value) query.value = prefill
  void nextTick(() => {
    // IDEA 语义：查找/替换面板打开均聚焦查找框（替换框在下一行）
    queryInput.value?.focus()
    if (prefill) queryInput.value?.select()
    // query 赋值已触发防抖排程：取消后显式重搜一次，避免同一打开动作双重扫描与 activeKey 二次重置
    clearDebounce()
    openSearchPending = false
    // replacing 飞行期冻结（与两个重搜 watcher 同口径）：markResults 在飞行结束后按最新输入统一重搜
    if (replacing.value) return
    void runSearch()
  })
}

function close(): void {
  // 替换飞行期禁止关闭：emit execute-replace 后宿主 handleGlobalReplace 编排（遮罩/IPC/回执）仍在途，
  // 此刻关闭会让用户面对无在途指示的全屏遮罩，编辑输入被静默拒绝直至编排结束。
  // 统一拦截面板内 Esc、✕ 按钮与宿主 Esc 级联三条路径（与 RenameDialog busy 期禁用口径一致）
  if (replacing.value) {
    discreteWarnThrottled('global-search-close-replacing', '替换进行中，请等待完成')
    return
  }
  visible.value = false
  historyOpen.value = null
  // 面板为粘滞挂载，关闭不触发 onBeforeUnmount：终止在途防抖，避免关闭后仍发出一次全工作空间扫描 IPC
  clearDebounce()
  emit('closed')
}

/** 替换完成后由 EditorLayout 回填逐文件结果：replaced 文件移出列表，skipped 移出勾选集
 *（勾选框在 fileWarning 守卫下被禁用，不同步移出会形成「每轮重试必然 skipped 文件」的死锁）。
 *  跳过详情与文件级警示由宿主 replaceReportVisible 报告承载：本函数写入 warnings 的警示会被
 *  紧随其后的 runSearch 按代际清空（warnings.clear()），仅在该次重扫的 IPC 往返期间可见 */
function markResults(results: ReplaceFileResult[]): void | Promise<void> {
  replacing.value = false
  const replaced = new Set<string>()
  // 警示文件的勾选框被禁用（fileWarning 守卫），用户无法手动取消勾选；
  // 不同步移出 checked 会形成死锁：文件仍留在勾选集内，「全部替换」每轮都重试
  // 同一批必然 skipped 的文件（replaceTotal 计数也虚高）
  const skipped = new Set<string>()
  for (const item of results) {
    if (item.status === 'replaced') {
      replaced.add(item.path)
    } else if (item.reason) {
      warnings.set(item.path, item.reason)
      skipped.add(item.path)
    }
  }
  if (skipped.size > 0) {
    checked.value = new Set([...checked.value].filter(path => !skipped.has(path)))
  }
  if (result.value && replaced.size > 0) {
    const remaining = result.value.files.filter(file => !replaced.has(file.path))
    result.value = {
      ...result.value,
      files: remaining,
      totalFiles: remaining.length,
      totalMatches: remaining.reduce((sum, file) => sum + file.matchCount, 0),
    }
    checked.value = new Set([...checked.value].filter(path => !replaced.has(path)))
  }
  // 重新搜索刷新计数（磁盘已变，预览与命中序号须与磁盘一致）；同时清空待补搜登记：
  // 飞行期被冻结丢弃的排程由本次「按最新输入」的重搜收口
  reschedulePending = false
  // 隐藏态跳过：宿主在互斥早退/paths 为空等路径调用 markResults([]) 仅复位 replacing，
  // 面板已关闭时不得再发一次全工作空间扫描（重新 open() 本就会显式搜索）
  if (visible.value) return runSearch()
}

/** 文件内参与替换的命中数（扣除 excludes）：为 0 时「替换此文件」禁用，
 * 与行2「全部替换」的 replaceTotal 口径一致 */
function replaceableCount(path: string): number {
  const file = result.value?.files.find(item => item.path === path)
  if (!file) return 0
  return file.matches.filter(match => !excludes.has(excludeKey(path, match))).length
}

async function executeReplace(paths: string[]): Promise<void> {
  if (paths.length === 0 || replacing.value) return
  // 替换必须与展示同源：防抖排程中/搜索在途时先收敛（清除防抖并等待最新一轮搜索完成），
  // 否则主进程以新查询对旧勾选路径重新匹配，计数、排除项 index、visibleLimits 全部失配
  if (debounceTimer !== undefined || loading.value) {
    clearDebounce()
    replacing.value = true
    try {
      // 收敛期两个重搜 watcher 冻结（replacing 为真即 return 并登记待补搜），用户在收敛窗口内键入的
      // 新文本不会自行触发搜索：循环收敛到「无待补搜」为止，保证后续 emit 的 query 与结果派生的
      // paths/visibleLimits/revisions 同源（否则主进程按新查询对旧文件集重新匹配并套用旧上限，
      // 落盘不可撤销）。收敛轮次带上限：用户在收敛窗口持续键入时按最后一轮输入定稿，
      // 超出上限即以当轮结果继续（版本快照随结果一并下发，主进程仍按内容级 CAS 拒绝漂移文件）
      let convergeRounds = 0
      do {
        reschedulePending = false
        await runSearch()
      } while (reschedulePending && ++convergeRounds < C().editor.replaceConvergeMaxRounds)
    } finally {
      replacing.value = false
    }
    // 收敛后按最新结果过滤目标集：已消失的文件不再替换（勾选集中新出现的文件不在用户点击时的展示范围，不静默纳入）
    const live = new Set((result.value?.files ?? []).map(file => file.path))
    paths = paths.filter(path => live.has(path))
    if (paths.length === 0) return
  }
  // 大批量替换最终确认（§一-26）：目标文件超阈值时弹摘要（查询/替换/选项/文件数/命中数），防一次误点改写全书
  if (paths.length > C().ui.replaceConfirmFileThreshold) {
    const flags = [
      options.regex ? '正则' : '纯文本',
      options.caseSensitive ? '区分大小写' : '不区分大小写',
      options.wholeWord ? '全词匹配' : '',
      mask.value ? `文件掩码 ${mask.value}` : '',
    ].filter(Boolean).join(' · ')
    // 命中数与 emit 的替换范围严格同源：replaceTotal 按「当前 checked ∩ 当前结果」统计，收敛期新出现
    // 的文件会被默认勾选并计入却不在 paths 内，直接引用会让「N 个文件」与「共约 M 处命中」口径失配
    const targetMatches = paths.reduce((sum, path) => {
      const file = result.value?.files.find(item => item.path === path)
      return sum + (file?.matches.filter(match => !excludes.has(excludeKey(path, match))).length ?? 0)
    }, 0)
    const ok = await confirm({
      title: '确认全部替换',
      content: `将把 ${paths.length} 个文件中的 "${query.value}" 替换为 "${replacement.value}"（${flags}，共约 ${targetMatches} 处命中），此操作不可撤销，确定继续？`,
      positiveText: '全部替换',
      negativeText: '取消',
    })
    if (!ok) return
  }
  findHistory.record(query.value)
  replaceHistory.record(replacement.value)
  replacing.value = true
  // 目标文件与展示同源：paths 已按本轮结果过滤，逐项携带展示上限与内容版本快照
  const targets = paths
    .map(path => result.value?.files.find(file => file.path === path))
    .filter((file): file is SearchFileResult => Boolean(file))
  emit('execute-replace', {
    input: {
      query: query.value,
      regex: options.regex,
      caseSensitive: options.caseSensitive,
      wholeWord: options.wholeWord,
      mask: mask.value || undefined,
      replacement: replacement.value,
      paths: targets.map(file => file.path),
      // 替换范围 = 展示范围：全局预算截断的文件只展示前 N 条命中，主进程据此裁剪替换范围，
      // 超出展示的命中保留原样（用户从未看到、也无法用排除剔除的命中不被静默改写）
      visibleLimits: targets.map(file => ({ path: file.path, limit: file.matches.length })),
      // 内容版本快照原样回传：主进程对每个目标文件做内容级 CAS，磁盘在「查找→替换」之间
      // 发生任何改动即整文件拒绝并提示重新搜索（命中序号不再漂移到别的内容上）。
      // 快照逐字段重建为普通对象：result 是深响应 ref，file.revision 是 Vue reactive Proxy，
      // 原样经 contextBridge structuredClone 会抛 DataCloneError——整个 replaceInFiles 调用
      // 在进主进程前失败，替换零执行且只余一条「替换失败」toast（全局替换整条链路静默失效）。
      revisions: targets.map(file => ({
        path: file.path,
        revision: { mtimeMs: file.revision.mtimeMs, size: file.revision.size, contentHash: file.revision.contentHash },
      })),
      excludes: [...excludes].map(key => {
        const sep = key.lastIndexOf('#')
        return { path: key.slice(0, sep), index: Number(key.slice(sep + 1)) }
      }),
    },
  })
}

// ── 交互 ──

function toggleOption(key: MatchOptionKey): void {
  options[key] = !options[key]
}

function toggleHistory(which: 'find' | 'replace'): void {
  historyOpen.value = historyOpen.value === which ? null : which
}

function applyHistory(which: 'find' | 'replace', value: string): void {
  if (which === 'find') query.value = value
  else replacement.value = value
  historyOpen.value = null
}

function toggleCollapse(key: string): void {
  if (collapsed.has(key)) collapsed.delete(key)
  else collapsed.add(key)
}

function toggleChecked(path: string): void {
  const next = new Set(checked.value)
  if (next.has(path)) next.delete(path)
  else next.add(path)
  checked.value = next
}

function isExcluded(path: string, match: SearchMatch): boolean {
  return excludes.has(excludeKey(path, match))
}

function toggleExclude(path: string, match: SearchMatch): void {
  const key = excludeKey(path, match)
  if (excludes.has(key)) excludes.delete(key)
  else excludes.add(key)
}

function isActive(path: string, match: SearchMatch): boolean {
  return activeKey.value === excludeKey(path, match)
}

function fileWarning(path: string): string | undefined {
  return warnings.get(path)
}

function matchTitle(match: SearchMatch): string {
  return `${match.preview.before}${match.preview.match}${match.preview.after}`.replace(/⏎/g, '\n')
}

function setActive(path: string, match: SearchMatch, scroll = true): void {
  activeKey.value = excludeKey(path, match)
  if (!scroll) return
  void nextTick(() => {
    resultsEl.value?.querySelector('.gsp-match.is-active')?.scrollIntoView({ block: 'nearest' })
  })
}

function previewMatch(path: string, match: SearchMatch): void {
  setActive(path, match)
  emit('preview', { path, match })
}

function jumpToMatch(path: string, match: SearchMatch): void {
  findHistory.record(query.value)
  emit('jump', { path, match })
  close()
}

function openFile(path: string): void {
  // 双击文件名跳转首个命中（结果文件恒含命中，search-ops 过滤零命中文件）
  const first = result.value?.files.find(item => item.path === path)?.matches[0]
  if (first) jumpToMatch(path, first)
}

function moveActive(delta: number): void {
  const list = flatMatches.value
  if (list.length === 0) return
  const current = list.findIndex(item => excludeKey(item.path, item.match) === activeKey.value)
  const next = current === -1
    ? (delta > 0 ? 0 : list.length - 1)
    : (current + delta + list.length) % list.length
  const target = list[next]
  // 跨文件导航自动展开所在分组（组键带 group: 前缀，与文件路径键空间分离——根级文件如 AGENTS.md 组名与路径同形）
  collapsed.delete(`group:${target.path.split('/')[0]}`)
  collapsed.delete(target.path)
  previewMatch(target.path, target.match)
}

function handleKeydown(event: KeyboardEvent): void {
  // 中文 IME 组合期守卫（与 CommandPalette/useTreeSearch 同款）：组合期的 Esc 取消候选词、
  // ↑↓ 在候选列表内移动，不得触发关面板/命中导航
  if (isImeComposing(event)) return
  if (event.key === 'Escape') {
    event.preventDefault()
    if (historyOpen.value) {
      historyOpen.value = null
      return
    }
    close()
    return
  }
  if (event.altKey && !event.ctrlKey && !event.metaKey) {
    const opt = matchOptionForAltKey(event.key)
    if (opt) {
      event.preventDefault()
      toggleOption(opt)
    }
    return
  }
  // 方向键只在查找框/结果列表里接管：替换框与文件掩码框的 ↑↓ 必须留给光标与原生输入
  const arrowTarget = event.target instanceof HTMLElement ? event.target : null
  if (arrowTarget instanceof HTMLInputElement && arrowTarget !== queryInput.value) return
  if (arrowTarget?.closest('textarea, [contenteditable="true"], [contenteditable=""]')) return
  if (event.key === 'ArrowDown') {
    event.preventDefault()
    moveActive(1)
    return
  }
  if (event.key === 'ArrowUp') {
    event.preventDefault()
    moveActive(-1)
    return
  }
  if (event.key === 'Enter') {
    // 按钮/链接的 Enter 由浏览器原生激活（click）：历史条目选择、开关切换、替换按钮触发不得被劫持为跳转；
    // 非文本 input（文件勾选 checkbox）同理放行。只有查找框保留 IDEA「Enter 跳转首个命中」语义——
    // 替换框回车若也跳转并关面板，用户的替换意图当场落空；mask 框回车更无跳转语义。
    const target = event.target as HTMLElement | null
    if (target?.closest('button, a')) return
    if (target instanceof HTMLInputElement) {
      if (target.type !== 'text') return
      if (target !== queryInput.value) return
    }
    event.preventDefault()
    const active = flatMatches.value.find(item => excludeKey(item.path, item.match) === activeKey.value)
    const targetMatch = active ?? flatMatches.value[0]
    if (targetMatch) jumpToMatch(targetMatch.path, targetMatch.match)
  }
}

// 点击面板外关闭历史下拉（面板本体保持打开，IDEA 非模态语义）
function onDocumentClick(): void {
  historyOpen.value = null
}
onMounted(() => document.addEventListener('click', onDocumentClick))
onBeforeUnmount(() => {
  document.removeEventListener('click', onDocumentClick)
  clearDebounce()
})

// isVisible 供宿主 Escape 仲裁兜底层判定（焦点在面板外时面板自身的 @keydown 收不到 Esc）
defineExpose({ open, close, markResults, isVisible: () => visible.value })
</script>

<style scoped>
.global-search-panel {
  position: absolute;
  top: var(--ink-sp-2);
  left: 50%;
  transform: translateX(-50%);
  z-index: var(--ink-z-sticky);
  display: flex;
  flex-direction: column;
  width: min(720px, calc(100% - var(--ink-sp-8)));
  max-height: 60%;
  border: 1px solid var(--ink-border);
  border-radius: var(--ink-radius-md);
  background: var(--ink-panel-raised);
  box-shadow: var(--ink-shadow-md);
  backdrop-filter: blur(var(--ink-panel-blur));
  font-size: var(--ink-fs-base);
  color: var(--ink-text);
}
.gsp-row { display: flex; align-items: center; gap: var(--ink-sp-1); padding: var(--ink-sp-2) var(--ink-sp-3) 0; }
.gsp-field { position: relative; display: flex; align-items: center; flex: 1; min-width: 0; }
.gsp-input {
  width: 100%;
  padding: var(--ink-sp-1) 22px var(--ink-sp-1) var(--ink-sp-2);
  border: 1px solid var(--ink-border);
  border-radius: var(--ink-radius-sm);
  background: var(--ink-bg-sub);
  color: var(--ink-text);
  font-size: var(--ink-fs-base);
  outline: none;
}
.gsp-input:focus { border-color: var(--ink-accent-line); box-shadow: 0 0 0 2px var(--ink-focus-ring); }
.gsp-input.is-invalid { border-color: var(--ink-error); }
.gsp-mask { flex: 0 1 180px; width: 180px; padding-right: var(--ink-sp-2); }
.gsp-mode-tabs { display: flex; flex: 0 0 auto; border: 1px solid var(--ink-line-strong); border-radius: var(--ink-radius-sm); overflow: hidden; }
.gsp-mode-tabs button { padding: 2px var(--ink-sp-2); border: 0; background: transparent; color: var(--ink-text-sub); font-size: var(--ink-fs-xs); cursor: pointer; }
.gsp-mode-tabs button.is-active { background: var(--ink-accent-soft); color: var(--ink-text); font-weight: 600; }
.gsp-history-btn {
  position: absolute;
  right: 2px;
  padding: 0 var(--ink-sp-1);
  border: none;
  background: transparent;
  color: var(--ink-text-sub);
  cursor: pointer;
  font-size: var(--ink-fs-sm);
}
.gsp-history-list {
  position: absolute;
  top: calc(100% + 2px);
  left: 0;
  z-index: var(--ink-z-dropdown);
  display: flex;
  flex-direction: column;
  width: 100%;
  max-height: 180px;
  overflow-y: auto;
  border: 1px solid var(--ink-border);
  border-radius: var(--ink-radius-sm);
  background: var(--ink-panel-raised);
  box-shadow: var(--ink-shadow-sm);
}
.gsp-history-item {
  padding: var(--ink-sp-1) var(--ink-sp-2);
  border: none;
  background: transparent;
  color: var(--ink-text);
  cursor: pointer;
  text-align: left;
  font-size: var(--ink-fs-base);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.gsp-history-item:hover { background: var(--ink-surface-tint); }
.gsp-toggle,
.gsp-btn {
  flex: 0 0 auto;
  padding: 2px var(--ink-sp-2);
  border: 1px solid transparent;
  border-radius: var(--ink-radius-sm);
  background: transparent;
  color: var(--ink-text-sub);
  cursor: pointer;
  font-size: var(--ink-fs-sm);
  line-height: 1.5;
}
.gsp-toggle:hover,
.gsp-btn:hover:not(:disabled) { background: var(--ink-surface-tint); color: var(--ink-text); }
.gsp-toggle.is-active { border-color: var(--ink-accent-line); background: var(--ink-accent-soft); color: var(--ink-accent); }
.gsp-btn:disabled { color: var(--ink-text-disabled); cursor: default; }
.gsp-primary { border: 1px solid var(--ink-accent-line); color: var(--ink-accent); }
.gsp-status {
  display: flex;
  gap: var(--ink-sp-2);
  align-items: baseline;
  padding: var(--ink-sp-1) var(--ink-sp-3);
  color: var(--ink-text-sub);
  font-size: var(--ink-fs-sm);
}
.gsp-error { color: var(--ink-error); }
.gsp-warning { color: var(--ink-warning); }
.gsp-hint { color: var(--ink-text-disabled); }
.gsp-results { flex: 1; min-height: 0; overflow-y: auto; padding: 0 var(--ink-sp-2) var(--ink-sp-2); }
.gsp-group {
  display: flex;
  gap: var(--ink-sp-1);
  align-items: center;
  padding: var(--ink-sp-1) var(--ink-sp-1);
  cursor: pointer;
  color: var(--ink-text);
  font-weight: 600;
}
.gsp-group:hover { background: var(--ink-surface-tint); }
.gsp-arrow { flex: 0 0 14px; color: var(--ink-text-sub); font-size: var(--ink-fs-micro); }
.gsp-count { color: var(--ink-text-sub); font-size: var(--ink-fs-sm); }
.gsp-file { padding-left: var(--ink-sp-3); }
.gsp-file-name {
  display: inline-flex;
  gap: var(--ink-sp-1);
  align-items: center;
  padding: 2px var(--ink-sp-1);
  cursor: pointer;
  color: var(--ink-text);
}
.gsp-file-name:hover { background: var(--ink-surface-tint); }
.gsp-check { margin-right: var(--ink-sp-1); accent-color: var(--ink-accent); }
.gsp-lock { font-size: var(--ink-fs-sm); }
.gsp-file-replace { opacity: 0.45; }
.gsp-file:hover .gsp-file-replace,
.gsp-file:focus-within .gsp-file-replace,
.gsp-file-replace:focus-visible { opacity: 1; }
.gsp-match {
  display: flex;
  gap: var(--ink-sp-2);
  align-items: baseline;
  padding: 2px var(--ink-sp-1) 2px var(--ink-sp-5);
  cursor: pointer;
  color: var(--ink-text-sub);
  font-size: var(--ink-fs-sm);
}
.gsp-match:hover { background: var(--ink-surface-tint); }
.gsp-match.is-active { background: var(--ink-accent-soft); box-shadow: inset 0 0 0 1px var(--ink-accent-line); }
.gsp-match.is-excluded .gsp-preview { text-decoration: line-through; opacity: 0.5; }
.gsp-line { flex: 0 0 auto; min-width: 36px; color: var(--ink-text-disabled); font-variant-numeric: tabular-nums; text-align: right; }
.gsp-preview { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--ink-text); }
.gsp-preview mark { padding: 0 1px; border-radius: var(--ink-radius-micro); background: var(--ink-focus-ring); color: inherit; }
.gsp-replaced { flex: 0 0 auto; max-width: 180px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--ink-success); }
.gsp-exclude { flex: 0 0 auto; opacity: 0.45; }
.gsp-match:hover .gsp-exclude,
.gsp-match:focus-within .gsp-exclude,
.gsp-exclude:focus-visible { opacity: 1; pointer-events: auto; }
</style>
