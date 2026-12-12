// 内置流水线模板读取
// 捆绑 defaults/pipeline-templates.json：服务出厂种子与「工作空间未初始化」的回退路径；
// 常规读取走工作空间全量文件（template-store.ts）。模板内容不以 TS 常量硬编码。
import type { PipelineTemplate } from '../../shared/types/pipeline.js'
import { readValidatedBundledPipelineTemplates } from './template-store.js'

/** 出厂模板全集（逐条过校验；任一坏条目即使整份清单失败，绝不返回合法子集）。 */
export async function getBundledTemplates(): Promise<PipelineTemplate[]> {
  return readValidatedBundledPipelineTemplates()
}
