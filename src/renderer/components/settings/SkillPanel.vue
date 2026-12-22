<template>
  <div class="skill-panel">
    <!-- 技能管理：三段可执行事实（怎么装 / 开关含义 / 去哪配绑定），不解释「技能是什么」这类概念 -->
    <n-alert type="info" :closable="false" show-icon>
      <p class="skill-intro">{{ ui.intro }}</p>
      <p class="skill-intro">{{ ui.hintOff }}</p>
      <p class="skill-intro">{{ ui.hintBinding }}</p>
    </n-alert>

    <div class="skill-toolbar">
      <!-- 计数仅 loaded 态渲染：加载中/失败时 skills 为空数组，显示 0 会误报「尚未安装」 -->
      <span class="skill-toolbar-title">{{ toolbarCount }}</span>
      <div class="skill-toolbar-actions">
        <n-button size="small" quaternary :loading="store.skillsState === 'loading'" @click="store.loadSkills">
          {{ ui.reload }}
        </n-button>
        <n-button type="primary" size="small" :loading="store.installing" @click="handleInstall">{{ ui.installFromDir }}</n-button>
      </div>
    </div>

    <CategoryTabs
      v-if="store.skillsState === 'loaded' && store.skills.length > 0"
      v-model="activeCategory"
      :tabs="categoryTabs"
      test-id-prefix="skill-category"
    />

    <div v-if="store.skillsState === 'loading'" class="skill-loading"><n-skeleton text :repeat="3" /></div>
    <div v-else-if="store.skillsState === 'error'" class="skill-error">
      <n-alert :title="store.skillsError || ui.loadFailed" type="error" show-icon />
      <n-button size="small" @click="store.loadSkills">{{ settingsUi.retry }}</n-button>
    </div>
    <div v-else-if="store.skills.length === 0" class="skill-empty">
      <p>{{ ui.emptyTitle }}</p>
      <p class="skill-empty-hint">{{ ui.emptyHint }}</p>
    </div>
    <div v-else class="skill-list">
      <!-- 按通用/全局/小说/剧本四类划分展示（标签页切换；设置页只分类展示，实际加载由运行时按代理领域隔离） -->
      <section
        v-for="section in groupedSkills"
        v-show="section.kind === activeCategory"
        :key="section.kind"
        class="skill-category-section"
        :data-testid="`skill-category-${section.kind}`"
      >
        <h3 class="skill-category-title">
          {{ fill(ui.categoryCount, '{label}', ui.categories[section.kind]).replace('{count}', String(section.skills.length)) }}
        </h3>
        <p v-if="section.skills.length === 0" class="skill-category-empty">暂无{{ ui.categories[section.kind] }}</p>
        <div
          v-for="skill in section.skills"
          :key="skill.id"
          class="skill-item"
          :class="{ 'skill-item-off': skill.disabledState === 'off' }"
          :data-testid="`skill-row-${skill.id}`"
        >
          <div class="skill-info">
            <div class="skill-name">
              {{ skill.name }}
              <span class="skill-id">{{ skill.id }}</span>
              <n-tag v-if="skill.version" size="tiny" :bordered="false">v{{ skill.version }}</n-tag>
            </div>
            <div class="skill-desc">{{ skill.description || '（无描述）' }}</div>

            <p v-if="skill.disabledState === 'off'" class="skill-state-hint">{{ ui.stateOff }}</p>

            <!-- 作用面相近的两个技能同时启用时给出收敛入口：点一下就关掉另一个 -->
            <p v-if="overlapHint(skill)" class="skill-overlap-hint">
              {{ fill(ui.overlapHint, '{other}', overlapHint(skill)!) }}
              <n-button
                size="tiny"
                quaternary
                type="warning"
                :loading="overlapDisabling(skill)"
                :disabled="overlapDisabling(skill)"
                :data-testid="`skill-overlap-disable-${overlapTargetId(skill)}`"
                @click="handleOverlapDisable(skill)"
              >
                {{ fill(ui.overlapAction, '{other}', overlapHint(skill) ?? '') }}
              </n-button>
            </p>
          </div>

          <div class="skill-actions">
            <!-- 目录入口：弹窗内浏览该技能包的实时目录树与只读文件内容 -->
            <n-button
              size="small"
              quaternary
              :data-testid="`skill-browser-${skill.id}`"
              @click="openBrowser(skill)"
            >
              {{ ui.browserButton }}
            </n-button>
            <!-- 开关即状态：关停的可以恢复启用，恢复即落盘（无凭据闸门） -->
            <n-tooltip :disabled="skill.disabledState !== 'off'">
              <template #trigger>
                <span>
                  <n-switch
                    :value="skill.disabledState === 'on'"
                    :loading="store.disablingSkillIds.has(skill.id)"
                    :disabled="store.disablingSkillIds.has(skill.id)"
                    :aria-label="`${skill.name} 启用状态`"
                    :data-testid="`skill-switch-${skill.id}`"
                    @update:value="(value: boolean) => handleToggle(skill, value)"
                  />
                </span>
              </template>
              {{ ui.stateOffTooltip }}
            </n-tooltip>
            <!-- 卸载恒开：装了就能删 -->
            <n-popconfirm @positive-click="handleUninstall(skill)">
              <template #trigger>
                <n-button
                  size="small"
                  quaternary
                  type="error"
                  :loading="uninstallingId === skill.id"
                  :disabled="uninstallingId !== null"
                  :data-testid="`skill-uninstall-${skill.id}`"
                >
                  {{ ui.uninstall }}
                </n-button>
              </template>
              {{ fill(ui.uninstallConfirm, '{name}', skill.name) }}
            </n-popconfirm>
          </div>
        </div>
      </section>
    </div>

    <!-- 技能目录弹窗：入口在各技能行右侧「目录」，弹窗内左树右只读编辑器（IDEA 项目树形态）。
         手动放进工作空间技能目录的技能包同样出现在树上（目录枚举，无注册步骤）。 -->
    <n-modal
      :show="browserShow"
      preset="card"
      :title="browserTitle"
      :aria-label="browserTitle"
      class="ink-modal-2xl"
      @update:show="(value: boolean) => { browserShow = value }"
    >
      <div class="skill-explorer" data-testid="skill-explorer">
        <div class="skill-explorer-head">
          <span v-if="treeTruncated" class="skill-explorer-truncated">{{ ui.truncated }}</span>
          <n-button size="tiny" quaternary :loading="treeLoading" data-testid="skill-tree-refresh" @click="loadTree">
            {{ ui.refresh }}
          </n-button>
        </div>
        <div class="skill-explorer-body">
          <div class="skill-explorer-tree">
            <n-spin :show="treeLoading">
              <n-tree
                v-if="browserTreeData.length > 0"
                :data="browserTreeData"
                :selected-keys="selectedKeys"
                :render-label="renderTreeLabel as never"
                block-line
                selectable
                expand-on-click
                :default-expanded-keys="defaultExpandedKeys"
                :on-update:selected-keys="handleSelect"
                data-testid="skill-tree"
              />
              <p v-else-if="!treeLoading" class="skill-explorer-empty">{{ ui.treeEmpty }}</p>
            </n-spin>
          </div>
          <div class="skill-explorer-editor" data-testid="skill-file-editor">
            <div class="skill-explorer-editor-head">
              <span class="skill-explorer-file">{{ activeFilePath || ui.editorTitle }}</span>
              <span v-if="activeFileSize" class="skill-explorer-size">{{ activeFileSize }}</span>
            </div>
            <n-input
              v-if="activeFileContent !== null"
              :value="activeFileContent"
              type="textarea"
              readonly
              :autosize="{ minRows: 12, maxRows: 28 }"
              class="skill-file-content"
              data-testid="skill-file-content"
            />
            <p v-else class="skill-explorer-empty">{{ ui.editorEmpty }}</p>
          </div>
        </div>
      </div>
    </n-modal>
  </div>
