// 图像生成设置 store：图像供应商 CRUD / 测试连接 / 默认图像模型 / 全局默认作者名。
// 与 stores/settings.ts 分离的原因：settings.ts 已近 800 行（文本供应商/绑定/技能/提示词/全局配置），
// 图像生成走独立的 window.inkmind.image.* IPC 通道族（preload 17-image-generation 段），
// 与文本供应商面板无共享状态，独立 store 避免单文件继续膨胀、也让图像面板可单独挂载加载。
// 错误口径对齐 settings.ts：IPC 抛出物经 describeThrown 归一中文写入专属错误槽（不共享 error 槽），
// toast 由各面板的 useMessage 单一通道承担。
import { C } from '@shared/app-config'
import { defineStore } from 'pinia'
import { ref } from 'vue'
import type {
  ImageProviderInfo,
  ImageProviderSaveRequest,
  ImageProviderSaveResponse,
  ImageTestResponse
} from '@shared/types/image'
import { describeThrown } from '../utils/errors'

// 真源 defaults/constants.json settings.ui.saveBusy（settings.ts SAVE_BUSY_TEXT 同源）。
// 惰性读取（与 shared/font-sizes.ts 同口径）：模块顶层（import 期）调用 C() 在常量注入
// 早于本模块的路径（新增入口/测试未走 setup 的直导）会直接抛「应用常量未初始化」，
// 属可预防的引导期脆弱点
const saveBusyText = (): string => C().settings.ui.saveBusy

function logImageFailure(action: string, cause: unknown): void {
  try {
    const write = window.inkmind?.log?.write
    if (typeof write === 'function') {
      Promise.resolve(write('warn', `${action}: ${describeThrown(cause)}`, 'image-settings')).catch(() => {})
    }
  } catch {
    // 日志桥不可用时保持图像设置面板可用。
  }
}

/** 失败归一助手（各入口共用）：文件日志与控制台留痕后返回统一失败响应——
 *  动作名与响应形态单点维护，IPC 拒绝与 handler 的 success:false 归一为同一形态 */
function normalizeFailure(action: string, cause: unknown): { success: false; reason: string } {
  logImageFailure(action, cause)
  console.error(`[image-settings] ${action}:`, cause)
  return { success: false, reason: describeThrown(cause) }
}

/** 保存类入口的忙拒绝（saving 在途守卫共用；文案真源 settings.ui.saveBusy） */
function busyResponse(): { success: false; reason: string } {
  return { success: false, reason: saveBusyText() }
}

type ImageListState = 'loading' | 'loaded' | 'empty' | 'error'

