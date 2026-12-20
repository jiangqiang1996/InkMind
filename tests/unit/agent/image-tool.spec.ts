/**
 * generate_image 工具行为单测（封面图片生成链路的工具层）：
 * - 未配置图像模型 → EAGENT_CONFIG 中文协议错误，不触碰底层生成；
 * - 配置且成功 → 返回 JSON 文本 { files, model, warnings }，并推送 IMAGE_GENERATED（source:'tool'）；
 * - 作者名缺省 → 经 getEffectiveNovelMeta 解析（记录展示名 + 两级作者名回退）；
 * - 底层失败 → EAGENT_MODEL 中文错误；
 * - 工具绑定执法：绑定清单未含 generate_image 的代理被 guard 拒绝（permissionDenyReason 第二道）。
 * image-service 由并行模块提供，此处按契约以桩替换（electron 依赖一并隔离）。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'

const {
  mockGenerateImages,
  mockHasImageModelConfigured,
  mockGetEffectiveNovelMeta,
  mockEmitGeneratedImages,
} = vi.hoisted(() => ({
  mockGenerateImages: vi.fn(),
  mockHasImageModelConfigured: vi.fn(),
  mockGetEffectiveNovelMeta: vi.fn(),
  mockEmitGeneratedImages: vi.fn(),
}))

vi.mock('electron', () => ({
  app: { getPath: vi.fn(() => '/tmp') },
  ipcMain: { handle: vi.fn() },
  safeStorage: { isEncryptionAvailable: () => false },
  utilityProcess: { fork: vi.fn() },
  webContents: { getAllWebContents: () => [] },
}))

vi.mock('../../../src/main/image/image-service.js', () => ({
  generateImages: mockGenerateImages,
  hasImageModelConfigured: mockHasImageModelConfigured,
  getEffectiveNovelMeta: mockGetEffectiveNovelMeta,
  emitGeneratedImages: mockEmitGeneratedImages,
}))

import {
  createGenerateImageTool,
  registerInkMindGlobalTools,
  setAgentIdentity,
} from '../../../src/main/agent/dsh-tools'
import { attachSandboxRuntimeContext, resetSandboxEnforcementForTests } from '../../../src/main/agent/sandbox-enforcement'
import { C } from '../../../src/shared/app-config'

const tool = createGenerateImageTool()

/** 以指定工具绑定清单的代理身份执行工具（exec.signal 为真实 AbortSignal：工具须透传给底层） */
function run(
  params: Record<string, unknown>,
  allowedTools: readonly string[] = ['generate_image'],
  scope: { novelId: string; hostSurface: 'novel' | 'list' } = { novelId: 'n1', hostSurface: 'novel' },
): Promise<string> {
  const agent = {} as Agent
  setAgentIdentity(agent, {
    agentId: 'cover',
    cwd: process.cwd(),
    agentDir: '/ws/我的小说/.inkmind',
    scope: { novelId: scope.novelId, sessionId: 's', taskId: 't', hostSurface: scope.hostSurface },
    allowedTools,
  })
  const exec = { agent, signal: new AbortController().signal } as unknown as ToolRunContext
  return tool.execute(params as never, exec) as Promise<string>
}

beforeEach(() => {
  mockGenerateImages.mockReset()
  mockHasImageModelConfigured.mockReset().mockResolvedValue(true)
  mockGetEffectiveNovelMeta.mockReset().mockResolvedValue({ title: '书名乙', author: '墨客' })
  mockEmitGeneratedImages.mockReset()
})

