import type { GlobalThemeOverrides } from 'naive-ui'
import { zhCN } from 'naive-ui'
import { C } from '@shared/app-config'

// 将 InkMind 设计 Token 映射到 Naive UI 全局主题覆盖。
// 两轴：外观（light/dark）× 配色（constants theme.palettes）。
// 中性层两套（外观轴）+ 品牌层 3 套 × 两外观（配色轴），统一由 buildOverrides(mode, palette) 生成，
// 避免多份手写漂移；新增组件块只改工厂一处，新增配色只在 THEME_BRANDS 加一段。
// 与 variables.scss 的对账义务由 tests/unit/renderer/styles/theme-sync.spec.ts 钉住。

/** 全局无衬线字体族。与 variables.scss --ink-font-sans 同步义务：scss 令牌无法进 ts，改任一侧必须同步另一侧（theme-sync 单测钉不住字体，人工对账） */
const FONT_FAMILY = "'Noto Sans SC', 'PingFang SC', 'Microsoft YaHei', system-ui, sans-serif"
/** 等宽字体族。与 variables.scss --ink-font-mono 同步义务（同 FONT_FAMILY 注释） */
const FONT_FAMILY_MONO = "'JetBrains Mono', 'Fira Code', Consolas, monospace"

/** '#RRGGBB' + alpha → 'rgba(r, g, b, a)'：naive 的色值经 css-render 注入，半透明派生色必须显式展开（不接受 color-mix） */
function withAlpha(hex: string, alpha: number): string {
  const raw = hex.replace('#', '')
  const r = parseInt(raw.slice(0, 2), 16)
  const g = parseInt(raw.slice(2, 4), 16)
  const b = parseInt(raw.slice(4, 6), 16)
  const a = Math.round(alpha * 100) / 100
  return `rgba(${r}, ${g}, ${b}, ${a})`
}

/** 品牌动作层（配色轴）：主按钮实心色 + 强调色 */
interface BrandTokens {
  /** 主按钮实心底色（页面上最重的实心块） */
  primary: string
  primaryHover: string
  primaryPressed: string
  /** primary 底上的前景（保证 ≥4.5:1） */
  onPrimary: string
  /** 强调色：焦点 / 选中 / 悬停强调 / 文字链接（primaryColorSuppl / infoColor） */
  accent: string
  accentHover: string
  /** 强调文字档（浅底上 ≥4.5:1）：文字型 primary 按钮与 Tag primary 型共用同一档 */
  primaryText: string
}

/** 中性层（外观轴） */
interface NeutralTokens {
  text1: string
  text2: string
  text3: string
  /** 输入框 placeholder（与 variables.scss --ink-placeholder 同源，theme-sync 单测对账） */
  placeholder: string
  border: string
  divider: string
  /** bodyColor：与 C().theme.lightBackground / darkBackground 同源（主进程建窗底色一致） */
  body: string
  /** cardColor/modalColor/popoverColor */
  card: string
  /** inputColor 与 Select 内选框底色（填充式输入：默认无描边，聚焦才出强调环） */
  input: string
  /** actionColor / Tag 底色 / Skeleton 起始色 */
  action: string
  /** Dialog/Card/Collapse 面板描边 */
  panelBorder: string
  /** 语义色（成功/警告/错误/信息）：既是 naive 的语义色，也是压在 action 底上的 Tag 文字色
   *  （两处约束同为「浅底上 ≥4.5:1」→ 单一取值，避免第三份色值） */
  success: string
  warning: string
  error: string
  info: string
}

/** 中性层两套（与 variables.scss 的 L1 段逐值对账）。
 *  body 取自 C().theme.*（与主进程建窗底色同源），故本表**必须惰性构建**：
 *  模块顶层调用 C() 违反引导顺序纪律（常量装载前 import 即抛）。 */
