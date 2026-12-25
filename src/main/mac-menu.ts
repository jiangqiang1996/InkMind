import type { Menu, MenuItemConstructorOptions } from 'electron'
import { macCommandScopes, type MacCommand, type MacWindow } from '../shared/mac-commands.js'

export function allowsMacCommand(id: MacCommand, scope: MacWindow | null): boolean {
  const scopes: readonly MacWindow[] = macCommandScopes[id]
  return scope !== null && scopes.includes(scope)
}

export function updateMacMenu(menu: Menu, scope: MacWindow | null) {
  for (const id of Object.keys(macCommandScopes) as MacCommand[]) {
    const item = menu.getMenuItemById(id)
    if (item) item.enabled = allowsMacCommand(id, scope)
  }
}

// 不注册 Cmd+W / Cmd+Shift+W / Cmd+R，编辑器需要用它们关标签和替换。
// 使用原生 role 让系统文本框、输入法和 WebContents 都能收到编辑命令。
export function macMenu(name: string, settings: () => void, library: () => void, dispatch: (id: MacCommand) => void): MenuItemConstructorOptions[] {
  const action = (id: MacCommand, label: string, accelerator?: string): MenuItemConstructorOptions =>
    ({ id, label, accelerator, enabled: false, click: () => dispatch(id) })
  return [
    { label: name, submenu: [
      { role: 'about', label: '关于' + name },
      { type: 'separator' },
      { label: '设置…', accelerator: 'Cmd+,', click: settings },
      { type: 'separator' },
      { role: 'services', label: '服务' },
      { type: 'separator' },
      { role: 'hide', label: '隐藏' + name },
      { role: 'hideOthers', label: '隐藏其他' },
      { role: 'unhide', label: '全部显示' },
      { type: 'separator' },
      { role: 'quit', label: '退出' + name, accelerator: 'Cmd+Q' },
    ] },
    { label: '文件', submenu: [
      action('new-work', '新建作品…', 'Cmd+N'),
      action('import-work', '导入作品包…', 'Cmd+O'),
      action('scan-workspace', '扫描工作空间'),
      { type: 'separator' },
      action('new-file', '新建文件…', 'Cmd+Shift+N'),
      action('quick-open', '快速打开文件…', 'Cmd+P'),
      action('save', '保存', 'Cmd+S'),
      action('rename-book', '全书改名…'),
    ] },
    { label: '编辑', submenu: [
      { role: 'undo', label: '撤销' },
      { role: 'redo', label: '重做' },
      { type: 'separator' },
      { role: 'cut', label: '剪切' },
      { role: 'copy', label: '拷贝' },
      { role: 'paste', label: '粘贴' },
      { role: 'selectAll', label: '全选' },
      { type: 'separator' },
      action('find-in-files', '在作品中查找…', 'Cmd+Shift+F'),
      action('search-settings', '搜索设置项', 'Cmd+L'),
      { type: 'separator' },
      { role: 'startSpeaking', label: '开始朗读' },
      { role: 'stopSpeaking', label: '停止朗读' },
    ] },
    { label: '显示', submenu: [
      action('command-palette', '命令面板…', 'Cmd+Shift+P'),
      action('toggle-sidebar', '显示或隐藏文件侧栏', 'Cmd+Shift+B'),
      action('toggle-panel', '显示或隐藏 AI 助手', 'Cmd+J'),
      action('toggle-assistant', '显示或隐藏悬浮助手', 'Cmd+Shift+J'),
      action('toggle-timeline', '显示或隐藏版本历史', 'Cmd+Alt+V'),
      { type: 'separator' },
      action('toggle-theme', '切换深浅外观', 'Cmd+Shift+T'),
      { role: 'togglefullscreen', label: '切换全屏' },
    ] },
    { role: 'windowMenu', label: '窗口', submenu: [
      { label: '作品列表', accelerator: 'Cmd+1', click: library },
      { role: 'minimize', label: '最小化' },
      { role: 'zoom', label: '缩放' },
      { role: 'close', label: '关闭窗口', accelerator: 'Cmd+Alt+W' },
      { type: 'separator' },
      { role: 'front', label: '前置全部窗口' },
    ] },
  ]
}
