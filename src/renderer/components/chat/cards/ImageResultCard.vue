<template>
  <!-- generate_image 工具结果卡：ToolCallCard 旁并列的缩略图网格（chat-cards.css token 对齐）。
       resultSummary = JSON.stringify({ files, model, warnings })（dsh-tools 契约）；
       摘要经主进程 toolSummaryMaxChars 截断，完整 JSON 解析失败时按 "path":"…" 模式抢救路径，
       两路都拿不到 path 时本卡不渲染（宿主回退纯 ToolCallCard） -->
  <div v-if="files.length" class="image-result-card">
    <button
      v-for="file in files"
      :key="file.path"
      type="button"
      class="image-result-item"
      :title="`在编辑区打开 ${file.path}`"
      @click="openImage(file)"
    >
      <span class="image-result-thumb">
        <img v-if="thumbs.get(file.path)" :src="thumbs.get(file.path)" :alt="fileName(file.path)" />
        <span v-else-if="thumbFailed.has(file.path)" class="image-result-thumb-failed" :title="`缩略图加载失败，点击仍可在编辑区打开 ${file.path}`">✕</span>
        <n-spin v-else size="small" />
      </span>
      <span class="image-result-name">{{ fileName(file.path) }}</span>
    </button>
  </div>
</template>

<script setup lang="ts">
import { computed, onUnmounted, reactive, watch } from 'vue'
import { NSpin } from 'naive-ui'
import type { ToolEventSummary } from '@shared/types'
import { useEditorStore } from '../../../stores/editor'
import { baseName as fileName } from '../../../utils/editor-paths'

const props = defineProps<{ tool: ToolEventSummary }>()
/** 截断抢救片段的最小 JSON 字符串反转义：抢救正则以原始文本截取，片段内保留 \\ \" \n \uXXXX 等
 *  转义序列，不反转义则含引号/反斜杠的路径与磁盘实际路径不符（缩略图兜底但点击打开的标签路径错误）。
 *  JSON.parse 成功路径由解析器自动反转义，无此问题；非法转义原样保留（抢救本就是容错通道） */
function unescapeJsonFragment(fragment: string): string {
  return fragment.replace(/\\(u[0-9a-fA-F]{4}|.)/g, (_match, esc: string) => {
    switch (esc[0]) {
      case 'u': return String.fromCharCode(parseInt(esc.slice(1), 16)) // 代理对两半各自转换后拼接，同样成立
      case 'n': return '\n'
      case 't': return '\t'
      case 'r': return '\r'
      case 'b': return '\b'
      case 'f': return '\f'
      case '"': return '"'
      case '\\': return '\\'
      case '/': return '/'
      default: return '\\' + esc
    }
  })
}
/** 从 resultSummary 解析生成文件路径：先整体 JSON.parse（契约形态），
 *  失败（主进程按 limits.toolSummaryMaxChars 截断的半截 JSON）时按 path 键模式抢救 */
const files = computed<Array<{ path: string }>>(() => {
  const raw = props.tool.resultSummary
  if (!raw) return []
  let list: Array<{ path: string }>
  try {
    const parsed = JSON.parse(raw) as { files?: Array<{ path?: unknown }> }
    if (Array.isArray(parsed?.files)) {
      list = parsed.files
        .filter((f): f is { path: string } => typeof f?.path === 'string' && f.path.length > 0)
        .map(f => ({ path: f.path }))
    } else {
      // files 键缺失/非数组（异形状契约）：与解析失败同口径走 path 键抢救
      throw new Error('files 字段缺失')
    }
  } catch {
    // 截断半截 JSON：走 path 键抢救
    list = []
    // 捕获组转义感知（(?:[^"\\]|\\.)）：含 \" 的路径不被转义引号提前截断，match[1] 再反转义还原磁盘路径
    for (const match of raw.matchAll(/"path"\s*:\s*"((?:[^"\\]|\\.)+)"/g)) list.push({ path: unescapeJsonFragment(match[1]) })
  }
  // 同批结果可含重复路径（主进程不保证去重）：v-for 以 path 作 key，重复 key 的 patch 行为未定义，
  // 按 path 去重保序（Set 记录已见路径）
  const seen = new Set<string>()
  return list.filter(item => (seen.has(item.path) ? false : (seen.add(item.path), true)))
})

