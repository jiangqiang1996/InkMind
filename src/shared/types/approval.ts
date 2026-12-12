// 权限模式（旧称审批模式）是工作空间级用户偏好（settings.yaml 的 inkmind-approval 段）。
//
// 四档与官方 `ui-permission-presets` 逐字对齐，本质是**文件沙箱模式 × 审批策略**的组合：
// - read-only          仅可查看：沙箱拒绝一切文件写入（不需要审批，因为写不了）；
// - workspace-write    工作区内修改：沙箱只允许写会话工作区，越界/提权交审批；
// - danger-full-access 完全权限：不限制，也不再推送审批卡；
// - auto               自动审查（实验）：无沙箱，每次原生工具调用前由同一模型审查，
//                      审查拒绝的调用再由用户批准——这是唯一需要额外模型调用的档位。
//
// 沙箱模式的映射真源 = constants approval.sandboxMode（前一档 → 官方 SandboxMode 词汇），
// 后者由官方 `ctx.sandboxPolicy` 折叠进会话投影，宿主在写入口执法
// （见 main/agent/sandbox-enforcement.ts）。

/** 权限模式（与 constants approval.modes 的键同源，取值即官方 preset 机器值） */
export type ApprovalMode = 'read-only' | 'workspace-write' | 'danger-full-access' | 'auto'

/** 官方三档沙箱模式（`auto` 不在此列：它是无沙箱 + 模型审查，映射到 danger-full-access） */
export type PermissionSandboxMode = 'read-only' | 'workspace-write' | 'danger-full-access'

/** 按常量真源校验权限模式取值。 */
export function isApprovalMode(value: unknown, modes: Readonly<Record<string, string>>): value is ApprovalMode {
  return typeof value === 'string' && Object.hasOwn(modes, value)
}

/**
 * 权限模式 → 官方沙箱档位（映射真源 = constants approval.sandboxMode）。
 *
 * `auto`（自动审查）按官方描述「无沙箱运行」映射到 `danger-full-access`：
 * 它的安全边界来自逐调用模型审查，而不是文件沙箱。
 * 未知/缺失模式返回部署默认，避免把非法值写进会话日志。
 */
export function sandboxModeForApproval(
  mode: string,
  mapping: Readonly<Record<string, string>>,
  fallback: string,
): string {
  return Object.hasOwn(mapping, mode) ? mapping[mode] : fallback
}

/** 该档位是否需要先过风险确认（与官方一致：仅完全权限与自动审查） */
export function requiresRiskConfirmation(mode: ApprovalMode): boolean {
  return mode === 'danger-full-access' || mode === 'auto'
}

/** 审批请求载荷（主进程 → 渲染层；只带展示信息，不含工具参数） */
export interface ApprovalAskedPayload {
  requestId: string
  taskId: string
  agentId: string
  hostSurface: 'list' | 'novel'
  ownerNovelId: string
  /** 工具名（模型侧原始名，展示文案由 agents.toolLabels 兜底） */
  toolName: string
  /** 发起方给出的原因（为什么需要批准） */
  reason: string
  /** 本地化展示文案（官方 displayReason 的中文面） */
  displayReason: string
  /** 本次请求的来由：普通副作用工具，还是 `auto` 档的模型审查拒绝（文案与语气不同） */
  origin?: 'tool' | 'auto-review'
}

/** 审批终态（作废/超时/关窗时推送，卡片据此移除） */
export interface ApprovalSettledPayload {
  requestId: string
  reason: 'answered' | 'cancelled'
}

export type ApprovalDecision = 'allow' | 'reject'
