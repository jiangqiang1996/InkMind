<template>
  <nav class="settings-nav">
    <!-- 过滤框：面板全集在 232px 侧栏里靠滚动寻址，矮窗下当前面板可能在滚动区外。
         过滤把「找设置项」从滚动定位变成输入检索，命中项所属分组标题随结果一起出现 -->
    <div class="settings-nav-filter">
      <n-input
        ref="filterInput"
        v-model:value="filterQuery"
        size="small"
        clearable
        :placeholder="FILTER.placeholder"
        :aria-label="FILTER.placeholder"
        data-testid="settings-nav-filter"
      >
        <template #prefix><n-icon :component="Search" /></template>
      </n-input>
    </div>
    <div class="settings-nav-scroll">
      <p v-if="hasFilter && visibleGroups.length === 0" class="settings-nav-empty" data-testid="settings-nav-no-result">
        {{ FILTER.noResult }}
      </p>
      <div v-for="group in visibleGroups" :key="group.id" class="settings-nav-group">
        <div class="settings-nav-group-title">{{ group.title }}</div>
        <button
          v-for="item in group.items"
          :key="item.id"
          type="button"
          class="settings-nav-item"
          :class="{ active: item.id === activeTab }"
          :aria-current="item.id === activeTab ? 'page' : undefined"
          :data-testid="`settings-nav-${item.id}`"
          @click="handleSelect(item.id)"
        >
          <n-icon :component="panelIcons[item.id]" :size="16" aria-hidden="true" />
          <span>{{ item.label }}</span>
        </button>
      </div>
    </div>
    <!-- 版本号：常驻侧栏底部（不占导航分组位、不进过滤检索——它不是面板入口而是应用自身的标识信息）。
         取数经 app:version:get（主进程读 package.json 版本），取不到时显示占位词不谎报版本 -->
    <div class="settings-nav-footer" data-testid="settings-app-version">
      {{ VERSION.label }} {{ version || VERSION.unavailable }}
    </div>
  </nav>
</template>

<script setup lang="ts">
import type { InputInst } from 'naive-ui'
import { useMacMenu } from '../../composables/useMacMenu'
import { useTheme } from '../../composables/useTheme'
import { computed, onMounted, ref } from 'vue'
import {
  Search, Folder, Typography, Palette, LayoutBottombar, InfoCircle, Server, Link,
  ArrowsMinimize, Robot, UserPlus, Wand, FileText, Tools, Plug, CursorText, Bulb,
  ChartBar, ArrowsLeftRight,
} from '@vicons/tabler'
import type { SettingsPanel } from '../../stores/settings'
import { C } from '@shared/app-config'
import type { SettingsNavGroupId } from '@shared/app-constants'
import { useAppVersion } from '../../composables/useAppVersion'

const panelIcons: Record<SettingsPanel, typeof Folder> = {
  workspace: Folder, 'font-sizes': Typography, theme: Palette, tray: LayoutBottombar, about: InfoCircle,
  providers: Server, 'model-binding': Link, compaction: ArrowsMinimize,
  agents: Robot, 'custom-agents': UserPlus, skills: Wand, global: FileText, 'model-tools': Tools,
  'mcp-access': Plug, 'selection-actions': CursorText, 'agent-suggestions': Bulb,
  usage: ChartBar, transfer: ArrowsLeftRight,
}

interface NavItem {
  id: SettingsPanel
  label: string
}
interface NavGroup {
  id: NavGroupId
  title: string
  items: NavItem[]
}

/** 导航分组 id（联合类型真源 shared/app-constants SettingsNavGroupId）：标题 Record 键序即渲染序（通用 → 数据） */
type NavGroupId = SettingsNavGroupId

/** 导航标签文案（真源 defaults/constants.json settings.ui.nav；SettingsLayout 区块标题另经 settings.ui.sections 承载） */
const NAV = C().settings.ui.nav
const NAV_GROUP_TITLES: Record<NavGroupId, string> = NAV.groups
/** 导航过滤框文案（真源 defaults/constants.json settings.ui.nav.filter） */
const FILTER = NAV.filter
/** 侧栏底部版本号文案（真源 defaults/constants.json settings.ui.appVersion） */
const VERSION = C().settings.ui.appVersion

/** 当前软件版本号（主进程 app:version:get 取数；空串 = 尚未取到或取不到） */
const { version, load: loadVersion } = useAppVersion()
onMounted(() => { void loadVersion() })

/** 面板元数据与 store.activePanel 同一真源（SettingsPanel）：Record 模式由编译期保证穷尽，
 *  新增面板漏配导航项即编译失败（与 utils/chat-cards STATE_LABELS 惯例同口径；
 *  NavItem[] 数组不强制穷尽，不能承担「防漂移」的类型保证）。
 *  group 值受 NavGroupId 联合类型约束（拼错即编译失败），分组标题 Record 同样穷尽防漂移 */
