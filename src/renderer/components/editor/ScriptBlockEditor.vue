<template>
  <section ref="rootRef" class="script-block-editor" data-testid="script-block-editor" :aria-label="`剧本结构编辑 - ${displayTitle}`">
    <header class="sbe-toolbar">
      <div class="sbe-title-row">
        <select v-model="model.header.unitKind" class="sbe-unit-select" :disabled="locked" aria-label="单元类型" @change="emitChange">
          <option value="">无单元头</option>
          <option value="集">集</option>
          <option value="幕">幕</option>
          <option value="片">片</option>
          <option value="场">场</option>
          <option value="单元">单元</option>
        </select>
        <input
          v-model="model.header.title"
          class="sbe-title-input"
          :disabled="locked"
          placeholder="剧本标题，如：第1集 夜雨"
          aria-label="剧本标题"
          data-script-field="header-title"
          @input="emitChange"
          @keydown="onHeaderKeydown"
        />
      </div>
      <div class="sbe-stats" aria-label="剧本统计">
        <span>{{ doc.stats.scenes }} 场</span>
        <span>{{ doc.stats.words }} 字</span>
        <span :title="`按每分钟 ${wordsPerMinute} 字估算`">约 {{ formatScriptDuration(doc.stats.estimatedSeconds) }}</span>
        <span class="sbe-range" :class="rangeClass(rangeCheck.words)">字数 {{ rangeText(rangeCheck.words) }}</span>
        <span class="sbe-range" :class="rangeClass(rangeCheck.seconds)">时长 {{ rangeText(rangeCheck.seconds) }}</span>
        <span class="sbe-range" :class="rangeClass(rangeCheck.scenes)">场数 {{ rangeText(rangeCheck.scenes) }}</span>
        <span class="sbe-range" :class="rangeCheck.sceneSeconds.ok ? 'is-ok' : 'is-bad'">单场 {{ sceneSecondsRangeText }}</span>
        <span v-if="doc.issues.length > 0" class="sbe-issue-chip" :class="{ 'has-error': errorCount > 0 }">{{ errorCount > 0 ? `${errorCount} 个格式错误` : `${doc.issues.length} 条提示` }}</span>
      </div>
      <div class="sbe-actions">
        <div class="sbe-mode-switch" role="group" aria-label="剧本编辑模式">
          <button type="button" class="sbe-mode-btn active" aria-pressed="true" title="场景卡片与块编辑">结构</button>
          <button type="button" class="sbe-mode-btn" aria-pressed="false" title="纯文本源码编辑（实时结构校验）" @click="emit('update:mode', 'source')">源码</button>
        </div>
        <button type="button" class="sbe-btn" :disabled="locked" title="按当前顺序重排场号" @click="renumberScenes">重排场号</button>
        <button type="button" class="sbe-btn" :disabled="locked" @click="addScene(model.scenes.length)">+ 场次</button>
        <button type="button" class="sbe-btn primary" :disabled="locked || saveState === 'saving'" @click="saveActive">{{ saveState === 'saving' ? '保存中…' : saveState === 'dirty' ? '保存' : '已保存' }}</button>
      </div>
    </header>

    <div class="sbe-meta-row">
      <span v-for="(source, sourceIndex) in doc.header.sources" :key="`${sourceIndex}-${source.path}-${source.hash}`" class="sbe-source-chip" :title="source.path">
        改编自 {{ source.path }}
      </span>
      <span v-for="(target, targetIndex) in doc.header.novelized" :key="`${targetIndex}-${target.path}-${target.hash}`" class="sbe-source-chip is-target" :title="target.path">
        已小说化 {{ target.path }}
      </span>
      <div v-for="index in model.header.hooks.length" :key="`hook-${index}`" class="sbe-hook-field">
        <span>钩子</span>
        <input v-model="model.header.hooks[index - 1]" :disabled="locked" aria-label="本集钩子" @input="emitChange" />
        <button type="button" class="sbe-icon-btn" :disabled="locked" aria-label="删除钩子" @click="removeHook(index - 1)">×</button>
      </div>
      <button type="button" class="sbe-chip" :disabled="locked" @click="addHook">+ 钩子</button>
    </div>

    <div class="sbe-scroll" @dragover.prevent @drop="dropOnCanvas">
      <article
        v-for="(scene, sceneIndex) in model.scenes"
        :key="keyOf(scene)"
        class="sbe-scene"
        :class="{ 'is-drag-over': dragOver === `scene-${sceneIndex}` }"
        @dragover.prevent="dragOver = `scene-${sceneIndex}`"
        @dragleave="dragOver = null"
        @drop.stop.prevent="dropScene(sceneIndex)"
        @focusin="emit('focus-scene', sceneIndex)"
      >
        <header class="sbe-scene-head">
          <button
            type="button"
            class="sbe-drag"
            :disabled="locked"
            :draggable="!locked"
            title="拖拽调整场次顺序"
            aria-label="拖拽调整场次顺序"
            @dragstart="startSceneDrag(sceneIndex, $event)"
            @dragend="clearDrag"
          >⠿</button>
          <span class="sbe-scene-no">场</span>
          <input
            v-model.number="scene.number"
            class="sbe-scene-number"
            type="number"
            min="0"
            :disabled="locked"
            aria-label="场号"
            @change="onSceneNumberChange(scene, $event)"
          />
          <input
            v-model="scene.heading.modifier"
            class="sbe-modifier"
            :disabled="locked"
            placeholder="修饰（闪回/梦境）"
            aria-label="场次修饰"
            :data-script-field="`s-${sceneIndex}-modifier`"
            @input="emitChange"
          />
          <select v-model="scene.heading.interior" class="sbe-interior" :disabled="locked" aria-label="内外景" @change="emitChange">
            <option value="">未指定</option>
            <option value="内景">内景</option>
            <option value="外景">外景</option>
            <option value="内外景">内外景</option>
          </select>
          <input
            v-model="scene.heading.location"
            class="sbe-location"
            :disabled="locked"
            placeholder="地点"
            aria-label="地点"
            :data-script-field="`s-${sceneIndex}-location`"
            @input="emitChange"
            @keydown="onSceneFieldKeydown($event, sceneIndex, 'location')"
          />
          <input
            v-model="scene.heading.time"
            class="sbe-time"
            :disabled="locked"
            placeholder="时间"
            aria-label="时间"
            :data-script-field="`s-${sceneIndex}-time`"
            @input="emitChange"
            @keydown="onSceneFieldKeydown($event, sceneIndex, 'time')"
          />
          <span class="sbe-scene-meta">{{ sceneWords(sceneIndex) }} 字 · 约 {{ sceneSecondsOf(sceneIndex) }} 秒</span>
          <button type="button" class="sbe-icon-btn" :disabled="locked" :aria-label="collapsed.has(scene) ? '展开本场' : '收起本场'" :title="collapsed.has(scene) ? '展开本场' : '收起本场'" @click="toggleScene(scene)">
            {{ collapsed.has(scene) ? '▸' : '▾' }}
          </button>
          <button type="button" class="sbe-icon-btn" :disabled="locked" title="上移本场" aria-label="上移本场" @click="moveScene(sceneIndex, -1)">↑</button>
          <button type="button" class="sbe-icon-btn" :disabled="locked" title="下移本场" aria-label="下移本场" @click="moveScene(sceneIndex, 1)">↓</button>
          <n-popconfirm @positive-click="removeScene(sceneIndex)">
            <template #trigger>
              <button type="button" class="sbe-icon-btn danger" :disabled="locked" title="删除本场" aria-label="删除本场">×</button>
            </template>
            删除本场？场景内容会从当前文件移除，可从版本历史恢复。
          </n-popconfirm>
        </header>

        <div v-if="!collapsed.has(scene)" class="sbe-scene-body">
          <label class="sbe-cast-row">
            <span>人物</span>
            <input :value="castDraftOf(scene)" :disabled="locked" placeholder="本场人物，用、分隔" aria-label="本场人物" @input="updateCast(scene, $event)" />
          </label>

          <div class="sbe-blocks">
            <div
              v-for="(block, blockIndex) in scene.blocks"
              :key="keyOf(block)"
              class="sbe-block"
              :class="{ 'is-drag-over': dragOver === `block-${sceneIndex}-${blockIndex}` }"
              @dragover.prevent.stop="dragOver = `block-${sceneIndex}-${blockIndex}`"
              @dragleave.stop="dragOver = null"
              @drop.stop.prevent="dropBlock(sceneIndex, blockIndex)"
            >
              <button
                type="button"
                class="sbe-drag"
                :disabled="locked"
                :draggable="!locked"
                title="拖拽调整块顺序"
                aria-label="拖拽调整块顺序"
                @dragstart="startBlockDrag(sceneIndex, blockIndex, $event)"
                @dragend="clearDrag"
              >⠿</button>
              <select v-model="block.type" class="sbe-block-type" :disabled="locked" aria-label="块类型" @change="onBlockTypeChange(block)">
                <option value="action">动作</option>
                <option value="dialogue">对白</option>
                <option value="narration">旁白/画外音</option>
                <option value="parenthetical">提示</option>
                <option value="subtitle">字幕</option>
                <option value="sfx">音效</option>
                <option value="music">音乐</option>
                <option value="shot">镜头</option>
                <option value="art">美术</option>
                <option value="styling">造型</option>
                <option value="prop">道具</option>
                <option value="vfx">特效</option>
                <option value="transition">转场</option>
                <option value="note">备注</option>
              </select>

              <div v-if="block.type === 'dialogue'" class="sbe-dialogue-fields">
                <input
                  v-model="block.character"
                  class="sbe-character"
                  :disabled="locked"
                  placeholder="角色"
                  aria-label="对白角色"
                  :data-script-field="`b-${sceneIndex}-${blockIndex}-character`"
                  @input="emitChange"
                  @keydown="onBlockFieldKeydown($event, sceneIndex, blockIndex, 'character')"
                />
                <input
                  v-model="block.parenthetical"
                  class="sbe-parenthetical"
                  :disabled="locked"
                  placeholder="（提示/画外音）"
                  aria-label="表演提示"
                  :data-script-field="`b-${sceneIndex}-${blockIndex}-parenthetical`"
                  @input="emitChange"
                  @keydown="onBlockFieldKeydown($event, sceneIndex, blockIndex, 'parenthetical')"
                />
                <textarea
                  v-model="block.text"
                  class="sbe-block-text"
                  rows="1"
                  :disabled="locked"
                  placeholder="台词"
                  aria-label="台词"
                  :data-script-field="`b-${sceneIndex}-${blockIndex}-text`"
                  @input="emitChange"
                  @keydown="onBlockFieldKeydown($event, sceneIndex, blockIndex, 'text')"
                />
              </div>
              <textarea
                v-else
                v-model="block.text"
                class="sbe-block-text"
                rows="1"
                :disabled="locked"
                :placeholder="placeholderOf(block.type)"
                :aria-label="placeholderOf(block.type)"
                :data-script-field="`b-${sceneIndex}-${blockIndex}-text`"
                @input="emitChange"
                @keydown="onBlockFieldKeydown($event, sceneIndex, blockIndex, 'text')"
              />

              <div class="sbe-block-actions">
                <button type="button" class="sbe-icon-btn" :disabled="locked" title="上移" aria-label="上移块" @click="moveBlock(sceneIndex, blockIndex, -1)">↑</button>
                <button type="button" class="sbe-icon-btn" :disabled="locked" title="下移" aria-label="下移块" @click="moveBlock(sceneIndex, blockIndex, 1)">↓</button>
                <button type="button" class="sbe-icon-btn" :disabled="locked" title="复制块" aria-label="复制块" @click="duplicateBlock(sceneIndex, blockIndex)">⧉</button>
                <n-popconfirm @positive-click="removeBlock(sceneIndex, blockIndex)">
                  <template #trigger>
                    <button type="button" class="sbe-icon-btn danger" :disabled="locked" title="删除块" aria-label="删除块">×</button>
                  </template>
                  删除该内容块？删除后可从版本历史恢复。
                </n-popconfirm>
              </div>
            </div>
          </div>

          <footer class="sbe-scene-actions">
            <button type="button" class="sbe-chip" :disabled="locked" @click="addBlock(sceneIndex, 'action')">+ 动作</button>
            <button type="button" class="sbe-chip" :disabled="locked" @click="addBlock(sceneIndex, 'dialogue')">+ 对白</button>
            <button type="button" class="sbe-chip" :disabled="locked" @click="addBlock(sceneIndex, 'narration')">+ 旁白</button>
            <button type="button" class="sbe-chip" :disabled="locked" @click="addBlock(sceneIndex, 'parenthetical')">+ 提示</button>
            <button type="button" class="sbe-chip" :disabled="locked" @click="addBlock(sceneIndex, 'subtitle')">+ 字幕</button>
            <button type="button" class="sbe-chip" :disabled="locked" @click="addBlock(sceneIndex, 'sfx')">+ 音效</button>
            <button type="button" class="sbe-chip" :disabled="locked" @click="addBlock(sceneIndex, 'music')">+ 音乐</button>
            <button type="button" class="sbe-chip" :disabled="locked" @click="addBlock(sceneIndex, 'shot')">+ 镜头</button>
            <button type="button" class="sbe-chip" :disabled="locked" @click="addBlock(sceneIndex, 'art')">+ 美术</button>
            <button type="button" class="sbe-chip" :disabled="locked" @click="addBlock(sceneIndex, 'styling')">+ 造型</button>
            <button type="button" class="sbe-chip" :disabled="locked" @click="addBlock(sceneIndex, 'prop')">+ 道具</button>
            <button type="button" class="sbe-chip" :disabled="locked" @click="addBlock(sceneIndex, 'vfx')">+ 特效</button>
            <button type="button" class="sbe-chip" :disabled="locked" @click="addBlock(sceneIndex, 'transition')">+ 转场</button>
            <button type="button" class="sbe-chip" :disabled="locked" @click="addBlock(sceneIndex, 'note')">+ 备注</button>
            <span class="sbe-scene-actions-spacer" />
            <button type="button" class="sbe-chip" :disabled="locked" @click="duplicateScene(sceneIndex)">复制本场</button>
            <button type="button" class="sbe-chip" :disabled="locked" @click="addScene(sceneIndex + 1)">+ 下一场</button>
          </footer>
        </div>
      </article>

      <button type="button" class="sbe-add-scene" :disabled="locked" @click="addScene(model.scenes.length)">+ 添加场次</button>
    </div>
  </section>