let neutralsCache: Record<'light' | 'dark', NeutralTokens> | null = null
export function themeNeutrals(): Record<'light' | 'dark', NeutralTokens> {
  if (neutralsCache) return neutralsCache
  neutralsCache = {
    light: {
      text1: '#1F1D1A',
      text2: '#6B6660',
      text3: '#6B6660',
      placeholder: '#6B6660',
      border: '#E6E3DD',
      divider: '#EDEAE4',
      body: C().theme.lightBackground,
      card: '#FFFFFF',
      input: '#F1F0EC',
      action: '#F1F0EC',
      panelBorder: 'rgba(31, 29, 26, 0.10)',
      success: '#256B43',
      warning: '#8A5708',
      error: '#B3261E',
      info: '#6B6660',
    },
    dark: {
      text1: '#E9E7E3',
      text2: '#A8A29E',
      text3: '#A8A29E',
      placeholder: '#A8A29E',
      border: 'rgba(237, 235, 231, 0.12)',
      divider: 'rgba(237, 235, 231, 0.08)',
      body: C().theme.darkBackground,
      card: '#1E2025',
      input: '#24272C',
      action: '#24272C',
      panelBorder: 'rgba(237, 235, 231, 0.14)',
      success: '#4ADE80',
      warning: '#FBBF24',
      error: '#F87171',
      info: '#A8A29E',
    },
  }
  return neutralsCache
}

/** 品牌动作层（配色轴 × 外观轴）：与 variables.scss 的 L2 段逐值对账 */
export const THEME_BRANDS: Record<string, Record<'light' | 'dark', BrandTokens>> = {
  // 墨金（出厂默认）：黑金风格——近黑主按钮 + 暗金点缀
  ink: {
    light: {
      primary: '#201C18',
      primaryHover: '#34302B',
      primaryPressed: '#2A2622',
      onPrimary: '#FFFFFF',
      accent: '#825A08',
      accentHover: '#6D4B05',
      primaryText: '#825A08',
    },
    dark: {
      primary: '#E9E7E3',
      primaryHover: '#FFFFFF',
      primaryPressed: '#D6D3CE',
      onPrimary: '#17181B',
      accent: '#D9A265',
      accentHover: '#E8B478',
      primaryText: '#D9A265',
    },
  },
  // 琥珀：暖橙风格——橙红主按钮 + 深棕强调
  amber: {
    light: {
      primary: '#C2410C',
      primaryHover: '#A3380A',
      primaryPressed: '#8F3009',
      onPrimary: '#FFFFFF',
      accent: '#8B4513',
      accentHover: '#7A3B10',
      primaryText: '#8B4513',
    },
    dark: {
      primary: '#FB923C',
      primaryHover: '#FCAE63',
      primaryPressed: '#E88531',
      onPrimary: '#2D1A0C',
      accent: '#E08308',
      accentHover: '#F09A20',
      primaryText: '#E08308',
    },
  },
  // 青竹：青绿风格——深青主按钮 + 竹绿强调
  teal: {
    light: {
      primary: '#0F766E',
      primaryHover: '#0B5F58',
      primaryPressed: '#0A4F49',
      onPrimary: '#FFFFFF',
      accent: '#1B5E20',
      accentHover: '#154A1A',
      primaryText: '#1B5E20',
    },
    dark: {
      primary: '#2DD4BF',
      primaryHover: '#5EEAD4',
      primaryPressed: '#22B3A0',
      onPrimary: '#06231F',
      accent: '#4ADE80',
      accentHover: '#6EE7A0',
      primaryText: '#4ADE80',
    },
  },
}