describe('generate_image 工具', () => {
  it('未注册代理身份 → EAGENT_SESSION', async () => {
    const agent = {} as Agent
    const exec = { agent, signal: new AbortController().signal } as unknown as ToolRunContext
    const text = await tool.execute({ prompt: 'x' } as never, exec) as string
    expect(JSON.parse(text).code).toBe('EAGENT_SESSION')
  })

  it('列表页会话未指定 novel_id → EAGENT_MODEL 且不触碰底层生成', async () => {
    const text = await run({ prompt: '赛博朋克城市' }, ['generate_image'], { novelId: C().globalAssistant.sessionId, hostSurface: 'list' })
    expect(JSON.parse(text).code).toBe('EAGENT_MODEL')
    expect(text).toContain('novel_id')
    expect(mockGenerateImages).not.toHaveBeenCalled()
  })

  it('列表页会话指定 novel_id → 按目标小说生成（不再落全局哨兵）', async () => {
    mockGenerateImages.mockResolvedValue({ files: [], model: 'm', warnings: [] })
    const text = await run({ prompt: '赛博朋克城市', novel_id: 'n2' }, ['generate_image'], { novelId: C().globalAssistant.sessionId, hostSurface: 'list' })
    expect(Array.isArray(JSON.parse(text).files)).toBe(true)
    expect(mockGenerateImages).toHaveBeenCalledWith(expect.objectContaining({ novelId: 'n2' }))
  })

  it('小说工作台会话指定他书 novel_id → EAGENT_PERM（不跨书写入）', async () => {
    const text = await run({ prompt: '赛博朋克城市', novel_id: 'n2' })
    expect(JSON.parse(text).code).toBe('EAGENT_PERM')
    expect(mockGenerateImages).not.toHaveBeenCalled()
  })

  it('未配置图像模型 → EAGENT_CONFIG 且不触碰底层生成', async () => {
    mockHasImageModelConfigured.mockResolvedValue(false)
    const text = await run({ prompt: '赛博朋克城市' })
    expect(JSON.parse(text).code).toBe('EAGENT_CONFIG')
    expect(text).toContain('未配置图像生成模型')
    expect(mockGenerateImages).not.toHaveBeenCalled()
  })

  it('配置且成功 → 返回 JSON 文本 { files, model, warnings } 并推送工具来源事件', async () => {
    const outcome = {
      files: [{ path: '设计/封面设计/cover-1.png', mediaType: 'image/png', bytes: 12 }],
      model: 'openai:gpt-image-1',
      warnings: [],
    }
    mockGenerateImages.mockResolvedValue(outcome)
    const text = await run({ prompt: '赛博朋克城市', title: '霓虹', size: '1024x1536', n: 2 })
    expect(JSON.parse(text)).toEqual(outcome)
    expect(mockEmitGeneratedImages).toHaveBeenCalledWith('n1', outcome.files, outcome.model, 'tool')
    // 参数映射（模型侧 snake_case → 契约 camelCase）与取消信号透传
    const req = mockGenerateImages.mock.calls[0][0]
    expect(req.novelId).toBe('n1')
    expect(req.modelId).toBeUndefined()
    expect(req.size).toBe('1024x1536')
    expect(req.n).toBe(2)
    expect(req.signal).toBeInstanceOf(AbortSignal)
  })

  it('author 缺省时按记录元信息解析；显式提供时覆盖 meta 作者名', async () => {
    mockGenerateImages.mockResolvedValue({ files: [], model: 'm', warnings: [] })
    await run({ prompt: 'p' })
    // 书号解耦：解析点只收 novelId（展示名与作者名经记录单一来源）
    expect(mockGetEffectiveNovelMeta).toHaveBeenCalledWith('n1')
    expect(mockGenerateImages.mock.calls[0][0].author).toBe('墨客')

    mockGetEffectiveNovelMeta.mockClear()
    await run({ prompt: 'p', author: '署名甲' })
    // 显式作者名覆盖 meta；title 仍回退记录展示名（meta 为 title 回退源，仍被调用）
    expect(mockGetEffectiveNovelMeta).toHaveBeenCalledWith('n1')
    expect(mockGenerateImages.mock.calls[1][0]).toMatchObject({ author: '署名甲', title: '书名乙' })
  })

  it('底层生成抛错 → EAGENT_MODEL 中文错误文本', async () => {
    mockGenerateImages.mockRejectedValue(new Error('供应商超时'))
    const text = await run({ prompt: 'p' })
    const parsed = JSON.parse(text)
    expect(parsed.code).toBe('EAGENT_MODEL')
    expect(parsed.message).toContain('图片生成失败')
    expect(parsed.message).toContain('供应商超时')
    expect(mockEmitGeneratedImages).not.toHaveBeenCalled()
  })
})