</template>

<script setup lang="ts">
import { computed, h, onMounted, onUnmounted, ref } from 'vue'
import { useMessage, NTag } from 'naive-ui'
import { C } from '@shared/app-config'
import { replacePlaceholder } from '@shared/text-template'
import { CAPABILITY_CATEGORIES, skillDomainOf, type CapabilityCategory } from '@shared/work-kind'
import { useSettingsStore } from '../../stores/settings'
import { describeThrown } from '../../utils/errors'
import type { SkillManifest, SkillTreeNode } from '@shared/types/skills'
import CategoryTabs from './CategoryTabs.vue'

/** 占位符填充（shared 单源 replacePlaceholder 的本面板别名） */
const fill = replacePlaceholder

const store = useSettingsStore()
const message = useMessage()
// 界面文案真源 defaults/constants.json skills.ui（禁硬编码）
const ui = C().skills.ui
const settingsUi = C().settings.ui

// 卸载进行中状态：popconfirm 关闭后按钮仍需禁用，防止重复卸载请求。
// 现状固化：安装互斥走 store.installing、卸载互斥为本组件局部 ref，互斥真源不同层——
// 卸载在途态下沉 store 需改 stores/settings.ts（本簇禁改文件），组件侧无法闭环；
// 单面板消费下局部态已足够防重入，待 store 簇补 uninstallingId 后迁移
const uninstallingId = ref<string | null>(null)