</template>

<script setup lang="ts">
import { computed, nextTick, onMounted, reactive, ref, watch } from 'vue'
import { C } from '@shared/app-config'
import {
  checkScriptRanges,
  effectiveScriptRanges,
  formatScriptDuration,
  parseScript,
  serializeScript,
  type ScriptBlock,
  type ScriptDocument,
  type ScriptRangeCheckItem,
  type ScriptScene,
} from '@shared/script-format'
import type { ProjectWritingParamsPayload } from '@shared/project-writing-params'
import { isImeComposing } from '../../utils/ime'

type SaveState = 'clean' | 'dirty' | 'saving' | 'saved'

const props = defineProps<{
  content: string
  path: string
  locked?: boolean
  saveState?: SaveState
  writingParamsRevision?: number
}>()

const emit = defineEmits<{
  change: [content: string]
  save: []
  'focus-scene': [index: number]
  'update:mode': [mode: 'source' | 'structure']
}>()

const rootRef = ref<HTMLElement | null>(null)
const collapsed = reactive(new Set<ScriptScene>())
/** 人物输入的原始文本：用户键入分隔符时不能立刻按 cast 数组回写，否则「、」被吞掉 */
const castDrafts = reactive(new Map<ScriptScene, string>())
const dragOver = ref<string | null>(null)
const dragState = ref<{ kind: 'scene'; index: number } | { kind: 'block'; scene: number; block: number } | null>(null)
/** 稳定对象键：拖拽/插入时复用 DOM，避免 index-key 让输入焦点与光标错位 */
const objectKeys = new WeakMap<object, number>()
let objectKeySeed = 0
function keyOf(value: object): number {
  let key = objectKeys.get(value)
  if (key === undefined) {
    key = ++objectKeySeed
    objectKeys.set(value, key)
  }
  return key
}
const lastEmitted = ref<string | null>(null)
const ranges = ref(effectiveScriptRanges())
const wordsPerMinute = C().writing.screenplay.wordsPerMinute

