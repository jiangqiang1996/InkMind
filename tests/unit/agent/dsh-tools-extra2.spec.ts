/**
 * dsh-tools 补充覆盖二批（镜像 src/main/agent/dsh-tools.ts 既有 spec 未触达分支）：
 * - locateBoundSkillResource 入参守卫（含 \0 / 非字符串：技能根之下形态非法路径不按技能资源放行）；
 *   绑定清单内技能目录缺失（resolveSkillDir null 跳过）与技能目录 realpath 故障（continue 下一技能）；
 * - isConfigPath 非 win32 口径（linux 下路径分量尾部点/空格不折叠，'.inkmind.' 段非配置目录黑名单）；
 * - write 直写车道（agent-write 的 writeAgentFile）在全局会话下的小说归属重键：
 *   `<novelDir>/...` 剥离首段归入目标书（cwd=小说目录、版本快照落在该书），未命中保持全局归属；
 * - generate_image 提示词超长、reference_images 非数组、output_dir 非字符串/配置目录黑名单。
 * 桩口径与 dsh-tools-extra.spec.ts 同源：image-service 与 skill-script-runner 按契约桩替换，
 * node:fs 的 realpathSync 委托包装（一次性故障注入）。
 *
 * 权限模型下没有按代理区分的读/写路径范围：read/write 的围栏一律以 identity.cwd 为根，
 * 工具可用性只由绑定清单 identity.allowedTools 决定（guard 层）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import type * as Fs from 'node:fs'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'

const { mockRunSkillScript, mockFs, mockImage, fsActual, mockWorkspaceRoot } = vi.hoisted(() => ({
  mockRunSkillScript: vi.fn(),
  mockFs: { realpathSync: vi.fn() },
  mockImage: {
    generateImages: vi.fn(),
    hasImageModelConfigured: vi.fn(),
    getEffectiveNovelMeta: vi.fn(),
    emitGeneratedImages: vi.fn(),
  },
  fsActual: { realpathSync: null as unknown as typeof Fs.realpathSync },
  mockWorkspaceRoot: { current: null as string | null },
}))

let userDataDir = ''
vi.mock('electron', () => ({
  app: { getPath: vi.fn((name: string) => (name === 'userData' ? userDataDir : tmpdir())), getAppPath: () => process.cwd() },
  ipcMain: { handle: vi.fn() },
  safeStorage: { isEncryptionAvailable: () => false },
  utilityProcess: { fork: vi.fn() },
  webContents: { getAllWebContents: () => [] },
}))

vi.mock('../../../src/main/agent/skill-script-runner', () => ({ runSkillScript: mockRunSkillScript }))

// 技能资源定位与 run_skill_script 绑定门控都经 resolveSkillsForAgent 读技能绑定与工具绑定：
// 工作空间根随用例临时目录切换
vi.mock('../../../src/main/fs/workspace-init', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/main/fs/workspace-init')>()
  return { ...actual, getWorkspaceRoot: async () => mockWorkspaceRoot.current }
})

vi.mock('../../../src/main/image/image-service.js', () => ({
  generateImages: mockImage.generateImages,
  hasImageModelConfigured: mockImage.hasImageModelConfigured,
  getEffectiveNovelMeta: mockImage.getEffectiveNovelMeta,
  emitGeneratedImages: mockImage.emitGeneratedImages,
}))

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof Fs>()
  fsActual.realpathSync = actual.realpathSync
  mockFs.realpathSync.mockImplementation(actual.realpathSync as never)
  return { ...actual, default: actual, realpathSync: mockFs.realpathSync }
})

import {
  createGenerateImageTool,
  setAgentIdentity,
  type AgentIdentity,
} from '../../../src/main/agent/dsh-tools'
import { INKMIND_DIR } from '../../../src/shared/protocol'
import { C } from '../../../src/shared/app-config'
import { rmWithRetry } from '../../helpers/cleanup'

const imageTool = createGenerateImageTool()

let platformDescriptor: PropertyDescriptor | undefined

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(console, 'info').mockImplementation(() => {})
  mockImage.generateImages.mockReset()
  mockImage.hasImageModelConfigured.mockReset().mockResolvedValue(true)
  mockImage.getEffectiveNovelMeta.mockReset().mockResolvedValue({ title: '书名甲', author: '墨客' })
  mockImage.emitGeneratedImages.mockReset()
  platformDescriptor = Object.getOwnPropertyDescriptor(process, 'platform')
  mockWorkspaceRoot.current = null
})

afterEach(() => {
  vi.restoreAllMocks()
  mockFs.realpathSync.mockClear()
  mockFs.realpathSync.mockImplementation(fsActual.realpathSync as never)
  if (platformDescriptor) Object.defineProperty(process, 'platform', platformDescriptor)
})

function bindAgent(cwd: string, overrides: Partial<AgentIdentity> = {}): Agent {
  const agent = {} as Agent
  setAgentIdentity(agent, {
    agentId: 'writer',
    cwd,
    agentDir: join(cwd, INKMIND_DIR),
    scope: { novelId: 'n-dsh2', sessionId: 's1', taskId: 't1', hostSurface: 'novel' },
    allowedTools: ['read', 'write', 'generate_image'],
    ...overrides,
  } as AgentIdentity)
  return agent
}

function execOf(agent: Agent): ToolRunContext {
  return { agent, signal: new AbortController().signal } as unknown as ToolRunContext
}

/** schema 相位合法、工具体相位非法的 args 代理（dsh-tools-extra 同款相位翻转桩）：
 *  exec 首读（工具体第一动作 getAgentIdentity(exec.agent)）为翻转界 */
