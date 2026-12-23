// 剧本导出装配与落盘（主进程共用）：桌面端 IPC（保存对话框）与对外 MCP（export_script）
// 走同一份枚举/解析/装配/写盘口径，不各写一套会漂移的导出。
//
// PDF 打印在 script-pdf.ts（依赖 Electron BrowserWindow），本模块只在 PDF 分支动态导入：
// TXT/HTML 的装配可被 Node 单测直接导入，MCP 外部模式不因 PDF 依赖被迫加载 electron。
import { basename, dirname } from 'node:path'
import { randomUUID } from 'node:crypto'
import { statSync } from 'node:fs'
import { readFile as fsReadFile, writeFile as fsWriteFile, rename as fsRename, rm as fsRm, mkdir } from 'node:fs/promises'
import { C } from '../../shared/app-config.js'
import { isScriptPath, parseScript, parseScriptUnitNumber, scriptDisplayTitle } from '../../shared/script-format.js'
import { scriptToHtml, scriptToText, scriptsToHtml, scriptsToText, type ScriptExportUnit } from '../../shared/script-export.js'
import { writeTextAtomically } from '../fs/json-ops.js'
import { resolveEntryAbsPath } from '../fs/file-ops.js'
import { listScriptFiles } from '../fs/dir-listing.js'

export type ScriptExportFormat = 'txt' | 'html' | 'pdf'

/** 剧本文件读盘上限：与编辑器读文件同口径 limits.readMaxBytes，避免超限文件拖垮主进程 */
export async function readScriptTextCapped(absPath: string, tooLargeMessage: string): Promise<string> {
  const info = statSync(absPath)
  if (info.size > C().limits.readMaxBytes) throw new Error(tooLargeMessage)
  return fsReadFile(absPath, 'utf-8')
}

/** 导出请求：cwd 为作品目录；path 为 all=false 时的作品内相对路径；outputPath 为目标绝对路径 */
export interface ScriptExportRequest {
  cwd: string
  novelName: string
  author: string
  format: ScriptExportFormat
  all: boolean
  path?: string
  outputPath: string
}

export interface ScriptExportReceipt {
  path: string
  format: ScriptExportFormat
  episodeCount: number
  bytes: number
}

/** 枚举待导出的集文件并解析为导出单元：全剧按集号自然序合并，单集只取指定文件；
 *  空场集在全剧时跳过、单集时直接报错（与桌面端历史口径一致）。 */
async function collectScriptExportUnits(request: ScriptExportRequest): Promise<ScriptExportUnit[]> {
  const { cwd, all, path } = request
  if (path !== undefined && !isScriptPath(path)) {
    throw new Error(`只能导出 ${C().dirNames.screenplayBody}/ 下的 .script 文件`)
  }
  const relPaths = all
    ? [...new Set(await listScriptFiles(cwd, C().dirNames.screenplayBody))]
      .filter(isScriptPath)
      .sort((a, b) => {
        const na = parseScriptUnitNumber(basename(a)) ?? Number.MAX_SAFE_INTEGER
        const nb = parseScriptUnitNumber(basename(b)) ?? Number.MAX_SAFE_INTEGER
        return na === nb ? a.localeCompare(b, 'zh-Hans-CN') : na - nb
      })
    : [path as string]
  if (relPaths.length === 0) throw new Error('剧本目录为空，没有可导出的集')
  const units: ScriptExportUnit[] = []
  for (const relPath of relPaths) {
    const content = await readScriptTextCapped(resolveEntryAbsPath(cwd, relPath).absPath, '剧本文件过大，无法导出')
    const doc = parseScript(content, { fileName: basename(relPath) })
    if (doc.scenes.length === 0) {
      if (!all) throw new Error('剧本没有任何场次，无法导出')
      continue
    }
    units.push({ doc, title: scriptDisplayTitle(doc, basename(relPath)) })
  }
  if (units.length === 0) throw new Error('剧本没有任何场次，无法导出')
  return units
}

/** 导出剧本到 outputPath：TXT/HTML 原子写盘，PDF 经隐藏窗口打印后临时文件 + rename。 */
export async function exportScriptToFile(request: ScriptExportRequest): Promise<ScriptExportReceipt> {
  const { format, all, author, novelName, outputPath } = request
  const units = await collectScriptExportUnits(request)
  await mkdir(dirname(outputPath), { recursive: true })
  let bytes: number
  if (format === 'txt') {
    const text = all
      ? scriptsToText(units, { title: novelName, author })
      : scriptToText(units[0].doc, { title: units[0].doc.header.title, author })
    bytes = Buffer.byteLength(text, 'utf8')
    await writeTextAtomically(outputPath, text)
  } else if (format === 'html') {
    const html = all
      ? scriptsToHtml(units, { title: novelName, author })
      : scriptToHtml(units[0].doc, { title: units[0].doc.header.title, author })
    bytes = Buffer.byteLength(html, 'utf8')
    await writeTextAtomically(outputPath, html)
  } else {
    const html = all
      ? scriptsToHtml(units, { title: novelName, author })
      : scriptToHtml(units[0].doc, { title: units[0].doc.header.title, author })
    // 动态导入：PDF 打印依赖 Electron，只在真正导出 PDF 时加载（TXT/HTML 与 Node 单测不触达）
    const { renderScriptPdf } = await import('./script-pdf.js')
    const pdf = await renderScriptPdf(html)
    bytes = pdf.length
    // 二进制 PDF 同样走临时文件 + rename：生成/落盘中失败不截断既有导出文件
    const tempPdf = `${outputPath}.tmp-${randomUUID()}`
    try {
      await fsWriteFile(tempPdf, pdf)
      await fsRename(tempPdf, outputPath)
    } catch (error) {
      await fsRm(tempPdf, { force: true }).catch(() => undefined)
      throw error
    }
  }
  return { path: outputPath, format, episodeCount: units.length, bytes }
}
