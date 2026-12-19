// 全局恢复出厂设置（工作空间级清盘 + 出厂重种子，文件域单一实现）
//
// 口径（产品需求：清除工作空间全部自定义设置，不影响小说产物）：
// - 清除 .inkmind 下全部条目（供应商与模型、API Key、代理矩阵、提示词、
//   技能、MCP、会话上下文、界面偏好、种子标记与用户残留一并出清）；
// - 清除工作空间根 AGENTS.md（由出厂种子重新落盘为出厂版本）；
// - 清除工作空间根对话附件目录（constants factoryReset.workspaceAttachmentDirs）；
// - 复位应用配置的界面偏好字段（uiPreferences/defaultAuthorName），保留 workspaceRoot 与 novels 记录；
// - 清盘后复用 ensureWorkspaceStructure（目录补齐 + 出厂种子 + 导入态自愈；配置修复已移至
//   启动后台链，清盘后全量种子落地时全部配置完好、修复无动作），与「删除整个 .inkmind =
//   恢复出厂」既有语义同源同结果。
//
// 契约：
// - 调用方须在双文件锁内执行（settings→config 单向嵌套，与 WORKSPACE_MIGRATE 同序）；
// - 调用方须已确认无在途 AI 任务/工作流/导入，且已关闭全部小说窗口；
// - 破坏性幂等：单项失败只留痕不中断（路径身份异常 fail-closed，保留现场），
//   半途中断由下次启动的种子/修复链路收敛。
import { readdir, rm } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { C } from '../../shared/app-config.js'
import { INKMIND_DIR } from '../../shared/protocol.js'
import { readAppConfigStrict, writeAppConfig, ensureWorkspaceStructure } from './workspace-init.js'
import { assertCanonicalPathWithinRoot } from './workspace-path-guard.js'
import { writeLog } from '../logger.js'
import { describeError } from '../../shared/error-text.js'

/** 恢复出厂设置报告（日志与排障取证；IPC 响应不消费） */
export interface FactoryResetReport {
  /** 已清除的 .inkmind 顶层条目名 */
  removedEntries: string[]
  /** 单项清除失败（路径身份异常/占用等）：保留现场并留痕，不中断其余条目 */
  failures: Array<{ target: string; reason: string }>
  /** 工作空间根 AGENTS.md 是否已清除（由出厂种子重新落盘） */
  agentsMdRemoved: boolean
}


/** 删除单个工作空间内条目（围栏复核 → rm）：返回是否实际删除（缺失 = 已被清除，幂等）。
 *  blockConfig:false 供 .inkmind 内部条目使用（围栏默认拒绝路径含配置目录段）。 */
async function removeEntry(
  root: string,
  target: string,
  kind: 'file' | 'directory' | 'any',
  blockConfig: boolean,
): Promise<boolean> {
  if (!existsSync(target)) {
    // 缺失形态仍做包含性复核（父目录被替换为链接时此处抛错），但不触发「路径不存在」
    assertCanonicalPathWithinRoot(root, target, { allowMissing: true, kind, blockConfig })
    return false
  }
  assertCanonicalPathWithinRoot(root, target, { kind, blockConfig })
  await rm(target, { recursive: kind !== 'file', force: true })
  return true
}

/**
 * 恢复出厂设置入口：先停掉绑定配置目录的监听，再清盘。
 * 失败语义：清盘前两步（配置可读 /.inkmind 位置合法）失败即中止且不动任何文件；
 * 进入清盘后单项失败只留痕继续，种子/修复失败向上抛（下次启动自动收敛）。
 * Windows 上 skills/agents 子目录的 fs.watch 句柄会让删除以 EPERM 失败（同一原因也使迁移
 * 的 rename 失败）；清盘完成后无论成败都重挂，失败路径保持旧根热更新可用。
 * 插件目录（工作空间根/plugins）不在清盘范围内，其监听无需停。
 */
export async function resetWorkspaceToFactory(workspaceRoot: string): Promise<FactoryResetReport> {
  const configWatch = await import('../settings/workspace-config-watch.js')
  configWatch.stopWorkspaceConfigWatch()
  try {
    return await resetWorkspaceToFactoryInner(workspaceRoot)
  } finally {
    await configWatch.restartWorkspaceConfigWatch().catch(error => {
      writeLog('warn', 'settings', `[factory-reset] 配置目录监听重挂失败: ${describeError(error)}`)
    })
  }
}

async function resetWorkspaceToFactoryInner(workspaceRoot: string): Promise<FactoryResetReport> {
  const inkmindDir = join(workspaceRoot, INKMIND_DIR)
  // 前置校验先于任何删除：应用配置可读（损坏时中止，绝不带残缺配置进入读-改-写）；
  // .inkmind 位置合法（被链接占据等身份异常 fail-closed，绝不穿透链接删除）
  const config = await readAppConfigStrict()
  assertCanonicalPathWithinRoot(workspaceRoot, inkmindDir, { allowMissing: true, kind: 'directory', blockConfig: false })

  const report: FactoryResetReport = {
    removedEntries: [],
    failures: [],
    agentsMdRemoved: false,
  }

  if (existsSync(inkmindDir)) {
    for (const entry of await readdir(inkmindDir, { withFileTypes: true })) {
      try {
        await removeEntry(workspaceRoot, join(inkmindDir, entry.name), 'any', false)
        report.removedEntries.push(entry.name)
      } catch (error) {
        report.failures.push({ target: `${INKMIND_DIR}/${entry.name}`, reason: describeError(error) })
        writeLog('warn', 'settings', `[factory-reset] .inkmind 条目清除失败（保留现场，继续其余条目）: ${entry.name} ${describeError(error)}`)
      }
    }
  }

  // 工作空间根 AGENTS.md：删除后由下方出厂种子重新落盘为出厂版本
  const instructionsFile = C().paths.workspaceInstructionsFile
  try {
    report.agentsMdRemoved = await removeEntry(workspaceRoot, join(workspaceRoot, instructionsFile), 'file', false)
  } catch (error) {
    report.failures.push({ target: instructionsFile, reason: describeError(error) })
    writeLog('warn', 'settings', `[factory-reset] 工作空间指令文件清除失败（保留现场）: ${describeError(error)}`)
  }

  // 对话附件目录（dsh 附件存储与其缓存布局；目录缺失为常态）
  for (const rel of C().factoryReset.workspaceAttachmentDirs) {
    const target = join(workspaceRoot, ...rel.split('/').filter(Boolean))
    try {
      if (await removeEntry(workspaceRoot, target, 'directory', true)) {
        writeLog('info', 'settings', `[factory-reset] 对话附件目录已清除: ${rel}`)
      }
    } catch (error) {
      report.failures.push({ target: rel, reason: describeError(error) })
      writeLog('warn', 'settings', `[factory-reset] 对话附件目录清除失败（保留现场）: ${rel} ${describeError(error)}`)
    }
  }

  // 应用配置复位：仅界面偏好字段回出厂，workspaceRoot 与 novels 记录原样保留
  await writeAppConfig({ ...config, uiPreferences: {}, defaultAuthorName: '' })
  // 出厂重种子 + 配置修复 + 导入态自愈（种子失败向上抛：调用方反馈失败，下次启动链路仍会收敛）
  await ensureWorkspaceStructure(workspaceRoot)

  writeLog(
    'warn',
    'settings',
    `[factory-reset] 工作空间已恢复出厂设置: 清除条目 ${report.removedEntries.length}，` +
      `失败 ${report.failures.length}，AGENTS.md ${report.agentsMdRemoved ? '已重置' : '未存在或未清除'}`,
  )
  return report
}
