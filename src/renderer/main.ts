import { createApp } from 'vue'
import { createPinia } from 'pinia'
import App from './App.vue'
import { isMac } from './utils/shortcut'
import { isImeComposing } from './utils/ime'
import { createAppRouter } from './router'
// variables.scss 的运行时 Token 输出已由 global.scss 的 @use 内联，勿再单独 import（否则 :root/暗色块/keyframes 重复输出两份）
import './styles/global.scss'
// 会话卡片披露行共享样式（ThinkCard / ToolCallCard / SubAgentCard / SubSessionView）
import './components/chat/cards/chat-cards.css'
import { truncateForForward } from './utils/log-truncate'
import { C } from '@shared/app-config'
import { initTheme } from './composables/useTheme'

// 主题两轴在 mount 前初始化：首帧即带正确 data-theme/data-palette，避免亮色壳闪一下再切暗色
initTheme()

// 15-logging 渲染层日志转发：console.* 与全局异常统一经 IPC 落盘到工作空间 logs/。
// 原始 console 行为保留；转发失败静默忽略（绝不产生可见 console 错误，e2e 套件会因渲染层报错而失败）。
// 截断上限与 main 侧拒绝上限（validation.logForwardedMaxLength/logMessageMaxLength）同在 defaults/constants.json 单源维护

/** 安全的参数序列化：对象 → JSON.stringify，失败回退 String()（Error 优先取 stack/message）；
 *  toJSON/toString 均抛异常的极端对象回退固定占位串——序列化发生在 forwardLog 的 try 之外
 *  （console 补丁体与 unhandledrejection 监听器内），此处抛错会违背「转发绝不产生可见错误」的不变量 */
function formatLogArg(value: unknown): string {
  try {
    if (typeof value === 'string') return value
    if (value instanceof Error) return value.stack ?? `${value.name}: ${value.message}`
    if (value && typeof value === 'object') {
      try {
        const serialized = JSON.stringify(value)
        return serialized ?? String(value)
      } catch {
        return String(value)
      }
    }
    return String(value)
  } catch {
    return '[不可序列化]'
  }
}

/** 转发一条日志到主进程（fire-and-forget，任何失败静默） */
function forwardLog(level: 'debug' | 'info' | 'warn' | 'error', message: string, source: string): void {
  try {
    const write = window.inkmind?.log?.write
    if (!write) return
    const text = truncateForForward(message)
    // invoke 返回的 promise 拒绝也不能泄漏为 unhandledrejection（否则转发失败会再次触发本文件的异常转发）
    Promise.resolve(write(level, text, source)).catch(() => {})
  } catch {
    // 预加载桥缺失/序列化异常时静默丢弃
  }
}

// console 方法 → 转发级别映射（log/info 同级；键为 Console 的方法名，索引安全）
const RENDERER_CONSOLE_LEVELS = {
  debug: 'debug',
  log: 'info',
  info: 'info',
  warn: 'warn',
  error: 'error'
} as const satisfies Record<'debug' | 'log' | 'info' | 'warn' | 'error', 'debug' | 'info' | 'warn' | 'error'>

for (const method of Object.keys(RENDERER_CONSOLE_LEVELS) as Array<keyof typeof RENDERER_CONSOLE_LEVELS>) {
  const level = RENDERER_CONSOLE_LEVELS[method]
  const original = console[method].bind(console)
  console[method] = (...args: unknown[]): void => {
    original(...args)
    forwardLog(level, args.map(formatLogArg).join(' '), 'console')
  }
}

// 全局未捕获异常/Promise 拒绝也以 error 级别转发（不影响浏览器默认上报行为）
window.addEventListener('error', (event) => {
  forwardLog('error', event.error instanceof Error ? (event.error.stack ?? event.error.message) : event.message, 'global-error')
})
window.addEventListener('unhandledrejection', (event) => {
  forwardLog('error', `未处理的 Promise 拒绝: ${formatLogArg(event.reason)}`, 'unhandled-rejection')
  event.preventDefault()
})