const fileName = computed(() => props.path.slice(props.path.lastIndexOf('/') + 1))
const model = ref<ScriptDocument>(parseScript(props.content, { fileName: fileName.value }))
const serialized = computed(() => serializeScript(model.value))
const doc = computed(() => parseScript(serialized.value, { fileName: fileName.value }))
const displayTitle = computed(() => model.value.header.title || fileName.value)
const errorCount = computed(() => doc.value.issues.filter(item => item.severity === 'error').length)
const rangeCheck = computed(() => checkScriptRanges(doc.value.stats, ranges.value))
const sceneSecondsRangeText = computed(() => {
  const check = rangeCheck.value.sceneSeconds
  if (check.min === null || check.max === null) return `${check.longest} 秒`
  return `${check.longest}/${check.min}–${check.max} 秒`
})
function sceneSecondsOf(index: number): number {
  return doc.value.scenes[index]?.estimatedSeconds ?? 0
}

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

watch(() => props.content, content => {
  if (content === lastEmitted.value) return
  model.value = parseScript(content, { fileName: fileName.value })
  collapsed.clear()
  castDrafts.clear()
  lastEmitted.value = null
})

watch(() => props.path, () => {
  model.value = parseScript(props.content, { fileName: fileName.value })
  collapsed.clear()
  castDrafts.clear()
  lastEmitted.value = null
})