/** 缩略图缓存（path → data URL）：挂载期按 files 拉取，Map 键不经原型链查找 */
const thumbs = reactive(new Map<string, string>())
/** 缩略图失败集合（path）：readImage 抛错或 success:false（文件超大/已删除）时记入，
 *  模板以错误占位替代永久 spin——点击打开图片标签的出口仍在，占位 title 说明失败原因 */
const thumbFailed = reactive(new Set<string>())
/** 同一批结果可能包含重复路径；请求在途期间需去重，避免重复 IPC 与无意义 base64 解码。 */
const thumbLoading = new Set<string>()
let disposed = false

const editor = useEditorStore()

/** 点击缩略图在编辑区打开图片预览标签（store 全局单例直调） */
function openImage(file: { path: string }): void {
  editor.openImageTab({ path: file.path, name: fileName(file.path) })
}

// 工具条目在 start 相位即挂卡（resultSummary 到 end 相位才就地写入）：watch files 而非 onMounted，
// 迟到结果同样触发缩略图拉取；已缓存路径跳过（同一卡片重复渲染不重复 IPC）
watch(files, list => {
  // 并发拉取（旧实现串行 for...await，n 张图 n 次顺序 IPC）：thumbLoading 已做在途去重，
  // 单图失败不影响其余（各自 try/catch 落 thumbFailed），Promise.all 只作汇合点
  void Promise.all(list.map(async file => {
    if (thumbs.has(file.path) || thumbFailed.has(file.path) || thumbLoading.has(file.path)) return
    thumbLoading.add(file.path)
    try {
      const resp = await window.inkmind.editor.readImage({ path: file.path })
      if (disposed) return
      if (resp.success) thumbs.set(file.path, `data:${resp.mediaType};base64,${resp.base64}`)
      else thumbFailed.add(file.path)
    } catch (e) {
      if (disposed) return
      console.warn('[ImageResultCard] 缩略图加载失败:', file.path, e)
      thumbFailed.add(file.path)
    } finally {
      thumbLoading.delete(file.path)
    }
  }))
}, { immediate: true })
onUnmounted(() => {
  disposed = true
  thumbLoading.clear()
})
</script>

<style scoped>
/* 卡片盒对齐 chat-cards.css .agent-card 口径（同 token 集）：面板底 + 圆角 + 分隔线描边 */
.image-result-card {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(88px, 1fr));
  gap: var(--ink-sp-2);
  margin: var(--ink-sp-1) 0;
  padding: var(--ink-sp-2);
  border: 1px solid var(--ink-line);
  border-radius: var(--ink-radius-md);
  background: var(--ink-panel-sub);
}
.image-result-item {
  display: flex;
  min-width: 0;
  flex-direction: column;
  align-items: center;
  gap: var(--ink-sp-1);
  padding: var(--ink-sp-1);
  border: 0;
  border-radius: var(--ink-radius-sm);
  background: transparent;
  color: inherit;
  cursor: pointer;
  transition: background var(--ink-duration-fast) var(--ink-ease-out);
}
.image-result-item:hover { background: var(--ink-surface-hover); }
.image-result-thumb {
  display: grid;
  width: 100%;
  aspect-ratio: 2 / 3;
  place-items: center;
  overflow: hidden;
  border: 1px solid var(--ink-line);
  border-radius: var(--ink-radius-sm);
  background: var(--ink-panel-raised);
}
.image-result-thumb img { width: 100%; height: 100%; object-fit: cover; }
.image-result-thumb-failed {
  display: grid;
  width: 100%;
  height: 100%;
  place-items: center;
  color: var(--ink-text-sub);
  font-size: var(--ink-fs-lg);
}
.image-result-name {
  max-width: 100%;
  overflow: hidden;
  color: var(--ink-text-sub);
  font-size: var(--ink-fs-micro);
  text-overflow: ellipsis;
  white-space: nowrap;
}
</style>
