// 技能可见性裁决面：用户/会话级工具拒绝清单（技能声明的依赖工具被拒时整包不可见）。
// 单独成模块避免 dsh-tools ↔ fs-access 的值依赖环（两者都需要该判定）。
//
// 只吃会话 denyTools，不吃图像/问答的会话可见性：那两个门控只决定工具本身是否可见，
// 不决定技能是否可加载——依赖 generate_image 的封面技能自带「只交付提示词」降级路径，
// 依赖 ask_user_question 的技能把提问写成「可用时才问」，整包隐藏会让这些能力连降级路径一起消失。
// 与 dsh-runtime 的装配期技能门控（options.denyTools）保持同一口径。
import type { AgentIdentity } from './dsh-tools.js'

export function skillGateDeniedTools(
  identity: Pick<AgentIdentity, 'denyTools' | 'sessionDeniedTools'>,
): string[] {
  return [...new Set([...(identity.denyTools ?? []), ...(identity.sessionDeniedTools ?? [])])]
}
