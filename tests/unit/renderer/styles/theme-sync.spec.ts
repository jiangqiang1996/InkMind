/**
 * 主题色板对账单测（design token 单源一致性）
 *
 * 主题两轴：外观（light/dark，data-theme）× 配色（constants theme.palettes，data-palette）。
 * 钉住四份结构性重复的色值来源不漂移：
 * 1. variables.scss（CSS Token 真源）↔ naive-theme.ts THEME_NEUTRALS / THEME_BRANDS（naive 覆盖色板，逐配色 × 逐外观）
 * 2. C().theme.lightBackground / darkBackground（运行时常量快照，preload/引导注入）↔ variables.scss --ink-bg 亮/暗值
 * 3. defaults/constants.json theme 段（取值真源，setup 快照与其同源）↔ 同上
 * 4. useMermaid mermaidThemeVariables（JS 侧字面量）↔ variables.scss 对应 Token
 * 5. （已收敛）global.scss 不再持有色值字面量：暗色派生一律走 runtime color-mix，此处改为反向断言
 *
 * variables.scss 亮色值经 SCSS 变量插值（--ink-bg: #{$ink-bg}），先提取 $ink-* 声明；
 * 暗色块与语义层直接写字面量，按所在区块切片后提取。
 */
import { describe, it, expect, vi } from 'vitest'

// naive-theme 顶层导入 zhCN（值导入），node 环境必须桩掉；色板本身不依赖 naive-ui 运行时
vi.mock('naive-ui', () => ({ zhCN: {} }))

import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { THEME_BRANDS, themeNeutrals } from '@/renderer/styles/naive-theme'
import { mermaidThemeVariables } from '@/renderer/composables/useMermaid'
import { COVER_TONES } from '@/renderer/utils/novel-cover'
import { C } from '@shared/app-config'

const repoRoot = resolve(__dirname, '../../../..')
const varsSrc = readFileSync(resolve(repoRoot, 'src/renderer/styles/variables.scss'), 'utf-8')
const themeSrc = readFileSync(resolve(repoRoot, 'src/renderer/styles/naive-theme.ts'), 'utf-8')
const globalSrc = readFileSync(resolve(repoRoot, 'src/renderer/styles/global.scss'), 'utf-8')
const defaultsJson = JSON.parse(
  readFileSync(resolve(repoRoot, 'defaults/constants.json'), 'utf-8'),
) as { theme: { lightBackground: string; darkBackground: string; palettes: string[]; defaultPalette: string } }

const HEX6 = '(#[0-9A-Fa-f]{6})'

/** 提取亮色 SCSS 变量字面值（$ink-name: #XXXXXX; 声明位，冒号锚定避免 -sub 等后缀误配） */
function scssLight(name: string): string {
  const match = varsSrc.match(new RegExp(`\\$ink-${name}:\\s*${HEX6}`))
  expect(match, `variables.scss 缺少 $ink-${name} 声明`).toBeTruthy()
  return match![1].toUpperCase()
}

/** 截取指定选择器块（配对花括号）；occurrence='all' 时拼接全部同名块。
 *  variables.scss 的暗色 Token 分布在多个 [data-theme="dark"] 块（中性层+语义层+分类层），需拼接后提取 */
