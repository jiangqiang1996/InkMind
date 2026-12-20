<template>
  <aside class="script-scene-panel" :class="{ 'is-collapsed': collapsed }" :aria-label="`剧本场次导航 - ${title}`">
    <header class="script-panel-head">
      <div class="script-panel-title" :title="path">
        <span class="script-panel-unit">{{ doc.header.unitKind ? `〔${doc.header.unitKind}〕` : '剧本' }}</span>
        <strong>{{ title || '未命名剧本' }}</strong>
      </div>
      <div v-if="!collapsed" class="script-mode-switch" role="group" aria-label="剧本编辑模式">
        <button type="button" class="script-mode-btn" :class="{ active: mode === 'structure' }" :aria-pressed="mode === 'structure'" title="场景卡片与块编辑" @click="emit('update:mode', 'structure')">结构</button>
        <button type="button" class="script-mode-btn" :class="{ active: mode === 'source' }" :aria-pressed="mode === 'source'" title="纯文本源码编辑" @click="emit('update:mode', 'source')">源码</button>
      </div>
      <button v-if="!collapsed" type="button" class="script-panel-action" title="按标准剧本版式预览" @click="emit('preview')">预览</button>
      <n-dropdown v-if="!collapsed" trigger="click" :options="exportOptions" @select="onExport">
        <button type="button" class="script-panel-action" title="导出剧本（PDF / TXT / HTML）">导出</button>
      </n-dropdown>
      <button type="button" class="script-icon-btn" :aria-label="collapsed ? '展开场次导航' : '收起场次导航'" :title="collapsed ? '展开场次导航' : '收起场次导航'" @click="collapsed = !collapsed">
        {{ collapsed ? '‹' : '›' }}
      </button>
    </header>

    <template v-if="!collapsed">
      <div class="script-stats" role="group" aria-label="剧本统计">
        <span class="script-stat">{{ doc.stats.scenes }} 场</span>
        <span class="script-stat">{{ doc.stats.words }} 字</span>
        <span class="script-stat" title="对白与旁白字数">对白 {{ doc.stats.dialogueWords }} 字</span>
        <span class="script-stat" title="动作与舞台提示等字数">动作 {{ doc.stats.actionWords }} 字</span>
        <span class="script-stat" :title="`按每分钟 ${wordsPerMinute} 字估算`">约 {{ formatScriptDuration(doc.stats.estimatedSeconds) }}</span>
      </div>

      <div class="script-range-row" role="group" aria-label="剧本参数核对">
        <span class="script-range-chip" :class="rangeClass(rangeCheck.words)">字数 {{ rangeText(rangeCheck.words) }}</span>
        <span class="script-range-chip" :class="rangeClass(rangeCheck.seconds)">时长 {{ rangeText(rangeCheck.seconds) }}</span>
        <span class="script-range-chip" :class="rangeClass(rangeCheck.scenes)">场数 {{ rangeText(rangeCheck.scenes) }}</span>
        <span class="script-range-chip" :class="rangeCheck.sceneSeconds.ok ? 'is-ok' : 'is-bad'">单场 {{ sceneSecondsRangeText }}</span>
      </div>

      <!-- 结构模式由场景卡片自身的插入按钮承接；源码模式保留按光标插入 -->
      <div v-if="mode !== 'structure'" class="script-actions" role="group" aria-label="插入剧本块">
        <button type="button" class="script-chip" :disabled="locked" title="插入新场次" @click="insertScene">+ 场次</button>
        <button type="button" class="script-chip" :disabled="locked" title="插入对白" @click="emit('insert', '角色：台词\n')">+ 对白</button>
        <button type="button" class="script-chip" :disabled="locked" title="插入动作（符号 &gt;）" @click="emit('insert', '> \n')">+ 动作</button>
        <button type="button" class="script-chip" :disabled="locked" title="插入旁白" @click="emit('insert', '旁白：\n')">+ 旁白</button>
        <button type="button" class="script-chip" :disabled="locked" title="插入表演提示" @click="emit('insert', '（提示）\n')">+ 提示</button>
        <button type="button" class="script-chip" :disabled="locked" title="插入字幕" @click="emit('insert', '字幕：\n')">+ 字幕</button>
        <button type="button" class="script-chip" :disabled="locked" title="插入音效" @click="emit('insert', '音效：\n')">+ 音效</button>
        <button type="button" class="script-chip" :disabled="locked" title="插入音乐" @click="emit('insert', '音乐：\n')">+ 音乐</button>
        <button type="button" class="script-chip" :disabled="locked" title="插入镜头" @click="emit('insert', '镜头：\n')">+ 镜头</button>
        <button type="button" class="script-chip" :disabled="locked" title="插入美术/灯光" @click="emit('insert', '美术：\n')">+ 美术</button>
        <button type="button" class="script-chip" :disabled="locked" title="插入角色造型/声线" @click="emit('insert', '造型：\n')">+ 造型</button>
        <button type="button" class="script-chip" :disabled="locked" title="插入关键道具" @click="emit('insert', '道具：\n')">+ 道具</button>
        <button type="button" class="script-chip" :disabled="locked" title="插入视觉特效" @click="emit('insert', '特效：\n')">+ 特效</button>
        <button type="button" class="script-chip" :disabled="locked" title="插入转场（符号 -&gt;）" @click="emit('insert', '-> \n')">+ 转场</button>
      </div>

      <div v-if="episodes && episodes.length > 1" class="script-panel-section">
        <div class="script-section-head">
          <span>分集</span>
          <span class="script-section-count">{{ episodes.length }}</span>
        </div>
        <ul class="script-episode-list">
          <li v-for="episode in episodes" :key="episode.path">
            <button
              type="button"
              class="script-episode-item"
              :class="{ active: episode.path === activePath }"
              :title="episode.path"
              @click="emit('open-path', episode.path)"
            >
              <span class="script-scene-no">{{ episode.number ?? '—' }}</span>
              <span class="script-episode-title">{{ episode.label || episode.path }}</span>
            </button>
          </li>
        </ul>
      </div>

      <div class="script-panel-section">
        <div class="script-section-head">
          <span>场次</span>
          <span class="script-section-count">{{ doc.scenes.length }}</span>
        </div>
        <div v-if="doc.scenes.length === 0" class="script-panel-empty">
          <p>还没有场次。</p>
          <button type="button" class="script-chip primary" :disabled="locked" @click="insertScene">添加第一场</button>
        </div>
        <ol v-else class="script-scene-list">
          <li v-for="(scene, sceneIndex) in doc.scenes" :key="`${scene.number}-${scene.startLine}`">
            <button
              type="button"
              class="script-scene-item"
              :class="{ active: isActiveScene(scene, sceneIndex) }"
              :title="scene.heading.raw"
              @click="mode === 'structure' ? emit('scroll-scene', sceneIndex) : emit('scroll-line', scene.startLine)"
            >
              <span class="script-scene-no">{{ scene.number }}</span>
              <span class="script-scene-main">
                <span class="script-scene-heading">{{ sceneHeading(scene) }}</span>
                <span class="script-scene-meta" :class="{ 'is-bad': !sceneSecondsOk(scene) }">
                  {{ scene.words }} 字 · {{ scene.estimatedSeconds }} 秒
                  <template v-if="scene.cast.length > 0"> · {{ scene.cast.slice(0, 4).join('、') }}</template>
                </span>
              </span>
            </button>
          </li>
        </ol>
      </div>

      <div v-if="doc.issues.length > 0" class="script-panel-section">
        <div class="script-section-head">
          <span>格式体检</span>
          <span class="script-section-count">{{ doc.issues.length }}</span>
        </div>
        <ul class="script-issue-list">
          <li v-for="(item, index) in doc.issues.slice(0, 12)" :key="`${item.code}-${item.line}-${index}`">
            <button type="button" class="script-issue-item" :class="`is-${item.severity}`" @click="mode === 'structure' ? emit('focus-line', item.line) : emit('scroll-line', item.line)">
              <span class="script-issue-line">L{{ item.line }}</span>
              <span class="script-issue-text">{{ item.message }}</span>
            </button>
          </li>
        </ul>
        <p v-if="doc.issues.length > 12" class="script-issue-more">还有 {{ doc.issues.length - 12 }} 条，运行剧本体检查看完整结果。</p>
      </div>

      <div v-if="lineage.sources.length > 0" class="script-panel-section">
        <div class="script-section-head"><span>改编来源</span></div>
        <ul class="script-source-list">
          <li v-for="(source, index) in lineage.sources" :key="`${index}-${source.path}-${source.recordedHash}`">
            <span class="script-source-path" :title="source.path">{{ source.path }}</span>
            <span class="script-lineage-state" :class="`is-${source.state}`" :title="source.currentHash ?? ''">{{ lineageLabel(source.state) }}</span>
          </li>
        </ul>
      </div>

      <div v-if="lineage.novelized.length > 0" class="script-panel-section">
        <div class="script-section-head"><span>已小说化</span></div>
        <ul class="script-source-list">
          <li v-for="(target, index) in lineage.novelized" :key="`${index}-${target.path}-${target.recordedHash}`">
            <span class="script-source-path" :title="target.path">{{ target.path }}</span>
            <span class="script-lineage-state" :class="`is-${target.state}`" :title="target.currentHash ?? ''">{{ lineageLabel(target.state) }}</span>
          </li>
        </ul>
      </div>
    </template>
  </aside>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { C } from '@shared/app-config'
