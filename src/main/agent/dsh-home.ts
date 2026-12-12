// dsh 主目录（harness home）的钉住点：工作空间根。
//
// 为什么必须**引导最早期**就钉（而不是等 harness 引导期再设）：
// profile 目录与档位声明都挂在 dsh 主目录下，且用户插件的安装目录（<dsh 主目录>/plugins）
// 同样随它走——引导前钉住可避免启动环境里的旧 DSH_HOME 把配置读写劈到两份目录。
//
// 口径：dsh 主目录 = 工作空间根（profile 原生化之后随工作空间走，绝不落用户主目录 ~/.dsh）；
// 未配置工作空间（首次启动未选目录）时不钉（保持进程原值，交由 harness 引导期处理）。
/**
 * 把 dsh 主目录钉到工作空间根（幂等；未配置工作空间时不改动环境）。
 *
 * @param workspaceRoot - 工作空间根（null / 空 = 尚未配置）
 * @returns 实际钉住的 dsh 主目录；未钉时返回 null
 */
export function pinDshHome(workspaceRoot: string | null | undefined): string | null {
  if (typeof workspaceRoot !== 'string' || workspaceRoot.trim() === '') return null
  const root = workspaceRoot.trim()
  process.env.DSH_HOME = root
  return root
}
