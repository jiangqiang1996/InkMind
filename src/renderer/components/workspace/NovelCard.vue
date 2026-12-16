<template>
  <!-- 可点击卡片补齐键盘可达性：保留 role=listitem（列表语义由父容器 role=list 要求），
       tabindex=0 + Enter/Space 触发打开；.self 避免内部「打开/导出/删除」按钮聚焦时重复触发。
       点击语义单一口径：卡片任意空白处（含书名文本、作者文本以外的区域）一律打开本书；
       书名重命名改由标题行右侧的铅笔图标按钮承载——书名是卡片最醒目的主目标，
       点击它弹输入框会让「想打开」的用户直接掉进编辑态 -->
  <article
    class="novel-card"
    :class="{ 'novel-card-selected': selected, 'novel-card-importing': importing }"
    role="listitem"
    :tabindex="importing ? -1 : 0"
    :title="importing ? IMPORT.importingHint : CARD.openTitle"
    :data-testid="`novel-card-${novel.id}`"
    @click="handleClick"
    @keydown.enter.self.prevent="handleClick"
    @keydown.space.self.prevent="handleClick"
  >
    <!-- 封面位：优先展示「设计/封面设计」下的最新封面图（降采样缩略图），无封面时回落占位（书名派生双色 + 首字） -->
    <div
      class="novel-card-cover"
      aria-hidden="true"
      :class="{ 'has-image': Boolean(coverSrc) }"
      :style="coverSrc ? undefined : { backgroundImage: `linear-gradient(150deg, var(${tone.from}), var(${tone.to}))` }"
    >
      <img v-if="coverSrc" class="novel-card-cover-img" :src="coverSrc" alt="" />
      <span v-else class="novel-card-cover-glyph">{{ coverGlyph }}</span>
    </div>

    <div class="novel-card-body">
    <div class="novel-card-header">
      <!-- 勾选框（批量删除的选择位）：点击只改选择，不打开本书——外层 span 收 click.stop，
           否则冒泡到卡片根节点的打开语义。常态可见而非悬停显形（触屏无 hover，见重命名按钮同款理由） -->
      <span class="novel-card-select" @click.stop @keydown.enter.stop @keydown.space.stop>
        <n-checkbox
          :checked="selected"
          :aria-label="CARD.selectTitle"
          :data-testid="`select-novel-${novel.id}`"
          @update:checked="handleToggleSelect"
        />
      </span>
      <!-- 书名内联编辑（书号解耦：改名只动记录展示字段；Enter/blur 提交，Esc 取消） -->
      <input
        v-if="editingName"
        :ref="setNameInputRef"
        v-model="nameDraft"
        class="novel-card-title novel-card-title-edit"
        :data-testid="`rename-novel-input-${novel.id}`"
        :maxlength="NOVEL_NAME_MAX_LENGTH"
        :aria-label="fill(CARD.renameAria, '{name}', novel.name)"
        @click.stop
        @keydown.enter="handleNameEnter"
        @keydown.esc="handleNameEscape"
        @blur="commitNameEdit"
      />
      <h2 v-else class="novel-card-title" :data-testid="`novel-card-title-${novel.id}`">{{ novel.name }}</h2>
      <!-- 导入态徽标：导入中（不可进入工作空间）/ 未完成（可进入查看已落盘内容）。
           主进程开窗入口是最终裁决，这里只负责让用户一眼看出「这本书还不能进」 -->
      <span
        v-if="importStateLabel"
        class="novel-card-import-badge"
        :data-testid="`novel-card-import-state-${novel.id}`"
        :title="importStateHint"
      >{{ importStateLabel }}</span>
      <!-- 重命名入口：独立图标按钮，常态弱化可见、悬停/聚焦卡片时提亮。
           点击面与书名文本区不重叠，点它只会开始改名而不会打开本书 -->
      <button
        v-if="!editingName"
        type="button"
        class="novel-card-rename"
        :data-testid="`rename-novel-${novel.id}`"
        :title="CARD.renameTitle"
        :aria-label="fill(CARD.renameAria, '{name}', novel.name)"
        @click.stop="startNameEdit"
      >
        <n-icon size="14" aria-hidden="true"><Pencil /></n-icon>
      </button>
    </div>
    <!-- 副标题（同名书区分面）：作者名段。作者名段是可内联编辑的显式编辑位（书号解耦 §7.1：
         单本作者名随时可改，空串提交=清除回落全局默认，与全局设置面板同语义）；
         无有效作者名时悬停/键盘聚焦卡片显示幽灵入口「添加作者名」，鼠标与键盘补录均可达。
         该行带「修改本书作者名」提示、铅笔图标与 text 光标，语义自解释，与书名的「点击打开」区分开。
         创建日期只在下方 meta 行呈现一次（「创建」），副标题不再重复展示 -->
    <div class="novel-card-subtitle" :data-testid="`novel-card-subtitle-${novel.id}`">
      <input
        v-if="editingAuthor"
        :ref="setAuthorInputRef"
        v-model="authorDraft"
        class="subtitle-author subtitle-author-edit"
        :data-testid="`edit-author-input-${novel.id}`"
        :maxlength="AUTHOR_NAME_MAX_LENGTH"
        :placeholder="fallbackAuthor.trim() ? `留空回落全局默认「${fallbackAuthor.trim()}」` : '留空即不设作者名'"
        :aria-label="`修改作者名（当前：${effectiveAuthor || '无'}）`"
        @click.stop
        @keydown.enter="handleAuthorEnter"
        @keydown.esc="handleAuthorEscape"
        @blur="commitAuthorEdit"
      />
      <!-- 展示态区分（§7.1 两级回退可辨识）：记录自有 author 原样展示；
           回落全局默认时加「（默认）」后缀 + 弱化色，后缀与占位符/编辑初值链路无关 -->
      <span
        v-else-if="effectiveAuthor"
        class="subtitle-author subtitle-author-clickable"
        :class="{ 'subtitle-author-fallback': isFallbackAuthor }"
        :data-testid="`novel-card-author-${novel.id}`"
        :title="CARD.authorEditTitle"
        tabindex="0"
        role="button"
        :aria-label="CARD.authorEditTitle"
        @click.stop="startAuthorEdit"
        @keydown.enter.stop.prevent="startAuthorEdit"
        @keydown.space.stop.prevent="startAuthorEdit"
      >{{ effectiveAuthor }}{{ isFallbackAuthor ? AUTHOR_FALLBACK_SUFFIX : '' }}<n-icon class="edit-hint" size="11" aria-hidden="true"><Pencil /></n-icon></span>
      <span
        v-else
        class="subtitle-author subtitle-author-ghost"
        :data-testid="`novel-card-author-add-${novel.id}`"
        :title="CARD.authorAddTitle"
        tabindex="0"
        role="button"
        :aria-label="CARD.authorAddTitle"
        @click.stop="startAuthorEdit"
        @keydown.enter.stop.prevent="startAuthorEdit"
        @keydown.space.stop.prevent="startAuthorEdit"
      >{{ CARD.authorAddLabel }}</span>
    </div>
    <div class="novel-card-progress">
      <span class="novel-progress-text">{{ fill(isScreenplay ? CARD.episodeCountLabel : CARD.chapterCountLabel, '{count}', String(novel.chapterCount)) }}</span>
    </div>
    <div class="novel-card-meta">
      <!-- 日期为空/非法时隐藏整项，避免「创建」标签悬空 -->
      <div v-if="createdAtText" class="novel-card-meta-item">
        <span>{{ CARD.createdLabel }}: {{ createdAtText }}</span>
      </div>
      <div v-if="lastOpenedText" class="novel-card-meta-item">
        <span>{{ CARD.lastOpenedLabel }}: {{ lastOpenedText }}</span>
      </div>
    </div>
    <div class="novel-card-actions" @click.stop>
      <!-- 打开按钮无 loading/disabled 视觉态：开窗 IPC 建窗即返回（~50ms 量级），瞬时 loading
           会触发按钮透明度、spinner 插拔与 actions 行高三段过渡，打开/删除按钮随之整体闪烁
           （.omp 探针实证：删除按钮 y 位移 8px 往返）；防重点击由 opening prop + store 重入守卫承担 -->
      <n-button type="primary" text :disabled="importing" :title="importing ? IMPORT.importingHint : undefined" @click="handleClick">{{ CARD.openLabel }}</n-button>
      <span class="novel-card-actions-divider" aria-hidden="true"></span>
      <!-- 导出进度（主进程节流推送）：12k 级版本历史目录导出耗时分钟级，光杆转圈不可感知——
           进度文本挂在按钮旁，done/total 缺席（对话框/取消）时不渲染 -->
      <n-button text :loading="exporting" :disabled="exporting" :data-testid="`export-novel-${novel.id}`" @click="handleExport">导出</n-button>
      <span v-if="exporting && progress" class="novel-card-export-progress" data-testid="novel-export-progress">{{ progress.done }}/{{ progress.total }}</span>
      <span class="novel-card-actions-divider" aria-hidden="true"></span>
      <n-button type="error" text :data-testid="`delete-novel-${novel.id}`" @click="handleDelete">删除</n-button>
    </div>
    </div>
  </article>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { Pencil } from '@vicons/tabler'
