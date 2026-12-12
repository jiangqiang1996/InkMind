// 引导锚点常量（全仓唯一允许的代码内常量定义，物理必需）：
// 「读取配置文件的目录名 / 文件名 / 取配置的 IPC 通道」本身无法存放在它要定位的配置文件里
// （自举循环）。这些锚点定位并载入 constants.json，其余一切常量一律来自配置：
// - 内置真源：应用捆绑 defaults/constants.json（出厂值）
// - 工作空间覆盖：.inkmind/constants.json（种子复制，可改可删；删除/损坏自动回退内置值）
// 锚点不参与覆盖合并，工作空间配置无法改写它们。

/** 工作空间配置目录名（全局工作空间根与小说根共用） */
export const INKMIND_DIR = '.inkmind'
/** 出厂捆绑目录名（应用安装目录 resources/defaults） */
export const DEFAULTS_DIR_NAME = 'defaults'
/** 常量配置文件名（内置 defaults/ 与工作空间 .inkmind/ 同名） */
export const CONSTANTS_FILE = 'constants.json'
/** preload→main 同步取合并后常量的引导通道（建窗前已注册；ipcChannels 配置段无法自举，固定于此） */
export const GET_CONSTANTS_CHANNEL = 'app:get-constants'
/** 常量装载前（引导最早期）日志环形缓冲容量上界：缓冲截断须早于 C() 可用，
 *  无法取自 log.bufferCapacity（装载完成前读取即引导序缺陷）；装载后路径一律走 C() */
export const BOOTSTRAP_LOG_BUFFER_CAPACITY = 500
