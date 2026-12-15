import { C } from '@shared/app-config'
import { getCurrentScope, onScopeDispose } from 'vue'
import { describeThrown } from '../utils/errors'

type TimerHandle = number

export interface SaveScheduler {
  schedule: (key: string, task: (version: number) => Promise<void> | void, delay?: number) => number
  isCurrent: (key: string, version: number) => boolean
  cancelPending: (key: string) => void
  clear: (key: string) => void
  clearMany: (keys: Iterable<string>) => void
  clearAll: () => void
}

/**
 * 持有防抖定时器与单调递增的写入版本号。
 * 迟到的已完成旧写入无需在此保留编辑器状态即可经 isCurrent 判定过期。
 */
export function useSaveTimers(): SaveScheduler {
  const timers = new Map<string, TimerHandle>()
  const versions = new Map<string, number>()
  // 版本号跨 clear/schedule 单调递增；clear 后重新从 1 编号会让旧异步写入冒充最新任务。
  let nextVersion = 0

  function isCurrent(key: string, version: number) {
    return versions.get(key) === version
  }

  /** 仅取消未触发的防抖定时器，保留版本号：调用方随后自行落盘时，
   *  已完成的旧写入仍能经 isCurrent 判定过期（clear 会连版本号一并丢弃） */
  function cancelPending(key: string) {
    window.clearTimeout(timers.get(key))
    timers.delete(key)
  }

  function clear(key: string) {
    cancelPending(key)
    // 保留一个不可复用的 tombstone，令已在途的旧 task 立即失去 current 身份。
    versions.set(key, ++nextVersion)
  }

  function clearMany(keys: Iterable<string>) {
    for (const key of keys) clear(key)
  }

  function clearAll() {
    for (const timer of timers.values()) window.clearTimeout(timer)
    timers.clear()
    versions.clear()
  }

  function schedule(key: string, task: (version: number) => Promise<void> | void, delay = C().editor.saveDebounceMs) {
    const version = ++nextVersion
    versions.set(key, version)
    window.clearTimeout(timers.get(key))

    timers.set(key, window.setTimeout(async () => {
      timers.delete(key)
      try {
        await task(version)
      } catch (error) {
        // 任务失败不得产生未捕获 rejection；版本号已固定，调用方可经 isCurrent 检测过期写入
        const message = describeThrown(error)
        console.error(`[useSaveTimers] 防抖保存任务失败 key=${key} version=${version}:`, error)
        void Promise.resolve(window.inkmind?.log?.write?.('error', `防抖保存任务失败 key=${key} version=${version}: ${message}`, 'use-save-timers')).catch(() => undefined)
      }
    }, delay))
    return version
  }

  // 定时器生命周期跟随调用方 effect scope：组件卸载时兜底清理（调用方手动 clearAll 的语义不变）
  if (getCurrentScope()) onScopeDispose(clearAll)

  return { schedule, isCurrent, cancelPending, clear, clearMany, clearAll }
}
