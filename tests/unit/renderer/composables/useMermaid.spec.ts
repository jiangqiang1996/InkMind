import { describe, expect, it, vi, beforeEach, afterEach, type Mock } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { mermaidThemeSnapshot } from '@/renderer/composables/useMermaid'
import { C } from '@shared/app-config'

// ---------------------------------------------------------------------------
// DOM helpers – lightweight fake HTMLElement objects
// ---------------------------------------------------------------------------

function createMockDiagram(overrides: {
  rendered?: boolean
  renderedSource?: string
  /** 已渲染主题标记：跳过条件三要素之一（rendered + renderedSource + renderedTheme） */
  renderedTheme?: string
  source?: string | null
  existingSvg?: boolean
} = {}): HTMLElement {
  const dataset: Record<string, string> = {}
  if (overrides.rendered) dataset.rendered = 'true'
  if (overrides.renderedSource !== undefined) dataset.renderedSource = overrides.renderedSource
  if (overrides.renderedTheme !== undefined) dataset.renderedTheme = overrides.renderedTheme

  const preEl =
    overrides.source !== undefined
      ? ({ textContent: overrides.source } as unknown as HTMLElement)
      : null

  // 渲染契约：保留承载源文本的 pre，先移除旧 svg 再 insertAdjacentHTML 追加新 svg。
  // 桩跟踪当前挂载的 svg（含 remove 间谍），querySelector 按选择器区分 'pre' / 'svg'。
  let currentSvg: { remove: Mock } | null =
    overrides.existingSvg ? { remove: vi.fn() } : null
  const insertAdjacentHTML = vi.fn(() => { currentSvg = { remove: vi.fn() } })

  const classListAdd = vi.fn()
  const classListRemove = vi.fn()

  const diagram = {
    querySelector: vi.fn((selector: string) => {
      if (selector === 'pre') return preEl
      if (selector === 'svg') return currentSvg
      return null
    }),
    dataset,
    insertAdjacentHTML,
    classList: { add: classListAdd, remove: classListRemove },
    querySelectorAll: vi.fn(),
    textContent: undefined,
    /** 桩当前挂载的 svg（remove 间谍供断言旧图被移除） */
    currentSvg: () => currentSvg,
  }
  return diagram as unknown as HTMLElement
}

/** 测试桩专属形状：本文件 createMockDiagram 保证这两个属性存在 */
interface DiagramStubExtras {
  insertAdjacentHTML: Mock
  currentSvg: () => { remove: Mock } | null
}

/** 读取 diagram 桩的 insertAdjacentHTML 间谍（渲染契约不再整体写 innerHTML） */
function insertSpy(diagram: HTMLElement): Mock {
  const stub = diagram as unknown as DiagramStubExtras
  return stub.insertAdjacentHTML
}

/** 读取 diagram 桩当前挂载的 svg remove 间谍（断言重渲染前旧图被移除） */
function svgOf(diagram: HTMLElement): { remove: Mock } | null {
  const stub = diagram as unknown as DiagramStubExtras
  return stub.currentSvg()
}