const toolbarCount = computed(() =>
  store.skillsState === 'loaded' ? fill(ui.count, '{count}', String(store.skills.length)) : ui.loading,
)

/** 技能分类标签（顺序固定：通用 / 全局 / 小说 / 剧本） */
const activeCategory = ref<CapabilityCategory>('novel')
const categoryTabs = computed(() => CAPABILITY_CATEGORIES.map(id => ({
  id,
  label: ui.categories[id],
})))

/** 技能按通用/全局/小说/剧本四类分组：设置页展示全部，不按当前作品过滤 */
const groupedSkills = computed(() => CAPABILITY_CATEGORIES.map(kind => ({
  kind,
  skills: store.skills.filter(skill => skillDomainOf(skill.projectKind) === kind),
})))

/** 作用面相近的技能对：id → 提示里点名的另一个技能 id。
 *  数据源 = 各技能 description 里的能力声明（去AI味 / 模型腔 / AI 味），
 *  宿主不维护互斥关系表——用户自行关停是唯一裁决点，这里只负责把重复事实摆到眼前 */
const OVERLAP_KEYWORDS = ['去ai味', '模型腔', 'ai 味', 'ai味']

function overlaps(skill: SkillManifest): boolean {
  const text = `${skill.name} ${skill.description}`.toLowerCase()
  return OVERLAP_KEYWORDS.some(word => text.includes(word))
}

/** 当前已启用且同样作用面相近的其它技能：取第一个作为收敛目标。
 *  两侧都必须处于 on：重复处理只发生在两者同时在跑时。缺密钥（needs-key）的技能
 *  本就没进系统，让用户去关掉一个没在跑的东西是误导，故不出提示。
 *  返回 id 而非展示名：展示名可重复（外部技能包可自取同名），按名反查会关错对象 */
function overlapTargetId(skill: SkillManifest): string | undefined {
  if (skill.disabledState !== 'on' || !overlaps(skill)) return undefined
  const domain = skillDomainOf(skill.projectKind)
  return store.skills.find(
    other => other.id !== skill.id
      && skillDomainOf(other.projectKind) === domain
      && other.disabledState === 'on'
      && overlaps(other),
  )?.id
}

/** 提示文案里点名的另一个技能展示名（按 id 取，避免同名歧义） */
function overlapTargetName(skill: SkillManifest): string | undefined {
  const id = overlapTargetId(skill)
  return id === undefined ? undefined : store.skills.find(other => other.id === id)?.name
}

/** 收敛入口的在途态：目标技能的停用提交是否在途（逐技能锁，见 settings store 同名守卫） */
function overlapDisabling(skill: SkillManifest): boolean {
  const id = overlapTargetId(skill)
  return id !== undefined && store.disablingSkillIds.has(id)
}

function overlapHint(skill: SkillManifest): string | undefined {
  return overlapTargetName(skill)
}

