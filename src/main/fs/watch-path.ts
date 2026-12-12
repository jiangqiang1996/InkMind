// fs.watch 监听根的长路径归一（Windows 8.3 短名防崩，单一真源）。
//
// 为什么必须在 watch 前归一：监听根路径含 8.3 短名分量（如 `C:\Users\ADMINI~1\...`，
// 云桌面/部分环境的 TMP 环境变量即此形态）时，libuv 按短形态打开监听根，而事件文件名
// 经 GetLongPathNameW 按长形态解析——`uv__relative_path` 断言长文件名必须以监听根为前缀，
// 两侧不同形即在**首个事件批次**上 fail-fast 崩进程（0xC0000409，无任何 JS 层回调）。
// 症状一（崩溃）见 self-service.spec 的插件目录监听；症状二（rel 残留监听根叶名尾部）
// 见 watchTree 历史注释——同根因，统一在此消亡。
import { realpathSync } from 'node:fs'

/** 返回可安全交给 fs.watch 的路径：存在的目录归一为真实长路径；不存在（watch 即将
 *  自行报错的极端态）原样返回，保持各调用方既有的错误降级行为不变。 */
export function longWatchPath(dir: string): string {
  try {
    return realpathSync.native(dir)
  } catch {
    return dir
  }
}