function createMockRoot(diagrams: HTMLElement[] = []): HTMLElement {
  return {
    querySelectorAll: vi.fn().mockReturnValue(diagrams),
    querySelector: vi.fn(),
    dataset: {},
    innerHTML: '',
    classList: { add: vi.fn() },
    textContent: undefined,
  } as unknown as HTMLElement
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('useMermaid', () => {
  let mermaidMock: {
    initialize: ReturnType<typeof vi.fn>
    render: ReturnType<typeof vi.fn>
  }
  /** 文件日志桩：渲染失败只写文件日志（源码片段不落盘），不经 console.error */
  let logWrite: ReturnType<typeof vi.fn>

  beforeEach(() => {
    mermaidMock = {
      initialize: vi.fn(),
      render: vi.fn().mockResolvedValue({
        svg: '<svg>test</svg>',
        bindFunctions: undefined,
      }),
    }
    logWrite = vi.fn().mockResolvedValue(undefined)
    // 复刻 preload 注入语义：vi.resetModules 后动态导入的模块经 window.inkmindConstants 自动回填常量持有者
    ;(globalThis as Record<string, unknown>).window = { inkmindConstants: C(), inkmind: { log: { write: logWrite } } }
    vi.resetModules()
    vi.doMock('mermaid', () => ({ default: mermaidMock }))
    vi.spyOn(crypto, 'randomUUID').mockReturnValue('test-uuid' as `${string}-${string}-${string}-${string}-${string}`)
  })

  afterEach(() => {
    vi.restoreAllMocks()
    delete (globalThis as Record<string, unknown>).window
  })

  // ---- 1. render with null root → no-op -----------------------------------

  it('render with null root returns early without touching mermaid', async () => {
    const { useMermaid } = await import('@/renderer/composables/useMermaid')
    const { render } = useMermaid()

    await expect(render(null)).resolves.toBeUndefined()
    expect(mermaidMock.initialize).not.toHaveBeenCalled()
    expect(mermaidMock.render).not.toHaveBeenCalled()
  })

  // ---- 2. render with mermaid import failure → no-op -----------------------

  it('render when mermaid module is unavailable returns early', async () => {
    // 显式覆盖模块工厂为 { default: null }，使 loadMermaid() 解析为 null（模块不可用）
    vi.resetModules()
    vi.doMock('mermaid', () => ({ default: null }))
    vi.spyOn(crypto, 'randomUUID').mockReturnValue('test-uuid' as `${string}-${string}-${string}-${string}-${string}`)

    const { useMermaid } = await import('@/renderer/composables/useMermaid')
    const root = createMockRoot()

    await useMermaid().render(root)

    // root.querySelectorAll should never be called – we returned before it
    expect(root.querySelectorAll).not.toHaveBeenCalled()
  })

  it('render when mermaid import rejects returns early', async () => {
    vi.resetModules()
    vi.doMock('mermaid', () => { throw new Error('import failed') })
    vi.spyOn(crypto, 'randomUUID').mockReturnValue('test-uuid' as `${string}-${string}-${string}-${string}-${string}`)

    const { useMermaid } = await import('@/renderer/composables/useMermaid')
    const root = createMockRoot()

    await useMermaid().render(root)

    // root.querySelectorAll should never be called – import failed
    expect(root.querySelectorAll).not.toHaveBeenCalled()
  })

  // ---- 3. render with no diagrams → no-op ---------------------------------

  it('render with no mermaid-diagram elements does nothing', async () => {
    const { useMermaid } = await import('@/renderer/composables/useMermaid')
    const root = createMockRoot([]) // empty diagram list

    await useMermaid().render(root)

    expect(mermaidMock.initialize).toHaveBeenCalledTimes(1)
    expect(mermaidMock.render).not.toHaveBeenCalled()
  })

  // ---- 4. render with already rendered diagram → skip ----------------------

  it('skips diagrams whose rendered fingerprint matches current source', async () => {
    const { useMermaid } = await import('@/renderer/composables/useMermaid')
    const diagram = createMockDiagram({ rendered: true, renderedSource: 'graph TD', renderedTheme: 'base', source: 'graph TD' })
    const root = createMockRoot([diagram])

    await useMermaid().render(root)

    expect(mermaidMock.render).not.toHaveBeenCalled()
    // 指纹命中即跳过重渲染（源文本读取先于指纹比对，querySelector('pre') 属正常路径）
    expect(insertSpy(diagram)).not.toHaveBeenCalled()
  })

  it('re-renders a rendered diagram that carries no source fingerprint', async () => {
    // 旧渲染器兼容分支已删除：rendered 但无 renderedSource 时按源文本指纹重渲染
    const { useMermaid } = await import('@/renderer/composables/useMermaid')
    const diagram = createMockDiagram({ rendered: true, source: 'graph TD' })
    const root = createMockRoot([diagram])

    await useMermaid().render(root)

    expect(mermaidMock.render).toHaveBeenCalledTimes(1)
    expect(diagram.dataset.renderedSource).toBe('graph TD')
  })

  // ---- 5. render with diagram without source → skip ------------------------

  it('skips diagrams that have no source text', async () => {
    const { useMermaid } = await import('@/renderer/composables/useMermaid')
    const diagram = createMockDiagram({ source: null }) // pre exists but textContent is null
    const root = createMockRoot([diagram])

    await useMermaid().render(root)

    expect(mermaidMock.render).not.toHaveBeenCalled()
  })

  it('skips diagrams whose pre element is missing', async () => {
    const { useMermaid } = await import('@/renderer/composables/useMermaid')
    const diagram = createMockDiagram() // source undefined → pre is null
    const root = createMockRoot([diagram])

    await useMermaid().render(root)

    expect(mermaidMock.render).not.toHaveBeenCalled()
  })

  it('skips diagrams with empty source after trimming', async () => {
    const { useMermaid } = await import('@/renderer/composables/useMermaid')
    const diagram = createMockDiagram({ source: '   ' }) // whitespace only
    const root = createMockRoot([diagram])

    await useMermaid().render(root)

    expect(mermaidMock.render).not.toHaveBeenCalled()
  })

  // ---- 6. render successful -------------------------------------------------

  it('renders a diagram: initializes, renders svg, replaces old svg and appends new one, marks rendered', async () => {
    const bindFunctions = vi.fn()
    mermaidMock.render.mockResolvedValue({
      svg: '<svg>diagram</svg>',
      bindFunctions,
    })

    const { useMermaid } = await import('@/renderer/composables/useMermaid')
    const diagram = createMockDiagram({ source: 'graph TD\n  A --> B', existingSvg: true })
    const oldSvg = svgOf(diagram)!
    const root = createMockRoot([diagram])

    await useMermaid().render(root)

    // Initialized once
    expect(mermaidMock.initialize).toHaveBeenCalledTimes(1)
    expect(mermaidMock.initialize).toHaveBeenCalledWith({
      startOnLoad: false,
      securityLevel: 'strict',
      suppressErrorRendering: true,
      theme: 'base',
      // mermaid 12 默认 look=neo / layout=ELK：显式钉回 classic + dagre 保住既有观感
      look: 'classic',
      layout: 'dagre',
      themeVariables: mermaidThemeSnapshot().light,
    })

    // Render called with generated id and source
    expect(mermaidMock.render).toHaveBeenCalledTimes(1)
    expect(mermaidMock.render).toHaveBeenCalledWith(
      'inkmind-mermaid-test-uuid',
      'graph TD\n  A --> B',
    )

    // 旧 svg 被移除，新 svg 经 insertAdjacentHTML 追加（保留承载源文本的 pre）
    expect(oldSvg.remove).toHaveBeenCalledTimes(1)
    expect(insertSpy(diagram)).toHaveBeenCalledWith('beforeend', '<svg>diagram</svg>')

    // bindFunctions called on the diagram element
    expect(bindFunctions).toHaveBeenCalledTimes(1)
    expect(bindFunctions).toHaveBeenCalledWith(diagram)

    // Marked as rendered
    expect(diagram.dataset.rendered).toBe('true')

    // 成功路径：清除错误样式类，且不应误入错误分支
    expect(diagram.classList.remove).toHaveBeenCalledWith('mermaid-error')
    expect(diagram.classList.add).not.toHaveBeenCalledWith('mermaid-error')
  })

  it('renders without bindFunctions when not provided', async () => {
    mermaidMock.render.mockResolvedValue({ svg: '<svg>no bind</svg>' })

    const { useMermaid } = await import('@/renderer/composables/useMermaid')
    const diagram = createMockDiagram({ source: 'graph LR' })
    const root = createMockRoot([diagram])

    await useMermaid().render(root)

    expect(insertSpy(diagram)).toHaveBeenCalledWith('beforeend', '<svg>no bind</svg>')
    expect(diagram.dataset.rendered).toBe('true')
  })

  // ---- 7. render error: adds mermaid-error class + visible hint ----------------

  it('adds mermaid-error class and visible hint when render throws', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    mermaidMock.render.mockRejectedValue(new Error('syntax error'))

    const { useMermaid } = await import('@/renderer/composables/useMermaid')
    const diagram = createMockDiagram({ source: 'invalid' })
    const root = createMockRoot([diagram])

    await useMermaid().render(root)

    expect(diagram.classList.add).toHaveBeenCalledWith('mermaid-error')
    expect(diagram.dataset.rendered).toBeUndefined()
    // 文件日志只记阶段与错误类型（mermaid 异常可能携带源码片段，正文不落盘）+ 容器内可见反馈
    expect(logWrite).toHaveBeenCalledWith('error', 'Mermaid 图表渲染失败（Error）', 'mermaid-renderer')
    expect(logWrite).not.toHaveBeenCalledWith('error', expect.stringContaining('syntax error'), expect.anything())
    const hintHtml = insertSpy(diagram).mock.calls.at(-1)?.[1] as string
    expect(hintHtml).toContain('mermaid-error-hint')
    expect(hintHtml).toContain('图表渲染失败')
    expect(hintHtml).toContain('invalid')
    consoleError.mockRestore()
  })

  // ---- 8. initialize only once -----------------------------------------------

  it('initializes mermaid only once across multiple render calls', async () => {
    const { useMermaid } = await import('@/renderer/composables/useMermaid')

    const diagram1 = createMockDiagram({ source: 'graph TD' })
    const root1 = createMockRoot([diagram1])
    await useMermaid().render(root1)

    const diagram2 = createMockDiagram({ source: 'flowchart LR' })
    const root2 = createMockRoot([diagram2])
    await useMermaid().render(root2)

    expect(mermaidMock.initialize).toHaveBeenCalledTimes(1)
    expect(mermaidMock.render).toHaveBeenCalledTimes(2)
  })

  // ---- 9. render with multiple diagrams -------------------------------------

  it('handles multiple diagrams, skipping already rendered and source-less ones', async () => {
    const bindFunctions = vi.fn()
    mermaidMock.render.mockResolvedValue({
      svg: '<svg>ok</svg>',
      bindFunctions,
    })

    const { useMermaid } = await import('@/renderer/composables/useMermaid')

    const alreadyRendered = createMockDiagram({ rendered: true, renderedSource: 'graph TD', renderedTheme: 'base', source: 'graph TD' })
    const noSource = createMockDiagram({ source: null })
    const valid1 = createMockDiagram({ source: 'graph LR' })
    const valid2 = createMockDiagram({ source: 'flowchart TB' })

    const root = createMockRoot([alreadyRendered, noSource, valid1, valid2])

    await useMermaid().render(root)

    // Only the two valid, unrendered diagrams should be processed
    expect(mermaidMock.render).toHaveBeenCalledTimes(2)
    expect(insertSpy(valid1)).toHaveBeenCalledWith('beforeend', '<svg>ok</svg>')
    expect(valid1.dataset.rendered).toBe('true')
    expect(insertSpy(valid2)).toHaveBeenCalledWith('beforeend', '<svg>ok</svg>')
    expect(valid2.dataset.rendered).toBe('true')

    // Skipped ones should not have been touched
    expect(insertSpy(alreadyRendered)).not.toHaveBeenCalled()
    expect(insertSpy(noSource)).not.toHaveBeenCalled()
    expect(alreadyRendered.dataset.rendered).toBe('true') // already set
    expect(noSource.dataset.rendered).toBeUndefined()

    // bindFunctions called for each successful render
    expect(bindFunctions).toHaveBeenCalledTimes(2)
  })

  // ---- 10. renderedSource 指纹不匹配时重渲染 ---------------------------------

  it('re-renders a marked diagram when its source fingerprint no longer matches', async () => {
    const { useMermaid } = await import('@/renderer/composables/useMermaid')
    // 已渲染标记 + 旧指纹与当前源文本不一致：应触发重渲染而非跳过
    const diagram = createMockDiagram({ rendered: true, renderedSource: 'graph TD\n  A --> B', source: 'graph TD\n  A --> C' })
    const root = createMockRoot([diagram])

    await useMermaid().render(root)

    expect(mermaidMock.render).toHaveBeenCalledTimes(1)
    expect(mermaidMock.render).toHaveBeenCalledWith('inkmind-mermaid-test-uuid', 'graph TD\n  A --> C')
    expect(insertSpy(diagram)).toHaveBeenCalledWith('beforeend', '<svg>test</svg>')
    expect(diagram.dataset.renderedSource).toBe('graph TD\n  A --> C')
  })

  // ---- 11. dark 主题切换：重新 initialize 并清除已渲染标记 ----------------------

  it('re-initializes with dark theme and re-renders cleared diagrams on variant switch', async () => {
    const { useMermaid } = await import('@/renderer/composables/useMermaid')
    const { render } = useMermaid()
    const diagram = createMockDiagram({ source: 'graph TD' })
    const root = createMockRoot([diagram])

    await render(root)
    expect(diagram.dataset.rendered).toBe('true')
    expect(mermaidMock.initialize).toHaveBeenCalledTimes(1)
    expect(mermaidMock.initialize).toHaveBeenLastCalledWith({ startOnLoad: false, securityLevel: 'strict', suppressErrorRendering: true, theme: 'base', look: 'classic', layout: 'dagre', themeVariables: mermaidThemeSnapshot().light })

    // 切换到暗色：themeChanged → 重新 initialize(dark) 并清除 rendered 标记 → 强制重绘
    await render(root, 'dark')

    expect(mermaidMock.initialize).toHaveBeenCalledTimes(2)
    expect(mermaidMock.initialize).toHaveBeenLastCalledWith({ startOnLoad: false, securityLevel: 'strict', suppressErrorRendering: true, theme: 'dark', look: 'classic', layout: 'dagre', themeVariables: mermaidThemeSnapshot().dark })
    expect(mermaidMock.render).toHaveBeenCalledTimes(2)
    expect(diagram.dataset.rendered).toBe('true')
  })

  // ---- 12. generation/源文本失效检测：渲染期间源变化时旧结果不落盘 ---------------

  it('discards a stale render result when the source changes mid-render', async () => {
    let resolveRender!: (value: { svg: string }) => void
    mermaidMock.render.mockImplementation(() => new Promise<{ svg: string }>(resolve => { resolveRender = resolve }))

    const { useMermaid } = await import('@/renderer/composables/useMermaid')
    const diagram = createMockDiagram({ source: 'graph TD' })
    const root = createMockRoot([diagram])

    const pending = useMermaid().render(root)
    // 等待渲染任务真正挂起（mermaid.render 已被调用、Promise 未决）后再改源：
    // 若在此之前改源，循环读到的初始 source 即为新文本，无法构造「渲染期间源变化」
    await vi.waitFor(() => expect(mermaidMock.render).toHaveBeenCalledTimes(1))
    // 手写 pre 桩仅含 textContent（querySelector 的 DOM 类型无法表达桩形状，命名转换）
    const pre = diagram.querySelector('pre') as unknown as { textContent: string }
    pre.textContent = 'graph TD\n  A --> CHANGED'
    resolveRender({ svg: '<svg>stale</svg>' })
    await pending

    expect(insertSpy(diagram)).not.toHaveBeenCalled()
    expect(diagram.dataset.rendered).toBeUndefined()
  })

  // ---- 13. 同一 diagram 重复登记：旧代 generation 失效，错误处理早退 ----------------

  it('同一 diagram 出现两次时旧代错误处理早退，仅最新 job 留痕插提示', async () => {
    mermaidMock.render.mockRejectedValue(new Error('syntax error'))

    const { useMermaid } = await import('@/renderer/composables/useMermaid')
    const diagram = createMockDiagram({ source: 'graph TD' })
    // 同一元素登记两次：第二次登记 bump generation，第一个 job 的错误处理代次已失效
    const root = createMockRoot([diagram, diagram])

    await useMermaid().render(root)

    // 两个 job 都尝试过渲染
    expect(mermaidMock.render).toHaveBeenCalledTimes(2)
    // 旧代错误处理在 generation 守卫处早退：不重复留痕、不重复插错误提示
    expect(logWrite).toHaveBeenCalledTimes(1)
    expect(insertSpy(diagram)).toHaveBeenCalledTimes(1)
    expect(diagram.classList.add).toHaveBeenCalledTimes(1)
    expect(diagram.classList.add).toHaveBeenCalledWith('mermaid-error')
    expect(diagram.dataset.rendered).toBeUndefined()
  })

  // ---- 14. 前序 diagram job 拒绝被下一次渲染的链上 catch 吞掉 ------------------------

  it('前序 job 拒绝被链上 catch 吞掉：同一 diagram 的失败渲染不阻塞后续重试', async () => {
    // 生产中 diagramJobs 链上的前序拒绝是防御性场景（finally 的清理与拒绝回调存在微任务竞态，
    // 可观测路径下清理恒胜）：唯一确定性注入点是 renderOnce 的 previous.catch(...)——
    // 以 Promise.resolve 间谍按调用栈把「读取旧 job」那一处替换为受控拒绝 promise，其余调用原样透传
    const realResolve = Promise.resolve.bind(Promise)
    const { promise: oldJob, reject: rejectOldJob } = Promise.withResolvers<void>()
    let trapped = 0
    // 注入点 = renderOnce 内「读取旧 job」那一处 `diagramJobs.get(diagram) ?? Promise.resolve()`。
    // 帧文本不带函数名（V8 栈形如 `at C:\...\useMermaid.ts:163:32`），只能按行号锚定；
    // 故行号从源码实读而非写死——写死会在任意增删注释后失配，表现为注入永不落地的
    // 「trapped 恒 0」超时，真因与症状相距很远。实读同时断言锚点表达式仍在，锚点漂移即显式失败。
    const source = readFileSync(fileURLToPath(new URL('../../../../src/renderer/composables/useMermaid.ts', import.meta.url)), 'utf-8')
    const anchorExpr = 'diagramJobs.get(diagram) ?? Promise.resolve()'
    const anchorIndex = source.split('\n').findIndex(line => line.includes(anchorExpr))
    expect(anchorIndex, `useMermaid.ts 中未找到注入锚点表达式：${anchorExpr}`).toBeGreaterThan(-1)
    const anchorLine = anchorIndex + 1
    const resolveSpy = vi.spyOn(Promise, 'resolve').mockImplementation(((...args: unknown[]) => {
      const stack = new Error().stack ?? ''
      // 只认源码帧（spec 文件名 useMermaid.spec.ts 不含 useMermaid.ts: 子串，天然排除）
      if (new RegExp(`[/\\\\]useMermaid\\.ts:${anchorLine}:`).test(stack)) { trapped += 1; return oldJob }
      return realResolve(...(args as []))
    }) as unknown as typeof Promise.resolve)

    vi.resetModules()
    const { useMermaid } = await import('@/renderer/composables/useMermaid')
    const { render } = useMermaid()

    const diagram = createMockDiagram({ source: 'graph TD' })
    // render() 同步段止于首个 await，L160 读取旧 job 发生在其后的微任务中：
    // 轮询确认注入落地（catch 已挂上）再拒绝，拒绝才不会成为未捕获 rejection
    const pendingRender = render(createMockRoot([diagram]))
    await vi.waitFor(() => expect(trapped).toBe(1))
    // 该调用发生在 render 期间：注入落地后才可还原间谍
    resolveSpy.mockRestore()
    rejectOldJob(new Error('前序渲染失败'))
    await pendingRender

    // 前序错误被链上 catch 吞掉：本次渲染完整执行并落指纹
    expect(mermaidMock.render).toHaveBeenCalledTimes(1)
    expect(diagram.dataset.rendered).toBe('true')
    expect(insertSpy(diagram)).toHaveBeenCalledWith('beforeend', '<svg>test</svg>')
    expect(logWrite).not.toHaveBeenCalled()
  })

  // ---- 15. 模块级链前序拒绝：render 入口的 catch 兜底吞掉，渲染照常 ------------------

  it('render 链前序拒绝时入口 catch 兜底吞掉，后续渲染不受阻塞', async () => {
    // 生产中链 promise 只会 resolve（finally 必调 releaseChain），入口 catch 是防御性兜底：
    // 「链上吞掉前序错误，单次渲染失败不阻塞后续主题切换」。唯一注入点是模块求值期的
    // Promise.resolve()（初始 renderChain）——间谍按调用栈精准替换为受控 promise，其余调用原样透传
    const realResolve = Promise.resolve.bind(Promise)
    const { promise: trap, reject: rejectTrap } = Promise.withResolvers<void>()
    let trapped = 0
    const resolveSpy = vi.spyOn(Promise, 'resolve').mockImplementation(((...args: unknown[]) => {
      const stack = new Error().stack ?? ''
      // 只认源码帧：spec 文件名 useMermaid.spec.ts 会被宽匹配误伤（异步栈含本文件帧），
      // 导致导入期依赖模块的 Promise.resolve 也被替换而挂死
      if (/[/\\]useMermaid\.ts:18:/.test(stack)) { trapped += 1; return trap }
      return realResolve(...(args as []))
    }) as unknown as typeof Promise.resolve)

    vi.resetModules()
    const { useMermaid } = await import('@/renderer/composables/useMermaid')
    resolveSpy.mockRestore()
    // 守卫：初始 renderChain 必须被真实替换，否则 reject 无对象、用例无意义通过
    expect(trapped).toBe(1)

    const diagram = createMockDiagram({ source: 'graph TD' })
    const root = createMockRoot([diagram])
    // render() 同步段内即对链 promise 挂上 catch，随后拒绝不会成为未捕获 rejection
    const pendingRender = useMermaid().render(root)
    rejectTrap(new Error('链前序拒绝'))
    await pendingRender

    // 前序错误被吞掉：本次渲染完整执行并落指纹
    expect(mermaidMock.render).toHaveBeenCalledTimes(1)
    expect(diagram.dataset.rendered).toBe('true')
    expect(insertSpy(diagram)).toHaveBeenCalledWith('beforeend', '<svg>test</svg>')
  })

  // ---- 16. renderOnce 编排异常：入口 catch 兜底 + 容器内逐图错误提示 ------------------

  it('renderOnce 编排异常（initialize 抛错）：入口留痕并对容器内全部图插入错误提示', async () => {
    mermaidMock.initialize.mockImplementation(() => { throw new Error('主题变量非法') })

    const { useMermaid } = await import('@/renderer/composables/useMermaid')
    const diagramA = createMockDiagram({ source: 'graph TD\n  A --> B' })
    const diagramB = createMockDiagram({ source: 'graph LR' })
    const root = createMockRoot([diagramA, diagramB])

    await useMermaid().render(root)

    // 入口 catch 统一收口：文件日志只记阶段与错误类型
    expect(logWrite).toHaveBeenCalledWith('error', 'Mermaid 渲染编排失败（Error）', 'mermaid-renderer')
    // 容器内每张图都拿到可见错误提示（源码回显经 escapeHtml）
    for (const diagram of [diagramA, diagramB]) {
      expect(diagram.classList.add).toHaveBeenCalledWith('mermaid-error')
    }
    const hintA = insertSpy(diagramA).mock.calls.at(-1)?.[1] as string
    expect(hintA).toContain('mermaid-error-hint')
    expect(hintA).toContain('图表渲染失败')
    expect(hintA).toContain('A --&gt; B')
    expect(insertSpy(diagramB).mock.calls.at(-1)?.[1]).toContain('graph LR')
  })

  // ---- 17. mermaid 残留临时节点清理（document 存在时）------------------------------

  it('渲染失败时清理 mermaid 残留的临时节点（#d<renderId>）', async () => {
    mermaidMock.render.mockRejectedValue(new Error('syntax error'))
    // 渲染器失败时可能向 body 挂临时容器：即使 suppressErrorRendering 已阻断，
    // 仍须防御性移除，避免流式重试期无限累积泄漏
    const orphan = { remove: vi.fn() }
    const getElementById = vi.fn().mockReturnValue(orphan)
    vi.stubGlobal('document', { getElementById })

    const { useMermaid } = await import('@/renderer/composables/useMermaid')
    const diagram = createMockDiagram({ source: 'invalid' })
    await useMermaid().render(createMockRoot([diagram]))

    // 临时节点 ID 以渲染 id 为前缀
    expect(getElementById).toHaveBeenCalledWith('dinkmind-mermaid-test-uuid')
    expect(orphan.remove).toHaveBeenCalledTimes(1)
    // 容器内错误提示仍照常插入（清理临时节点不影响用户可感知反馈）
    expect(diagram.classList.add).toHaveBeenCalledWith('mermaid-error')
    vi.unstubAllGlobals()
  })

  // ---- 18. 日志桥自身拒绝（异步失败）------------------------------------------------

  it('日志桥自身拒绝时留痕降级为静默，不产生未处理 rejection', async () => {
    logWrite.mockRejectedValue(new Error('日志落盘失败'))
    mermaidMock.render.mockRejectedValue(new Error('syntax error'))

    const { useMermaid } = await import('@/renderer/composables/useMermaid')
    const diagram = createMockDiagram({ source: 'invalid' })
    await useMermaid().render(createMockRoot([diagram]))

    expect(logWrite).toHaveBeenCalledWith('error', 'Mermaid 图表渲染失败（Error）', 'mermaid-renderer')
    // 渲染失败的用户可感知反馈不受日志桥故障影响
    expect(diagram.classList.add).toHaveBeenCalledWith('mermaid-error')
    await Promise.resolve()
  })

  // ---- 19. 无 window 桥环境（主进程/预载脚本）----------------------------------------

  it('无 window 桥时渲染失败静默收口，容器内错误提示照常插入', async () => {
    mermaidMock.render.mockRejectedValue(new Error('syntax error'))
    vi.resetModules()
    vi.doMock('mermaid', () => ({ default: mermaidMock }))
    // 无 window 桥 → 常量持有者无法从 window.inkmindConstants 自举，先手动填充
    // （常量真源不变，只是不经 preload 注入通道）
    const config = await import('@shared/app-config')
    config.setAppConstants(C())
    // 留痕函数以「window 缺失」为早退口：无桥环境下不得抛 ReferenceError
    delete (globalThis as Record<string, unknown>).window
    const { useMermaid } = await import('@/renderer/composables/useMermaid')

    const diagram = createMockDiagram({ source: 'graph TD' })
    await useMermaid().render(createMockRoot([diagram]))

    expect(diagram.classList.add).toHaveBeenCalledWith('mermaid-error')
    const hint = insertSpy(diagram).mock.calls.at(-1)?.[1] as string
    expect(hint).toContain('图表渲染失败')
  })
})