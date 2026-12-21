// @vitest-environment jsdom
// 设置页「写作参数（工作空间默认）」面板：结构化载荷回显、保存结构化 JSON（含 expectedRevision）、非法拒绝、恢复出厂默认。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick, type App, type VNodeChild } from 'vue'

const messageMock = { success: vi.fn(), error: vi.fn(), warning: vi.fn() }
vi.mock('naive-ui', async (importOriginal) => {
  const actual = await importOriginal<typeof import('naive-ui')>()
  return { ...actual, useMessage: () => messageMock }
})

const GlobalWritingParamsPanel = (await import('@/renderer/components/settings/GlobalWritingParamsPanel.vue')).default
import type { GlobalWritingParamsPayload } from '@shared/project-writing-params'

const range = (min: number, max: number) => ({ min, max })
const basePayload: GlobalWritingParamsPayload = {
  schemaVersion: 1,
  revision: 'g-1',
  params: {
    'novel.chapterWords': range(2000, 3000),
    'screenplay.episodeSeconds': range(70, 130),
  },
  sources: {
    'novel.chapterWords': 'global',
    'screenplay.episodeSeconds': 'factory',
  },
  factory: {
    'novel.chapterWords': range(2100, 2500),
    'screenplay.episodeSeconds': range(60, 120),
  },
  warnings: [],
}

let app: App | null = null
let root: HTMLElement
const getParams = vi.fn(async () => basePayload)
const saveParams = vi.fn(async () => ({
  ...basePayload,
  revision: 'g-2',
  params: {
    'novel.chapterWords': range(1800, 2200),
    'screenplay.episodeSeconds': range(90, 150),
  },
  sources: { 'novel.chapterWords': 'global' as const, 'screenplay.episodeSeconds': 'global' as const },
}))

function mount() {
  root = document.createElement('div')
  document.body.appendChild(root)
  app = createApp({ render: () => h(GlobalWritingParamsPanel) })
  app.component('n-spin', { setup: () => () => h('span', 'loading') })
  app.component('n-alert', {
    props: ['title'],
    setup(props: { title?: string }, { slots }: { slots: Record<string, (() => VNodeChild) | undefined> }) {
      return () => h('div', { class: 'n-alert' }, [props.title, slots.default?.()].filter(Boolean) as never)
    },
  })
  app.component('n-tag', {
    setup(_props: unknown, { slots }: { slots: Record<string, (() => VNodeChild) | undefined> }) {
      return () => h('span', { class: 'n-tag' }, [slots.default?.()].filter(Boolean) as never)
    },
  })
  app.component('n-button', {
    props: ['disabled', 'loading'],
    emits: ['click'],
    setup(props: { disabled?: boolean }, { slots, emit }: { slots: Record<string, (() => VNodeChild) | undefined>; emit: (event: string) => void }) {
      return () => h('button', { disabled: props.disabled, onClick: () => emit('click') }, (slots.default?.() ?? []) as never)
    },
  })
  app.component('n-input-number', {
    props: ['value', 'disabled'],
    emits: ['update:value'],
    setup(props: { value?: number | null; disabled?: boolean }, { emit }: { emit: (event: string, value: number | null) => void }) {
      return () => h('input', {
        type: 'number',
        value: props.value ?? '',
        disabled: Boolean(props.disabled),
        onInput: (event: Event) => {
          const raw = (event.target as HTMLInputElement).value
          emit('update:value', raw === '' ? null : Number(raw))
        },
      })
    },
  })
  app.mount(root)
}

async function flush(): Promise<void> {
  for (let i = 0; i < 6; i++) {
    await nextTick()
    await Promise.resolve()
  }
}

beforeEach(() => {
  getParams.mockClear()
  saveParams.mockClear()
  messageMock.success.mockClear()
  window.inkmind = {
    writingParams: { get: getParams, save: saveParams },
  } as unknown as typeof window.inkmind
})

afterEach(() => {
  app?.unmount()
  app = null
  root?.remove()
})