function emitChange(): void {
  const text = serializeScript(model.value)
  if (text === lastEmitted.value) return
  lastEmitted.value = text
  emit('change', text)
}

function saveActive(): void {
  emitChange()
  emit('save')
}

function addHook(): void {
  model.value.header.hooks.push('')
  emitChange()
  void nextTick(() => {
    const inputs = rootRef.value?.querySelectorAll<HTMLInputElement>('[aria-label="本集钩子"]')
    inputs?.[inputs.length - 1]?.focus()
  })
}

function removeHook(index: number): void {
  model.value.header.hooks.splice(index, 1)
  emitChange()
}

function onSceneNumberChange(scene: ScriptScene, event: Event): void {
  const input = event.target as HTMLInputElement | null
  const value = Math.max(0, Math.trunc(Number(input?.value) || 0))
  scene.number = value
  if (input) input.value = String(value)
  emitChange()
}

function makeScene(number: number): ScriptScene {
  return {
    number,
    heading: { modifier: '', interior: '内景', location: '', time: '夜', raw: '' },
    cast: [],
    blocks: [{ type: 'action', text: '', line: 0 }],
    startLine: 0,
    endLine: 0,
    words: 0,
    estimatedSeconds: 0,
  }
}

function nextSceneNumber(): number {
  return model.value.scenes.reduce((max, scene) => Math.max(max, scene.number), 0) + 1
}

function addScene(index: number): void {
  model.value.scenes.splice(index, 0, makeScene(nextSceneNumber()))
  emitChange()
  void nextTick(() => {
    const inputs = rootRef.value?.querySelectorAll<HTMLInputElement>('[aria-label="地点"]')
    inputs?.[Math.min(index, (inputs?.length ?? 1) - 1)]?.focus()
  })
}

function removeScene(index: number): void {
  const [removed] = model.value.scenes.splice(index, 1)
  if (removed) {
    castDrafts.delete(removed)
    collapsed.delete(removed)
  }
  emitChange()
}

function duplicateScene(index: number): void {
  const source = model.value.scenes[index]
  if (!source) return
  const copy: ScriptScene = JSON.parse(JSON.stringify(source)) as ScriptScene
  copy.number = nextSceneNumber()
  model.value.scenes.splice(index + 1, 0, copy)
  emitChange()
}

function moveScene(index: number, direction: -1 | 1): void {
  const target = index + direction
  if (target < 0 || target >= model.value.scenes.length) return
  const [scene] = model.value.scenes.splice(index, 1)
  model.value.scenes.splice(target, 0, scene)
  emitChange()
}

function renumberScenes(): void {
  model.value.scenes.forEach((scene, index) => { scene.number = index + 1 })
  emitChange()
}

function toggleScene(scene: ScriptScene): void {
  if (collapsed.has(scene)) collapsed.delete(scene)
  else collapsed.add(scene)
}

function castDraftOf(scene: ScriptScene): string {
  return castDrafts.get(scene) ?? scene.cast.join('、')
}

function updateCast(scene: ScriptScene, event: Event): void {
  const value = (event.target as HTMLInputElement).value
  castDrafts.set(scene, value)
  scene.cast = [...new Set(value.split(/[、，,；;/]+/).map(name => name.trim()).filter(name => name !== ''))]
  emitChange()
}

