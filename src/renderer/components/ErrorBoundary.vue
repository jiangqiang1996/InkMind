<script setup lang="ts">
// 视图级错误边界（白屏治理）：router-view 子树挂载/渲染、生命周期、watcher 与后代事件处理器
// 抛异常时（onErrorCaptured 的实际捕获范围，不止渲染期），把「整窗白屏」降级为
// 局部错误卡片（错误摘要 + 重试重挂）。onErrorCaptured 捕获后阻止异常继续上抛
// （返回 false），错误详情经 window.inkmind.log.write 直落主进程日志——渲染层 console.error
// 会被 e2e 套件判为失败，且 console 通道在渲染树损坏场景不可依赖。
import { describeThrown } from '../utils/errors'
import { ref, onErrorCaptured } from 'vue'
import { truncateForForward } from '../utils/log-truncate'

const failed = ref(false)
const failureMessage = ref('')
/** 重挂代数：failed 复位只让插槽重新渲染，出错时已建出的组件实例被 Vue 复用，
 *  同一 render 错误会立刻再次抛出（错误卡与崩溃交替）。给插槽套一层 :key 强制全新实例。 */
const remountGeneration = ref(0)

/** 重试：代数 +1 使插槽子树全新挂载（失败期插槽经 v-if 销毁，无残留状态） */
function retry() {
  remountGeneration.value += 1
  failed.value = false
  failureMessage.value = ''
}

onErrorCaptured((error) => {
  // 先置位 failed 再算详情：String(error) 对无原型对象（Object.create(null)）抛 TypeError，
  // 旧序会让错误边界在其要防御的边界场景（详情计算再抛）中自身失效、整窗白屏回归
  failed.value = true
  let detail: string
  try {
    detail = error instanceof Error ? (error.stack ?? error.message) : String(error)
    failureMessage.value = describeThrown(error)
  } catch {
    // 详情提取自身抛错（无 toString 的 exotic 对象）：卡片仍需可读占位，日志走类型名兜底
    detail = Object.prototype.toString.call(error)
    failureMessage.value = '不可描述的错误对象（详情见日志）'
  }
  // 直落主进程日志（fire-and-forget，桥缺失/失败静默）：console.error 会触发 e2e 渲染层报错判负。
  // 超长堆栈截断与 main.ts forwardLog 共用 utils/log-truncate 单一实现（主进程对超过
  // LOG_MESSAGE_MAX_LENGTH 的消息整体拒绝不落盘）
  const logged = truncateForForward(detail)
  try {
    void window.inkmind?.log?.write?.('error', `视图渲染异常: ${logged}`, 'error-boundary')?.catch?.(() => {})
  } catch { /* 桥不可用时静默 */ }
  return false
})
</script>

<template>
  <!-- v-if/v-else 必须成对落在根层：包装 div 只承担「重挂代数」这一层 key，
       display:contents 让布局完全透传（不留额外盒模型） -->
  <div v-if="!failed" :key="remountGeneration" class="error-boundary-slot">
    <slot />
  </div>
  <div v-else class="error-boundary" role="alert">
    <div class="error-boundary-card">
      <span class="error-boundary-mark" aria-hidden="true">墨</span>
      <h1>页面渲染出错</h1>
      <p class="error-boundary-detail">{{ failureMessage }}</p>
      <p class="error-boundary-hint">重试将重新挂载当前页面内容；详情已写入日志文件。</p>
      <button type="button" @click="retry">重试</button>
    </div>
  </div>
</template>

<style scoped>
.error-boundary-slot { display: contents; }
.error-boundary {
  height: 100%;
  display: grid;
  place-items: center;
  padding: var(--ink-sp-6);
}
.error-boundary-card {
  max-width: 520px;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: var(--ink-sp-3);
  padding: var(--ink-sp-7) var(--ink-sp-6);
  border: 1px solid var(--ink-line);
  border-radius: var(--ink-radius-xl);
  background: var(--ink-panel-raised);
  box-shadow: var(--ink-shadow-md);
  text-align: center;
}
.error-boundary-mark {
  display: grid;
  width: 52px;
  height: 52px;
  place-items: center;
  border: 1px solid var(--ink-line);
  border-radius: var(--ink-radius-xl);
  background: var(--ink-bg);
  color: var(--ink-accent);
  font-family: var(--ink-font-serif);
  font-size: var(--ink-fs-display);
  font-weight: 700;
}
.error-boundary-card h1 {
  color: var(--ink-text);
  font-size: var(--ink-fs-title);
  margin: 0;
}
.error-boundary-detail {
  margin: 0;
  color: var(--ink-text-sub);
  font-size: var(--ink-fs-sm);
  word-break: break-all;
  max-height: 5.2em; /* 长堆栈截断展示，完整内容已落日志 */
  overflow: hidden;
}
.error-boundary-hint {
  margin: 0;
  color: var(--ink-text-sub);
  font-size: var(--ink-fs-xs);
}
.error-boundary-card button {
  padding: var(--ink-sp-2) var(--ink-sp-5);
  border: 1px solid var(--ink-accent-line);
  border-radius: var(--ink-radius-md);
  background: var(--ink-accent-soft);
  color: var(--ink-text);
  cursor: pointer;
  font-size: var(--ink-fs-base);
}
.error-boundary-card button:hover {
  background: var(--ink-surface-hover);
  color: var(--ink-accent);
}
</style>