describe('GlobalWritingParamsPanel', () => {
  it('回显结构化区间与来源；修改后保存为结构化 JSON 对象并带 expectedRevision', async () => {
    mount()
    await flush()
    expect(getParams).toHaveBeenCalledTimes(1)
    expect(root.textContent).toContain('章节字数区间')
    expect(root.textContent).toContain('单集时长')
    expect(root.textContent).toContain('工作空间默认')
    expect(root.textContent).toContain('出厂默认')
    const min = root.querySelector('[data-testid="writing-params-global-chapterWords-min"]') as HTMLInputElement
    const max = root.querySelector('[data-testid="writing-params-global-chapterWords-max"]') as HTMLInputElement
    expect(min.value).toBe('2000')
    expect(max.value).toBe('3000')

    const save = root.querySelector('[data-testid="writing-params-global-save"]') as HTMLButtonElement
    expect(save.disabled).toBe(true)
    min.value = '1800'
    min.dispatchEvent(new Event('input'))
    const secMax = root.querySelector('[data-testid="writing-params-global-seconds-max"]') as HTMLInputElement
    secMax.value = '150'
    secMax.dispatchEvent(new Event('input'))
    await flush()
    expect(save.disabled).toBe(false)
    save.click()
    await flush()

    expect(saveParams).toHaveBeenCalledWith({
      expectedRevision: 'g-1',
      params: {
        'novel.chapterWords': { min: 1800, max: 3000 },
        'screenplay.episodeSeconds': { min: 70, max: 150 },
      },
    })
    expect(messageMock.success).toHaveBeenCalled()
    expect((root.querySelector('[data-testid="writing-params-global-chapterWords-min"]') as HTMLInputElement).value).toBe('1800')
  })

  it('非法区间行内拒绝不发请求；恢复出厂默认回填；可展开 JSON 预览', async () => {
    mount()
    await flush()
    const min = root.querySelector('[data-testid="writing-params-global-chapterWords-min"]') as HTMLInputElement
    const max = root.querySelector('[data-testid="writing-params-global-chapterWords-max"]') as HTMLInputElement
    min.value = '3000'
    min.dispatchEvent(new Event('input'))
    max.value = '2000'
    max.dispatchEvent(new Event('input'))
    await flush()
    ;(root.querySelector('[data-testid="writing-params-global-save"]') as HTMLButtonElement).click()
    await flush()
    expect(saveParams).not.toHaveBeenCalled()
    expect(root.querySelector('[data-testid="writing-params-global-error"]')?.textContent).toContain('下限不能大于上限')

    ;(root.querySelector('[data-testid="writing-params-global-reset"]') as HTMLButtonElement).click()
    await flush()
    expect((root.querySelector('[data-testid="writing-params-global-chapterWords-min"]') as HTMLInputElement).value).toBe('2100')
    expect((root.querySelector('[data-testid="writing-params-global-seconds-min"]') as HTMLInputElement).value).toBe('60')

    ;(root.querySelector('[data-testid="writing-params-global-json-toggle"]') as HTMLButtonElement).click()
    await flush()
    const json = root.querySelector('[data-testid="writing-params-global-json"]')?.textContent ?? ''
    expect(JSON.parse(json)).toEqual({ schemaVersion: 1, params: {} })
  })

  it('等值区间（固定目标）合法：min == max 可保存', async () => {
    mount()
    await flush()
    const min = root.querySelector('[data-testid="writing-params-global-seconds-min"]') as HTMLInputElement
    const max = root.querySelector('[data-testid="writing-params-global-seconds-max"]') as HTMLInputElement
    min.value = '90'
    min.dispatchEvent(new Event('input'))
    max.value = '90'
    max.dispatchEvent(new Event('input'))
    await flush()
    ;(root.querySelector('[data-testid="writing-params-global-save"]') as HTMLButtonElement).click()
    await flush()
    expect(saveParams).toHaveBeenCalledWith({
      expectedRevision: 'g-1',
      params: {
        'novel.chapterWords': { min: 2000, max: 3000 },
        'screenplay.episodeSeconds': { min: 90, max: 90 },
      },
    })
  })
})