function placeholderOf(type: ScriptBlock['type']): string {
  if (type === 'transition') return '转场，如：外景 街道 夜'
  if (type === 'note') return '备注（不会出现在剧本正文）'
  if (type === 'parenthetical') return '表演提示，如：（停顿）'
  if (type === 'narration') return '旁白/画外音，如：三年前，他还住在这条街'
  if (type === 'subtitle') return '字幕/屏幕文字，如：三年后'
  if (type === 'sfx') return '音效，如：雷声、门轴轻响'
  if (type === 'music') return '音乐，如：低沉钢琴渐入'
  if (type === 'shot') return '镜头/景别，如：特写 掌心断木屑'
  if (type === 'art') return '美术/场景/灯光，如：残破石台，晨雾，冷灰天光'
  if (type === 'styling') return '造型/声线，如：少年，灰布短打，左肩渗血，声线清哑'
  if (type === 'prop') return '道具，如：断裂黑铁剑，剑身蛛纹，握在右手'
  if (type === 'vfx') return '特效，如：剑纹亮起，金光沿手臂游走'
  return '动作/画面'
}

function addBlock(sceneIndex: number, type: ScriptBlock['type']): void {
  const scene = model.value.scenes[sceneIndex]
  if (!scene) return
  const block: ScriptBlock = {
    type,
    text: '',
    ...(type === 'dialogue' ? { character: '' } : {}),
    line: 0,
  }
  scene.blocks.push(block)
  emitChange()
  const newIndex = scene.blocks.length - 1
  void nextTick(() => focusBlockField(sceneIndex, newIndex, type === 'dialogue' ? 'character' : 'text'))
}

function removeBlock(sceneIndex: number, blockIndex: number): void {
  model.value.scenes[sceneIndex]?.blocks.splice(blockIndex, 1)
  emitChange()
}

function duplicateBlock(sceneIndex: number, blockIndex: number): void {
  const block = model.value.scenes[sceneIndex]?.blocks[blockIndex]
  if (!block) return
  model.value.scenes[sceneIndex].blocks.splice(blockIndex + 1, 0, { ...block })
  emitChange()
}

function moveBlock(sceneIndex: number, blockIndex: number, direction: -1 | 1): void {
  const blocks = model.value.scenes[sceneIndex]?.blocks
  if (!blocks) return
  const target = blockIndex + direction
  if (target < 0 || target >= blocks.length) return
  const [block] = blocks.splice(blockIndex, 1)
  blocks.splice(target, 0, block)
  emitChange()
}

function onBlockTypeChange(block: ScriptBlock): void {
  // 切换块类型时回到该类型标准标签；解析出的别名标签（画外音/灯光等）只在原类型下保留
  block.label = undefined
  if (block.type === 'dialogue' && block.character === undefined) block.character = ''
  emitChange()
}

/** 场次字数统一取序列化后的共享解析统计，避免卡片与侧栏/状态栏各算一套口径 */
function sceneWords(sceneIndex: number): number {
  return doc.value.scenes[sceneIndex]?.words ?? 0
}

function rangeClass(item: ScriptRangeCheckItem): string {
  if (item.min === null && item.max === null) return 'is-neutral'
  return item.ok ? 'is-ok' : 'is-bad'
}

function rangeText(item: ScriptRangeCheckItem): string {
  if (item.min === null && item.max === null) return String(item.actual)
  return `${item.actual}/${item.min}–${item.max}`
}

function fieldKey(sceneIndex: number, blockIndex: number, field: string): string {
  return blockIndex < 0 ? `s-${sceneIndex}-${field}` : `b-${sceneIndex}-${blockIndex}-${field}`
}

function focusField(key: string): void {
  const target = rootRef.value?.querySelector<HTMLElement>(`[data-script-field="${key}"]`)
  target?.focus()
  if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) target.select()
}

function focusBlockField(sceneIndex: number, blockIndex: number, field: string): void {
  focusField(fieldKey(sceneIndex, blockIndex, field))
}

function moveFocus(event: KeyboardEvent): void {
  const fields = Array.from(rootRef.value?.querySelectorAll<HTMLElement>('[data-script-field]') ?? [])
  const index = fields.indexOf(event.target as HTMLElement)
  if (index < 0) return
  const next = fields[index + (event.shiftKey ? -1 : 1)]
  if (!next) return
  event.preventDefault()
  next.focus()
  if (next instanceof HTMLInputElement || next instanceof HTMLTextAreaElement) next.select()
}

function onHeaderKeydown(event: KeyboardEvent): void {
  if (isImeComposing(event)) return
  if (event.key !== 'Enter' && event.key !== 'Tab') return
  if (event.key === 'Tab') {
    moveFocus(event)
    return
  }
  event.preventDefault()
  const firstScene = model.value.scenes[0]
  if (firstScene) focusField(fieldKey(0, -1, 'location'))
}

function onSceneFieldKeydown(event: KeyboardEvent, sceneIndex: number, field: 'location' | 'time'): void {
  if (isImeComposing(event)) return
  if (event.key === 'Tab') {
    moveFocus(event)
    return
  }
  if (event.key !== 'Enter') return
  event.preventDefault()
  const scene = model.value.scenes[sceneIndex]
  if (!scene) return
  if (field === 'location') {
    focusField(fieldKey(sceneIndex, -1, 'time'))
    return
  }
  if (scene.blocks.length === 0) {
    addBlock(sceneIndex, 'action')
    return
  }
  focusBlockField(sceneIndex, 0, scene.blocks[0].type === 'dialogue' ? 'character' : 'text')
}