// Naive UI 组件由 unplugin-vue-components + NaiveUiResolver 按需自动注册，
// 不再需要全局注册或全量 CSS 引入（naive-ui 通过 css-in-js 注入样式）。
const app = createApp(App)
app.use(createPinia())
const router = createAppRouter()
app.use(router)
// macOS 作品窗口独占 Cmd+W 关闭标签；列表、欢迎页和设置页沿用系统关窗操作。
if (isMac) {
  window.addEventListener('keydown', event => {
    if (event.defaultPrevented || isImeComposing(event) || router.currentRoute.value.name === 'novel-workspace') return
    if (event.metaKey && !event.shiftKey && !event.altKey && !event.ctrlKey && event.key.toLowerCase() === 'w') {
      event.preventDefault()
      window.close()
    }
  })
}
// 白屏治理：Vue 渲染/生命周期错误默认经 console.error 上报（e2e 套件判负，且渲染树损毁时
// console 补丁链不可靠），统一接管为直落主进程日志；ErrorBoundary 捕获的视图级错误
// 返回 false 不再上抛至此，两级不重复上报。
app.config.errorHandler = (error) => {
  forwardLog('error', error instanceof Error ? (error.stack ?? error.message) : String(error), 'vue-error')
}
try {
  app.mount('#app')
} catch (error) {
  forwardLog('error', error instanceof Error ? (error.stack ?? error.message) : String(error), 'app-mount')
}

// 崩溃覆盖层文案经 preload 注入的 C() 读取（独立于样式表，色值豁免论证不覆盖文案）。
// C() 未初始化即抛，覆盖层本身是最后防线，try/catch 回退硬编码兜底文案
const CRASH_OVERLAY_TEXTS = (() => {
  try {
    return { message: C().uiMessages.crashOverlayMessage, reload: C().uiMessages.crashOverlayReload }
  } catch {
    return { message: '应用启动失败，请点击重新加载窗口。', reload: '重新加载窗口' }
  }
})()
// 根级渲染失败（App 模板/provider 装配抛错）后 #app 为空树，窗口停留纯背景 = 白屏：
// 纯 DOM 覆盖层给出中文说明 + 重载出口（不依赖已损毁的 Vue 树）
if (!document.getElementById('app')?.childElementCount) {
  const overlay = document.createElement('div')
  overlay.setAttribute('role', 'alert')
  // 崩溃覆盖层豁免「删 fallback」口径：本代码运行于样式表可能未加载/未生效的上下文，
  // fallback 必须硬编码尺寸与色值。色值经人工对账与 variables.scss 亮色 --ink-bg(#FAF6F0)/
  // --ink-text(#3D3528) 逐字一致（theme-sync.spec.ts 不覆盖 main.ts，与 global.scss 暗色字面量同款
  // 人工对账义务）；优先取 var(--ink-bg/--ink-text) token，暗色主题下由 :root token 生效，
  // 硬编码 fallback 仅在样式表彻底失效时兜底为亮色
  overlay.style.cssText = 'position:fixed;inset:0;z-index:2147483647;display:grid;place-items:center;'
    + 'background:var(--ink-bg,#FAF6F0);color:var(--ink-text,#3D3528);font:14px/1.7 system-ui,sans-serif;text-align:center;padding:24px;'
  const card = document.createElement('div')
  card.textContent = CRASH_OVERLAY_TEXTS.message
  card.style.cssText = 'max-width:420px;'
  const button = document.createElement('button')
  button.type = 'button'
  button.textContent = CRASH_OVERLAY_TEXTS.reload
  button.style.cssText = 'display:block;margin:16px auto 0;padding:8px 20px;border:1px solid currentColor;border-radius:8px;background:transparent;color:inherit;cursor:pointer;'
  button.addEventListener('click', () => window.location.reload())
  card.appendChild(button)
  overlay.appendChild(card)
  document.body.appendChild(overlay)
}

// 首屏就绪信号（白屏治理）：路由就绪（懒加载视图组件 chunk 已到）+ Vue 挂载 + DOM flush +
// 一帧 rAF（浏览器完成首次布局绘制）后通知主进程结束 show:false 门控显示窗口。
// 挂载失败路径（上方空树覆盖层）同样发信号：兜底覆盖层本身就是该窗口的最终内容，
// 不发会让窗口等满超时才显示。
// 可见性兜底：Chromium 对隐藏页面暂停帧调度，rAF 可能永不触发——而首帧门控恰发生在
// 窗口显示之前（show:false），等帧会空转到主进程 rendererReadyFallbackMs 兜底超时才显示；
// 隐藏态直接免等帧（此刻 Vue 已挂载、DOM 已 flush，绘制门控对不可见页面无观察意义）
void router.isReady()
  .then(() => new Promise<void>(resolve => {
    if (document.visibilityState === 'hidden') { resolve(); return }
    requestAnimationFrame(() => resolve())
  }))
  .then(() => { window.inkmind?.app?.rendererReady() })
  .catch(() => { window.inkmind?.app?.rendererReady() })
