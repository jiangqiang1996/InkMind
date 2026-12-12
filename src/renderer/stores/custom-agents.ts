// 自定义代理设置面板状态（.inkmind/agents/custom-agents.json 真源，main 侧 custom-agent-store 校验落盘）。
// 面板仅消费本 store：清单加载/保存/删除三动作与错误槽内聚；跨窗口刷新经 settings:renderer-config-changed(customAgents) 广播触发面板 reload。
import { ref } from 'vue'
import { defineStore } from 'pinia'
import type { CustomAgentDraft, CustomAgentRecord } from '@shared/types/plan-features'
import { C } from '@shared/app-config'
import { describeThrown } from '../utils/errors'

type CustomAgentsState = 'loading' | 'loaded' | 'error'

// busy 守卫文案（不复用 invalidInput『参数无效』，语义分离）：真源 defaults/constants.json customAgent.messages.busy，调用点读取

export const useCustomAgentsStore = defineStore('customAgents', () => {
  const agents = ref<CustomAgentRecord[]>([])
  const state = ref<CustomAgentsState>('loading')
  const error = ref('')
  const saving = ref(false)
  let loadVersion = 0

  async function load(): Promise<void> {
    const version = ++loadVersion
    state.value = 'loading'
    error.value = ''
    try {
      const result = await window.inkmind.customAgents.list()
      if (version !== loadVersion) return
      // 清单通道失败不 reject（{ success:false, agents:[], reason }）：不读 success 会把
      // 「工作空间未就绪/读取异常」呈现为空清单且 state=loaded，用户无任何错误反馈
      if (result.success === false) {
        state.value = 'error'
        error.value = result.reason ?? '加载自定义代理失败'
        return
      }
      agents.value = Array.isArray(result.agents) ? result.agents : []
      state.value = 'loaded'
    } catch (e) {
      if (version !== loadVersion) return
      state.value = 'error'
      error.value = describeThrown(e)
      console.error('加载自定义代理失败:', e)
      void Promise.resolve(window.inkmind?.log?.write?.('error', `加载自定义代理失败: ${describeThrown(e)}`, 'custom-agents-store')).catch(() => undefined)
    }
  }

  /** 保存（新建或重命名更新）；成功返回 null，失败返回中文原因（调用方直接提示） */
  async function save(draft: CustomAgentDraft, originalId?: string): Promise<string | null> {
    if (saving.value) return C().customAgent.messages.busy
    saving.value = true
    try {
      const result = await window.inkmind.customAgents.save(originalId === undefined ? { agent: draft } : { agent: draft, originalId })
      if (!result.success) return result.reason ?? C().customAgent.messages.invalidInput
      await load()
      return null
    } catch (e) {
      console.error('保存自定义代理失败:', e)
      return describeThrown(e)
    } finally {
      saving.value = false
    }
  }

  /** 删除自定义代理；成功返回 null，失败返回中文原因 */
  async function remove(id: string): Promise<string | null> {
    if (saving.value) return C().customAgent.messages.busy
    saving.value = true
    try {
      const result = await window.inkmind.customAgents.delete({ id })
      if (!result.success) return result.reason ?? C().customAgent.messages.notFound
      await load()
      return null
    } catch (e) {
      console.error('删除自定义代理失败:', e)
      return describeThrown(e)
    } finally {
      saving.value = false
    }
  }

  return { agents, state, error, saving, load, save, remove }
})
