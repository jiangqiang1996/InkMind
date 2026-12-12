// 工作空间工具能力的公共形状（内部能力清单与外部驱动模式清单共用）。
//
// 这里只放「注册层需要的形状」，不放任何执行体：内部清单在 capabilities.ts，
// 外部清单在 mcp-server/external/capabilities.ts；两份清单各自持有自己的工具与描述，
// 共享的确定性执行体在 basic-ops.ts（建书/列书）与 agent/import-ops.ts（导入）。
import type { ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'

/** 单个工具能力：名称 + 描述 + 参数规格 + 执行体 */
export interface ToolCapability {
  /** 工具名（两套界面的共同标识；同名即同一能力） */
  name: string
  /** 人可读标题 */
  title: string
  /** 面向模型的描述 */
  description: string
  /** 参数规格（dsh ParameterSchemaSpec 形） */
  parameters: ParameterSchemaSpec
  /** 变更口径（内部模式：confirm 先建确认卡；外部模式恒为 direct） */
  mutation: 'direct' | 'confirm'
  /** 执行体：失败抛错（调用方转中文错误） */
  run(args: Record<string, unknown>): Promise<unknown>
}
