// @vitest-environment jsdom
// 思考披露行（对齐 DeepSeek Harness ui-chat ReasoningRow）：
// running 无障碍播报、摘要规则（running=最近已完成段落首行 / settled=首行）、签名块隐藏、点击展开正文。
import { afterEach, describe, expect, it } from 'vitest'
import { createApp, h, nextTick, reactive, type App } from 'vue'
import ThinkCard from '@/renderer/components/chat/cards/ThinkCard.vue'
import type { ReasoningCard } from '@shared/types'

let app: App | null = null
let host: HTMLElement | null = null

async function mountThink(initial: ReasoningCard) {
  const props = reactive<{ reasoning: ReasoningCard }>({ reasoning: { ...initial } })
  host = document.createElement('div')
  document.body.appendChild(host)
  app = createApp({ render: () => h(ThinkCard, props) })
  app.mount(host)
  await nextTick()
  return {
    root: () => host!.querySelector<HTMLElement>('.reasoning-row'),
    header: () => host!.querySelector<HTMLElement>('.reasoning-row-header')!,
    summary: () => host!.querySelector<HTMLElement>('.disclosure-summary-text')?.textContent ?? '',
    announcement: () => host!.querySelector<HTMLElement>('.visually-hidden')?.textContent ?? null,
    body: () => host!.querySelector<HTMLElement>('.think-body'),
    async update(patch: Partial<ReasoningCard>) {
      Object.assign(props.reasoning, patch)
      await nextTick()
    },
    async clickHeader() {
      host!.querySelector<HTMLElement>('.reasoning-row-header')!
        .dispatchEvent(new MouseEvent('click', { bubbles: true }))
      await nextTick()
    },
  }
}

afterEach(() => {
  app?.unmount()
  app = null
  host?.remove()
  host = null
})

describe('ThinkCard', () => {
  it('running 时播报运行状态并在结束后移除', async () => {
    const view = await mountThink({ content: '第一行', loading: true })
    expect(view.announcement()).toBe('运行中')
    await view.update({ loading: false })
    expect(view.announcement()).toBeNull()
  })

  it('运行中预览最近已完成段落首行，结束后回落首行', async () => {
    const view = await mountThink({ content: '第一行\n\n第二段首行\n第二段次行', loading: true })
    expect(view.summary()).toBe('第二段首行')
    await view.update({ loading: false })
    expect(view.summary()).toBe('第一行')
  })

  it('摘要移除加粗标记', async () => {
    const view = await mountThink({ content: '**加粗摘要**', loading: false })
    expect(view.summary()).toBe('加粗摘要')
  })

  it('仅签名块内容时不渲染披露行', async () => {
    const view = await mountThink({ content: '<signature>abc</signature>', loading: false })
    expect(view.root()).toBeNull()
  })

  it('点击标题行展开紧凑 Markdown 正文并可再次收起', async () => {
    const view = await mountThink({ content: '第一行\n第二行', loading: false })
    expect(view.header().getAttribute('aria-expanded')).toBe('false')
    expect(view.body()).toBeNull()
    await view.clickHeader()
    expect(view.header().getAttribute('aria-expanded')).toBe('true')
    expect(view.body()?.textContent).toContain('第二行')
    await view.clickHeader()
    expect(view.header().getAttribute('aria-expanded')).toBe('false')
    expect(view.body()).toBeNull()
  })
})
