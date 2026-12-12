import { C } from '@shared/app-config'
import { escapeHtml } from '../utils/markdown'

interface MermaidRenderer {
  initialize: (config: { startOnLoad: boolean; securityLevel: 'strict'; suppressErrorRendering?: boolean; theme: 'base' | 'dark'; look: 'classic'; layout: 'dagre'; themeVariables: Record<string, string> }) => void
  render: (id: string, source: string) => Promise<{
    svg: string
    bindFunctions?: (element: Element) => void
  }>
}

let mermaidModule: Promise<MermaidRenderer | null> | null = null
let currentThemeSignature: string | null = null
/** 模块级渲染串行链：render 入口先排入链尾再执行，保证「mermaid.initialize（全局副作用）+
 *  本次渲染」整体串行。竞态场景：快速切换主题时两次 render 并发——旧渲染的 initialize 被新渲染覆盖后
 *  仍以新主题产出旧内容、且被 renderedSource 指纹标记为已渲染，主题切回时该图被跳过重绘（停在错误主题）。
 *  initialize 是全局 API 无法按图隔离，只能在链上整体互斥 */
let renderChain: Promise<void> = Promise.resolve()
const diagramGenerations = new WeakMap<HTMLElement, number>()
const diagramJobs = new WeakMap<HTMLElement, Promise<void>>()

// HTML 转义统一复用 utils/markdown 的 escapeHtml（含 NUL 剥离口径），不再本地维护副本

/** mermaid 图表主题变量（initialize 在 JS 侧执行，读不到 CSS 变量，只能落字面量）。
 *  与 variables.scss 亮/暗 Token 同步义务由主题对账测试钉住；运行时每次渲染重新读取 C()，
 *  工作空间覆盖或设置导入后会以新的背景色重新 initialize。 */
export function mermaidThemeVariables(variant: 'light' | 'dark'): Record<string, string> {
  return variant === 'dark'
    ? {
        primaryColor: '#191B1F',
        primaryTextColor: '#E9E7E3',
        // 与暗色 --ink-border 逐字同值（该令牌为 alpha 档，mermaid 直接吃 CSS 颜色）
        primaryBorderColor: 'rgba(237, 235, 231, 0.12)',
        // 与 --ink-text-sub 同源：图表连线取次级文字档（theme-sync 对账，改任一侧即红）
        lineColor: '#A8A29E',
        secondaryColor: C().theme.darkBackground,
        tertiaryColor: '#1E2025',
      }
    : {
        primaryColor: '#EFEDE9',
        primaryTextColor: '#1F1D1A',
        primaryBorderColor: '#E6E3DD',
        // 与 --ink-text-sub 同源：图表连线取次级文字档。
        // theme-sync 单测以 scssLight('text-sub') 对账本键，改任一侧须同步另一侧。
        lineColor: '#6B6660',
        secondaryColor: C().theme.lightBackground,
        tertiaryColor: '#FFFFFF',
      }
}

/** 主题快照（两外观各一套）：供样式对账与需要一次性快照的调用方消费；
 *  **惰性**读取当前配置——模块顶层调用 C() 违反引导顺序纪律（常量装载前 import 即抛） */
export function mermaidThemeSnapshot(): Record<'light' | 'dark', Record<string, string>> {
  return { light: mermaidThemeVariables('light'), dark: mermaidThemeVariables('dark') }
}

let fallbackRenderSequence = 0

function createRenderId(): string {
  const uuid = globalThis.crypto?.randomUUID?.()
  const suffix = uuid ?? `${Date.now().toString(36)}-${(++fallbackRenderSequence).toString(36)}`
  return `inkmind-mermaid-${suffix}`
}

/** Mermaid 异常可能携带源码片段，文件日志只记阶段与错误类型，避免正文/模型内容落盘。 */
function logMermaidFailure(stage: string, error: unknown): void {
  if (typeof window === 'undefined') return
  const errorType = error instanceof Error ? error.name : typeof error
  try {
    void Promise.resolve(window.inkmind.log.write(
      'error',
      `Mermaid ${stage}失败（${errorType}）`,
      'mermaid-renderer',
    )).catch(() => undefined)
  } catch {
    // 日志桥异常不得让图表渲染产生未处理 rejection
  }
}

function showDiagramError(diagram: HTMLElement, source: string): void {
  diagram.classList.add('mermaid-error')
  delete diagram.dataset.rendered
  delete diagram.dataset.renderedSource
  delete diagram.dataset.renderedTheme
  diagram.querySelector('svg')?.remove()
  diagram.querySelector('.mermaid-error-hint')?.remove()
  diagram.insertAdjacentHTML('beforeend',
    '<div class="mermaid-error-hint">'
    + '<div>图表渲染失败</div>'
    + `<pre class="mermaid-error-source">${escapeHtml(source)}</pre>`
    + '</div>')
}

function showRootErrors(root: HTMLElement): void {
  for (const diagram of root.querySelectorAll<HTMLElement>('.mermaid-diagram')) {
    const source = diagram.querySelector('pre')?.textContent?.trim() ?? ''
    showDiagramError(diagram, source)
  }
}

async function loadMermaid() {
  if (!mermaidModule) {
    mermaidModule = import('mermaid')
      .then(module => module.default as unknown as MermaidRenderer)
      .catch(error => {
        // 保留 null 缓存避免反复重试，但必须留痕：否则后续所有渲染无声跳过无从排查
        logMermaidFailure('模块加载', error)
        return null
      })
  }
  return mermaidModule
}

