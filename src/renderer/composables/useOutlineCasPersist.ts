// 大纲画布（.mind/.tl）共用的 CAS 落盘串行队列：串行排队、写后重读刷新版本戳、
// 冲突保护（保留本地编辑并展示错误，禁止用磁盘内容覆盖未保存草稿）。
import type { Ref } from 'vue'
import { C } from '@shared/app-config'
import { describeThrown } from '../utils/errors'
import { discreteMessage } from './discrete'

/** 大纲版本戳（readOutline 随读下发；applyOutline 回写携带） */
interface OutlineStamp {
  mtimeMs: number
  hash: string
}

interface OutlineCasPersistOptions {
  /** 目标文件的工作空间相对路径 */
  path: string
  /** 打开时取得的版本戳；null = 尚未读盘，不允许落盘 */
  stamp: Ref<OutlineStamp | null>
  /** 写入在途指示（按钮禁用/指示灯） */
  saving: Ref<boolean>
  /** 保存状态灯：saving → saved / dirty */
  saveState: Ref<'clean' | 'dirty' | 'saving' | 'saved'>
  /** 落盘前取消在途防抖定时器（写入即最新内容，定时器排程的是同一份内容） */
  cancelSaveTimer: () => void
  /** 当前待保存内容的规范形（保存完成时判定是否又有新编辑，避免误报 saved） */
  getCurrentContent: () => string
  /** 保存失败（含 STALE 冲突）的错误落点（编辑器错误条展示） */
  error: Ref<string>
}

export function useOutlineCasPersist(options: OutlineCasPersistOptions) {
  const { path, stamp, saving, saveState, cancelSaveTimer, getCurrentContent, error } = options

  /** 落盘串行队列：并发写入（防抖保存 + 手动保存 + 卸载补落盘）排队执行——`saving` 直接拒绝
   *  会让在途窗口内的最后一次改动被静默丢弃；串行同时保证 CAS 版本戳（写入后重读刷新）先于下一笔写入就位 */
  let persistQueue: Promise<boolean> = Promise.resolve(true)

  async function doPersist(content: string): Promise<boolean> {
    if (!stamp.value) return false
    saving.value = true
    saveState.value = 'saving'
    error.value = ''
    try {
      await window.inkmind.editor.applyOutline({
        filePath: path,
        content,
        mtimeMs: stamp.value.mtimeMs,
        hash: stamp.value.hash,
      })
      const refreshed = await window.inkmind.editor.readOutline({ filePath: path })
      stamp.value = { mtimeMs: refreshed.mtimeMs, hash: refreshed.hash }
      error.value = ''
      // 保存期间可能又有新编辑：内容仍一致才算 saved，否则保持 dirty 等待下一笔写入
      saveState.value = getCurrentContent() === content ? 'saved' : 'dirty'
      return true
    } catch (cause) {
      // IPC 拒绝经 Electron 序列化后只剩 message/stack，自定义 code 不会保留：
      // 只认主进程错误文案（outline-store 的 STALE_OUTLINE 文案单源 uiMessages.outlineStaleConflict）
      if (describeThrown(cause).includes(C().uiMessages.outlineStaleConflict)) {
        // 冲突时保留内存里的本地修改，禁止用磁盘内容覆盖用户未保存的编辑；
        // 错误条给出明确提示，用户可继续查看/手动复制，或切换文件重新加载。
        discreteMessage.warning(C().uiMessages.outlineStaleConflict)
        error.value = C().uiMessages.outlineStaleConflict
        saveState.value = 'dirty'
      } else {
        error.value = describeThrown(cause)
        saveState.value = 'dirty'
      }
      return false
    } finally {
      saving.value = false
    }
  }

  function persist(content: string): Promise<boolean> {
    if (!stamp.value) return Promise.resolve(false)
    // 入队即取消尚未触发的防抖定时器（当前手动/防抖写入已覆盖它）；不能等排队轮到再取消，
    // 否则上一笔写入在途期间新编辑重新排的定时器会被下一笔的启动动作静默取消。
    // 取消定时器的编程性故障按笔拒绝（不影响串行链，下一笔照常执行）
    try {
      cancelSaveTimer()
    } catch (error) {
      return Promise.reject(error)
    }
    // doPersist 全程守卫不 reject（失败落 error 条），队列按构造恒 fulfilled
    const run = persistQueue.then(() => doPersist(content))
    persistQueue = run
    return run
  }

  /** 等待串行队列收口：返回最后一笔写盘是否成功（供关窗/切书探针确认在途保存已结束） */
  function waitIdle(): Promise<boolean> {
    return persistQueue
  }

  return { persist, waitIdle }
}
