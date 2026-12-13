<template>
  <n-modal
    v-model:show="dialogVisible"
    preset="card"
    title="开启剧本创作"
    aria-label="开启剧本创作"
    class="ink-modal-fluid script-onboarding-modal"
    :mask-closable="false"
    :closable="!submitting"
    :close-on-esc="!submitting"
    :segmented="true"
  >
    <n-tabs v-model:value="tab" type="segment" animated>
      <n-tab-pane name="adapt" tab="从小说改编" :disabled="hasNovelTrack === false">
        <div class="script-form">
          <p class="script-form-hint">先出改编设定与分集大纲，人工确认后再逐集写剧本。剧本与小说共享世界观、角色与总纲，但不会改写原小说正文。</p>
          <n-form label-placement="top" :model="adapt">
            <div class="script-form-grid">
              <n-form-item label="目标形态">
                <n-select v-model:value="adapt.form" :options="formOptions" />
              </n-form-item>
              <n-form-item label="总集数">
                <n-input-number v-model:value="adapt.totalEpisodes" :min="1" :max="1000" :show-button="false" />
              </n-form-item>
            </div>
            <div class="script-form-grid is-three">
              <n-form-item label="单集时长（秒）">
                <n-input v-model:value="adapt.episodeSeconds" placeholder="60-120" />
              </n-form-item>
              <n-form-item label="单集字数">
                <n-input v-model:value="adapt.episodeWords" placeholder="300-600" />
              </n-form-item>
              <n-form-item label="单集场数">
                <n-input v-model:value="adapt.scenesPerEpisode" placeholder="3-6" />
              </n-form-item>
            </div>
            <n-form-item label="来源范围">
              <n-radio-group v-model:value="adapt.sourceScope">
                <n-radio value="all">全本正文</n-radio>
                <n-radio value="outline">仅总纲与章纲</n-radio>
                <n-radio value="chapters">指定章节</n-radio>
              </n-radio-group>
            </n-form-item>
            <n-form-item v-if="adapt.sourceScope === 'chapters'" label="来源章节（每行一个路径）">
              <n-input
                v-model:value="adapt.sourcesText"
                type="textarea"
                :autosize="{ minRows: 3, maxRows: 6 }"
                placeholder="正文/0001-开端.txt&#10;正文/0002-雨夜.txt"
              />
            </n-form-item>
            <n-form-item label="改编尺度">
              <n-radio-group v-model:value="adapt.scale">
                <n-radio value="faithful">忠实还原</n-radio>
                <n-radio value="moderate">适度重组</n-radio>
                <n-radio value="bold">大胆改编</n-radio>
              </n-radio-group>
            </n-form-item>
            <n-form-item label="必须保留">
              <n-input v-model:value="adapt.keep" type="textarea" :autosize="{ minRows: 2, maxRows: 4 }" placeholder="主线、核心人物、名场面、结局方向……" />
            </n-form-item>
            <n-form-item label="可删减 / 可合并">
              <n-input v-model:value="adapt.cut" type="textarea" :autosize="{ minRows: 2, maxRows: 4 }" placeholder="支线、次要角色、重复场景……留空由编剧按视听节奏判断，但需记录取舍。" />
            </n-form-item>
            <n-form-item label="受众与卖点">
              <n-input v-model:value="adapt.audience" placeholder="目标观众、爽点/虐点/悬念节奏、希望保留的气质" />
            </n-form-item>
            <n-form-item label="生成方式">
              <n-radio-group v-model:value="adapt.generation">
                <n-radio value="outline">先出分集大纲，停下等我确认</n-radio>
                <n-radio value="firstBatch">大纲后先写前 3–5 集剧本再停</n-radio>
              </n-radio-group>
            </n-form-item>
            <n-form-item label="补充说明">
              <n-input v-model:value="adapt.notes" type="textarea" :autosize="{ minRows: 2, maxRows: 4 }" placeholder="可选：不能改的设定、必须保留的台词、平台限制……" />
            </n-form-item>
          </n-form>
        </div>
      </n-tab-pane>

      <n-tab-pane name="blank" tab="空白开始">
        <div class="script-blank">
          <p>建立 <code>剧本/</code> 骨架：<code>00-剧本设定.md</code>、<code>角色表.md</code>、<code>连续性台账.md</code>、<code>大纲/</code>、<code>正文/</code>。</p>
          <p>开启后工作台会切到剧本形态，你可以直接新建 <code>.script</code> 文件，或让编剧代理帮你从零构思。</p>
          <n-button type="primary" :loading="submitting" @click="emit('blank')">开启空白剧本</n-button>
        </div>
      </n-tab-pane>

      <n-tab-pane name="novelize" tab="剧本小说化" :disabled="hasScriptTrack === false">
        <div class="script-form">
          <p class="script-form-hint">把已落盘的剧本逐集扩写成小说正文。事件、对白与结局不变，补足心理、感官、动作过程与叙述声音。</p>
          <n-form label-placement="top" :model="novelize">
            <n-form-item label="来源剧本（每行一个 .script 路径；留空由正文创作代理按顺序选取）">
              <n-input v-model:value="novelize.sourcesText" type="textarea" :autosize="{ minRows: 3, maxRows: 6 }" placeholder="剧本/正文/0001-夜雨.script" />
            </n-form-item>
            <n-form-item label="目标章节">
              <n-input v-model:value="novelize.targetRange" placeholder="接续 正文/ 已有最大章号，按内容自然拆章" />
            </n-form-item>
            <n-form-item label="叙述要求">
              <n-input v-model:value="novelize.voice" placeholder="沿用工作空间文风基线与本书创作宪章；也可指定人称/时态/语言质感" />
            </n-form-item>
            <n-form-item label="每集拆几章">
              <n-input v-model:value="novelize.chaptersPerEpisode" placeholder="1–3 章" />
            </n-form-item>
            <n-form-item label="补充说明">
              <n-input v-model:value="novelize.notes" type="textarea" :autosize="{ minRows: 2, maxRows: 4 }" placeholder="可选：必须保留的台词、不能进入正文的幕后备注……" />
            </n-form-item>
          </n-form>
        </div>
      </n-tab-pane>
    </n-tabs>

    <template #footer>
      <span class="dialog-footer">
        <n-button :disabled="submitting" @click="handleCancel">取消</n-button>
        <n-button v-if="tab !== 'blank'" type="primary" :loading="submitting" @click="handleSubmit">
          {{ tab === 'adapt' ? '交给编剧' : '开始小说化' }}
        </n-button>
      </span>
    </template>
  </n-modal>