function buildOverrides(mode: 'light' | 'dark', palette: string): GlobalThemeOverrides {
  const n = themeNeutrals()[mode]
  const b = THEME_BRANDS[palette]?.[mode] ?? THEME_BRANDS.ink[mode]
  return {
    common: {
      primaryColor: b.primary,
      primaryColorHover: b.primaryHover,
      primaryColorPressed: b.primaryPressed,
      primaryColorSuppl: b.accent,
      infoColor: b.accent,
      infoColorHover: b.accentHover,
      successColor: n.success,
      warningColor: n.warning,
      errorColor: n.error,
      textColorBase: n.text1,
      textColor1: n.text1,
      textColor2: n.text2,
      textColor3: n.text3,
      borderColor: n.border,
      dividerColor: n.divider,
      borderRadius: '10px',
      bodyColor: n.body,
      cardColor: n.card,
      modalColor: n.card,
      popoverColor: n.card,
      inputColor: n.input,
      actionColor: n.action,
      scrollbarColor: n.border,
      scrollbarColorHover: n.text3,
      /* 只读数据表（用量统计）不做行/表头悬停变色：该表唯一用途是阅读统计，
         随鼠标移动的高亮只构成「行可点」的假暗示（naive 默认悬停色还是冷灰，
         与暖色底不符）。置透明后 naive 的 composite 结果即底色，悬停零变化 */
      tableColorHover: 'transparent',
      fontSize: '14px',
      fontSizeSmall: '12px',
      fontSizeMedium: '14px',
      fontSizeLarge: '16px',
      fontFamily: FONT_FAMILY,
      fontFamilyMono: FONT_FAMILY_MONO,
      lineHeight: '1.6',
      cubicBezierEaseInOut: 'cubic-bezier(0.16, 1, 0.3, 1)',
    },
    Button: {
      borderRadiusSmall: '8px',
      borderRadiusMedium: '10px',
      textColor: n.text1,
      textColorGhost: n.text1,
      textColorText: n.text2,
      textColorHover: b.accent,
      fontWeight: '500',
      fontWeightStrong: '600',
      /* naive 默认 primary 按钮文字用 baseColor（暗色主题下近白），实心主色底上对比不足；
         统一换成品牌层 onPrimary（色值与 variables.scss --ink-on-primary 同步，scss 令牌无法进 ts） */
      textColorPrimary: b.onPrimary,
      textColorHoverPrimary: b.onPrimary,
      textColorPressedPrimary: b.onPrimary,
      textColorFocusPrimary: b.onPrimary,
      /* 文字型 primary 按钮（type="primary" + text，如小说卡「打开」）：naive 的
         textColorTextPrimary 缺省回落 primaryColor，在浅底上对比不足；改走可读的强调文字档 */
      textColorTextPrimary: b.primaryText,
      textColorHoverTextPrimary: b.primaryText,
      textColorPressedTextPrimary: b.primaryText,
      textColorFocusTextPrimary: b.primaryText,
    },
    Input: {
      borderRadius: '10px',
      color: n.input,
      /* 填充式输入：默认无可见描边（描边取输入底同色，视觉上等同无边框），聚焦才出强调色 */
      border: `1px solid ${n.input}`,
      borderFocus: `1px solid ${b.accent}`,
      borderHover: `1px solid ${n.border}`,
      boxShadowFocus: `0 0 0 3px ${withAlpha(b.accent, 0.22)}`,
      placeholderColor: n.placeholder,
      textColor: n.text1,
    },
    Select: {
      peers: {
        InternalSelection: {
          borderRadius: '10px',
          color: n.input,
          border: `1px solid ${n.input}`,
          borderFocus: `1px solid ${b.accent}`,
          borderHover: `1px solid ${n.border}`,
          textColor: n.text1,
          // 未覆盖时 Select 占位回落 naive 默认灰，在输入底上对比不足。Input 侧已覆盖 placeholderColor，此处补齐同源。
          placeholderColor: n.placeholder,
        },
      },
    },
    Tag: {
      borderRadius: '7px',
      color: n.action,
      textColor: n.text1,
      border: `1px solid ${n.border}`,
      // 各型文字压在统一 action 底上，取各型专用档（亮色语义原档 / 暗色提亮档，≥4.5:1 由 theme-sync 断言钉住）；
      // primary 型随配色轴（取品牌层的可读强调文字档，原实现写死墨金强调色，切换配色后 Tag 主色不跟随）
      colorPrimary: n.action,
      textColorPrimary: b.primaryText,
      borderPrimary: `1px solid ${withAlpha(b.primaryText, 0.4)}`,
      colorSuccess: n.action,
      textColorSuccess: n.success,
      borderSuccess: `1px solid ${withAlpha(n.success, 0.4)}`,
      colorWarning: n.action,
      textColorWarning: n.warning,
      borderWarning: `1px solid ${withAlpha(n.warning, 0.4)}`,
      colorError: n.action,
      textColorError: n.error,
      borderError: `1px solid ${withAlpha(n.error, 0.4)}`,
      colorInfo: n.action,
      textColorInfo: n.info,
      borderInfo: `1px solid ${withAlpha(n.info, 0.4)}`,
      closeIconColor: n.text2,
      closeIconColorHover: n.text1,
    },
    Dialog: {
      borderRadius: '18px',
      border: `1px solid ${n.panelBorder}`,
      titleFontSize: '16px',
      titleFontWeight: '600',
    },
    Modal: {
      color: n.card,
      textColor: n.text1,
    },
    Card: {
      borderRadius: '14px',
      borderColor: n.panelBorder,
      paddingMedium: '12px',
      paddingLarge: '16px',
      titleFontWeight: '600',
    },
    Menu: {
      borderRadius: '9px',
      // 选中项底色取强调色浅底（随配色轴变化）
      itemColorActive: withAlpha(b.accent, mode === 'dark' ? 0.18 : 0.12),
      itemTextColorActive: n.text1,
      itemTextColor: n.text2,
      itemTextColorHover: b.accent,
    },
    Collapse: {
      titleFontWeight: '600',
      titleTextColor: n.text1,
      arrowColor: n.text2,
    },
    Checkbox: {
      borderRadius: '5px',
      colorChecked: b.primary,
      borderChecked: `1px solid ${b.primary}`,
      /* 与 Button primary 文字同款问题：勾选态底色为主色，naive 默认对勾色在暗色主题下
         对比不足；统一换 onPrimary（色值与 variables.scss --ink-on-primary 同步） */
      checkMarkColor: b.onPrimary,
    },
    Switch: {
      buttonColor: n.body,
      railColorActive: b.primary,
    },
    Tree: {
      nodeTextColor: n.text1,
      nodeBorderRadius: '8px',
      fontSize: '14px',
    },
    Tabs: {
      tabTextColorLine: n.text2,
      tabTextColorActiveLine: n.text1,
      tabFontWeight: '500',
      tabFontWeightActive: '600',
      barColor: b.primary,
      tabBorderRadius: '9px',
    },
    Skeleton: {
      color: n.action,
      colorEnd: n.border,
    },
    Divider: {
      color: n.divider,
    },
    Form: {
      labelTextColor: n.text1,
      labelFontSizeTopMedium: '14px',
      labelFontSizeLeftMedium: '14px',
      feedbackFontSizeMedium: '12px',
      feedbackTextColorError: n.error,
      asteriskColor: n.error,
    },
    Alert: {
      borderRadius: '12px',
      padding: '12px 16px',
      titleFontWeight: '600',
    },
    Empty: {
      iconColor: n.text3,
      textColor: n.text2,
    },
    Result: {
      titleFontWeight: '600',
      titleTextColor: n.text1,
      textColor: n.text2,
    },
    Tooltip: {
      borderRadius: '8px',
      color: n.text1,
      textColor: n.body,
      padding: '6px 10px',
    },
    Popover: {
      /* 默认（非 raw）浮层：与右键菜单同一套表面语汇（卡片底 + 发丝描边 + 大阴影） */
      borderRadius: '14px',
      color: n.card,
      textColor: n.text1,
      border: `1px solid ${n.panelBorder}`,
      boxShadow: mode === 'dark'
        ? '0 8px 20px rgba(0, 0, 0, 0.45), 0 32px 72px rgba(0, 0, 0, 0.6)'
        : '0 6px 16px rgba(28, 25, 23, 0.06), 0 28px 64px rgba(28, 25, 23, 0.14)',
    },
    Message: {
      borderRadius: '10px',
    },
    Notification: {
      borderRadius: '10px',
    },
  }
}

// 6 组合（外观 × 配色）预生成并缓存：naive 的 overrides 是渲染层每次重算都会新建的普通对象，
// 不复用会让 NConfigProvider 全量子树重渲染
const overridesCache = new Map<string, GlobalThemeOverrides>()

/** 主题覆盖（唯一入口）：mode = 外观轴，palette = 配色轴（非法值回落出厂默认） */
export function themeOverrides(mode: 'light' | 'dark', palette: string): GlobalThemeOverrides {
  const id = `${mode}:${palette in THEME_BRANDS ? palette : 'ink'}`
  const cached = overridesCache.get(id)
  if (cached) return cached
  const built = buildOverrides(mode, palette)
  overridesCache.set(id, built)
  return built
}

export const inkLocale = zhCN