function onBlockFieldKeydown(event: KeyboardEvent, sceneIndex: number, blockIndex: number, field: 'character' | 'parenthetical' | 'text'): void {
  if (isImeComposing(event)) return
  if (event.key === 'Tab') {
    moveFocus(event)
    return
  }
  if (event.key !== 'Enter') return
  // Shift+Enter 在多行 textarea 中保留原生换行（对白/动作长段落），不触发新块或跳字段
  if (event.shiftKey && event.target instanceof HTMLTextAreaElement) return
  event.preventDefault()
  const scene = model.value.scenes[sceneIndex]
  const block = scene?.blocks[blockIndex]
  if (!scene || !block) return
  if (field === 'character' || field === 'parenthetical') {
    focusBlockField(sceneIndex, blockIndex, 'text')
    return
  }
  if (block.type === 'dialogue') {
    scene.blocks.splice(blockIndex + 1, 0, { type: 'dialogue', text: '', character: '', line: 0 })
    emitChange()
    void nextTick(() => focusBlockField(sceneIndex, blockIndex + 1, 'character'))
    return
  }
  if (block.type === 'transition') {
    scene.blocks.splice(blockIndex + 1, 0, { type: 'action', text: '', line: 0 })
  } else {
    scene.blocks.splice(blockIndex + 1, 0, { type: block.type === 'parenthetical' ? 'action' : block.type, text: '', line: 0 })
  }
  emitChange()
  void nextTick(() => focusBlockField(sceneIndex, blockIndex + 1, 'text'))
}

function startSceneDrag(index: number, event: DragEvent): void {
  if (props.locked) return
  dragState.value = { kind: 'scene', index }
  if (event.dataTransfer) {
    event.dataTransfer.effectAllowed = 'move'
    event.dataTransfer.setData('text/plain', `scene:${index}`)
  }
}

function startBlockDrag(scene: number, block: number, event: DragEvent): void {
  if (props.locked) return
  dragState.value = { kind: 'block', scene, block }
  if (event.dataTransfer) {
    event.dataTransfer.effectAllowed = 'move'
    event.dataTransfer.setData('text/plain', `block:${scene}:${block}`)
  }
}

function clearDrag(): void {
  dragState.value = null
  dragOver.value = null
}

function dropScene(target: number): void {
  const state = dragState.value
  dragOver.value = null
  if (!state || state.kind !== 'scene' || state.index === target) return
  const [scene] = model.value.scenes.splice(state.index, 1)
  model.value.scenes.splice(target, 0, scene)
  dragState.value = null
  emitChange()
}

function dropBlock(targetScene: number, targetBlock: number): void {
  const state = dragState.value
  dragOver.value = null
  if (!state || state.kind !== 'block') return
  const sourceScene = model.value.scenes[state.scene]
  const targetSceneObj = model.value.scenes[targetScene]
  if (!sourceScene || !targetSceneObj) return
  if (state.scene === targetScene && state.block === targetBlock) {
    dragState.value = null
    return
  }
  const [block] = sourceScene.blocks.splice(state.block, 1)
  // 统一采用「放到目标块之后」语义：移除源块后目标下标不变（源在目标前时目标左移一位，
  // 恰好等于原 targetBlock），因此可把块拖到后续任意块之后直到末尾。
  targetSceneObj.blocks.splice(targetBlock, 0, block)
  dragState.value = null
  emitChange()
}

function dropOnCanvas(): void {
  dragOver.value = null
  dragState.value = null
}

/** 展开并滚动到场景卡片；focus 回调在 DOM 更新后执行 */
function revealScene(index: number, focus: (scene: ScriptScene, fresh: ScriptDocument) => void): void {
  const scene = model.value.scenes[index]
  if (!scene) return
  if (collapsed.has(scene)) collapsed.delete(scene)
  const fresh = parseScript(serializeScript(model.value), { fileName: fileName.value })
  void nextTick(() => {
    const card = rootRef.value?.querySelectorAll<HTMLElement>('.sbe-scene')[index]
    // jsdom 不实现 scrollIntoView：单测走无滚动分支，浏览器照常平滑定位
    if (typeof card?.scrollIntoView === 'function') card.scrollIntoView({ block: 'start', behavior: 'smooth' })
    focus(scene, fresh)
  })
}

/** 侧栏场次导航：定位指定场次的首个可编辑字段 */
function focusScene(index: number): void {
  revealScene(index, (scene) => {
    const first = scene.blocks[0]
    if (first) focusBlockField(index, 0, first.type === 'dialogue' ? 'character' : 'text')
    else focusField(fieldKey(index, -1, 'location'))
  })
}

/** 格式体检行号定位：结构模式没有源码行，按当前序列化文本的场次/块行号反查卡片字段 */
function focusLine(line: number): void {
  if (!Number.isFinite(line) || line < 1) return
  const fresh = parseScript(serializeScript(model.value), { fileName: fileName.value })
  const sceneIndex = fresh.scenes.findIndex(scene => line >= scene.startLine && line <= scene.endLine)
  if (sceneIndex < 0) {
    focusField('header-title')
    return
  }
  const targetScene = fresh.scenes[sceneIndex]
  const blockIndex = targetScene.blocks.findIndex(block => block.line === line)
  revealScene(sceneIndex, (scene) => {
    if (blockIndex >= 0 && scene.blocks[blockIndex]) {
      const block = scene.blocks[blockIndex]
      focusBlockField(sceneIndex, blockIndex, block.type === 'dialogue' ? 'character' : 'text')
      return
    }
    // 场次头/人物行/空行：定位到本场地点输入，用户可从场头继续改
    focusField(fieldKey(sceneIndex, -1, 'location'))
  })
}