// ── 技能目录弹窗（左树右只读编辑器）：入口在各技能行右侧「目录」按钮 ──
const treeData = ref<SkillTreeNode[]>([])
const treeLoading = ref(false)
const treeTruncated = ref(false)
const selectedKeys = ref<string[]>([])
const activeFileContent = ref<string | null>(null)
const activeFilePath = ref('')
const activeFileSize = ref('')
const browserShow = ref(false)
const browserSkill = ref<SkillManifest | null>(null)

/** 弹窗内只装当前技能的子树：树快照按根键过滤（快照只回结构与体量，无文件内容） */
const browserTreeData = computed(() =>
  browserSkill.value ? treeData.value.filter(node => node.key === browserSkill.value?.id) : [],
)

const defaultExpandedKeys = computed(() =>
  browserTreeData.value.filter(node => node.kind === 'skill').map(node => node.key),
)

const browserTitle = computed(() =>
  fill(ui.browserTitle, '{name}', browserSkill.value?.name ?? ''),
)

/** 打开目录弹窗：换技能即换子树，编辑器选中态一并清空；树在此刻现读（即装即见） */
function openBrowser(skill: SkillManifest): void {
  browserSkill.value = skill
  browserShow.value = true
  resetEditor()
  void loadTree()
}

function formatSize(bytes: number | undefined): string {
  if (bytes === undefined) return ''
  if (bytes < 1024) return `${bytes} B`
  return `${(bytes / 1024).toFixed(1)} KB`
}

/** 树节点渲染：文件按文本/非文本区分图标语义，非文本不给选中（只读编辑器只读文本）。
 *  data-key = 节点 key（技能 id 或 `技能id/包内相对路径`），是 e2e 精确定位节点的稳定锚点。 */
function renderTreeLabel({ option }: { option: SkillTreeNode }): ReturnType<typeof h> {
  if (option.kind === 'file') {
    const suffix = option.size !== undefined ? `  ${formatSize(option.size)}` : ''
    const label = option.text === false
      ? `${option.label}${suffix}（${ui.unsupportedShort}）`
      : `${option.label}${suffix}`
    return h('span', { class: option.text === false ? 'skill-tree-label skill-tree-label-dim' : 'skill-tree-label', 'data-key': option.key }, label)
  }
  if (option.kind === 'skill') {
    return h('span', { class: 'skill-tree-label', 'data-key': option.key }, [
      h('span', { class: 'skill-tree-skill-name' }, option.label),
      option.skill?.disabledState === 'off'
        ? h(NTag, { size: 'tiny', bordered: false, type: 'default' }, () => ui.stateOffShort)
        : null,
    ])
  }
  return h('span', { class: 'skill-tree-label', 'data-key': option.key }, option.label)
}

async function loadTree(): Promise<void> {
  treeLoading.value = true
  try {
    const snapshot = await window.inkmind.skills.tree()
    treeData.value = snapshot.skills ?? []
    treeTruncated.value = snapshot.truncated === true
    // 已选文件被删/被卸载：清空右侧编辑器，避免展示陈旧内容
    if (selectedKeys.value.length > 0 && !findNode(treeData.value, selectedKeys.value[0])) {
      resetEditor()
    }
  } catch (error) {
    treeData.value = []
    message.error(describeThrown(error) || ui.treeLoadFailed)
  } finally {
    treeLoading.value = false
  }
}

function findNode(nodes: SkillTreeNode[], key: string): SkillTreeNode | undefined {
  for (const node of nodes) {
    if (node.key === key) return node
    if (node.children) {
      const hit = findNode(node.children, key)
      if (hit) return hit
    }
  }
  return undefined
}

/** 读取世代：慢盘/大文件读取在途时用户可继续点其它文件或切换技能，后发请求/重置胜出；
 *  旧响应不得覆盖新选中项（旧实现直接拒绝在途期点击，且选中态要等读回才更新，
 *  用户看到的是「点了没反应」） */
