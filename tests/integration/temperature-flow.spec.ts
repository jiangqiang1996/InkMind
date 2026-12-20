/**
 * 代理采样温度链路集成测试（设置 IPC 真实 handler → 真实临时 fs → 真实装配入口）。
 *
 * 链路：BINDING_SAVE 给代理设温度落 model-bindings.json → BINDING_GET 回读一致 →
 * 越界中文拒绝 → 清除（null）落盘即省略键 → 模型增删不抹代理温度（温度与模型绑定解耦）。
 * 只 mock electron / dsh-runtime 目录 / safeStorage，其余全真实模块（与
 * thinking-variants-flow.spec.ts 同一套 harness：真实 settings IPC + 真实临时文件）。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { rmWithRetry } from '../helpers/cleanup.js'

// handler 返回类型不统一（各 IPC 结构不同），测试中按需断言，故保留 any
const handlers = vi.hoisted(() => new Map<string, (...args: any[]) => any>())
const workspaceRoot = vi.hoisted(() => ({ dir: '' }))

vi.mock('electron', () => ({
  ipcMain: { handle: vi.fn((channel: string, handler: (...args: unknown[]) => unknown) => { handlers.set(channel, handler) }) },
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

async function readBindingsFile(): Promise<{ bindings: Array<{ agentId: string; temperature?: number }> }> {
  return JSON.parse(await readFile(join(dir, '.inkmind', C().paths.modelBindingsFile), 'utf-8')) as {
    bindings: Array<{ agentId: string; temperature?: number }>
  }
}

async function saveBindings(bindings: Array<Record<string, unknown>>) {
  return handler(CH.SETTINGS_BINDING_SAVE)({}, { defaultModelId: 'go:m1', bindings })
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'inkmind-temperature-flow-'))
  workspaceRoot.dir = dir
  registerSettingsIpc(mockWindowManager)
  CH = C().ipcChannels
  // 供应商条目先行（BINDING_SAVE 校验绑定模型必须存在于 models.json）
  await handler(CH.SETTINGS_PROVIDER_SAVE)({}, {
    name: '自定义端点', baseUrl: 'https://example.com/v1', api: 'openai-completions', apiKey: 'sk-test',
  })
  const modelsPath = join(dir, '.inkmind', 'models.json')
  const parsed = JSON.parse(await readFile(modelsPath, 'utf-8')) as { providers: Array<{ id: string; models?: Array<{ id: string; name: string }> }> }
  const created = parsed.providers[0]
  parsed.providers[0] = { ...created, id: 'go', models: [{ id: 'm1', name: 'M1' }, { id: 'm2', name: 'M2' }] }
  await writeFile(modelsPath, JSON.stringify(parsed), 'utf-8')
  await handler(CH.SETTINGS_PROVIDER_DELETE)({}, { id: created.id, deleteFiles: false }).catch(() => undefined)
})

afterEach(async () => {
  await rmWithRetry(dir)
})

describe('代理采样温度链路', () => {
  it('设置 → 落盘 → BINDING_GET 回读一致', async () => {
    await expect(saveBindings([{ agentId: 'novel-general', modelId: 'go:m1', temperature: 0.6 }])).resolves.toEqual({ success: true })
    expect((await readBindingsFile()).bindings[0].temperature).toBe(0.6)
    const readBack = await handler(CH.SETTINGS_BINDING_GET)() as { bindings: Array<{ agentId: string; temperature?: number }> }
    expect(readBack.bindings.find(binding => binding.agentId === 'novel-general')?.temperature).toBe(0.6)
  })

  it('未设置温度时不落该键（不设置不传入）', async () => {
    await expect(saveBindings([{ agentId: 'novel-general', modelId: 'go:m1' }])).resolves.toEqual({ success: true })
    expect('temperature' in (await readBindingsFile()).bindings[0]).toBe(false)
    const readBack = await handler(CH.SETTINGS_BINDING_GET)() as { bindings: Array<{ agentId: string; temperature?: number }> }
    expect('temperature' in readBack.bindings.find(binding => binding.agentId === 'novel-general')!).toBe(false)
  })

  it('越界温度中文拒绝且不清掉已落盘的配置', async () => {
    const { min, max } = C().agents.temperature
    // 先落一个合法值：拒绝必须只拒这次的坏值，不得把已有配置一并清掉
    await saveBindings([{ agentId: 'novel-general', modelId: 'go:m1', temperature: 0.6 }])
    for (const bad of [min - 0.01, max + 0.01, Number.NaN]) {
      await expect(saveBindings([{ agentId: 'novel-general', modelId: 'go:m1', temperature: bad }]))
        .rejects.toThrow(C().settings.ui.temperatureInvalid)
    }
    expect((await readBindingsFile()).bindings[0].temperature).toBe(0.6)
  })

  it('清除（null）落盘即省略键', async () => {
    await saveBindings([{ agentId: 'novel-general', modelId: 'go:m1', temperature: 1.4 }])
    await expect(saveBindings([{ agentId: 'novel-general', modelId: 'go:m1', temperature: null }])).resolves.toEqual({ success: true })
    expect('temperature' in (await readBindingsFile()).bindings[0]).toBe(false)
  })

  it('模型增删不抹代理温度（与变体的悬空清除规则不同）', async () => {
    await saveBindings([
      { agentId: 'novel-general', modelId: 'go:m1', temperature: 0.3 },
      { agentId: 'novel-writer', modelId: null, temperature: 1.2 },
    ])
    // 删掉 m2（幸存 m1）：绑定条目被重写，温度按原值透传
    await expect(handler(CH.SETTINGS_MODEL_SAVE)({}, { providerId: 'go', models: [{ id: 'm1', name: 'M1' }], replace: true }))
      .resolves.toMatchObject({ success: true })
    const bindings = (await readBindingsFile()).bindings
    expect(bindings.find(binding => binding.agentId === 'novel-general')?.temperature).toBe(0.3)
    expect(bindings.find(binding => binding.agentId === 'novel-writer')?.temperature).toBe(1.2)
  })
})