import { C } from '@shared/app-config'
import { replacePlaceholder } from '@shared/text-template'
import { coverGlyphOf, coverToneOf } from '../../utils/novel-cover'
import { cachedCoverThumbnail, coverThumbnailDataUrl, rememberCoverThumbnail } from '../../utils/cover-thumbnail'
import { useInlineNameEdit } from '../../composables/useInlineNameEdit'
import type { NovelItem } from '@shared/types'

/** 占位符填充（shared 单源 replacePlaceholder 的本面板别名） */
const fill = replacePlaceholder

/** 书名长度上限（:maxlength 消费；真源 defaults/constants.json validation.novelNameMaxLength） */
const NOVEL_NAME_MAX_LENGTH = C().validation.novelNameMaxLength
/** 作者名长度上限（:maxlength 消费；真源 defaults/constants.json validation.authorNameMaxLength） */
const AUTHOR_NAME_MAX_LENGTH = C().validation.authorNameMaxLength
/** 回落全局默认作者名的展示后缀（真源 defaults/constants.json uiMessages.novelCardAuthorFallbackSuffix） */
const AUTHOR_FALLBACK_SUFFIX = C().uiMessages.novelCardAuthorFallbackSuffix
/** 卡片界面文案（真源 defaults/constants.json novelListUi.card） */
const CARD = C().novelListUi.card
/** 导入态文案（真源 defaults/constants.json novelImport.states） */
const IMPORT = C().novelImport.states
/** 导入中（不可点入工作空间；主进程开窗入口同口径拒绝） */
const importing = computed(() => props.novel.importState === 'importing')
const importStateLabel = computed(() => {
  if (props.novel.importState === 'importing') return IMPORT.importingLabel
  if (props.novel.importState === 'unfinished') return IMPORT.failedLabel
  return ''
})
const importStateHint = computed(() => props.novel.importState === 'importing' ? IMPORT.importingHint : IMPORT.failedHint)

