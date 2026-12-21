import { defineConfig } from '@playwright/test'
import { resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const __filename = fileURLToPath(import.meta.url)
const __dirname = dirname(__filename)

export default defineConfig({
  testDir: '.',
  // '**/*.spec.ts' 确保任意深度子目录中的 spec 也被收集（'*' 不跨目录分隔符）
  testMatch: '**/*.spec.ts',
  globalSetup: './global-setup.ts',
  testIgnore: ['golden/**'],
  // Electron 测试无浏览器项目名；golden 基线本地生成、不入库（见 .gitignore），
  // {platform} 让各平台各持基线（Windows 上仍解析为 -win32，与既有本地基线同名）
  snapshotDir: resolve(__dirname, 'golden'),
  snapshotPathTemplate: '{snapshotDir}/{arg}-{platform}{ext}',
  // 默认预算按「建书型作用域」给足：钩子要冷启 Electron + 经 UI 建书（收敛窗口
  // NOVEL_CREATE_TIMEOUT_MS）+ 落夹具 + 工作台首帧门控。默认值小于该口径时，用例会先于
  // 建书收敛被杀，失败信息指向通用 TimeoutError 而非真实契约（各 spec 的文件级
  // test.setTimeout 走 helpers/workspace 的 NOVEL_SETUP_TIMEOUT_MS 同款常量）。
  timeout: 300_000,
  expect: {
    timeout: 10_000,
    toHaveScreenshot: {
      maxDiffPixelRatio: 0.02,
      threshold: 0.1,
    },
  },
  // 全套件（115 个 spec，workers:1 串行）实测约 25–36 分钟；45 分钟上限兜底防止尾部套件无限挂起。
  // CI 主工作流只跑 lint / test:coverage / test:integration / build，不跑 E2E 套件；此项用于本地或
  // 专用环境设置 CI=1 跑全套件时收口。
  globalTimeout: process.env.CI ? 45 * 60_000 : 0,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 2 : 0,
  fullyParallel: false,
  workers: 1,
  outputDir: 'test-results',
  preserveOutput: 'failures-only',
  reporter: [
    ['list'],
    ['html', { outputFolder: 'reports', open: 'never' }]
  ],
  use: {
    screenshot: 'only-on-failure',
    trace: 'retain-on-failure',
    video: 'retain-on-failure'
  }
})