let readSeq = 0
function resetEditor(): void {
  // 作废在途读文件响应：切换技能/清空选中后，旧技能的迟到内容不得写进新技能的编辑器
  readSeq += 1
  selectedKeys.value = []
  activeFileContent.value = null
  activeFilePath.value = ''
  activeFileSize.value = ''
}

async function handleSelect(keys: string[]): Promise<void> {
  const key = keys[0]
  if (!key) return
  const node = findNode(treeData.value, key)
  if (!node || node.kind !== 'file') return
  if (node.text === false) {
    resetEditor()
    message.warning(ui.unsupported)
    return
  }
  const seq = ++readSeq
  // 选中态先行：慢盘读取时树上的高亮必须立刻跟随点击（内容仍留旧值直到读回）
  const previousSelection = selectedKeys.value
  selectedKeys.value = [key]
  try {
    const result = await window.inkmind.skills.readFile({ skillId: node.key.split('/')[0], path: node.path })
    if (seq !== readSeq) return
    activeFileContent.value = result.content
    activeFilePath.value = node.path
    activeFileSize.value = formatSize(node.size)
  } catch (error) {
    if (seq !== readSeq) return
    selectedKeys.value = previousSelection
    message.error(describeThrown(error) || ui.fileReadFailed)
  }
}

/** 技能集合变化（应用内安装/卸载/创建，或外部把技能包直接放进技能目录）后清单与目录树一起刷新：
 *  树常备最新快照，行内「目录」弹窗打开即现数据，无需等读取。 */
let unsubscribeConfigChanged: (() => void) | null = null



onMounted(() => {
  void store.loadSkills()
  void loadTree()
  unsubscribeConfigChanged = window.inkmind.settings.onRendererConfigChanged(payload => {
    if (payload.kind !== 'skillBindings') return
    void store.loadSkills()
    void loadTree()
  })
})

onUnmounted(() => {
  unsubscribeConfigChanged?.()
})

async function handleToggle(skill: SkillManifest, nextEnabled: boolean) {
  const result = await store.setSkillDisabled(skill.id, !nextEnabled)
  if (!result.ok && result.message) message.error(result.message)
}

async function handleOverlapDisable(skill: SkillManifest) {
  // 按 id 定位收敛目标：展示名可重复，按名反查会关到别的技能上
  const targetId = overlapTargetId(skill)
  if (!targetId) return
  const result = await store.setSkillDisabled(targetId, true)
  if (!result.ok && result.message) message.error(result.message)
}

async function handleInstall() {
  const result = await store.installSkills()
  if (result.ok) message.success(result.message)
  // 取消选择目录时静默（store 返回 cancelled 标志），仅真实失败弹错误提示
  else if (!result.cancelled) message.error(result.message ?? ui.toggleFailed)
  await loadTree()
}

async function handleUninstall(skill: SkillManifest) {
  if (uninstallingId.value !== null) return
  uninstallingId.value = skill.id
  try {
    const result = await store.uninstallSkillById(skill.id, skill.name)
    if (result.ok) message.success(fill(ui.uninstalled, '{name}', skill.name))
    else message.error(result.message)
  } finally {
    uninstallingId.value = null
  }
  await loadTree()
}
</script>