interface Props {
  novel: NovelItem
  /** 打开窗口 IPC 在途：拦截重复点击（卡片整体点击同口径拦截）；按钮保持静态视觉，loading 态闪烁问题见模板注释 */
  opening?: boolean
  /** 导出 IPC 在途：导出按钮呈 loading 并拦截重复点击 */
  exporting?: boolean
  /** 导出进度（done/total；仅导出中的卡片渲染） */
  progress?: { done: number; total: number }
  /** 全局默认作者名（副标题的作者名回退源；宿主 NovelListView 经 image.authorGet 一次性加载） */
  fallbackAuthor?: string
  /** 是否被勾选（批量删除的选择态；勾选只改本页选择，不改数据） */
  selected?: boolean
}

const props = withDefaults(defineProps<Props>(), { opening: false, exporting: false, fallbackAuthor: '', selected: false })

const emit = defineEmits<{
  open: [novelId: string]
  delete: [novel: NovelItem]
  export: [novel: NovelItem]
  /** 勾选态变更（宿主据 novelId 维护选择集，批量删除按选择集发起） */
  'toggle-select': [novelId: string, selected: boolean]
  /** 书名内联编辑提交（宿主经 workspace store updateNovelMeta 落盘并刷新列表） */
  rename: [novel: NovelItem, name: string]
  /** 作者名内联编辑提交（空串=清除回落全局默认；宿主同走 updateNovelMeta） */
  'update-author': [novel: NovelItem, author: string]
}>()

