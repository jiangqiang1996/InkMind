// 面板宽度：拖拽 + 键盘 + 持久化 + 「不设绝对上限」的间接围栏，全仓唯一实现。
//
// 四个消费方：小说工作台左栏（目录树）、右栏（AI 助手对话面板）、列表窗口右侧全局助手面板
// （另有浮窗写作助手复用同一 store，不走本模块）。底栏高度是垂直尺寸、模型不同
// （上限按视口高的一半），留在 EditorLayout 自持。
//
// 宽度模型（规则反转）：面板不设自己的最大宽度，上限由左侧区域的最小宽度反推——
//   小说工作台：上限 = 视口宽 − 编辑区保底 − 手柄 −（左侧目录树展开 ? 目录树宽 + 手柄 : 0）
//   列表窗口：  上限 = 视口宽 − 列表保底 − 手柄
// 这样「尽可能拖大」与「其余区域仍完整可用」同时成立：拖到极限时左侧恰好停在它的最小宽度，
// 不会把编辑区/列表挤没，也不需要面板自己去猜一个 maxWidth。
//
// 上限随视口实时收敛：视口变窄时两侧一起让位（列表窗此前完全没有这段收敛，
// 记忆宽度在小窗下会把小说列表挤到 0）。
//
// 宽度 ref 由宿主持有并传入：工作台两侧的上限互相依赖另一侧的当前宽度，
// 两侧 ref 必须在上限函数首次求值前就存在，故不能由本模块在构造时自建。
import { onBeforeUnmount, onMounted, ref, type Ref } from 'vue'
import { savePanelWidth, resizeKeyboardStepPx } from '../utils/panel-geometry'
import { beginPointerSession } from '../utils/pointer-session'

/** 面板所锚定的边缘：决定指针位移与方向键到宽度的符号 */
export type PanelAnchor = 'left' | 'right'

interface PanelWidthOptions {
  /** 宿主持有的宽度 ref（初值经 utils/panel-geometry.loadPanelWidth 载入，控制器接管其写入） */
  width: Ref<number>
  /** 持久化键与缺省宽度（Home 复位目标；控制器在每次键盘调整与拖拽收尾时落盘） */
  storageKey: string
  defaultWidth: number
  minWidth: number
  /**
   * 该侧当前可用上限：由宿主按「视口 − 左侧保底」实时计算。
   * 传入函数而非数值：视口变化与另一侧开合都会让它变，ref 读数无法覆盖这些时机。
   */
  maxWidth: () => number
  /** 面板锚定边缘（左栏锚左缘、对话面板锚右缘）；缺省 'right' */
  anchor?: PanelAnchor
  /**
   * 是否自行收敛（resize 事件与载入时）。缺省 true（单面板宿主，两侧无互相依赖）。
   * 工作台三栏传 false：收敛顺序（右侧先让位、再左侧）由 EditorLayout 统一编排，
   * 两侧各自独立收敛会按读取到的新旧宽度互相挤压。
   */
  clampOnResize?: boolean
}

interface PanelWidthController {
  /** 本地拖拽态：驱动手柄 is-dragging 高亮（宽度本身是传入的 ref，此处只回读） */
  dragging: Ref<boolean>
  startDrag: (event: MouseEvent) => void
  /** 方向键步进 / Home 复位缺省；步长恒为 constants ui.workspaceLayout.resizeKeyboardStepPx */
  handleResizeKey: (event: KeyboardEvent) => void
  /** 视口/另一侧变化后收敛到当前上限（宿主在展开另一侧、窗口 resize 时调用） */
  clamp: () => void
}

export function usePanelWidth(options: PanelWidthOptions): PanelWidthController {
  const { width, storageKey, defaultWidth, minWidth, maxWidth, anchor = 'right', clampOnResize = true } = options
  const dragging = ref(false)
  let cleanup: (() => void) | null = null
  // 锚左缘：指针右移为加宽；锚右缘：指针左移为加宽
  const sign = anchor === 'left' ? 1 : -1

  function clampValue(value: number, ceiling: number, floor: number): number {
    // 上限不得低于下限：极窄视口下两侧保底之和可能超过视口宽，此时保底优先（面板被压到下限）
    return Math.min(Math.max(ceiling, floor), Math.max(floor, value))
  }

  function clamp(): void {
    if (dragging.value) return
    const next = clampValue(width.value, maxWidth(), minWidth)
    if (next !== width.value) width.value = next
  }

  function startDrag(event: MouseEvent): void {
    // 仅左键（主键）可发起拖拽：右键/中键在手柄上不得进入拖拽态（右键菜单与滚动语义保留）
    if ((event.button ?? 0) !== 0) return
    // 双拖互斥：两侧手柄的 mousedown 可同时命中。上一轮的拆除函数按监听器身份精确摘除
    // （beginPointerSession 返回的 disposer 闭包持有自己的 onMove），故收尾后不存在残留监听，
    // onMove 无需再按拖拽态自检——那个守卫是为「单槽存拆除函数」的旧实现准备的，现已不可达
    cleanupDrag()
    dragging.value = true
    const startX = event.clientX
    const startWidth = width.value
    const onMove = (ev: MouseEvent): void => {
      width.value = clampValue(startWidth + sign * (ev.clientX - startX), maxWidth(), minWidth)
    }
    const onUp = (): void => {
      dragging.value = false
      savePanelWidth(storageKey, width.value)
      cleanupDrag()
    }
    // 监听装配/user-select 抑制/blur 兜底由 beginPointerSession 统一承担
    cleanup = beginPointerSession(onMove, onUp)
  }

  function cleanupDrag(): void {
    const dispose = cleanup
    cleanup = null
    dragging.value = false
    dispose?.()
  }

  function handleResizeKey(event: KeyboardEvent): void {
    if (event.key === 'ArrowLeft' || event.key === 'ArrowRight' || event.key === 'Home') event.preventDefault()
    else return
    if (event.key === 'Home') width.value = clampValue(defaultWidth, maxWidth(), minWidth)
    // ArrowRight 恒为「按屏幕向右」，锚右缘的面板向右即收窄（sign 负责翻转）
    else width.value = clampValue(width.value + sign * (event.key === 'ArrowRight' ? resizeKeyboardStepPx() : -resizeKeyboardStepPx()), maxWidth(), minWidth)
    savePanelWidth(storageKey, width.value)
  }

  const onViewportResize = (): void => clamp()
  if (clampOnResize) {
    // 载入即收敛：存量宽度可能来自更宽的视口或旧版保底（上限推导随保底调整而变），
    // 不先钳到当前上限，首帧就会把对侧区域挤破；setup 期执行（早于首绘）无可见跳变
    clamp()
    onMounted(() => window.addEventListener('resize', onViewportResize))
  }
  onBeforeUnmount(() => {
    if (clampOnResize) window.removeEventListener('resize', onViewportResize)
    // 拖拽中卸载（切窗口/切布局）：先把最后一帧宽度落盘，与 usePipelineDrawer 同口径。
    if (dragging.value) savePanelWidth(storageKey, width.value)
    cleanupDrag()
  })

  return { dragging, startDrag, handleResizeKey, clamp }
}
