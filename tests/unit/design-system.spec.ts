/**
 * 设计系统单元测试
 *
 * 覆盖：useTheme composable、naive-theme 结构、CSS 变量定义、设计 Token 完整性
 * WCAG 对比度、字号层级、间距一致性、圆角一致性、颜色调色板、动效 Token
 * 全局样式（块级正则）、组件样式一致性、响应式布局断点、无障碍
 * （已并入原 integration/design-system.spec.ts 的静态断言：该文件与 unit 层重复且违背 integration 层定义，已删除）
 */
import { describe, it, expect, afterEach, vi } from 'vitest'
vi.mock('naive-ui', () => ({
  createDiscreteApi: vi.fn(() => ({ message: {}, dialog: {}, notification: {} })),
  darkTheme: {},
  zhCN: {},
}))
import { readFileSync, readdirSync, existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { themeOverrides } from '../../src/renderer/styles/naive-theme'
import { C } from '../../src/shared/app-config'

// 测试桩必需：模拟浏览器存储环境（统一收窄 globalThis 转型，避免裸 any）。
// DOM lib 中 localStorage/document/window 为非可选类型，先 Omit 再以可选桩类型补回，
// 使 delete 与桩对象赋值均类型安全。
type StubWindow = {
  localStorage?: unknown
  document?: unknown
  /** preload 同步注入的常量快照：vi.resetModules 后新 app-config 实例经此自动回填（复刻渲染层引导契约） */
  inkmindConstants?: unknown
  addEventListener(): void
  removeEventListener(): void
  dispatchEvent(): void
}
type GlobalWithStorage = Omit<typeof globalThis, 'localStorage' | 'document' | 'window'> & {
  localStorage?: unknown
  document?: unknown
  window?: StubWindow
}

// ============================================================
// 共享源码文本：各样式/主题文件只在模块顶层读取一次，所有 describe 复用
// ============================================================
const varsSrc = readFileSync(resolve(__dirname, '../../src/renderer/styles/variables.scss'), 'utf-8')
const themeSrc = readFileSync(resolve(__dirname, '../../src/renderer/styles/naive-theme.ts'), 'utf-8')
const globalScss = readFileSync(resolve(__dirname, '../../src/renderer/styles/global.scss'), 'utf-8')

// Naive UI 主题需覆盖的组件名清单（亮色/暗色断言共享）
const THEME_COMPONENTS = ['Button', 'Input', 'Select', 'Tag', 'Dialog', 'Modal', 'Card', 'Menu', 'Collapse', 'Checkbox', 'Switch', 'Tree', 'Tabs', 'Skeleton', 'Divider', 'Form', 'Alert', 'Empty', 'Result', 'Tooltip', 'Popover', 'Message', 'Notification']

// 从样式源码中提取指定块内定义的 CSS 变量名（去重）。
// 只提取定义位（后随冒号），避免把块中 var(--x) 的引用误判为「已定义/已覆盖」
function extractVars(source: string, blockRegex: RegExp): string[] {
  const vars: string[] = []
  let match
  while ((match = blockRegex.exec(source)) !== null) {
    let depth = 1
    let pos = match.index + match[0].length
    while (depth > 0 && pos < source.length) {
      if (source[pos] === '{') depth++
      else if (source[pos] === '}') depth--
      pos++
    }
    const block = source.slice(match.index + match[0].length, pos - 1)
    const blockVars = block.match(/--[\w-]+(?=\s*:)/g) || []
    vars.push(...blockVars)
  }
  return [...new Set(vars)]
}

// 按变量名从 variables.scss 解析实际 hex 值：
// 支持直接字面量（暗色块）与 SCSS 插值 #{$ink-*}（亮色 :root，指向文件头部的 SCSS 变量）。
// 亮色域按首个暗色块切片：语义层亮色 Token 不在覆盖范围，误用会以下方 throw 响亮暴露
function resolveHex(varName: string, section: 'light' | 'dark'): string {
  const darkIdx = varsSrc.indexOf('[data-theme="dark"]')
  if (darkIdx < 0) throw new Error('variables.scss 缺少暗色主题段')
  const scope = section === 'light' ? varsSrc.slice(0, darkIdx) : varsSrc.slice(darkIdx)
  const m = scope.match(new RegExp(`${varName}:\\s*([^;]+);`))
  if (!m) throw new Error(`变量 ${varName} 未在${section === 'light' ? '亮色' : '暗色'}段定义`)
  const value = m[1].trim()
  if (/^#[0-9A-Fa-f]{6}$/.test(value)) return value
  const interp = value.match(/^#\{\$([\w-]+)\}$/)
  if (interp) {
    const scss = varsSrc.match(new RegExp(`\\$${interp[1]}:\\s*(#[0-9A-Fa-f]{6})`))
    if (scss) return scss[1]
  }
  throw new Error(`无法解析变量 ${varName} 的 hex 值：${value}`)
}

// ============================================================
// DOM 桩
// ============================================================
function installDomStub(initialStore?: Record<string, string>) {
  const store = new Map<string, string>(Object.entries(initialStore ?? {}))
  const localStorageStub = {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => { store.set(key, value) },
    removeItem: (key: string) => { store.delete(key) },
    clear: () => { store.clear() },
    get length() { return store.size },
    key: (index: number) => Array.from(store.keys())[index] ?? null,
  }
  const attributes = new Map<string, string>()
  const fakeElement = {
    setAttribute(name: string, value: string) { attributes.set(name, value) },
    getAttribute(name: string) { return attributes.get(name) ?? null },
    removeAttribute(name: string) { attributes.delete(name) },
    hasAttribute(name: string) { return attributes.has(name) },
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() {},
  }
  const documentStub = {
    documentElement: fakeElement,
    createElement: () => fakeElement,
    querySelector: () => fakeElement,
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() {},
  }
  const g = globalThis as unknown as GlobalWithStorage
  g.localStorage = localStorageStub
  g.document = documentStub
  g.window = { localStorage: localStorageStub, inkmindConstants: C(), addEventListener() {}, removeEventListener() {}, document: documentStub, dispatchEvent: documentStub.dispatchEvent }
  if (!('navigator' in globalThis)) {
    Object.defineProperty(globalThis, 'navigator', { value: { userAgent: 'node' }, configurable: true })
  }
  return { store, attributes }
}

function uninstallDomStub() {
  const g = globalThis as unknown as GlobalWithStorage
  delete g.localStorage
  delete g.document
  delete g.window
}

// ============================================================
// useTheme
// ============================================================
describe('useTheme', () => {
  afterEach(() => { uninstallDomStub(); vi.resetModules() })

  it('默认浅色主题并写入 data-theme', async () => {
    const { attributes } = installDomStub()
    const { useTheme } = await import('../../src/renderer/composables/useTheme')
    const { theme, toggleTheme } = useTheme()
    expect(theme.value).toBe('light')
    expect(attributes.get('data-theme')).toBe('light')
    toggleTheme()
    await Promise.resolve()
    expect(theme.value).toBe('dark')
    expect(attributes.get('data-theme')).toBe('dark')
    toggleTheme()
    await Promise.resolve()
    expect(theme.value).toBe('light')
  })

  it('持久化到 localStorage 并在加载时恢复', async () => {
    const { store, attributes } = installDomStub()
    store.set('inkmind-theme', 'dark')
    vi.resetModules()
    const { useTheme } = await import('../../src/renderer/composables/useTheme')
    const { theme } = useTheme()
    expect(theme.value).toBe('dark')
    // data-theme 在模块加载期由 applyThemeLocal 同步写入：恢复暗色须立即落到 DOM 属性（首帧不闪白）
    expect(attributes.get('data-theme')).toBe('dark')
  })

  it('localStorage 不可用时回退浅色', async () => {
    // 测试桩必需：模拟浏览器存储环境。先向 store 写入 'dark' 再整体移除
    // globalThis 与 window 上的 localStorage——若回退路径失效，加载到的将是
    // 'dark' 或抛错，因此断言 'light' 能证明 catch 回退真实生效（而非读空 store）
    const { store } = installDomStub({ 'inkmind-theme': 'dark' })
    expect(store.get('inkmind-theme')).toBe('dark')
    const g = globalThis as unknown as GlobalWithStorage
    delete g.localStorage
    if (g.window) delete g.window.localStorage
    vi.resetModules()
    const { useTheme } = await import('../../src/renderer/composables/useTheme')
    expect(useTheme().theme.value).toBe('light')
  })

  it('无效 localStorage 值回退浅色', async () => {
    const { store } = installDomStub()
    store.set('inkmind-theme', 'invalid-value')
    vi.resetModules()
    const { useTheme } = await import('../../src/renderer/composables/useTheme')
    const { theme } = useTheme()
    expect(theme.value).toBe('light')
  })

  it('toggleTheme 切换并持久化', async () => {
    const { store } = installDomStub()
    const { useTheme } = await import('../../src/renderer/composables/useTheme')
    const { theme, toggleTheme } = useTheme()
    expect(theme.value).toBe('light')
    toggleTheme()
    await Promise.resolve()
    expect(theme.value).toBe('dark')
    expect(store.get('inkmind-theme')).toBe('dark')
    toggleTheme()
    await Promise.resolve()
    expect(theme.value).toBe('light')
    expect(store.get('inkmind-theme')).toBe('light')
  })

  it('返回的 theme 是响应式 ref', async () => {
    installDomStub()
    const { useTheme } = await import('../../src/renderer/composables/useTheme')
    const { theme } = useTheme()
    expect(theme).toBeDefined()
    expect(typeof theme.value).toBe('string')
    expect(['light', 'dark']).toContain(theme.value)
  })
})

// ============================================================
// Naive UI Theme Structure
// 注：本块为「源码级设计锁定」测试——以源码文本匹配（contains/正则）
// 锁定设计系统结构，而非运行时验证。属文档性契约测试。
// ============================================================
describe('naive-theme', () => {

  it('亮色主题定义了所有组件覆盖', () => {
    for (const comp of THEME_COMPONENTS) {
      expect(themeSrc).toContain(`${comp}:`)
    }
  })

  it('暗色主题与亮色主题覆盖同一组 naive 组件', () => {
    // 组件覆盖由 buildOverrides(mode, palette) 生成：两轴同源，按运行期返回对象对账
    // （比源码文本匹配更强：组件集合不一致时两轴产出的键集立刻不同）
    const lightKeys = Object.keys(themeOverrides('light', C().theme.defaultPalette)).sort()
    const darkKeys = Object.keys(themeOverrides('dark', C().theme.defaultPalette)).sort()
    expect(lightKeys.length).toBeGreaterThan(10)
    expect(darkKeys).toEqual(lightKeys)
    // 每个配色都产出同一组组件键（新增配色漏接组件块会在此暴露）
    for (const palette of C().theme.palettes) {
      expect(Object.keys(themeOverrides('dark', palette)).sort()).toEqual(lightKeys)
    }
  })

  it('亮色主题使用新的中性底 + 近黑正文（两轴默认配色）', () => {
    // body 底色由 C().theme.lightBackground 提供（单一来源见 theme-sync.spec 对账）
    expect(themeSrc).toContain('C().theme.lightBackground')
    expect(themeSrc).toMatch(/'#1F1D1A'/)
  })

  it('暗色主题使用近黑中性底 + 提亮正文', () => {
    expect(themeSrc).toContain('C().theme.darkBackground')
    expect(themeSrc).toMatch(/'#E9E7E3'/)
  })

  it('主进程窗口背景色直读配置常量（与出厂真源同源）', () => {
    // theme.ts 的背景色经 C().theme.lightBackground/darkBackground 同步直读（无独立字面量副本）：
    // C() ↔ defaults/constants.json theme 段的相等性由 theme-sync.spec 钉住，
    // 此处仅验证主进程消费的是同一配置源（改 constants.json 不会令主进程背景色漂移）
    const mainThemeSrc = readFileSync(resolve(__dirname, '../../src/main/theme.ts'), 'utf-8')
    expect(mainThemeSrc).toContain('C().theme.lightBackground')
    expect(mainThemeSrc).toContain('C().theme.darkBackground')
  })

  it('亮色和暗色主题字体族一致', () => {
    // 字体族提取为 FONT_FAMILY 常量后两套主题天然一致：断言常量存在且被工厂引用
    expect(themeSrc).toContain("'Noto Sans SC', 'PingFang SC', 'Microsoft YaHei', system-ui, sans-serif")
    expect(themeSrc).toMatch(/FONT_FAMILY/)
    expect(themeSrc).toMatch(/function buildOverrides[\s\S]*fontFamily:\s*FONT_FAMILY/)
  })
})

// ============================================================
// CSS 变量定义
// 注：本块同为「源码级设计锁定」测试，断言 variables.scss 中变量的定义。
// ============================================================
describe('CSS variables', () => {
  const requiredVars = [
    '--ink-bg', '--ink-bg-sub',
    '--ink-text', '--ink-text-sub', '--ink-text-disabled',
    '--ink-primary', '--ink-primary-hover', '--ink-accent',
    '--ink-border', '--ink-border-light',
    '--ink-success', '--ink-warning', '--ink-error',
    '--ink-diff-add-bg',
    '--ink-radius-xs', '--ink-radius-sm', '--ink-radius-md',
    '--ink-radius-lg', '--ink-radius-xl', '--ink-radius-2xl', '--ink-radius-pill', '--ink-radius-micro',
    '--ink-focus-ring',
    '--ink-canvas', '--ink-canvas-elevated',
    '--ink-surface-glass', '--ink-surface-glass-strong',
    '--ink-surface-tint', '--ink-surface-hover',
    '--ink-overlay',
    '--ink-shadow-xs', '--ink-shadow-sm', '--ink-shadow-md', '--ink-shadow-lg',
    '--ink-glow', '--ink-glow-subtle',
    '--ink-panel-blur', '--ink-ease-out',
    '--ink-duration-fast', '--ink-duration-base', '--ink-duration-slow',
    '--ink-fs-micro', '--ink-fs-xs', '--ink-fs-sm',
    '--ink-fs-base', '--ink-fs-lg', '--ink-fs-xl', '--ink-fs-title',
    '--ink-fs-prose', '--ink-fs-card-title', '--ink-fs-meta',
    '--ink-fs-hero', '--ink-fs-display',
    '--ink-sp-0', '--ink-sp-1', '--ink-sp-2', '--ink-sp-3',
    '--ink-sp-4', '--ink-sp-5', '--ink-sp-6', '--ink-sp-7', '--ink-sp-8',
    '--ink-panel', '--ink-panel-raised', '--ink-panel-sub',
    '--ink-paper', '--ink-canvas-sub',
    '--ink-line', '--ink-line-strong',
    '--ink-accent-soft', '--ink-accent-line', '--ink-accent-hover',
    '--ink-scroll-thumb', '--ink-placeholder',
    '--ink-fill',
    '--ink-scrim-light', '--ink-scrim-dark',
    '--ink-surface-code', '--ink-surface-card',
    '--ink-surface-error', '--ink-surface-success', '--ink-surface-warning',
    '--ink-surface-chip', '--ink-surface-float-shadow',
    '--ink-surface-empty-icon', '--ink-surface-empty-border',
    '--ink-diff-modified', '--ink-diff-modified-bg',
    // 分类色板（L4）：「颜色即数据」的 12 色相 + 派生浅底（旧 --ink-doc-* 三色已并入本表）
    '--ink-cat-red', '--ink-cat-orange', '--ink-cat-amber', '--ink-cat-lime',
    '--ink-cat-green', '--ink-cat-emerald', '--ink-cat-teal', '--ink-cat-sky',
    '--ink-cat-blue', '--ink-cat-violet', '--ink-cat-fuchsia', '--ink-cat-pink',
    '--ink-cat-red-soft', '--ink-cat-teal-soft', '--ink-cat-violet-soft',
    // 配色身份色点（主题菜单专用：显示未激活配色的身份色）
    '--ink-palette-dot-ink', '--ink-palette-dot-amber', '--ink-palette-dot-teal',
    '--ink-float-shadow',
    '--ink-rail-w',
    '--ink-font-serif', '--ink-font-mono', '--ink-font-sans',
  ]

  for (const varName of requiredVars) {
    it(`定义了 ${varName}`, () => {
      // 带冒号锁定「定义处」，避免前缀变量互相掩护（如 --ink-bg 被 --ink-bg-sub 命中）
      expect(varsSrc).toContain(`${varName}:`)
    })
  }

  it('所有 SCSS 变量都有对应的 CSS 变量', () => {
    // $ink-* 与 --ink-* 声明一一对应：SCSS 变量改名后失去 CSS 对应物即失败（防空转：先钉住提取到声明）
    const scssVars = varsSrc.match(/\$ink-[\w-]+/g) || []
    const uniqueScss = [...new Set(scssVars)]
    expect(uniqueScss.length).toBeGreaterThan(0)
    const cssVars = new Set(varsSrc.match(/--ink-[\w-]+/g) || [])
    for (const scssVar of uniqueScss) {
      expect(cssVars.has(scssVar.replace('$', '--'))).toBe(true)
    }
  })

  it('亮色主题 :root 块存在', () => {
    expect(varsSrc).toContain(':root')
  })

  it('暗色主题 [data-theme="dark"] 块存在', () => {
    expect(varsSrc).toContain('[data-theme="dark"]')
  })

  it('暗色覆盖的变量均在亮色 :root 中定义', () => {
    const rootVars = new Set(extractVars(varsSrc, /:root\s*\{/g))
    const darkVars = extractVars(varsSrc, /\[data-theme="dark"\]\s*\{/g)
    expect(darkVars.length).toBeGreaterThan(0)
    // 暗色覆盖的每个变量必须在亮色 :root 中有定义（暗色是亮色的子集覆盖）
    for (const v of darkVars) {
      expect(rootVars.has(v)).toBe(true)
    }
  })
})

// ============================================================
// 暗色主题完整覆盖
// ============================================================
describe('dark theme completeness', () => {

  it('暗色主题覆盖了所有颜色和表面变量', () => {
    const rootVars = extractVars(varsSrc, /:root\s*\{/g)
    const darkVars = extractVars(varsSrc, /\[data-theme="dark"\]\s*\{/g)
    expect(rootVars.length).toBeGreaterThan(0)
    expect(darkVars.length).toBeGreaterThan(0)

    const isColor = (v: string): boolean =>
      (v.includes('bg') || v.includes('text') || v.includes('primary') ||
       v.includes('accent') || v.includes('border') || v.includes('success') ||
       v.includes('warning') || v.includes('error') || v.includes('diff') ||
       v.includes('focus') || v.includes('panel') || v.includes('paper') ||
       v.includes('canvas') || v.includes('line') || v.includes('scroll') ||
       v.includes('placeholder') || v.includes('surface') || v.includes('shadow') ||
       v.includes('glow') || v.includes('overlay') || v.includes('doc') ||
       v.includes('badge') || v.includes('editor') || v.includes('float'))
    // 品牌主色（--ink-primary/-hover）在暗色块中有定义，必须纳入覆盖断言：
    // 旧 '-primary'/'-secondary' 子串排除会误伤它们本身，形成测试盲区
    const isNotColor = (v: string): boolean =>
      v.includes('blur') || v.includes('ease') || v.includes('duration') ||
      v.includes('radius') || v.includes('sp-') || v.includes('fs-') ||
      v.includes('font-') || v.includes('-body') || v.includes('-z-')

    // 派生 token 豁免：值引用其他 token（var(…)）时暗色随被引用 token 自动解析
    // （如 --ink-float-shadow 引用 --ink-surface-float-shadow，后者在暗色块有覆盖），
    // :root 单点定义即可；被引用 token 自身仍受本用例的暗色覆盖约束
    const isDerived = (v: string): boolean => {
      const declaration = varsSrc.match(new RegExp(`${v}:\\s*([^;}]+)`))
      return !!declaration && declaration[1].includes('var(')
    }

    const colorVars = rootVars.filter(v => isColor(v) && !isNotColor(v) && !isDerived(v))
    expect(colorVars.length).toBeGreaterThan(0)

    for (const v of colorVars) {
      expect(darkVars).toContain(v)
    }
  })
})

// ============================================================
// WCAG 对比度测试
// ============================================================
describe('WCAG contrast ratios', () => {
  function relativeLuminance(hex: string): number {
    const r = parseInt(hex.slice(1, 3), 16) / 255
    const g = parseInt(hex.slice(3, 5), 16) / 255
    const b = parseInt(hex.slice(5, 7), 16) / 255
    const toLinear = (c: number) => c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
    return 0.2126 * toLinear(r) + 0.7152 * toLinear(g) + 0.0722 * toLinear(b)
  }

  function contrastRatio(hex1: string, hex2: string): number {
    const l1 = relativeLuminance(hex1)
    const l2 = relativeLuminance(hex2)
    const lighter = Math.max(l1, l2)
    const darker = Math.min(l1, l2)
    return (lighter + 0.05) / (darker + 0.05)
  }

  it('正文文本与背景的对比度 ≥ 4.5:1 (AA 标准)', () => {
    const ratio = contrastRatio(resolveHex('--ink-text', 'light'), resolveHex('--ink-bg', 'light'))
    expect(ratio).toBeGreaterThanOrEqual(4.5)
  })

  it('暗色主题正文文本与背景的对比度 ≥ 4.5:1', () => {
    const ratio = contrastRatio(resolveHex('--ink-text', 'dark'), resolveHex('--ink-bg', 'dark'))
    expect(ratio).toBeGreaterThanOrEqual(4.5)
  })

  it('次要文本与背景的对比度 ≥ 3:1 (AA 标准)', () => {
    const ratio = contrastRatio(resolveHex('--ink-text-sub', 'light'), resolveHex('--ink-bg', 'light'))
    expect(ratio).toBeGreaterThanOrEqual(3)
  })

  it('暗色主题次要文本与背景的对比度 ≥ 3:1', () => {
    const ratio = contrastRatio(resolveHex('--ink-text-sub', 'dark'), resolveHex('--ink-bg', 'dark'))
    expect(ratio).toBeGreaterThanOrEqual(3)
  })

  it('主色与背景的对比度 ≥ 2:1（暖金色调设计意图）', () => {
    const ratio = contrastRatio(resolveHex('--ink-primary', 'light'), resolveHex('--ink-bg', 'light'))
    expect(ratio).toBeGreaterThanOrEqual(2)
  })

  it('强调色与背景的对比度 ≥ 3:1', () => {
    const ratio = contrastRatio(resolveHex('--ink-accent', 'light'), resolveHex('--ink-bg', 'light'))
    expect(ratio).toBeGreaterThanOrEqual(3)
  })

  it('成功色与背景的对比度 ≥ 3:1', () => {
    const ratio = contrastRatio(resolveHex('--ink-success', 'light'), resolveHex('--ink-bg', 'light'))
    expect(ratio).toBeGreaterThanOrEqual(3)
  })

  it('错误色与背景的对比度 ≥ 3:1', () => {
    const ratio = contrastRatio(resolveHex('--ink-error', 'light'), resolveHex('--ink-bg', 'light'))
    expect(ratio).toBeGreaterThanOrEqual(3)
  })
})

// ============================================================
// 字号层级测试
// ============================================================
describe('font size hierarchy', () => {
  function extractFsValue(token: string): number {
    // variables.scss 中字号全部为 CSS 自定义属性直接值；不存在 $ink-fs-* SCSS 变量
    const cssRegex = new RegExp(`${token}:\\s*(\\d+)px`)
    const cssMatch = varsSrc.match(cssRegex)
    if (!cssMatch) throw new Error(`字号变量 ${token} 未定义`)
    return parseInt(cssMatch[1], 10)
  }

  it('--ink-fs-micro ≤ --ink-fs-xs', () => {
    const micro = extractFsValue('--ink-fs-micro')
    const xs = extractFsValue('--ink-fs-xs')
    expect(micro).toBeLessThanOrEqual(xs)
  })

  it('--ink-fs-xs ≤ --ink-fs-sm', () => {
    expect(extractFsValue('--ink-fs-xs')).toBeLessThanOrEqual(extractFsValue('--ink-fs-sm'))
  })

  it('--ink-fs-base ≤ --ink-fs-lg', () => {
    expect(extractFsValue('--ink-fs-base')).toBeLessThanOrEqual(extractFsValue('--ink-fs-lg'))
  })

  it('--ink-fs-lg < --ink-fs-xl', () => {
    expect(extractFsValue('--ink-fs-lg')).toBeLessThan(extractFsValue('--ink-fs-xl'))
  })

  it('--ink-fs-xl < --ink-fs-title', () => {
    expect(extractFsValue('--ink-fs-xl')).toBeLessThan(extractFsValue('--ink-fs-title'))
  })

  it('所有字号 ≥ 11px 且 ≤ 48px', () => {
    // [\w-]+ 覆盖多段命名 Token（如 --ink-fs-card-title）；\w 不含连字符会静默跳过它们。
    // var() 别名（card-title/meta）无 px 字面量，天然不命中，无需排除
    const fsVars = varsSrc.match(/--ink-fs-[\w-]+:\s*(\d+)px/g) || []
    expect(fsVars.length).toBeGreaterThan(0)
    for (const match of fsVars) {
      const px = parseInt(match.match(/(\d+)px/)![1], 10)
      expect(px).toBeGreaterThanOrEqual(11)
      expect(px).toBeLessThanOrEqual(48)
    }
  })
})

// ============================================================
// 间距一致性测试
// ============================================================
describe('spacing consistency', () => {
  it('所有间距值 ≥ 2px', () => {
    const spVars = varsSrc.match(/--ink-sp-\w+:\s*(\d+)px/g) || []
    expect(spVars.length).toBeGreaterThan(0)
    for (const match of spVars) {
      const px = parseInt(match.match(/(\d+)px/)![1], 10)
      expect(px).toBeGreaterThanOrEqual(2)
    }
  })

  it('间距梯度严格递增', () => {
    const spMatches = [...varsSrc.matchAll(/--ink-sp-(\d+):\s*(\d+)px/g)]
    expect(spMatches.length).toBeGreaterThan(0)
    const pairs = spMatches.map(m => ({ n: parseInt(m[1], 10), v: parseInt(m[2], 10) }))
    pairs.sort((a, b) => a.n - b.n)
    for (let i = 1; i < pairs.length; i++) {
      expect(pairs[i].v).toBeGreaterThan(pairs[i - 1].v)
    }
  })

  it('定义了 --ink-sp-0 到 --ink-sp-8', () => {
    for (let i = 0; i <= 8; i++) {
      expect(varsSrc).toContain(`--ink-sp-${i}:`)
    }
  })
})

// ============================================================
// 圆角一致性测试
// ============================================================
describe('border radius consistency', () => {
  it('定义所有圆角 Token', () => {
    const tokens = ['--ink-radius-xs', '--ink-radius-sm', '--ink-radius-md', '--ink-radius-lg', '--ink-radius-xl', '--ink-radius-pill', '--ink-radius-micro']
    for (const token of tokens) {
      expect(varsSrc).toContain(token)
    }
  })

  it('--ink-radius-xs < --ink-radius-sm < --ink-radius-md < --ink-radius-lg < --ink-radius-xl', () => {
    function extractRadius(token: string): number {
      const scssToken = token.replace('--ink-', '$ink-')
      const scssRegex = new RegExp(`${scssToken.replace('$', '\\$')}:\\s*(\\d+)px`)
      const scssMatch = varsSrc.match(scssRegex)
      if (scssMatch) return parseInt(scssMatch[1], 10)
      const cssRegex = new RegExp(`${token}:\\s*(\\d+)px`)
      const cssMatch = varsSrc.match(cssRegex)
      return cssMatch ? parseInt(cssMatch[1], 10) : -1
    }
    const xs = extractRadius('--ink-radius-xs')
    const sm = extractRadius('--ink-radius-sm')
    const md = extractRadius('--ink-radius-md')
    const lg = extractRadius('--ink-radius-lg')
    const xl = extractRadius('--ink-radius-xl')
    expect(xs).toBeGreaterThan(0)
    expect(sm).toBeGreaterThan(xs)
    expect(md).toBeGreaterThan(sm)
    expect(lg).toBeGreaterThan(md)
    expect(xl).toBeGreaterThan(lg)
  })

  it('胶囊圆角为 9999px（SCSS 变量与 CSS 变量一致）', () => {
    // SCSS 变量为字面值；CSS 变量 --ink-radius-pill 经插值引用同一 SCSS 变量，二者一致
    expect(varsSrc).toMatch(/\$ink-radius-pill:\s*9999px/)
    expect(varsSrc).toMatch(/--ink-radius-pill:\s*#\{\$ink-radius-pill\}/)
  })
})

// ============================================================
// 颜色调色板一致性测试
// ============================================================
describe('color palette consistency', () => {
  it('所有颜色为有效的十六进制或 rgba', () => {
    // 负向断言：宽松捕获颜色形态 token（任意 3-8 位 hex、rgb/rgba/hsl/hsla 调用）后再用严格白名单校验。
    // 旧实现用同一「合法格式」正则先捕获再断言，非法值（#fff、8 位 hex、hsl() 等）永不会被捕获，测试恒真；
    // 校验对象为整个 variables.scss（含基调层+语义层的亮色与两个暗色块）——按首个暗色块切片会漏掉语义层，
    // 与下方「亮色和暗色主题颜色值不同」用例的多块提取口径一致
    const colorRegex = /(#[0-9A-Fa-f]{3,8}|(?:rgb|rgba|hsl|hsla)\([^)]*\))/g
    const colors = varsSrc.match(colorRegex) || []
    expect(colors.length).toBeGreaterThan(0)
    for (const color of colors) {
      if (color.startsWith('#')) {
        expect(color).toMatch(/^#[0-9A-Fa-f]{6}$/)
      } else {
        expect(color).toMatch(/^rgba?\([^)]+\)$/)
      }
    }
  })

  it('亮色和暗色主题颜色值不同', () => {
    // 比较解析后的实际色值而非声明文本：亮色 --ink-bg 为 SCSS 插值 #{$ink-bg}、暗色为字面 hex，
    // 两种书写形态天然字符串不等，直接比较声明文本无法拦截「暗色块误抄亮色同值」回归。
    // resolveHex 在定义缺失/无法解析时抛错，同时承担存在性断言
    expect(resolveHex('--ink-bg', 'light')).not.toBe(resolveHex('--ink-bg', 'dark'))
  })
})

// ============================================================
// 动效 Token 测试
// ============================================================
describe('animation tokens', () => {
  it('定义了缓动函数 Token', () => {
    expect(varsSrc).toContain('--ink-ease-out')
  })

  it('定义了时长 Token', () => {
    expect(varsSrc).toContain('--ink-duration-fast')
    expect(varsSrc).toContain('--ink-duration-base')
    expect(varsSrc).toContain('--ink-duration-slow')
  })

  it('时长递增: fast < base < slow', () => {
    function extractMs(token: string): number {
      const regex = new RegExp(`${token}:\\s*(\\d+)ms`)
      const match = varsSrc.match(regex)
      return match ? parseInt(match[1], 10) : -1
    }
    expect(extractMs('--ink-duration-fast')).toBeLessThan(extractMs('--ink-duration-base'))
    expect(extractMs('--ink-duration-base')).toBeLessThan(extractMs('--ink-duration-slow'))
  })

  it('定义了关键帧动画', () => {
    expect(varsSrc).toContain('@keyframes ink-fade-slide-up')
    expect(varsSrc).toContain('@keyframes ink-fade-slide-down')
    expect(varsSrc).toContain('@keyframes ink-shimmer')
    expect(varsSrc).toContain('@keyframes ink-press')
    expect(varsSrc).toContain('@keyframes ink-lift')
  })
})

// ============================================================
// 全局样式测试
// ============================================================
describe('global styles', () => {
  it('global.scss 使用 @use 引入 variables', () => {
    expect(globalScss).toMatch(/@use\s+['"].*variables/)
  })

  it('CSS 重置声明在 * 通配块内', () => {
    // 先截取 * 通配块再断言（块级正则）：仅 toContain 子串匹配时，任何规则块的同名声明都会让通配重置被删后依然通过
    const resetBlock = globalScss.match(/\*\s*\{[^}]*\}/)
    expect(resetBlock).toBeTruthy()
    expect(resetBlock![0]).toContain('margin: 0')
    expect(resetBlock![0]).toContain('padding: 0')
    expect(resetBlock![0]).toContain('box-sizing: border-box')
  })

  it('html/body/#app 基础块使用 CSS 变量', () => {
    const bodySection = globalScss.match(/html,\s*body,\s*#app\s*\{[^}]*\}/)
    expect(bodySection).toBeTruthy()
    expect(bodySection![0]).toContain('var(--ink-bg)')
    expect(bodySection![0]).toContain('var(--ink-text)')
  })

  it(':focus-visible 规则块内使用 --ink-accent 并给出 2px 焦点环', () => {
    // 块级提取：焦点环样式必须声明在 :focus-visible 规则块内（文件级 toContain 会被其他规则掩护）
    const focusBlock = globalScss.match(/:focus-visible\s*\{[^}]*\}/)
    expect(focusBlock).toBeTruthy()
    expect(focusBlock![0]).toContain('var(--ink-accent)')
    expect(focusBlock![0]).toMatch(/outline:\s*2px/)
  })

  it('定义了 ink-icon-button 工具类且圆角消费 --ink-radius-md', () => {
    const iconButtonBlock = globalScss.match(/\.ink-icon-button\s*\{[^}]*\}/)
    expect(iconButtonBlock).toBeTruthy()
    expect(iconButtonBlock![0]).toContain('var(--ink-radius-md)')
  })

  it('滚动条使用 CSS 变量', () => {
    expect(globalScss).toContain('var(--ink-scroll-thumb)')
  })

  it('暗色全局样式使用 data-theme 选择器', () => {
    expect(globalScss).toContain('[data-theme="dark"]')
  })

  it('过渡动画使用 design token 缓动与时长', () => {
    expect(globalScss).toContain('var(--ink-ease-out)')
    expect(globalScss).toContain('var(--ink-duration-fast)')
  })

  it('定义了 prefers-reduced-motion 支持', () => {
    // 媒体查询块级匹配：须为真实的 @media (prefers-reduced-motion…) 规则段
    expect(globalScss).toMatch(/@media\s*\(prefers-reduced-motion[^}]*\}/)
  })

  it('selection 颜色消费 accent 与 --ink-text', () => {
    // 提取全部 ::selection 规则块（亮色基础块 + 暗色覆盖块）逐块断言：
    // accent 以 SCSS rgba($ink-accent, …) 形态出现（半透明派生），文件级 toContain('var(--ink-accent)') 会被其他规则掩护
    const blocks = [...globalScss.matchAll(/::selection\s*\{[^}]*\}/g)].map(m => m[0])
    expect(blocks.length).toBeGreaterThanOrEqual(2)
    for (const block of blocks) {
      expect(block).toContain('var(--ink-text)')
    }
    expect(blocks.some(b => b.includes('$ink-accent') || b.includes('var(--ink-accent)'))).toBe(true)
  })

  it('全局样式没有使用 outline: none / outline: 0 清除焦点（无障碍违规）', () => {
    // 组件内部（如 CodeMirror）的样式不在全局样式检查范围内；
    // 全局样式出现 outline: none 或 outline: 0 都会移除键盘用户的可见焦点环。
    // 唯一已知例外：暗色主题 CodeMirror 输入框以 :focus 的 border-color 变化作为
    // 可见焦点指示替代 outline（global.scss），需从违规计数中扣除。
    const focusExceptions = (globalScss.match(/:focus[^{]*\{[^}]*outline:\s*(none|0)\s*;[^}]*\}/g) || []).length
    const outlineNoneCount = (globalScss.match(/outline:\s*(none|0)\s*;/g) || []).length
    expect(outlineNoneCount - focusExceptions).toBe(0)
  })
})

// ============================================================
// 暗色主题语义 Token 覆盖测试
// ============================================================
describe('dark theme semantic tokens', () => {
  // 暗色覆盖清单分两档：
  // ① 非派生令牌——必须在暗色块里显式给出新值（漏一个即暗色下仍吃亮色值）；
  // 派生令牌——值引用其它令牌（var(...) / color-mix），暗色随被引用令牌自动解析，:root 单点定义即可。
  // 另有一类「与外观无关的中性罩」（--ink-scrim-light/dark：纯白/纯黑 alpha）：两种外观下同值，
  // 既不入覆盖清单也不入派生清单，存在性由上方 CSS variables 必填清单钉住。
  const overriddenTokens = [
    '--ink-panel', '--ink-panel-raised', '--ink-panel-sub',
    '--ink-paper', '--ink-canvas-sub', '--ink-line', '--ink-line-strong',
    '--ink-scroll-thumb', '--ink-placeholder', '--ink-fill',
    '--ink-surface-code', '--ink-surface-card', '--ink-surface-error',
    '--ink-surface-success', '--ink-surface-warning', '--ink-surface-chip',
    '--ink-surface-float-shadow', '--ink-surface-empty-icon', '--ink-surface-empty-border',
    // 分类色板 12 色相在暗色下各有一套提亮档（浅底 soft 为派生档，见下）
    '--ink-cat-red', '--ink-cat-orange', '--ink-cat-amber', '--ink-cat-lime',
    '--ink-cat-green', '--ink-cat-emerald', '--ink-cat-teal', '--ink-cat-sky',
    '--ink-cat-blue', '--ink-cat-violet', '--ink-cat-fuchsia', '--ink-cat-pink',
    // 配色身份色点（暗色下换成提亮档）
    '--ink-palette-dot-ink', '--ink-palette-dot-amber', '--ink-palette-dot-teal',
  ]
  const derivedTokens = [
    '--ink-accent-soft', '--ink-accent-line', '--ink-focus', '--ink-focus-ring',
    '--ink-surface-tint', '--ink-editor-active-line', '--ink-surface-gold',
    '--ink-diff-modified', '--ink-diff-modified-bg',
    '--ink-cat-red-soft', '--ink-cat-teal-soft', '--ink-cat-violet-soft',
  ]

  it('所有非派生语义 Token 在暗色主题中都有覆盖', () => {
    // 复用 extractVars 的配对花括号提取（与「亮色和暗色主题颜色值不同」同口径）：对全部暗色块取定义并集。
    const darkVars = extractVars(varsSrc, /\[data-theme="dark"\]\s*\{/g)
    expect(darkVars.length).toBeGreaterThan(0)
    for (const token of overriddenTokens) {
      // 数组元素精确相等，天然避免前缀变量互相掩护（如 --ink-panel 被 --ink-panel-raised 命中）
      expect(darkVars, `暗色主题缺少 ${token} 定义`).toContain(token)
    }
  })

  it('派生 Token 的值确实引用其它令牌（派生档不会偷偷吃死字面量）', () => {
    for (const token of derivedTokens) {
      const declaration = varsSrc.match(new RegExp(`${token}:\\s*([^;}]+)`))
      expect(declaration, `缺少 ${token} 定义`).toBeTruthy()
      expect(declaration![1], `${token} 应为派生值（var/color-mix）`).toMatch(/var\(|color-mix\(/)
    }
  })
})

// ============================================================
// 组件样式一致性（并入自原 integration/design-system.spec.ts）
// ============================================================
describe('component style consistency', () => {
  const componentsDir = resolve(__dirname, '../../src/renderer/components')

  // 收集所有 .vue 文件（readdirSync recursive 为稳定 API；fs.globSync 需 Node 22+，而 vitest 4 仍支持 Node 20）
  function collectVueFiles(dir: string): string[] {
    return readdirSync(dir, { recursive: true, encoding: 'utf-8' })
      .filter(entry => entry.endsWith('.vue'))
      .map(entry => resolve(dir, entry))
  }

  const vueFiles = collectVueFiles(componentsDir)

  it('所有组件都使用 CSS 变量作为颜色值', () => {
    const violations: string[] = []
    for (const file of vueFiles) {
      const content = readFileSync(file, 'utf-8')
      // 提取 style 部分
      const styleMatch = content.match(/<style[^>]*>([\s\S]*?)<\/style>/g)
      if (!styleMatch) continue

      for (const styleBlock of styleMatch) {
        // 检查硬编码的 hex 颜色：白名单统一小写比较，覆盖 #fff/#ffffff/#000/#000000 短写与长写
        // 按值去重：同一 hex 多处出现时逐行判定只需一轮，避免向 violations 推入重复记录
        const hexColors = [...new Set(styleBlock.match(/#[0-9a-fA-F]{3,8}/g) || [])]
        for (const hex of hexColors) {
          if (['#fff', '#ffffff', '#000', '#000000'].includes(hex.toLowerCase())) continue
          // 同一 hex 可能多处出现：逐行独立判断 var()/SCSS 变量豁免，任何一行裸写都计入违规
          for (const line of styleBlock.split('\n').filter(l => l.includes(hex))) {
            if (!line.includes('var(') && !line.includes('$')) {
              violations.push(`${file}: ${hex} in "${line.trim()}"`)
            }
          }
        }
      }
    }
    // 全部组件的样式必须只使用 CSS 变量；任何硬编码颜色都是回归
    expect(violations).toEqual([])
  })

  it('所有组件样式块使用 scoped', () => {
    const unscoped: string[] = []
    for (const file of vueFiles) {
      const content = readFileSync(file, 'utf-8')
      const styleTags = content.match(/<style[^>]*>/g) || []
      for (const tag of styleTags) {
        // EditorCanvas 有非 scoped 样式用于 Teleport 内容，属于已知豁免
        if (!tag.includes('scoped') && !file.includes('EditorCanvas.vue')) {
          unscoped.push(file)
        }
      }
    }
    expect(unscoped).toEqual([])
  })
})

// ============================================================
// 响应式布局（并入自原 integration/design-system.spec.ts）
// ============================================================
describe('responsive layout', () => {
  const componentsDir = resolve(__dirname, '../../src/renderer/components')

  /** 读取组件文件并拼接全部 <style> 块内容；关键文件失去 <style> 块时显式失败而非静默跳过 */
  function readStyleBlocks(relPath: string): string {
    const content = readFileSync(resolve(componentsDir, relPath), 'utf-8')
    const styleMatch = content.match(/<style[^>]*>([\s\S]*?)<\/style>/g)
    expect(styleMatch, relPath).toBeTruthy()
    return styleMatch!.join('\n')
  }

  it('关键组件包含响应式断点（视口媒体查询或容器查询二者之一）', () => {
    // 容器查询是视口查询的等价替代：宽度自持的区域（拖拽面板、抽屉、状态条）内部
    // 断点按容器宽度收敛，比视口断点更准，故此处一并计入
    const keyFiles = [
      'editor/EditorLayout.vue',
      'pipeline/PipelinePanel.vue',
      'settings/SettingsLayout.vue',
      'canvas/EditorCanvas.vue',
      'workspace/NovelListToolbar.vue',
    ]

    for (const relPath of keyFiles) {
      expect(readStyleBlocks(relPath)).toMatch(/@media|@container/)
    }
  })

  it('EditorLayout 定义了 860px 窄视口面板覆盖层断点', () => {
    // 窗口 minWidth 1280（window-manager）下生产视口不会低于 860；该断点服务于
    // CDP 视口模拟（model-chat-ui 480px 用例）与未来窗口下限调整
    const allStyles = readStyleBlocks('editor/EditorLayout.vue')
    expect(allStyles).toContain('860px')
  })

  // 流水线抽屉宽度独立于视口（左缘手柄可拖到 560px），内部两栏的收敛断点必须按抽屉
  // 自身宽度判定：视口断点在窗口 minWidth 1280 下永不触发，拖窄抽屉时布局不变
  it('PipelinePanel 断点走容器查询（抽屉宽度）而非视口媒体查询', () => {
    const allStyles = readStyleBlocks('pipeline/PipelinePanel.vue')
    expect(allStyles).toContain('container-type: inline-size')
    expect(allStyles).toContain('@container pipeline-drawer (max-width: 900px)')
    expect(allStyles).toContain('@container pipeline-drawer (max-width: 620px)')
    // 抽屉内部不再留视口宽度媒体查询（620px 档原有的 width:100vw 覆盖也已并入容器档）
    expect(allStyles).not.toMatch(/@media \(max-width: \d+px\)/)
  })

  // 列表被右侧助手抽屉挤压（拖到保底 700px）时，工具条右侧控制组 flex:0 0 auto 不可收缩，
  // 单行硬挤会从尾部裁剪「扫描工作空间」等控件；窄容器断点也必须按 list-main 容器宽度触发
  // （视口不变、容器被抽屉压缩，视口断点永不触发）
  it('NovelListToolbar 窄容器断点走容器查询（列表被抽屉挤压时折行不裁剪）', () => {
    const allStyles = readStyleBlocks('workspace/NovelListToolbar.vue')
    expect(allStyles).toContain('@container list-main (max-width: 900px)')
    expect(allStyles).toMatch(/@container list-main[^}]*\.list-toolbar \{ flex-wrap: wrap/)
  })

  // 可拖拽缩放区域的内容列必须铺满容器：封顶居中会在超宽面板下留出大片空白
  // （对话面板消息列曾按 880px 封顶，拖宽后两侧各空一大片）
  it('对话消息列铺满面板，无宽度封顶与居中内容岛', () => {
    const source = readFileSync(resolve(componentsDir, 'chat/ChatMessageList.vue'), 'utf-8')
    const content = source.match(/\.chat-content \{([\s\S]*?)\}/)?.[1] ?? ''
    expect(content, 'ChatMessageList 缺 .chat-content 样式块').not.toBe('')
    expect(content).toContain('width: 100%')
    expect(content).not.toMatch(/max-width/)
    expect(content).not.toMatch(/margin-inline:\s*auto/)
    // 旧的真源键与注入变量已整体退场（constants 无此键，宿主不再下发该变量）
    expect(content).not.toContain('--chat-content-max-width')
    expect(C().ui.chatPanel).not.toHaveProperty('contentMaxWidthPx')
  })

  // AI 气泡随面板拖宽持续变宽：user 气泡贴合内容、ai 气泡 flex:1 占满整栏，
  // 两者都要有 min-width:0，否则长串不可断内容会把气泡撑破面板
  it('对话气泡随面板宽度伸缩（ai 占满 / user 贴合 / 均允许收缩）', () => {
    const source = readFileSync(resolve(componentsDir, 'chat/ChatMessage.vue'), 'utf-8')
    const ai = source.match(/\.ai-bubble \{([\s\S]*?)\}/)?.[1] ?? ''
    const user = source.match(/\.user-bubble \{([\s\S]*?)\}/)?.[1] ?? ''
    expect(ai, 'ChatMessage 缺 .ai-bubble 样式块').not.toBe('')
    expect(ai).toContain('flex: 1 1 auto')
    expect(ai).toContain('min-width: 0')
    expect(user, 'ChatMessage 缺 .user-bubble 样式块').not.toBe('')
    expect(user).toContain('max-width: 100%')
  })

  it('EditorCanvas 定义了 860px 和 620px 断点', () => {
    const allStyles = readStyleBlocks('canvas/EditorCanvas.vue')
    expect(allStyles).toContain('860px')
    expect(allStyles).toContain('620px')
  })

  // 回归（用户报告）：Ctrl+滚轮调编辑区字号时只有正文 txt 响应，markdown/json 源码面与预览面
  // 用固定基准字号，数字变而文字不变。三处内容面都必须消费 --ink-editor-zoom 等比缩放
  it('EditorCanvas 全内容面消费 --ink-editor-zoom（md/json 源码面 + 预览面）', () => {
    const allStyles = readStyleBlocks('canvas/EditorCanvas.vue')
    const matches = allStyles.match(/var\(--ink-editor-zoom, 1\)/g) ?? []
    expect(matches.length, 'md 源码面 / json 源码面 / 预览面三处都要按缩放比例字号').toBeGreaterThanOrEqual(3)
    // .markdown-preview 有多个规则块（split 布局等），逐块检查而非取首个匹配
    const previewRules = [...allStyles.matchAll(/\.markdown-preview \{([\s\S]*?)\}/g)].map(match => match[1])
    expect(previewRules.some(rule => rule.includes('--ink-editor-zoom')), 'markdown-preview 缺字号缩放').toBe(true)
  })

  // 问答卡是作曲区接管卡片（官方 QuestionComposer 语义，替换普通输入区而非在坞内堆叠）：
  // 卡体限高 + 内部滚动 + 页脚操作固定三条保证题多/选项描述长时提交入口始终可达。
  it('QuestionCard 是有界滚动区且页脚操作固定', () => {
    const source = readFileSync(resolve(componentsDir, 'chat/cards/QuestionCard.vue'), 'utf-8')
    const card = source.match(/\.qcard \{([\s\S]*?)\}/)?.[1] ?? ''
    const body = source.match(/\.qcard-body \{([\s\S]*?)\}/)?.[1] ?? ''
    const footer = source.match(/\.qcard-actions \{([\s\S]*?)\}/)?.[1] ?? ''

    expect(card, 'QuestionCard 缺 .qcard 样式块').not.toBe('')
    expect(card).toContain('display: flex')
    expect(card).toContain('flex-direction: column')
    expect(card).toContain('min-height: 0')
    expect(card).toContain('overflow: hidden')
    expect(body, 'QuestionCard 缺 .qcard-body 样式块').not.toBe('')
    expect(body).toContain('min-height: 0')
    expect(body).toContain('overflow-y: auto')
    expect(body).toContain('overscroll-behavior: contain')
    expect(footer, 'QuestionCard 缺 .qcard-actions 样式块').not.toBe('')
    expect(footer).toContain('flex: 0 0 auto')
  })

  it('QuestionCard 高度上限走 constants 真源（min(60vh, 520px)）', () => {
    const source = readFileSync(resolve(componentsDir, 'chat/cards/QuestionCard.vue'), 'utf-8')
    expect(source).toContain('C().uiMessages.questionCardMaxHeightPx')
    expect(source).toContain('C().ui.chatPanel.dockMaxHeightRatio')
    // 正数且为有限值：0/负数会让卡体塌成零高，作答入口直接不可见
    const cap = C().uiMessages.questionCardMaxHeightPx
    expect(Number.isFinite(cap)).toBe(true)
    expect(cap).toBe(520)
    expect(C().ui.chatPanel.dockMaxHeightRatio).toBe(0.6)
    expect(C().ui.chatPanel.dockMaxHeightPx).toBe(520)
  })

  // 作曲区接管席位（官方 conversation.composer chain）：同一时刻只呈现一个待处理交互，
  // 交互卡取代普通输入区，不再由常驻坞体堆叠多张卡把消息区挤没。
  it('ChatActionDock 是作曲区接管席位：单卡呈现 + 默认插槽回落普通输入区', () => {
    const dock = readFileSync(resolve(componentsDir, 'chat/ChatActionDock.vue'), 'utf-8')
    expect(dock).toContain('activeQuestion')
    expect(dock).toContain('activeApproval')
    expect(dock).toContain('<QuestionCard')
    expect(dock).toContain('<ApprovalCard')
    expect(dock).toContain('<slot />')
    expect(dock).not.toContain('GlobalActionCard')
    const styles = readStyleBlocks('chat/ChatActionDock.vue')
    expect(styles).toMatch(/\.chat-action-dock \{[^}]*flex: 0 0 auto/)
    expect(styles).toMatch(/\.chat-action-dock \{[^}]*min-height: 0/)
    expect(styles).not.toMatch(/\.chat-action-dock \{[^}]*overflow-y: auto/)
    const dockBudget = C().ui.chatPanel
    expect(dockBudget.dockMaxHeightRatio).toBeGreaterThan(0)
    expect(dockBudget.dockMaxHeightRatio).toBeLessThan(1)
    expect(dockBudget.dockMaxHeightPx).toBeGreaterThanOrEqual(C().uiMessages.questionCardMaxHeightPx)
  })

  // 交互坞是 flex:0 0 auto 的常驻段，终态确认卡却按完整卡渲染（预览清单逐行展开）——
  // 一次建书就吃掉上百像素对话区，随会话推进越积越多，正文被挤到只剩一条缝。
  // 终态三态必须走单行回执（24px 披露行），预览清单收进点击展开。
  it('终态确认卡收成单行回执，不再常驻撑高对话区', () => {
    const source = readFileSync(resolve(componentsDir, 'workspace/GlobalActionCard.vue'), 'utf-8')
    // 两形态分支：终态单行回执 + 在途完整卡，两者的根类名可被坞体区分
    expect(source, 'GlobalActionCard 缺终态单行形态').toContain('action-card-settled')
    expect(source, 'GlobalActionCard 缺终态判定').toContain('isTerminalActionStatus')
    // 终态判定的单一来源在 shared/types（store 与卡片共用），组件内不得再写一份字面量集合
    expect(source).not.toMatch(/status === 'executed'/)
    // 单行回执：结果摘要单行截断（不回绕多行），展开体才铺预览清单
    const summary = source.match(/\.settled-summary \{([\s\S]*?)\}/)?.[1] ?? ''
    expect(summary, 'GlobalActionCard 缺 .settled-summary 样式块').not.toBe('')
    expect(summary).toContain('white-space: nowrap')
    expect(summary).toContain('text-overflow: ellipsis')
    // 单行回执不再重复渲染预览清单/结果段（它们只在展开体与在途完整卡里各一份）
    const settledBody = source.match(/\.settled-body \{([\s\S]*?)\}/)?.[1] ?? ''
    expect(settledBody, 'GlobalActionCard 缺 .settled-body 样式块').not.toBe('')
  })

  // 问答卡提交回执曾监听 store.busyId→null 判「已提交」，而 busyId 在 invoke 的 finally 里
  // 无论成功失败都会归零——作答失败也照样显示「已提交，助手正在处理你的答复」，把失败静默成
  // 「在处理中」且回执常驻坞内。提交态必须由 store.answer 的真实返回值裁决。
  it('问答卡提交回执由真实返回值裁决，不再监听 busyId 假报成功', () => {
    const source = readFileSync(resolve(componentsDir, 'chat/cards/QuestionCard.vue'), 'utf-8')
    expect(source, 'QuestionCard 未消费 answer 的真实返回值').toContain('store.answer(')
    expect(source).toMatch(/\.then\(accepted =>/)
    // 失败回执文案存在且走 constants 真源；旧的假回执「已提交」与 is-submitted 折叠态整体退场
    expect(source).toContain('C().questionCard')
    expect(source).toContain('uiSubmitFailed')
    expect(source, 'QuestionCard 仍有 busyId 假回执').not.toContain('watch(() => store.busyId')
    expect(source).not.toContain('is-submitted')
    expect(C().questionCard).not.toHaveProperty('submitted')
    expect(C().questionCard.submitFailed).toBeTruthy()
  })

  // 子代理输出预览此前 140 字按 pre-wrap 自由回绕，对话流里能占三四行把正文挤走。
  // 预览只是「子代理在做什么」的一句提示，须按行夹断（完整输出进子会话视图，不另存副本）。
  it('子代理输出预览按行夹断，行数走 constants 真源', () => {
    const css = readFileSync(resolve(__dirname, '../../src/renderer/components/chat/cards/chat-cards.css'), 'utf-8')
    const card = readFileSync(resolve(componentsDir, 'chat/cards/SubAgentCard.vue'), 'utf-8')
    const preview = css.match(/\.sub-agent-preview \{([\s\S]*?)\}/)?.[1] ?? ''
    expect(preview, 'chat-cards.css 缺 .sub-agent-preview 样式块').not.toBe('')
    expect(preview).toContain('-webkit-line-clamp: var(--sub-preview-lines')
    // 多行夹断须配 overflow:hidden：否则 line-clamp 不生效（盒高未定则不收口）
    expect(preview).toContain('overflow: hidden')
    // 夹断行数由组件按 constants 注入，不得在样式里写死字面量
    expect(preview).not.toMatch(/-webkit-line-clamp:\s*\d/)
    expect(card).toContain('subPreviewClampLines')
    const lines = C().ui.subPreviewClampLines
    expect(Number.isInteger(lines)).toBe(true)
    // 预览仍是回看入口：夹断后全文须可经 title 取到
    expect(card).toContain(':title="model.outputPreview"')
    // 预览字符预算与行数夹断是两个独立维度：前者截文本，后者收高度，缺一不可
    expect(C().ui.subOutputPreviewMaxChars).toBeGreaterThan(0)
  })

  // 官方对话交互复刻：变更文件卡（ChangedFiles）、命令转录与结果披露行
  it('变更文件卡复刻官方 ChangedFiles：折叠 4 行、悬停预览、内联审阅与恢复安全网', () => {
    const source = readFileSync(resolve(componentsDir, 'chat/cards/FileChangesCard.vue'), 'utf-8')
    expect(source).toContain('C().fileChanges')
    expect(source).toContain('COLLAPSED_ROWS = 4')
    expect(source).toContain('changed-files-card')
    expect(source).toContain('file-change-item')
    expect(source).toContain(':data-operation="file.operation"')
    expect(source).toContain('cf-hover-preview')
    expect(source).toContain('data-changes-review')
    expect(source).toContain('rollback-batch')
    expect(source).toContain('buildVersionPreview')
    expect(source).toContain('getVersionDiff')
    const message = readFileSync(resolve(componentsDir, 'chat/ChatMessage.vue'), 'utf-8')
    expect(message).toContain('<FileChangesCard')
    expect(message).toContain('props.message.fileChanges')
  })

  it('/compact 命令芯片气泡与结果披露行渲染；/goal 已移除（组件与常量无残留）', () => {
    const componentsDir = resolve(__dirname, '../../src/renderer/components')
    const srcDir = resolve(__dirname, '../../src')
    const input = readFileSync(resolve(componentsDir, 'chat/ChatInput.vue'), 'utf-8')
    expect(input).not.toContain('goalClaimHint')
    expect(input).not.toContain('/^\\/goal')
    const message = readFileSync(resolve(componentsDir, 'chat/ChatMessage.vue'), 'utf-8')
    expect(message).toContain('data-command-input')
    expect(message).toContain('data-ref-chip="command"')
    expect(message).toContain('CommandResultRow')
    expect(message).not.toContain('data-turn-trigger')
    expect(message).not.toContain('triggerGoalTitle')
    expect(existsSync(resolve(componentsDir, 'agent/GoalStatusBar.vue'))).toBe(false)
    expect(existsSync(resolve(srcDir, 'renderer/stores/agent-goal.ts'))).toBe(false)
    expect(C().uiMessages).not.toHaveProperty('goalCommandHint')
    expect(Object.keys(C().uiMessages).filter(key => /goal|trigger/i.test(key))).toEqual([])
  })

  // 审阅/提案车道已整体退役：待确认改动队列组件与免审阅策略文件不得复辟
  it('待确认改动队列与免审阅策略已退役（组件、常量键、路径键三处同时不存在）', () => {
    for (const rel of ['chat/PendingChangesPanel.vue', 'chat/DiffViewer.vue']) {
      expect(existsSync(resolve(componentsDir, rel)), rel).toBe(false)
    }
    expect(C(), 'pendingReview 常量段已删').not.toHaveProperty('pendingReview')
    for (const key of ['proposalsDir', 'reviewPolicyFile', 'permissionMatrixFile', 'toolMatrixFile', 'capabilitiesFile']) {
      expect(C().paths, key).not.toHaveProperty(key)
    }
    expect(C().paths.toolBindingsFile).toBeTruthy()
  })
})