function sliceBlock(source: string, selector: string, occurrence: number | 'all' = 0): string {
  const re = new RegExp(selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\s*\\{', 'g')
  const sections: string[] = []
  let match: RegExpExecArray | null
  while ((match = re.exec(source)) !== null) {
    let depth = 1
    let cursor = match.index + match[0].length
    while (cursor < source.length && depth > 0) {
      if (source[cursor] === '{') depth += 1
      else if (source[cursor] === '}') depth -= 1
      cursor += 1
    }
    sections.push(source.slice(match.index + match[0].length, cursor - 1))
  }
  if (!sections.length) throw new Error(`variables.scss 未找到块：${selector}`)
  return occurrence === 'all' ? sections.join('\n') : sections[occurrence]
}

const darkSection = sliceBlock(varsSrc, '[data-theme="dark"]', 'all')
function varIn(section: string, name: string): string {
  const match = section.match(new RegExp(`--ink-${name}:\\s*${HEX6}`))
  expect(match, `区块内缺少 --ink-${name} 字面量定义`).toBeTruthy()
  return match![1].toUpperCase()
}

/** 取令牌声明的原样值（不要求 hex：暗色描边一类令牌是 alpha 档，原样比对同样是单源契约） */
function rawVarIn(section: string, name: string): string {
  const match = section.match(new RegExp(`--ink-${name}:\\s*([^;]+);`))
  expect(match, `区块内缺少 --ink-${name} 定义`).toBeTruthy()
  return match![1].trim()
}

/** 按内容锚点定位 :root 块（不按序号：新增/删除 :root 块会让序号静默指向别的块） */
function rootBlockContaining(token: string): string {
  const re = /:root\s*\{/g
  let match: RegExpExecArray | null
  while ((match = re.exec(varsSrc)) !== null) {
    let depth = 1
    let cursor = match.index + match[0].length
    while (cursor < varsSrc.length && depth > 0) {
      if (varsSrc[cursor] === '{') depth += 1
      else if (varsSrc[cursor] === '}') depth -= 1
      cursor += 1
    }
    const block = varsSrc.slice(match.index + match[0].length, cursor - 1)
    if (block.includes(`--ink-${token}:`)) return block
  }
  throw new Error(`variables.scss 未找到含 --ink-${token} 的 :root 块`)
}

// 语义层亮色块 / 分类色板块（按内容锚点定位）
const semanticLightSection = rootBlockContaining('placeholder')
const categoricalLightSection = rootBlockContaining('cat-red')

describe('naive-theme 色板 ↔ variables.scss 对账（两轴全组合）', () => {
  /** 每个配色的亮色品牌层块（墨金与 :root 同块，取其同名块即可） */
  function brandLightBlock(id: string): string {
    return sliceBlock(varsSrc, `[data-palette="${id}"]`, 0)
  }
  /** 每个配色的暗色品牌层块 */
  function brandDarkBlock(id: string): string {
    return sliceBlock(varsSrc, `[data-theme="dark"][data-palette="${id}"]`, 0)
  }
  const hexIn = (block: string, name: string): string => {
    const match = block.match(new RegExp(`--ink-${name}:\\s*${HEX6}`))
    expect(match, `品牌层缺少 --ink-${name}`).toBeTruthy()
    return match![1].toUpperCase()
  }

  it('常量清单与出厂配色表一一对应（新增配色必须四处同源）', () => {
    expect(C().theme.palettes).toEqual(defaultsJson.theme.palettes)
    expect(C().theme.defaultPalette).toBe(defaultsJson.theme.defaultPalette)
    // naive 品牌层键集 = constants 配色清单（少一个即该配色回落 ink，静默漂移）
    expect(Object.keys(THEME_BRANDS).sort()).toEqual([...C().theme.palettes].sort())
    // 清单内每个配色在 variables.scss 都有亮/暗品牌层块与身份色点（主按钮色 + 强调色，设置页主题面板消费）
    for (const id of C().theme.palettes) {
      expect(() => brandLightBlock(id)).not.toThrow()
      expect(() => brandDarkBlock(id)).not.toThrow()
      expect(varsSrc, `缺少配色身份色点 --ink-palette-dot-${id}`).toContain(`--ink-palette-dot-${id}:`)
      expect(varsSrc, `缺少配色强调色点 --ink-palette-accent-${id}`).toContain(`--ink-palette-accent-${id}:`)
    }
  })

  it('中性层（外观轴）与 variables.scss 亮暗 Token 逐一相等', () => {
    const light = themeNeutrals().light
    expect(light.body).toBe(scssLight('bg'))
    expect(light.card).toBe(varIn(semanticLightSection, 'surface-card'))
    expect(light.input).toBe(varIn(semanticLightSection, 'fill'))
    expect(light.action).toBe(varIn(semanticLightSection, 'fill'))
    expect(light.border).toBe(scssLight('border'))
    expect(light.divider).toBe(scssLight('border-light'))
    expect(light.text1).toBe(scssLight('text'))
    expect(light.text2).toBe(scssLight('text-sub'))
    expect(light.placeholder.toUpperCase()).toBe(varIn(semanticLightSection, 'placeholder'))

    const dark = themeNeutrals().dark
    expect(dark.body).toBe(varIn(darkSection, 'bg'))
    expect(dark.card).toBe(varIn(darkSection, 'surface-card'))
    expect(dark.input).toBe(varIn(darkSection, 'fill'))
    expect(dark.action).toBe(varIn(darkSection, 'fill'))
    expect(dark.text1).toBe(varIn(darkSection, 'text'))
    expect(dark.text2).toBe(varIn(darkSection, 'text-sub'))
    expect(dark.placeholder.toUpperCase()).toBe(varIn(darkSection, 'placeholder'))
  })

  it('中性层语义色与 SCSS 同源（三档文字 + 语义色曾各行其是）', () => {
    expect(themeNeutrals().light.text2.toUpperCase()).toBe(scssLight('text-sub').toUpperCase())
    expect(themeNeutrals().light.error.toUpperCase()).toBe(scssLight('error').toUpperCase())
    expect(themeNeutrals().light.success.toUpperCase()).toBe(scssLight('success').toUpperCase())
    expect(themeNeutrals().light.warning.toUpperCase()).toBe(scssLight('warning').toUpperCase())
    expect(themeNeutrals().dark.error.toUpperCase()).toBe(varIn(darkSection, 'error').toUpperCase())
    expect(themeNeutrals().dark.success.toUpperCase()).toBe(varIn(darkSection, 'success').toUpperCase())
    expect(themeNeutrals().dark.warning.toUpperCase()).toBe(varIn(darkSection, 'warning').toUpperCase())
  })

  it('品牌层（外观 × 配色）逐键与 SCSS 品牌块相等', () => {
    for (const id of C().theme.palettes) {
      const brand = THEME_BRANDS[id]
      const lightBlock = brandLightBlock(id)
      expect(brand.light.primary.toUpperCase()).toBe(hexIn(lightBlock, 'primary'), `${id} 亮色 primary`)
      expect(brand.light.primaryHover.toUpperCase()).toBe(hexIn(lightBlock, 'primary-hover'), `${id} 亮色 primaryHover`)
      expect(brand.light.onPrimary.toUpperCase()).toBe(hexIn(lightBlock, 'on-primary'), `${id} 亮色 onPrimary`)
      expect(brand.light.accent.toUpperCase()).toBe(hexIn(lightBlock, 'accent'), `${id} 亮色 accent`)

      const darkBlock = brandDarkBlock(id)
      expect(brand.dark.primary.toUpperCase()).toBe(hexIn(darkBlock, 'primary'), `${id} 暗色 primary`)
      expect(brand.dark.primaryHover.toUpperCase()).toBe(hexIn(darkBlock, 'primary-hover'), `${id} 暗色 primaryHover`)
      expect(brand.dark.onPrimary.toUpperCase()).toBe(hexIn(darkBlock, 'on-primary'), `${id} 暗色 onPrimary`)
      expect(brand.dark.accent.toUpperCase()).toBe(hexIn(darkBlock, 'accent'), `${id} 暗色 accent`)
    }
  })

  it('文字型 primary 按钮覆盖键已接线（回归：缺键回落 primaryColor，浅底仅 2.07:1）', () => {
    for (const key of ['textColorTextPrimary', 'textColorHoverTextPrimary', 'textColorPressedTextPrimary', 'textColorFocusTextPrimary']) {
      expect(themeSrc, `naive Button 覆盖缺少 ${key}`).toContain(`${key}: b.primaryText`)
    }
  })

  it('Tag 覆盖键已按 action 底 + 各型文字档接线（缺键回落 naive 默认，亮色对比不足）', () => {
    expect(themeSrc).toContain('colorPrimary: n.action')
    expect(themeSrc).toContain('textColorPrimary: b.primaryText')
    expect(themeSrc).toContain('textColorSuccess: n.success')
    expect(themeSrc).toContain('textColorWarning: n.warning')
    expect(themeSrc).toContain('textColorError: n.error')
    expect(themeSrc).toContain('textColorInfo: n.info')
  })
})

describe('色板可读性下限（WCAG AA 文本对比度，逐配色 × 逐外观）', () => {
  // 以色板自身算，不依赖运行期 DOM：色值一改这里立刻红。
  // 覆盖面取应用真实用作文字底的面：页面底、次级底、卡片、输入底。
  function relLum(hex: string): number {
    const n = parseInt(hex.replace('#', ''), 16)
    const ch = (v: number): number => {
      const s = v / 255
      return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4)
    }
    return 0.2126 * ch((n >> 16) & 255) + 0.7152 * ch((n >> 8) & 255) + 0.0722 * ch(n & 255)
  }
  function ratio(a: string, b: string): number {
    const l1 = relLum(a)
    const l2 = relLum(b)
    return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)
  }
  const LIGHT_SURFACES = [scssLight('bg'), scssLight('bg-sub')]
  const DARK_SURFACES = [varIn(darkSection, 'bg'), varIn(darkSection, 'bg-sub'), themeNeutrals().dark.card]
  const AA = 4.5

  it('亮色 text2/text3/placeholder 在各表面上 ≥4.5:1', () => {
    for (const [name, color] of [['text2', themeNeutrals().light.text2], ['text3', themeNeutrals().light.text3], ['placeholder', themeNeutrals().light.placeholder]] as const) {
      for (const surface of LIGHT_SURFACES) {
        expect(ratio(color, surface), `亮色 ${name} ${color} 在 ${surface} 上仅 ${ratio(color, surface).toFixed(2)}:1`).toBeGreaterThanOrEqual(AA)
      }
    }
  })

  it('暗色 text2/text3/placeholder 在各表面上 ≥4.5:1', () => {
    for (const [name, color] of [['text2', themeNeutrals().dark.text2], ['text3', themeNeutrals().dark.text3], ['placeholder', themeNeutrals().dark.placeholder]] as const) {
      for (const surface of DARK_SURFACES) {
        expect(ratio(color, surface), `暗色 ${name} ${color} 在 ${surface} 上仅 ${ratio(color, surface).toFixed(2)}:1`).toBeGreaterThanOrEqual(AA)
      }
    }
  })

  it('每个配色的 onPrimary 压在自身 primary 填充底上 ≥4.5:1（主按钮文字可读）', () => {
    for (const id of C().theme.palettes) {
      const brand = THEME_BRANDS[id]
      expect(ratio(brand.light.onPrimary, brand.light.primary), `${id} 亮色主按钮文字`).toBeGreaterThanOrEqual(AA)
      expect(ratio(brand.dark.onPrimary, brand.dark.primary), `${id} 暗色主按钮文字`).toBeGreaterThanOrEqual(AA)
    }
  })

  it('每个配色的强调文字档在页面底与卡片底上 ≥4.5:1', () => {
    for (const id of C().theme.palettes) {
      const brand = THEME_BRANDS[id]
      for (const surface of [scssLight('bg'), '#FFFFFF']) {
        expect(ratio(brand.light.primaryText, surface), `${id} 亮色 primaryText 在 ${surface} 上`).toBeGreaterThanOrEqual(AA)
      }
      for (const surface of DARK_SURFACES) {
        expect(ratio(brand.dark.primaryText, surface), `${id} 暗色 primaryText 在 ${surface} 上`).toBeGreaterThanOrEqual(AA)
      }
    }
  })

  it('每个配色的强调色压在 accent-soft 浅底上 ≥4.5:1（选中态/胶囊导航可读）', () => {
    // accent-soft = color-mix(accent 13%, transparent) 压在主面上（sRGB 线性混合近似，
    // 与浏览器 color-mix 在不透明底上的合成结果等价）。取最紧的一组：亮色压在页面底、
    // 暗色压在卡片底——软底越接近强调色、对比越低的一侧
    function mix(fg: string, bg: string, ratioValue: number): string {
      const a = parseInt(fg.replace('#', ''), 16)
      const b = parseInt(bg.replace('#', ''), 16)
      const out = [0, 1, 2].map(i => Math.round(((a >> (16 - i * 8)) & 255) * ratioValue + ((b >> (16 - i * 8)) & 255) * (1 - ratioValue)))
      return '#' + out.map(v => v.toString(16).padStart(2, '0')).join('')
    }
    for (const id of C().theme.palettes) {
      const brand = THEME_BRANDS[id]
      const lightSoft = mix(brand.light.accent, scssLight('bg'), 0.13)
      expect(ratio(brand.light.accent, lightSoft), `${id} 亮色 accent 压在 accent-soft 上`).toBeGreaterThanOrEqual(AA)
      const darkSoft = mix(brand.dark.accent, themeNeutrals().dark.card, 0.13)
      expect(ratio(brand.dark.accent, darkSoft), `${id} 暗色 accent 压在 accent-soft 上`).toBeGreaterThanOrEqual(AA)
    }
  })

  it('Tag 各型文字压在统一 action 底上 ≥4.5:1（亮暗两块 + 逐配色 primary 型）', () => {
    for (const [name, lightColor, darkColor] of [
      ['success', themeNeutrals().light.success, themeNeutrals().dark.success],
      ['warning', themeNeutrals().light.warning, themeNeutrals().dark.warning],
      ['error', themeNeutrals().light.error, themeNeutrals().dark.error],
      ['info', themeNeutrals().light.info, themeNeutrals().dark.info],
    ] as const) {
      expect(ratio(lightColor, themeNeutrals().light.action), `亮色 Tag ${name} 在 action 上不足`).toBeGreaterThanOrEqual(AA)
      expect(ratio(darkColor, themeNeutrals().dark.action), `暗色 Tag ${name} 在 action 上不足`).toBeGreaterThanOrEqual(AA)
    }
    // Tag primary 型随配色轴：逐配色对账（同一底 action 上）
    for (const id of C().theme.palettes) {
      expect(ratio(THEME_BRANDS[id].light.primaryText, themeNeutrals().light.action), `${id} 亮色 Tag primary`).toBeGreaterThanOrEqual(AA)
      expect(ratio(THEME_BRANDS[id].dark.primaryText, themeNeutrals().dark.action), `${id} 暗色 Tag primary`).toBeGreaterThanOrEqual(AA)
    }
  })

  it('分类色板 12 色相在卡片底与页面底上 ≥4.5:1（亮暗两套）', () => {
    // 分类色板是「颜色即数据」的文字/描边色：亮色压白卡、暗色压暗卡，两处都要可读
    const hues = ['red', 'orange', 'amber', 'lime', 'green', 'emerald', 'teal', 'sky', 'blue', 'violet', 'fuchsia', 'pink']
    for (const hue of hues) {
      const light = varIn(categoricalLightSection, `cat-${hue}`)
      const dark = varIn(darkSection, `cat-${hue}`)
      expect(ratio(light, '#FFFFFF'), `亮色分类色 ${hue}`).toBeGreaterThanOrEqual(AA)
      expect(ratio(light, scssLight('bg')), `亮色分类色 ${hue} 在页面底`).toBeGreaterThanOrEqual(AA)
      expect(ratio(dark, themeNeutrals().dark.card), `暗色分类色 ${hue} 在卡片底`).toBeGreaterThanOrEqual(AA)
    }
  })

  // 占位封面（书名派生双色渐变 + 首字）的两模式对比度：
  // 分类色板两模式的明暗是颠倒的——亮色是深档、暗色是亮档，首字颜色必须随之翻转（--ink-cover-glyph）。
  // 本用例同时留档「白字在暗色亮档上不足大字 3:1」的事实（防回退成白字）。
  it('占位封面首字：亮色白字 / 暗色深字，逐渐变端点 ≥4.5:1（白字在暗色档不达 3:1 是翻转依据）', () => {
    const lightGlyph = varIn(rootBlockContaining('cover-glyph'), 'cover-glyph')
    const darkGlyph = varIn(darkSection, 'cover-glyph')
    expect(lightGlyph).toBe('#FFFFFF')
    for (const tone of COVER_TONES) {
      for (const token of [tone.from, tone.to]) {
        const name = token.replace('--ink-', '')
        const lightValue = varIn(categoricalLightSection, name)
        const darkValue = varIn(darkSection, name)
        expect(ratio(lightGlyph, lightValue), `亮色占位首字在 ${token} 上`).toBeGreaterThanOrEqual(AA)
        expect(ratio('#FFFFFF', darkValue), `白字在暗色 ${token} 上（应不足 3:1，否则本翻转无依据）`).toBeLessThan(3)
        expect(ratio(darkGlyph, darkValue), `暗色占位首字在 ${token} 上`).toBeGreaterThanOrEqual(AA)
      }
    }
  })
})

describe('C().theme 背景色 ↔ variables.scss ↔ defaults/constants.json 三源一致', () => {
  it('亮色背景三源相等', () => {
    expect(C().theme.lightBackground.toUpperCase()).toBe(scssLight('bg'))
    expect(defaultsJson.theme.lightBackground.toUpperCase()).toBe(C().theme.lightBackground.toUpperCase())
  })

  it('暗色背景三源相等', () => {
    expect(C().theme.darkBackground.toUpperCase()).toBe(varIn(darkSection, 'bg'))
    expect(defaultsJson.theme.darkBackground.toUpperCase()).toBe(C().theme.darkBackground.toUpperCase())
  })
})

describe('mermaid themeVariables ↔ variables.scss Token 对账', () => {
  it('亮色图表变量取自亮色 Token', () => {
    const m = mermaidThemeVariables('light')
    expect(m.primaryColor.toUpperCase()).toBe(scssLight('bg-sub'))
    expect(m.primaryTextColor.toUpperCase()).toBe(scssLight('text'))
    expect(m.primaryBorderColor.toUpperCase()).toBe(scssLight('border'))
    expect(m.lineColor.toUpperCase()).toBe(scssLight('text-sub'))
    expect(m.secondaryColor.toUpperCase()).toBe(C().theme.lightBackground.toUpperCase())
    expect(m.tertiaryColor.toUpperCase()).toBe(varIn(semanticLightSection, 'surface-card'))
  })

  it('暗色图表变量取自暗色 Token', () => {
    const m = mermaidThemeVariables('dark')
    expect(m.primaryColor.toUpperCase()).toBe(varIn(darkSection, 'panel'))
    expect(m.primaryTextColor.toUpperCase()).toBe(varIn(darkSection, 'text'))
    expect(m.primaryBorderColor).toBe(rawVarIn(darkSection, 'border'))
    expect(m.lineColor.toUpperCase()).toBe(varIn(darkSection, 'text-sub'))
    expect(m.secondaryColor.toUpperCase()).toBe(C().theme.darkBackground.toUpperCase())
    expect(m.tertiaryColor.toUpperCase()).toBe(varIn(darkSection, 'surface-card'))
  })
})

describe('global.scss 色值字面量收敛（暗色派生一律 runtime）', () => {
  // 旧实现的 $dark-accent/$dark-scroll-thumb 是暗色 Token 的结构性重复（需人工同步）。
  // 现暗色派生全部走 runtime color-mix / 令牌变量，本用例反向钉住「不再新增字面量」。
  it('global.scss 不声明 SCSS 色值变量', () => {
    const declared = globalSrc.match(/^\$[\w-]+:\s*#[0-9A-Fa-f]{6}/gm) ?? []
    expect(declared, `global.scss 不应再持有色值字面量：${declared.join(', ')}`).toEqual([])
  })

  it('暗色选择器仍存在（暗色专属覆盖未被误删）', () => {
    expect(globalSrc).toContain('[data-theme="dark"]')
  })
})

describe('.vue 样式块色值纪律（token 单源防线）', () => {
  // 真实回归：GlobalAssistantPanel/NovelListView 的 box-shadow 曾带 rgb() 死回退字面量——
  // 回退分支永不可达且暗色主题下呈现亮色口径阴影。对账范围此前只盖 scss/ts/json 四源，
  // .vue 层色值纪律无测试防线；本用例把「组件样式只经 var(--ink-*) 消费色值」钉成契约
  function collectVueFiles(dir: string, out: string[] = []): string[] {
    for (const entry of readdirSync(dir)) {
      const full = join(dir, entry)
      if (statSync(full).isDirectory()) collectVueFiles(full, out)
      else if (entry.endsWith('.vue')) out.push(full)
    }
    return out
  }

  it('组件 <style> 块不含裸 hex / rgb() / rgba() 色值字面量', () => {
    const rendererRoot = resolve(repoRoot, 'src/renderer')
    const offenders: string[] = []
    for (const file of collectVueFiles(rendererRoot)) {
      const source = readFileSync(file, 'utf-8')
      for (const block of source.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/g)) {
        const style = block[1]
        // 剥离注释后扫描：注释里的示例色值不算违规
        const stripped = style.replace(/\/\*[\s\S]*?\*\//g, '')
        for (const [pattern, kind] of [
          [/#[0-9a-fA-F]{3,8}\b/, 'hex'],
          [/(?<![-\w])rgba?\(/, 'rgb()/rgba()'],
        ] as const) {
          const hit = stripped.match(pattern)
          if (hit) offenders.push(`${relative(repoRoot, file)}: ${kind} → ${hit[0]}`)
        }
      }
    }
    expect(offenders, `以下 .vue 样式块含硬编码色值（应改用 var(--ink-*) token）：\n${offenders.join('\n')}`).toEqual([])
  })
})
