/**
 * 官方目录路由集成：真实 dsh 桥（dsh-llm-pi-ai + pi-ai 目录）+ 真实文件系统。
 *
 * 与单测的区别：单测里 dsh SDK 全 mock，只钉装配口径；本文件引导真实 Cordis 插件树，
 * 验证「最小 profile」确实被 dsh 桥接受并复用目录 provider——目录端点/协议/模型清单
 * 无需网络即可列出（目录路由由内置目录直接回答），云凭据链目录（Key 可留空）同样可挂载；
 * 目录附加环境值经凭据缝按环境名解析（Cloudflare 账户 ID 的真实链路）。
 * 仅 electron/safeStorage 外部边界桩，其余全真实模块；不发起任何网络请求。
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { rmWithRetry } from '../helpers/cleanup'
import { identityCipher } from '../helpers/model-preflight'

const { fakeUserData } = vi.hoisted(() => ({ fakeUserData: { path: '' } }))
vi.mock('electron', () => ({
  app: { getPath: vi.fn(() => fakeUserData.path) },
  safeStorage: {
    isEncryptionAvailable: vi.fn(() => true),
    encryptString: vi.fn((value: string) => Buffer.from(value, 'utf-8')),
    decryptString: vi.fn((buffer: Buffer) => buffer.toString('utf-8')),
  },
}))

const mockRoot = vi.hoisted(() => ({ current: '' }))
vi.mock('../../src/main/fs/workspace-init', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/fs/workspace-init')>()
  return { ...actual, getWorkspaceRoot: vi.fn(async () => mockRoot.current || null) }
})

import { getDshRuntime, credentialRefFor } from '../../src/main/agent/dsh-runtime.js'
import { credentialRef } from '@deepseek-ai/dsh-credentials'

let root = ''
let agentDir = ''

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'inkmind-catalog-'))
  mockRoot.current = root
  fakeUserData.path = await mkdtemp(join(tmpdir(), 'inkmind-catalog-ud-'))
  agentDir = join(root, '.inkmind')
  await mkdir(join(agentDir, 'agents'), { recursive: true })
  await mkdir(join(agentDir, 'skills'), { recursive: true })
  await mkdir(join(agentDir, 'local'), { recursive: true })
  // 目录条目三态：Key 必填（openrouter）/ Key 可留空（amazon-bedrock）/ 附加环境值（cloudflare-workers-ai）
  await writeFile(join(agentDir, 'models.json'), JSON.stringify({
    providers: [
      { id: 'openrouter', name: 'OpenRouter', catalog: true },
      { id: 'amazon-bedrock', name: 'Amazon Bedrock', catalog: true },
      { id: 'cloudflare-workers-ai', name: 'Cloudflare Workers AI', catalog: true, env: { CLOUDFLARE_ACCOUNT_ID: 'acct-123' } },
    ],
  }), 'utf-8')
  await writeFile(join(agentDir, 'local', 'auth.json'), JSON.stringify({
    openrouter: identityCipher('sk-or-integration'),
  }), 'utf-8')
})

afterAll(async () => {
  if (root) await rmWithRetry(root)
  if (fakeUserData.path) await rmWithRetry(fakeUserData.path)
})

describe('官方目录路由（真实 dsh 桥）', () => {
  it('最小 profile 挂载成功：目录模型可列出、能力可解析、环境值经凭据缝解析', async () => {
    const runtime = await getDshRuntime(agentDir)
    try {
      // Key 必填目录：目录 provider 复用后目录模型直接可用（无网络）
      const openrouter = await runtime.core.llm.listModels('openrouter')
      expect(openrouter.length).toBeGreaterThan(100)
      const first = openrouter[0]
      const info = await runtime.core.llm.resolveModelInfo('openrouter', first.id)
      expect(info.context?.contextWindow ?? 0).toBeGreaterThan(0)

      // Key 可留空目录（云凭据链）：无 apiKeyEnv 同样完成挂载并列出目录模型
      const bedrock = await runtime.core.llm.listModels('amazon-bedrock')
      expect(bedrock.length).toBeGreaterThan(0)

      // 目录附加环境值：非密钥、经 credentialRefFor(envName) 登记，dsh 桥 ambient 发现按名解析
      await expect(runtime.ctx.credentials.resolve(credentialRef(credentialRefFor('CLOUDFLARE_ACCOUNT_ID'))))
        .resolves.toEqual({ value: 'acct-123', source: 'inkmind-catalog-env' })
      // Key 引用同缝解析（local/auth.json 真文件 + identity 密文桩往返）
      await expect(runtime.ctx.credentials.resolve(credentialRef(credentialRefFor('openrouter'))))
        .resolves.toEqual({ value: 'sk-or-integration', source: 'inkmind-auth' })
    } finally {
      await runtime.dispose()
    }
  }, 120_000)
})
