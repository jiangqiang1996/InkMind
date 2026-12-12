// 第三方免密搜索后端（dsh-free-search）的类型声明。
// 该包为 JS 单文件插件、不随包发布 .d.ts（仅 MIT 许可的 lib/index.js + lib/client.js），
// 直接 import 会触发 TS7016。此处只声明墨灵实际消费的形态：
//   1. 免密引擎配置子集（引擎/市场/语言），供挂载期拼装 config 并让拼写错误在类型检查期暴露；
//   2. cordis 插件工厂（mount 助手按 unknown 收窄，声明面不臆造插件内部 API）。
// 其余插件能力（平台检索、时间窗检索、引擎自检工具、设置 section、提示词段）由包自身注册，
// 墨灵不直接调用；工具可见性经 constants webToolNames 治理清单单一裁决。
// 注意：本文件必须保持全局脚本语义（不得添加顶层 import/export），否则 declare module 会退化为模块局部声明。
declare module 'dsh-free-search' {
  /** 免密引擎配置（插件 Config 的使用子集；键名与插件 Config 同形，其余键走包内缺省） */
  export interface FreeSearchConfig {
    /** 首选免密引擎 id（bing / ddg / ddg-lite / searxng / anysearch） */
    provider?: string
    /** Bing 市场参数（zh-CN / en-US / …；决定检索结果地域化） */
    bingMarket?: string
    /** 检索语言（zh / en / ru；驱动市场与 Accept-Language 档案） */
    lang?: string
    /** 是否接管官方 web_fetch 传输（0.9 起该包自带 fetch provider 并默认抢占）。
     *  墨灵的 fetch 传输恒用官方 dsh-web-fetch-http（SSRF 守卫与体积闸门都在那里），
     *  故显式置 false——放任接管会变成多个可用 fetch provider，官方按歧义拒绝（WEB_PROVIDER_AMBIGUOUS）。 */
    fetchProviderTakeover?: boolean
  }
  /** cordis 插件工厂（apply(ctx, config)；inject 为 ['web']） */
  export const apply: unknown
  /** 插件注入的服务名 */
  export const inject: readonly string[]
  /** cordis loader 诊断用插件名 */
  export const name: string
}
