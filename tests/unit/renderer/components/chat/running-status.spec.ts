// @vitest-environment jsdom
// 本轮运行指示（对齐 DeepSeek Harness RunningStatus）：自持时钟、暂停冻结、占位隐藏、分隔线、卸载清理。
// 唯一有意差异：文案为「思考中」。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick, reactive, type App } from 'vue'
import RunningStatus from '@/renderer/components/chat/RunningStatus.vue'

interface StatusProps {
  startTime: number | null
  paused: boolean
  holding: boolean
  divider: boolean
}

let app: App | null = null
let host: HTMLElement | null = null

async function mountStatus(initial: Partial<StatusProps> = {}) {
  const props = reactive<StatusProps>({ startTime: null, paused: false, holding: false, divider: false, ...initial })
  host = document.createElement('div')
  document.body.appendChild(host)
  app = createApp({ render: () => h(RunningStatus, props) })
  app.mount(host)
  await nextTick()
  return {
    props,
    root: () => host!.querySelector<HTMLElement>('[data-chat-running]')!,
    content: () => host!.querySelector<HTMLElement>('.turn-status-content')!,
    status: () => host!.querySelector<HTMLElement>('[role="status"]'),
    divider: () => host!.querySelector<HTMLElement>('.turn-status-divider')!,
    async update(patch: Partial<StatusProps>) {
      Object.assign(props, patch)
      await nextTick()
    },
  }
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date(5_000))
})

afterEach(() => {
  app?.unmount()
  app = null
  host?.remove()
  host = null
  vi.useRealTimers()
})

describe('RunningStatus', () => {
  it('缺少开始时间时只显示静态文案且不分配时钟', async () => {
    const view = await mountStatus()
    expect(view.content().textContent).toBe('思考中')
    expect(vi.getTimerCount()).toBe(0)
    await view.update({ startTime: 1_000 })
    expect(view.content().textContent).toBe('思考中，用时 4秒 ···')
    expect(vi.getTimerCount()).toBe(1)
    await view.update({ startTime: null })
    expect(view.content().textContent).toBe('思考中')
    expect(vi.getTimerCount()).toBe(0)
  })

  it('整秒推进耗时，暂停冻结并在恢复时从开始时间重算', async () => {
    const view = await mountStatus({ startTime: 1_000 })
    expect(view.content().textContent).toBe('思考中，用时 4秒 ···')
    vi.advanceTimersByTime(2_000)
    await nextTick()
    expect(view.content().textContent).toBe('思考中，用时 6秒 ···')
    await view.update({ paused: true })
    expect(vi.getTimerCount()).toBe(0)
    const frozen = view.content().textContent
    vi.advanceTimersByTime(5_000)
    await nextTick()
    expect(view.content().textContent).toBe(frozen)
    await view.update({ paused: false })
    expect(vi.getTimerCount()).toBe(1)
    expect(view.content().textContent).toBe('思考中，用时 11秒 ···')
  })

  it('占位态保留 DOM 但不显示不播报且不保留时钟', async () => {
    const view = await mountStatus({ startTime: 1_000, holding: true })
    expect(view.root().hasAttribute('data-holding')).toBe(true)
    expect(view.root().getAttribute('aria-hidden')).toBe('true')
    expect(view.status()).toBeNull()
    expect(vi.getTimerCount()).toBe(0)
    await view.update({ holding: false })
    expect(view.root().hasAttribute('data-holding')).toBe(false)
    expect(view.status()?.textContent).toBe('思考中')
    expect(vi.getTimerCount()).toBe(1)
  })

  it('分隔线仅在可见条件成立时显示', async () => {
    const view = await mountStatus({ startTime: 1_000 })
    expect(view.divider().hasAttribute('data-visible')).toBe(false)
    await view.update({ divider: true })
    expect(view.divider().hasAttribute('data-visible')).toBe(true)
  })

  it('开始时间晚于本地时钟时耗时不为负', async () => {
    const view = await mountStatus({ startTime: 6_000 })
    expect(view.content().textContent).not.toContain('-')
    vi.advanceTimersByTime(3_000)
    await nextTick()
    expect(view.content().textContent).not.toContain('-')
  })

  it('卸载清理时钟', async () => {
    await mountStatus({ startTime: 1_000 })
    expect(vi.getTimerCount()).toBe(1)
    app?.unmount()
    app = null
    expect(vi.getTimerCount()).toBe(0)
  })
})