import {
  parseScript,
  checkScriptRanges,
  effectiveScriptRanges,
  formatScriptDuration,
  isSceneSecondsWithinRange,
  scriptDisplayTitle,
  type ScriptRangeCheckItem,
  type ScriptScene,
} from '@shared/script-format'
import { scriptLineageLabel, type ScriptLineageState, type ScriptLineageStatus } from '@shared/script-lineage'
import type { ProjectWritingParamsPayload } from '@shared/project-writing-params'

const props = defineProps<{
  content: string
  path: string
  activeLine: number
  locked?: boolean
  /** 当前编辑模式：structure=场景卡片/块编辑，source=纯文本源码 */
  mode?: 'source' | 'structure'
  /** 结构模式下由场景卡片焦点驱动的活动场次序号（源码模式用 activeLine 推导） */
  activeSceneIndex?: number | null
  /** 文件/版本变更代际：来源章节被保存或外部改写后刷新血缘状态 */
  revision?: number
  /** 项目写作参数变更代际：保存后刷新区间核对 */
  writingParamsRevision?: number
  /** 同作品的剧本集（跨集跳转；单集项目不传） */
  episodes?: Array<{ path: string; label: string; number: number | null }>
  activePath?: string
}>()

const emit = defineEmits<{
  'scroll-line': [line: number]
  'scroll-scene': [index: number]
  'focus-line': [line: number]
  insert: [text: string]
  preview: []
  export: [format: 'txt' | 'html' | 'pdf']
  'open-path': [path: string]
  'update:mode': [mode: 'source' | 'structure']
}>()

