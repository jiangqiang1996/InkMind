// @vitest-environment jsdom
// 剧本场次导航面板契约：统计/血缘刷新、场次插入按实时内容计算（不走 160ms 防抖旧值）、
// 连点不重复场号，单元类型标签按元数据展示。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick, ref, type App , type VNodeChild } from 'vue'
import ScriptScenePanel from '@/renderer/components/editor/ScriptScenePanel.vue'

const BASE = `〔集〕第1集 夜雨

场1 内景 夜
> 甲。
`

let app: App | null = null
let root: HTMLElement

function mount(initial = BASE, onInsert?: (text: string) => void) {
  const content = ref(initial)
  const inserts: string[] = []
  root = document.createElement('div')
  document.body.appendChild(root)
  app = createApp({
    render: () => h(ScriptScenePanel, {
      content: content.value,
      path: '剧本/0001-夜雨.script',
      activeLine: 1,
      onInsert: (text: string) => {
        inserts.push(text)
        onInsert?.(text)
      },
    }),
  })
  app.component('n-dropdown', {
    setup(_props: unknown, { slots }: { slots: Record<string, (() => VNodeChild) | undefined> }) {
      return () => h('span', slots.trigger?.() as never)
    },
  })
  app.mount(root)
  return { content, inserts }
}

beforeEach(() => {
  window.inkmind = {
    builtinTools: { get: vi.fn(async () => ({ tools: [] })) },
    editor: {
      scriptLineage: vi.fn(async () => ({ sources: [], novelized: [] })),
      getProjectWritingParams: vi.fn(async () => ({
        schemaVersion: 1,
        kind: 'screenplay',
        revision: 'rev',
        globalRevision: 'grev',
        projectRevision: 'prev',
        project: {},
        global: {
          'novel.chapterWords': { min: 2100, max: 2500 },
          'screenplay.episodeSeconds': { min: 60, max: 120 },
        },
        effective: { 'screenplay.episodeSeconds': { min: 60, max: 120 } },
        sources: { 'screenplay.episodeSeconds': 'factory' },
        inherited: { 'screenplay.episodeSeconds': { value: { min: 60, max: 120 }, source: 'factory' } },
        warnings: [],
      })),
    },
  } as unknown as typeof window.inkmind
})

afterEach(() => {
  app?.unmount()
  app = null
  root?.remove()
  vi.restoreAllMocks()
})

describe('ScriptScenePanel', () => {
  it('单元类型按〔集〕展示而非拼接成「第集」', async () => {
    mount()
    await nextTick()
    expect(root.querySelector('.script-panel-unit')?.textContent).toBe('〔集〕')
    expect(root.querySelector('.script-panel-title strong')?.textContent).toBe('第1集 夜雨')
    expect(root.querySelector('.script-range-row')?.textContent ?? '').not.toContain('单场')
  })

  it('同一 tick 连点插入场次生成递增场号（不重复场2）', async () => {
    const { inserts } = mount()
    await nextTick()
    const add = Array.from(root.querySelectorAll('button.script-chip')).find(button => button.textContent === '+ 场次') as HTMLButtonElement
    expect(add).toBeTruthy()
    add.click()
    add.click()
    expect(inserts).toHaveLength(2)
    expect(inserts[0]).toContain('场2 内景 地点 夜')
    expect(inserts[1]).toContain('场3 内景 地点 夜')
  })

  it('内容刚变化时立刻插入场次按最新内容算下一号（不读防抖解析结果）', async () => {
    const { content, inserts } = mount()
    await nextTick()
    content.value = `${BASE}\n场5 外景 街道 夜\n> 乙。\n`
    await nextTick()
    const add = Array.from(root.querySelectorAll('button.script-chip')).find(button => button.textContent === '+ 场次') as HTMLButtonElement
    add.click()
    expect(inserts[0]).toContain('场6 内景 地点 夜')
  })
})
