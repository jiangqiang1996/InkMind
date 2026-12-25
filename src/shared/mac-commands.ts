/** 原生菜单按焦点窗口启用。渲染层只订阅命令，不接受任意快捷键或脚本。 */
export const macCommandScopes = {
  'new-work': ['library'],
  'import-work': ['library'],
  'scan-workspace': ['library'],
  'new-file': ['editor'],
  'quick-open': ['editor'],
  save: ['editor'],
  'rename-book': ['editor'],
  'find-in-files': ['editor'],
  'command-palette': ['editor'],
  'toggle-sidebar': ['editor'],
  'toggle-panel': ['library', 'editor'],
  'toggle-assistant': ['editor'],
  'toggle-timeline': ['editor'],
  'toggle-theme': ['library', 'editor', 'settings'],
  'search-settings': ['settings'],
} as const

export type MacCommand = keyof typeof macCommandScopes
export type MacWindow = typeof macCommandScopes[MacCommand][number]
export type MacWindowCommand<W extends MacWindow> = {
  [K in MacCommand]: W extends typeof macCommandScopes[K][number] ? K : never
}[MacCommand]
