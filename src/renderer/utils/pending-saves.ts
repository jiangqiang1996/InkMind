// 关窗/离开路由前的待落盘收口登记表。
//
// 为什么需要独立登记：文本标签的脏态在 editor store 里，宿主关窗守卫能直接看到；
// 思维导图 / 时间轴 / 角色关系图 / 工作流编排各自持有本地防抖定时器与草稿，Vue 的
// onBeforeUnmount 在「真正关闭窗口」时并不保证执行，防抖窗口内的最后一次编辑会静默丢失。
// 各编辑器挂载时登记一个「是否有待落盘内容 + 立即落盘」的探针，宿主在关窗/路由离开时统一收口。
interface PendingSaveProbe {
  /** 是否存在尚未落盘的编辑（含保存中） */
  hasPending: () => boolean
  /** 立即落盘并等待收口；返回 false 表示保存失败或仍有未落盘内容 */
  flush: () => boolean | void | Promise<boolean | void>
  /** 所属标签路径（可选）：支持按标签单独查询/收口（关闭/切换画布标签） */
  path?: () => string
}

const probes = new Set<PendingSaveProbe>()

/** 登记探针，返回注销函数（组件卸载时调用）。 */
export function registerPendingSave(probe: PendingSaveProbe): () => void {
  probes.add(probe)
  return () => { probes.delete(probe) }
}

function probeHasPending(probe: PendingSaveProbe): boolean {
  try {
    return probe.hasPending()
  } catch {
    // 探针自身异常按「无待落盘」处理：不能让一次状态读取故障拦住用户关窗
    return false
  }
}

function probesForPath(path: string): PendingSaveProbe[] {
  return [...probes].filter(probe => {
    try {
      return probe.path?.() === path
    } catch {
      return false
    }
  })
}

function probesUnderPath(path: string): PendingSaveProbe[] {
  const prefix = `${path}/`
  return [...probes].filter(probe => {
    try {
      const probePath = probe.path?.()
      return probePath === path || (probePath?.startsWith(prefix) ?? false)
    } catch {
      return false
    }
  })
}

/** 是否存在任何待落盘的编辑器内容（宿主据此决定是否需要拦截关窗）。 */
export function hasPendingSaves(): boolean {
  for (const probe of probes) {
    if (probeHasPending(probe)) return true
  }
  return false
}

/** 指定标签路径的编辑器是否仍有待落盘内容（关闭/切换画布标签前局部检查）。 */
export function hasPendingSaveForPath(path: string): boolean {
  return probesForPath(path).some(probeHasPending)
}

async function flushProbes(list: PendingSaveProbe[]): Promise<boolean> {
  const results = await Promise.allSettled(list.map(async probe => {
    if (!probeHasPending(probe)) return true
    try {
      const flushed = await probe.flush()
      if (flushed === false) return false
      return !probeHasPending(probe)
    } catch {
      return false
    }
  }))
  return results.every(result => result.status === 'fulfilled' && result.value === true)
}

/** 收口全部待落盘内容（并行、逐项隔离；失败不阻断其余编辑器）。
 *  返回是否全部成功且已无待落盘内容：false 时宿主必须中止关窗/路由离开，不能静默丢弃。 */
export async function flushPendingSaves(): Promise<boolean> {
  return flushProbes([...probes])
}

/** 收口指定标签路径的编辑器探针；无探针或已干净返回 true。 */
export async function flushPendingSaveForPath(path: string): Promise<boolean> {
  return flushProbes(probesForPath(path))
}

/** 路径自身及其子目录下是否存在待落盘编辑器内容（移动/重命名目录前守卫）。 */
export function hasPendingSavesUnder(path: string): boolean {
  return probesUnderPath(path).some(probeHasPending)
}

/** 收口路径自身及子目录下全部编辑器探针（移动/重命名/剪切前必须先落盘旧路径，失败即取消操作）。 */
export async function flushPendingSavesUnder(path: string): Promise<boolean> {
  return flushProbes(probesUnderPath(path))
}
