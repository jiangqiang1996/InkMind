// 全局助手的工作空间级能力工具（与对外 MCP 同一份能力清单）。
//
// 能力面口径：**MCP 能做的，内置全局助手默认全都能做**——能力清单（main/workspace-tools/capabilities.ts）
// 是两套界面的单一真源，本文件只做「界面适配」：
//   · 直接执行的能力 → defineTool 直挂清单里的执行体（同一份实现，不复制逻辑）；
//   · 变更类能力 → 先建确认卡（用户确认后由 ipc/global-assistant.ts 的执行器调用同一执行体）。
//
// 两处刻意的口径差异（能力不缺、机制更强）：
//   · read_file / write_file 不在此注册：内置助手的原生 read / write 工具已覆盖同一能力，
//     且原生 write 走观察台账与直写车道（写入前必须已观察），比对外 MCP 的薄封装更严；
//   · create_skill 不在此注册：技能管理（manage_skills）已覆盖创建，且带绑定与多文件结构校验。
//     两者的对应关系记在 capabilityAliases（parity 单测据此核对能力面不缺口）。
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { GlobalActionParams } from '../../shared/types/global-assistant.js'
import { saveGlobalAction } from './global-action-store.js'
import { getAgentIdentity } from './agent-identity.js'
import {
  capabilityOf,
  workspaceCapabilities,
  type WorkspaceCapability,
} from '../workspace-tools/capabilities.js'
import { capabilityResultText } from '../workspace-tools/result-text.js'

import { describeError } from '../../shared/error-text.js'
/**
 * 能力别名表：对外 MCP 的工具名 → 内置全局助手的对应工具名。
 *
 * 「对应」指能力等价（不是同名）：全局助手已有更强机制覆盖该能力时记在这里，
 * parity 单测据此证明「MCP 的每个能力在内置助手侧都有落点」。
 */
export const capabilityAliases: Record<string, string> = {
  // 技能创建：内置助手用 manage_skills（带绑定 + 多文件结构校验），比对外 MCP 的 create_skill 更全
  create_skill: 'manage_skills',
  // 文件读写：内置助手的原生 read / write 走观察台账与直写车道（写入前必须已观察），机制更强
  read_file: 'read',
  write_file: 'write',
}

/** 内置全局助手已用同名工具承载的能力（清单里的同名项不再重复注册，避免工具名冲突） */
const alreadyRegistered = new Set([
  'list_novels',
  'create_novel',
  'create_screenplay',
  'update_tool_bindings',
  // 以下能力与内置代理工具（dsh-tools）或已显式注册的全局工具同名同能力：
  // 全局助手侧已由对应工具注册承载，能力清单不再重复注册一份（避免工具名冲突）。
  'save_draft',
  'script',
  'chapter_write',
  'chapter_patch',
  'chapter_begin',
  'chapter_append',
  'chapter_commit',
  'chapter_abort',
  'generate_image',
  'count_words',
  'get_writing_params',
  'inspect_body',
  'check_chapter_titles',
  'run_skill_script',
  'import_novel',
  'import_place',
  'import_finish',
  'rename_scan',
  'update_app_settings',
  'update_mcp_config',
  'manage_skills',
])

/** 变更类能力的确认卡种类（能力清单按「是否需要用户确认」标记） */
const confirmCardKinds = {
  set_setting: 'setSetting',
  save_custom_agent: 'saveCustomAgent',
  delete_custom_agent: 'deleteCustomAgent',
  install_plugin: 'installPlugin',
  remove_plugin: 'removePlugin',
  rollback_version: 'rollbackVersion',
} as const

/** 直接执行类能力的工具（能力清单 → defineTool 形态） */
function directTool(capability: WorkspaceCapability) {
  return defineTool({
    name: capability.name,
    description: capability.description,
    parameters: capability.parameters,
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value) }],
    },
    async execute(args, exec) {
      // 会话守卫：身份未注册一律拒（与其它全局工具同口径）
      if (!getAgentIdentity(exec.agent as never)) {
        return JSON.stringify({ code: 'EAGENT_SESSION', message: '会话未初始化' })
      }
      try {
        return capabilityResultText(await capability.run(args as Record<string, unknown>))
      } catch (error) {
        return JSON.stringify({
          code: 'EAGENT_MODEL',
          message: describeError(error),
        })
      }
    },
  })
}

