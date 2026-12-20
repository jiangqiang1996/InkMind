// 任务范围策略（系统提示词硬边界）。
//
// 职责：决定未点名请求的候选范围与批量确认规则，不改变读取权限（读取范围见 read-policy.ts）。
// 产品口径：
// - 对话上下文里的指称对象优先承接（「这个文件/它/刚才那份」默认指前文对象），
//   编辑器切换标签不改变任务对象；
// - 右栏对话不感知编辑器当前打开文件，也不提供读取当前文件的工具；
// - 浮窗会话由宿主直接绑定当前文件，绑定路径作为会话上下文注入；
// - 未点名也未指代时按内容类型在默认读取域内确定全部候选，过多时先确认是否全部处理。
//
// 规则文本真源 = defaults/constants.json 的 agents.taskScopePolicy 段（宿主硬规则，禁止覆盖）。
import { C } from '../../shared/app-config.js'
import { replacePlaceholder } from '../../shared/text-template.js'

interface TaskScopePolicyOptions {
  /** 交互会话 = true（缺省）；工作流/核验等无法向用户确认的会话 = false */
  interactive?: boolean
}

/** 生成任务范围系统提示段（空串 = 不注入；装载损坏时安全降级） */
export function buildTaskScopePolicyText(options: TaskScopePolicyOptions = {}): string {
  const policy = C().agents.taskScopePolicy
  if (!policy) return ''
  const rules = options.interactive === false ? policy.unattendedRules : policy.rules
  return replacePlaceholder(rules, '{threshold}', String(policy.confirmFileThreshold))
}

/** 生成浮窗绑定文件上下文（空串 = 不注入） */
export function buildFloatingBindingText(path: string): string {
  if (!path) return ''
  const template = C().agents.taskScopePolicy?.floatingBindingTemplate
  return template ? replacePlaceholder(template, '{path}', path) : ''
}
