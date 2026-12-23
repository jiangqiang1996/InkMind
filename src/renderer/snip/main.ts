// 截图选择层轻量入口：不加载 Pinia/router，只挂载全屏选择组件并转发异常到主进程日志。
import { createApp } from 'vue'
import SnipOverlay from './SnipOverlay.vue'
import { reportRendererError as reportError } from '../utils/report-error'
import '../styles/variables.scss'

window.addEventListener('error', event => reportError('snip-overlay', event.error ?? event.message))
window.addEventListener('unhandledrejection', event => {
  reportError('snip-overlay', event.reason)
  event.preventDefault()
})

const app = createApp(SnipOverlay)
app.config.errorHandler = error => reportError('snip-overlay', error)
app.mount('#app')
