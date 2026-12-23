// 覆盖率运行前置：运行前清空 INKMIND_COVERAGE_DIR 指定的采样目录，避免上次运行的陈旧 V8 采样混入合并报告。
import { mkdir, rm } from 'node:fs/promises'
import { isAbsolute, relative, resolve } from 'node:path'
import { projectRoot } from './helpers/electron-session'

export default async function globalSetup(): Promise<void> {
  const coverageDir = process.env.INKMIND_COVERAGE_DIR
  if (!coverageDir) return
  // 相对路径按仓库根解析（与 e2e-coverage.mjs / c8 report 的输出目录同一基准）
  const dir = resolve(projectRoot, coverageDir)
  // 绝对路径会忽略 projectRoot：只允许删除仓库内的子目录（且不得是仓库根本身），
  // 否则一个无关的环境变量值就会递归删掉任意目录
  const rel = relative(resolve(projectRoot), dir)
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error(`INKMIND_COVERAGE_DIR 必须是仓库内的子目录：${coverageDir}`)
  }
  await rm(dir, { recursive: true, force: true })
  await mkdir(dir, { recursive: true })
}
