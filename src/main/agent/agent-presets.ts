// 代理配置加载（工作空间 .inkmind/agent-presets.yml 为真源）
// 出厂捆绑 defaults/agent-presets.yml 在选择工作空间时一次性种子进工作空间（workspace-seed.ts），
// 此后读取/保存均以工作空间文件为准；文件缺失/损坏时由 workspace-repair 启动期恢复落盘，
// 本模块的读取时回退出厂捆绑是第二道防线（覆盖修复尚未跑完的窗口期）。
//
// 文件即官方 dsh 组合条目形态（解析/序列化真源 fs/agent-presets-format.ts）：
// system-prompt 条目的 personaSuffix = 全局基础，agent-preset 条目内的 persona 行 = 各代理身份。
// 会话装配时经官方 @deepseek-ai/dsh-persona 行挂到会话作用域（dsh-runtime.mountAgentPersona）。
import { copyFile, readFile } from 'node:fs/promises'
import { describeError } from '../../shared/error-text.js'
import { join } from 'node:path'
import type { AgentPersonaConfig } from '../../shared/types/agent.js'
import { findCustomAgent } from '../fs/custom-agent-store.js'
import { C } from '../../shared/app-config.js'
import { readBundledAgentPresets } from '../fs/builtin-defaults.js'
import { writeTextAtomically } from '../fs/json-ops.js'
import {
  defaultPersona,
  parseAgentPresetsText,
  serializeAgentPresets,
  updateAgentPresetsText,
  type AgentPresetsConfig,
} from '../fs/agent-presets-format.js'

function agentPresetsFilePath(inkmindDir: string): string {
  return join(inkmindDir, C().paths.agentPresetsFile)
}

/** 读取出厂代理配置（捆绑直读；种子/恢复默认供数 + 工作空间文件缺失/损坏时的自动恢复真源） */
export async function readFactoryAgentPresets(): Promise<AgentPresetsConfig> {
  return parseAgentPresetsText(await readBundledAgentPresets())
}

/** 读取工作空间代理配置（真源）：带默认值的设置项——文件缺失/损坏自动恢复出厂默认并留痕（只读不落盘） */
export async function readAgentPresetsFile(inkmindDir: string): Promise<AgentPresetsConfig> {
  try {
    const raw = await readFile(agentPresetsFilePath(inkmindDir), 'utf-8')
    return parseAgentPresetsText(raw)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      console.warn('[agent-presets] 工作空间代理配置文件损坏，自动恢复出厂默认:', err)
    } else {
      console.warn('[agent-presets] 工作空间代理配置文件缺失，自动恢复出厂默认:', agentPresetsFilePath(inkmindDir))
    }
    return readFactoryAgentPresets()
  }
}

/** 保存代理配置：在原文件上就地更新受管字段，保留注释、未知插件行与 persona 额外字段 */
export async function writeAgentPresetsFile(inkmindDir: string, config: AgentPresetsConfig): Promise<void> {
  const path = agentPresetsFilePath(inkmindDir)
  let raw: string | null = null
  try {
    raw = await readFile(path, 'utf-8')
  } catch (error) {
    // 缺失 = 首次写入，按固定序列化创建；其它读故障不得静默覆盖（可能是权限/句柄问题）
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  if (raw !== null) {
    try {
      parseAgentPresetsText(raw)
    } catch (error) {
      // 语法损坏不得静默落成仅含受管字段的固定 YAML：保留备份并拒绝覆盖，避免丢失可修复原文
      await copyFile(path, `${path}.bak`).catch(() => undefined)
      throw new Error(`代理配置文件损坏，已保留备份并拒绝覆盖：${describeError(error)}`)
    }
  }
  await writeTextAtomically(path, raw === null ? serializeAgentPresets(config) : updateAgentPresetsText(raw, config))
}

/**
 * 组装指定代理的官方 persona 配置（挂到官方 @deepseek-ai/dsh-persona 行的形状）：
 * prefix = 代理身份段（人设）；suffix = 全局基础 + 代理补充段（基础在前，渲染在首方指导之后）；
 * complete / includeRuntimeContext 透传代理自身设置。
 * - 内置代理：persona 来自工作空间文件；文件缺该代理条目时按空 persona（仅保留全局基础）。
 * - 自定义代理：记录内 instructions 作身份段（自定义代理不读 agent-presets.yml 的代理条目，其键面为内置 AgentId）。
 * 容错口径：代理配置文件读取失败留痕降级（空配置/空人设），不阻断会话装配；
 * 自定义代理注册表损坏按 custom-agent-store 既有语义上抛（该存储对畸形记录刻意 fail-loud）。
 * 每次调用直读工作空间文件（无内存缓存）：磁盘改动对下一次会话装配立即生效。
 */
export async function buildAgentPersona(inkmindDir: string, agentId: string): Promise<AgentPersonaConfig> {
  const [config, custom] = await Promise.all([
    readAgentPresetsFile(inkmindDir).catch(err => {
      // 出厂捆绑损坏（安装完整性故障）：留痕后回退空壳，会话仍可进行
      console.error('[agent-presets] 代理配置加载失败，回退空配置:', err)
      return { base: '', agents: {} } as AgentPresetsConfig
    }),
    findCustomAgent(inkmindDir, agentId),
  ])
  const persona = custom
    ? { ...defaultPersona(), prefix: custom.instructions }
    : config.agents[agentId] ?? defaultPersona()
  const suffix = [config.base, persona.suffix].filter(Boolean).join('\n\n')
  return {
    prefix: persona.prefix,
    suffix,
    complete: persona.complete,
    includeRuntimeContext: persona.includeRuntimeContext,
  }
}
