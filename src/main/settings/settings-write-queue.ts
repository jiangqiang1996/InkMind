// 设置写入共享队列模块：跨模块的读-改-写路径必须并入同一条串行队列，
// 多把互不相干的锁并存等于无锁——历史上 config.json 三把锁（ipc/settings.ts settingsFileQueue、
// theme.ts configWriteQueue、迁移重入标志）并发互相覆盖丢写入，models.json/auth.json 两把锁
//（ipc/settings.ts settingsFileQueue 与 ipc/image.ts imageModelsFileQueue）同款缺陷：
// 设置窗保存对话供应商与图像面板保存/删除供应商并发交错时，后写者以旧快照整档覆盖，
// 另一方刚写入的供应商条目与 auth.json 刚加密写入的 API Key 条目被无声销毁。
// 队尾恒 settle 以延续队列，rejection 语义保留给调用方（既有锁实现同款模式）。
//
// 两条队列都支持「持锁任务内重入」（AsyncLocalStorage 标记）：
// factory-reset 在持 config 锁的任务里调用 ensureWorkspaceStructure → healStalledImportStates，
// 后者同样申请 config 锁。非重入队列下内层任务永远排在外层任务之后 —— 外层等内层、内层等外层，
// 死锁且其后所有配置写全部堵死。持锁任务内的重入直接执行是安全的：队列已保证同一时刻只有一个
// 任务在跑，内层不存在并发对手；跨任务的互斥语义完全不变。
//
// 队列一（config.json）：应用配置（工作空间根 config.json）的全部读-改-写路径。
// 消费方：theme.ts applyThemeVariant、ipc/settings.ts AUTHOR_SAVE 与 WORKSPACE_MIGRATE。
import { AsyncLocalStorage } from 'node:async_hooks'

/** 持锁标记带 active 位：任务结算后即使有分离的异步续体继承了该上下文，也不再放行重入
 *  （否则游离回调会绕过队列与后面的任务并发写同一份文件）。 */
interface LockHolder { active: boolean }

/** 可重入串行锁工厂：同一把锁的排队体（holder 检查 → 队尾接续 → ALS 标记 → finally 摘 active）
 *  两处逐字复制过，收敛为单一工厂；两把锁分属两个存储域（config.json / .inkmind 设置文件），
 *  各持独立队列与独立 ALS 上下文——互斥域不合并，只共享实现。 */
function createReentrantLock() {
  const context = new AsyncLocalStorage<LockHolder>()
  let queue: Promise<unknown> = Promise.resolve()
  return function withLock<T>(task: () => Promise<T>): Promise<T> {
    const holder = context.getStore()
    if (holder?.active === true) return task()
    const result = queue.then(() => {
      const current: LockHolder = { active: true }
      return context.run(current, async () => {
        try {
          return await task()
        } finally {
          current.active = false
        }
      })
    })
    queue = result.catch(() => undefined)
    return result
  }
}

/** 把 config.json 的读-改-写任务串到共享队列（跨模块单一互斥点；持锁任务内可重入） */
export const withConfigWriteLock = createReentrantLock()

// 队列二（.inkmind 设置文件）：models.json/model-bindings.json/local/auth.json/权限矩阵等
// 设置文件的读-改-写路径。消费方：ipc/settings.ts（PROVIDER_SAVE/PROVIDER_DELETE/MODEL_SAVE/
// BINDING_SAVE/权限矩阵等）与 ipc/image.ts（SETTINGS_IMAGE_PROVIDER_SAVE/DELETE/DEFAULT_SAVE）——
// 对话供应商与图像供应商写同一对 models.json/auth.json，必须同队列互斥。

/** 把 .inkmind 设置文件的读-改-写任务串到共享队列（settings.ts 与 image.ts 跨模块单一互斥点；可重入） */
export const withSettingsFileLock = createReentrantLock()