defineExpose({
  focusScene,
  focusLine,
  appendScene(): void {
    if (props.locked) return
    addScene(model.value.scenes.length)
  },
})
</script>

<style scoped>
.script-block-editor { display: flex; min-width: 0; min-height: 0; flex: 1; flex-direction: column; background: var(--ink-panel-sub); color: var(--ink-text); }
.sbe-toolbar { display: flex; flex-wrap: wrap; align-items: center; gap: var(--ink-sp-2); padding: var(--ink-sp-2) var(--ink-sp-3); border-bottom: 1px solid var(--ink-line); background: var(--ink-panel-raised); }
.sbe-title-row { display: flex; min-width: 240px; flex: 1; align-items: center; gap: var(--ink-sp-2); }
.sbe-unit-select { width: 92px; height: 28px; border: 1px solid var(--ink-line); border-radius: var(--ink-radius-sm); background: var(--ink-bg); color: var(--ink-text); font-size: var(--ink-fs-sm); }
.sbe-title-input { min-width: 180px; flex: 1; height: 30px; border: 1px solid var(--ink-line); border-radius: var(--ink-radius-sm); background: var(--ink-bg); color: var(--ink-text); font-family: var(--ink-font-serif); font-size: var(--ink-fs-base); font-weight: 700; padding: 0 var(--ink-sp-2); }
.sbe-stats { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; color: var(--ink-text-sub); font-size: var(--ink-fs-xs); }
.sbe-range { padding: 1px 6px; border: 1px solid var(--ink-line); border-radius: 999px; }
.sbe-range.is-ok { color: var(--ink-success); border-color: color-mix(in srgb, var(--ink-success) 40%, var(--ink-line)); }
.sbe-range.is-bad { color: var(--ink-error); border-color: color-mix(in srgb, var(--ink-error) 40%, var(--ink-line)); }
.sbe-range.is-neutral { color: var(--ink-text-sub); }
.sbe-issue-chip { padding: 1px 7px; border: 1px solid var(--ink-warning); border-radius: 999px; color: var(--ink-warning); }
.sbe-issue-chip.has-error { border-color: var(--ink-error); color: var(--ink-error); }
.sbe-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
.sbe-mode-switch { display: flex; padding: 2px; border: 1px solid var(--ink-line); border-radius: var(--ink-radius-sm); background: var(--ink-bg-sub); }
.sbe-mode-btn { min-width: 34px; height: 22px; padding: 0 5px; border: 0; border-radius: calc(var(--ink-radius-sm) - 2px); background: transparent; color: var(--ink-text-sub); cursor: pointer; font-size: var(--ink-fs-micro); }
.sbe-mode-btn.active { background: var(--ink-panel-raised); color: var(--ink-accent); font-weight: 700; }
.sbe-mode-btn:hover:not(.active) { color: var(--ink-text); }
.sbe-btn, .sbe-chip { padding: 3px 8px; border: 1px solid var(--ink-line); border-radius: var(--ink-radius-sm); background: var(--ink-panel-raised); color: var(--ink-text-sub); cursor: pointer; font-size: var(--ink-fs-xs); }
.sbe-btn:hover:not(:disabled), .sbe-chip:hover:not(:disabled) { color: var(--ink-accent); border-color: var(--ink-accent-line); }
.sbe-btn.primary { color: var(--ink-accent); border-color: var(--ink-accent-line); font-weight: 700; }
.sbe-btn:disabled, .sbe-chip:disabled { opacity: 0.45; cursor: not-allowed; }
.sbe-meta-row { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; padding: var(--ink-sp-2) var(--ink-sp-3); border-bottom: 1px solid var(--ink-line); background: var(--ink-panel-sub); }
.sbe-source-chip { padding: 1px 7px; border: 1px solid var(--ink-line); border-radius: 999px; color: var(--ink-text-sub); font-size: var(--ink-fs-micro); }
.sbe-source-chip.is-target { color: var(--ink-cat-emerald); border-color: color-mix(in srgb, var(--ink-cat-emerald) 38%, var(--ink-line)); }
.sbe-hook-field { display: flex; align-items: center; gap: 4px; color: var(--ink-text-sub); font-size: var(--ink-fs-xs); }
.sbe-hook-field input { width: 180px; height: 24px; border: 1px solid var(--ink-line); border-radius: var(--ink-radius-sm); background: var(--ink-bg); color: var(--ink-text); font-size: var(--ink-fs-xs); padding: 0 5px; }
.sbe-scroll { min-height: 0; flex: 1; overflow: auto; padding: var(--ink-sp-3); }
.sbe-scene { margin: 0 0 var(--ink-sp-3); border: 1px solid var(--ink-line); border-radius: var(--ink-radius-lg); background: var(--ink-canvas-elevated); box-shadow: var(--ink-shadow-xs); overflow: hidden; }
.sbe-scene.is-drag-over { border-color: var(--ink-accent); box-shadow: 0 0 0 1px var(--ink-accent-line); }
.sbe-scene-head { display: flex; flex-wrap: wrap; align-items: center; gap: 5px; padding: var(--ink-sp-2); border-bottom: 1px solid var(--ink-line); background: var(--ink-panel-raised); }
.sbe-scene-no { color: var(--ink-text-sub); font-size: var(--ink-fs-xs); }
.sbe-scene-number { width: 52px; height: 26px; border: 1px solid var(--ink-line); border-radius: var(--ink-radius-sm); background: var(--ink-bg); color: var(--ink-accent); text-align: center; font-size: var(--ink-fs-sm); font-weight: 700; }
.sbe-modifier { width: 104px; height: 28px; border: 1px solid var(--ink-line); border-radius: var(--ink-radius-sm); background: var(--ink-bg); color: var(--ink-text-sub); font-size: var(--ink-fs-xs); padding: 0 6px; }
.sbe-interior { width: 76px; height: 28px; border: 1px solid var(--ink-line); border-radius: var(--ink-radius-sm); background: var(--ink-bg); color: var(--ink-text); font-size: var(--ink-fs-sm); }
.sbe-location { min-width: 140px; flex: 1; height: 28px; border: 1px solid var(--ink-line); border-radius: var(--ink-radius-sm); background: var(--ink-bg); color: var(--ink-text); font-size: var(--ink-fs-sm); padding: 0 7px; }
.sbe-time { width: 80px; height: 28px; border: 1px solid var(--ink-line); border-radius: var(--ink-radius-sm); background: var(--ink-bg); color: var(--ink-text); font-size: var(--ink-fs-sm); padding: 0 7px; }
.sbe-scene-meta { color: var(--ink-text-sub); font-size: var(--ink-fs-xs); }
.sbe-scene-body { padding: var(--ink-sp-2); }
.sbe-cast-row { display: flex; align-items: center; gap: 6px; margin: 0 0 var(--ink-sp-2); color: var(--ink-text-sub); font-size: var(--ink-fs-xs); }
.sbe-cast-row input { min-width: 180px; flex: 1; height: 26px; border: 1px solid var(--ink-line); border-radius: var(--ink-radius-sm); background: var(--ink-bg); color: var(--ink-text); font-size: var(--ink-fs-sm); padding: 0 7px; }
.sbe-blocks { display: flex; flex-direction: column; gap: 6px; }
.sbe-block { display: flex; align-items: flex-start; gap: 5px; padding: 4px; border: 1px solid transparent; border-radius: var(--ink-radius-sm); }
.sbe-block:hover { border-color: var(--ink-line); background: var(--ink-panel-sub); }
.sbe-block.is-drag-over { border-color: var(--ink-accent); }
.sbe-drag { width: 18px; height: 28px; border: 0; background: transparent; color: var(--ink-text-disabled); cursor: grab; font-size: 14px; line-height: 1; }
.sbe-drag:active { cursor: grabbing; }
.sbe-drag:disabled { cursor: not-allowed; opacity: 0.4; }
.sbe-block-type { width: 96px; height: 28px; border: 1px solid var(--ink-line); border-radius: var(--ink-radius-sm); background: var(--ink-bg); color: var(--ink-text-sub); font-size: var(--ink-fs-xs); }
.sbe-dialogue-fields { display: flex; min-width: 0; flex: 1; flex-wrap: wrap; gap: 5px; }
.sbe-character { width: 120px; height: 28px; border: 1px solid var(--ink-line); border-radius: var(--ink-radius-sm); background: var(--ink-bg); color: var(--ink-accent); font-size: var(--ink-fs-sm); font-weight: 700; padding: 0 7px; }
.sbe-parenthetical { width: 110px; height: 28px; border: 1px solid var(--ink-line); border-radius: var(--ink-radius-sm); background: var(--ink-bg); color: var(--ink-text-sub); font-size: var(--ink-fs-xs); padding: 0 7px; }
.sbe-block-text { min-width: 160px; flex: 1; min-height: 28px; border: 1px solid var(--ink-line); border-radius: var(--ink-radius-sm); background: var(--ink-bg); color: var(--ink-text); font-family: var(--ink-font-serif); font-size: var(--ink-fs-sm); line-height: 1.55; padding: 4px 7px; resize: vertical; }
.sbe-block-actions { display: flex; gap: 1px; }
.sbe-icon-btn { width: 22px; height: 24px; border: 1px solid transparent; border-radius: var(--ink-radius-sm); background: transparent; color: var(--ink-text-sub); cursor: pointer; font-size: 13px; line-height: 1; }
.sbe-icon-btn:hover:not(:disabled) { border-color: var(--ink-line); background: var(--ink-panel-raised); color: var(--ink-text); }
.sbe-icon-btn.danger:hover:not(:disabled) { color: var(--ink-error); border-color: var(--ink-error); }
.sbe-icon-btn:disabled { opacity: 0.4; cursor: not-allowed; }
.sbe-scene-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 5px; margin-top: var(--ink-sp-2); padding-top: var(--ink-sp-2); border-top: 1px dashed var(--ink-line); }
.sbe-scene-actions-spacer { flex: 1; }
.sbe-add-scene { width: 100%; padding: var(--ink-sp-3); border: 1px dashed var(--ink-line); border-radius: var(--ink-radius-lg); background: transparent; color: var(--ink-text-sub); cursor: pointer; font-size: var(--ink-fs-sm); }
.sbe-add-scene:hover:not(:disabled) { border-color: var(--ink-accent-line); color: var(--ink-accent); }
.sbe-add-scene:disabled { opacity: 0.45; cursor: not-allowed; }
@media (max-width: 900px) {
  .sbe-scene-head { align-items: stretch; }
  .sbe-location { flex-basis: 100%; }
  .sbe-title-row { flex-basis: 100%; }
}
</style>
