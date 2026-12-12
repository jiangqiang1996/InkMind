// 贴图右键菜单与另存：菜单模板抽成纯函数（单测不需要 Electron），保存对话框与落盘在此薄封装。

import { Menu, app, dialog, type BrowserWindow, type MenuItemConstructorOptions } from 'electron'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { C } from '../../shared/app-config.js'
import { ensurePngFileName, formatPinFileName } from '../../shared/snip-format.js'
import { writeLog } from '../logger.js'
import { describeErrorDetail } from '../../shared/error-text.js'

interface PinMenuLabels {
  save: string
  close: string
}

interface PinMenuActions {
  save: () => void
  close: () => void
}

/** 右键菜单模板（顺序与分隔线固定；动作由调用方注入） */
export function buildPinMenuTemplate(labels: PinMenuLabels, actions: PinMenuActions): MenuItemConstructorOptions[] {
  return [
    { label: labels.save, click: () => actions.save() },
    { type: 'separator' },
    { label: labels.close, click: () => actions.close() },
  ]
}

/** 弹原生右键菜单（贴在贴图窗口上，系统主题由 OS 决定） */
export function showPinMenu(win: BrowserWindow, labels: PinMenuLabels, actions: PinMenuActions): void {
  Menu.buildFromTemplate(buildPinMenuTemplate(labels, actions)).popup({ window: win })
}

/**
 * 另存为 PNG：返回最终路径；用户取消返回 null，写盘失败抛出（调用方负责中文提示与日志）。
 * 默认落在系统图片目录，文件名带本地时间戳；用户手写非 png 后缀时改回 .png（内容是 PNG）。
 */
export async function savePinPng(win: BrowserWindow, png: Buffer): Promise<string | null> {
  const ui = C().snip.ui
  const defaultPath = join(app.getPath('pictures'), formatPinFileName(ui.saveFileNamePrefix, new Date()))
  const result = await dialog.showSaveDialog(win, {
    title: ui.saveDialogTitle,
    defaultPath,
    filters: [{ name: ui.saveFilterName, extensions: ['png'] }],
  })
  if (result.canceled || !result.filePath) return null
  const target = ensurePngFileName(result.filePath)
  try {
    await writeFile(target, png)
  } catch (err) {
    writeLog('error', 'main', `贴图另存失败: ${target} - ${describeErrorDetail(err)}`)
    throw err
  }
  writeLog('info', 'main', `贴图已另存: ${target}`)
  return target
}
