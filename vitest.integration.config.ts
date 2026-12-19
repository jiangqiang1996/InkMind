import { defineConfig } from 'vitest/config'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/** 配置目录（ESM 下无 __dirname；vite 8 的 native configLoader 也不再注入它） */
const CONFIG_DIR = dirname(fileURLToPath(import.meta.url))

// 集成测试层：主进程模块在真实文件系统（临时目录）上的协作行为。
// 仅外部边界（electron / pi-agent SDK / 网络）使用 mock，其余全部真实实现。
export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/integration/**/*.spec.ts'],
    // 常量持有者填充（C() 消费前提）：以出厂 defaults/constants.json 填充，先于每个测试文件
    setupFiles: ['tests/setup/app-constants.ts'],
    // 真实 FS / git / 版本仓库写入在满载 worker 下偶发超默认 5s 上限：全局放宽测试超时防误报
    testTimeout: 30_000,
    // 满 worker 并发下磁盘 / 模块冷加载可能超过默认 10s，hook 与测试同样放宽
    hookTimeout: 60_000,
    coverage: {
      provider: 'v8',
      reporter: ['text', 'lcov', 'json-summary'],
      reportOnFailure: true,
      reportsDirectory: 'coverage/integration',
      include: ['src/main/**/*.ts', 'src/shared/**/*.ts'],
      exclude: [
        'src/main/index.ts',
        'src/main/window-manager.ts',
        'src/shared/types/index.ts',
        'src/shared/types/pipeline.ts',
        'src/shared/types/skills.ts',
        'src/shared/types/status.ts',
        'src/shared/types/writing.ts',
        'src/shared/types/global-assistant.ts',
        'src/shared/types/image.ts',
        'src/shared/types/search.ts',
        'src/shared/types/transfer.ts',
        'src/shared/types/version.ts',
        'src/shared/types/plan-features.ts',
        'src/shared/types/rename.ts',
        'src/shared/types/usage.ts',
        'src/shared/app-constants.ts',
        'src/shared/catalog-types.ts',
      ],
    },
  },
  resolve: {
    alias: {
      '@': resolve(CONFIG_DIR, 'src'),
      '@main': resolve(CONFIG_DIR, 'src/main'),
      '@renderer': resolve(CONFIG_DIR, 'src/renderer'),
      '@shared': resolve(CONFIG_DIR, 'src/shared'),
    },
  },
})
