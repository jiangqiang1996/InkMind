/**
 * 集成测试：**自定义供应商**（env 注入的 OpenAI 兼容网关）的两条产品链路。
 *
 * ① 发现链路（settings:model:discover，真实 IPC + 真实网关）：
 *    设置页「获取模型」弹窗走的就是这条链路。网关按线协议族分目录时
 *    （对话端点在族目录内、模型清单挂在族根），只探 {API 根}/models 会 404——
 *    用户看到弹窗报错，而模型其实完全可用。本组断言：真实网关上清单端点候选
 *    按序探测并取回清单，且清单含 env 指定的模型。
 * ② 对话链路（产品同款 dsh 会话）：同一供应商在产品运行时真能出一段文本。
 *
 * 配置来源：**仅环境变量**（tests/real-model.env 经 scripts/test/real-model-lane.mjs 注入
 * INKMIND_TEST_CUSTOM_*；读取口为 tests/helpers/model-preflight.ts 的 readEnvProviderProfile）。
 * 用例代码零硬编码模型配置（地址、凭据、模型名一律来自 env）。
 * 未注入即整组跳过（环境不可用，不是缺陷）；注入但上游不可服务时同样整组跳过并给出原因。
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { rmWithRetry } from '../helpers/cleanup'
import {
  identityCipher,
  probeEnvProviderProfile,
  providerProfileTarget,
  readEnvProviderProfile,
  seedTestModel,
} from '../helpers/model-preflight'
import { registerSettingsIpc } from '../../src/main/ipc/settings.js'
import { writeAppConfig } from '../../src/main/fs/workspace-init.js'
import { serializeAgentPresets } from '../../src/main/fs/agent-presets-format.js'
import { C } from '../../src/shared/app-config.js'
import { INKMIND_DIR } from '../../src/shared/protocol.js'
import type { WindowManager } from '../../src/main/window-manager.js'

const { fakeUserData } = vi.hoisted(() => ({ fakeUserData: { path: '' } }))
const handlers = vi.hoisted(() => new Map<string, (...args: unknown[]) => unknown>())

vi.mock('electron', () => ({
  ipcMain: {
    handle: vi.fn((channel: string, handler: (...args: unknown[]) => unknown) => {
      handlers.set(channel, handler)
    }),
  },
  app: { getPath: vi.fn(() => fakeUserData.path), getVersion: vi.fn(() => '0.1.0'), isPackaged: false },
  // safeStorage 桩：node 环境无 DPAPI，桩实现与产品同形（明文 → base64 往返）
  safeStorage: {
    isEncryptionAvailable: vi.fn(() => true),
    encryptString: vi.fn((value: string) => Buffer.from(value, 'utf-8')),
    decryptString: vi.fn((buffer: Buffer) => Buffer.from(buffer).toString('utf-8')),
  },
  // 仅满足模块导入；本组不触发通知与文件选择
  Notification: class { show = vi.fn() },
  dialog: { showOpenDialog: vi.fn().mockResolvedValue({ canceled: true, filePaths: [] }) },
}))

const mockWindowManager = {
  getNovelCwd: vi.fn(() => workspaceRoot),
  getNovelCwdByEvent: vi.fn(() => workspaceRoot),
  getNovelIdByWebContents: vi.fn(() => 'ws-novel'),
  isKnownRenderer: vi.fn(() => true),
  closeNovelWindow: vi.fn(),
  getListWebContents: vi.fn(() => null),
  broadcastRendererConfigChanged: vi.fn(),
} as unknown as WindowManager

/** 供应商档位（env 注入；缺失即整组跳过） */
const profile = readEnvProviderProfile('INKMIND_TEST_CUSTOM_')
/** 对话链路用的固定供应商 id（播种条目与绑定串的稳定标识） */
const PROVIDER_ID = 'custom-provider-test'

let workspaceRoot = ''
let agentDir = ''
/** 上游可服务结论（环境类失败即整组跳过；可服务但产品链路失败属缺陷，必须判失败） */
let serviceable = false
let serviceReason = ''

