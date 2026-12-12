// 三区域字号 store（IDEA 式 Ctrl+滚轮缩放）：左侧文件树 sidebar / 编辑区 editor / 底部时间轴 timeline。
// 持久化经 settings IPC（工作空间 .inkmind/font-sizes.json）——删除工作空间内容即恢复出厂默认。
// 消费方：EditorLayout（sidebar/timeline :style 变量覆写 + ctrl+滚轮/键位缩放）、
// EditorCanvas（editor 的 --ink-fs-prose/--ink-editor-zoom）、设置页字号面板。
import { ref } from 'vue'
import { defineStore } from 'pinia'
import type { FontSizeArea, FontSizes } from '@shared/font-sizes'
import { defaultFontSizes, fontSizeRanges, areaFontVars, clampFontSize, normalizeFontSizes } from '@shared/font-sizes'
import { C } from '@shared/app-config'
import { describeThrown } from '../utils/errors'

function logFontSizeFailure(action: 'load' | 'save', error: unknown): void {
  try {
    void Promise.resolve(window.inkmind.log.write(
      'error',
      `字号配置${action === 'load' ? '读取' : '保存'}失败：${describeThrown(error)}`,
      'font-size-store',
    )).catch(() => undefined)
  } catch {
    // 日志桥自身异常不得覆盖原始字号 IPC 错误
  }
}

