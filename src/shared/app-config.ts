// 应用常量运行时持有者（全仓唯一常量读取入口）。
// 取值来源：defaults/constants.json（内置真源）← .inkmind/constants.json（工作空间覆盖，深合并）。
// 填充时机：
// - 主进程：config.ts 在应用引导最早期（任何消费前）读取合并并 setAppConstants；
// - 渲染层：首次 C() 调用时从 preload 同步注入的 window.inkmindConstants 自动填充；
// - 测试：setup 文件以出厂文件填充（或按需注入定制值）。
// 消费规则：
// - 禁止在模块顶层（import 期）调用 C()——填充发生在引导期，顶层消费会拿到未初始化异常；
//   模块级派生值（Set/RegExp 等）一律改为惰性缓存函数。
// - 代码中禁止再定义业务常量取值；类型（interface/union）仍留在代码。
import type { AppConstants, RegexSpec } from './app-constants.js'
import { replacePlaceholder } from './text-template.js'

let current: AppConstants | null = null


/** 引导期填充/整体替换常量表（主进程合并载入、渲染层 preload 注入、测试 setup 共用） */
export function setAppConstants(constants: AppConstants): void {
  current = constants
}

/** 常量唯一读取入口；未初始化即抛（引导缺陷必须显式暴露，禁止静默回退字面量） */
export function C(): AppConstants {
  if (current) return current
  // 渲染层自动填充：preload 在任何渲染代码执行前已同步注入的常量快照。
  const g: unknown = globalThis
  let injected: AppConstants | undefined
  if (typeof g === 'object' && g !== null && 'window' in g) {
    const win: unknown = g.window
    if (typeof win === 'object' && win !== null && 'inkmindConstants' in win) {
      const candidate: unknown = win.inkmindConstants
      // 形态守卫：半截注入（桥接只塞了空对象/非对象）不得缓存——否则 C() 不再 loud fail，
      // 全应用在远离引导点的位置以零散 TypeError 崩溃（空对象命中后必无 ipcChannels，
      // 以首个必读键缺席裁决「半截注入」）
      if (typeof candidate === 'object' && candidate !== null
        && 'ipcChannels' in candidate) injected = candidate as AppConstants
    }
  }
  if (injected) {
    current = injected
    return current
  }
  throw new Error('应用常量未初始化（引导顺序缺陷：C() 在常量装载前被调用）')
}

/** 常量是否已装载（引导自检/测试断言用） */
export function isAppConstantsLoaded(): boolean {
  return current !== null
}

const regexCache = new WeakMap<RegexSpec, RegExp>()

/** 配置正则唯一编译入口（WeakMap 按快照对象缓存；快照替换后旧编译结果随键失效）。
 *  g/y 旗标带 lastIndex 可变状态：共享实例会跨模块互相污染（调用方被迫手工归零的隐式契约），
 *  每次返回全新 RegExp；无状态旗标才走缓存 */
export function compiledRegex(spec: RegexSpec): RegExp {
  const flags = spec.flags ?? ''
  if (flags.includes('g') || flags.includes('y')) return new RegExp(spec.pattern, flags)
  let compiled = regexCache.get(spec)
  if (!compiled) {
    compiled = new RegExp(spec.pattern, flags)
    regexCache.set(spec, compiled)
  }
  return compiled
}

/** 窗口标题前缀（模板 {name} 占位替换为应用名，替换单源 replacePlaceholder） */
export function appTitlePrefix(): string {
  return replacePlaceholder(C().app.titlePrefixTemplate, '{name}', C().app.name)
}
