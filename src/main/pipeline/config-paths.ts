// 流水线配置指纹涉及的工作空间配置文件路径真源。
// 大部分配置位于工作空间 .inkmind/ 根，代理/工具/技能绑定与自定义代理在 .inkmind/agents/；
// 指纹计算与真实读取路径必须共用本模块，避免两处各拼一份导致改配置不失效。
import { join } from 'node:path'
import { C } from '../../shared/app-config.js'

export interface PipelineConfigPaths {
  modelsFile: string
  modelBindingsFile: string
  agentPresetsFile: string
  customAgentsFile: string
  toolBindingsFile: string
  skillBindingsFile: string
}

export function pipelineConfigPaths(agentDir: string): PipelineConfigPaths {
  const paths = C().paths
  const agentsDir = join(agentDir, paths.agentDir)
  return {
    modelsFile: join(agentDir, paths.modelsFile),
    modelBindingsFile: join(agentDir, paths.modelBindingsFile),
    agentPresetsFile: join(agentDir, paths.agentPresetsFile),
    customAgentsFile: join(agentsDir, paths.customAgentsFile),
    toolBindingsFile: join(agentsDir, paths.toolBindingsFile),
    skillBindingsFile: join(agentsDir, paths.skillBindingsFile),
  }
}
