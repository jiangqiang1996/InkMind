// e2e 加密凭据播种（mock 供应商 API Key）：产品 SafeStorageHelper.decrypt 已 fail-closed 拒绝
// 任何含 ':' 的值（历史明文 `plain:` 前缀一并拒绝），因此 e2e 种子必须落真实 safeStorage 密文，
// 否则会话装配判定「供应商 API Key 未配置」、模型链路整体不通（表现为对话轮次 error-hint）。
//
// 加密在 Electron 主进程内完成（safeStorage 只在主进程可用）：app.evaluate 进主进程调
// safeStorage.encryptString，产物与产品写入路径同算法同形态（base64 密文）。
// 平台不支持加密时 fail-closed 抛错——静默回落明文等于把已关闭的明文通道重新打开。
import type { ElectronApplication } from '@playwright/test'

/** 测试凭据明文（各 spec 的 mock Key，非真实凭据，无安全价值） */
export const MOCK_API_KEY = 'sk-mock'

/** 在主进程用 safeStorage 加密一段测试凭据，返回可直接写入 local/auth.json 的 base64 密文 */
export async function encryptTestSecret(app: ElectronApplication, plain: string): Promise<string> {
  return app.evaluate(({ safeStorage }, value) => {
    if (!safeStorage.isEncryptionAvailable()) {
      throw new Error('safeStorage 加密不可用：无法为 e2e 播种加密凭据（禁止回落明文）')
    }
    return safeStorage.encryptString(value).toString('base64')
  }, plain)
}

/**
 * 播种 mock 供应商凭据：返回 { providerId: 密文 } 映射，供 spec 写 local/auth.json。
 * 用法：const auth = await mockAuthMap(session.app, 'mock') 后写 JSON.stringify(auth)
 */
export async function mockAuthMap(
  app: ElectronApplication,
  providerIds: string | string[],
  plain: string = MOCK_API_KEY,
): Promise<Record<string, string>> {
  const cipher = await encryptTestSecret(app, plain)
  const ids = typeof providerIds === 'string' ? [providerIds] : providerIds
  return Object.fromEntries(ids.map(id => [id, cipher]))
}
