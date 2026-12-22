// @vitest-environment jsdom
// 剧本结构模式组件契约：场景卡片渲染、字段编辑回写、Enter 新增块、Tab 焦点流转、
// 场次/块上下移动、纯文本序列化与 .script 格式一致。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick, type App , type VNodeChild } from 'vue'
import ScriptBlockEditor from '@/renderer/components/editor/ScriptBlockEditor.vue'
import { formatScriptDuration, parseScript } from '@shared/script-format'

const SAMPLE = `〔集〕第1集 夜雨

场1 内景 老宅书房 夜
人物：沈砚、管家

> 雨点砸在窗棂上。

沈砚（低声）：把灯点上。
管家：是。

-> 外景 老宅院 夜

场2 外景 老宅院 夜
人物：沈砚

> 沈砚站在雨里。
`

let app: App | null = null
let root: HTMLElement
let editorInstance: { focusScene: (index: number) => void; focusLine: (line: number) => void } | null = null

function mount(content = SAMPLE): { changed: string[]; focusScenes: number[]; root: HTMLElement } {
  const changed: string[] = []
  const focusScenes: number[] = []
  root = document.createElement('div')
  document.body.appendChild(root)
  app = createApp({
    render: () => h(ScriptBlockEditor, {
      ref: (instance: unknown) => { editorInstance = instance as { focusScene: (index: number) => void; focusLine: (line: number) => void } | null },
      content,
      path: '剧本/0001-夜雨.script',
      onChange: (value: string) => { changed.push(value) },
      onFocusScene: (index: number) => { focusScenes.push(index) },
    }),
  })
  // 单测不加载 unplugin 自动组件：给 n-popconfirm 一个只渲染 trigger 的桩
  app.component('n-popconfirm', {
    setup(_props: unknown, { slots }: { slots: Record<string, (() => VNodeChild) | undefined> }) {
      return () => h('span', slots.trigger?.() as never)
    },
  })
  app.mount(root)
  return { changed, focusScenes, root }
}

function setValue(element: HTMLInputElement | HTMLTextAreaElement, value: string): void {
  element.value = value
  element.dispatchEvent(new Event('input', { bubbles: true }))
}

