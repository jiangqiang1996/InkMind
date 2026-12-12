// 权限模式下拉的选项构造与逐项渲染（ChatApprovalSelect 与单测共用，单一真源）
//
// 官方 `ui-permission-presets` 的菜单形态（逐字对齐）：
//   仅可查看 / 工作区内修改 / 完全权限 / 自动审查 EXP
// 每项 = 图标 + 名称 (+ 实验档角标)，当前项带「当前」标记；说明文案进 title 而非行内
// （官方也是 title——行内塞说明会把菜单撑成四行一组，与旁边的模型/档位菜单不成体系）。
//
// naive-ui 的下拉项只认 `title` / `icon`（`label` 会被写进 aria-label 但**从不渲染**），
// 内容必须经 `render-label` 扩展点给出。曾经把渲染函数挂在 `option.render` 上：该字段只对
// `type: 'render'` 的整行自绘选项有效，普通选项一律忽略——三项因此全是空行，点得到、
// 看不到，用户无从选择（功能实际不可用）。本模块把「选项形状」与「渲染函数」成对导出，
// 单测据同一份产物断言「每一项都渲染出非空文案」，防止再次退化为空行。
import { h, type VNodeChild } from 'vue'
import type { DropdownOption } from 'naive-ui'
import type { ApprovalMode } from '@shared/types/approval'

export interface ApprovalMenuText {
  /** 档位 id → 展示名（constants approval.modes） */
  modes: Record<string, string>
  /** 档位 id → 一句话语义说明（constants approval.ui.*Hint） */
  hints: Record<string, string>
  /** 当前档徽标文案（constants approval.ui.currentBadge） */
  currentBadge: string
  /** 实验档角标（constants approval.expBadge，官方为 EXP） */
  expBadge: string
  /** 带角标的档位（constants approval.experimentalModes） */
  experimentalModes: readonly string[]
}

/** 档位 id → 稳定的内联 SVG 图标路径（避免引入图标组件依赖，同时保持菜单左对齐） */
const GLYPHS: Record<string, string> = {
  // shield：仅可查看 / 工作区内修改 / 完全权限 / 自动审查各用不同轮廓
  'read-only': 'M12 3l7 3v6c0 4.5-3 7.5-7 9-4-1.5-7-4.5-7-9V6l7-3z',
  'workspace-write': 'M4 20h16M6 16l9-9 3 3-9 9H6v-3z',
  'danger-full-access': 'M12 3l7 3v6c0 4.5-3 7.5-7 9-4-1.5-7-4.5-7-9V6l7-3zm-1 5v5h2V8h-2zm0 6v2h2v-2h-2z',
  auto: 'M12 3l7 3v6c0 4.5-3 7.5-7 9-4-1.5-7-4.5-7-9V6l7-3zm-3 8l2 2 4-4',
}

/** 选项形状：只带 key（正文交给 renderApprovalLabel 的 render-label 扩展点） */
export function buildApprovalOptions(modes: Record<string, string>): DropdownOption[] {
  return Object.keys(modes).map(mode => ({ key: mode }))
}

/** 图标（内联 SVG，currentColor 跟随菜单项文字色）；key 用档位 id，稳定可复用 */
function glyph(mode: string): VNodeChild {
  const path = GLYPHS[mode]
  if (!path) return null
  return h('svg', {
    key: mode,
    viewBox: '0 0 24 24',
    width: 16,
    height: 16,
    fill: 'none',
    stroke: 'currentColor',
    'stroke-width': 1.6,
    'stroke-linecap': 'round',
    'stroke-linejoin': 'round',
    'aria-hidden': 'true',
  }, [h('path', { d: path })])
}

/** 逐项渲染：图标 + 档位名 + （实验）角标 + （当前档）标记 */
export function renderApprovalLabel(
  option: DropdownOption,
  currentMode: ApprovalMode,
  text: ApprovalMenuText,
): VNodeChild {
  const mode = option.key as string
  const experimental = text.experimentalModes.includes(mode)
  return h('div', { style: 'display:flex;align-items:center;gap:8px;padding:2px 0;' }, [
    h('span', { style: 'display:inline-flex;flex:0 0 auto;color:var(--ink-text-sub);' }, [glyph(mode)]),
    h('span', { style: 'font-weight:500;' }, text.modes[mode] ?? mode),
    experimental
      ? h('span', {
        style: 'color:var(--ink-text-disabled);font-size:10px;letter-spacing:0.2px;',
      }, text.expBadge)
      : null,
    mode === currentMode
      ? h('span', { style: 'margin-left:auto;color:var(--ink-accent);font-size:12px;' }, text.currentBadge)
      : null,
  ])
}

/** 档位的一句话说明（菜单项的 title / 选择器悬停提示共用） */
export function hintFor(mode: ApprovalMode, text: ApprovalMenuText): string {
  return text.hints[mode] ?? ''
}