function handler(channel: string): (...args: unknown[]) => unknown {
  const fn = handlers.get(channel)
  if (!fn) throw new Error(`handler missing: ${channel}`)
  return fn
}

beforeAll(async () => {
  if (!profile) return
  fakeUserData.path = await mkdtemp(join(tmpdir(), 'inkmind-custom-provider-user-'))
  workspaceRoot = await mkdtemp(join(tmpdir(), 'inkmind-custom-provider-ws-'))
  agentDir = join(workspaceRoot, INKMIND_DIR)
  await mkdir(join(agentDir, 'local'), { recursive: true })
  await writeAppConfig({ workspaceRoot, novels: [], uiPreferences: {} })
  registerSettingsIpc(mockWindowManager)

  // 代理配置：空人设（本组只关心模型链路，不引入出厂人设噪声）
  await writeFile(join(agentDir, C().paths.agentPresetsFile), serializeAgentPresets({ base: '', agents: {} }), 'utf-8')

  // 可服务判定（对话面最小冒烟）：环境类失败整组跳过，不判失败
  const probe = await probeEnvProviderProfile(profile)
  serviceable = probe.ready
  serviceReason = probe.reason
}, 180_000)

afterAll(async () => {
  if (workspaceRoot) await rmWithRetry(workspaceRoot)
  if (fakeUserData.path) await rmWithRetry(fakeUserData.path)
}, 120_000)

describe('自定义供应商：发现链路（设置页「获取模型」弹窗的真实通路）', () => {
  it('按端点候选取回真实清单，且清单含 env 指定的模型', { timeout: 120_000 }, async (ctx) => {
    if (!profile) {
      ctx.skip('自定义供应商档位未注入（INKMIND_TEST_CUSTOM_* 缺失，见 tests/real-model.env）')
      return
    }
    if (!serviceable) {
      ctx.skip(`上游不可服务，整组跳过：${serviceReason}`)
      return
    }
    // 走产品真实写入口建供应商（Key 经 safeStorage 加密落盘，发现链路再解密取用）
    const saved = await handler(C().ipcChannels.SETTINGS_PROVIDER_SAVE)({}, {
      name: '自定义供应商（真实模型测试）',
      apiKey: profile.apiKey,
      baseUrl: profile.baseUrl,
      api: profile.api,
      headers: profile.headers,
    }) as { success: boolean, id: string }
    expect(saved.success).toBe(true)
    expect(saved.id).toBeTruthy()

    const discovered = await handler(C().ipcChannels.SETTINGS_MODEL_DISCOVER)({}, { providerId: saved.id }) as {
      models: Array<{ id: string, providerId: string }>
    }
    const ids = discovered.models.map(model => model.id)
    expect(ids.length).toBeGreaterThan(0)
    // 清单必须含 env 里指定的模型（模型名只来自 env，用例不硬编码）
    expect(ids).toContain(`${saved.id}:${profile.modelId}`)
    expect(discovered.models.every(model => model.providerId === saved.id)).toBe(true)
  })
})