export const useFontSizeStore = defineStore('fontSize', () => {
  const fontSizes = ref<FontSizes>({ ...defaultFontSizes() })
  const loading = ref(false)
  /** 是否已成功完成过一次加载（失败不置位以允许重试） */
  const loadedOnce = ref(false)
  const saving = ref(false)
  const error = ref<string | null>(null)
  /** 内存中已调整但尚未落盘的字号：设置页字号面板据此在跨窗口重载覆盖在途调整前给出脏标记守卫提示 */
  const hasUnsavedAdjustment = ref(false)

  /** 在途请求复用：多组件同帧挂载时只发起一次 IPC */
  let loadInFlight: Promise<void> | null = null
  /** 单调保存版本号：load 响应落地前比对，过期响应（load 期间发生过 save）丢弃（与 selectionActions store 同口径） */
  let saveVersion = 0
  /** 请求代际与错误归属：较晚发起的操作拥有错误槽，较早的迟到失败不得覆盖新错误。 */
  let operationVersion = 0
  let errorOperationVersion = 0
  let errorSource: 'load' | 'save' | null = null
  /** 滚轮连续缩放的防抖落盘定时器 */
  let saveTimer: ReturnType<typeof setTimeout> | null = null
  /** 保存在途期间的写盘请求（trailing 标记）：当前保存结束后在 finally 补跑一次，避免被拒绝的保存直接丢失最新内存值 */
  let pendingSave = false
  /** 在途保存提交的快照引用：flush 据此区分「只是本次提交的值还没回来」与「期间真的又改了」 */
  let savingSnapshot: typeof fontSizes.value | null = null

  async function load(): Promise<void> {
    if (loadInFlight) return loadInFlight
    loadInFlight = (async () => {
      loading.value = true
      const requestVersion = ++operationVersion
      if (errorSource !== 'save') {
        error.value = null
        errorSource = null
        errorOperationVersion = requestVersion
      }
      const versionAtRequest = saveVersion
      try {
        const result = await window.inkmind.settings.fontSizesGet()
        if (saveVersion !== versionAtRequest) {
          loadedOnce.value = true
          return
        }
        // 在途调整守卫（与 catch 分支/reload 同口径）：用户已调整但防抖尚未结算（saveVersion 未推进）时
        // 磁盘旧值不得整体覆盖内存调整——随后结算的防抖 save 会把回退值固化落盘
        if (!hasUnsavedAdjustment.value) fontSizes.value = normalizeFontSizes(result?.fontSizes)
        loadedOnce.value = true
      } catch (e) {
        if (saveVersion === versionAtRequest && requestVersion >= errorOperationVersion) {
          error.value = describeThrown(e)
          errorSource = 'load'
          errorOperationVersion = requestVersion
          // 在途调整守卫：已有未落盘调整（防抖 save 尚未结算）时不得重置为出厂默认——
          // 随后结算的 save 会把默认值刷盘，静默覆盖磁盘上原本的合法值；保留内存现场仅记错误
          if (!hasUnsavedAdjustment.value) fontSizes.value = { ...defaultFontSizes() }
        }
        logFontSizeFailure('load', e)
      } finally {
        loading.value = false
        loadInFlight = null
      }
    })()
    return loadInFlight
  }

  /** 跨窗口配置变更（fontSizes）后的重载入口：不复用在途请求——
   *  在途 load 发起于变更广播之前，直接复用会把变更前的磁盘值当最新落地，跨窗口同步静默失效。
   *  在途调整守卫（与 FontSizesPanel 的挂载侧守卫双层）：本窗防抖窗口内有未落盘调整时跳过重载，
   *  否则磁盘旧值覆盖调整后，随后结算的防抖 save 会把回退值固化落盘 */
  async function reload(): Promise<void> {
    if (hasUnsavedAdjustment.value) return
    const inflight = loadInFlight
    if (inflight) await inflight.catch(() => undefined)
    await load()
  }

  /** 立即落盘（组件卸载冲刷 / 防抖窗口结算）；返回是否成功。
   *  字号变更一律先经 applySize 即时写入内存（fontSizes），save 只负责把当前内存值刷到磁盘。
   *  保存在途时被拒绝会登记 pendingSave 尾随标记，并在本次保存结束的 finally 补跑一次：
   *  防抖结算与卸载冲刷都可能撞在途保存，无尾随标记则最新内存值被直接丢弃 */
  async function save(): Promise<boolean> {
    if (saving.value) {
      pendingSave = true
      return false
    }
    saving.value = true
    const requestVersion = ++operationVersion
    error.value = null
    errorSource = null
    errorOperationVersion = requestVersion
    try {
      // 展平为纯对象再跨进程：Vue 响应式 Proxy 无法被结构化克隆（Electron IPC 抛 An object could not be cloned）
      const before = fontSizes.value
      savingSnapshot = before
      const result = await window.inkmind.settings.fontSizesSave({ fontSizes: { ...before } })
      // 在途调整守卫：applySize 每次整体替换 fontSizes.value（引用变化即期间发生过调整）。
      // 响应携带的是提交时刻快照，回写会覆盖在途调整且误清脏标记——跳过回写与清除，
      // 交给尾随 save（saveDebounced/pendingSave 路径）收敛最新内存值
      if (fontSizes.value === before) {
        fontSizes.value = normalizeFontSizes(result?.fontSizes ?? before)
        hasUnsavedAdjustment.value = false
      }
      saveVersion += 1
      return true
    } catch (e) {
      if (requestVersion >= errorOperationVersion) {
        error.value = describeThrown(e)
        errorSource = 'save'
        errorOperationVersion = requestVersion
      }
      logFontSizeFailure('save', e)
      return false
    } finally {
      saving.value = false
      savingSnapshot = null
      // 尾随标记结算：在途期间收到过保存请求则补跑一次，保证最新内存值落盘
      if (pendingSave) {
        pendingSave = false
        void save()
      }
    }
  }

  /** 滚轮连续缩放的防抖落盘：内存值已即时生效，写盘合并为一次 IPC（clearTimeout 对 null 天然无操作） */
  function saveDebounced(): void {
    clearTimeout(saveTimer ?? undefined)
    saveTimer = setTimeout(() => {
      saveTimer = null
      void save()
    }, C().editor.fontSizeSaveDebounceMs)
  }

  /** 卸载冲刷：防抖窗口内退出时补一次落盘，不丢最后一步缩放。
   *  判据取「内存有未落盘调整」而非「有防抖定时器」：一次保存失败后定时器已清、
   *  脏标记仍在（保存成功才清除），此时直接 return 会让编辑器路径永远补不了盘。
   *  保存在途时挂尾随标记（本次提交的是发起时刻快照，期间的调整由收尾补跑落地）。
   *  失败收尾的保存不在途，冲刷照常补盘。 */
  function flush(): void {
    // 防抖定时器一律先清：在途分支若把它留下，尾随保存已经覆盖本次调整，定时器到期还会再打一次 IPC
    if (saveTimer) {
      clearTimeout(saveTimer)
      saveTimer = null
    }
    if (saving.value) {
      // 在途保存提交的是发起时刻的快照；卸载冲刷若直接返回，期间的调整随渲染进程销毁丢失。
      // 只有「期间真的又改过」（引用变化）才挂尾随标记——本次已包含的值不重复 IPC。
      if (hasUnsavedAdjustment.value && fontSizes.value !== savingSnapshot) pendingSave = true
      return
    }
    if (hasUnsavedAdjustment.value) void save()
  }

  /** 字号变更的唯一写入口（滚轮步进 / 设置页输入滑杆 / 恢复出厂三路径共用）：
   *  钳制在区域范围内、值变化才即时写内存并走防抖落盘；同时置未落盘调整标记（save 成功后清除） */
  function applySize(area: FontSizeArea, next: number): void {
    const clamped = clampFontSize(area, next)
    if (clamped === fontSizes.value[area]) return
    fontSizes.value = { ...fontSizes.value, [area]: clamped }
    hasUnsavedAdjustment.value = true
    saveDebounced()
  }

  /** 步进调整单区域字号（ctrl+滚轮/键位共用） */
  function step(area: FontSizeArea, delta: number): void {
    applySize(area, fontSizes.value[area] + delta)
  }

  /** 直接设定单区域字号（设置页数值输入/滑杆共用） */
  function setSize(area: FontSizeArea, value: number): void {
    applySize(area, value)
  }

  /** 单区域恢复出厂默认 */
  function resetArea(area: FontSizeArea): void {
    applySize(area, fontSizeRanges()[area].default)
  }

  /** 区域容器的 CSS 变量覆写（挂 :style）；默认值时为空对象——渲染结果与出厂完全一致 */
  function varsFor(area: FontSizeArea): Record<string, string> {
    return areaFontVars(area, fontSizes.value[area])
  }

  return { fontSizes, loading, loadedOnce, saving, error, hasUnsavedAdjustment, load, reload, save, flush, step, setSize, resetArea, varsFor }
})
