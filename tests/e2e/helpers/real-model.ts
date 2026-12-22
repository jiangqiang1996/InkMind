/**
 * 真实模型夹具播种（e2e 侧）：tests/helpers/model-preflight 的目标解析 + 工作空间播种，
 * 凭据加密走主进程真 safeStorage（与产品写入路径同算法同形态，tests/e2e/helpers/mock-credentials）。
 *
 * 目标由统一开关决定（INKMIND_TEST_MODEL_TARGET）：provider 或 mock。
 */
import { join } from 'node:path'
import { test, type Locator } from '@playwright/test'
import {
  isRateLimitErrorText,
  seedRealModelProvider,
  writeRealModelBindings,
  type RealModelTarget,
} from '../../helpers/model-preflight'
import { encryptTestSecret } from './mock-credentials'
import { expandChatProcess } from './chat-process'
import type { ElectronSession } from './electron-session'

/**
 * 播种目标模型到工作空间 `.inkmind`：模型绑定 + （provider 车道）供应商条目与加密凭据。
 * agentIds 缺省只写默认模型绑定（不覆盖逐代理绑定）。
 */
export async function seedRealModelConfig(
  session: ElectronSession,
  target: RealModelTarget,
  opts: { agentIds?: string[] } = {},
): Promise<void> {
  const agentDir = join(session.workspaceRoot, '.inkmind')
  await writeRealModelBindings(agentDir, target, opts)
  // 凭据密文在主进程生成（safeStorage 只在主进程可用）
  await seedRealModelProvider(agentDir, target, plain => encryptTestSecret(session.app, plain))
}

/** 真实模型错误提示（限流/网络/凭据类失败统一走该提示条 + 重试按钮） */
const ERROR_HINT = '.error-hint'

/**
 * 在超时窗口内等待目标产物出现，期间对真实模型回合的失败提示自动重试（有界次数）。
 *
 * 免费额度按速率上限限流，长链路用例（整篇重写、工作流、多轮子会话）跑到中途命中 429
 * 属常态而非缺陷；产品侧重试插件已先自耗一轮仍失败才把提示条交给用户，测试再补几次
 * 有界重试即可回到同一路径。
 *
 * 终态口径：
 * - 观察到的失败提示全部是限流（429 / 速率限制 / FreeUsageLimitError 等）→ 整组按「跳过」
 *   处理：环境额度问题，不是缺陷（与 tests/helpers/model-preflight.isRateLimitErrorText 同源）。
 * - 出现非限流失败（凭据失效、地址错误、协议不符），或窗口耗尽时一次失败提示都没出现
 *   （模型挂起、链路断裂）→ 抛错，不静默放行。
 *
 * @param targetLocator 目标产物定位器（如写入完成后的文件变更卡 `.file-change-item`）
 * @param scope 轮次容器（浮窗/面板），错误提示与重试按钮在其内查找
 * @param timeoutMs 目标产物的总等待窗口（含全部重试轮次，非每轮上限）
 * @param attempts 失败回合的最大重试次数（不含首次尝试）
 */
export async function waitForWithRateLimitRetry(
  targetLocator: Locator,
  scope: Locator,
  opts: { timeoutMs?: number, attempts?: number, intervalMs?: number } = {},
): Promise<void> {
  const timeoutMs = opts.timeoutMs ?? 180_000
  const attempts = opts.attempts ?? 3
  const intervalMs = opts.intervalMs ?? 1_500
  const deadline = Date.now() + timeoutMs
  const failureTexts: string[] = []
  let retried = 0
  while (Date.now() < deadline) {
    if (await targetLocator.isVisible().catch(() => false)) return
    await expandChatProcess(scope)
    const hint = scope.locator(ERROR_HINT).last()
    if (await hint.count() > 0) {
      const text = (await hint.textContent().catch(() => '')) ?? ''
      failureTexts.push(text)
      if (retried >= attempts) throw new Error(terminateTurnWait(failureTexts, `重试次数已耗尽（${retried} 次）`))
      retried += 1
      console.log(`[real-model] 回合失败提示出现，第 ${retried} 次重试：${text.slice(0, 160)}`)
      await hint.locator('.retry-btn').first().click({ timeout: 10_000 }).catch(() => undefined)
      // 等提示条离场，避免把上一轮的错误当成本轮的判定依据
      await hint.waitFor({ state: 'detached', timeout: 60_000 }).catch(() => undefined)
      continue
    }
    await scope.page().waitForTimeout(intervalMs).catch(() => undefined)
  }
  throw new Error(terminateTurnWait(failureTexts, `等待 ${timeoutMs}ms 后仍未出现目标产物：${await targetLocator.count()} 个匹配`))
}

/** 终态裁决：全程只见限流 → 跳过（`test.skip` 抛跳过信号）；其余 → 返回可抛的错误文案 */
function terminateTurnWait(failureTexts: string[], reason: string): string {
  if (failureTexts.length > 0 && failureTexts.every(isRateLimitErrorText)) {
    test.skip(true, `真实模型回合全程被限流（${failureTexts.length} 次），按环境问题跳过：${reason}｜${failureTexts[0].slice(0, 160)}`)
  }
  const detail = failureTexts.length > 0 ? `｜首个失败提示：${failureTexts[0].slice(0, 200)}` : '｜窗口内未出现任何失败提示（模型挂起或链路断裂）'
  return `真实模型回合未达成：${reason}${detail}`
}
