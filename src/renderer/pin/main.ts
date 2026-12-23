// 贴图窗口轻量入口：只挂载图片与拖动/右键/关闭逻辑，不加载主应用。
import { createApp } from 'vue'
import PinWindow from './PinWindow.vue'
import { reportRendererError as reportError } from '../utils/report-error'
import '../styles/variables.scss'

window.addEventListener('error', event => reportError('pin-window', event.error ?? event.message))
window.addEventListener('unhandledrejection', event => {
  reportError('pin-window', event.reason)
  event.preventDefault()
})

const app = createApp(PinWindow)
app.config.errorHandler = error => reportError('pin-window', error)
app.mount('#app')