const handleClick = () => {
  // 导入中的书不进工作空间（渲染层第一道；主进程开窗入口还有第二道，篡改本守卫也进不去）
  if (props.opening || importing.value) return
  emit('open', props.novel.id)
}

const handleToggleSelect = (value: boolean) => {
  emit('toggle-select', props.novel.id, value)
}

const handleDelete = () => {
  emit('delete', props.novel)
}

const handleExport = () => {
  emit('export', props.novel)
}

// ── 书名内联编辑（骨架 useInlineNameEdit：编辑态/草稿/IME/聚焦单源，与面包屑共用）──
// 空名是合法输入：主进程按出厂语义回退占位名（与建书留空同口径），骨架在当前已是
// 占位名时早退空提交，不会让「清空改名」看起来像按键失效
const {
  editing: editingName,
  draft: nameDraft,
  setInputRef: setNameInputRef,
  start: startNameEdit,
  commit: commitNameEdit,
  handleEnter: handleNameEnter,
  handleEscape: handleNameEscape,
} = useInlineNameEdit({
  current: () => props.novel.name,
  placeholder: C().app.untitledNovelName,
  commit: next => emit('rename', props.novel, next),
})

// ── 作者名内联编辑（§7.1：单本作者名创建后可改，空串=清除回落全局默认；同一骨架）──
const {
  editing: editingAuthor,
  draft: authorDraft,
  setInputRef: setAuthorInputRef,
  start: startAuthorEdit,
  commit: commitAuthorEdit,
  handleEnter: handleAuthorEnter,
  handleEscape: handleAuthorEscape,
} = useInlineNameEdit({
  current: () => props.novel.author?.trim() ?? '',
  commit: next => emit('update-author', props.novel, next),
})

const formatDate = (dateStr: string): string => {
  if (!dateStr) return ''
  const date = new Date(dateStr)
  if (Number.isNaN(date.valueOf())) return ''
  return date.toLocaleDateString('zh-CN')
}

// 格式化结果 computed 缓存：模板的 v-if 判定与插值消费同一值，
// 避免每次重渲染对同一日期串重复构造 Date 并格式化
const createdAtText = computed(() => formatDate(props.novel.createdAt))
const lastOpenedText = computed(() => formatDate(props.novel.lastOpenedAt ?? ''))
/** 封面占位（无真封面时）：双色渐变端点 + 书名首字，均由书名/id 确定性派生（同一本书恒同色） */
const isScreenplay = computed(() => (props.novel.kind ?? props.novel.tracks?.[0] ?? 'novel') === 'screenplay')
const tone = computed(() => coverToneOf(props.novel))
const coverGlyph = computed(() => coverGlyphOf(props.novel.name))

/** 真封面缩略图 data URL（加载中/无封面/失败一律 null → 占位图兜底）。
 *  取图走 workspace.readCover（主进程按记录解析目录，渲染层构造不了任意路径），
 *  再降采样成卡片尺寸缩略图（原图解码位图按 MB 计，列表逐卡保留会吃满内存） */
const coverSrc = ref<string | null>(null)
/** 请求序号：换书/换封面（列表刷新后卡片复用）时自增，每个 await 之后复核，迟到的响应不得写状态 */
let coverRequestId = 0
async function loadCover(requestId: number): Promise<void> {
  coverSrc.value = null
  const fileName = props.novel.coverFileName
  if (!fileName) return
  const cacheKey = `${props.novel.id}:${fileName}`
  const cached = cachedCoverThumbnail(cacheKey)
  if (cached) {
    coverSrc.value = cached
    return
  }
  try {
    const result = await window.inkmind.workspace.readCover({ novelId: props.novel.id })
    if (!result.success || requestId !== coverRequestId) return
    const thumbnail = await coverThumbnailDataUrl(`data:${result.mediaType};base64,${result.base64}`, {
      // 浏览器对象由组件提供（工具模块保持环境无关，node 单测注入桩）
      createImage: () => new Image(),
      createCanvas: () => document.createElement('canvas'),
    })
    if (!thumbnail || requestId !== coverRequestId) return
    rememberCoverThumbnail(cacheKey, thumbnail)
    coverSrc.value = thumbnail
  } catch {
    // 读取失败按「无封面」处理（占位图已在渲染），不打断列表
  }
}
// 换书或封面文件变化时重取（immediate 覆盖首挂载）
watch(() => [props.novel.id, props.novel.coverFileName] as const, () => {
  void loadCover(++coverRequestId)
}, { immediate: true })
/** 有效作者名（副标题展示与编辑语义共用）：单本 → 全局默认回退 → 空 */
const effectiveAuthor = computed(() => props.novel.author?.trim() || props.fallbackAuthor.trim())
/** 作者位是否回退到全局默认（记录自有 author 为空且全局默认已配置）：
 *  仅驱动展示态后缀与弱化样式；编辑占位符与 authorDraft 初值仍取原始值，保存链路零改动 */