const exportOptions = [
  { label: 'PDF（标准剧本版式）', key: 'pdf' },
  { label: 'TXT（纯文本）', key: 'txt' },
  { label: 'HTML（可打印网页）', key: 'html' },
]

function onExport(key: string | number): void {
  if (key === 'txt' || key === 'html' || key === 'pdf') emit('export', key)
}

const collapsed = ref(false)
const parsedContent = ref(props.content)
let parseTimer: number | undefined
/** 连续点击「插入场次」时内容尚未回流到 props：保留本轮已生成的场号下界，防同 tick 重复插入同号场次 */
let pendingSceneNumber = 0

watch(() => props.content, value => {
  pendingSceneNumber = 0
  window.clearTimeout(parseTimer)
  // 输入时不做逐键全量解析；停顿后刷新导航与统计
  parseTimer = window.setTimeout(() => { parsedContent.value = value }, 160)
}, { immediate: true })

const fileName = computed(() => props.path.slice(props.path.lastIndexOf('/') + 1))
const doc = computed(() => parseScript(parsedContent.value, { fileName: fileName.value }))
const title = computed(() => scriptDisplayTitle(doc.value, fileName.value))
const wordsPerMinute = C().writing.screenplay.wordsPerMinute
const ranges = ref(effectiveScriptRanges())
const rangeCheck = computed(() => checkScriptRanges(doc.value.stats, ranges.value))
function applyWritingParams(payload: ProjectWritingParamsPayload): void {
  const s = payload.effective.screenplay
  ranges.value = effectiveScriptRanges(s.words, s.seconds, s.scenes, s.sceneSeconds)
}
async function refreshWritingParams(): Promise<void> {
  try {
    applyWritingParams(await window.inkmind.editor.getProjectWritingParams())
  } catch {
    // 读取失败保留上次生效区间；落盘工具仍按宿主持久化值裁决
  }
}
onMounted(() => { void refreshWritingParams() })
watch(() => props.writingParamsRevision, () => { void refreshWritingParams() })
const activeSceneNumber = computed(() => {
  const scene = doc.value.scenes.find(item => props.activeLine >= item.startLine && props.activeLine <= item.endLine)
  return scene?.number ?? null
})