export const useImageSettingsStore = defineStore('imageSettings', () => {
  // ── 供应商列表 ──
  const providers = ref<ImageProviderInfo[]>([])
  /** 默认图像模型（'providerId:modelId'；null = 未设置） */
  const defaultImageModelId = ref<string | null>(null)
  const listState = ref<ImageListState>('loading')
  /** 列表加载失败的专属错误槽（对齐 settings.ts providersError 惯例：共享槽会被挂载流程消费清空） */
  const listError = ref('')
  const saving = ref(false)
  let loadVersion = 0

  async function loadProviders() {
    const version = ++loadVersion
    listState.value = 'loading'
    try {
      const result = await window.inkmind.image.providerList()
      // 版本守卫：并发重载时仅采纳最后一次请求的结果（与 settings.ts loadProviders 同款）
      if (version !== loadVersion) return
      providers.value = result.providers ?? []
      defaultImageModelId.value = result.defaultImageModelId ?? null
      listError.value = ''
      listState.value = providers.value.length === 0 ? 'empty' : 'loaded'
    } catch (e) {
      if (version !== loadVersion) return
      const failure = normalizeFailure('图像供应商加载失败', e)
      listError.value = failure.reason
      listState.value = 'error'
    }
  }

  /** 保存供应商（id 缺省=新建）：handler 约定返回 { success } 联合而非抛错，
   *  两处（IPC 拒绝 / success:false）归一为同一返回形态，面板据 reason 展示错误 */
  async function saveProvider(data: ImageProviderSaveRequest): Promise<ImageProviderSaveResponse> {
    if (saving.value) return busyResponse()
    saving.value = true
    try {
      const response = await window.inkmind.image.providerSave(data)
      if (response.success) await loadProviders()
      return response
    } catch (e) {
      return normalizeFailure('图像供应商保存失败', e)
    } finally {
      saving.value = false
    }
  }

  async function deleteProvider(id: string): Promise<{ success: boolean; reason?: string }> {
    if (saving.value) return busyResponse()
    saving.value = true
    try {
      const response = await window.inkmind.image.providerDelete({ id })
      if (!response.success) return { success: false, reason: response.reason ?? C().settings.ui.removeModelFailed }
      await loadProviders()
      return { success: true }
    } catch (e) {
      return normalizeFailure('图像供应商删除失败', e)
    } finally {
      saving.value = false
    }
  }

  /** 测试连接（GET models 发现口径）：失败统一归一为 { success:false, reason } 返回，面板就地展示 */
  async function testProvider(id: string): Promise<ImageTestResponse> {
    try {
      return await window.inkmind.image.test({ id })
    } catch (e) {
      return normalizeFailure('图像供应商连接测试失败', e)
    }
  }

  /** 设置/清除默认图像模型（modelId=null 清除）：成功后重载列表同步 defaultImageModelId */
  async function saveDefault(modelId: string | null): Promise<{ success: boolean; reason?: string }> {
    if (saving.value) return busyResponse()
    saving.value = true
    try {
      const response = await window.inkmind.image.saveDefault({ modelId })
      if (!response.success) return { success: false, reason: response.reason ?? C().settings.ui.defaultModelSaveFailed }
      await loadProviders()
      return { success: true }
    } catch (e) {
      return normalizeFailure('默认图像模型保存失败', e)
    } finally {
      saving.value = false
    }
  }

  // ── 全局默认作者名 ──
  let authorSavingQueue: Promise<boolean> = Promise.resolve(false)
  const authorName = ref('')
  const authorState = ref<ImageListState>('loading')
  const authorError = ref('')
  const authorSaving = ref(false)
  let authorLoadVersion = 0

  async function loadAuthor() {
    const version = ++authorLoadVersion
    authorState.value = 'loading'
    try {
      const result = await window.inkmind.image.authorGet()
      if (version !== authorLoadVersion) return
      authorName.value = result.authorName ?? ''
      authorError.value = ''
      authorState.value = 'loaded'
    } catch (e) {
      if (version !== authorLoadVersion) return
      const failure = normalizeFailure('默认作者名加载失败', e)
      authorError.value = failure.reason
      authorState.value = 'error'
    }
  }

  /** 保存全局默认作者名（空串=清除）：成功后回写 trim 值与磁盘对齐。
   *  主进程契约恒返回 { success: true }（参数非法直接抛错），失败统一走 catch 归一 */
  async function saveAuthor(name: string): Promise<boolean> {
    const task = authorSavingQueue.then(async () => {
      authorSaving.value = true
      authorLoadVersion += 1
      // 保存前清掉上一轮错误提示：一次失败不应在成功保存后继续挂着
      authorError.value = ''
      try {
        const trimmed = name.trim()
        await window.inkmind.image.authorSave({ authorName: trimmed })
        authorName.value = trimmed
        authorError.value = ''
        authorState.value = 'loaded'
        return true
      } catch (e) {
        const failure = normalizeFailure('默认作者名保存失败', e)
        authorError.value = failure.reason
        // 保存失败不得把加载态打成 error（面板的 error 分支是「读不出配置」的只读占位，
        // 会把输入框整个换掉、用户刚输入的内容无处可改）。保持 loaded，错误就地显示在输入框旁。
        authorState.value = 'loaded'
        return false
      } finally {
        authorSaving.value = false
      }
    })
    authorSavingQueue = task.catch(() => false)
    return task
  }

  /** 清掉保存错误（用户重新编辑输入时调用；不影响加载错误槽） */
  function clearAuthorSaveError(): void {
    if (authorState.value !== 'error') authorError.value = ''
  }

  return {
    providers,
    defaultImageModelId,
    listState,
    listError,
    saving,
    authorName,
    authorState,
    authorError,
    authorSaving,
    loadProviders,
    saveProvider,
    deleteProvider,
    testProvider,
    saveDefault,
    loadAuthor,
    saveAuthor,
    clearAuthorSaveError
  }
})
