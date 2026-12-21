// @vitest-environment jsdom
// 项目写作参数弹窗：按项目类型展示字段、单独启用项目值、保存覆盖载荷。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick, type App, type VNodeChild } from 'vue'

vi.mock('naive-ui', async (importOriginal) => {
  const actual = await importOriginal<typeof import('naive-ui')>()
  return { ...actual, useMessage: () => ({ success: vi.fn(), warning: vi.fn(), error: vi.fn() }) }
})

const ProjectWritingParamsDialog = (await import('@/renderer/components/editor/ProjectWritingParamsDialog.vue')).default
import type { ProjectWritingParamsPayload } from '@shared/project-writing-params'

const range = (min: number, max: number) => ({ min, max })
const basePayload: ProjectWritingParamsPayload = {
  schemaVersion: 1,
  kind: 'screenplay',
  revision: 'rev-1',
  globalRevision: 'g-1',
  projectRevision: 'p-1',
  project: {},
  global: {
    'novel.chapterWords': range(2100, 2500),
    'screenplay.episodeSeconds': range(60, 120),
  },
  effective: {
    'screenplay.episodeSeconds': range(60, 120),
  },
  sources: {
    'screenplay.episodeSeconds': 'global',
  },
  inherited: {
    'screenplay.episodeSeconds': { value: range(60, 120), source: 'global' },
  },
  warnings: [],
}

let app: App | null = null
let root: HTMLElement
const getParams = vi.fn(async () => basePayload)
const saveParams = vi.fn(async () => basePayload)

function mount(kind: 'novel' | 'screenplay' = 'screenplay') {
  const saved = vi.fn()
  root = document.createElement('div')
  document.body.appendChild(root)
  app = createApp({
    render: () => h(ProjectWritingParamsDialog, {
      show: true,
      kind,
      onSaved: saved,
    }),
  })
  app.component('n-modal', {
    props: ['show', 'title'],
    setup(props: { show?: boolean; title?: string }, { slots }: { slots: Record<string, (() => VNodeChild) | undefined> }) {
      return () => props.show
        ? h('div', { class: 'n-modal' }, [h('h2', props.title), slots.default?.(), slots.footer?.()].filter(Boolean) as VNodeChild[])
        : null
    },
  } as never)
  app.component('n-spin', { setup: () => () => h('span', 'loading') })
  app.component('n-alert', {
    props: ['title'],
    setup(props: { title?: string }) { return () => h('div', { class: 'n-alert' }, props.title) },
  })
  app.component('n-button', {
    props: ['disabled', 'loading'],
    emits: ['click'],
    setup(props: { disabled?: boolean }, { slots, emit }: { slots: Record<string, (() => VNodeChild) | undefined>; emit: (event: string) => void }) {
      return () => h('button', { disabled: props.disabled, onClick: () => emit('click') }, (slots.default?.() ?? []) as never)
    },
  })
  app.component('n-switch', {
    props: ['value', 'disabled'],
    emits: ['update:value'],
    setup(props: { value?: boolean; disabled?: boolean }, { emit }: { emit: (event: string, value: boolean) => void }) {
      return () => h('input', {
        type: 'checkbox',
        checked: Boolean(props.value),
        disabled: Boolean(props.disabled),
        onChange: (event: Event) => emit('update:value', (event.target as HTMLInputElement).checked),
      })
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
  return { saved }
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
  window.inkmind = {
    editor: { getProjectWritingParams: getParams, saveProjectWritingParams: saveParams },
  } as unknown as typeof window.inkmind
})

afterEach(() => {
  app?.unmount()
  app = null
  root?.remove()
})

describe('ProjectWritingParamsDialog', () => {
  it('剧本项目只显示单集时长一项并标明继承值；开启项目值后保存覆盖载荷', async () => {
    const { saved } = mount('screenplay')
    await flush()
    expect(getParams).toHaveBeenCalled()
    expect(root.textContent).toContain('单集时长')
    expect(root.textContent).toContain('继承值：60-120（工作空间默认）')
    expect(root.textContent).not.toContain('单集字数')
    expect(root.textContent).not.toContain('单集场数')
    expect(root.textContent).not.toContain('单场时长（秒）')
    expect(root.querySelector('[data-testid="pwp-field-chapterWords"]')).toBeNull()
    expect(root.querySelector('[data-testid="pwp-field-words"]')).toBeNull()
    expect(root.querySelector('[data-testid="pwp-field-scenes"]')).toBeNull()
    expect(root.querySelector('[data-testid="pwp-field-sceneSeconds"]')).toBeNull()

    const toggle = root.querySelector('[data-testid="pwp-toggle-seconds"]') as HTMLInputElement
    toggle.checked = true
    toggle.dispatchEvent(new Event('change'))
    await flush()
    const min = root.querySelector('[data-testid="pwp-seconds-min"]') as HTMLInputElement
    const max = root.querySelector('[data-testid="pwp-seconds-max"]') as HTMLInputElement
    expect(min.value).toBe('60')
    expect(max.value).toBe('120')
    min.value = '45'
    min.dispatchEvent(new Event('input'))
    max.value = '90'
    max.dispatchEvent(new Event('input'))
    await flush()
    ;(root.querySelector('[data-testid="pwp-save"]') as HTMLButtonElement).click()
    await flush()
    expect(saveParams).toHaveBeenCalledWith({
      expectedRevision: 'p-1',
      overrides: { 'screenplay.episodeSeconds': { min: 45, max: 90 } },
    })
    expect(saved).toHaveBeenCalledTimes(1)
  })

  it('小说项目只显示章节字数；输入非法区间就地拒绝保存', async () => {
    mount('novel')
    await flush()
    expect(root.textContent).toContain('章节字数区间')
    expect(root.querySelector('[data-testid="pwp-field-seconds"]')).toBeNull()
    const toggle = root.querySelector('[data-testid="pwp-toggle-chapterWords"]') as HTMLInputElement
    toggle.checked = true
    toggle.dispatchEvent(new Event('change'))
    await flush()
    const min = root.querySelector('[data-testid="pwp-chapterWords-min"]') as HTMLInputElement
    const max = root.querySelector('[data-testid="pwp-chapterWords-max"]') as HTMLInputElement
    min.value = '3000'
    min.dispatchEvent(new Event('input'))
    max.value = '2000'
    max.dispatchEvent(new Event('input'))
    await flush()
    ;(root.querySelector('[data-testid="pwp-save"]') as HTMLButtonElement).click()
    await flush()
    expect(saveParams).not.toHaveBeenCalled()
    expect(root.querySelector('[data-testid="pwp-error"]')?.textContent).toContain('下限不能大于上限')
  })
})
