<template>
  <header class="app-header">
    <div class="app-header-left">
      <span class="app-header-mark" aria-hidden="true">墨</span>
      <span class="app-header-logo">墨灵 InkMind</span>
      <span v-if="workspacePath" class="app-header-path" data-testid="workspace-path" :title="workspacePath">
        {{ workspacePath }}
      </span>
    </div>
    <div class="app-header-right">
      <!-- 全局助手开关（工作空间顶栏 AI 助手按钮同源：MessageCircle + active 态 + 待处理徽标） -->
      <button
        class="assistant-toggle"
        type="button"
        :class="{ active: assistantOpen }"
        :aria-pressed="assistantOpen"
        title="AI 助手"
        aria-label="AI 助手"
        @click="emit('toggleAssistant')"
      >
        <n-icon size="18"><MessageCircle /></n-icon>
        <span class="assistant-toggle-label">AI 助手</span>
        <span v-if="assistantBadge" class="toggle-badge">{{ assistantBadge }}</span>
      </button>
      <!-- 截图贴图（全局快捷键之外的鼠标入口；与工作台/设置窗共用同一组件） -->
      <SnipCaptureButton />
      <!-- 明暗切换（三窗口右上角唯一常驻主题入口；配色风格在设置窗「主题」面板选择）：
           三窗口（列表/工作台/设置）各自挂载同一 ThemeModeToggle 实现，跨窗口同步由 useTheme 的主进程广播承担 -->
      <ThemeModeToggle />
      <n-button type="primary" data-testid="header-create-novel-btn" @click="emit('createNovel')">
        {{ createLabel || HEADER.createNovelLabel }}
      </n-button>
      <!-- 导入单一入口 + 来源下拉：小说/剧本共用同一个导入能力（包内 manifest 自带作品类型），
           外部稿件导入只服务小说，选项按当前页签过滤。
           受控开合（不设 trigger）：开合与派发都在本组件内显式完成，见 importOptions 上方注释 -->
      <n-dropdown
        :show="importMenuOpen"
        :options="importOptions"
        placement="bottom-end"
        @update:show="importMenuOpen = $event"
        @clickoutside="importMenuOpen = false"
      >
        <n-button :loading="importing" :disabled="importing" data-testid="header-import-btn" @click="importMenuOpen = !importMenuOpen">
          {{ HEADER.importTriggerLabel }}
        </n-button>
      </n-dropdown>
      <n-button data-testid="settings-btn" @click="emit('openSettings')">
        设置
      </n-button>
    </div>
  </header>
</template>

<script setup lang="ts">
import { computed, h, ref } from 'vue'
import { MessageCircle } from '@vicons/tabler'
import type { DropdownOption } from 'naive-ui'
import { C } from '@shared/app-config'
import ThemeModeToggle from '../theme/ThemeModeToggle.vue'
import SnipCaptureButton from '../snip/SnipCaptureButton.vue'

/** 导入来源档（判别联合真源：与 importOptions 两项的 pickImportSource 形参同集，漏改即编译失败） */
type ImportSourceKey = 'package' | 'external'

interface Props {
  workspacePath?: string
  /** 导入 IPC 在途：导入按钮呈 loading 并拦截重复点击 */
  importing?: boolean
  /** 全局助手抽屉开合态（顶栏开关 active 高亮同源） */
  assistantOpen?: boolean
  /** 待处理计数（确认卡 + 在途问答）：顶栏开关徽标与边缘窄条共用 */
  assistantBadge?: number
  /** 新建按钮文案（小说/剧本列表各自显示「新建小说」「新建剧本」） */
  createLabel?: string
  /** 是否显示「导入外部小说」来源（外部稿件导入只服务小说；作品包导入两页签共用） */
  showExternalImport?: boolean
}

const props = withDefaults(defineProps<Props>(), { importing: false, assistantOpen: false, assistantBadge: 0, showExternalImport: true })

const emit = defineEmits<{
  createNovel: []
  importNovel: []
  importExternal: []
  openSettings: []
  toggleAssistant: []
}>()

/** 头部导入入口文案（真源 defaults/constants.json novelListUi.header） */
const HEADER = C().novelListUi.header
/**
 * 导入来源下拉：受控开合（`:show` + `@clickoutside`）而非 naive 默认的 trigger="click"。
 * 默认形态下「触发器点击开合」与「选项点击派发」共用 dropdown 内部状态，
 * 而选项是自绘 render 节点（要带用途说明的第二行），naive 无法从 DOM 反推该派发哪个 key：
 * 实测选项点击既不派发也不收口，菜单留在原地。改为自持开合后，
 * 派发与收口都在本组件内显式完成，行为不依赖 naive 的内部推断。
 *
 * 定位（placement 由 bottom-start 改为 bottom-end）：naive 的浮层定位在「浮层宽于触发器」时
 * 会拿窗口两侧空间改判对齐——菜单最宽 320px、触发器仅 84px，实测 bottom-start 下菜单被居中、
 * 以按钮为中轴向两侧对称展开，右缘一路压到右缘的助手窄条上（距窄条 2px、距窗口右缘 26px，
 * 且行体文案贴住面板左右缘）。改按 bottom-end 后右缘恒落在按钮右缘：距窄条 60px、距窗口右缘 84px。
 */
