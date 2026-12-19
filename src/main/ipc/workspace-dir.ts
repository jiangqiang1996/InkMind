// 工作空间目录守卫（IPC 层单一真源）：所有「必须已选工作空间」的处理器共用同一份读取与拒绝文案。
//
// 此前每个 IPC 模块各写一份（custom-agents / provider-validation / global-assistant / settings /
// workflow / skills），文案与空根处理稍有漂移就会让用户在同一个前提下看到不同报错。
import { join } from 'node:path'
import { C } from '../../shared/app-config.js'
import { INKMIND_DIR } from '../../shared/protocol.js'
import { getWorkspaceRoot } from '../fs/workspace-init.js'

/** 工作空间根（未选择/未就绪时抛统一中文原因） */
export async function requireWorkspaceRoot(): Promise<string> {
  const root = await getWorkspaceRoot()
  if (!root) throw new Error(C().uiMessages.workspaceNotReady)
  return root
}

/** 工作空间配置目录 `<root>/.inkmind`（技能/代理/模型/工作流等配置的统一落点） */
export async function requireInkmindDir(): Promise<string> {
  return join(await requireWorkspaceRoot(), INKMIND_DIR)
}
