/**
 * 思考变体链路集成测试（设置 IPC 真实 handler → 真实临时 fs）。
 *
 * 链路：MODEL_SAVE 为自建模型声明变体集合（档位 → 发出常量）→ MODEL_LIST 原样下发能力表 →
 * BINDING_SAVE 选具体变体（thinkingLevel）落 model-bindings.json → BINDING_GET 回读一致 →
 * 非法档位拒绝。能力（有哪些变体）与选择（用哪个变体）是两个字段，互不污染。
 * 只 mock electron / dsh-runtime 目录 / safeStorage，其余全真实模块。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtemp, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { rmWithRetry } from '../helpers/cleanup.js'

// handler 返回类型不统一（各 IPC 结构不同），测试中按需断言，故保留 any
const handlers = vi.hoisted(() => new Map<string, (...args: any[]) => any>())
const workspaceRoot = vi.hoisted(() => ({ dir: '' }))

vi.mock('electron', () => ({
  ipcMain: { handle: vi.fn((channel: string, handler: (...args: any[]) => unknown) => { handlers.set(channel, handler) }) },
  app: { getVersion: vi.fn(() => '0.0.0-test'), getPath: vi.fn(() => '/mock') },
  BrowserWindow: { getAllWindows: vi.fn(() => []), getFocusedWindow: vi.fn(() => null) },
  dialog: { showSaveDialog: vi.fn(), showOpenDialog: vi.fn(), showMessageBox: vi.fn() },
}))
vi.mock('../../src/main/fs/workspace-init.js', () => ({
  getWorkspaceRoot: vi.fn(async () => workspaceRoot.dir),
  readAppConfig: vi.fn(),
  readAppConfigStrict: vi.fn(),
  migrateWorkspace: vi.fn(),
  getAppConfigDir: vi.fn(),
}))
vi.mock('../../src/main/safe-storage.js', () => ({
  SafeStorageHelper: { isAvailable: () => true, encrypt: (v: string) => v, decrypt: (v: string) => v },
}))
vi.mock('../../src/main/agent/dsh-runtime.js', () => ({
  reloadWebTools: vi.fn(async () => undefined),
}))

import { registerSettingsIpc } from '../../src/main/ipc/settings.js'
import { C } from '../../src/shared/app-config.js'

const mockWindowManager = { broadcastRendererConfigChanged: vi.fn() } as never

function handler(channel: string) {
  const h = handlers.get(channel)
  if (!h) throw new Error(`missing handler ${channel}`)
  return h
}

let dir = ''
let CH: ReturnType<typeof C>['ipcChannels']

/** 声明一个自建供应商 + 模型（变体集合由调用方给出；能力声明是模型条目的唯一来源） */
async function saveModel(reasoningEfforts: Record<string, string | null> | undefined) {
  return handler(CH.SETTINGS_MODEL_SAVE)({}, {
    providerId: 'go',
    models: [{ id: 'm1', name: 'M1', ...(reasoningEfforts === undefined ? {} : { reasoningEfforts }) }],
    replace: true,
  })
}

async function listModels(): Promise<Array<Record<string, unknown>>> {
  const result = await handler(CH.SETTINGS_MODEL_LIST)() as { models: Array<Record<string, unknown>> }
  return result.models.filter(model => model.providerId === 'go')
}

