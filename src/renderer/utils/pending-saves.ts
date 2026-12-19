// 关窗/离开路由前的待落盘收口登记表。
//
// 为什么需要独立登记：文本标签的脏态在 editor store 里，宿主关窗守卫能直接看到；
// 思维导图 / 时间轴 / 角色关系图 / 流水线编排各自持有本地防抖定时器与草稿，Vue 的
// onBeforeUnmount 在「真正关闭窗口」时并不保证执行，防抖窗口内的最后一次编辑会静默丢失。
// 各编辑器挂载时登记一个「是否有待落盘内容 + 立即落盘」的探针，宿主在关窗/路由离开时统一收口。
interface PendingSaveProbe {
  /** 是否存在尚未落盘的编辑（含保存中） */
  hasPending: () => boolean
  /** 立即落盘并等待收口；返回 false 表示保存失败或仍有未落盘内容 */
  flush: () => boolean | void | Promise<boolean | void>
}

const probes = new Set<PendingSaveProbe>()

/** 登记探针，返回注销函数（组件卸载时调用）。 */
export function registerPendingSave(probe: PendingSaveProbe): () => void {
  probes.add(probe)
  return () => { probes.delete(probe) }
}

/** 是否存在任何待落盘的编辑器内容（宿主据此决定是否需要拦截关窗）。 */
export function hasPendingSaves(): boolean {
  for (const probe of probes) {
    try {
      if (probe.hasPending()) return true
    } catch {
      // 探针自身异常按「无待落盘」处理：不能让一次状态读取故障拦住用户关窗
    }
  }
  return false
}

/** 收口全部待落盘内容（并行、逐项隔离；失败不阻断其余编辑器）。
 *  返回是否全部成功且已无待落盘内容：false 时宿主必须中止关窗/路由离开，不能静默丢弃。 */
export async function flushPendingSaves(): Promise<boolean> {
  const results = await Promise.allSettled([...probes].map(async probe => {
    if (!probe.hasPending()) return true
    const flushed = await probe.flush()
    if (flushed === false) return false
    return !probe.hasPending()
  }))
  return results.every(result => result.status === 'fulfilled' && result.value === true)
}