const importMenuOpen = ref(false)
function pickImportSource(source: ImportSourceKey): void {
  importMenuOpen.value = false
  if (source === 'package') emit('importNovel')
  else emit('importExternal')
}
/**
 * 导入来源选项：每项两行（名称 + 用途说明），让「恢复本软件导出的包」与「导入外部稿件」
 * 在选择前就说清差别。选项节点自带 data-testid，e2e 直接命中节点而不必依赖文案字面量。
 * render 型选项在 naive 侧落成裸 div（无选项类名），内衬与悬停态由 global.scss 的 .import-option 给全。
 */
const packageOption: DropdownOption = {
  type: 'render',
  key: 'package',
  render: () => h(
    'button',
    {
      type: 'button',
      class: 'import-option',
      'data-testid': 'header-import-novel-btn',
      onClick: () => pickImportSource('package'),
    },
    [
      h('span', { class: 'import-option-label' }, HEADER.importPackageLabel),
      h('span', { class: 'import-option-desc' }, HEADER.importPackageDesc),
    ],
  ),
}
const externalOption: DropdownOption = {
  type: 'render',
  key: 'external',
  render: () => h(
    'button',
    {
      type: 'button',
      class: 'import-option',
      'data-testid': 'header-import-external-btn',
      onClick: () => pickImportSource('external'),
    },
    [
      h('span', { class: 'import-option-label' }, HEADER.importExternalLabel),
      h('span', { class: 'import-option-desc' }, HEADER.importExternalDesc),
    ],
  ),
}
/** 来源选项：包导入两页签共用；外部稿件导入只服务小说 */
const importOptions = computed<DropdownOption[]>(() => props.showExternalImport ? [packageOption, externalOption] : [packageOption])
</script>

<style scoped>
.app-header {
  position: sticky;
  z-index: var(--ink-z-sticky);
  top: 0;
  display: flex;
  justify-content: space-between;
  align-items: center;
  height: var(--ink-topbar-h);
  padding: 0 var(--ink-sp-5);
  border-bottom: 1px solid var(--ink-border);
  background: var(--ink-panel);
  flex-shrink: 0;
}
.app-header-left {
  display: flex;
  align-items: center;
  gap: var(--ink-sp-3);
  overflow: hidden;
}
/* 品牌标记：主色实心方块 + 衬线「墨」字（与工作台顶栏/欢迎页同一品牌形态） */
.app-header-mark {
  display: grid;
  width: 30px;
  height: 30px;
  flex: none;
  place-items: center;
  border-radius: var(--ink-radius-sm);
  background: var(--ink-primary);
  color: var(--ink-on-primary);
  font-family: var(--ink-font-serif);
  font-size: 15px;
  font-weight: 700;
}
.app-header-logo {
  font-size: var(--ink-fs-xl);
  font-weight: 600;
  color: var(--ink-text);
  white-space: nowrap;
  flex-shrink: 0;
}
.app-header-path {
  font-size: var(--ink-fs-meta);
  color: var(--ink-text-sub);
  font-family: var(--ink-font-mono);
  /* 弹性收缩替代固定 max-width 34%：宽窗口右侧大量留白时路径也被过早截断；
     min-width:0 允许 flex 子项缩到内容宽以下，配合 ellipsis 只在真实空间不足时截断 */
  flex: 0 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
/* 全局助手开关（工作空间 .topbar-btn 同源：图标按钮盒 + hover + active tint + 右上徽标） */
.assistant-toggle {
  position: relative;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: var(--ink-icon-btn-size);
  height: var(--ink-icon-btn-size);
  border: none;
  border-radius: var(--ink-radius-md);
  background: transparent;
  color: var(--ink-text-sub);
  cursor: pointer;
  transition: all var(--ink-duration-fast) var(--ink-ease-out);
}
.assistant-toggle:hover { background: var(--ink-surface-hover); color: var(--ink-text); }
.assistant-toggle.active { background: var(--ink-accent-soft); color: var(--ink-accent); }
.assistant-toggle .toggle-badge {
  position: absolute;
  top: var(--ink-sp-0);
  right: var(--ink-sp-0);
  min-width: 14px;
  height: 14px;
  padding: 0 var(--ink-sp-1);
  border-radius: var(--ink-radius-sm);
  background: var(--ink-accent);
  color: var(--ink-on-primary);
  font-size: var(--ink-fs-micro);
  line-height: 14px;
  text-align: center;
}
.app-header-right {
  display: flex;
  align-items: center;
  gap: var(--ink-sp-2);
  flex-shrink: 0;
}

/* 墨灵 2.0：顶栏改为浮岛胶囊条，AI 助手入口升级为带文案的主入口 */
.app-header {
  height: 54px;
  margin: 10px 10px 0;
  border: 1px solid var(--ink-border);
  border-radius: 16px;
  background: color-mix(in srgb, var(--ink-panel-raised) 80%, transparent);
  box-shadow: var(--ink-shadow-sm);
  backdrop-filter: blur(var(--ink-panel-blur));
}
.app-header-mark {
  border-radius: 10px;
  background: linear-gradient(145deg, var(--ink-primary), color-mix(in srgb, var(--ink-primary) 72%, var(--ink-accent)));
}
.assistant-toggle {
  width: auto;
  padding: 0 12px;
  gap: 6px;
  border: 1px solid var(--ink-accent-line);
  border-radius: 999px;
  background: color-mix(in srgb, var(--ink-accent) 8%, transparent);
  color: var(--ink-accent);
}
.assistant-toggle:hover { background: var(--ink-accent-soft); color: var(--ink-accent); }
.assistant-toggle-label { font-size: var(--ink-fs-sm); font-weight: 600; white-space: nowrap; }
.assistant-toggle .toggle-badge { top: -5px; right: -5px; }
</style>
