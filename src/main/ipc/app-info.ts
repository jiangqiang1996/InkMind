// 应用信息 IPC（app:version:get）：设置窗展示当前软件版本号的唯一数据源。
// 版本真源 = apps/desktop/package.json 的 version（经 Electron app.getVersion() 读取，
// 开发态与打包态同源）；app-version.ts 的 resolveAppVersion 已在 electron 不可用时回退占位值。
// 本频道只回公开的版本号字符串，不含任何凭据与工作空间数据，故列入授权门禁白名单
// （未授权态也能读到版本号，不泄露可操作能力）。
import { ipcMain } from 'electron'
import { C } from '../../shared/app-config.js'
import { resolveAppVersion } from '../app-version.js'

export function registerAppInfoIpc(): void {
  ipcMain.handle(C().ipcChannels.APP_VERSION_GET, async () => ({ version: resolveAppVersion() }))
}
