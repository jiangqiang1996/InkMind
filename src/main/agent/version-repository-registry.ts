// 版本仓库实例登记表（轻量模块：不连 isomorphic-git）。
//
// 窗口关闭/后台任务收尾要释放按 cwd 键控的仓库缓存。如果释放入口住在 version-repository，
// 一次「从未用过版本历史」的关窗就会把整个 isomorphic-git 栈加载进来再释放一个空表——
// 释放反而成了最重的动作。登记表拆出后，释放只做 Map.delete；真正构造仓库仍由
// version-repository 在首个真实动作时完成。
const repositories = new Map<string, unknown>()
/** 实例释放时同步清理派生条目缓存（缓存真源在 version-repository，这里只持一个回调，
 *  避免为了释放一个空表把 isomorphic-git 整栈加载进来）。 */
let releaseHook: ((cwd: string) => void) | null = null

export function registerVersionRepositoryReleaseHook(hook: (cwd: string) => void): void {
  releaseHook = hook
}

const keyOf = (cwd: string, novelId: string): string => JSON.stringify([cwd, novelId])

export function registeredVersionRepository<T>(cwd: string, novelId: string): T | undefined {
  return repositories.get(keyOf(cwd, novelId)) as T | undefined
}

export function registerVersionRepository(cwd: string, novelId: string, repository: unknown): void {
  repositories.set(keyOf(cwd, novelId), repository)
}

export function releaseVersionRepository(cwd: string, novelId: string): void {
  repositories.delete(keyOf(cwd, novelId))
  releaseHook?.(cwd)
}