async function saveBinding(thinkingLevel?: string) {
  return handler(CH.SETTINGS_BINDING_SAVE)({}, {
    defaultModelId: 'go:m1',
    bindings: [{ agentId: 'novel-general', modelId: 'go:m1', ...(thinkingLevel === undefined ? {} : { thinkingLevel }) }],
  })
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'inkmind-thinking-variants-'))
  workspaceRoot.dir = dir
  registerSettingsIpc(mockWindowManager)
  CH = C().ipcChannels
  // 供应商条目先行（MODEL_SAVE 要求供应商存在）
  await handler(CH.SETTINGS_PROVIDER_SAVE)({}, {
    name: '自定义端点', baseUrl: 'https://example.com/v1', api: 'openai-completions', apiKey: 'sk-test',
  })
  // 该供应商 id 为随机生成：改为直接写 models.json 更可控
  const modelsPath = join(dir, '.inkmind', 'models.json')
  const parsed = JSON.parse(await readFile(modelsPath, 'utf-8')) as { providers: Array<{ id: string }> }
  const created = parsed.providers[0]
  parsed.providers[0] = { ...created, id: 'go' }
  const { writeFile } = await import('node:fs/promises')
  await writeFile(modelsPath, JSON.stringify(parsed), 'utf-8')
  await handler(CH.SETTINGS_PROVIDER_DELETE)({}, { id: created.id, deleteFiles: false }).catch(() => undefined)
})

afterEach(async () => {
  await rmWithRetry(dir)
})

describe('思考变体声明与选择链路', () => {
  it('声明变体（含自定义常量）→ MODEL_LIST 原样下发能力表', async () => {
    await saveModel({ off: null, low: 'low', high: 'ultra' })
    const models = await listModels()
    expect(models[0]).toMatchObject({ id: 'go:m1', reasoningEfforts: { off: null, low: 'low', high: 'ultra' } })
  })

  it('绑定选具体变体：落盘 thinkingLevel，回读一致；清除后键省略（默认档）', async () => {
    await saveModel({ off: null, high: 'ultra' })

    await saveBinding('high')
    const readBack = await handler(CH.SETTINGS_BINDING_GET)() as { bindings: Array<{ agentId: string; thinkingLevel?: string }> }
    expect(readBack.bindings.find(binding => binding.agentId === 'novel-general')?.thinkingLevel).toBe('high')
    const persisted = JSON.parse(await readFile(join(dir, '.inkmind', 'model-bindings.json'), 'utf-8')) as {
      bindings: Array<{ agentId: string; thinkingLevel?: string }>
    }
    expect(persisted.bindings.find(binding => binding.agentId === 'novel-general')?.thinkingLevel).toBe('high')

    await saveBinding(undefined)
    const cleared = JSON.parse(await readFile(join(dir, '.inkmind', 'model-bindings.json'), 'utf-8')) as {
      bindings: Array<{ agentId: string; thinkingLevel?: string }>
    }
    const binding = cleared.bindings.find(item => item.agentId === 'novel-general')
    expect(binding && 'thinkingLevel' in binding ? binding.thinkingLevel : null).toBeNull()
  })

  it('非法档位拒绝落盘（未知变体会让 dsh-llm 拒整轮请求）', async () => {
    await saveModel({ off: null, high: 'ultra' })
    await expect(saveBinding('turbo')).rejects.toThrow('思考档位设置无效')
    // 拒绝即未落盘：该代理行保持无偏好（MODEL_SAVE 播种的默认绑定行不受影响）
    const persisted = JSON.parse(await readFile(join(dir, '.inkmind', 'model-bindings.json'), 'utf-8')) as {
      bindings?: Array<{ agentId: string; thinkingLevel?: string }>
    }
    const general = (persisted.bindings ?? []).find(binding => binding.agentId === 'novel-general')
    expect(general && 'thinkingLevel' in general ? general.thinkingLevel : null).toBeNull()
  })

  it('未声明变体的模型：能力表缺席，绑定仍可存偏好（装配侧按档位不可知不注入）', async () => {
    await saveModel(undefined)
    const models = await listModels()
    expect(models[0]).toMatchObject({ id: 'go:m1' })
    expect('reasoningEfforts' in models[0]).toBe(false)

    await saveBinding('high')
    const readBack = await handler(CH.SETTINGS_BINDING_GET)() as { bindings: Array<{ agentId: string; thinkingLevel?: string }> }
    expect(readBack.bindings.find(binding => binding.agentId === 'novel-general')?.thinkingLevel).toBe('high')
  })
})
