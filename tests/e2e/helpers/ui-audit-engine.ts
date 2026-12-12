/**
 * UI 审计引擎（浏览器侧执行）
 *
 * 供 e2e 布局/样式审计 spec 复用的一组页面内检查。全部逻辑在页面上下文执行，
 * 只依赖 DOM 与 getComputedStyle。
 *
 * Playwright 的 page.evaluate 只序列化被调函数本身，模块作用域的辅助函数不会注入页面，
 * 故所有辅助逻辑必须嵌套在 runUiAudit 内部（单一自包含函数）。
 *
 * 设计原则：宁可漏报也不误报。每条检查都带明确的「正常豁免」条件。
 */

// ── 审计配置与结论类型（宿主侧类型，仅编译期使用）────────────────

/** 单条审计结论 */
export interface UiIssue {
  /** 问题类别（门禁按此聚合） */
  kind: string
  /** CSS 选择器路径（调试用） */
  selector: string
  /** 人类可读细节 */
  detail: string
  /** 严重级：blocker 必修，warn 待收敛 */
  level: 'blocker' | 'warn'
}

/** 审计配置（由宿主传入，页面内不硬编码业务常量） */
export interface UiAuditConfig {
  /** 命中该选择器的根容器（限定扫描范围，默认 body） */
  rootSelector?: string
  /** 期望页面标签（用于报告） */
  pageName: string
  /** 是否执行对比度检查 */
  contrast?: boolean
  /** 单次审计的结论上限（防极端页面产出海量结论拖垮序列化） */
  budget?: number
}

