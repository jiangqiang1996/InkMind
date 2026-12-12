import type { ElectronApplication } from '@playwright/test'

/**
 * 主进程原生对话框桩（保存/打开）：传输类用例免真弹窗。
 * showSaveDialog 捕获入参（defaultPath 等断言用）并返回指定落点；
 * showOpenDialog 返回指定文件清单（空清单 = 用户取消）。
 */
export async function mockAppDialogs(app: ElectronApplication, savePath: string | null, openPaths: string[]): Promise<void> {
  await app.evaluate(({ dialog }, args) => {
    const d = dialog as unknown as Record<string, unknown>
    d.__origSave ??= dialog.showSaveDialog
    d.__origOpen ??= dialog.showOpenDialog
    d.__capturedSaveOptions = null
    // showSaveDialogFor 挂父窗时签名为 (parent, options)，无父窗为 (options)：取最后一个对象参数
    dialog.showSaveDialog = ((...callArgs: unknown[]) => {
      const options = [...callArgs].reverse().find(arg => typeof arg === 'object' && arg !== null)
      d.__capturedSaveOptions = options ?? null
      if (!args.savePath) return Promise.resolve({ canceled: true, filePath: undefined })
      return Promise.resolve({ canceled: false, filePath: args.savePath })
    }) as typeof dialog.showSaveDialog
    dialog.showOpenDialog = (() => {
      return Promise.resolve(args.openPaths.length
        ? { canceled: false, filePaths: args.openPaths }
        : { canceled: true, filePaths: [] })
    }) as typeof dialog.showOpenDialog
  }, { savePath, openPaths })
}

/** 还原原生对话框（会话收尾或用例 finally） */
export async function restoreAppDialogs(app: ElectronApplication): Promise<void> {
  await app.evaluate(({ dialog }) => {
    const d = dialog as unknown as Record<string, unknown>
    if (d.__origSave) { dialog.showSaveDialog = d.__origSave as typeof dialog.showSaveDialog; delete d.__origSave }
    if (d.__origOpen) { dialog.showOpenDialog = d.__origOpen as typeof dialog.showOpenDialog; delete d.__origOpen }
  })
}

/** 读取被捕获的保存对话框入参 */
export async function capturedSaveOptions(app: ElectronApplication): Promise<Record<string, unknown> | null> {
  return app.evaluate(({ dialog }) => {
    const d = dialog as unknown as { __capturedSaveOptions?: Record<string, unknown> | null }
    return d.__capturedSaveOptions ?? null
  })
}