</template>

<script setup lang="ts">
import { computed, reactive, ref, watch } from 'vue'
import { C } from '@shared/app-config'
import type {
  AdaptationGenerationMode,
  AdaptationScale,
  AdaptationSourceScope,
  AdaptationRequest,
  NovelizeRequest,
  ScriptFormKind,
} from '@shared/script-adaptation'

const props = defineProps<{
  visible: boolean
  submitting?: boolean
  /** 作品是否已有小说轨：有则默认打开「从小说改编」 */
  hasNovelTrack?: boolean
  /** 作品是否已有剧本轨：没有剧本时禁用「剧本小说化」页签 */
  hasScriptTrack?: boolean
  /** 指定打开时的页签（从剧本场次面板进入小说化时用） */
  initialTab?: 'adapt' | 'blank' | 'novelize'
}>()

const emit = defineEmits<{
  cancel: []
  blank: []
  adapt: [request: AdaptationRequest]
  novelize: [request: NovelizeRequest]
  'update:visible': [value: boolean]
}>()

const dialogVisible = computed({
  get: () => props.visible,
  set: (value: boolean) => {
    emit('update:visible', value)
    if (!value && props.visible) emit('cancel')
  },
})

const config = C().writing.screenplay
const tab = ref<'adapt' | 'blank' | 'novelize'>(props.initialTab ?? (props.hasNovelTrack === false ? 'blank' : 'adapt'))

const formOptions: Array<{ label: string; value: ScriptFormKind }> = [
  { label: '竖屏短剧', value: 'shortDrama' },
  { label: '剧集', value: 'series' },
  { label: '电影', value: 'film' },
  { label: '舞台剧', value: 'stage' },
]

