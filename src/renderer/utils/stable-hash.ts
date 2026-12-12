// 稳定哈希（渲染层单一真源）：FNV-1a 32 位。
//
// 用途：把自由文本（书名、阵营/势力/标签）映射成稳定的分类色——同一输入跨会话、跨窗口、
// 跨机器恒同值，因此不能用随机数或 JS 内建的不稳定哈希。无依赖、纯函数。

/** FNV-1a 32 位（返回无符号 32 位整数） */
export function fnv1a32(seed: string): number {
  let hash = 0x811c9dc5
  for (let i = 0; i < seed.length; i++) {
    hash ^= seed.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return hash >>> 0
}
