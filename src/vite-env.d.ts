/// <reference types="vite/client" />

// 全项目唯一的 *.vue 通配模块声明（src/renderer/env.d.ts 中的重复副本已删除）。
// vue-tsc 类型检查时 .vue 导入被解析为真实 SFC 类型，此 shim 不参与推导；
// 它仅为无法解析 .vue 的工具链（裸 tsc、vitest 等）兜底，避免 TS2307。
// 注意：本文件必须保持全局脚本语义（不得添加顶层 import/export），
// 否则 declare module '*.vue' 会退化为模块局部声明而失效。
declare module '*.vue' {
  import type { DefineComponent } from 'vue'
  // any 为 Vue 官方脚手架模板写法：通配声明无法描述具体 SFC 的真实泛型参数，
  // 此处仅需提供一个组件类型占位，实际类型由 vue-tsc 按文件精确推导
  const component: DefineComponent<{}, {}, any>
  export default component
}

// window.inkmind 全局 API 类型声明统一由 inkmind-api.d.ts 提供