export function useMermaid() {
  async function render(root: HTMLElement | null, variant: 'light' | 'dark' = 'light') {
    if (!root) return
    // 串入模块级链：本次 initialize+渲染与上一次 render 整体互斥（见 renderChain 注释）；
    // 链上吞掉前序错误，单次渲染失败不阻塞后续主题切换
    const previous = renderChain
    let releaseChain: () => void
    renderChain = new Promise<void>(resolve => { releaseChain = resolve })
    try {
      await previous.catch(() => undefined)
      await renderOnce(root, variant)
    } catch (error) {
      // 初始化、UUID、DOM 查询与任务编排异常统一在入口收口；调用方定时器无需再各自 try/catch。
      logMermaidFailure('渲染编排', error)
      try { showRootErrors(root) } catch { /* DOM 已卸载时仅保留日志 */ }
    } finally {
      releaseChain!()
    }
  }

  async function renderOnce(root: HTMLElement, variant: 'light' | 'dark') {
    const mermaid = await loadMermaid()
    if (!mermaid) return

    // 主题切换或工作空间主题配置变化时重新 initialize（全局 API 无法按图隔离）；
    // 已渲染缓存的失效下沉到每个 diagram 的 renderedTheme 标记。
    const mermaidTheme: 'base' | 'dark' = variant === 'dark' ? 'dark' : 'base'
    const themeVariables = mermaidThemeVariables(variant)
    const themeSignature = JSON.stringify({ mermaidTheme, themeVariables })
    if (currentThemeSignature !== themeSignature) {
      // suppressErrorRendering：渲染失败时阻止 mermaid 向 body 插入错误图临时节点——
      // 流式重试期同一段坏源码会反复 render，错误节点无限累积泄漏（错误提示由本模块
      // 容器内的 .mermaid-error-hint 承担，mermaid 自带错误图属重复且不可控样式）
      // look/layout 显式钉住：mermaid 12 的默认 look 由 classic 变 neo、默认布局由 dagre 变 ELK。
      // neo 在 base 主题下会给节点描边加渐变，与本项目扁平的设计 token 体系相冲；
      // ELK 是独立懒块，钉回 dagre 既保住既有观感也省掉一次按需请求。
      mermaid.initialize({ startOnLoad: false, securityLevel: 'strict', suppressErrorRendering: true, theme: mermaidTheme, look: 'classic', layout: 'dagre', themeVariables })
      currentThemeSignature = themeSignature
    }

    const diagrams = root.querySelectorAll<HTMLElement>('.mermaid-diagram')
    // 各图渲染相互独立，收集 job 后并行等待；generation 失效检测保证旧结果不落盘
    const jobs: Array<Promise<void>> = []
    for (const diagram of diagrams) {
      const source = diagram.querySelector('pre')?.textContent?.trim()
      if (!source) continue
      // 跳过条件含主题标记：源文本未变但主题不同（含其它 root 先切主题的场景）必须重绘
      if (diagram.dataset.rendered === 'true' && diagram.dataset.renderedSource === source && diagram.dataset.renderedTheme === mermaidTheme) continue

      const generation = (diagramGenerations.get(diagram) ?? 0) + 1
      diagramGenerations.set(diagram, generation)
      // renderId 提出闭包外：catch 分支凭它兜底清理 mermaid 可能残留的临时节点（#d<renderId>）
      const renderId = createRenderId()
      const previous = diagramJobs.get(diagram) ?? Promise.resolve()
      const job = previous.catch(() => undefined).then(async () => {
        const result = await mermaid.render(renderId, source)
        const currentSource = diagram.querySelector('pre')?.textContent?.trim()
        if (diagramGenerations.get(diagram) !== generation || currentSource !== source) return
        // 安全性依赖 mermaid securityLevel: 'strict'（渲染产物已消毒，脚本/事件属性被剥离）。
        // 源文本来自用户文档，需保持 mermaid 依赖更新以获取安全修复；项目未引入 DOMPurify，不做二次净化。
        // 不能整体替换 innerHTML：那会销毁承载源文本的 pre（CSS display:none 共存设计），
        // 导致主题切换重渲染时 querySelector('pre') 取不到源文本而静默跳过
        diagram.querySelector('svg')?.remove()
        // 成功重渲染时同步移除上一次失败插入的错误提示，避免提示与图表并存
        diagram.querySelector('.mermaid-error-hint')?.remove()
        diagram.insertAdjacentHTML('beforeend', result.svg)
        result.bindFunctions?.(diagram)
        diagram.dataset.rendered = 'true'
        diagram.dataset.renderedSource = source
        diagram.dataset.renderedTheme = mermaidTheme
        diagram.classList.remove('mermaid-error')
      }).catch((error) => {
        // 泄漏兜底：suppressErrorRendering 已阻断 mermaid 的错误图渲染，此处仍防御性移除
        // 可能残留的临时容器（挂在 body 下的 #d<renderId>），先于世代检查执行——
        // 过期任务的失败同样不得留孤儿节点
        if (typeof document !== 'undefined') document.getElementById(`d${renderId}`)?.remove()
        if (diagramGenerations.get(diagram) !== generation) return
        // 渲染失败必须留痕且用户可感知：文件日志只记错误类型，容器内插入错误提示
        // （文本 + 源码回显）——源文本经 escapeHtml 转义后回显，防注入。
        logMermaidFailure('图表渲染', error)
        showDiagramError(diagram, source)
      })
      diagramJobs.set(diagram, job)
      jobs.push(job.finally(() => {
        if (diagramJobs.get(diagram) === job) diagramJobs.delete(diagram)
      }))
    }
    await Promise.all(jobs)
  }

  return { render }
}