describe('generate_image 工具绑定执法（guard 第二道）', () => {
  function captureGuard(): (exec: never) => string | undefined {
    let guard: ((exec: never) => string | undefined) | undefined
    registerInkMindGlobalTools({
      tools: {
        register: () => () => {},
        guard: g => { guard = g as never; return () => {} },
      },
    })
    expect(guard).toBeDefined()
    return guard!
  }

  it('绑定清单未含 generate_image 的代理被 guard 拒绝，含它的代理放行', () => {
    const guard = captureGuard()
    const agent = {} as Agent
    setAgentIdentity(agent, {
      agentId: 'novel-writer',
      cwd: '/ws/我的小说',
      agentDir: '/ws/我的小说/.inkmind',
      scope: { novelId: 'n1', sessionId: 's', taskId: 't', hostSurface: 'novel' },
      allowedTools: ['read', 'write'],
    })
    const denied = guard({ name: 'generate_image', agent } as never)
    expect(denied).toContain('EAGENT_PERM')
    expect(denied).toContain('generate_image')

    setAgentIdentity(agent, {
      agentId: 'cover',
      cwd: '/ws/我的小说',
      agentDir: '/ws/我的小说/.inkmind',
      scope: { novelId: 'n1', sessionId: 's', taskId: 't', hostSurface: 'novel' },
      allowedTools: ['read', 'generate_image'],
    })
    expect(guard({ name: 'generate_image', agent } as never)).toBeUndefined()
  })

  it('全局助手会话的 generate_image 调用被空绑定清单拒绝', () => {
    const guard = captureGuard()
    const agent = {} as Agent
    setAgentIdentity(agent, {
      agentId: 'global',
      cwd: '/ws',
      agentDir: '/ws/.inkmind',
      // 全局会话锚点：novelId === C().globalAssistant.sessionId 的伪小说会话
      scope: { novelId: C().globalAssistant.sessionId, sessionId: C().globalAssistant.sessionId, taskId: 't', hostSurface: 'novel' },
      allowedTools: [],
    })
    expect(guard({ name: 'generate_image', agent } as never)).toContain('EAGENT_PERM')
  })

  it('会话级图像门控在绑定授权之上再拒一道（imageToolsVisible=false）', () => {
    const guard = captureGuard()
    const agent = {} as Agent
    setAgentIdentity(agent, {
      agentId: 'cover',
      cwd: '/ws/我的小说',
      agentDir: '/ws/我的小说/.inkmind',
      scope: { novelId: 'n1', sessionId: 's', taskId: 't', hostSurface: 'novel' },
      allowedTools: ['read', 'generate_image'],
      imageToolsVisible: false,
    })
    expect(guard({ name: 'generate_image', agent } as never))
      .toBe('EAGENT_PERM: 当前会话无权使用工具 generate_image')
  })
})

// ============================================================
// 权限模式的沙箱轴：出图也是「往磁盘写产物」，与正文同一把尺
// ============================================================
describe('generate_image 的沙箱档位执法', () => {
  afterEach(() => resetSandboxEnforcementForTests())

  /** 装上指定档位（模拟运行时 dsh-sandbox-policy 的会话投影） */
  function installSandboxMode(mode: 'read-only' | 'workspace-write' | 'danger-full-access'): void {
    attachSandboxRuntimeContext({ get: name => (name === 'sandboxPolicy' ? { resolve: () => ({ mode }) } : undefined) })
  }

  /** 带会话对象的执行：沙箱档位按会话折叠，没有 session 会被判成「无约束后端」 */
  async function runWithSession(params: Record<string, unknown>): Promise<string> {
    const agent = { session: { id: 'sandbox-session-stub' } } as unknown as Agent
    setAgentIdentity(agent, {
      agentId: 'cover',
      cwd: process.cwd(),
      agentDir: '/ws/我的小说/.inkmind',
      scope: { novelId: 'n1', sessionId: 's', taskId: 't', hostSurface: 'novel' },
      allowedTools: ['generate_image'],
    })
    const exec = { agent, signal: new AbortController().signal } as unknown as ToolRunContext
    return tool.execute(params as never, exec) as Promise<string>
  }

  it('仅可查看：出图被拒（EAGENT_PERM + 可执行原因），不触碰底层生成', async () => {
    installSandboxMode('read-only')
    const text = await runWithSession({ prompt: '赛博朋克城市', output_dir: '设计/封面设计' })
    expect(JSON.parse(text).code).toBe('EAGENT_PERM')
    expect(text).toContain('仅可查看')
    expect(mockGenerateImages).not.toHaveBeenCalled()
  })

  it('工作区内修改：出图照常放行', async () => {
    installSandboxMode('workspace-write')
    mockGenerateImages.mockResolvedValue({ files: [], model: 'm', warnings: [] })
    const text = await runWithSession({ prompt: '赛博朋克城市', output_dir: '设计/封面设计' })
    expect(JSON.parse(text).code).toBeUndefined()
    expect(mockGenerateImages).toHaveBeenCalledOnce()
  })
})