function flippedArgs(agent: Agent, valid: Record<string, unknown>, invalid: Record<string, unknown>): { args: Record<string, unknown>; exec: ToolRunContext } {
  const state = { body: false }
  const current = (): Record<string, unknown> => (state.body ? invalid : valid)
  const args = new Proxy({} as Record<string, unknown>, {
    get: (_target, key) => current()[key as string],
    has: (_target, key) => key in current(),
    ownKeys: () => Reflect.ownKeys(current()),
    getOwnPropertyDescriptor: (_target, key) =>
      key in current() ? { value: current()[key as string], enumerable: true, configurable: true, writable: true } : undefined,
  })
  const base = { agent, signal: new AbortController().signal }
  const exec = new Proxy(base, {
    get: (target, key) => {
      state.body = true
      return target[key as keyof typeof base]
    },
  }) as unknown as ToolRunContext
  return { args, exec }
}

describe('generate_image 参数守卫补充', () => {
  let cwd: string
  let agentDir: string

  beforeEach(async () => {
    cwd = await mkdtemp(join(tmpdir(), 'inkmind-dsh2-img-'))
    agentDir = join(cwd, INKMIND_DIR)
    await mkdir(agentDir, { recursive: true })
  })

  afterEach(async () => {
    await rmWithRetry(cwd)
  })

  function runImage(params: Record<string, unknown>, overrides: Partial<AgentIdentity> = {}): Promise<string> {
    const agent = bindAgent(cwd, { agentId: 'cover', allowedTools: ['read', 'generate_image'], ...overrides })
    return imageTool.execute(params as never, execOf(agent)) as Promise<string>
  }

  it('提示词超长 → EAGENT_MODEL 图片提示词超长', async () => {
    const text = await runImage({ prompt: '图'.repeat(C().misc.promptMaxLength + 1) })
    expect(JSON.parse(text)).toMatchObject({ code: 'EAGENT_MODEL', message: '图片提示词超长' })
  })

  it('reference_images 非数组（相位翻转）→ 抛错归一为模型可见协议文本', async () => {
    const agent = bindAgent(cwd, { agentId: 'cover', allowedTools: ['read', 'generate_image'] })
    const { args, exec } = flippedArgs(agent, { prompt: '图', reference_images: ['参考/a.png'] }, { prompt: '图', reference_images: '参考/a.png' })
    const text = await imageTool.execute(args as never, exec) as string
    expect(JSON.parse(text)).toMatchObject({ code: 'EAGENT_MODEL' })
    expect(text).toContain('参考图路径参数无效')
  })

  it('output_dir 非字符串（相位翻转）→ EAGENT_MODEL 输出目录参数无效', async () => {
    const agent = bindAgent(cwd, { agentId: 'cover', allowedTools: ['read', 'generate_image'] })
    const { args, exec } = flippedArgs(agent, { prompt: '图', output_dir: '设计/封面设计' }, { prompt: '图', output_dir: 7 })
    const text = await imageTool.execute(args as never, exec) as string
    expect(JSON.parse(text)).toMatchObject({ code: 'EAGENT_MODEL', message: '输出目录参数无效' })
  })

  it('output_dir 指向配置目录 → EAGENT_PERM 配置目录不可写入', async () => {
    const text = await runImage({ prompt: '图', output_dir: `${INKMIND_DIR}/封面` })
    expect(JSON.parse(text)).toMatchObject({ code: 'EAGENT_PERM' })
    expect(text).toContain('配置目录不可写入')
  })

  it('output_dir 越出 cwd 围栏 → EAGENT_PATH 附围栏说明', async () => {
    const text = await runImage({ prompt: '图', output_dir: '../越界封面' })
    expect(JSON.parse(text).code).toBe('EAGENT_PATH')
    expect(text).toContain('必须在当前工作空间内')
  })

  it('非法 mode / 枚举参数 / output_compression → EAGENT_MODEL 中文校验错误', async () => {
    const badMode = await runImage({ prompt: '图', mode: 'bogus' })
    expect(JSON.parse(badMode).code).toBe('EAGENT_MODEL')
    expect(badMode).toContain('图片模式参数无效')
    const badQuality = await runImage({ prompt: '图', quality: 'ultra' })
    expect(JSON.parse(badQuality).code).toBe('EAGENT_MODEL')
    expect(badQuality).toContain('图像参数 quality 无效')
    const badCompression = await runImage({ prompt: '图', output_compression: 101 })
    expect(JSON.parse(badCompression).code).toBe('EAGENT_MODEL')
    expect(badCompression).toContain('output_compression 无效')
  })

  it('mask_image 指向配置目录 → EAGENT_PERM 配置目录不可读取', async () => {
    const text = await runImage({ prompt: '图', mask_image: `${INKMIND_DIR}/mask.png` })
    expect(JSON.parse(text)).toMatchObject({ code: 'EAGENT_PERM' })
    expect(text).toContain('配置目录不可读取')
  })
})