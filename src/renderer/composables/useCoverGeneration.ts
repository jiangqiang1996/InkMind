// 封面生成入口编排（模块级单例状态，对齐 usePomodoro/useTypewriterSound 模式）：
// EditorToolbar 按钮与文件树右键菜单两处入口共享同一份对话框开关与配置快照，
// 宿主 EditorLayout 以粘滞门（stickyMounted.coverGenerate）懒挂载 CoverGenerateDialog。
// 入口前置校验：providerList 无供应商弹 C().imageGeneration.notConfiguredMessage，
// 有供应商但未设默认图像模型弹 C().imageGeneration.noDefaultModelMessage，对话框都不打开。
import { ref } from 'vue'
import { C } from '@shared/app-config'
import type { ImageProviderInfo } from '@shared/types/image'
import { discreteMessage } from './discrete'
import { describeThrown } from '../utils/errors'
import { useEditorStore, isVisualKind } from '../stores/editor'

// ── 模块级单例状态：入口（工具栏/右键菜单）与对话框组件跨实例共享 ──
const visible = ref(false)
/** 触发入口时携带的提示词来源文件（工作空间相对路径；null = 空白提示词起步） */
const sourcePath = ref<string | null>(null)
/** openFor 前置校验时拉取的配置快照：对话框直接消费，省一次重复 IPC */
const providers = ref<ImageProviderInfo[]>([])
const defaultImageModelId = ref<string | null>(null)
/** providerList IPC 在途防重入：连点入口只发起一次校验 */
let checking = false

export function useCoverGeneration() {
  /** 打开封面生成对话框（path = 提示词预填来源文件，可省略）。
   *  图像模型未就绪时以对应中文提示拒绝打开（与 dsh generate_image 工具的 EAGENT_CONFIG
   *  文案同源：未配任何模型 = notConfiguredMessage，配了但没设默认 = noDefaultModelMessage） */
  async function openFor(path?: string): Promise<void> {
    if (visible.value || checking) return
    checking = true
    try {
      const resp = await window.inkmind.image.providerList()
      providers.value = Array.isArray(resp?.providers) ? resp.providers : []
      defaultImageModelId.value = resp?.defaultImageModelId ?? null
    } catch (e) {
      console.error('[useCoverGeneration] 图像供应商配置读取失败:', e)
      discreteMessage.error(`读取图像生成配置失败：${describeThrown(e)}`)
      return
    } finally {
      checking = false
    }
    // 两种未配置形态分流提示：没有供应商 → 去添加；已有供应商但没设默认 → 去设默认
    // （混用一条会把用户引回已完成的「添加供应商与模型」）
    if (providers.value.length === 0) {
      discreteMessage.warning(C().imageGeneration.notConfiguredMessage)
      return
    }
    if (!defaultImageModelId.value) {
      discreteMessage.warning(C().imageGeneration.noDefaultModelMessage)
      return
    }
    // 入口未显式给 path 时回退当前激活的文本标签（EditorToolbar 按钮语境）
    sourcePath.value = path ?? activeTextTabPath()
    visible.value = true
  }

  /** 当前激活文本标签的路径（视觉标签 diff/图片/档案无提示词语义，返回 null） */
  function activeTextTabPath(): string | null {
    const editor = useEditorStore()
    const tab = editor.tabs.find(t => t.id === editor.activeTabId)
    if (!tab || isVisualKind(tab)) return null
    return tab.path
  }

  function close(): void {
    visible.value = false
  }

  return { visible, sourcePath, providers, defaultImageModelId, openFor, close }
}