/** 变更类能力的工具：只建确认卡（用户确认后由 IPC 执行器调用同一执行体） */
function confirmTool(capability: WorkspaceCapability) {
  return defineTool({
    name: capability.name,
    description: capability.description,
    parameters: capability.parameters,
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value) }],
    },
    async execute(args, exec) {
      // 会话守卫：身份未注册一律拒（与其它全局工具同口径）
      const identity = getAgentIdentity(exec.agent as never)
      if (!identity) {
        return JSON.stringify({ code: 'EAGENT_SESSION', message: '会话未初始化' })
      }
      try {
        const card = saveGlobalAction({
          sessionId: identity.scope.sessionId,
          kind: confirmCardKinds[capability.name as keyof typeof confirmCardKinds],
          params: args as unknown as GlobalActionParams,
          preview: previewOf(capability, args as Record<string, unknown>),
        })
        return JSON.stringify({
          ok: true,
          actionId: card.id,
          label: card.label,
          message: '确认卡已创建，等待用户确认后执行',
        })
      } catch (error) {
        return JSON.stringify({
          code: 'EAGENT_MODEL',
          message: describeError(error),
        })
      }
    },
  })
}

/** 确认卡预览行（用户确认前要看清改什么） */
function previewOf(capability: WorkspaceCapability, args: Record<string, unknown>): string[] {
  switch (capability.name) {
    case 'set_setting':
      return [
        `设置段：${String(args.namespace)}`,
        `内容：${capabilityResultText(args.section ?? {})}`,
      ]
    case 'save_custom_agent': {
      const lines = [`代理：${String(args.name)}（${String(args.id)}）`]
      if (typeof args.originalId === 'string' && args.originalId) lines.push(`更新既有代理：${args.originalId}`)
      if (Array.isArray(args.tools)) lines.push(`绑定工具：${args.tools.join('、') || '（无）'}`)
      if (Array.isArray(args.skills)) lines.push(`绑定技能：${args.skills.join('、') || '（无）'}`)
      lines.push(`指令长度：${String(args.instructions ?? '').length} 字符`)
      return lines
    }
    case 'delete_custom_agent':
      return [`删除自定义代理：${String(args.id)}`]
    case 'install_plugin':
      return [`安装插件：${String(args.name)}`, `文件数：${Array.isArray(args.files) ? args.files.length : 0}`]
    case 'remove_plugin':
      return [`移除插件：${String(args.name)}`]
    case 'rollback_version': {
      const content = typeof args.content === 'string' ? `，恢复内容 ${args.content.length} 字符` : '，恢复该版本写入前内容'
      return [`回滚版本：作品 ${String(args.novelId)} · 版本 ${String(args.versionId)}${content}`]
    }
    default:
      return [`能力：${capability.title}`]
  }
}

/**
 * 内置全局助手的能力工具集（与对外 MCP 的能力面一一对应）。
 *
 * 变更类能力的执行体在 IPC 执行器侧（ipc/global-assistant.ts）调用能力清单的同一执行体，
 * 故「能做什么」只在一处定义；本文件只决定「直接做还是先问一句」。
 */
export function createGlobalCapabilityTools(): ReturnType<typeof defineTool>[] {
  const tools: ReturnType<typeof defineTool>[] = []
  for (const capability of workspaceCapabilities) {
    if (alreadyRegistered.has(capability.name)) continue
    if (capability.name in capabilityAliases) continue
    tools.push(capability.mutation === 'confirm' ? confirmTool(capability) : directTool(capability))
  }
  return tools
}

/** 能力清单的只读导出（parity 单测与设置面板共用） */
export { workspaceCapabilities, capabilityOf }
