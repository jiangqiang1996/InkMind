import { defineConfig } from '@playwright/test'
import baseConfig from './playwright.config'

/**
 * 验收配置：每个操作截图存档。
 * trace 'on' + screenshots/snapshots 让 Playwright 在每个 action 前后捕获截图与 DOM 快照，
 * `npx playwright show-trace <trace.zip>` 可逐操作回放验收；screenshot 'on' 另存每个用例终态截图。
 * 用法：npm run test:e2e:acceptance（产物在 tests/e2e/test-results/）。
 */
export default defineConfig({
  ...baseConfig,
  preserveOutput: 'always',
  use: {
    ...baseConfig.use,
    screenshot: 'on',
    video: 'off',
    trace: {
      mode: 'on',
      screenshots: true,
      snapshots: true,
      sources: false,
    },
  },
})
