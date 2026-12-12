// 版本仓库按需加载缝：version-repository 静态加载 isomorphic-git（模块求值数秒），
// 而版本读写只在用户保存/AI 落盘/历史面板这些真实动作里才发生。入口 chunk 只保留路径判定
// 与差异统计（version-paths，纯函数），仓库本体在首个真实动作时加载。
export function loadVersionRepository(): Promise<typeof import('./version-repository.js')> {
  return import('./version-repository.js')
}
