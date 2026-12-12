// 覆盖率运行前置：清空采样目录（仅 INKMIND_ADMIN_COVERAGE=1）。
// 放 globalSetup 而非 spec beforeAll：测试超时会导致 worker 重启，
// beforeAll 重跑会清掉同一次运行已落盘的采样。
import { mkdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { projectRoot } from './helpers/electron-session'

export default async function globalSetup(): Promise<void> {
  if (process.env.INKMIND_ADMIN_COVERAGE !== '1') return
  // 仓库根经 helpers/electron-session 的 projectRoot 推导（与 spec 侧同源），不再本文件自行上溯
  const dir = join(projectRoot, 'coverage', 'admin-e2e')
  await rm(dir, { recursive: true, force: true })
  await mkdir(dir, { recursive: true })
}
