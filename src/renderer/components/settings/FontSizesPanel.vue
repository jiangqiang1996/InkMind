<template>
  <div class="font-sizes-panel">
    <div v-if="store.loading && !store.loadedOnce" class="fs-loading"><n-skeleton text :repeat="3" /></div>
    <!-- 加载/重载失败：动作只能是「重新加载」——load 失败时 store 已把内存降级为出厂默认，
         此处若给「重新保存」（重发当前内存值）会把出厂默认整表写盘覆盖磁盘已保存字号 -->
    <n-alert v-else-if="loadError" :title="loadError" type="error" show-icon :closable="false">
      <template #default>
        <n-button size="small" :loading="store.loading" @click="reloadFromDisk()">{{ settingsUi.retry }}</n-button>
      </template>
    </n-alert>
    <template v-else>
      <p class="fs-hint">
        三个区域的字号互相独立，调整后即时生效并保存到当前工作空间。在小说窗口内按住 Ctrl 滚动鼠标滚轮，可分别缩放光标所在的区域。
      </p>
      <div v-for="row in rows" :key="row.area" class="fs-row">
        <div class="fs-row-label">
          <span class="fs-row-name">{{ row.label }}</span>
          <span class="fs-row-desc">{{ row.desc }}</span>
        </div>
        <div class="fs-row-control">
          <n-button size="small" quaternary :disabled="store.fontSizes[row.area] <= row.range.min" :aria-label="`缩小${row.label}字号`" @click="store.step(row.area, -1)">
            <n-icon size="16"><Minus /></n-icon>
          </n-button>
          <!-- n-slider 根节点为无 role 的 div，aria-label 挂在其上无效（不会到达 role=slider 的手柄）：
               以 role=group 包装层承载可访问名称，手柄的数值语义由其自带 aria-value* 提供 -->
          <div class="fs-slider" role="group" :aria-label="`${row.label}字号调整`">
            <n-slider
              :value="store.fontSizes[row.area]"
              :min="row.range.min"
              :max="row.range.max"
              :step="1"
              :tooltip="false"
              @update:value="(value: number) => store.setSize(row.area, value)"
            />
          </div>
          <n-button size="small" quaternary :disabled="store.fontSizes[row.area] >= row.range.max" :aria-label="`放大${row.label}字号`" @click="store.step(row.area, 1)">
            <n-icon size="16"><Plus /></n-icon>
          </n-button>
          <span class="fs-value" :style="{ fontSize: `${store.fontSizes[row.area]}px` }">{{ store.fontSizes[row.area] }}px</span>
          <n-button size="small" quaternary :disabled="store.fontSizes[row.area] === row.range.default" @click="store.resetArea(row.area)">恢复默认</n-button>
        </div>
      </div>
      <!-- 保存状态行：调整经防抖自动落盘（无显式保存按钮），saving 期间给出进行态提示 -->
      <div v-if="store.saving" class="fs-saving" role="status"><n-spin size="small" /><span>正在保存…</span></div>
      <!-- 落盘失败常驻提示：toast 会过期，此处保留错误与「重新保存」重试入口（重发当前内存值）；
           只认面板本地 saveError（store.error 为加载/保存共享槽，加载失败不得出现此按钮） -->
      <n-alert v-if="saveError" :title="saveError" type="error" show-icon :closable="false">
        <template #default>
          <n-button size="small" :loading="store.saving" @click="store.save()">重新保存</n-button>
        </template>
      </n-alert>
    </template>
  </div>
</template>

<script setup lang="ts">
import { shortcut } from '@renderer/utils/shortcut'
import { onMounted, onUnmounted, ref, watch } from 'vue'
import { Minus, Plus } from '@vicons/tabler'
import { C } from '@shared/app-config'
import { useFontSizeStore } from '../../stores/fontSize'
import { fontSizeRanges, type FontSizeArea } from '@shared/font-sizes'
import { useMessage, type MessageReactive } from 'naive-ui'

const store = useFontSizeStore()

const message = useMessage()
const settingsUi = C().settings.ui

/** 加载失败槽（面板本地）：store.error 是加载/保存共享槽，直接据此渲染「重新保存」
 *  会在加载失败（内存已被 store 降级为出厂默认）时把出厂默认整表写盘覆盖磁盘字号 */
const loadError = ref<string | null>(null)
/** 保存失败槽（面板本地）：由 saving 下降沿从 store.error 摘取（此刻 error 只可能是本次保存写入的） */
const saveError = ref<string | null>(null)

