// 活跃会话沙箱档位登记表：权限模式切换要广播到每一条在跑会话的官方 `sandbox/mode` 轴。
// SessionManager 只持有自己创建的 live/retained 句柄；跨书委派、对外 MCP 会话与工作流单元
// 直接经 createDshSession 创建——缺此登记会让它们继续按旧档位写盘（例如切到「仅可查看」后仍可写）。
// 键按 scope.novelId 归属；dispose 时注销，避免长驻进程持有已销毁句柄。

interface TrackedSandboxSession {
  applySandboxMode(mode: string): boolean
}

interface Entry {
  novelId: string
  session: TrackedSandboxSession
}

const tracked = new Set<Entry>()

export function registerSandboxModeSession(novelId: string, session: TrackedSandboxSession): () => void {
  const entry: Entry = { novelId, session }
  tracked.add(entry)
  return () => { tracked.delete(entry) }
}

/** 把档位写给指定作品的全部已登记会话；返回成功应用数量（单条失败不阻断其余会话） */
export function applySandboxModeToTrackedSessions(novelId: string, mode: string): number {
  let applied = 0
  for (const entry of [...tracked]) {
    if (entry.novelId !== novelId) continue
    try {
      if (entry.session.applySandboxMode(mode)) applied += 1
    } catch {
      // 单会话写入失败（日志/句柄已关闭）不阻断广播；调用方仅消费成功计数
    }
  }
  return applied
}

export function applySandboxModeToAllTrackedSessions(mode: string): number {
  let applied = 0
  for (const entry of [...tracked]) {
    try {
      if (entry.session.applySandboxMode(mode)) applied += 1
    } catch {
      // 单会话写入失败不阻断广播
    }
  }
  return applied
}

export function trackedSandboxSessionCount(): number {
  return tracked.size
}

/** 测试复位（避免模块级登记表跨用例泄漏） */
export function resetSandboxModeSessionsForTests(): void {
  tracked.clear()
}