describe('自定义供应商：模型 ID 含冒号的完整产品链路（真机报障形态）', () => {
  /** 本次发现的、模型段内含冒号的完整引用（来自真实网关清单，不硬编码） */
  let colonRef: string | null = null
  let providerId = ''

  it('发现 → 落盘 → 清单读回：含冒号的模型 ID 全链路贯通', { timeout: 120_000 }, async (ctx) => {
    if (!profile) {
      ctx.skip('自定义供应商档位未注入（INKMIND_TEST_CUSTOM_* 缺失，见 tests/real-model.env）')
      return
    }
    if (!serviceable) {
      ctx.skip(`上游不可服务，整组跳过：${serviceReason}`)
      return
    }
    // 产品真实写入口建供应商（与设置页「添加供应商」同一入口）
    const saved = await handler(C().ipcChannels.SETTINGS_PROVIDER_SAVE)({}, {
      name: '冒号模型链路探针',
      apiKey: profile.apiKey,
      baseUrl: profile.baseUrl,
      api: profile.api,
      headers: profile.headers,
    }) as { success: boolean, id: string }
    expect(saved.success).toBe(true)
    providerId = saved.id

    // 产品真实发现链路（设置页「获取模型」弹窗同一条）
    const discovered = await handler(C().ipcChannels.SETTINGS_MODEL_DISCOVER)({}, { providerId }) as {
      models: Array<{ id: string, providerId: string, label: string }>
    }
    expect(discovered.models.length).toBeGreaterThan(0)
    // 只挑「模型段内自带冒号」的条目——这正是曾被 normalizeModelId 一律拒绝的形态。
    // 网关没有这种模型时跳过（不是缺陷），有则必须能保存。
    const colonModel = discovered.models.find(model => model.id.slice(providerId.length + 1).includes(':'))
    if (!colonModel) {
      ctx.skip('当前网关清单不含「模型段内含冒号」的模型，本组不适用')
      return
    }
    colonRef = colonModel.id

    // 产品真实保存链路（获取模型弹窗勾选保存走的就是这一入口）：曾被判「请输入模型 ID」
    const saveResult = await handler(C().ipcChannels.SETTINGS_MODEL_SAVE)({}, {
      providerId,
      models: [{ id: colonModel.id, label: colonModel.label }],
    }) as { success: boolean }
    expect(saveResult.success).toBe(true)

    // 清单读回：完整引用原样可见，且模型段内的冒号未被截断
    const listed = await handler(C().ipcChannels.SETTINGS_MODEL_LIST)({}, {}) as {
      models: Array<{ id: string, providerId: string }>
    }
    const readBack = listed.models.find(model => model.id === colonRef)
    expect(readBack, `清单必须含 ${colonRef}`).toBeDefined()
    expect(readBack!.providerId).toBe(providerId)
    expect(readBack!.id.slice(providerId.length + 1)).toBe(colonModel.id.slice(providerId.length + 1))
  })

  it('同一含冒号引用真正发起对话并拿到非空回复（引用切分不歧义）', { timeout: 240_000 }, async (ctx) => {
    if (!colonRef) {
      ctx.skip('前置用例未取得含冒号的模型引用（档位缺失/网关无此类模型），本组不适用')
      return
    }
    // 绑定到该含冒号模型：按首个冒号切分 provider/model，模型段内的冒号必须原样发给上游
    await seedTestModel(agentDir, providerProfileTarget(
      { ...profile!, modelId: colonRef.slice(providerId.length + 1) },
      providerId,
    ), identityCipher)

    const { createDshSession } = await import('../../src/main/agent/dsh-runtime.js')
    const session = await createDshSession({
      agentDir,
      cwd: workspaceRoot,
      toolsHidden: true,
      feature: 'chat',
    })
    try {
      const outcome = await session.prompt('只回答两个字：可用')
      expect(outcome.interrupted).toBe(false)
      expect(outcome.text.trim()).not.toBe('')
    } finally {
      await session.dispose()
    }
  })
})

describe('自定义供应商：对话链路（产品同款 dsh 会话）', () => {
  it('真实会话拿到非空回复（模型在产品链路里确实可用）', { timeout: 240_000 }, async (ctx) => {
    if (!profile) {
      ctx.skip('自定义供应商档位未注入（INKMIND_TEST_CUSTOM_* 缺失，见 tests/real-model.env）')
      return
    }
    if (!serviceable) {
      ctx.skip(`上游不可服务，整组跳过：${serviceReason}`)
      return
    }
    // 播种：供应商条目 + 凭据 + 默认模型绑定（地址/凭据/模型名全来自 env）
    const target = providerProfileTarget(profile, PROVIDER_ID)
    await seedTestModel(agentDir, target, identityCipher)

    const { createDshSession } = await import('../../src/main/agent/dsh-runtime.js')
    const session = await createDshSession({
      agentDir,
      cwd: workspaceRoot,
      toolsHidden: true,
      feature: 'chat',
    })
    try {
      const outcome = await session.prompt('只回答两个字：可用')
      expect(outcome.interrupted).toBe(false)
      expect(outcome.text.trim()).not.toBe('')
    } finally {
      await session.dispose()
    }
  })
})