const isFallbackAuthor = computed(() => !props.novel.author?.trim() && Boolean(props.fallbackAuthor.trim()))
</script>

<style scoped>
.novel-card {
  display: flex;
  gap: var(--ink-sp-3);
  padding: var(--ink-sp-3);
  animation: ink-fade-slide-up var(--ink-duration-base) var(--ink-ease-out) both;
  border: 1px solid var(--ink-line);
  border-radius: var(--ink-radius-lg);
  cursor: pointer;
  background: var(--ink-surface-card);
  box-shadow: var(--ink-shadow-xs);
  transition: border-color var(--ink-duration-fast) var(--ink-ease-out), transform var(--ink-duration-base) var(--ink-ease-out), box-shadow var(--ink-duration-base) var(--ink-ease-out);
}
.novel-card:hover {
  border-color: color-mix(in srgb, var(--ink-accent) 42%, var(--ink-line));
  transform: translateY(-2px);
  box-shadow: var(--ink-shadow-md);
}
.novel-card:active {
  transform: scale(0.99);
}

/* 勾选态：边框与底色提亮到强调色档，与 hover 的位移反馈区分开（本态不移动卡片，扫读时不产生位移错觉） */
.novel-card-selected {
  border-color: var(--ink-accent);
  background: var(--ink-accent-soft);
  box-shadow: 0 0 0 3px var(--ink-accent-soft);
}
/* 导入中：不可点入工作空间（去掉指针与位移动效，视觉上就「不是入口」）；
   主进程开窗入口是最终裁决，这里只是让用户不必去试一次 */
.novel-card-importing {
  cursor: default;
}
.novel-card-importing:hover {
  transform: none;
  border-color: var(--ink-line);
  box-shadow: var(--ink-shadow-xs);
}
.novel-card-importing:active {
  transform: none;
}

/* 导入态徽标（书名右侧；语义色取警告档，与「未完成」的可进入态区分靠文案本身） */
.novel-card-import-badge {
  flex: none;
  align-self: center;
  padding: 1px var(--ink-sp-2);
  border-radius: var(--ink-radius-pill);
  background: var(--ink-surface-warning);
  color: var(--ink-warning);
  font-size: var(--ink-fs-meta);
  line-height: 1.6;
  white-space: nowrap;
}

/* 封面位：3:4 竖版色块（占位）或真实封面缩略图（object-fit 铺满）；aria-hidden（装饰位，信息由卡片文本承载） */
.novel-card-cover {
  position: relative;
  display: grid;
  width: 74px;
  height: 100px;
  flex: none;
  place-items: center;
  border-radius: var(--ink-radius-md);
  box-shadow: var(--ink-shadow-sm);
  overflow: hidden;
}
.novel-card-cover.has-image { background: var(--ink-surface-chip); }
.novel-card-cover-img {
  width: 100%;
  height: 100%;
  object-fit: cover;
  display: block;
}
/* 占位色块顶部一道浅色高光：让纯色块读作「封面」而不是「色块」（真封面时不高光，避免压住画面） */
.novel-card-cover:not(.has-image)::after {
  content: '';
  position: absolute;
  inset: 0;
  background: linear-gradient(160deg, var(--ink-scrim-light), transparent 46%);
}
.novel-card-cover-glyph {
  position: relative;
  color: var(--ink-cover-glyph);
  font-family: var(--ink-font-serif);
  font-size: 26px;
  font-weight: 600;
  line-height: 1;
  text-shadow: 0 1px 6px var(--ink-scrim-dark);
}
.novel-card-body {
  display: flex;
  flex: 1 1 auto;
  min-width: 0;
  flex-direction: column;
  gap: var(--ink-sp-1);
  padding: var(--ink-sp-0) 0;
}
.novel-card-header {
  display: flex;
  align-items: flex-start;
  gap: var(--ink-sp-1);
}
/* 勾选框：占 24x24 点击面（WCAG 2.5.8 最小可点尺寸），与标题文本区不重叠，
   顶对齐补偿复选框自身基线偏移，避免标题行被撑高一档 */
