/**
 * 图片标签转文本标签后的磁盘回填（裁决纯逻辑，IO 经注入委派——宿主 EditorLayout 接线）。
 *
 * 背景：图片标签从不持有文本缓冲与 CAS 基准（editorContents/diskContents 均无条目），
 * 改名/移动到非图片后缀后 store 只把标签转回文本形态并建空占位缓冲。不回填的话该标签
 * 对非空文件显示空内容，用户键入即以**无 CAS 基准**写盘覆盖真实内容（数据丢失形状）；
 * 文件监听自愈不可依赖——workspaceWatch 可被关闭、监听可建失败降级，且重命名到回读之间
 * 存在键入窗口。
 *
 * 裁决：
 * - 读盘成功：缓冲仍是「转换占位的空 clean 态」才落内容——用户已键入（dirty）则不动缓冲、
 *   只落 CAS 基准，让在途/下一次保存走分叉检测保住双方；
 * - CAS 基准恒随读盘结果落：成功 = 读到的内容；失败 = 抹掉基准（读不到时不做写前比较，
 *   别把「文件没了」误报成「被改过」）；
 * - 标签在 await 窗口内被关闭：不动任何状态（对已关闭标签写缓冲会泄漏孤儿条目）。
 */

/** 回填的 IO 面（宿主注入；全部面向 editor store 与 IPC 读盘） */
export interface ConvertedTabRefillIo {
  readFile(tabId: string): Promise<{ content: string }>
  tabExists(tabId: string): boolean
  bufferState(tabId: string): { content: string; saveState: string } | undefined
  setBufferClean(tabId: string, content: string): void
  setDiskBaseline(tabId: string, content: string | undefined): void
  /** 读盘成功且落了缓冲内容时回调（宿主同步字数基线：整篇外部内容不计入「今日码字」） */
  onBufferFilled?: (tabId: string, content: string) => void
}

export async function refillConvertedTextTab(tabId: string, io: ConvertedTabRefillIo): Promise<void> {
  let content: string
  try {
    content = (await io.readFile(tabId)).content
  } catch {
    if (io.tabExists(tabId)) io.setDiskBaseline(tabId, undefined)
    return
  }
  if (!io.tabExists(tabId)) return
  const state = io.bufferState(tabId)
  if (state && state.saveState === 'clean' && state.content === '') {
    io.setBufferClean(tabId, content)
    io.onBufferFilled?.(tabId, content)
  }
  io.setDiskBaseline(tabId, content)
}
