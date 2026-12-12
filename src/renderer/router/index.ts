import { createRouter, createWebHashHistory, type RouteRecordRaw, type Router } from 'vue-router'
import { C, compiledRegex, appTitlePrefix } from '@shared/app-config'

// 路由表（01-workspace ui-ux.md §2 + 02-editor ui-ux.md §2 + 07-settings ui-ux.md §3）
// hash 模式适配 Electron file:// 协议。
// 工厂形式：模块顶层不读 C()（测试/非渲染环境 import 不抛）；main.ts 在应用装配时创建实例。

// ── 首次使用门禁（强制先选工作空间）──────────────────────────────
// 工作空间配置状态三态缓存：'unknown' 未探测 / 'ready' 已配置 / 'none' 未配置。
// 每次导航都发 getPath IPC 会拖慢路由切换，首探后缓存；WelcomeView 设置成功后
// 经 markWorkspaceReady 置 'ready'（迁移 IPC 已落盘，无需再探测）。
// 主进程侧迁移（设置窗口）伴随窗口重建，新窗口重新探测，缓存不会过期失真。
type WorkspaceState = 'unknown' | 'ready' | 'none'
let workspaceState: WorkspaceState = 'unknown'

/** WelcomeView 完成首次工作空间设置后调用：门禁缓存置就绪，放行后续导航 */
export function markWorkspaceReady(): void {
  workspaceState = 'ready'
}

function safeWriteLog(level: 'debug' | 'info' | 'warn' | 'error', message: string, source: string): void {
  try {
    const write = window.inkmind?.log?.write
    if (typeof write === 'function') Promise.resolve(write(level, message, source)).catch(() => {})
  } catch {
    // 日志桥失败不能阻断路由门禁或错误页。
  }
}

export function createAppRouter(): Router {
  // 路由标题真源 defaults/constants.json routes.titles（与 main 窗口标题同源）
  const titles = C().routes.titles
  const routes: RouteRecordRaw[] = [
    {
      path: '/',
      name: 'novel-list',
      component: () => import('@renderer/views/NovelListView.vue'),
      meta: { title: titles.novelList, requiresWorkspace: true }
    },
    {
      path: C().routes.welcome,
      name: 'welcome',
      component: () => import('@renderer/views/WelcomeView.vue'),
      meta: { title: titles.welcome, requiresWorkspace: false }
    },
    {
      path: `${C().routes.novelPrefix}:id`,
      name: 'novel-workspace',
      component: () => import('@renderer/views/NovelWorkspaceView.vue'),
      meta: { title: titles.novelWorkspace, requiresWorkspace: true }
    },
    {
      path: C().routes.settings,
      name: 'settings',
      component: () => import('@renderer/views/SettingsView.vue'),
      meta: { title: titles.settings, requiresWorkspace: true }
    },
    // 兜底路由：未定义路径重定向首页（hash 路由下避免渲染空白页）
    {
      path: '/:pathMatch(.*)*',
      redirect: '/'
    }
  ]

  const router = createRouter({
    history: createWebHashHistory(),
    routes
  })

  router.beforeEach(async (to) => {
    if (workspaceState === 'unknown') {
      try {
        const result = await window.inkmind.workspace.getPath()
        workspaceState = typeof result?.path === 'string' && result.path ? 'ready' : 'none'
      } catch (error) {
        // 探测失败按已配置放行（fail-open）：主进程 getPath 失败属引导级故障，
        // 误判 'none' 会把老用户锁进首次导航；列表页自有 pathStatus='error' 错误态+重试出口。
        // 留痕供日志文件定位（AGENTS.md 规则 2）
        workspaceState = 'ready'
        safeWriteLog('error', `路由门禁探测失败（按已配置放行）: ${error instanceof Error ? error.message : String(error)}`, 'router-gate')
      }
    }
    if (workspaceState === 'none' && to.meta.requiresWorkspace !== false) {
      return { name: 'welcome' }
    }
    if (workspaceState === 'ready' && to.name === 'welcome') {
      // 已配置工作空间时 welcome 不再是合法落点：回列表页（防手敲 hash / 旧会话残留）
      return { path: '/' }
    }
    return true
  })

  // 懒加载视图 chunk 加载失败自愈（白屏治理）：升级后旧页面引用的哈希 chunk 已不存在、
  // 磁盘/打包资源瞬时读取失败都会让导航停在空白视图。一次性重载拿最新 index.html 与 chunk
  // 清单；sessionStorage 标记防重载后仍失败形成循环（重载后标记清除，失败再次标记即停手留日志）。
  // 重载只针对「chunk 资源加载失败」特征：其余错误（组件 setup 抛错、路由守卫异常）重载必然复现，
  // 盲目 reload 会把可诊断的错误页刷成无限重载，只记日志供排查
  const reloadFlag = C().storageKeys.chunkReloadFlag

  // chunk/CSS 资源加载失败的特征文案（Vite preloadError 与浏览器原生动态 import 失败措辞）：
  // 取值真源 defaults/constants.json validation.chunkLoadErrorPattern，使用点惰性编译
  router.onError((error) => {
    const detail = error instanceof Error ? (error.stack ?? error.message) : String(error)
    const message = error instanceof Error ? error.message : String(error)
    if (!compiledRegex(C().validation.chunkLoadErrorPattern).test(message)) {
      // 非资源加载失败：重载不会改变结果，仅留日志
      safeWriteLog('error', `路由错误（非 chunk 加载失败，不触发自愈重载）: ${detail}`, 'router')
      return
    }
    let reloadAllowed = false
    try {
      if (sessionStorage.getItem(reloadFlag)) {
        safeWriteLog('error', `路由资源重载后仍失败: ${detail}`, 'router')
        sessionStorage.removeItem(reloadFlag)
        return
      }
      sessionStorage.setItem(reloadFlag, '1')
      reloadAllowed = true
    } catch {
      safeWriteLog('error', `路由资源重载标记写入失败: ${detail}`, 'router')
      return
    }
    if (reloadAllowed) window.location.reload()
  })

  router.afterEach((to) => {
    // 兜底路由（catch-all）为 redirect，afterEach 只会收到已解析的目标路由——四条命名路由
    // meta.title 恒在场（titles 单一来源），此前 `|| '小说列表'` 回退不可达且文案第二处重复，已删
    const pageTitle = to.name === 'novel-workspace'
      ? `${appTitlePrefix()}${String(to.params.id || C().app.untitledNovelName)}`
      : `${appTitlePrefix()}${String(to.meta.title)}`
    document.title = pageTitle
    // 导航成功即清除自愈标记：sessionStorage 跨重载存活，不清会让同一会话后续的资源失败
    // 命中「重载后仍失败」分支只留日志不再自愈
    try { sessionStorage.removeItem(reloadFlag) } catch { /* 不可用时忽略 */ }
  })

  return router
}
