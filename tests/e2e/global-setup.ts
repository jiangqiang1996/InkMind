// 覆盖率运行前置：运行前清空 INKMIND_COVERAGE_DIR 指定的采样目录，避免上次运行的陈旧 V8 采样混入合并报告。
import { mkdir, rm } from 'node:fs/promises'
import { resolve } from 'node:path'
import { projectRoot } from './helpers/electron-session'

export default async function globalSetup(): Promise<void> {
  const coverageDir = process.env.INKMIND_COVERAGE_DIR
  if (!coverageDir) return
  // 相对路径按仓库根解析（与 e2e-coverage.mjs / c8 report 的输出目录同一基准）
  const dir = resolve(projectRoot, coverageDir)
  await rm(dir, { recursive: true, force: true })
  await mkdir(dir, { recursive: true })
}
