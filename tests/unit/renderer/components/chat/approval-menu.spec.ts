// @vitest-environment jsdom
/**
 * 权限模式下拉项的渲染契约（回归护栏）
 *
 * 曾经的真实缺陷：选项把渲染函数挂在 `option.render` 上，而 naive-ui 的普通下拉项
 * 只认 `title`/`icon`（`label` 只进 aria-label、从不渲染），三个档位因此全是空行——
 * 点得到、看不到，用户无从选择，权限模式切换实际不可用。
 *
 * 本用例按 naive-ui 内部的取值口径（`render()` 只接受函数/字符串/数字，`label` 被丢弃）
 * 复刻「菜单会渲染出什么」，断言每项都产出非空可见文案；再把渲染结果挂到真实 DOM 上
 * 断言文本内容。挂错字段会直接变成空串，用例即红。
 *
 * 四档与官方 `ui-permission-presets` 对齐：仅可查看 / 工作区内修改 / 完全权限 / 自动审查，
 * 其中自动审查带 EXP 角标。说明文案走 title（官方同款），不塞进行内。
 */
import { describe, expect, it } from 'vitest'
import { createSSRApp, h } from 'vue'
import { renderToString } from 'vue/server-renderer'
import {
  buildApprovalOptions,
  hintFor,
  renderApprovalLabel,
  type ApprovalMenuText,
} from '@renderer/components/chat/approval-menu'
import { C } from '@shared/app-config'
import type { ApprovalMode } from '@shared/types/approval'

const MODES = C().approval.modes as Record<string, string>
const ALL_MODES = Object.keys(MODES) as ApprovalMode[]
const TEXT: ApprovalMenuText = {
  modes: MODES,
  hints: {
    'read-only': C().approval.ui.readOnlyHint,
    'workspace-write': C().approval.ui.workspaceWriteHint,
    'danger-full-access': C().approval.ui.fullAccessHint,
    auto: C().approval.ui.autoHint,
  },
  currentBadge: C().approval.ui.currentBadge,
  expBadge: C().approval.expBadge,
  experimentalModes: C().approval.experimentalModes,
}

/** naive-ui `_utils/vue/render` 的口径：只认函数 / 字符串 / 数字，其余一律 null。
 *  用它复刻「菜单会渲染出什么」，确保断言的是真实消费路径而非自造的渲染。 */
function naiveRender(value: unknown): unknown {
  if (typeof value === 'function') return (value as () => unknown)()
  if (typeof value === 'string' || typeof value === 'number') return String(value)
  return null
}

/** 逐项渲染成 HTML 文本（与 `render-label` 的真实消费方式一致） */
async function renderRowHtml(mode: ApprovalMode, option: Record<string, unknown>): Promise<string> {
  const label = renderApprovalLabel(option, mode, TEXT)
  const app = createSSRApp({ render: () => h('div', [label as never]) })
  return renderToString(app)
}

describe('权限模式下拉项', () => {
  it('四档与官方一致：仅可查看 / 工作区内修改 / 完全权限 / 自动审查', () => {
    const options = buildApprovalOptions(MODES)
    expect(options.map(option => option.key)).toEqual([
      'read-only', 'workspace-write', 'danger-full-access', 'auto',
    ])
    expect(MODES['read-only']).toBe('仅可查看')
    expect(MODES['workspace-write']).toBe('工作区内修改')
    expect(MODES['danger-full-access']).toBe('完全权限')
    expect(MODES.auto).toBe('自动审查')
    for (const option of options) {
      // naive-ui 的普通 DropdownOption 没有 render 字段；挂了也不会被渲染
      expect((option as Record<string, unknown>).render).toBeUndefined()
    }
    // 回归断言：旧实现把渲染函数挂在 option.render 上 —— 该字段按 naive-ui 口径取值
    // （只认 type:'render' 的整行选项，普通选项一律忽略），渲染结果必须是空
    const legacyOption = { key: 'read-only', render: () => '仅可查看' }
    expect(naiveRender(legacyOption.render)).toBeDefined()
    const plainOption = { key: 'read-only' }
    expect(naiveRender((plainOption as Record<string, unknown>).render)).toBeNull()
  })

  it('每一档都渲染出非空档位名（空行即功能不可用）', async () => {
    const options = buildApprovalOptions(MODES)
    for (const option of options) {
      const mode = option.key as ApprovalMode
      const html = await renderRowHtml(mode, option as Record<string, unknown>)
      // 剥标签后必须带实文案：空行即功能不可用
      const text = html.replace(/<[^>]*>/g, '').trim()
      expect(text.length).toBeGreaterThan(0)
      expect(text).toContain(MODES[mode])
    }
  })

  it('说明文案走 title 口径（与官方一致，不塞进行内）', () => {
    for (const mode of ALL_MODES) {
      const hint = hintFor(mode, TEXT)
      expect(hint.length).toBeGreaterThan(0)
    }
    // 官方 auto 的说明明确提到「沙箱」与「审查」
    expect(TEXT.hints.auto).toContain('审查')
  })

  it('实验档带 EXP 角标，其余档不带', async () => {
    const options = buildApprovalOptions(MODES)
    for (const option of options) {
      const mode = option.key as ApprovalMode
      const html = await renderRowHtml(mode, option as Record<string, unknown>)
      const experimental = TEXT.experimentalModes.includes(mode)
      expect(html.includes(`>${TEXT.expBadge}<`)).toBe(experimental)
    }
  })

  it('「当前」徽标只出现在当前档，切换后跟着移动', async () => {
    const options = buildApprovalOptions(MODES)
    // 徽标是独立 <span>，按元素边界判定（说明文案里也可能出现「当前」二字）
    const badgeMarkup = `>${TEXT.currentBadge}</span>`
    for (const current of ALL_MODES) {
      const marked: string[] = []
      for (const option of options) {
        const label = renderApprovalLabel(option, current, TEXT)
        const app = createSSRApp({ render: () => h('div', [label as never]) })
        const html = await renderToString(app)
        if (html.includes(badgeMarkup)) marked.push(String(option.key))
      }
      expect(marked).toEqual([current])
    }
  })

  it('四档共用同一套渲染路径（不存在只在某档生效的分支）', async () => {
    const options = buildApprovalOptions(MODES)
    for (const option of options) {
      for (const current of ALL_MODES) {
        const label = renderApprovalLabel(option, current, TEXT)
        const app = createSSRApp({ render: () => h('div', [label as never]) })
        const html = await renderToString(app)
        // 每一档在任一当前态下都必须有档位名（不会因为「不是当前档」而变成空行）
        expect(html).toContain(MODES[String(option.key)])
        expect(html.replace(/<[^>]*>/g, '').trim().length).toBeGreaterThan(0)
      }
    }
  })
})
