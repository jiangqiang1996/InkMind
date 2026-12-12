// 贴图窗口轻量入口：只挂载图片与拖动/右键/关闭逻辑，不加载主应用。
import { createApp } from 'vue'
import PinWindow from './PinWindow.vue'
import '../styles/variables.scss'

function reportError(source: string, error: unknown): void {
  try {
    const text = error instanceof Error ? (error.stack ?? error.message) : String(error)
    void window.inkmind.log.write('error', text, source).catch(() => {})
  } catch {
    // 日志桥不可用时静默：主进程有贴图页就绪超时兜底
  }
}

window.addEventListener('error', event => reportError('pin-window', event.error ?? event.message))
window.addEventListener('unhandledrejection', event => {
  reportError('pin-window', event.reason)
  event.preventDefault()
})

const app = createApp(PinWindow)
app.config.errorHandler = error => reportError('pin-window', error)
app.mount('#app')
