import { defineConfig } from 'vitest/config'
import vue from '@vitejs/plugin-vue'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/** 配置目录（ESM 下无 __dirname；vite 8 的 native configLoader 也不再注入它） */
const CONFIG_DIR = dirname(fileURLToPath(import.meta.url))

export default defineConfig({
  // .vue SFC 组件级单测（如 ContextUsage 渲染契约）需要 SFC 编译：与 electron-vite 构建同一插件
  plugins: [vue()],
  test: {
    environment: 'node',
    include: ['tests/unit/**/*.spec.ts'],
    // 常量持有者填充（C() 消费前提）：以出厂 defaults/constants.json 填充，先于每个测试文件
    setupFiles: ['tests/setup/app-constants.ts'],
    // 真实 FS / git 写入类用例在满载 worker 下偶发超默认 5s 上限：全局放宽测试超时防误报
    testTimeout: 30_000,
    // 真实 FS 种子类 beforeEach 在满载下会超过默认 10s（与集成配置同口径）
    hookTimeout: 60_000,
    coverage: {
      provider: 'v8',
      reporter: ['text', 'lcov', 'json-summary', 'json'],
      reportOnFailure: true,
      include: [
        'src/main/**/*.ts',
        'src/shared/**/*.ts',
        'src/renderer/**/*.ts'
      ],
      exclude: [
        'src/main/index.ts',
        'src/shared/types/index.ts',
        'src/shared/types/workflow.ts',
        'src/shared/types/skills.ts',
        'src/shared/types/status.ts',
        'src/shared/types/plan-features.ts',
        'src/shared/types/rename.ts',
        'src/shared/types/usage.ts',
        'src/shared/types/writing.ts',
        'src/shared/types/global-assistant.ts',
        'src/shared/types/image.ts',
        'src/shared/types/search.ts',
        'src/shared/types/transfer.ts',
        'src/shared/types/version.ts',
        'src/shared/app-constants.ts',
        'src/shared/catalog-types.ts',
        'src/main/window-manager.ts',
        'src/renderer/components.d.ts',
        'src/renderer/auto-imports.d.ts',
        'src/vite-env.d.ts',
        'src/renderer/main.ts',
        // 截图贴图的两个轻量入口：纯 bootstrap（挂载 + 错误转发），单测不加载渲染进程
        'src/renderer/snip/main.ts',
        'src/renderer/pin/main.ts',
        'src/renderer/router/index.ts',
        'src/renderer/styles/naive-theme.ts',
        // 静态文案表（Record<SaveState, string> 字面量，0 函数、1 行可执行）：消费方全在 .vue
        // 组件内（不进 unit 覆盖率口径），断言「键集 == SaveState 联合」是编译期不变量的运行时重述
        'src/renderer/utils/save-state.ts',
        'src/preload/index.ts'
      ]
    }
  },
  resolve: {
    alias: {
      '@': resolve(CONFIG_DIR, 'src'),
      '@main': resolve(CONFIG_DIR, 'src/main'),
      '@renderer': resolve(CONFIG_DIR, 'src/renderer'),
      '@shared': resolve(CONFIG_DIR, 'src/shared'),
    }
  }
})