function isActiveScene(scene: ScriptScene, index: number): boolean {
  if (props.mode === 'structure' && props.activeSceneIndex !== null && props.activeSceneIndex !== undefined) {
    return props.activeSceneIndex === index
  }
  return activeSceneNumber.value === scene.number
}

const lineage = ref<ScriptLineageStatus>({ sources: [], novelized: [] })
let lineageTimer: number | undefined
let lineageSeq = 0
async function refreshLineage(): Promise<void> {
  const seq = ++lineageSeq
  window.clearTimeout(lineageTimer)
  lineageTimer = window.setTimeout(async () => {
    try {
      const result = await window.inkmind.editor.scriptLineage({ path: props.path, content: parsedContent.value })
      if (seq === lineageSeq) lineage.value = result
    } catch {
      if (seq === lineageSeq) lineage.value = { sources: [], novelized: [] }
    }
  }, 320)
}
watch([parsedContent, () => props.path, () => props.revision], () => { void refreshLineage() }, { immediate: true })

onBeforeUnmount(() => {
  window.clearTimeout(parseTimer)
  window.clearTimeout(lineageTimer)
})

function lineageLabel(state: ScriptLineageState): string {
  return scriptLineageLabel(state)
}

function sceneSecondsOk(scene: ScriptScene): boolean {
  return isSceneSecondsWithinRange(scene.estimatedSeconds, ranges.value.sceneSeconds)
}

const sceneSecondsRangeText = computed(() => {
  const check = rangeCheck.value.sceneSeconds
  if (check.min === null || check.max === null) return `${check.longest} 秒`
  return `${check.longest}/${check.min}–${check.max} 秒`
})

function sceneHeading(scene: ScriptScene): string {
  return [scene.heading.modifier, scene.heading.interior, scene.heading.location, scene.heading.time].filter(part => part !== '').join(' · ') || '未命名场次'
}

function rangeClass(item: ScriptRangeCheckItem): string {
  if (item.min === null && item.max === null) return 'is-neutral'
  return item.ok ? 'is-ok' : 'is-bad'
}

function rangeText(item: ScriptRangeCheckItem): string {
  if (item.min === null && item.max === null) return String(item.actual)
  return `${item.actual}/${item.min}–${item.max}`
}

function insertScene(): void {
  // 按钮动作按当前 props 实时解析，不读 160ms 防抖后的 doc（连点/刚编辑完不会基于旧场号）
  const current = parseScript(props.content, { fileName: fileName.value })
  const base = current.scenes.reduce((max, scene) => Math.max(max, scene.number), 0)
  const next = Math.max(base, pendingSceneNumber) + 1
  pendingSceneNumber = next
  const heading = `\n场${next} 内景 地点 夜\n人物：\n\n`
  emit('insert', heading)
}
</script>