beforeEach(() => {
  window.inkmind = {
    editor: {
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
  editorInstance = null
  root?.remove()
  vi.restoreAllMocks()
})

/** jsdom 无 DataTransfer：只实现组件用到的最小面 */
function makeDataTransfer() {
  const data = new Map<string, string>()
  return {
    effectAllowed: 'none',
    setData(type: string, value: string) { data.set(type, value) },
    getData(type: string) { return data.get(type) ?? '' },
  }
}

function dragEvent(type: string, dataTransfer = makeDataTransfer()): Event {
  const event = new Event(type, { bubbles: true, cancelable: true })
  Object.defineProperty(event, 'dataTransfer', { value: dataTransfer })
  return event
}

describe('ScriptBlockEditor', () => {
  it('渲染场次卡片、标题、人物与统计', async () => {
    const mounted = mount()
    await nextTick()
    expect(mounted.root.querySelectorAll('.sbe-scene')).toHaveLength(2)
    expect((mounted.root.querySelector('.sbe-title-input') as HTMLInputElement).value).toBe('第1集 夜雨')
    expect(mounted.root.querySelector('.sbe-stats')?.textContent).toContain('2 场')
    expect(mounted.root.querySelector('.sbe-stats')?.textContent).not.toContain('单场')
    expect((mounted.root.querySelector('input[aria-label="本场人物"]') as HTMLInputElement).value).toBe('沈砚、管家')
  })

  it('编辑地点/台词后回写 .script 文本', async () => {
    const mounted = mount()
    await nextTick()
    setValue(mounted.root.querySelector('input[aria-label="地点"]') as HTMLInputElement, '新书房')
    await nextTick()
    expect(mounted.changed.at(-1)).toContain('场1 内景 新书房 夜')

    const speeches = mounted.root.querySelectorAll('textarea[aria-label="台词"]')
    setValue(speeches[0] as HTMLTextAreaElement, '把灯点上，别说话。')
    await nextTick()
    expect(mounted.changed.at(-1)).toContain('沈砚（低声）：把灯点上，别说话。')
  })

  it('动作块 Enter 新建动作块并保持顺序；Tab 在当前字段序列中流转', async () => {
    const mounted = mount()
    await nextTick()
    const actions = mounted.root.querySelectorAll('textarea[aria-label="动作/画面"]')
    expect(actions).toHaveLength(2)
    actions[0].dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    await nextTick()
    expect(mounted.root.querySelectorAll('textarea[aria-label="动作/画面"]')).toHaveLength(3)
    expect(mounted.changed.at(-1)).toContain('> 雨点砸在窗棂上。\n>')

    const location = mounted.root.querySelector('input[aria-label="地点"]') as HTMLInputElement
    location.focus()
    location.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }))
    await nextTick()
    expect(document.activeElement).toBe(mounted.root.querySelector('input[aria-label="时间"]'))
  })

  it('对白台词 Enter 新建同场对白块并把焦点交给角色输入', async () => {
    const mounted = mount()
    await nextTick()
    const speeches = mounted.root.querySelectorAll('textarea[aria-label="台词"]')
    speeches[0].dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    await nextTick()
    const newCharacters = mounted.root.querySelectorAll('input[aria-label="对白角色"]')
    expect(newCharacters.length).toBe(3)
    expect((document.activeElement as HTMLElement).getAttribute('data-script-field')).toBe('b-0-2-character')
    expect(mounted.changed.at(-1)).toContain('沈砚（低声）：把灯点上。\n：')
  })

  it('场次下移与块下移同步到序列化文本', async () => {
    const mounted = mount()
    await nextTick()
    const sceneUpButtons = mounted.root.querySelectorAll('button[aria-label="下移本场"]')
    ;(sceneUpButtons[0] as HTMLButtonElement).click()
    await nextTick()
    const text = mounted.changed.at(-1) ?? ''
    expect(text.indexOf('场2 外景 老宅院 夜')).toBeLessThan(text.indexOf('场1 内景 老宅书房 夜'))

    const blockDown = mounted.root.querySelectorAll('button[aria-label="下移块"]')
    ;(blockDown[0] as HTMLButtonElement).click()
    await nextTick()
    expect(mounted.changed.at(-1)).toContain('沈砚（低声）：把灯点上。')
  })

  it('可从空白头部追加钩子并写入 .script 头部', async () => {
    const mounted = mount()
    await nextTick()
    const addHook = Array.from(mounted.root.querySelectorAll('button.sbe-chip')).find(button => button.textContent === '+ 钩子') as HTMLButtonElement
    addHook.click()
    await nextTick()
    const inputs = mounted.root.querySelectorAll<HTMLInputElement>('input[aria-label="本集钩子"]')
    expect(inputs).toHaveLength(1)
    setValue(inputs[0], '灯亮时遗像的眼睛动了一下')
    await nextTick()
    expect(mounted.changed.at(-1)).toContain('〔钩子〕灯亮时遗像的眼睛动了一下')
  })

  it('人物输入保留分隔符原文并解析为角色列表', async () => {
    const mounted = mount()
    await nextTick()
    const cast = mounted.root.querySelector('input[aria-label="本场人物"]') as HTMLInputElement
    setValue(cast, '沈砚、管家、小厮')
    await nextTick()
    expect(cast.value).toBe('沈砚、管家、小厮')
    expect(mounted.changed.at(-1)).toContain('人物：沈砚、管家、小厮')
  })

  it('场次拖拽排序落回序列化文本', async () => {
    const mounted = mount()
    await nextTick()
    const sceneHandles = mounted.root.querySelectorAll('button[aria-label="拖拽调整场次顺序"]')
    ;(sceneHandles[0] as HTMLElement).dispatchEvent(dragEvent('dragstart'))
    ;(mounted.root.querySelectorAll('.sbe-scene')[1] as HTMLElement).dispatchEvent(dragEvent('drop'))
    await nextTick()
    const afterSceneDrop = mounted.changed.at(-1) ?? ''
    expect(afterSceneDrop.indexOf('场2 外景 老宅院 夜')).toBeLessThan(afterSceneDrop.indexOf('场1 内景 老宅书房 夜'))
  })

  it('块拖拽排序落回序列化文本', async () => {
    const mounted = mount()
    await nextTick()
    const blockHandles = mounted.root.querySelectorAll('button[aria-label="拖拽调整块顺序"]')
    ;(blockHandles[0] as HTMLElement).dispatchEvent(dragEvent('dragstart'))
    ;(mounted.root.querySelectorAll('.sbe-block')[2] as HTMLElement).dispatchEvent(dragEvent('drop'))
    await nextTick()
    const afterBlockDrop = mounted.changed.at(-1) ?? ''
    expect(afterBlockDrop.indexOf('沈砚（低声）：把灯点上。')).toBeLessThan(afterBlockDrop.indexOf('> 雨点砸在窗棂上。'))
  })

  it('场景卡片获得焦点时上报场次序号（侧栏高亮同口径）', async () => {
    const mounted = mount()
    await nextTick()
    const cards = mounted.root.querySelectorAll('.sbe-scene')
    cards[1].dispatchEvent(new FocusEvent('focusin', { bubbles: true }))
    expect(mounted.focusScenes.at(-1)).toBe(1)
  })

  it('focusScene 展开并定位到指定场景的首个字段', async () => {
    const mounted = mount()
    await nextTick()
    editorInstance?.focusScene(1)
    await nextTick()
    await nextTick()
    expect((document.activeElement as HTMLElement).getAttribute('data-script-field')).toBe('b-1-0-text')
    expect(mounted.root.querySelectorAll('.sbe-scene')).toHaveLength(2)
  })

  it('focusLine 按格式体检查出的行号定位场次块与头部', async () => {
    const mounted = mount()
    await nextTick()
    // 序列化后场2的动作行（无空行）：〔集〕/空行/场1/人物/动作/对白/对白/转场/空行/场2/人物/动作
    editorInstance?.focusLine(12)
    await nextTick()
    await nextTick()
    expect((document.activeElement as HTMLElement).getAttribute('data-script-field')).toBe('b-1-0-text')

    editorInstance?.focusLine(1)
    await nextTick()
    await nextTick()
    expect((document.activeElement as HTMLElement).getAttribute('data-script-field')).toBe('header-title')
    expect(mounted.root.querySelectorAll('.sbe-scene')).toHaveLength(2)
  })

  it('头部模式切换：点击「源码」上报 update:mode=source', async () => {
    const emitted: string[] = []
    root = document.createElement('div')
    document.body.appendChild(root)
    app = createApp({
      render: () => h(ScriptBlockEditor, {
        content: SAMPLE,
        path: '剧本/0001-夜雨.script',
        'onUpdate:mode': (mode: string) => { emitted.push(mode) },
      }),
    })
    app.component('n-popconfirm', {
      setup(_props: unknown, { slots }: { slots: Record<string, (() => VNodeChild) | undefined> }) {
        return () => h('span', slots.trigger?.() as never)
      },
    })
    app.mount(root)
    await nextTick()
    const sourceBtn = Array.from(root.querySelectorAll('.sbe-mode-btn')).find(btn => btn.textContent === '源码') as HTMLButtonElement
    sourceBtn.click()
    await nextTick()
    expect(emitted).toEqual(['source'])
  })

  it('场次修饰与完整块类型（旁白/字幕/音效/音乐/镜头）可编辑并回写标准语法', async () => {
    const mounted = mount()
    await nextTick()
    const modifier = mounted.root.querySelector('input[aria-label="场次修饰"]') as HTMLInputElement
    setValue(modifier, '闪回')
    await nextTick()
    expect(mounted.changed.at(-1)).toContain('场1 闪回 内景 老宅书房 夜')

    const findChip = (label: string) => Array.from(mounted.root.querySelectorAll('button.sbe-chip'))
      .find(button => button.textContent === label) as HTMLButtonElement
    for (const [chip, aria, text, expected] of [
      ['+ 旁白', '旁白/画外音，如：三年前，他还住在这条街', '三年前，他还住在这条街。', '旁白：三年前，他还住在这条街。'],
      ['+ 字幕', '字幕/屏幕文字，如：三年后', '三年后', '字幕：三年后'],
      ['+ 音效', '音效，如：雷声、门轴轻响', '雷声', '音效：雷声'],
      ['+ 音乐', '音乐，如：低沉钢琴渐入', '钢琴渐入', '音乐：钢琴渐入'],
      ['+ 镜头', '镜头/景别，如：特写 掌心断木屑', '特写 掌心断木屑', '镜头：特写 掌心断木屑'],
      ['+ 美术', '美术/场景/灯光，如：残破石台，晨雾，冷灰天光', '残破石台，晨雾', '美术：残破石台，晨雾'],
      ['+ 造型', '造型/声线，如：少年，灰布短打，左肩渗血，声线清哑', '少年，灰布短打', '造型：少年，灰布短打'],
      ['+ 道具', '道具，如：断裂黑铁剑，剑身蛛纹，握在右手', '断裂黑铁剑', '道具：断裂黑铁剑'],
      ['+ 特效', '特效，如：剑纹亮起，金光沿手臂游走', '剑纹亮起', '特效：剑纹亮起'],
    ] as const) {
      findChip(chip).click()
      await nextTick()
      const fields = mounted.root.querySelectorAll(`textarea[aria-label="${aria}"]`)
      setValue(fields[fields.length - 1] as HTMLTextAreaElement, text)
      await nextTick()
      expect(mounted.changed.at(-1)).toContain(expected)
    }
  })

  it('解析出的旁白标签（画外音/屏幕文字等）在结构编辑回写时保留', async () => {
    const mounted = mount(`〔集〕第1集 夜雨

场1 内景 老宅书房 夜
画外音：有人来了。
屏幕文字：旧宅
`)
    await nextTick()
    const narration = mounted.root.querySelector('textarea[aria-label="旁白/画外音，如：三年前，他还住在这条街"]') as HTMLTextAreaElement
    expect(narration).toBeTruthy()
    setValue(narration, '有人推门进来。')
    await nextTick()
    expect(mounted.changed.at(-1)).toContain('画外音：有人推门进来。')
    expect(mounted.changed.at(-1)).toContain('屏幕文字：旧宅')
  })

  it('新增场次与新增对白块出现在模型和序列化文本中', async () => {
    const mounted = mount()
    await nextTick()
    const addScene = mounted.root.querySelector('button.sbe-add-scene') as HTMLButtonElement
    addScene.click()
    await nextTick()
    expect(mounted.root.querySelectorAll('.sbe-scene')).toHaveLength(3)
    expect(mounted.changed.at(-1)).toContain('场3 内景')
    // 新建场次尚未填地点时，时间不能被序列化/解析往返吞成地点
    const added = parseScript(mounted.changed.at(-1) ?? '')
    expect(added.scenes[2].heading).toMatchObject({ interior: '内景', location: '', time: '夜' })

    const addDialogue = Array.from(mounted.root.querySelectorAll('button.sbe-chip')).find(button => button.textContent === '+ 对白') as HTMLButtonElement
    addDialogue.click()
    await nextTick()
    expect(mounted.root.querySelectorAll('input[aria-label="对白角色"]').length).toBeGreaterThanOrEqual(3)
  })

  it('场次卡片字数与共享解析统计同口径（含场次头与所有块）', async () => {
    const mounted = mount()
    await nextTick()
    const source = parseScript(SAMPLE, { fileName: '0001-夜雨.script' })
    const cards = mounted.root.querySelectorAll('.sbe-scene-meta')
    expect(cards).toHaveLength(source.scenes.length)
    for (const [index, card] of Array.from(cards).entries()) {
      const scene = source.scenes[index]!
      expect(card.textContent?.trim()).toBe(`${scene.words} 字 · 约 ${formatScriptDuration(scene.estimatedSeconds)}`)
    }
  })

  it('多行粘贴被压成单行，不把单个块拆成额外结构行', async () => {
    const mounted = mount()
    await nextTick()
    const actions = mounted.root.querySelectorAll('textarea[aria-label="动作/画面"]')
    setValue(actions[0] as HTMLTextAreaElement, '雨点砸在窗棂上。\n灯影摇晃。')
    await nextTick()
    const text = mounted.changed.at(-1) ?? ''
    expect(text).toContain('> 雨点砸在窗棂上。 灯影摇晃。')
    const doc = parseScript(text, { fileName: '0001-夜雨.script' })
    expect(doc.scenes[0]!.blocks.map(block => block.type)).toEqual([
      'action', 'dialogue', 'dialogue', 'transition',
    ])
    expect(doc.scenes[0]!.blocks[0]!.text).toBe('雨点砸在窗棂上。 灯影摇晃。')
  })
})
