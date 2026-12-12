// 截图选择层轻量入口：不加载 Pinia/router，只挂载全屏选择组件并转发异常到主进程日志。
import { createApp } from 'vue'
import SnipOverlay from './SnipOverlay.vue'
import '../styles/variables.scss'

function reportError(source: string, error: unknown): void {
  try {
    const text = error instanceof Error ? (error.stack ?? error.message) : String(error)
    void window.inkmind.log.write('error', text, source).catch(() => {})
  } catch {
    // 日志桥不可用时静默：主进程有窗口加载失败与超时兜底
  }
}

window.addEventListener('error', event => reportError('snip-overlay', event.error ?? event.message))
window.addEventListener('unhandledrejection', event => {
  reportError('snip-overlay', event.reason)
  event.preventDefault()
})

const app = createApp(SnipOverlay)
app.config.errorHandler = error => reportError('snip-overlay', error)
app.mount('#app')