.novel-card-select {
  display: inline-flex;
  flex: 0 0 auto;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 24px;
  margin-top: -2px;
}
.novel-card-title {
  font-size: var(--ink-fs-card-title);
  font-weight: 600;
  color: var(--ink-text);
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
/* 重命名图标按钮：常态可见但压到最弱（disabled 色），悬停/聚焦卡片时才提亮。
   与「悬停才显形」的两处差异，都是交互上的实际损失：
   触屏没有 hover，按钮永远不可见；键盘 Tab 到不可见按钮时用户不知道自己在哪；
   点不准的用户也无法通过移入指针让它出现。弱化常态可见 + 悬停提亮是同款
   affordance 里唯一在鼠标/键盘/触屏三种输入下都成立的形态。
   独立点击面 24x24（WCAG 2.5.8 最小可点尺寸），与书名文本区不重叠 */
.novel-card-rename {
  display: inline-flex;
  flex: 0 0 auto;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 24px;
  padding: 0;
  border: none;
  border-radius: var(--ink-radius-sm);
  background: transparent;
  color: var(--ink-text-disabled);
  cursor: pointer;
  transition: color var(--ink-duration-fast) var(--ink-ease-out), background-color var(--ink-duration-fast) var(--ink-ease-out);
}
.novel-card:hover .novel-card-rename,
.novel-card:focus-within .novel-card-rename { color: var(--ink-text-sub); }
.novel-card-rename:hover { background: var(--ink-surface-hover); color: var(--ink-accent); }
.novel-card-rename:focus-visible { outline: 2px solid var(--ink-accent); outline-offset: -2px; }
.novel-card-subtitle { display: flex; align-items: center; gap: var(--ink-sp-2); min-height: 1.2em; font-size: var(--ink-fs-meta); color: var(--ink-text-sub); }
/* 点击面补到 24px：作者名是行内文字（19px 高），内联编辑入口在卡片里又与书名、
   元信息行紧邻，19px 高的点击区既低于舒适尺寸也难点中。只补纵向内边距，
   横向随文字长度，字号与排版不变。 */
.subtitle-author-clickable { cursor: text; border-radius: var(--ink-radius-xs); padding: 3px 0; }
.subtitle-author-clickable:hover { background: var(--ink-surface-hover); color: var(--ink-text); }
/* 回落全局默认的展示降级：常态弱化色（n-text depth=3 同级的既有 token），悬停仅提亮一档不回到记录值强度 */
.subtitle-author-fallback { color: var(--ink-text-disabled); }
.subtitle-author-clickable.subtitle-author-fallback:hover { color: var(--ink-text-sub); }
/* 无有效作者名时的补录入口：仅悬停/键盘聚焦卡片时可见，避免常态视觉噪声。
   可达性链路：display:none 元素无法获得焦点，:focus-visible 单独分支永不命中——
   必须先经 .novel-card:focus-within（卡片自身 tabindex=0 或其内控件聚焦）让入口
   display:inline，Tab 才能继续落到入口上；入口聚焦期间卡片仍命中 focus-within，保持可见 */
.subtitle-author-ghost { display: none; cursor: text; border-radius: var(--ink-radius-xs); border: 1px dashed var(--ink-border); padding: 0 var(--ink-sp-1); }
.novel-card:hover .subtitle-author-ghost,
.novel-card:focus-within .subtitle-author-ghost,
.subtitle-author-ghost:focus-visible { display: inline; }
input.subtitle-author-edit {
  font: inherit;
  color: var(--ink-text);
  background: var(--ink-bg-sub);
  border: 1px solid var(--ink-primary);
  border-radius: var(--ink-radius-xs);
  padding: 0 var(--ink-sp-1);
  min-width: 0;
  flex: 0 1 12em;
}
input.novel-card-title-edit {
  font: inherit;
  font-size: var(--ink-fs-card-title);
  font-weight: 600;
  color: var(--ink-text);
  background: var(--ink-bg-sub);
  border: 1px solid var(--ink-primary);
  border-radius: var(--ink-radius-sm);
  padding: 0 var(--ink-sp-1);
  flex: 1 1 auto;
  min-width: 0;
}
.novel-card-progress {
  display: flex;
  justify-content: space-between;
  align-items: center;
}
.novel-progress-text {
  font-size: var(--ink-fs-meta);
  color: var(--ink-text);
  font-weight: 600;
}
.novel-track-badge {
  padding: 1px 7px;
  border: 1px solid color-mix(in srgb, var(--ink-cat-orange) 42%, var(--ink-line));
  border-radius: 999px;
  background: var(--ink-cat-orange-soft);
  color: var(--ink-cat-orange);
  font-size: var(--ink-fs-micro);
  font-weight: 700;
  letter-spacing: 0.04em;
}
/* 元信息行：创建 / 最近打开并排一行，用中点分隔（原纵向两行在横排卡片里会挤掉书名行高） */
.novel-card-meta {
  display: flex;
  align-items: center;
  gap: var(--ink-sp-1);
  flex-wrap: wrap;
}
.novel-card-meta-item {
  display: flex;
  align-items: center;
  gap: var(--ink-sp-1);
  font-size: var(--ink-fs-meta);
  color: var(--ink-text-sub);
}
.novel-card-meta-item + .novel-card-meta-item::before {
  content: '·';
  margin-right: var(--ink-sp-1);
  color: var(--ink-text-disabled);
}
.novel-card-actions {
  display: flex;
  justify-content: flex-end;
  align-items: center;
  gap: var(--ink-sp-2);
  margin-top: auto;
  padding-top: var(--ink-sp-2);
  border-top: 1px solid var(--ink-line);
}
/* 操作区按钮的点击面：naive 文字型按钮自身只有 ~14px 高（低于 16px 最小可点尺寸），
   「打开 / 导出 / 删除」三枚主操作在卡片右下角密集排布，小点击面既难点中也不利于触屏。
   只补足内边距撑到 28px 高，视觉仍是文字按钮（不改字色/底色/字号）。 */
.novel-card-actions :deep(.n-button) {
  min-height: 28px;
  padding: 0 var(--ink-sp-2);
}
.novel-card-actions-divider { width: 1px; height: 1em; background: var(--ink-line); }
/* 内联编辑 affordance（B9）：悬停/聚焦卡片时浮现铅笔图标提示作者名可点编辑；
   pointer-events none 保证点击面仍为作者文本本身，不抢内联编辑入口 */
.edit-hint {
  opacity: 0;
  margin-inline-start: var(--ink-sp-1);
  vertical-align: middle;
  pointer-events: none;
  transition: opacity var(--ink-duration-fast) var(--ink-ease-out);
}
.novel-card:hover .edit-hint,
.novel-card:focus-within .edit-hint {
  opacity: 0.65;
}
/* 导出进度文本：按钮旁的小号灰字（done/total），与按钮基线对齐 */
.novel-card-export-progress {
  color: var(--ink-text-sub);
  font-size: var(--ink-fs-xs);
  white-space: nowrap;
}

/* 墨灵 2.0：作品卡片——更大封面、柔光描边与悬浮层次 */
.novel-card {
  padding: 14px;
  border-radius: 18px;
  border-color: var(--ink-border);
  background: color-mix(in srgb, var(--ink-surface-card) 94%, transparent);
  box-shadow: var(--ink-shadow-xs);
  backdrop-filter: blur(var(--ink-panel-blur));
}
.novel-card:hover {
  border-color: var(--ink-accent-line);
  box-shadow: var(--ink-shadow-md);
  transform: translateY(-3px);
}
.novel-card-cover {
  width: 82px;
  height: 112px;
  border-radius: 14px;
}
.novel-card-cover-glyph { font-size: 28px; }
.novel-card-title { letter-spacing: -0.01em; }
.novel-card-actions { border-top-color: var(--ink-border-light); padding-top: 10px; }
</style>