/** 从磁盘（重新）加载：挂载首载、跨窗口同步、失败重试共用。
 *  在途调整守卫（与 fontSize store 的 reload 内部守卫双层，契约见 stores/fontSize.ts hasUnsavedAdjustment）：
 *  本窗口存在未落盘调整（防抖窗口内）时跳过重载，否则磁盘旧值会覆盖用户刚做的调整 */
async function reloadFromDisk(): Promise<void> {
  if (store.hasUnsavedAdjustment) return
  await store.reload()
  // await 之后共享错误槽非空即本次加载失败（load 起始清槽、失败才写入）
  loadError.value = store.error
}

// 防抖落盘的结果反馈：saving 下降沿按 store.error 判定成败给出 toast（成功/失败同口径）；
// 连续调整会触发多次落盘，先销毁上一条结果提示再弹新的，避免 toast 堆叠刷屏
let saveToast: MessageReactive | null = null
watch(() => store.saving, (saving, prev) => {
  if (!prev || saving) return
  saveError.value = store.error
  saveToast?.destroy()
  saveToast = store.error
    ? message.error(`保存字号失败：${store.error}`, { duration: C().uiMessages.toastDurationMs })
    : message.success('字号设置已保存')
})

const ranges = fontSizeRanges()
const rows: Array<{ area: FontSizeArea; label: string; desc: string; range: (typeof ranges)[FontSizeArea] }> = [
  { area: 'sidebar', label: '左侧文件树', desc: '目录树与分区导航', range: ranges.sidebar },
  { area: 'editor', label: '编辑区正文', desc: shortcut('写作正文（Ctrl+= / Ctrl+- 同口径）'), range: ranges.editor },
  { area: 'timeline', label: '底部版本时间轴', desc: '版本历史列表与行内差异预览', range: ranges.timeline },
]

// 其他窗口（小说窗口 Ctrl+滚轮）改动字号后本面板跟随刷新
let unsubscribe: (() => void) | undefined

onMounted(() => {
  // 面板重挂载时保留上次保存失败的可见错误与重试入口（store 仍持未落盘调整；不重试也不会静默丢失）
  if (store.loadedOnce && store.hasUnsavedAdjustment && store.error) saveError.value = store.error
  if (!store.loadedOnce) void reloadFromDisk()
  unsubscribe = window.inkmind.settings.onRendererConfigChanged(payload => {
    if (payload.kind === 'fontSizes') void reloadFromDisk()
  })
})

onUnmounted(() => {
  unsubscribe?.()
  // 面板关闭时冲刷防抖窗口内的最后一次调整
  store.flush()
})
</script>

<style scoped>
.font-sizes-panel { display: grid; gap: var(--ink-sp-4); }
.fs-loading { padding: var(--ink-sp-2) 0; }
.fs-saving { display: flex; align-items: center; gap: var(--ink-sp-2); color: var(--ink-text-sub); font-size: var(--ink-fs-sm); }
.fs-hint { margin: 0; color: var(--ink-text-sub); font-size: var(--ink-fs-lg); line-height: 1.6; }
.fs-row { display: flex; align-items: center; gap: var(--ink-sp-4); padding: var(--ink-sp-3) var(--ink-sp-2); border-bottom: 1px solid var(--ink-border-light); }
.fs-row:last-child { border-bottom: none; }
.fs-row-label { display: grid; flex: 0 0 14em; gap: var(--ink-sp-0); }
.fs-row-name { color: var(--ink-text); font-size: var(--ink-fs-lg); font-weight: 600; }
.fs-row-desc { color: var(--ink-text-sub); font-size: var(--ink-fs-sm); }
.fs-row-control { display: flex; min-width: 0; flex: 1; align-items: center; gap: var(--ink-sp-2); }
.fs-slider { min-width: 120px; flex: 1; }
.fs-value { flex: 0 0 auto; min-width: 3.6em; color: var(--ink-text); font-variant-numeric: tabular-nums; text-align: right; }
/* 堆叠断点提到 1000px：960px 档标签列 14em + 控件链会挤占滑杆到 ~200px，操作精度差；与 ProviderCard 卡片堆叠断点同档 */
@media (max-width: 1000px) { .fs-row { flex-direction: column; align-items: stretch; } .fs-row-label { flex: 0 0 auto; } }
</style>
