// 跨进程控制文件：CLI / 另一桌面实例对活动运行发暂停/中止，不与运行进程共享内存。
//
// control.json 的投递与消费共用一把内核锁：投递在锁内读取并合并，abort 一旦写入
// 就不会被后到的 pause 覆盖；消费在锁内读取并删除，竞争进程的新意图不会落进
// 「先读后 unlink」的删除窗口。文件本身走 tmp + rename 原子发布，读者始终只能
// 看到旧意图或完整的新意图。最终运行状态仍由事件日志决定。
import { mkdirSync, readFileSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { C } from '../../shared/app-config.js'
import { runDir } from './records.js'
import { withExclusiveFileLock } from './start-lock.js'
import { writeJsonSync } from '../fs/json-ops.js'
import { writeLog } from '../logger.js'

type PipelineControlAction = 'pause' | 'abort'
type PipelinePauseMode = 'graceful' | 'force'

interface PipelineControl {
  action: PipelineControlAction
  mode?: PipelinePauseMode
  at: string
}

function controlPath(cwd: string, runId: string): string {
  return join(runDir(cwd, runId), 'control.json')
}

function parseControl(raw: string): PipelineControl | null {
  try {
    const parsed = JSON.parse(raw) as Partial<PipelineControl> | null
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    if (parsed.action !== 'pause' && parsed.action !== 'abort') return null
    // 缺失/非法 at 没有可裁决的新旧语义，按损坏意图丢弃，不能补成当前时间。
    if (typeof parsed.at !== 'string') return null
    const at = Date.parse(parsed.at)
    if (!Number.isFinite(at) || new Date(at).toISOString() !== parsed.at) return null
    return {
      action: parsed.action,
      ...(parsed.mode === 'force' || parsed.mode === 'graceful' ? { mode: parsed.mode } : {}),
      at: parsed.at,
    }
  } catch {
    return null
  }
}

function readControl(path: string): PipelineControl | null {
  try {
    return parseControl(readFileSync(path, 'utf-8'))
  } catch {
    return null
  }
}

/** 投递一次控制意图；目标运行目录不存在或写盘失败时返回 false。 */
export function requestPipelineControl(
  cwd: string,
  runId: string,
  action: PipelineControlAction,
  mode?: PipelinePauseMode,
): boolean {
  const path = controlPath(cwd, runId)
  try {
    mkdirSync(runDir(cwd, runId), { recursive: true })
    const result = withExclusiveFileLock(`${path}.guard`, () => {
      const existing = readControl(path)
      // 中止优先于一切暂停；但新请求必须刷新时间戳，否则上一轮遗留的 abort 会被
      // 下一轮 controlSinceMs 当旧意图丢弃，调用方却已收到 accepted=true。
      if (existing?.action === 'abort') {
        writeJsonSync(path, { ...existing, at: new Date().toISOString() })
        return true
      }
      const control: PipelineControl = { action, ...(mode ? { mode } : {}), at: new Date().toISOString() }
      writeJsonSync(path, control)
      return true
    }, {
      // 复用现有原子写瞬态重试预算：并发 abort 不会因一次锁竞争全部丢失。
      attempts: C().limits.atomicWriteRenameRetries,
      retryDelayMs: C().limits.atomicWriteRetryBackoffMs,
    })
    return result.acquired ? result.value : false
  } catch (error) {
    writeLog('warn', 'pipeline', `pipeline_control_write_failed run=${runId} action=${action} path=${path} detail=${String(error)}`)
    return false
  }
}

/** 消费控制意图（锁内读后即删，避免同一意图被执行两次）。 */
export function takePipelineControl(cwd: string, runId: string): PipelineControl | null {
  const path = controlPath(cwd, runId)
  const result = withExclusiveFileLock(`${path}.guard`, () => {
    let raw: string
    try {
      raw = readFileSync(path, 'utf-8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        writeLog('warn', 'pipeline', `pipeline_control_read_failed run=${runId} path=${path} detail=${String(error)}`)
      }
      return null
    }
    const control = parseControl(raw)
    if (!control) {
      writeLog('warn', 'pipeline', `pipeline_control_corrupt run=${runId}`)
    }
    try {
      unlinkSync(path)
    } catch (error) {
      // 删除失败就不执行：文件仍在，下一轮重试，避免同一意图被重复消费。
      writeLog('warn', 'pipeline', `pipeline_control_remove_failed run=${runId} path=${path} detail=${String(error)}`)
      return null
    }
    return control
  })
  return result.acquired ? result.value : null
}
