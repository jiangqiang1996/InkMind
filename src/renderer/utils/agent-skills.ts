// 代理技能加载器（右侧对话与悬浮写作助手共用的单一实现）。
// 此前两个 store 各持一份逐字相同的 loadSkillsForAgent（世代守卫 + 数组兜底），
// 统一收敛到此；store 侧只保留各自的触发编排。
// 本模块不依赖 Vue/Pinia 之外的状态，世代计数器内聚于闭包。
import type { Ref } from 'vue'
import type { SkillManifest } from '@shared/types/skills'
import { C } from '@shared/app-config'
import { describeThrown } from './errors'

function logAgentSkillsFailure(action: 'load' | 'stale-reject', error: unknown): void {
  if (typeof window === 'undefined') return
  const detail = describeThrown(error)
  try {
    void Promise.resolve(window.inkmind.log.write(
      'error',
      `代理技能${action === 'load' ? '加载' : '过期加载'}失败：${detail}`,
      'agent-skills-loader',
    )).catch(() => undefined)
  } catch {
    // 日志桥异常不得让技能加载产生未处理 rejection
  }
}

interface AgentSkillsLoader {
  /** 加载指定代理的可用技能；过期响应（加载期间代理已切换/再次加载）静默丢弃 */
  load: (agentId: string) => Promise<void>
  /** 使在途加载全部过期（切换代理/会话时先调用，再清空列表，避免旧技能集闪现） */
  invalidate: () => void
}

export function createAgentSkillsLoader(
  skills: Ref<SkillManifest[]>,
  currentAgentId: () => string | undefined | null,
): AgentSkillsLoader {
  let generation = 0
  async function load(agentId: string) {
    const requestGeneration = ++generation
    const stale = (): boolean => {
      try {
        return requestGeneration !== generation || currentAgentId() !== agentId
      } catch {
        // 身份读取异常按过期处理，禁止迟到响应污染当前代理。
        return true
      }
    }
    try {
      // d.ts 已声明响应形态，无需再断言；Array.isArray 兜底保留（跨进程载荷不可信，
      // 信封对象本身同样不可信——result 缺失时取属性即抛，落入侵吞分支反而丢失「载荷异常」的定位）
      const result = await window.inkmind.skills.forAgent({ agentId })
      if (!stale()) {
        skills.value = Array.isArray(result?.skills) ? result.skills : []
      }
    } catch (e) {
      if (stale()) {
        logAgentSkillsFailure('stale-reject', e)
        return
      }
      // 首启引导态（工作空间未选择）列表窗常驻挂载的全局助手预载技能：未初始化是合法态，
      // 静默回退空列表（斜杠提示自然消失）；其余错误写入 renderer 日志供故障取证。
      const message = describeThrown(e)
      if (message.includes(C().uiMessages.workspaceNotReady)) {
        skills.value = []
        return
      }
      logAgentSkillsFailure('load', e)
      skills.value = []
    }
  }
  return { load, invalidate: () => { ++generation } }
}
