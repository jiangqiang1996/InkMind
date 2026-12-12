// 大纲图格式文件（.mind 思维导图 / .tl 时间轴，JSON 存储）读写单一入口：读附带读入时 mtime 与 sha256 供 CAS 回写。
//
// 两个编辑面（画布 / JSON 源码）都是「文件即真源」：打开时 read 拿内容与版本戳；写回时 apply 携带同一个
// （mtime, sha256），main 侧不一致即整单拒绝（STALE_OUTLINE）——防单文件双开（画布 + 源码）与
// AI 并发改写同一文件时静默覆盖。写回走既有文本写入口（版本仓库），本模块只负责读与版本戳。
import { stat } from 'node:fs/promises'
import { resolve } from 'node:path'
import { readFile } from './file-ops.js'
import { sha256Hex } from './content-hash.js'
import { C } from '../../shared/app-config.js'

/** 大纲读结果：内容 + 读入时 mtime + 内容 sha256（回写 CAS 的比对基准） */
interface OutlineReadResult {
  content: string
  /** 读入时文件 mtime（毫秒） */
  mtimeMs: number
  /** 读入时内容 sha256（十六进制） */
  hash: string
}

/** 内容哈希（sha256 十六进制）：实现单源 content-hash.ts；保留本名作读入 CAS 的对外口径（单测用它当基准） */
export function hashOutlineContent(content: string): string {
  return sha256Hex(content)
}

/** 读取大纲文件内容与版本戳（文本文件；越界/配置路径由 file-ops 读入口守卫） */
export async function readOutline(cwd: string, relPath: string): Promise<OutlineReadResult> {
  const content = await readFile(cwd, relPath)
  const info = await stat(resolve(cwd, relPath))
  return { content, mtimeMs: info.mtimeMs, hash: hashOutlineContent(content) }
}

/** 回写前的陈旧检查：mtime 或 hash 任一与读入时不一致即拒绝（文件已被其他位置修改） */
export function assertOutlineFresh(
  current: { mtimeMs: number; hash: string },
  expected: { mtimeMs: number; hash: string },
): void {
  if (current.hash !== expected.hash || current.mtimeMs !== expected.mtimeMs) {
    // 文案走常量单源（uiMessages.outlineStaleConflict）：渲染层三张画布按同一文案识别 STALE 并触发保留模式重载
    const error = new Error(C().uiMessages.outlineStaleConflict) as Error & { code?: string }
    error.code = 'STALE_OUTLINE'
    throw error
  }
}
