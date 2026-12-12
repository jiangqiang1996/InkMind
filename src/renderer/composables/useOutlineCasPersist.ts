// 大纲画布（.mind/.tl）共用的 CAS 落盘串行队列。
// 此前 MindmapEditor 与 TimelineEditor 各持一份逐字重复的实现（~40 行）：串行排队、
// 写后重读刷新版本戳、STALE 识别与保留模式重载——三件事任何一处调整都要双处同步。
import type { Ref } from 'vue'
import { C } from '@shared/app-config'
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
  /** STALE 后的保留模式重载：停在源码面就留在源码面，画布取景不被整块卸载重建 */
  reloadKeepMode: () => Promise<void>
  /** 非 STALE 失败的错误落点（编辑器错误条展示） */
  error: Ref<string>
}

export function useOutlineCasPersist(options: OutlineCasPersistOptions) {
  const { path, stamp, saving, saveState, cancelSaveTimer, reloadKeepMode, error } = options

  /** 落盘串行队列：并发写入（防抖保存 + 手动保存 + 卸载补落盘）排队执行——`saving` 直接拒绝
   *  会让在途窗口内的最后一次改动被静默丢弃；串行同时保证 CAS 版本戳（写入后重读刷新）先于下一笔写入就位 */
  let persistQueue: Promise<boolean> = Promise.resolve(true)

  async function doPersist(content: string): Promise<boolean> {
    if (!stamp.value) return false
    cancelSaveTimer()
    saving.value = true
    saveState.value = 'saving'
    try {
      await window.inkmind.editor.applyOutline({
        filePath: path,
        content,
        mtimeMs: stamp.value.mtimeMs,
        hash: stamp.value.hash,
      })
      const refreshed = await window.inkmind.editor.readOutline({ filePath: path })
      stamp.value = { mtimeMs: refreshed.mtimeMs, hash: refreshed.hash }
      saveState.value = 'saved'
      return true
    } catch (cause) {
      // IPC 拒绝经 Electron 序列化后只剩 message/stack，自定义 code 不会保留：
      // 只认主进程错误文案（outline-store 的 STALE_OUTLINE 文案单源 uiMessages.outlineStaleConflict）
      if ((cause instanceof Error ? cause.message : '').includes(C().uiMessages.outlineStaleConflict)) {
        discreteMessage.warning(C().uiMessages.outlineStaleConflict)
        await reloadKeepMode()
      } else {
        error.value = cause instanceof Error ? cause.message : String(cause)
        saveState.value = 'dirty'
      }
      return false
    } finally {
      saving.value = false
    }
  }

  function persist(content: string): Promise<boolean> {
    if (!stamp.value) return Promise.resolve(false)
    // persistQueue 由下一行的 catch 兜底、按构造恒 fulfilled：`.then` 的第二参（拒绝回调）
    // 是不可达的死分支（§0.12），不保留
    const run = persistQueue.then(() => doPersist(content))
    // doPersist 全程守卫不 reject（失败落 error 条/STALE 重载）；此 catch 只兜宿主注入的
    // cancelSaveTimer 在途抛错这类编程性故障，保证串行链不被毒化（下一笔照常排队执行）
    persistQueue = run.catch(() => false)
    return run
  }

  return { persist }
}
