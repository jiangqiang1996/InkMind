// 剧本导出的 MCP 执行体（仅对外 MCP 的 external 模式注册；内置全局助手没有该工具）：
// 与桌面端 IPC 共用 main/export/script-export 的枚举/解析/装配/打印/落盘口径，
// 本文件只补 MCP 侧的入参归一（作品内相对路径 / 绝对路径）与默认输出位置。
import { basename, extname, isAbsolute, join, relative, resolve } from 'node:path'
import { getWorkspaceRoot, getAppConfigPath } from '../fs/workspace-init.js'
import { getNovelRecord } from '../fs/novel-ops.js'
import { sanitizeFileName } from '../fs/transfer.js'
import { isInkmindPathSegment } from '../fs/workspace-path-guard.js'
import { exportScriptToFile, type ScriptExportFormat } from '../export/script-export.js'

const FORMAT_EXTENSION: Record<ScriptExportFormat, string> = { txt: 'txt', html: 'html', pdf: 'pdf' }

function formatOf(raw: unknown): ScriptExportFormat {
  if (raw === 'txt' || raw === 'html' || raw === 'pdf') return raw
  throw new Error('format 必须是 txt / html / pdf')
}

/** 集文件路径归一为作品内相对路径：接受作品内相对路径或作品目录内的绝对路径 */
function scriptRelPathOf(novelPath: string, raw: unknown): string | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined
  if (typeof raw !== 'string') throw new Error('path 必须是字符串')
  const value = raw.trim()
  if (!value) return undefined
  const abs = isAbsolute(value) ? value : join(novelPath, ...value.replace(/\\/g, '/').split('/'))
  const rel = relative(novelPath, abs).replace(/\\/g, '/')
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) throw new Error('path 必须位于作品目录内')
  return rel
}

/** 输出路径：绝对路径或作品内相对路径；缺省 <作品目录>/导出/<名称>.<ext>；缺扩展名时按格式补 */
function outputPathOf(novelPath: string, raw: unknown, fallbackName: string, format: ScriptExportFormat): string {
  const value = typeof raw === 'string' ? raw.trim() : ''
  if (raw !== undefined && raw !== null && typeof raw !== 'string') throw new Error('outputPath 必须是字符串')
  const target = value
    ? resolve(novelPath, value.replace(/\\/g, '/'))
    : join(novelPath, '导出', fallbackName)
  const withExtension = extname(target) ? target : `${target}.${FORMAT_EXTENSION[format]}`
  if (withExtension.split(/[\\/]/).some(isInkmindPathSegment)) throw new Error('输出路径不能位于配置目录 .inkmind')
  return withExtension
}

/** export_script 执行体：参数 → 共享导出实现 → 回执（绝对路径/格式/集数/字节数） */
export async function exportScriptOperation(args: Record<string, unknown>): Promise<unknown> {
  const novelId = typeof args.novelId === 'string' ? args.novelId.trim() : ''
  if (!novelId) throw new Error('novelId 不能为空')
  const root = await getWorkspaceRoot()
  if (!root) throw new Error('工作空间未初始化')
  const novel = await getNovelRecord(root, novelId, getAppConfigPath())
  if (!novel) throw new Error(`作品不存在：${novelId}`)
  if (novel.kind !== 'screenplay') throw new Error('export_script 只适用于剧本项目')
  const format = formatOf(args.format)
  const all = args.all === true
  const path = scriptRelPathOf(novel.path, args.path)
  if (all === (path !== undefined)) {
    throw new Error('path 与 all 只能二选一：全剧导出传 all=true，单集导出传 path（如 剧本/0001-夜雨.script）')
  }
  const base = all ? `${novel.name}-全剧` : basename(path as string, extname(path as string))
  const outputPath = outputPathOf(novel.path, args.outputPath, `${sanitizeFileName(base, novelId)}.${FORMAT_EXTENSION[format]}`, format)
  const receipt = await exportScriptToFile({
    cwd: novel.path,
    novelName: novel.name,
    author: novel.author?.trim() || '',
    format,
    all,
    ...(path !== undefined ? { path } : {}),
    outputPath,
  })
  return { ok: true, novelId, ...receipt }
}
