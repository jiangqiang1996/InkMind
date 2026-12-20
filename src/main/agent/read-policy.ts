// 代理读取范围策略（系统提示词硬边界）。
//
// 设计口径：
// - 用户当前轮以「只读/只看/只参考/读一下 X」限定的目标是唯一读取目标；
// - 用户只是把某文件/章节作为任务对象时，该对象必读，参照材料按代理默认读取域；
// - 无法推断时只读代理默认读取域；
// - 默认域与目标之外不主动读取，需要时先说明并请求确认。
//
// 本模块只生成系统提示词文本，不改变工具权限：文件仍按会话 cwd 围栏可达，
// 读取范围是模型行为约束，不是权限白名单。规则文本真源 = defaults/constants.json
// 的 agents.readPolicy 段；该段属宿主硬规则，装载期禁止工作空间覆盖。
import { C } from '../../shared/app-config.js'

interface ReadPolicyOptions {
  /** 交互会话 = true（缺省）；工作流/核验等无法向用户确认的会话 = false */
  interactive?: boolean
}

/** 生成当前代理的系统提示词读取范围段（空字符串 = 不注入；调用方只在有 agentId 时调用） */
export function buildReadPolicyText(agentId: string, options: ReadPolicyOptions = {}): string {
  if (!agentId) return ''
  const policy = C().agents.readPolicy
  if (!policy) return ''
  const labels = C().agents.labels as Record<string, string>
  const isBuiltin = Object.hasOwn(labels, agentId)
  const label = isBuiltin ? labels[agentId] : '当前代理'
  const scope = Object.hasOwn(policy.defaultScopes, agentId)
    ? policy.defaultScopes[agentId]
    : (isBuiltin ? policy.fallbackDefault : policy.customAgentDefault)
  const rules = options.interactive === false ? policy.unattendedRules : policy.rules
  return `${rules}\n\n【默认读取域｜${label}】\n${scope}`
}
