// 文件沙箱的写闸门（官方 `SandboxMode` 词汇的宿主侧执法点）。
//
// 官方四档权限预设（仅可查看 / 工作区内修改 / 完全权限 / 自动审查）本质是
// **文件沙箱模式 × 审批策略**的组合，其中前三档的差异全在沙箱模式上：
//   read-only          写操作一律拒绝（与工具绑定、审批模式无关）
//   workspace-write    只允许写会话工作区（cwd）之内的路径
//   danger-full-access 不限制文件写入
//
// 本项目不挂官方 `dsh-fs-sandbox` 后端（它要求沙箱提供方与进程级隔离，与 Electron
// 主进程内的写入车道冲突），改由 `InkMindFileSystem` 在写入口承接同一个模式词汇——
// 模式由官方 `ctx.sandboxPolicy.resolve()` 按会话算出（`sandbox/mode` 事件已由官方
// session 投影折叠），宿主只负责执行。因此「界面档位 → 沙箱模式 → 实际拒绝」是一条
// 由官方策略服务驱动的单链，不存在第二套口径。
//
// 本模块只放纯判据，落盘入口（inkmind-fs 的 writeText/editText）负责调用。
import type { SandboxExecutionPolicy } from '@deepseek-ai/dsh-sandbox'
import { C } from '../../shared/app-config.js'
import { sandboxModeForApproval } from '../../shared/types/approval.js'
import { getApprovalMode } from '../settings/runtime-settings.js'

/** 官方 SandboxMode 词汇（`SandboxExecutionPolicy['mode']` 的子集，用于收窄与校验） */
export const SANDBOX_MODES = ['read-only', 'workspace-write', 'danger-full-access'] as const
export type SandboxMode = (typeof SANDBOX_MODES)[number]

/** 运行时校验：外部传入的 mode 字符串可能来自旧日志/覆盖层，非法值不参与裁决 */
export function isSandboxMode(value: unknown): value is SandboxMode {
  return typeof value === 'string' && (SANDBOX_MODES as readonly string[]).includes(value)
}

/** 一次写操作在沙箱维度上的裁决结果 */
export type SandboxWriteVerdict =
  | { allowed: true }
  | { allowed: false; code: 'FS_PERMISSION_DENIED'; reason: string }

/**
 * 判断本次写操作是否被沙箱策略放行。
 *
 * 语义与官方沙箱后端一致：`workspace-write` 的边界就是会话工作区根（`cwd`），
 * 越界即拒；`read-only` 是无条件拒绝。缺失策略（策略服务未挂载）时本纯函数按「不限制」处理
 * （与官方 `ctx.fs.sandboxMode === undefined` 同口径）；宿主写入口必须先经
 * `fallbackSandboxPolicy()` 用工作空间权限模式补齐，不得把缺失策略直接当放行。
 *
 * @param policy 官方逐调用策略（`ctx.sandboxPolicy.resolve()` 的返回值）
 * @param insideWorkspace 目标是否落在会话工作区之内（调用方已做路径归一与包含性判定）
 */
export function sandboxWriteVerdict(
  policy: SandboxExecutionPolicy | undefined,
  insideWorkspace: boolean,
): SandboxWriteVerdict {
  if (!policy) return { allowed: true }
  if (!isSandboxMode(policy.mode)) return { allowed: true }
  if (policy.mode === 'danger-full-access') return { allowed: true }
  if (policy.mode === 'workspace-write') {
    return insideWorkspace
      ? { allowed: true }
      : {
        allowed: false,
        code: 'FS_PERMISSION_DENIED',
        reason: '当前权限模式是「工作区内修改」：只能写当前会话的工作区，不能写到工作区之外',
      }
  }
  return {
    allowed: false,
    code: 'FS_PERMISSION_DENIED',
    reason: '当前权限模式是「仅可查看」：文件写入已被禁用（切换到「工作区内修改」或以上再写入）',
  }
}

/**
 * 官方沙箱策略服务的宿主读取面（装配期登记一次）。
 *
 * 官方 `write`/`edit` 由 `@deepseek-ai/dsh-tool-fs` 逐调用把 `ctx.sandboxPolicy.resolve()`
 * 的结果作为策略对象传进文件系统提供方，所以那条车道天然拿到档位。**自定义落盘工具**
 * （章节事务族 `chapter_*` 与 `generate_image`）走自己的落盘通道、不经过官方 fs 契约，
 * 必须经这里**用同一个源**取当前会话的档位——否则「仅可查看」只挡住官方 fs，
 * 正文与封面照样写得进去，档位名不副实。
 *
 * 登记的是运行时 **ctx 而不是服务实例**：`sandboxPolicy` 是带 inject 的官方服务，
 * 挂载那一刻尚未就绪（cordis 按依赖调度），必须逐次现取。未登记或服务未装配时返回
 * undefined（无约束后端不声称约束，与官方同口径）。
 */
let sandboxRuntimeCtx: { get?: (name: string) => unknown } | undefined

/** 装配期登记运行时的根 ctx（dsh-runtime 引导期调用一次） */
export function attachSandboxRuntimeContext(ctx: { get?: (name: string) => unknown } | undefined): void {
  sandboxRuntimeCtx = ctx
}

/** 本会话当前生效的文件沙箱档位（权限模式四档的沙箱轴）；服务不在位时 undefined */
export function currentSandboxPolicy(session: unknown): SandboxExecutionPolicy | undefined {
  const getter = sandboxRuntimeCtx?.get
  if (typeof getter !== 'function' || session === undefined) return undefined
  try {
    const service = getter('sandboxPolicy') as {
      resolve?: (request: { session?: unknown }) => { mode?: unknown } | undefined
    } | undefined
    const resolved = service?.resolve?.({ session })
    return isSandboxMode(resolved?.mode) ? { mode: resolved.mode } as SandboxExecutionPolicy : undefined
  } catch {
    return undefined
  }
}

/** 测试复位（模块级单例状态隔离） */
export function resetSandboxEnforcementForTests(): void {
  sandboxRuntimeCtx = undefined
}

/**
 * 当前权限模式 → 本会话应写入的沙箱档位（**建会话入口的唯一取法**）。
 *
 * 权限模式是工作空间级偏好（settings.yaml 的 inkmind-approval 段），沙箱档位由
 * `approval.sandboxMode` 映射到官方 SandboxMode 词汇。七个建会话入口（主对话、
 * 命令面、跨书委派、对外 MCP 驱动、工作流单元、工作流驱动器、CLI）全部从这里取，
 * 保证「用户切了档位」在所有入口一致落地——各写一份映射会让新入口静默落回部署默认。
 *
 * 读设置失败一律回退出厂模式（fail-open 到安全默认）：档位是安全增强，不该让一次
 * 设置读盘故障把「开不了会话」变成新的故障面。
 */
export async function currentSessionSandboxMode(): Promise<string> {
  return sandboxModeForApproval(
    await getApprovalMode().catch(() => C().approval.defaultMode),
    C().approval.sandboxMode,
    C().dsh.sandbox.defaultMode,
  )
}

/**
 * 官方策略服务缺席时的兜底策略（fail-closed）：把工作空间级权限模式映射成同一套沙箱档位，
 * 而不是把「服务没装配」解释成「没有限制」。官方策略在场时调用方应优先使用官方逐调用策略。
 */
export async function fallbackSandboxPolicy(): Promise<SandboxExecutionPolicy> {
  const mode = await currentSessionSandboxMode()
  return { mode: isSandboxMode(mode) ? mode : C().dsh.sandbox.defaultMode } as SandboxExecutionPolicy
}

