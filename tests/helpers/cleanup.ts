/**
 * 测试共享工具：带重试的临时目录清理。
 *
 * Windows 上文件句柄未释放时 `fs.rm` 会抛 EBUSY/ENOTEMPTY/EPERM；
 * 项目约定（参考 tests/integration/pipeline-auto.spec.ts 的 afterEach）
 * 要求退避重试若干次，仍失败才抛出。
 */
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'

// 路径安全守卫：清理目标必须是系统临时目录之下的路径。
// 防御调用方在 setup 部分失败时以空串/相对路径（dirname('') === '.'）误触，
// 递归删除进程 cwd（工作区毁灭级后果）；仓内全部调用方均传 mkdtemp(tmpdir()+...) 产物。
// Windows 上大小写与分隔符形态可能漂移，统一归一为小写 POSIX 形态后比较
function assertSafeCleanupTarget(target: string): void {
  const tmpRoot = resolve(tmpdir()).replace(/\\/g, '/').toLowerCase()
  const resolved = resolve(target).replace(/\\/g, '/').toLowerCase()
  if (!target.trim() || resolved === tmpRoot || !resolved.startsWith(tmpRoot + '/')) {
    throw new Error(`rmWithRetry 拒绝清理临时目录之外的路径: "${target}"`)
  }
}

export async function rmWithRetry(target: string, attempts = 5): Promise<void> {
  // attempts <= 0 时循环体不会执行、静默不清理；入口夹到至少 1 次。
  // NaN 须单独兜底（Math.max(1, NaN) === NaN，循环条件恒假 → 同样静默不清理）
  assertSafeCleanupTarget(target)
  const maxAttempts = Number.isFinite(attempts) ? Math.max(1, Math.trunc(attempts)) : 1
  for (let i = 0; i < maxAttempts; i++) {
    try {
      await rm(target, { recursive: true, force: true })
      return
    } catch (e: unknown) {
      // 捕获值可能为 null/字符串等非 Error 形态，安全取 code，避免 TypeError 掩盖原始错误
      const code = (e as { code?: string } | null)?.code
      if ((code === 'EBUSY' || code === 'ENOTEMPTY' || code === 'EPERM') && i < maxAttempts - 1) {
        // 解构出的 resolver 改名：避免遮蔽模块顶部的 path.resolve（同名不同义易引隐性缺陷）
        const { promise, resolve: settle } = Promise.withResolvers<void>()
        setTimeout(settle, 200 * (i + 1))
        await promise
        continue
      }
      throw e
    }
  }
}