const NAV_META: Record<SettingsPanel, { group: NavGroupId; label: string }> = {
  workspace: { group: 'general', label: NAV.items.workspace },
  'font-sizes': { group: 'general', label: NAV.items['font-sizes'] },
  theme: { group: 'general', label: NAV.items.theme },
  tray: { group: 'general', label: NAV.items.tray },
  about: { group: 'general', label: NAV.items.about },
  providers: { group: 'models', label: NAV.items.providers },
  'model-binding': { group: 'models', label: NAV.items['model-binding'] },
  compaction: { group: 'models', label: NAV.items.compaction },
  agents: { group: 'agents-tools', label: NAV.items.agents },
  'custom-agents': { group: 'agents-tools', label: NAV.items['custom-agents'] },
  skills: { group: 'agents-tools', label: NAV.items.skills },
  global: { group: 'agents-tools', label: NAV.items.global },
  'model-tools': { group: 'agents-tools', label: NAV.items['model-tools'] },
  'mcp-access': { group: 'agents-tools', label: NAV.items['mcp-access'] },
  'selection-actions': { group: 'writing', label: NAV.items['selection-actions'] },
  'agent-suggestions': { group: 'writing', label: NAV.items['agent-suggestions'] },
  usage: { group: 'data', label: NAV.items.usage },
  transfer: { group: 'data', label: NAV.items.transfer },
}

/** 分组渲染结构：Record 键插入序即分组顺序，组内顺序按 NAV_META 声明序 */
const navGroups = computed<NavGroup[]>(() =>
  (Object.entries(NAV_GROUP_TITLES) as Array<[NavGroupId, string]>).map(([id, title]) => ({
    id,
    title,
    items: (Object.entries(NAV_META) as Array<[SettingsPanel, { group: NavGroupId; label: string }]>)
      .filter(([, meta]) => meta.group === id)
      .map(([panelId, meta]) => ({ id: panelId, label: meta.label })),
  })))

/** 过滤串（组件状态，不落盘：过滤是瞬时寻址动作，持久化会让下次开窗看到残缺的导航） */
const filterQuery = ref('')
const filterInput = ref<InputInst | null>(null)
const { toggleTheme } = useTheme()
useMacMenu<'settings'>({
  'search-settings': () => {
    filterInput.value?.focus()
    filterInput.value?.select()
  },
  'toggle-theme': toggleTheme,
})
/** 归一化查询（空白视作无过滤） */
const normalizedQuery = computed(() => filterQuery.value.trim().toLowerCase())
const hasFilter = computed(() => normalizedQuery.value.length > 0)
/** 过滤结果：按标签子串命中（大小写不敏感），保留全量时的分组与组内顺序；
 *  零命中的分组整体不渲染，粘顶标题因此只随真实存在的分组滚动 */
const visibleGroups = computed<NavGroup[]>(() => {
  if (!hasFilter.value) return navGroups.value
  const needle = normalizedQuery.value
  return navGroups.value
    .map(group => ({ ...group, items: group.items.filter(item => item.label.toLowerCase().includes(needle)) }))
    .filter(group => group.items.length > 0)
})

defineProps<{ activeTab: SettingsPanel }>()

const emit = defineEmits<{
  (e: 'update:activeTab', value: SettingsPanel): void
}>()

function handleSelect(id: SettingsPanel) {
  emit('update:activeTab', id)
}
</script>

