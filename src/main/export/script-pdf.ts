// 剧本 PDF 打印（Electron 主进程专用）：把可打印 HTML 落到临时目录，用隐藏窗口 printToPDF。
//
// 为什么单独成模块：PDF 依赖 Electron 的 BrowserWindow；TXT/HTML 装配与剧本导出的其它逻辑
// 在 script-export.ts 中保持可被 Node 单测直接导入（MCP 外部模式单元测试不加载 electron）。
import { app, BrowserWindow } from 'electron'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { writeFile as fsWriteFile, rm as fsRm, mkdtemp } from 'node:fs/promises'
import { C } from '../../shared/app-config.js'
import { writeLog } from '../logger.js'

function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    // setTimeout 透传参数直接调用 reject：不额外创建嵌套回调（覆盖统计与执行语义都更直白）
    const timer = setTimeout(reject, ms, new Error(message))
    promise.then(
      value => { clearTimeout(timer); resolve(value) },
      error => { clearTimeout(timer); reject(error) },
    )
  })
}

/** 隐藏窗口打印剧本 PDF：先把 HTML 落到独立临时目录再 loadFile，避开 data: URL 长度/编码上限；
 *  各阶段设上限，窗口在 finally 销毁并清理临时目录，失败不留下悬挂打印任务。
 *  防御：ELECTRON_RUN_AS_NODE 若残留在主进程环境，Chromium 拉起的打印合成器 utility 子进程会继承它，
 *  以 Node CLI 解析器拒绝 --type=utility 参数而崩溃（exit 9），printToPDF 永不返回（真实 Electron 实测）。
 *  dsh 子进程的 Node 语义由 electron-subprocess-runtime 在 spawn 窗口内限定；这里打印期间临时摘除、结束恢复。 */
export async function renderScriptPdf(html: string): Promise<Buffer> {
  const savedRunAsNode = process.env.ELECTRON_RUN_AS_NODE
  if (savedRunAsNode !== undefined) delete process.env.ELECTRON_RUN_AS_NODE
  try {
    return await printScriptHtml(html)
  } finally {
    if (savedRunAsNode !== undefined) process.env.ELECTRON_RUN_AS_NODE = savedRunAsNode
  }
}

async function printScriptHtml(html: string): Promise<Buffer> {
  const startedAt = Date.now()
  const htmlBytes = Buffer.byteLength(html, 'utf8')
  // 打印耗时随页数增长：10MB 级全剧实测可超 60s（本机实测约 74s），固定 60s 会把合法导出判成超时。
  // 基础超时 + 每 MB 追加，小文件不变，大文件留足余量；真挂起仍由上限收口。
  const timeoutMs = Math.max(
    C().scriptExport.pdfTimeoutMs,
    Math.ceil(htmlBytes / 1_000_000) * C().scriptExport.pdfTimeoutPerMbMs,
  )
  const tempDir = await mkdtemp(join(tmpdir(), 'inkmind-script-pdf-'))
  const htmlPath = join(tempDir, 'script.html')
  try {
    await fsWriteFile(htmlPath, html, 'utf-8')
    writeLog('info', 'editor', `剧本 PDF 打印开始: htmlBytes=${htmlBytes} timeoutMs=${timeoutMs}`)
    const win = new BrowserWindow({ show: false, webPreferences: { sandbox: true, nodeIntegration: false, contextIsolation: true } })
    // 打印合成器 utility 子进程崩溃时 printToPDF 永不返回：监听子进程退出，立即以中文原因失败而不是等满超时
    let crashListener: ((event: Electron.Event, details: Electron.Details) => void) | undefined
    let rejectCrash: ((error: Error) => void) | undefined
    const crashed = new Promise<never>((_resolve, reject) => { rejectCrash = reject })
    try {
      win.webContents.setBackgroundThrottling(false)
      crashListener = (_event, details) => {
        if (details.type !== 'Utility' || details.reason === 'clean-exit') return
        rejectCrash?.(new Error(`打印服务异常退出（${details.reason}，exitCode=${details.exitCode}），PDF 生成失败`))
      }
      app.on('child-process-gone', crashListener)
      await withTimeout(win.loadFile(htmlPath), timeoutMs, '加载剧本版式超时')
      // 字体等待只作尽力而为：系统字体无网络加载，超时/失败不阻塞打印（PDF 仍可生成）
      await withTimeout(
        win.webContents.executeJavaScript('document.fonts && document.fonts.ready ? document.fonts.ready.then(() => true) : true'),
        C().scriptExport.pdfFontsTimeoutMs,
        '等待剧本字体就绪超时',
      ).catch(() => undefined)
      const printedAt = Date.now()
      const pdf = await withTimeout(
        Promise.race([
          win.webContents.printToPDF({
            printBackground: true,
            pageSize: 'A4',
            margins: { top: 0.6, bottom: 0.6, left: 0.5, right: 0.5 },
          }),
          crashed,
        ]),
        timeoutMs,
        '生成剧本 PDF 超时',
      )
      writeLog('info', 'editor', `剧本 PDF 已生成: bytes=${pdf.length} htmlBytes=${htmlBytes} 加载=${printedAt - startedAt}ms 打印=${Date.now() - printedAt}ms`)
      return pdf
    } finally {
      if (crashListener) app.removeListener('child-process-gone', crashListener)
      if (!win.isDestroyed()) win.destroy()
    }
  } finally {
    try {
      await fsRm(tempDir, { recursive: true, force: true })
    } catch {
      // 临时目录清理失败不掀翻打印结果（其余清理交由系统临时目录策略）
    }
  }
}
