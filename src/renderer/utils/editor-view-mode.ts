/**
 * Markdown 编辑器视图模式（三模式：编辑 / 分屏 / 预览）的真源与判定。
 *
 * - 类型与持久化解析：EditorLayout 落 localStorage（constants.storageKeys.markdownViewMode）；
 * - split 进退判定带迟滞（constants.editor.split.hysteresis）：在阈值线附近来回拖栏宽度时
 *   不得反复进退闪烁——进入需 ≥ 阈值 + 迟滞，退化需 < 阈值，迟滞区间内保持现状。
 *
 * 本模块纯函数、零副作用、不读 DOM（宽度由调用方实测传入）。
 */

/** 编辑器视图模式：edit=仅编辑、preview=仅预览、split=左右分屏 */
export type EditorViewMode = 'edit' | 'preview' | 'split'

/** 分屏退化后停留的活跃侧（最近一次用户手势所在侧） */
export type EditorActiveSide = 'edit' | 'preview'

const EDITOR_VIEW_MODES: readonly EditorViewMode[] = ['edit', 'preview', 'split']

/** 类型守卫：判断任意值是否为合法视图模式 */
export function isEditorViewMode(value: unknown): value is EditorViewMode {
  return typeof value === 'string' && (EDITOR_VIEW_MODES as readonly string[]).includes(value)
}

/** 从持久化字符串解析视图模式；非法/缺省回落 edit（首次进入的默认态） */
export function parseEditorViewMode(value: string | null | undefined): EditorViewMode {
  return isEditorViewMode(value) ? value : 'edit'
}

/**
 * split 进退判定（带迟滞）：
 * - 当前未分屏：容器宽度 ≥ 阈值 + 迟滞量才进入 split；
 * - 当前已分屏：容器宽度 < 阈值才退化（≥ 阈值一律维持）。
 * 迟滞区间（[阈值, 阈值+迟滞)）内保持现状不动，避免拖栏过程中反复进退。
 */
export function resolveSplitActive(
  width: number,
  threshold: number,
  hysteresis: number,
  currentlySplit: boolean,
): boolean {
  return currentlySplit ? width >= threshold : width >= threshold + hysteresis
}

/** 按当前模式与宽度求解实际渲染模式：非 split 请求原样返回；split 请求按迟滞判定，
 *  不满足时退化为活跃侧单栏（用户手势所在侧，避免突然弹回另一侧） */
export function resolveEffectiveViewMode(
  requested: EditorViewMode,
  width: number,
  threshold: number,
  hysteresis: number,
  currentlySplit: boolean,
  activeSide: EditorActiveSide,
): EditorViewMode {
  if (requested !== 'split') return requested
  return resolveSplitActive(width, threshold, hysteresis, currentlySplit) ? 'split' : activeSide
}
