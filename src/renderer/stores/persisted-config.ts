// 工作空间持久化配置 store 的共享工厂：selectionActions 与 agentSuggestions 的
// 「load（在途合并 + 保存版本守卫 + 失败降级默认）/ reload / save（saving 互斥 + 归一化回填）」
// 同构编排此前在两个 store 逐字复制并已出现注释互称「与另一 store 同口径」的人肉对齐负担，
// 统一收敛到此单一实现；各 store 只注入 IPC 读写与归一化，并决定导出面。
// 数据导出面一律收敛只读（computed 视图）：写路径唯一入口是 save()，消费方不得原地改数据。
// 本模块不依赖 Pinia，便于单测。
import { ref, type Ref } from 'vue'
import { describeThrown } from '../utils/errors'

function logConfigFailure(action: string, cause: unknown): void {
  try {
    const write = typeof window === 'undefined' ? undefined : window.inkmind?.log?.write
    if (typeof write === 'function') {
      Promise.resolve(write('warn', `${action}: ${describeThrown(cause)}`, 'persisted-config')).catch(() => {})
    }
  } catch {
    // 日志桥不可用时保持配置面板降级行为。
  }
}

interface PersistedConfigOptions<TData> {
  /** 出厂默认值：初始态与 load 失败降级共用；每次调用产出新副本（防消费方原地修改污染模块级默认值） */
  fallback: () => TData
  /** IPC 载荷归一化为配置数据（缺失/损坏形态由各 store 的 shared 归一化函数回退默认） */
  normalize: (payload: unknown) => TData
  /** IPC 读取：返回响应中本 store 的数据字段（结构异常容忍，交 normalize 兜底） */
  read: () => Promise<unknown>
  /** IPC 写入：提交整表并返回响应中的数据字段（供归一化回填） */
  write: (next: TData) => Promise<unknown>
}

interface PersistedConfig<TData> {
  /** 内存数据（可写真源，仅供 store 内部包装只读导出面，不直接透出） */
  data: Ref<TData>
  loading: Ref<boolean>
  /** 是否已完成过一次有效加载（面板据此决定是否重新 load；新鲜失败不置位以允许重试，
   *  过期失败——load 期间发生过 save——视同加载完成置位，数据已由 save 回填为最新值） */
  loadedOnce: Ref<boolean>
  saving: Ref<boolean>
  error: Ref<string | null>
  load: () => Promise<void>
  reload: () => Promise<void>
  save: (next: TData) => Promise<boolean>
}

export function createPersistedConfig<TData>(options: PersistedConfigOptions<TData>): PersistedConfig<TData> {
  // 泛型 Ref 的 UnwrapRef 会坍缩内部类型，断言回 Ref<TData>（Vue 泛型 ref 的惯用处理）
  const data = ref(options.fallback()) as Ref<TData>
  const loading = ref(false)
  const loadedOnce = ref(false)
  const saving = ref(false)
  const error = ref<string | null>(null)

  /** 在途请求复用：多组件同帧挂载时只发起一次 IPC */
  let loadInFlight: Promise<void> | null = null
  /** 单调保存版本号：save 成功即自增；load 响应落地前比对，过期响应（load 期间发生过 save）丢弃，
   *  防止迟到的 load 结果覆盖用户刚保存的表 */
  let saveVersion = 0

  async function load(): Promise<void> {
    if (loadInFlight) return loadInFlight
    loadInFlight = (async () => {
      loading.value = true
      error.value = null
      // 发起时记录版本号，供响应落地（含失败降级）前比对
      const versionAtRequest = saveVersion
      try {
        const payload = await options.read()
        if (saveVersion !== versionAtRequest) {
          // 请求期间发生过保存：远端响应已过期，丢弃数据但仍视为成功加载（避免面板反复重试）
          loadedOnce.value = true
          return
        }
        data.value = options.normalize(payload)
        loadedOnce.value = true
      } catch (e) {
        logConfigFailure('配置读取失败', e)
        // 失败降级与 error 置位同受版本守卫：load 期间发生过保存（saveVersion 已推进）时，
        // 本次请求已过期——其失败静默丢弃，不得置 error（save 成功后 error 为 null，
        // 过期失败会把面板打回错误态）也不得降级默认表（会覆盖用户刚保存的表）
        if (saveVersion === versionAtRequest) {
          error.value = describeThrown(e)
          data.value = options.fallback()
        } else {
          // 过期失败同样置位 loadedOnce（对齐上方过期成功分支的防重试口径）：数据已由
          // save 回填为最新值，不置位会让面板按「未加载过」反复自动 load 形成重试循环；
          // 新鲜失败保持不置位——面板 error+重试按钮的降级路径依赖该契约
          loadedOnce.value = true
        }
      } finally {
        loading.value = false
        loadInFlight = null
      }
    })()
    return loadInFlight
  }

  /** 跨窗口配置变更后的重载入口：不复用在途请求——
   *  在途 load 发起于变更广播之前，直接复用会把变更前的磁盘值当最新落地，跨窗口同步静默失效；
   *  先等在途请求结算再发起一次全新 load（与 fontSize.ts reload 同口径） */
  async function reload(): Promise<void> {
    const inflight = loadInFlight
    if (inflight) await inflight.catch(() => undefined)
    await load()
  }

  /** 保存整表；返回是否成功。
   *  busy 拒绝（注释固化，有意设计）：saving 在途时直接返回 false，不排队补跑——
   *  面板保存按钮已由 :loading/:disabled 双锁，并发保存只可能来自异常路径；
   *  排队会引入「后写覆盖先写」的时序歧义，拒绝并由调用方按失败提示重试更可预期。
   *  返回值为唯一成败信号：共享槽 error 可能被并发 load() 失败污染，不可作判定依据 */
  async function save(next: TData): Promise<boolean> {
    if (saving.value) return false
    saving.value = true
    error.value = null
    try {
      const payload = await options.write(next)
      // 回填以响应归一化为准（主进程可能去重/截断），响应缺字段回退本次提交值
      data.value = options.normalize(payload ?? next)
      // 保存成功即推进版本号，使在途 load 响应过期；成功终态覆盖并发 load 留下的错误。
      saveVersion += 1
      error.value = null
      return true
    } catch (e) {
      logConfigFailure('配置保存失败', e)
      error.value = describeThrown(e)
      return false
    } finally {
      saving.value = false
    }
  }

  return { data, loading, loadedOnce, saving, error, load, reload, save }
}