function runEdit(
  params: Record<string, unknown>,
  allowedTools: readonly string[] = ['generate_image'],
): Promise<string> {
  const agent = {} as Agent
  setAgentIdentity(agent, {
    agentId: 'screenplay-writer',
    cwd: process.cwd(),
    agentDir: '/ws/我的小说/.inkmind',
    scope: { novelId: 'n1', sessionId: 's', taskId: 't', hostSurface: 'novel' },
    allowedTools,
  })
  const exec = { agent, signal: new AbortController().signal } as unknown as ToolRunContext
  return tool.execute({ mode: 'image-edit', ...params } as never, exec) as Promise<string>
}

describe('generate_image 非封面与图片参数映射', () => {
  it('cover_text=false 不解析书名作者、不强制作者名并透传 coverText=false', async () => {
    mockGenerateImages.mockResolvedValue({ files: [], model: 'm', warnings: [] })
    await run({ prompt: '角色三视图', cover_text: false })
    expect(mockGetEffectiveNovelMeta).not.toHaveBeenCalled()
    const req = mockGenerateImages.mock.calls[0][0]
    expect(req.coverText).toBe(false)
    expect(req.title).toBeUndefined()
    expect(req.author).toBeUndefined()
  })

  it('未显式传 mode 但携带 mask_image：按编辑模式处理且 cover_text 缺省 false', async () => {
    mockGenerateImages.mockResolvedValue({ files: [], model: 'm', warnings: [] })
    await run({
      prompt: '把招牌换掉',
      reference_images: ['素材/底图.png'],
      mask_image: '素材/蒙版.png',
      output_dir: '设计/视觉资产/图片/场景',
    })
    expect(mockGetEffectiveNovelMeta).not.toHaveBeenCalled()
    expect(mockGenerateImages).toHaveBeenCalledWith(expect.objectContaining({
      mode: 'image-edit',
      coverText: false,
      referencePaths: ['素材/底图.png'],
      maskPath: ['素材', '蒙版.png'].join('/'),
    }))
  })

  it('图生图参考图与 OpenAI 官方参数按 snake_case → camelCase 透传', async () => {
    mockGenerateImages.mockResolvedValue({ files: [], model: 'm', warnings: [] })
    await run({
      prompt: '延续角色造型',
      cover_text: false,
      mode: 'image-to-image',
      reference_images: ['素材/角色.png'],
      input_fidelity: 'high',
      quality: 'high',
      background: 'transparent',
      output_format: 'webp',
      output_compression: 85,
      output_dir: '设计/视觉资产/图片/角色'
    })
    expect(mockGenerateImages).toHaveBeenCalledWith(expect.objectContaining({
      mode: 'image-to-image',
      coverText: false,
      referencePaths: ['素材/角色.png'],
      inputFidelity: 'high',
      quality: 'high',
      background: 'transparent',
      outputFormat: 'webp',
      outputCompression: 85,
      outputDir: '设计/视觉资产/图片/角色'
    }))
  })
})