<style scoped>
.settings-nav {
  width: 232px;
  border-right: 1px solid var(--ink-line);
  background: var(--ink-panel);
  flex: 0 0 232px;
  display: flex;
  /* 侧栏自身不滚动：过滤框常驻在顶（滚走后失去寻址入口），
     只有清单区滚动。flex 列 + min-height:0 是清单区能真正收缩的前提 */
  flex-direction: column;
  overflow: hidden;
}
.settings-nav-filter {
  /* 过滤框与清单之间不靠 padding-bottom 留白：把整块 padding 放到过滤框自身的
     外边距上，sticky 粘顶位的约束盒（分组 grid 区）不受影响，缝不复现 */
  flex: 0 0 auto;
  margin: var(--ink-sp-4) var(--ink-sp-3) 0;
}
.settings-nav-scroll {
  flex: 1 1 auto;
  min-height: 0;
  /* 纵向留白只留底部。滚动容器的 padding-top 会把 sticky 粘顶位一并下移（实测 top:0 落在
     内容盒顶而非边框盒顶），粘顶带上方留出一条与侧栏同色的透明缝：导航项滑到缝里会露出半截字，
     与带内分组标题叠成「文字重叠」（滚动时左上角可见）。首屏顶部留白改由首组 margin-top 提供
     （不用 padding，见下方首组规则的约束盒说明），滚起来后粘顶带紧贴滚动视口顶边，缝不存在 */
  padding: 0 0 var(--ink-sp-4);
  /* 分组后导航总高超过矮窗口：允许清单区纵向滚动，面板切换按钮常驻可达 */
  overflow-y: auto;
}
.settings-nav-empty {
  margin: var(--ink-sp-4);
  color: var(--ink-text-sub);
  font-size: var(--ink-fs-sm);
  text-align: center;
}
/* 版本号常驻侧栏底部：不随导航清单滚动（flex 0 0 auto，兄弟项 .settings-nav-scroll 才是可滚区） */
.settings-nav-footer {
  flex: 0 0 auto;
  padding: var(--ink-sp-2) var(--ink-sp-4);
  border-top: 1px solid var(--ink-line);
  color: var(--ink-text-sub);
  font-size: var(--ink-fs-xs);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.settings-nav-group {
  display: grid;
}
/* 首屏顶部留白用 margin 不用 padding：粘顶标题的约束盒是所在分组的 grid 区（= 分组内容盒），
   分组 padding-top 会把这条约束线下推同样的距离，标题最多只能贴到「视口顶 + padding」处，
   顶边透明缝原样复现。margin 只挪分组自身，约束线与分组边框盒顶重合，粘顶仍能贴到视口顶边 */
.settings-nav-group:first-child {
  margin-top: 10px;
}
.settings-nav-group + .settings-nav-group {
  margin-top: 10px;
}
.settings-nav-group-title {
  /* 侧栏纵向滚动时分组标题粘顶：滚到深处仍可见当前分组归属 */
  position: sticky;
  top: 0;
  z-index: 1;
  /* sticky 分组标题专用不透明色（token 注释明言此场景独占）：滚动行经标题下方会透字 */
  background: var(--ink-panel);
  padding: 5px 22px 6px;
  color: var(--ink-text-sub);
  font-size: var(--ink-fs-xs);
  font-weight: 600;
  letter-spacing: 0.05em;
  white-space: nowrap;
}
.settings-nav-item {
  display: flex;
  align-items: center;
  gap: 9px;
  min-width: 0;
  margin: 1px 4px 1px 12px;
  scroll-margin-top: 32px;
  padding: 7px 12px;
  border: none;
  border-radius: var(--ink-radius-pill);
  background: transparent;
  color: var(--ink-text-sub);
  font-size: var(--ink-fs-base);
  text-align: left;
  cursor: pointer;
  transition: background-color var(--ink-duration-fast) var(--ink-ease-out), color var(--ink-duration-fast) var(--ink-ease-out), transform var(--ink-duration-fast) var(--ink-ease-out);
  line-height: 1.5;
}
.settings-nav-item:hover {
  background-color: var(--ink-surface-hover);
  color: var(--ink-text);
}
.settings-nav-item.active {
  /* 胶囊选中态：强调浅底 + 强调文字（主色实心留给页面级主按钮，导航里出现第二个实心块会抢焦点） */
  background-color: var(--ink-accent-soft);
  color: var(--ink-accent);
  font-weight: 600;
}

.settings-nav-item:active {
  transform: scale(0.96);
}

/* 中等窄窗（侧栏布局保留，仅收窄侧栏）：侧栏纵向清单比横向平铺芯片带更利于扫读分组，
   20 项分组清单在 680px 高度内可滚动可达；排在其前的基础规则先失效 width/flex-basis */
@media (max-width: 900px) {
  .settings-nav {
    width: 176px;
    flex: 0 0 176px;
  }
  .settings-nav-item {
    padding: var(--ink-sp-1) var(--ink-sp-3);
  }
  .settings-nav-group-title {
    padding: var(--ink-sp-1) var(--ink-sp-3);
  }
}

/* 极端窄窗（<640px）才降级为单行横向滚动导航：隐藏分组标题、项不换行，
   横向滚动保证全部面板可达（纵向堆叠会吞掉内容区高度） */
@media (max-width: 639px) {
  .settings-nav {
    width: 100%;
    flex: 0 0 auto;
    border-right: none;
    border-bottom: 1px solid var(--ink-border);
  }
  /* 横向模式下过滤框与清单并排成一行：清单已横铺，过滤框再独占一行会白吃一档高度 */
  .settings-nav-filter {
    margin: var(--ink-sp-2) var(--ink-sp-3) 0;
  }
  .settings-nav-scroll {
    display: flex;
    flex-wrap: nowrap;
    align-items: center;
    gap: var(--ink-sp-1);
    padding: var(--ink-sp-2) var(--ink-sp-3);
    overflow-x: auto;
    overflow-y: hidden;
  }
  .settings-nav-group {
    display: contents;
  }
  .settings-nav-group-title {
    display: none;
  }
  .settings-nav-empty {
    margin: 0;
    white-space: nowrap;
  }
  .settings-nav-item {
    width: auto;
    margin: 0;
    white-space: nowrap;
    flex: 0 0 auto;
  }
}
</style>