<style scoped>
.script-scene-panel {
  display: flex;
  width: 316px;
  min-width: 316px;
  flex-direction: column;
  overflow-x: hidden;
  overflow-y: auto;
  border-left: 1px solid var(--ink-line);
  background: var(--ink-panel-sub);
  color: var(--ink-text);
}
.script-scene-panel.is-collapsed { width: 44px; min-width: 44px; overflow: hidden; }
.script-panel-head {
  position: sticky;
  top: 0;
  z-index: 1;
  display: flex;
  flex: 0 0 auto;
  align-items: center;
  gap: var(--ink-sp-2);
  padding: var(--ink-sp-2) var(--ink-sp-3);
  border-bottom: 1px solid var(--ink-line);
  background: var(--ink-panel-raised);
}
.script-panel-title { min-width: 0; flex: 1; display: flex; flex-direction: column; gap: 2px; }
.script-panel-title strong { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: var(--ink-fs-sm); }
.script-panel-unit { color: var(--ink-text-sub); font-size: var(--ink-fs-xs); letter-spacing: 0.08em; }
.script-mode-switch { display: flex; flex: 0 0 auto; padding: 2px; border: 1px solid var(--ink-line); border-radius: var(--ink-radius-sm); background: var(--ink-bg-sub); }
.script-mode-btn { min-width: 34px; height: 22px; padding: 0 5px; border: 0; border-radius: calc(var(--ink-radius-sm) - 2px); background: transparent; color: var(--ink-text-sub); cursor: pointer; font-size: var(--ink-fs-micro); }
.script-mode-btn.active { background: var(--ink-panel-raised); color: var(--ink-accent); font-weight: 700; }
.script-panel-action {
  padding: 2px 7px;
  border: 1px solid var(--ink-accent-line);
  border-radius: var(--ink-radius-sm);
  background: var(--ink-panel-raised);
  color: var(--ink-accent);
  cursor: pointer;
  font-size: var(--ink-fs-xs);
  white-space: nowrap;
}
.script-panel-action:hover { background: var(--ink-accent-soft, color-mix(in srgb, var(--ink-accent) 10%, transparent)); }
.script-icon-btn {
  display: grid; width: 24px; height: 24px; place-items: center;
  border: 1px solid var(--ink-line); border-radius: var(--ink-radius-sm);
  background: transparent; color: var(--ink-text-sub); cursor: pointer; font-size: 16px; line-height: 1;
}
.script-icon-btn:hover { color: var(--ink-text); background: var(--ink-panel-sub); }
.script-stats { display: flex; flex: 0 0 auto; flex-wrap: wrap; gap: var(--ink-sp-1); padding: var(--ink-sp-2) var(--ink-sp-3) 0; }
.script-stat {
  padding: 2px 7px; border: 1px solid var(--ink-line); border-radius: 999px;
  background: var(--ink-panel-raised); color: var(--ink-text-sub); font-size: var(--ink-fs-xs);
}
.script-range-row { display: flex; flex: 0 0 auto; flex-wrap: wrap; gap: 4px; padding: var(--ink-sp-2) var(--ink-sp-3) 0; }
.script-range-chip { padding: 2px 6px; border-radius: 999px; font-size: var(--ink-fs-xs); border: 1px solid var(--ink-line); }
.script-range-chip.is-ok { color: var(--ink-success); border-color: color-mix(in srgb, var(--ink-success) 40%, var(--ink-line)); }
.script-range-chip.is-bad { color: var(--ink-error); border-color: color-mix(in srgb, var(--ink-error) 40%, var(--ink-line)); }
.script-range-chip.is-neutral { color: var(--ink-text-sub); }
.script-actions { display: flex; flex: 0 0 auto; flex-wrap: wrap; gap: 4px; padding: var(--ink-sp-2) var(--ink-sp-3); border-bottom: 1px solid var(--ink-line); }
.script-chip {
  padding: 3px 8px; border: 1px solid var(--ink-line); border-radius: var(--ink-radius-sm);
  background: var(--ink-panel-raised); color: var(--ink-text-sub); cursor: pointer; font-size: var(--ink-fs-xs);
}
.script-chip:hover:not(:disabled) { color: var(--ink-accent); border-color: var(--ink-accent-line); }
.script-chip:disabled { opacity: 0.45; cursor: not-allowed; }
.script-chip.primary { color: var(--ink-accent); border-color: var(--ink-accent-line); font-weight: 700; }
.script-panel-section { display: flex; min-height: 0; flex-direction: column; border-bottom: 1px solid var(--ink-line); }
.script-section-head {
  display: flex; align-items: center; justify-content: space-between;
  padding: var(--ink-sp-2) var(--ink-sp-3) 4px; color: var(--ink-text-sub); font-size: var(--ink-fs-xs); font-weight: 700; letter-spacing: 0.06em;
}
.script-section-count { color: var(--ink-text-sub); font-weight: 400; }
.script-episode-list { margin: 0; padding: 0 6px 6px; list-style: none; }
.script-episode-item {
  display: flex; width: 100%; gap: 8px; align-items: center; padding: 4px 7px;
  border: 1px solid transparent; border-radius: var(--ink-radius-sm);
  background: transparent; color: var(--ink-text); cursor: pointer; text-align: left;
}
.script-episode-item:hover { background: var(--ink-panel-raised); }
.script-episode-item.active { border-color: var(--ink-accent-line); background: var(--ink-accent-soft, color-mix(in srgb, var(--ink-accent) 10%, transparent)); }
.script-episode-title { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: var(--ink-fs-sm); }
.script-scene-list { margin: 0; padding: 0 6px 6px; list-style: none; }
.script-scene-item {
  display: flex; width: 100%; gap: 8px; align-items: flex-start; padding: 6px 7px;
  border: 1px solid transparent; border-radius: var(--ink-radius-sm);
  background: transparent; color: var(--ink-text); cursor: pointer; text-align: left;
}
.script-scene-item:hover { background: var(--ink-panel-raised); }
.script-scene-item.active { border-color: var(--ink-accent-line); background: var(--ink-accent-soft, color-mix(in srgb, var(--ink-accent) 10%, transparent)); }
.script-scene-no {
  display: grid; width: 22px; height: 22px; flex: 0 0 22px; place-items: center;
  border-radius: 6px; background: var(--ink-panel-raised); color: var(--ink-accent); font-size: var(--ink-fs-xs); font-weight: 700;
}
.script-scene-main { display: flex; min-width: 0; flex: 1; flex-direction: column; gap: 2px; }
.script-scene-heading { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: var(--ink-fs-sm); }
.script-scene-meta { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--ink-text-sub); font-size: var(--ink-fs-xs); }
.script-scene-meta.is-bad { color: var(--ink-error); }
.script-panel-empty { padding: var(--ink-sp-3); color: var(--ink-text-sub); font-size: var(--ink-fs-sm); }
.script-panel-empty p { margin: 0 0 var(--ink-sp-2); }
.script-issue-list, .script-source-list { margin: 0; padding: 0 6px 6px; list-style: none; }
.script-issue-item {
  display: flex; width: 100%; gap: 6px; align-items: flex-start; padding: 4px 6px;
  border: 0; border-radius: var(--ink-radius-sm); background: transparent; cursor: pointer; text-align: left; font-size: var(--ink-fs-xs);
}
.script-issue-item:hover { background: var(--ink-panel-raised); }
.script-issue-item.is-error { color: var(--ink-error); }
.script-issue-item.is-warning { color: var(--ink-warning); }
.script-issue-line { flex: 0 0 auto; opacity: 0.75; font-variant-numeric: tabular-nums; }
.script-issue-text { min-width: 0; }
.script-issue-more { margin: 0; padding: 0 var(--ink-sp-3) var(--ink-sp-2); color: var(--ink-text-sub); font-size: var(--ink-fs-xs); }
.script-source-list li { display: flex; gap: 6px; justify-content: space-between; padding: 3px 7px; font-size: var(--ink-fs-xs); }
.script-source-path { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.script-source-hash { flex: 0 0 auto; color: var(--ink-text-sub); font-family: var(--ink-font-mono); }
.script-lineage-state {
  flex: 0 0 auto;
  padding: 0 5px;
  border-radius: 999px;
  font-size: var(--ink-fs-micro);
  white-space: nowrap;
}
.script-lineage-state.is-in-sync { color: var(--ink-success); background: var(--ink-surface-success); }
.script-lineage-state.is-stale { color: var(--ink-warning); background: var(--ink-surface-warning); }
.script-lineage-state.is-missing { color: var(--ink-error); background: var(--ink-surface-error); }
.script-lineage-state.is-unknown { color: var(--ink-text-sub); background: var(--ink-panel-raised); }
</style>
