// 渲染层全局安全面（Electron 安全清单第 12/15 条）：session 权限白名单 + webview 挂载拒绝。
// 权限面是「渲染进程被攻陷后能做什么」的最后一道闸：应用真实用到 navigator.clipboard
// 读写（编辑区右键粘贴、正文复制），其余权限（通知/媒体设备/地理定位/指针锁定/
// 全屏等）渲染层零消费——系统通知由主进程 Notification 直发，不经 renderer 权限通道。
import { app, session } from 'electron'
import { C } from '../shared/app-config.js'
import { writeLog } from './logger.js'

/** 安装 defaultSession 权限请求/检查双 handler 与 will-attach-webview 拦截。
 *  app ready 后、建窗前调用（session handler 对已加载页面即时生效，前移安装杜绝早期窗口竞态） */
export function installRendererHardening(): void {
  const allowed = new Set(C().security.allowedRendererPermissions)

  session.defaultSession.setPermissionRequestHandler((_webContents, permission, callback) => {
    const allow = allowed.has(permission)
    if (!allow) writeLog('warn', 'main', `渲染层权限请求被拒绝: [${permission}]`)
    callback(allow)
  })
  // 同步权限检查通道（部分 API 先查 request 后走 check）：与请求 handler 同一白名单，杜绝双口径
  session.defaultSession.setPermissionCheckHandler((_webContents, permission) => allowed.has(permission))

  // <webview> 全量拒绝（官方安全清单挂接法：app 'web-contents-created' → 每个新 WebContents 上
  // 监听 'will-attach-webview'）：应用无 webview 消费（三窗口均 loadFile/devUrl 自有内容），
  // 被注入的 <webview> 若挂载成功即得独立 WebContents 与潜在 preload 继承面
  app.on('web-contents-created', (_event, contents) => {
    contents.on('will-attach-webview', (event) => {
      event.preventDefault()
      writeLog('warn', 'main', `拦截 webview 挂载请求 (webContents=${contents.id})`)
    })
  })

  writeLog('info', 'main', `渲染层权限白名单已安装（放行 ${allowed.size} 项）`)
}