<style scoped>
.skill-panel { display: grid; gap: var(--ink-sp-4); }
.skill-intro { margin: 0; }
.skill-intro + .skill-intro { margin-top: var(--ink-sp-1); }
.skill-toolbar { display: flex; align-items: center; justify-content: space-between; gap: var(--ink-sp-3); }
.skill-toolbar-title { font-weight: 600; font-size: var(--ink-fs-base); color: var(--ink-text); white-space: nowrap; }
.skill-toolbar-actions { display: flex; align-items: center; gap: var(--ink-sp-2); }
.skill-loading { padding: var(--ink-sp-2) 0; }
.skill-error { display: grid; gap: var(--ink-sp-2); }
.skill-empty { color: var(--ink-text-sub); font-size: var(--ink-fs-sm); display: grid; gap: var(--ink-sp-1); }
.skill-list { display: grid; gap: var(--ink-sp-4); }
.skill-category-section { display: grid; gap: var(--ink-sp-2); }
.skill-category-title { margin: 0; font-size: var(--ink-font-md); font-weight: 600; color: var(--ink-text-secondary); }
.skill-category-empty { margin: 0; padding: var(--ink-sp-2) var(--ink-sp-3); color: var(--ink-text-tertiary); font-size: var(--ink-font-sm); border: 1px dashed var(--ink-border-light); border-radius: var(--ink-radius-md); }
.skill-item { display: flex; align-items: flex-start; gap: var(--ink-sp-3); padding: var(--ink-sp-3); border: 1px solid var(--ink-border-light); border-radius: var(--ink-radius-md); background: var(--ink-panel-raised); }
/* 行整体不可点击（仅开关与行内控件可交互）：不设 hover 反馈（悬停态只属于可交互元素） */
/* 关停态：整行弱化，开关位置不变 —— 停用态由开关视觉 + 说明行共同承载 */
.skill-item-off { opacity: 0.55; }
.skill-info { display: flex; flex-direction: column; gap: var(--ink-sp-1); min-width: 0; flex: 1; }
.skill-name { font-size: var(--ink-fs-base); font-weight: 600; color: var(--ink-text); display: inline-flex; align-items: center; gap: var(--ink-sp-2); }
.skill-id { font-family: var(--ink-font-mono); color: var(--ink-text-sub); font-size: var(--ink-fs-xs); font-weight: 400; }
.skill-desc { color: var(--ink-text-sub); font-size: var(--ink-fs-sm); }
.skill-state-hint { margin: 0; color: var(--ink-text-sub); font-size: var(--ink-fs-xs); }
.skill-overlap-hint { margin: 0; color: var(--ink-warning); font-size: var(--ink-fs-xs); display: flex; align-items: center; gap: var(--ink-sp-1); flex-wrap: wrap; }
.skill-actions { display: flex; align-items: center; gap: var(--ink-sp-2); flex: 0 0 auto; padding-top: 2px; }

/* 技能目录弹窗体：左树右编辑器（IDEA 项目树形态；树只回结构，内容按需单文件读取）。
   弹窗高度随视口收敛（height: min(60vh, 560px)），树与编辑器各自内滚，不撑破卡片 */
.skill-explorer { display: grid; gap: var(--ink-sp-2); }
.skill-explorer-head { display: flex; align-items: center; justify-content: flex-end; gap: var(--ink-sp-2); }
.skill-explorer-truncated { color: var(--ink-warning); font-size: var(--ink-fs-xs); }
.skill-explorer-body { display: grid; grid-template-columns: minmax(200px, 300px) 1fr; gap: var(--ink-sp-3); height: min(60vh, 560px); }
.skill-explorer-tree { overflow: auto; min-height: 0; border: 1px solid var(--ink-border-light); border-radius: var(--ink-radius-sm); background: var(--ink-panel); padding: var(--ink-sp-2); }
.skill-explorer-empty { color: var(--ink-text-sub); font-size: var(--ink-fs-sm); margin: var(--ink-sp-2) 0; }
.skill-tree-label { display: inline-flex; align-items: center; gap: var(--ink-sp-1); font-size: var(--ink-fs-sm); }
.skill-tree-label-dim { color: var(--ink-text-sub); }
.skill-tree-skill-name { font-weight: 600; }
.skill-explorer-editor { display: flex; flex-direction: column; gap: var(--ink-sp-2); min-width: 0; min-height: 0; overflow: auto; border: 1px solid var(--ink-border-light); border-radius: var(--ink-radius-sm); background: var(--ink-panel); padding: var(--ink-sp-2); }
.skill-explorer-editor-head { display: flex; align-items: center; justify-content: space-between; gap: var(--ink-sp-2); }
.skill-explorer-file { font-family: var(--ink-font-mono); font-size: var(--ink-fs-xs); color: var(--ink-text); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.skill-explorer-size { font-size: var(--ink-fs-xs); color: var(--ink-text-sub); white-space: nowrap; }
.skill-file-content :deep(textarea) { font-family: var(--ink-font-mono); font-size: var(--ink-fs-xs); }
</style>