describe('generate_image image-edit mode', () => {
  it('returns EAGENT_MODEL without reference_images and does not call service', async () => {
    const out = await runEdit({ prompt: 'edit background' })
    expect(JSON.parse(out).code).toBe('EAGENT_MODEL')
    expect(mockGenerateImages).not.toHaveBeenCalled()
  })

  it('缺 prompt 被参数 Schema 拒绝；未配置图像模型 → EAGENT_CONFIG', async () => {
    await expect(runEdit({ reference_images: ['素材/底图.png'] })).rejects.toThrow(/prompt/)
    mockHasImageModelConfigured.mockResolvedValue(false)
    const notConfigured = await runEdit({ prompt: '改图', reference_images: ['素材/底图.png'] })
    expect(JSON.parse(notConfigured).code).toBe('EAGENT_CONFIG')
    expect(mockGenerateImages).not.toHaveBeenCalled()
  })

  it('成功编辑：mode=image-edit、默认 cover_text=false 不读书名作者、蒙版与官方参数透传', async () => {
    const outcome = {
      files: [{ path: '设计/视觉资产/图片/场景/改-1.png', mediaType: 'image/png', bytes: 12 }],
      model: 'p1:gpt-image-1',
      warnings: []
    }
    mockGenerateImages.mockResolvedValue(outcome)
    const text = await runEdit({
      prompt: '把招牌文字换成客栈',
      reference_images: ['素材/底图.png'],
      mask_image: '素材/蒙版.png',
      quality: 'high',
      background: 'transparent',
      output_format: 'webp',
      output_compression: 90,
      input_fidelity: 'high',
      size: '1024x1024',
      n: 2,
      output_dir: '设计/视觉资产/图片/场景'
    })
    expect(JSON.parse(text)).toEqual(outcome)
    expect(mockGetEffectiveNovelMeta).not.toHaveBeenCalled()
    expect(mockEmitGeneratedImages).toHaveBeenCalledWith('n1', outcome.files, outcome.model, 'tool')
    expect(mockGenerateImages).toHaveBeenCalledWith(expect.objectContaining({
      novelId: 'n1',
      prompt: '把招牌文字换成客栈',
      mode: 'image-edit',
      coverText: false,
      referencePaths: ['素材/底图.png'],
      maskPath: ['素材', '蒙版.png'].join('/'),
      quality: 'high',
      background: 'transparent',
      outputFormat: 'webp',
      outputCompression: 90,
      inputFidelity: 'high',
      size: '1024x1024',
      n: 2,
      outputDir: ['设计', '视觉资产', '图片', '场景'].join('/'),
      signal: expect.any(AbortSignal)
    }))
  })

  it('cover_text=true 时编辑封面会解析并传递书名作者', async () => {
    mockGenerateImages.mockResolvedValue({ files: [], model: 'm', warnings: [] })
    await runEdit({
      prompt: '给封面加一只猫',
      reference_images: ['素材/封面.png'],
      cover_text: true,
      title: '新书名'
    })
    expect(mockGetEffectiveNovelMeta).toHaveBeenCalledWith('n1')
    expect(mockGenerateImages).toHaveBeenCalledWith(expect.objectContaining({
      mode: 'image-edit',
      coverText: true,
      title: '新书名',
      author: '墨客'
    }))
  })

  it('guard denies generate_image without binding or image gate', () => {
    let guard: ((exec: never) => string | undefined) | undefined
    registerInkMindGlobalTools({
      tools: {
        register: () => () => {},
        guard: g => { guard = g as never; return () => {} },
      },
    })
    const agent = {} as Agent
    setAgentIdentity(agent, {
      agentId: 'screenplay-writer',
      cwd: '/ws/我的小说',
      agentDir: '/ws/我的小说/.inkmind',
      scope: { novelId: 'n1', sessionId: 's', taskId: 't', hostSurface: 'novel' },
      allowedTools: ['read', 'generate_image'],
    })
    expect(guard!({ name: 'generate_image', agent } as never)).toBeUndefined()

    setAgentIdentity(agent, {
      agentId: 'screenplay-writer',
      cwd: '/ws/我的小说',
      agentDir: '/ws/我的小说/.inkmind',
      scope: { novelId: 'n1', sessionId: 's', taskId: 't', hostSurface: 'novel' },
      allowedTools: ['read', 'generate_image'],
      imageToolsVisible: false,
    })
    expect(guard!({ name: 'generate_image', agent } as never)).toBe('EAGENT_PERM: 当前会话无权使用工具 generate_image')
  })
})