/** 页面内扫描主函数：返回结构化问题清单（自包含，可直接传入 page.evaluate） */
export async function runUiAudit(config: UiAuditConfig): Promise<UiIssue[]> {
  // ── 0. 等 UI 稳定：CSS 过渡/有限动画跑完再量 ──────────────────
  // 过渡中途测量会把「容器正在收缩、子元素矩形滞后」误判成 clipped-content：
  // 实测右栏收起动画进行中，.chat-composer-scope-actions 等元素的矩形仍停在展开态宽度（right 超出容器 268px），
  // 动画结束（容器 width:0 → insideCollapsedContainer 命中）后自然不该报。只等有限次迭代的动画，
  // 无限循环动画（naive 的 n-base-wave 波纹等）不等待；2s 上限兜底，避免审计本身挂死。
  try {
    const animations = typeof document.getAnimations === 'function' ? document.getAnimations() : []
    const finite = animations.filter(animation => {
      const timing = animation.effect && typeof animation.effect.getTiming === 'function' ? animation.effect.getTiming() : null
      return !timing || timing.iterations !== Infinity
    })
    await Promise.race([
      Promise.all(finite.map(animation => animation.finished.catch(() => undefined))),
      new Promise(resolve => setTimeout(resolve, 2000)),
    ])
  } catch {
    // 动画 API 不可用时按静态测量（旧行为）
  }

  // ── 颜色工具（WCAG 2.1 相对亮度与对比度）─────────────────────
  type Rgba = { r: number; g: number; b: number; a: number }
  type Sty = CSSStyleDeclaration

  const parseColor = (input: string): Rgba | null => {
    const s = (input || '').trim()
    if (!s) return null
    if (s === 'transparent') return { r: 0, g: 0, b: 0, a: 0 }
    const m = s.match(/^rgba?\(([^)]+)\)$/i)
    if (m) {
      const parts = m[1].split(/[\s,/]+/).filter(Boolean)
      if (parts.length < 3) return null
      const num = (p: string): number => (p.endsWith('%') ? (parseFloat(p) / 100) * 255 : parseFloat(p))
      const a = parts[3] === undefined ? 1 : (parts[3].endsWith('%') ? parseFloat(parts[3]) / 100 : parseFloat(parts[3]))
      if ([parts[0], parts[1], parts[2]].some(p => Number.isNaN(num(p)))) return null
      return { r: num(parts[0]), g: num(parts[1]), b: num(parts[2]), a }
    }
    if (s[0] === '#') {
      const hex = s.slice(1)
      const exp = hex.length <= 4 ? hex.split('').map(c => c + c).join('') : hex
      if (exp.length !== 6 && exp.length !== 8) return null
      const r = parseInt(exp.slice(0, 2), 16)
      const g = parseInt(exp.slice(2, 4), 16)
      const b = parseInt(exp.slice(4, 6), 16)
      const a = exp.length === 8 ? parseInt(exp.slice(6, 8), 16) / 255 : 1
      if ([r, g, b].some(Number.isNaN)) return null
      return { r, g, b, a }
    }
    if (s.toLowerCase() === 'currentcolor') return null
    return null
  }

  const over = (fg: Rgba, bg: Rgba): Rgba => {
    const a = fg.a + bg.a * (1 - fg.a)
    if (a === 0) return { r: 0, g: 0, b: 0, a: 0 }
    return {
      r: (fg.r * fg.a + bg.r * bg.a * (1 - fg.a)) / a,
      g: (fg.g * fg.a + bg.g * bg.a * (1 - fg.a)) / a,
      b: (fg.b * fg.a + bg.b * bg.a * (1 - fg.a)) / a,
      a,
    }
  }

  const luminance = (c: Rgba): number => {
    const ch = (v: number): number => {
      const s = v / 255
      return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4)
    }
    return 0.2126 * ch(c.r) + 0.7152 * ch(c.g) + 0.0722 * ch(c.b)
  }

  const contrast = (a: Rgba, b: Rgba): number => {
    const l1 = luminance(a)
    const l2 = luminance(b)
    return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)
  }

  // ── 扫描主体 ────────────────────────────────────────────────
  const root = (config.rootSelector ? document.querySelector(config.rootSelector) : document.body) as HTMLElement | null
  if (!root) return []
  const issues: UiIssue[] = []
  const seen = new Set<string>()
  const BUDGET = config.budget ?? 400

  const describe = (el: Element): string => {
    const tag = el.tagName.toLowerCase()
    const cls = Array.from(el.classList).slice(0, 3).join('.')
    return tag + (el.id ? `#${el.id}` : '') + (cls ? `.${cls}` : '')
  }

  const report = (kind: string, el: Element, detail: string, level: 'blocker' | 'warn' = 'warn'): void => {
    if (issues.length >= BUDGET) return
    const desc = describe(el)
    const key = `${kind}|${desc}|${detail.slice(0, 40)}`
    if (seen.has(key)) return
    seen.add(key)
    issues.push({ kind, selector: desc, detail, level })
  }

  const isRendered = (el: Element): boolean => {
    const s = getComputedStyle(el)
    if (s.display === 'none' || s.visibility === 'hidden' || s.opacity === '0') return false
    if (s.contentVisibility === 'hidden') return false
    const r = el.getBoundingClientRect()
    return r.width > 0 && r.height > 0
  }

  /** 纵向书写模式：按高度推行数会失真（竖排文字高度恒等于字数×字号）。
   *  含自身与后代：按钮本体是横排、其标签 span 竖排时（如收起的侧边导轨），
   *  只看按钮自身会把竖排标签误判成「多行换行」。 */
  const isVerticalText = (el: Element, deep = false): boolean => {
    let node: Element | null = el
    while (node) {
      const wm = getComputedStyle(node).writingMode
      if (wm.startsWith('vertical') || wm.startsWith('sideways')) return true
      node = node.parentElement
    }
    if (deep) {
      for (const d of Array.from(el.querySelectorAll('*'))) {
        const wm = getComputedStyle(d).writingMode
        if (wm.startsWith('vertical') || wm.startsWith('sideways')) return true
      }
    }
    return false
  }

  /** 有效不透明度（自身与祖先 opacity 连乘） */
  const effectiveOpacity = (el: Element): number => {
    let o = 1
    let node: Element | null = el
    while (node) {
      o *= parseFloat(getComputedStyle(node).opacity)
      node = node.parentElement
    }
    return o
  }

  /** 有效背景色（逐层向上合成 alpha）。命中渐变/图片背景返回 null，交由调用方跳过。
   *  一路走完仍无不透明层时（应用大量半透明表面 token，根底色由 --ink-bg 令牌提供），
   *  以 :root 的 --ink-bg 兜底——固定回退白色会让暗色主题的浅色文字算出 ~1.3:1 的假告警。 */
  const effectiveBackground = (el: Element): Rgba | null => {
    const layers: Rgba[] = []
    let node: Element | null = el
    while (node) {
      const s = getComputedStyle(node)
      if (s.backgroundImage && s.backgroundImage !== 'none') return null
      const c = parseColor(s.backgroundColor)
      if (c && c.a > 0) {
        layers.push(c)
        if (c.a >= 1) break
      }
      node = node.parentElement
    }
    let acc: Rgba | null = null
    for (let i = layers.length - 1; i >= 0; i--) acc = over(layers[i], acc ?? { r: 255, g: 255, b: 255, a: 1 })
    if (acc && acc.a >= 1) return acc
    const rootBg = parseColor(getComputedStyle(document.documentElement).getPropertyValue('--ink-bg').trim())
    if (rootBg && rootBg.a >= 1) return rootBg
    return acc
  }

  /** 祖先链上是否存在能恢复其可见性的滚动容器 */
  const hasScrollableAncestor = (el: Element): boolean => {
    let node: Element | null = el.parentElement
    while (node) {
      const s = getComputedStyle(node)
      const ov = `${s.overflow} ${s.overflowX} ${s.overflowY}`
      if (/auto|scroll/.test(ov) && (node.scrollHeight > node.clientHeight + 1 || node.scrollWidth > node.clientWidth + 1)) return true
      node = node.parentElement
    }
    return false
  }

  /** 祖先链上是否存在真正裁掉该元素的 hidden/clip 盒子。
   *  退化尺寸（width/height ≈ 0）的裁剪盒是「已折叠容器」——收起的 AI 面板
   *  （.workspace-panel width:0 + overflow:hidden）与折叠分组靠的就是它隐藏子树，
   *  其子元素越界是被刻意藏起来而非内容丢失，跳过以免整组假 blocker。 */
  const clippedByHidden = (el: Element): HTMLElement | null => {
    const r = el.getBoundingClientRect()
    let node: HTMLElement | null = el.parentElement
    while (node) {
      const s = getComputedStyle(node)
      const ov = `${s.overflow} ${s.overflowX} ${s.overflowY}`
      if (/hidden|clip/.test(ov)) {
        const nr = node.getBoundingClientRect()
        const collapsed = nr.width < 2 || nr.height < 2
        if (!collapsed && (nr.left > r.left + 1 || nr.top > r.top + 1 || nr.right < r.right - 1 || nr.bottom < r.bottom - 1)) return node
      }
      node = node.parentElement
    }
    return null
  }

  /** 自身含直接文本节点的元素（叶子文本载体） */
  const hasOwnText = (el: Element): boolean =>
    Array.from(el.childNodes).some(n => n.nodeType === 3 && (n.textContent || '').trim().length > 0)

  const countLines = (el: Element, s: Sty): number => {
    const range = document.createRange()
    range.selectNodeContents(el)
    const r = range.getBoundingClientRect()
    const lh = parseFloat(s.lineHeight) || parseFloat(s.fontSize) * 1.5 || 20
    return Math.max(1, Math.round(r.height / lh))
  }

  /** 元素是否位于「已折叠容器」内（宽度或高度退化为 0 的 overflow:hidden 盒子之下） */
  const insideCollapsedContainer = (el: Element): boolean => {
    let node: Element | null = el.parentElement
    while (node) {
      const s = getComputedStyle(node)
      const ov = `${s.overflow} ${s.overflowX} ${s.overflowY}`
      if (/hidden|clip/.test(ov)) {
        const nr = node.getBoundingClientRect()
        if (nr.width < 2 || nr.height < 2) return true
      }
      node = node.parentElement
    }
    return false
  }

  // ── 1. 文档级横向溢出 ────────────────────────────────────────
  const docEl = document.documentElement
  if (docEl.scrollWidth > docEl.clientWidth + 1) {
    issues.push({
      kind: 'doc-h-overflow',
      selector: 'document',
      detail: `文档横向溢出 ${docEl.scrollWidth - docEl.clientWidth}px（scrollWidth=${docEl.scrollWidth} > clientWidth=${docEl.clientWidth}）`,
      level: 'blocker',
    })
  }

  // ── 2. 全量遍历 ──────────────────────────────────────────────
  const all = Array.from(root.querySelectorAll<HTMLElement>('*'))
  for (const el of all) {
    if (issues.length >= BUDGET) break
    if (!isRendered(el)) continue
    const rect = el.getBoundingClientRect()
    const style = getComputedStyle(el)
    const tag = el.tagName.toLowerCase()
    const content = (el.textContent || '').trim()
    // 折叠容器（width:0 / height:0 的 overflow:hidden 盒子）内的子树既不显示也不可读：
    // 收起的 AI 面板里建议按钮被压成 0 宽，文字自然折成 8~9 行——那是停泊态的必然结果，
    // 不是布局缺陷。滑开后面板恢复定宽，这些检查才有意义，故整棵子树跳过。
    const inCollapsed = insideCollapsedContainer(el)

    // 2a. 元素超出视口
    // 整棵子树停在视口外的「停放」态（抽屉/面板滑出后停在屏外，transform 不改滚动尺寸）
    // 不算内容丢失：面板滑回即恢复可见，只报整组越界会把停泊态误判成裁剪。
    const parkedOffCanvas = rect.left >= window.innerWidth - 1 || rect.right <= 1
    if (!parkedOffCanvas && !inCollapsed && (rect.right > window.innerWidth + 1 || rect.bottom > window.innerHeight + 1)) {
      if (!hasScrollableAncestor(el)) {
        const clipper = clippedByHidden(el)
        if (clipper) {
          // 真裁剪判定：元素矩形必须越过裁剪容器自身的矩形才算「被容器裁掉」。
          // 只拿视口判会把「容器与元素一起停在视口外」误报（宿主把捕获视口钳窄、窗口比视口宽时，
          // 面板整块都在视口外，元素与容器齐平、实际并未被裁——实测 AT-04 的假阳性）。
          const clipRect = clipper.getBoundingClientRect()
          const cutOff = rect.right > clipRect.right + 1 || rect.bottom > clipRect.bottom + 1
            || rect.left < clipRect.left - 1 || rect.top < clipRect.top - 1
          if (cutOff) {
            report('clipped-content', el, `元素被 ${describe(clipper)} 的 overflow:hidden 裁剪到不可见（元素 right=${Math.round(rect.right)}, bottom=${Math.round(rect.bottom)}；容器 right=${Math.round(clipRect.right)}, bottom=${Math.round(clipRect.bottom)}；视口 ${window.innerWidth}x${window.innerHeight}）`, 'blocker')
          }
        } else {
          report('out-of-viewport', el, `元素矩形 right=${Math.round(rect.right)}, bottom=${Math.round(rect.bottom)} 超出视口 ${window.innerWidth}x${window.innerHeight} 且无可滚动祖先`)
        }
      }
    }

    // 2b. 文本载体：横向裁剪且无省略号兜底
    if (hasOwnText(el) && content) {
      const ellipsis = style.textOverflow === 'ellipsis' && style.overflowX === 'hidden' && style.whiteSpace === 'nowrap'
      // overflow 可见时内容溢出并不会被裁掉（scrollWidth>clientWidth 仍成立），不构成缺陷
      if (style.overflowX !== 'visible' && el.scrollWidth > el.clientWidth + 1 && !ellipsis) {
        // 子元素整体越界不算自身文本被裁（子树自行布局）
        const childOverflow = Array.from(el.children).some(c => {
          const cs = getComputedStyle(c)
          if (cs.position === 'absolute' || cs.position === 'fixed') return false
          const cr = c.getBoundingClientRect()
          return cr.right > rect.right + 1 || cr.left < rect.left - 1
        })
        if (!childOverflow) {
          report('text-clip', el, `文本被容器裁剪 ${el.scrollWidth - el.clientWidth}px 且无省略号（"${content.slice(0, 24)}"）`)
        }
      }
      if (style.textOverflow === 'ellipsis' && style.overflowX !== 'hidden') {
        report('ellipsis-noop', el, `声明 text-overflow:ellipsis 但 overflow-x 非 hidden，省略号不生效（"${content.slice(0, 20)}"）`)
      }
    }

    // 2c. 按钮标签换行（竖排文字按列排布，不按「行」判定）
    const buttonLike = tag === 'button' || el.getAttribute('role') === 'button' || el.classList.contains('n-button')
    if (buttonLike && content && !inCollapsed && !isVerticalText(el, true)) {
      const textEl = (el.querySelector('.n-button__content') as HTMLElement | null) ?? el
      const ts = getComputedStyle(textEl)
      if (ts.whiteSpace !== 'nowrap' && countLines(textEl, ts) >= 2) {
        report('btn-wrap', el, `按钮标签换行 ${countLines(textEl, ts)} 行（"${content.slice(0, 20)}"）`)
      }
    }

    // 2d. 标题换行
    if (/^h[1-4]$/.test(tag) && content && !isVerticalText(el) && countLines(el, style) >= 2) {
      report('title-wrap', el, `标题换行 ${countLines(el, style)} 行（"${content.slice(0, 24)}"）`)
    }

    // 2e. 可点区域尺寸（行内链接按 WCAG 2.5.8 属「行内目标」豁免，不计入）
    const inputType = tag === 'input' ? (el as HTMLInputElement).type : ''
    const interactive = tag === 'button' || tag === 'a' || el.getAttribute('role') === 'button'
      || (tag === 'input' && inputType !== 'hidden' && inputType !== 'range')
      || el.classList.contains('n-switch') || el.classList.contains('n-base-selection')
    const inlineLevel = style.display.startsWith('inline')
    if (interactive && !inlineLevel) {
      const w = rect.width
      const h = rect.height
      if (w < 16 || h < 16) {
        report('hit-target-xs', el, `可点击区域仅 ${Math.round(w)}x${Math.round(h)}px，低于 16px 最小可点尺寸`)
      } else if ((w < 24 || h < 24) && (el as HTMLElement).hasAttribute('disabled') === false) {
        report('hit-target-sm', el, `可点击区域 ${Math.round(w)}x${Math.round(h)}px，低于 24px 舒适尺寸`)
      }
    }

    // 2f. 对比度：仅叶子文本节点（父元素 textContent 会重复计入子元素）
    // 禁用态豁免：WCAG 1.4.3 明确排除 disabled 控件。naive 的禁用主按钮前景取 baseColor
    // （近白）压在浅棕 primary 底上约 2.2:1，属规范内豁免，不计入。
    const disabled = (el as HTMLElement).hasAttribute('disabled')
      || !!el.closest('[disabled],.n-base-selection--disabled,.n-button--disabled')
    if (config.contrast && !disabled && hasOwnText(el) && content && el.children.length === 0) {
      const fgRaw = parseColor(style.color)
      const bg = effectiveBackground(el)
      if (fgRaw && bg) {
        const fg = over(fgRaw, bg)
        const ratio = contrast(fg, bg)
        const fontSize = parseFloat(style.fontSize)
        const weight = parseInt(style.fontWeight, 10) || 400
        const large = fontSize >= 24 || (fontSize >= 18.66 && weight >= 700)
        const min = large ? 3 : 4.5
        if (effectiveOpacity(el) > 0.15 && ratio < min) {
          const hex = (c: Rgba): string => '#' + [c.r, c.g, c.b].map(v => Math.round(v).toString(16).padStart(2, '0')).join('')
          report('contrast-low', el, `对比度 ${ratio.toFixed(2)}:1 < AA ${min}:1（${fontSize}px/${weight}，前景 ${style.color}→${hex(fg)} 背景 ${hex(bg)}，"${content.slice(0, 18)}"）`, ratio < min - 1 ? 'blocker' : 'warn')
        }
      }
    }

    // 2g. 可访问名缺失
    if (buttonLike && content === '' && !el.getAttribute('aria-label') && !el.getAttribute('title') && !el.getAttribute('aria-labelledby')) {
      const labelled = el.querySelector('img[alt]')
      if (!labelled) report('a11y-no-name', el, '按钮/可点击元素无可访问名（无文本、无 aria-label、无 title）')
    }
  }

  // ── 3. 重复 id ──────────────────────────────────────────────
  const idCounts = new Map<string, number>()
  for (const el of Array.from(root.querySelectorAll('[id]'))) {
    if (!el.id) continue
    idCounts.set(el.id, (idCounts.get(el.id) ?? 0) + 1)
  }
  for (const [id, n] of idCounts) {
    if (n > 1) issues.push({ kind: 'dup-id', selector: `#${id}`, detail: `id 重复 ${n} 次`, level: 'blocker' })
  }

  return issues
}
