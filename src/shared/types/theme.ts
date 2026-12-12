// 主题两轴（外观 × 配色）的类型真源：main 侧窗口外观同步与渲染层主题 composable 共用同一份定义，
// 杜绝两侧各写一份同名别名后各自演化（取值为字符串形态，便于增色不改类型）。
//
// 两轴正交：外观轴决定窗口底色与原生标题栏；配色轴只影响渲染层 CSS 令牌与 naive 覆盖色板。

/** 「外观」轴：light | dark */
export type ThemeVariant = 'light' | 'dark'

/** 「配色」轴（取值域真源 = constants theme.palettes） */
export type ThemePalette = string