const adapt = reactive({
  form: 'shortDrama' as ScriptFormKind,
  totalEpisodes: 80,
  episodeSeconds: config.defaultEpisodeSeconds,
  episodeWords: config.defaultEpisodeWords,
  scenesPerEpisode: config.defaultSceneCount,
  sourceScope: 'all' as AdaptationSourceScope,
  sourcesText: '',
  scale: 'moderate' as AdaptationScale,
  keep: '',
  cut: '',
  audience: '',
  notes: '',
  generation: 'outline' as AdaptationGenerationMode,
})

const novelize = reactive({
  sourcesText: '',
  targetRange: '',
  voice: '',
  chaptersPerEpisode: '1–3',
  notes: '',
})

function splitLines(value: string): string[] {
  return value.split(/\r?\n/).map(line => line.trim()).filter(line => line !== '')
}

function reset(): void {
  adapt.form = 'shortDrama'
  adapt.totalEpisodes = 80
  adapt.episodeSeconds = config.defaultEpisodeSeconds
  adapt.episodeWords = config.defaultEpisodeWords
  adapt.scenesPerEpisode = config.defaultSceneCount
  adapt.sourceScope = 'all'
  adapt.sourcesText = ''
  adapt.scale = 'moderate'
  adapt.keep = ''
  adapt.cut = ''
  adapt.audience = ''
  adapt.notes = ''
  adapt.generation = 'outline'
  novelize.sourcesText = ''
  novelize.targetRange = ''
  novelize.voice = ''
  novelize.chaptersPerEpisode = '1–3'
  novelize.notes = ''
  tab.value = props.initialTab ?? (props.hasNovelTrack === false ? 'blank' : 'adapt')
}

watch(() => props.visible, visible => {
  if (visible) reset()
}, { flush: 'sync' })

function handleCancel(): void {
  dialogVisible.value = false
}

function handleSubmit(): void {
  if (props.submitting) return
  if (tab.value === 'adapt') {
    emit('adapt', {
      form: adapt.form,
      totalEpisodes: adapt.totalEpisodes ?? 80,
      episodeSeconds: adapt.episodeSeconds.trim(),
      episodeWords: adapt.episodeWords.trim(),
      scenesPerEpisode: adapt.scenesPerEpisode.trim(),
      sourceScope: adapt.sourceScope,
      sources: splitLines(adapt.sourcesText),
      scale: adapt.scale,
      keep: adapt.keep.trim(),
      cut: adapt.cut.trim(),
      audience: adapt.audience.trim(),
      notes: adapt.notes.trim(),
      generation: adapt.generation,
    })
    return
  }
  if (tab.value === 'novelize') {
    emit('novelize', {
      sources: splitLines(novelize.sourcesText),
      targetRange: novelize.targetRange.trim(),
      voice: novelize.voice.trim(),
      chaptersPerEpisode: novelize.chaptersPerEpisode.trim(),
      notes: novelize.notes.trim(),
    })
  }
}
</script>

<style scoped>
.script-form { display: grid; gap: var(--ink-sp-2); }
.script-form-hint { margin: 0 0 var(--ink-sp-2); color: var(--ink-text-sub); font-size: var(--ink-fs-sm); line-height: 1.7; }
.script-form-grid { display: grid; grid-template-columns: 1fr 1fr; gap: var(--ink-sp-3); }
.script-form-grid.is-three { grid-template-columns: repeat(3, minmax(0, 1fr)); }
.script-blank { display: grid; gap: var(--ink-sp-3); justify-items: start; color: var(--ink-text-sub); line-height: 1.8; }
.script-blank p { margin: 0; }
.script-blank code { padding: 1px 5px; border-radius: 4px; background: var(--ink-panel-sub); color: var(--ink-accent); font-family: var(--ink-font-mono); }
.dialog-footer { display: flex; gap: var(--ink-sp-2); justify-content: flex-end; }
@media (max-width: 720px) {
  .script-form-grid, .script-form-grid.is-three { grid-template-columns: 1fr; }
}
</style>
