/**
 * 17-image-generation 图片生成服务补充单元测试（image-service 生成主流程与任务/推送/配置解析）
 *
 * 覆盖（纯函数与 resolveImageModelRef 基础分支见 image-service.spec.ts）：
 * - 任务注册表：registerImageTask/cancelImageTask（命中与未命中）/unregisterImageTask
 * - emitGeneratedImages：窗口可用推送、窗口缺失/管理器未挂接跳过、推送异常吞掉不抛
 * - imageAuthKey / listConfiguredImageModels / hasImageModelConfigured（含损坏条目过滤与名称回退）
 * - getEffectiveAuthorName：单本 author → 全局 defaultAuthorName → 空串，读取失败降级
 * - generateImages：双协议（openai-images / google-generative-ai）分支、参数校验、取消/超时、
 *   SDK 错误与告警转写、参考图守卫（词法 + canonical 真实身份/链接围栏）与图生图 prompt 形态、
 *   产物落盘 设计/封面设计 与自定义目录
 *
 * 夹具口径：canonical 路径围栏在真实文件系统上逐段 lstat 拒链接/junction 并做真实路径包含性复核，
 * 因此工作空间根、小说目录与参考图文件一律用真实临时目录（mkdirSync/writeFileSync 走 node:fs 同步口，
 * 避开本文件对 node:fs/promises 的落盘桩）；仅产品落盘动作（mkdir/writeFile/readFile）保持桩化。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { join, dirname } from 'node:path'
import { mkdirSync, mkdtempSync, writeFileSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import type * as FsPromises from 'node:fs/promises'
import { C, setAppConstants } from '@shared/app-config'
import type { AppConstants } from '../../../src/shared/app-constants'
import { INKMIND_DIR } from '../../../src/shared/protocol'
import type { WindowManager } from '../../../src/main/window-manager'
import type { ModelsFile } from '../../../src/main/fs/models-config'
import { rmWithRetry } from '../../helpers/cleanup'

const {
  mockGenerateImage,
  mockImageFactory,
  mockCreateOpenAI,
  mockCreateGoogle,
  mockGetWorkspaceRoot,
  mockReadAppConfigStrict,
  mockReadModelsFile,
  mockLoadAuthMap,
  mockDecrypt,
  mockMkdir,
  mockWriteFile,
  mockReadFileFs
} = vi.hoisted(() => {
  const imageFactory = vi.fn((modelId: string) => ({ modelId }))
  return {
    mockGenerateImage: vi.fn(),
    mockImageFactory: imageFactory,
    mockCreateOpenAI: vi.fn(() => ({ image: imageFactory })),
    mockCreateGoogle: vi.fn(() => ({ image: imageFactory })),
    mockGetWorkspaceRoot: vi.fn(),
    mockReadAppConfigStrict: vi.fn(),
    mockReadModelsFile: vi.fn(),
    mockLoadAuthMap: vi.fn(),
    mockDecrypt: vi.fn(),
    mockMkdir: vi.fn(),
    mockWriteFile: vi.fn(),
    mockReadFileFs: vi.fn()
  }
})

vi.mock('ai', () => ({ generateImage: mockGenerateImage }))
vi.mock('@ai-sdk/openai', () => ({ createOpenAI: mockCreateOpenAI }))
vi.mock('@ai-sdk/google', () => ({ createGoogleGenerativeAI: mockCreateGoogle }))

vi.mock('../../../src/main/fs/workspace-init.js', () => ({
  getWorkspaceRoot: mockGetWorkspaceRoot,
  readAppConfigStrict: mockReadAppConfigStrict
}))

vi.mock('../../../src/main/fs/models-config.js', () => ({
  readModelsFile: mockReadModelsFile
}))

vi.mock('../../../src/main/fs/local-credentials.js', () => ({
  loadAuthMap: mockLoadAuthMap
}))

vi.mock('../../../src/main/safe-storage.js', () => ({
  SafeStorageHelper: { decrypt: mockDecrypt, encrypt: vi.fn(), isAvailable: vi.fn(() => true) }
}))

// 拦截产物落盘三件套：单测不得在 mock 路径上真实写文件；mkdir 委托真实实现
// （canonical 围栏在 mkdir 之后以 kind:'directory' 复查输出目录，目录必须真实存在）
const actualFsp = await vi.importActual<typeof FsPromises>('node:fs/promises')
// lstat 桩：默认委托真实实现，可对指定路径后缀返回「非普通文件」形态，
// 驱动「canonical 守卫放行后条目被换成链接/目录」的 TOCTOU 防线
const { mockLstat } = vi.hoisted(() => ({ mockLstat: vi.fn() }))
vi.mock('node:fs/promises', async (importOriginal) => {
  const mod = await importOriginal<typeof FsPromises>()
  return { ...mod, mkdir: mockMkdir, writeFile: mockWriteFile, readFile: mockReadFileFs, lstat: mockLstat }
})

import {
  registerImageTask,
  cancelImageTask,
  unregisterImageTask,
  attachImageWindowManager,
  emitGeneratedImages,
  imageAuthKey,
  listConfiguredImageModels,
  collectImageModelRefs,
  hasImageModelConfigured,
  resolveImageOperation,
  getEffectiveNovelMeta,
  buildImageFileName,
  assertSafeOutputDir,
  resolveImageModelRef,
  generateImages
} from '../../../src/main/image/image-service.js'

// ---------------------------------------------------------------------------
// 共享脚手架
// ---------------------------------------------------------------------------

const modelsFile = (): ModelsFile => ({
  providers: [],
  imageProviders: [
    { id: 'p1', name: '图像服务甲', api: 'openai-images', baseUrl: 'https://api.example.com/v1', models: [{ id: 'm1', label: '模型一' }] },
    { id: 'g1', name: 'Gemini 服务', api: 'google-generative-ai', models: [{ id: 'gemini-img' }] }
  ],
  defaultImageModelId: 'p1:m1'
})

/** 真实工作空间根与小说目录（canonical 围栏要求根逐段为普通目录） */
let workspaceRoot: string
let novelDir: string

/** 工作空间 /ws 的等价物：真实临时根 + 小说 n1 位于直接子目录 */
const appConfig = (overrides: Record<string, unknown> = {}) => ({
  workspaceRoot,
  novels: [{ id: 'n1', name: '小说一', path: novelDir, createdAt: '', lastOpenedAt: null, chapterCount: 0, author: '墨客' }],
  uiPreferences: {},
  defaultAuthorName: '默认作者',
  ...overrides
})

// 合法图像字节（签名 + 载荷）：参考图读盘与生成产物落盘都经 hasConfirmedImageSignature 复核，
// 桩返回的字节必须是能被签名确认的图像
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
const JPEG_SIGNATURE = [0xff, 0xd8, 0xff]
const PNG_BYTES = Buffer.from([...PNG_SIGNATURE, 10, 20])

/** 模拟 SDK 产物：扩展名按 mediaType 映射，字节须带对应签名 */
function png(payload: number[] = [7, 8, 9], mediaType = 'image/png') {
  const signature = mediaType === 'image/jpeg' ? JPEG_SIGNATURE : PNG_SIGNATURE
  return { uint8Array: new Uint8Array([...signature, ...payload]), mediaType }
}

/** 落真实参考图文件（canonical 围栏在真实文件系统上判定存在性与链接身份），返回绝对路径 */
function seedReferenceFile(relPath: string, bytes: Buffer = PNG_BYTES): string {
  const abs = join(novelDir, relPath)
  mkdirSync(dirname(abs), { recursive: true })
  writeFileSync(abs, bytes)
  return abs
}

function mockGeneratedResult(images: unknown[] = [png()], warnings: unknown[] = []) {
  mockGenerateImage.mockResolvedValue({ images, warnings })
}

/** 合法 webp 字节（RIFF 容器 + WEBP 标识，偏移 0 与 8） */
function webpBytes(): Buffer {
  return Buffer.concat([Buffer.from('RIFF', 'latin1'), Buffer.from([0, 0, 0, 0]), Buffer.from('WEBP', 'latin1')])
}

beforeEach(() => {
  vi.clearAllMocks()
  // canonical 围栏要求工作空间根与小说目录是真实普通目录（逐段 lstat + 真实路径包含性复核）
  workspaceRoot = mkdtempSync(join(tmpdir(), 'inkmind-image-'))
  novelDir = join(workspaceRoot, 'n1')
  mkdirSync(novelDir, { recursive: true })
  mockGetWorkspaceRoot.mockResolvedValue(workspaceRoot)
  mockReadAppConfigStrict.mockResolvedValue(appConfig())
  mockReadModelsFile.mockResolvedValue(modelsFile())
  mockLoadAuthMap.mockResolvedValue({ 'image:p1': 'cipher-1', 'image:g1': 'cipher-g1' })
  mockDecrypt.mockImplementation((value: string) => `key-of-${value}`)
  // mkdir 记录调用并真实建目录：canonical 围栏在 mkdir 之后复查输出目录身份
  mockMkdir.mockImplementation(actualFsp.mkdir)
  mockWriteFile.mockResolvedValue(undefined)
  // lstat 默认委托真实实现；用例按需对「非普通文件」后缀返回伪装形态
  mockLstat.mockReset()
  mockLstat.mockImplementation((...args: Parameters<typeof actualFsp.lstat>) => actualFsp.lstat(...args))
  mockCreateOpenAI.mockImplementation(() => ({ image: mockImageFactory }))
  mockCreateGoogle.mockImplementation(() => ({ image: mockImageFactory }))
  // 生成主流程/推送失败路径带留痕日志：静默避免污染测试输出（不断言日志内容）
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

afterEach(async () => {
  vi.restoreAllMocks()
  await rmWithRetry(workspaceRoot)
})

// ---------------------------------------------------------------------------
// 任务注册表
// ---------------------------------------------------------------------------

describe('任务注册表（register/cancel/unregister）', () => {
  it('取消未注册任务返回 false', () => {
    expect(cancelImageTask('ghost-task', 'n1')).toBe(false)
  })

  it('取消已注册任务返回 true 且触发 abort', () => {
    const controller = new AbortController()
    registerImageTask('t1', controller, 'n1')
    expect(controller.signal.aborted).toBe(false)
    expect(cancelImageTask('t1', 'n1')).toBe(true)
    expect(controller.signal.aborted).toBe(true)
  })

  it('跨小说取消被拒绝：不 abort 且返回 false（注册表按 novelId 隔离）', () => {
    const controller = new AbortController()
    registerImageTask('t-cross', controller, 'n1')
    expect(cancelImageTask('t-cross', 'n2')).toBe(false)
    expect(controller.signal.aborted).toBe(false)
    unregisterImageTask('t-cross')
  })

  it('同 ID 重复注册覆盖旧条目：取消只作用最新 controller', () => {
    const oldController = new AbortController()
    const newController = new AbortController()
    registerImageTask('t2', oldController, 'n1')
    registerImageTask('t2', newController, 'n1')
    expect(cancelImageTask('t2', 'n1')).toBe(true)
    expect(newController.signal.aborted).toBe(true)
    expect(oldController.signal.aborted).toBe(false)
    unregisterImageTask('t2')
  })

  it('注销后再次取消返回 false；注销未注册 ID 静默', () => {
    const controller = new AbortController()
    registerImageTask('t3', controller, 'n1')
    unregisterImageTask('t3')
    expect(cancelImageTask('t3', 'n1')).toBe(false)
    expect(() => unregisterImageTask('never-registered')).not.toThrow()
  })
})

// ---------------------------------------------------------------------------
// IMAGE_GENERATED 推送
// ---------------------------------------------------------------------------

describe('emitGeneratedImages', () => {
  const files = [{ path: '设计/封面设计/封面-1.png', mediaType: 'image/png', bytes: 3 }]

  it('管理器未挂接时仅留痕不抛错', () => {
    expect(() => emitGeneratedImages('n1', files, 'p1:m1', 'tool')).not.toThrow()
  })

  it('窗口可用时按 IMAGE_GENERATED 通道推送完整载荷', () => {
    const send = vi.fn()
    const wm = { getWebContents: vi.fn(() => ({ send })) } as unknown as WindowManager
    attachImageWindowManager(wm)
    emitGeneratedImages('n1', files, 'p1:m1', 'panel')
    expect(wm.getWebContents).toHaveBeenCalledWith('n1')
    expect(send).toHaveBeenCalledWith(C().ipcChannels.IMAGE_GENERATED, { novelId: 'n1', files, model: 'p1:m1', source: 'panel' })
  })

  it('窗口未打开（getWebContents 返回 null）时跳过推送', () => {
    const wm = { getWebContents: vi.fn(() => null) } as unknown as WindowManager
    attachImageWindowManager(wm)
    expect(() => emitGeneratedImages('n1', files, 'p1:m1', 'tool')).not.toThrow()
    expect(wm.getWebContents).toHaveBeenCalledWith('n1')
  })

  it('推送过程抛错被吞掉（产物已落盘，推送失败不构成生成失败）', () => {
    const wm = { getWebContents: vi.fn(() => { throw new Error('窗口已销毁') }) } as unknown as WindowManager
    attachImageWindowManager(wm)
    expect(() => emitGeneratedImages('n1', files, 'p1:m1', 'tool')).not.toThrow()

    const sendThrows = { getWebContents: vi.fn(() => ({ send: () => { throw new Error('send 失败') } })) } as unknown as WindowManager
    attachImageWindowManager(sendThrows)
    expect(() => emitGeneratedImages('n1', files, 'p1:m1', 'tool')).not.toThrow()
  })
})

// ---------------------------------------------------------------------------
// 配置解析（auth 键名 / 已配置模型清单）
// ---------------------------------------------------------------------------

describe('imageAuthKey / listConfiguredImageModels / hasImageModelConfigured', () => {
  it('auth 键名为 image:<providerId>', () => {
    expect(imageAuthKey('p1')).toBe('image:p1')
  })

  it('列出已配置图像模型（models.json 路径为 agentDir + paths.modelsFile）', async () => {
    const result = await listConfiguredImageModels('/agent')
    expect(mockReadModelsFile).toHaveBeenCalledWith(join('/agent', C().paths.modelsFile))
    expect(result).toEqual([
      { providerId: 'p1', providerName: '图像服务甲', modelId: 'm1', label: '模型一' },
      { providerId: 'g1', providerName: 'Gemini 服务', modelId: 'gemini-img', label: 'gemini-img' }
    ])
  })

  it('损坏供应商/模型条目被过滤，空白名称回退 ID', async () => {
    mockReadModelsFile.mockResolvedValue({
      providers: [],
      imageProviders: [
        null,
        { id: '' },
        { id: 123 },
        { id: 'px', name: '  ' },
        { id: 'py', name: '有名', models: null },
        { id: 'pz', models: [null, { id: '' }, { id: 5 }, { id: 'ok', label: '   ' }] }
      ]
    } as unknown as ModelsFile)
    await expect(listConfiguredImageModels('/agent')).resolves.toEqual([
      { providerId: 'pz', providerName: 'pz', modelId: 'ok', label: 'ok' }
    ])
  })

  it('imageProviders 段缺失时清单为空', async () => {
    mockReadModelsFile.mockResolvedValue({ providers: [] } as unknown as ModelsFile)
    await expect(listConfiguredImageModels('/agent')).resolves.toEqual([])
    await expect(hasImageModelConfigured('/agent')).resolves.toBe(false)
  })

  it('hasImageModelConfigured：须同时具备 Base URL、模型 ID、默认模型与 API Key 才为 true', async () => {
    // 完整配置：OpenAI 兼容供应商 + baseUrl + model + default + key
    await expect(hasImageModelConfigured('/agent')).resolves.toBe(true)

    // 缺默认模型（有模型条目但未设 defaultImageModelId）→ 不注入
    mockReadModelsFile.mockResolvedValue({ ...modelsFile(), defaultImageModelId: null } as unknown as ModelsFile)
    await expect(hasImageModelConfigured('/agent')).resolves.toBe(false)

    // 默认引用悬空 → 不注入
    mockReadModelsFile.mockResolvedValue({ ...modelsFile(), defaultImageModelId: 'p1:ghost' } as unknown as ModelsFile)
    await expect(hasImageModelConfigured('/agent')).resolves.toBe(false)

    // OpenAI 兼容供应商缺 Base URL → 不注入
    mockReadModelsFile.mockResolvedValue({
      providers: [],
      imageProviders: [{ id: 'p1', api: 'openai-images', models: [{ id: 'm1' }] }],
      defaultImageModelId: 'p1:m1'
    } as unknown as ModelsFile)
    await expect(hasImageModelConfigured('/agent')).resolves.toBe(false)

    // 未保存 API Key → 不注入
    mockReadModelsFile.mockResolvedValue(modelsFile())
    mockLoadAuthMap.mockResolvedValue({})
    await expect(hasImageModelConfigured('/agent')).resolves.toBe(false)

    // Google 协议可留空 Base URL，但同样需要密钥与默认模型
    mockReadModelsFile.mockResolvedValue({
      providers: [],
      imageProviders: [{ id: 'g1', api: 'google-generative-ai', models: [{ id: 'gemini-img' }] }],
      defaultImageModelId: 'g1:gemini-img'
    } as unknown as ModelsFile)
    mockLoadAuthMap.mockResolvedValue({ 'image:g1': 'cipher-g1' })
    await expect(hasImageModelConfigured('/agent')).resolves.toBe(true)

    // 空模型清单 → 不注入
    mockReadModelsFile.mockResolvedValue({ providers: [], imageProviders: [{ id: 'p1', api: 'openai-images', models: [] }] } as unknown as ModelsFile)
    await expect(hasImageModelConfigured('/agent')).resolves.toBe(false)

    // 凭据文件读取失败 → 视为未配置，不抛异常（工具不可见由调用方按缺省处理）
    mockReadModelsFile.mockResolvedValue(modelsFile())
    mockLoadAuthMap.mockRejectedValueOnce(new Error('auth.json 损坏'))
    await expect(hasImageModelConfigured('/agent')).resolves.toBe(false)
  })
})

describe('resolveImageModelRef 补充边界', () => {
  it('imageProviders 段缺失时抛「已配置模型：无」', () => {
    expect(() => resolveImageModelRef({ providers: [], defaultImageModelId: 'p1:m1' } as unknown as ModelsFile, 'p1:m1'))
      .toThrow('已配置模型：无')
  })

  it('供应商存在但 models 段缺失时抛模型不存在', () => {
    const models = { providers: [], imageProviders: [{ id: 'p1', api: 'openai-images' }] } as unknown as ModelsFile
    expect(() => resolveImageModelRef(models, 'p1:m1')).toThrow('图像模型不存在：p1:m1')
  })

  it('供应商数组含 null 条目不抛 TypeError', () => {
    const models = { providers: [], imageProviders: [null, { id: 'p1', api: 'openai-images', models: [{ id: 'm1' }] }], defaultImageModelId: null } as unknown as ModelsFile
    expect(resolveImageModelRef(models, 'p1:m1').fullId).toBe('p1:m1')
    expect(() => resolveImageModelRef(models, 'ghost:m1')).toThrow('图像模型不存在')
  })
})

// ---------------------------------------------------------------------------
// 书名/作者名单一解析点（记录展示名 + 两级作者名回退）
// ---------------------------------------------------------------------------

describe('getEffectiveNovelMeta', () => {
  it('书名取记录展示名、作者名单本优先（均 trim）', async () => {
    mockReadAppConfigStrict.mockResolvedValue(appConfig({
      novels: [{ id: 'n1', name: '  小说一  ', path: '/ws/n1', author: '  墨客  ' }]
    }))
    await expect(getEffectiveNovelMeta('n1')).resolves.toEqual({ title: '小说一', author: '墨客' })
  })

  it('单本 author 空白时回退全局 defaultAuthorName；展示名空白回退占位名', async () => {
    mockReadAppConfigStrict.mockResolvedValue(appConfig({
      novels: [{ id: 'n1', name: '   ', path: '/ws/n1', author: '   ' }],
      defaultAuthorName: '  默认作者  '
    }))
    await expect(getEffectiveNovelMeta('n1')).resolves.toEqual({ title: C().app.untitledNovelName, author: '默认作者' })
  })

  it('两级作者名均空返回空串作者名；记录缺失/全局会话返回 null', async () => {
    mockReadAppConfigStrict.mockResolvedValue(appConfig({ novels: [null, { id: 'other', name: '他书', path: '/ws/other' }], defaultAuthorName: '  ' }))
    await expect(getEffectiveNovelMeta('n1')).resolves.toBeNull()
    await expect(getEffectiveNovelMeta(C().globalAssistant.sessionId)).resolves.toBeNull()
    mockReadAppConfigStrict.mockResolvedValue(appConfig({ novels: [{ id: 'n1', name: '小说一', path: '/ws/n1' }], defaultAuthorName: '  ' }))
    await expect(getEffectiveNovelMeta('n1')).resolves.toEqual({ title: '小说一', author: '' })
  })

  it('配置读取失败降级 null 不抛错', async () => {
    mockReadAppConfigStrict.mockRejectedValue(new Error('配置损坏'))
    await expect(getEffectiveNovelMeta('n1')).resolves.toBeNull()
  })
})

// ---------------------------------------------------------------------------
// 落盘纯函数补充分支
// ---------------------------------------------------------------------------

describe('buildImageFileName / assertSafeOutputDir 补充分支', () => {
  it('模板不含扩展名时直接追加映射扩展名', () => {
    expect(buildImageFileName('封面-{timestamp}', 1712345678901, 'image/png', 0, 1)).toBe('封面-1712345678901.png')
  })

  it('拒绝内嵌 \\0 的输出目录', () => {
    expect(() => assertSafeOutputDir('设计\0/封面')).toThrow('图片输出目录无效')
  })

  it('文件名模板产出非法名（含分隔符 / 冒号 / 非法字符 / 纯点号）一律拒绝', () => {
    const original = C()
    // 模板里的分隔符会让产物名越出输出目录；冒号/备用数据流/非法字符/纯点号同理
    for (const template of ['封面/{timestamp}.png', '封面\\{timestamp}.png', '封面:{timestamp}.png', '{timestamp}*']) {
      setAppConstants({ ...original, imageGeneration: { ...original.imageGeneration, fileNameTemplate: template } })
      expect(() => buildImageFileName(template, 1712345678901, 'image/png', 0, 1)).toThrow('图片文件名无效')
    }
    // 正常模板仍产出合法名（守卫不误伤）
    setAppConstants(original)
    expect(buildImageFileName(original.imageGeneration.fileNameTemplate, 1712345678901, 'image/png', 0, 1)).toMatch(/\.png$/)
  })
})

describe('collectImageModelRefs 引用清单', () => {
  it('列出全部 providerId:modelId 引用（默认图像模型自动补位与悬空引用判定共用同一枚举）', () => {
    expect(collectImageModelRefs(modelsFile())).toEqual(['p1:m1', 'g1:gemini-img'])
  })

  it('imageProviders 段缺失或条目全损坏时为空清单', () => {
    expect(collectImageModelRefs({ providers: [] } as unknown as ModelsFile)).toEqual([])
    expect(collectImageModelRefs({
      providers: [],
      imageProviders: [null, { id: '' }, { id: 'px', models: null }, { id: 'py', models: [{ id: 5 }] }],
    } as unknown as ModelsFile)).toEqual([])
  })
})

// ---------------------------------------------------------------------------
// generateImages 主流程
// ---------------------------------------------------------------------------

describe('generateImages 参数与前置校验', () => {
  it('提示词缺失或纯空白抛中文错误', async () => {
    await expect(generateImages({ novelId: 'n1', prompt: '   ' })).rejects.toThrow('图片生成提示词不能为空')
    await expect(generateImages({ novelId: 'n1', prompt: undefined as unknown as string })).rejects.toThrow('图片生成提示词不能为空')
  })

  it('工作空间未初始化抛统一中文提示', async () => {
    mockGetWorkspaceRoot.mockResolvedValue(null)
    await expect(generateImages({ novelId: 'n1', prompt: '一幅封面' })).rejects.toThrow(C().uiMessages.workspaceNotReady)
  })

  it('小说记录不存在 / path 非法抛中文错误', async () => {
    await expect(generateImages({ novelId: 'ghost', prompt: '一幅封面' })).rejects.toThrow('小说记录不存在：ghost')
    mockReadAppConfigStrict.mockResolvedValue(appConfig({ novels: [{ id: 'n1', path: '' }] }))
    await expect(generateImages({ novelId: 'n1', prompt: '一幅封面' })).rejects.toThrow('小说记录不存在：n1')
    mockReadAppConfigStrict.mockResolvedValue(appConfig({ novels: [{ id: 'n1', path: 42 }] }))
    await expect(generateImages({ novelId: 'n1', prompt: '一幅封面' })).rejects.toThrow('小说记录不存在：n1')
  })

  it('小说路径必须为工作空间根直接子目录（自身/上级/嵌套均拒绝）', async () => {
    const withPath = (path: string) => mockReadAppConfigStrict.mockResolvedValue(appConfig({ novels: [{ id: 'n1', path }] }))
    const rejected = '小说工作空间路径必须是全局工作空间根目录的直接子目录'
    withPath(workspaceRoot)
    await expect(generateImages({ novelId: 'n1', prompt: '一幅封面' })).rejects.toThrow(rejected)
    withPath(join(workspaceRoot, '..', 'elsewhere', 'n1'))
    await expect(generateImages({ novelId: 'n1', prompt: '一幅封面' })).rejects.toThrow(rejected)
    withPath(join(workspaceRoot, 'sub', 'n1'))
    await expect(generateImages({ novelId: 'n1', prompt: '一幅封面' })).rejects.toThrow(rejected)
    expect(mockGenerateImage).not.toHaveBeenCalled()
  })

  it('小说目录是工作空间内的目录链接/junction：逐段 lstat 拒绝，cwd 不成立', async () => {
    // 记录 path 词法上是根的直接子目录，真实身份在根外：canonical 围栏逐段拒链接
    const outside = mkdtempSync(join(tmpdir(), 'inkmind-image-outside-'))
    try {
      writeFileSync(join(outside, 'x.txt'), 'X', 'utf-8')
      const linkName = 'n1-link'
      symlinkSync(outside, join(workspaceRoot, linkName), 'junction')
      mockReadAppConfigStrict.mockResolvedValue(appConfig({ novels: [{ id: linkName, path: join(workspaceRoot, linkName) }] }))
      await expect(generateImages({ novelId: linkName, prompt: '一幅封面' })).rejects.toThrow('路径包含链接，已拒绝')
      expect(mockGenerateImage).not.toHaveBeenCalled()
      expect(mockMkdir).not.toHaveBeenCalled()
    } finally {
      await rmWithRetry(outside)
    }
  })

  it('小说目录名与小说 ID 不一致：canonical 守卫的一致性裁决拒绝', async () => {
    mockReadAppConfigStrict.mockResolvedValue(appConfig({ novels: [{ id: 'n1', path: join(workspaceRoot, 'n2') }] }))
    await expect(generateImages({ novelId: 'n1', prompt: '一幅封面' })).rejects.toThrow('小说工作空间路径与小说 ID 不一致')
    expect(mockGenerateImage).not.toHaveBeenCalled()
  })

  it('size 不在白名单抛中文错误并列出可选值', async () => {
    await expect(generateImages({ novelId: 'n1', prompt: '一幅封面', size: '999x999' }))
      .rejects.toThrow(`图片尺寸无效：999x999（可选：${C().imageGeneration.sizePresets.join('、')}）`)
  })

  it('OpenAI 官方参数非法值统一中文拒绝（质量/压缩率/用户标识/封面开关）', async () => {
    await expect(generateImages({ novelId: 'n1', prompt: '一幅封面', quality: 'ultra' as never }))
      .rejects.toThrow('图片质量参数无效：ultra（可选：auto、low、medium、high、xhigh、max、standard、hd）')
    await expect(generateImages({ novelId: 'n1', prompt: '一幅封面', outputCompression: 101 }))
      .rejects.toThrow('输出压缩率参数无效（须为 0-100 的整数）')
    await expect(generateImages({ novelId: 'n1', prompt: '一幅封面', user: 'u'.repeat(257) }))
      .rejects.toThrow('用户标识参数无效')
    await expect(generateImages({ novelId: 'n1', prompt: '一幅封面', coverText: 'yes' as never }))
      .rejects.toThrow('封面文字开关参数无效')
    expect(mockGenerateImage).not.toHaveBeenCalled()
  })

  it('n 非整数/越界抛中文错误；缺省按 1 张', async () => {
    await expect(generateImages({ novelId: 'n1', prompt: '一幅封面', n: 1.5 })).rejects.toThrow('生成张数无效：1.5')
    await expect(generateImages({ novelId: 'n1', prompt: '一幅封面', n: 0 })).rejects.toThrow('生成张数无效：0')
    await expect(generateImages({ novelId: 'n1', prompt: '一幅封面', n: C().imageGeneration.maxCandidates + 1 }))
      .rejects.toThrow(`生成张数无效：${C().imageGeneration.maxCandidates + 1}（1-${C().imageGeneration.maxCandidates}）`)
    mockGeneratedResult()
    await generateImages({ novelId: 'n1', prompt: '一幅封面' })
    expect(mockGenerateImage.mock.calls[0][0].n).toBe(1)
  })

  it('API Key 未配置抛中文引导错误；配置后经解密传入供应商工厂', async () => {
    mockLoadAuthMap.mockResolvedValue({})
    await expect(generateImages({ novelId: 'n1', prompt: '一幅封面' }))
      .rejects.toThrow('图像供应商 p1 未配置 API Key，请到 设置 → 模型工具 → 图像生成与编辑工具 中填写')
    expect(mockLoadAuthMap).toHaveBeenCalledWith(join(workspaceRoot, INKMIND_DIR))

    mockLoadAuthMap.mockResolvedValue({ 'image:p1': 'cipher-1' })
    mockGeneratedResult()
    await generateImages({ novelId: 'n1', prompt: '一幅封面' })
    expect(mockDecrypt).toHaveBeenCalledWith('cipher-1')
    expect(mockCreateOpenAI).toHaveBeenCalledWith(expect.objectContaining({ apiKey: 'key-of-cipher-1' }))
  })
})

describe('generateImages openai-images 协议分支', () => {
  it('成功生成：SDK 入参组装、产物落盘缺省目录并返回相对路径清单', async () => {
    mockGeneratedResult([png([7, 8, 9])])
    const outcome = await generateImages({ novelId: 'n1', prompt: '一幅封面', size: '1024x1024', seed: 42 })

    expect(mockCreateOpenAI).toHaveBeenCalledWith({
      baseURL: 'https://api.example.com/v1',
      apiKey: 'key-of-cipher-1',
      fetch: expect.any(Function)
    })
    expect(mockImageFactory).toHaveBeenCalledWith('m1')
    const sdkArg = mockGenerateImage.mock.calls[0][0]
    expect(sdkArg.n).toBe(1)
    expect(sdkArg.size).toBe('1024x1024')
    expect(sdkArg.seed).toBe(42)
    expect(sdkArg.maxImagesPerCall).toBeUndefined()
    expect(sdkArg.abortSignal).toBeInstanceOf(AbortSignal)
    // 提示词 = 原提示词 + 书名（记录展示名）模板 + 作者名（单本 author 解析）模板
    expect(sdkArg.prompt).toBe(`一幅封面\n\n${C().imageGeneration.titleInstructionTemplate.replaceAll('{title}', '小说一')}\n\n${C().imageGeneration.authorInstructionTemplate.replaceAll('{author}', '墨客')}`)

    const outputAbs = join(novelDir, C().imageGeneration.outputDir)
    expect(mockMkdir).toHaveBeenCalledWith(outputAbs, { recursive: true })
    expect(mockWriteFile).toHaveBeenCalledTimes(1)
    expect(mockWriteFile.mock.calls[0][0]).toBe(join(outputAbs, outcome.files[0].path.split('/').pop()!))
    // 产物名带 <时间戳>-<随机后缀>（同毫秒并发生成不撞名）
    expect(outcome.files[0].path).toMatch(/^设计\/封面设计\/封面-\d+-[0-9a-f]{8}\.png$/)
    expect(outcome.files[0]).toMatchObject({ mediaType: 'image/png', bytes: 11 })
    expect(outcome.model).toBe('p1:m1')
    expect(outcome.warnings).toEqual([])
  })

  it('显式 title/author 优先；显式空 author 触发作者名门禁；缺省项回退记录元信息', async () => {
    mockGeneratedResult()
    await generateImages({ novelId: 'n1', prompt: '一幅封面', author: '  自定义  ' })
    // title 缺省回退记录展示名；author 取显式值
    expect(mockGenerateImage.mock.calls[0][0].prompt)
      .toBe(`一幅封面\n\n${C().imageGeneration.titleInstructionTemplate.replaceAll('{title}', '小说一')}\n\n${C().imageGeneration.authorInstructionTemplate.replaceAll('{author}', '自定义')}`)

    // 显式空 author 覆盖记录作者名 → 门禁拒绝（封面必须可渲染作者名）
    await expect(generateImages({ novelId: 'n1', prompt: '一幅封面', title: '星海', author: '' }))
      .rejects.toThrow(C().imageGeneration.authorRequiredMessage)
  })

  it('headers 配置时透传供应商工厂；Base URL 缺失/空白抛中文错误', async () => {
    const withProvider = (provider: Record<string, unknown>) => {
      mockReadModelsFile.mockResolvedValue({
        providers: [],
        imageProviders: [provider],
        defaultImageModelId: 'p1:m1'
      } as unknown as ModelsFile)
    }
    withProvider({ id: 'p1', api: 'openai-images', baseUrl: ' https://api.example.com/v1 ', headers: { 'X-H': 'v' }, models: [{ id: 'm1' }] })
    mockGeneratedResult()
    await generateImages({ novelId: 'n1', prompt: '一幅封面' })
    expect(mockCreateOpenAI).toHaveBeenCalledWith({
      baseURL: 'https://api.example.com/v1',
      apiKey: 'key-of-cipher-1',
      fetch: expect.any(Function),
      headers: { 'X-H': 'v' }
    })

    withProvider({ id: 'p1', api: 'openai-images', models: [{ id: 'm1' }] })
    await expect(generateImages({ novelId: 'n1', prompt: '一幅封面' })).rejects.toThrow('图像供应商 p1 未配置 Base URL')
    withProvider({ id: 'p1', api: 'openai-images', baseUrl: '   ', models: [{ id: 'm1' }] })
    await expect(generateImages({ novelId: 'n1', prompt: '一幅封面' })).rejects.toThrow('图像供应商 p1 未配置 Base URL')
    expect(mockCreateGoogle).not.toHaveBeenCalled()
  })

  it('参考图读盘转字节入 prompt 对象形态（图生图）', async () => {
    const abs = seedReferenceFile('素材/参考.png')
    mockReadFileFs.mockResolvedValue(PNG_BYTES)
    mockGeneratedResult()
    await generateImages({ novelId: 'n1', prompt: '一幅封面', referencePaths: ['素材/参考.png'] })
    expect(mockReadFileFs).toHaveBeenCalledWith(abs)
    const sdkArg = mockGenerateImage.mock.calls[0][0]
    expect(sdkArg.prompt).toEqual({
      text: expect.stringContaining('一幅封面'),
      images: [new Uint8Array(PNG_BYTES)]
    })
  })

  it('参考图字节不具图像签名：拒绝外发，不发起生成请求', async () => {
    const abs = seedReferenceFile('素材/伪装.png', Buffer.from([1, 2, 3]))
    mockReadFileFs.mockResolvedValue(Buffer.from([1, 2, 3]))
    mockGeneratedResult()
    await expect(generateImages({ novelId: 'n1', prompt: '一幅封面', referencePaths: ['素材/伪装.png'] }))
      .rejects.toThrow('参考图不是受支持的图像文件：素材/伪装.png')
    expect(mockReadFileFs).toHaveBeenCalledWith(abs)
    expect(mockGenerateImage).not.toHaveBeenCalled()
  })

  it('参考图经工作空间内目录链接/junction 指向根外：canonical 围栏逐段拒链接', async () => {
    // 词法仍在小说工作空间内，真实身份在根外：链接身份由逐段 lstat 裁决，不得读盘外发
    const outside = mkdtempSync(join(tmpdir(), 'inkmind-image-ref-outside-'))
    try {
      writeFileSync(join(outside, 'secret.png'), PNG_BYTES)
      symlinkSync(outside, join(novelDir, '素材链接'), 'junction')
      mockReadFileFs.mockResolvedValue(PNG_BYTES)
      mockGeneratedResult()
      await expect(generateImages({ novelId: 'n1', prompt: '一幅封面', referencePaths: ['素材链接/secret.png'] }))
        .rejects.toThrow('路径包含链接，已拒绝')
      expect(mockReadFileFs).not.toHaveBeenCalled()
      expect(mockGenerateImage).not.toHaveBeenCalled()
    } finally {
      await rmWithRetry(outside)
    }
  })

  it('参考图不存在：读盘前判定即拒绝，不发起读盘与生成（文案带相对路径不泄露绝对路径）', async () => {
    mockReadFileFs.mockResolvedValue(PNG_BYTES)
    mockGeneratedResult()
    const failure = generateImages({ novelId: 'n1', prompt: '一幅封面', referencePaths: ['素材/根本没有.png'] })
    await expect(failure).rejects.toThrow('参考图读取失败：素材/根本没有.png（文件不存在或不可读）')
    // 错误文案只带工作空间相对路径：本机绝对路径不得直达渲染层
    await failure.catch((err: Error) => {
      expect(err.message).not.toContain(novelDir)
    })
    expect(mockReadFileFs).not.toHaveBeenCalled()
    expect(mockGenerateImage).not.toHaveBeenCalled()
  })

  it('参考图路径守卫：绝对路径/遍历段/.inkmind/空串与 \\0 全部拒绝', async () => {
    const rejected: Array<[string, string]> = [
      ['/素材/参考.png', '参考图必须是工作空间内的相对路径'],
      ['C:\\素材.png', '参考图必须是工作空间内的相对路径'],
      ['../逃逸.png', '参考图路径无效（禁止路径遍历与 .inkmind 目录）'],
      ['.inkmind/secret.png', '参考图路径无效（禁止路径遍历与 .inkmind 目录）'],
      ['   ', '参考图路径无效'],
      ['素材\0.png', '参考图路径无效']
    ]
    for (const [referencePath, message] of rejected) {
      await expect(generateImages({ novelId: 'n1', prompt: '一幅封面', referencePaths: [referencePath] })).rejects.toThrow(message)
    }
    expect(mockReadFileFs).not.toHaveBeenCalled()
  })

  it('参考图路径归一（. 段与反斜杠折叠）后读盘', async () => {
    const abs = seedReferenceFile('素材/参考.png')
    mockReadFileFs.mockResolvedValue(PNG_BYTES)
    mockGeneratedResult()
    await generateImages({ novelId: 'n1', prompt: '一幅封面', referencePaths: ['./素材//参考.png'] })
    expect(mockReadFileFs).toHaveBeenCalledWith(abs)
  })

  it('win32 口径下 .InkMind 大小写变体被输出目录与参考图守卫一并拒绝（NTFS 大小写不敏感）', async () => {
    // dsh-tools 写黑名单 / file-ops assertNotConfigPath 同口径：win32 归一小写比较，
    // 变体不得把产物写进配置目录、也不得把内部状态文件读出作参考图外发
    const descriptor = Object.getOwnPropertyDescriptor(process, 'platform')!
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true })
    try {
      for (const variant of ['.InkMind', '.INKMIND', '.inkmind']) {
        expect(() => assertSafeOutputDir(`${variant}/covers`)).toThrow('图片输出目录不得指向应用配置目录（.inkmind）')
        expect(() => assertSafeOutputDir(`设计/${variant}/x`)).toThrow('图片输出目录不得指向应用配置目录（.inkmind）')
        await expect(generateImages({ novelId: 'n1', prompt: '一幅封面', referencePaths: [`${variant}/secret.png`] }))
          .rejects.toThrow('参考图路径无效（禁止路径遍历与 .inkmind 目录）')
      }
      expect(mockReadFileFs).not.toHaveBeenCalled()
    } finally {
      Object.defineProperty(process, 'platform', descriptor)
    }
  })

  it('非 win32 口径不做小写归一：.InkMind 是另一个目录，守卫不误伤（canonical 真实身份复核同样放行）', async () => {
    const descriptor = Object.getOwnPropertyDescriptor(process, 'platform')!
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true })
    try {
      // POSIX 文件系统大小写敏感：'.InkMind' 是另一个目录，守卫不误伤。
      // 变体置于 素材/ 之下（不与小说根下的 .inkmind 别名碰撞），canonical 真实身份复核也判定在界内
      expect(assertSafeOutputDir('.InkMind/covers')).toBe('.InkMind/covers')
      const abs = seedReferenceFile('素材/.InkMind/x.png')
      mockReadFileFs.mockResolvedValue(PNG_BYTES)
      mockGeneratedResult()
      await generateImages({ novelId: 'n1', prompt: '一幅封面', referencePaths: ['素材/.InkMind/x.png'] })
      expect(mockReadFileFs).toHaveBeenCalledWith(abs)
    } finally {
      Object.defineProperty(process, 'platform', descriptor)
    }
  })

  it("归一后为空的参考图路径（'./'、'.'）在守卫层拒绝，不落英文 EISDIR", async () => {
    for (const referencePath of ['./', '.', './/./']) {
      await expect(generateImages({ novelId: 'n1', prompt: '一幅封面', referencePaths: [referencePath] }))
        .rejects.toThrow('参考图路径无效')
    }
    expect(mockReadFileFs).not.toHaveBeenCalled()
  })

  it('参考图读盘失败包装中文错误，原始英文错误保留在 cause', async () => {
    seedReferenceFile('素材/缺失.png')
    const enoent = Object.assign(new Error(`ENOENT: no such file or directory, open '${join(novelDir, '素材', '缺失.png')}'`), { code: 'ENOENT' })
    mockReadFileFs.mockRejectedValue(enoent)
    const failure = generateImages({ novelId: 'n1', prompt: '一幅封面', referencePaths: ['素材/缺失.png'] })
    await expect(failure).rejects.toThrow('参考图读取失败：素材/缺失.png（文件不存在或不可读）')
    await failure.catch((err: Error) => { expect(err.cause).toBe(enoent) })
    expect(mockGenerateImage).not.toHaveBeenCalled()
  })

  it('多张参考图并行读取且保序（images 下标与 referencePaths 对齐）', async () => {
    seedReferenceFile('a.png')
    seedReferenceFile('b.png')
    const first = Buffer.from([...PNG_SIGNATURE, 1])
    const second = Buffer.from([...PNG_SIGNATURE, 2])
    let releaseFirst!: (value: Buffer) => void
    mockReadFileFs
      .mockImplementationOnce(() => new Promise<Buffer>(res => { releaseFirst = res }))
      .mockResolvedValueOnce(second)
    mockGeneratedResult()
    const pending = generateImages({ novelId: 'n1', prompt: '一幅封面', referencePaths: ['a.png', 'b.png'] })
    // 两次 readFile 均已发起（第一张挂起期间第二张已在读）——串行实现到不了这里；释放后仍按输入序拼装
    await vi.waitFor(() => expect(mockReadFileFs).toHaveBeenCalledTimes(2))
    releaseFirst(first)
    await pending
    expect(mockGenerateImage.mock.calls[0][0].prompt.images).toEqual([new Uint8Array(first), new Uint8Array(second)])
  })

  it('参考图数量超上限：先于读盘拒绝，不发起任何读盘与生成请求', async () => {
    mockGeneratedResult()
    const overflow = Array.from({ length: C().limits.externalPickMaxFileCount + 1 }, (_, index) => `素材/参考${index}.png`)
    await expect(generateImages({ novelId: 'n1', prompt: '一幅封面', referencePaths: overflow }))
      .rejects.toThrow(`参考图数量超出上限（最多 ${C().limits.externalPickMaxFileCount} 张）`)
    expect(mockReadFileFs).not.toHaveBeenCalled()
    expect(mockGenerateImage).not.toHaveBeenCalled()
  })

  it('参考图单文件超上限：读盘后按字节数拒绝，不发起生成请求', async () => {
    // 只需 byteLength 达标：allocUnsafe 免去 10MB 清零开销；签名仍须合法（签名复核先于体积复核）
    const oversized = Buffer.allocUnsafe(C().limits.externalPickMaxFileSize + 1)
    Buffer.from(PNG_SIGNATURE).copy(oversized)
    seedReferenceFile('素材/超大.png', oversized)
    mockReadFileFs.mockResolvedValue(oversized)
    mockGeneratedResult()
    await expect(generateImages({ novelId: 'n1', prompt: '一幅封面', referencePaths: ['素材/超大.png'] }))
      .rejects.toThrow(`参考图超出单文件大小上限（${C().limits.externalPickMaxFileSize} 字节）：素材/超大.png`)
    expect(mockGenerateImage).not.toHaveBeenCalled()
  })

  it('自定义 outputDir 生效，空白 outputDir 回退缺省目录', async () => {
    mockGeneratedResult()
    const outcome = await generateImages({ novelId: 'n1', prompt: '一幅封面', outputDir: ' 资产/封面 ' })
    expect(mockMkdir).toHaveBeenCalledWith(join(novelDir, '资产', '封面'), { recursive: true })
    expect(outcome.files[0].path.startsWith('资产/封面/')).toBe(true)
    expect(mockWriteFile.mock.calls[0][0]).toBe(join(novelDir, '资产', '封面', outcome.files[0].path.split('/')[2]))

    mockGeneratedResult()
    const fallback = await generateImages({ novelId: 'n1', prompt: '一幅封面', outputDir: '   ' })
    expect(fallback.files[0].path.startsWith(`${C().imageGeneration.outputDir}/`)).toBe(true)
  })

  it('outputDir 非法（路径遍历）抛中文错误', async () => {
    mockGeneratedResult()
    await expect(generateImages({ novelId: 'n1', prompt: '一幅封面', outputDir: '../逃逸' })).rejects.toThrow('路径遍历')
  })

  it('outputDir 被普通文件占位：canonical 守卫按「不是普通目录」中文拒绝（不落成英文 EEXIST）', async () => {
    const occupied = join(novelDir, '资产', '封面')
    mkdirSync(dirname(occupied), { recursive: true })
    writeFileSync(occupied, '不是目录', 'utf-8')
    mockGeneratedResult()
    await expect(generateImages({ novelId: 'n1', prompt: '一幅封面', outputDir: '资产/封面' }))
      .rejects.toThrow('路径不是普通目录')
    expect(mockWriteFile).not.toHaveBeenCalled()
  })

  it('供应商返回的图片字节无签名：拒绝落盘（不写无效产物）', async () => {
    mockGeneratedResult([{ uint8Array: new Uint8Array([1, 2, 3]), mediaType: 'image/png' }])
    await expect(generateImages({ novelId: 'n1', prompt: '一幅封面' })).rejects.toThrow('供应商返回的图片格式无效')
    expect(mockWriteFile).not.toHaveBeenCalled()
  })

  it('输出目标是已存在的目录（同名路径被目录占用）：拒绝覆盖，不写坏产物', async () => {
    // 落盘前 canonical 复查发现同名目标是目录：按「非普通文件」拒绝（不递归写穿目录）
    // 文件名含时间戳与随机后缀，改为用固定名模板让产物名可预测，再把该路径占位成目录
    const original = C()
    const dirPath = join(novelDir, C().imageGeneration.outputDir)
    setAppConstants({ ...original, imageGeneration: { ...original.imageGeneration, fileNameTemplate: '封面.png' } })
    try {
      mkdirSync(dirPath, { recursive: true })
      mkdirSync(join(dirPath, '封面.png'), { recursive: true })
      mockGeneratedResult([png()])
      await expect(generateImages({ novelId: 'n1', prompt: '一幅封面' })).rejects.toThrow('图片输出目标不是普通文件')
      expect(mockWriteFile).not.toHaveBeenCalled()
    } finally {
      setAppConstants(original)
    }
  })

  it('参考图签名确认：gif/webp/bmp/ico/svg 五类扩展名逐一命中与伪装形态拒绝', async () => {
    // hasConfirmedImageSignature 逐扩展名确认：合法签名放行、合法扩展名但签名不符拒绝
    const cases: Array<[string, Buffer]> = [
      ['素材/动图.gif', Buffer.from('GIF89a\u0001\u0002', 'latin1')],
      ['素材/旧动图.gif', Buffer.from('GIF87a\u0001\u0002', 'latin1')],
      ['素材/网页图.webp', webpBytes()],
      ['素材/位图.bmp', Buffer.from([0x42, 0x4d, 1, 2])],
      ['素材/图标.ico', Buffer.from([0x00, 0x00, 0x01, 0x00, 3])],
      ['素材/矢量.svg', Buffer.from('<svg xmlns="x"></svg>', 'utf-8')],
      ['素材/带声明.svg', Buffer.from('<?xml version="1.0"?>\n<svg/>', 'utf-8')],
    ]
    for (const [relPath, bytes] of cases) {
      seedReferenceFile(relPath, bytes)
      mockReadFileFs.mockResolvedValue(bytes)
      mockGeneratedResult()
      const outcome = await generateImages({ novelId: 'n1', prompt: '一幅封面', referencePaths: [relPath] })
      expect(outcome.files).toHaveLength(1)
    }

    // 合法扩展名但签名不符：拒绝外发（伪装成图片的任意字节不得进请求体）
    for (const [relPath, bytes] of [
      ['素材/假动图.gif', Buffer.from('GIF88a', 'latin1')],
      ['素材/假矢量.svg', Buffer.from('<html></html>', 'utf-8')],
      ['素材/假图标.ico', Buffer.from([0x00, 0x00, 0x02, 0x00])],
      ['素材/假位图.bmp', Buffer.from([0x42, 0x4e])],
    ] as Array<[string, Buffer]>) {
      seedReferenceFile(relPath, bytes)
      mockReadFileFs.mockResolvedValue(bytes)
      mockGeneratedResult()
      await expect(generateImages({ novelId: 'n1', prompt: '一幅封面', referencePaths: [relPath] }))
        .rejects.toThrow(`参考图不是受支持的图像文件：${relPath}`)
    }
  })

  it('参考图是目录（非普通文件）：按读取失败拒绝，不把目录内容外发', async () => {
    // 扩展名合法但目标是目录：canonical 围栏先判非普通文件，读盘层不介入
    mkdirSync(join(novelDir, '素材', '假参考.png'), { recursive: true })
    mockReadFileFs.mockResolvedValue(PNG_BYTES)
    mockGeneratedResult()

    await expect(generateImages({ novelId: 'n1', prompt: '一幅封面', referencePaths: ['素材/假参考.png'] }))
      .rejects.toThrow('路径不是普通文件')
    expect(mockReadFileFs).not.toHaveBeenCalled()
    expect(mockGenerateImage).not.toHaveBeenCalled()
  })

  it('参考图在校验后被换成链接：读盘层 TOCTOU 复核拦截，原因保留在 cause', async () => {
    // canonical 围栏（同步 lstatSync）放行后，条目在读盘前被换成链接：
    // 读盘层的 lstat 复核必须独立拦截，不得把链接目标内容外发
    const relPath = '素材/被换.png'
    const abs = seedReferenceFile(relPath, PNG_BYTES)
    mockLstat.mockImplementation(async (target: Parameters<typeof actualFsp.lstat>[0]) => {
      const info = await actualFsp.lstat(target)
      if (String(target) === abs) {
        return { ...info, isSymbolicLink: () => true, isFile: () => false } as typeof info
      }
      return info
    })
    mockReadFileFs.mockResolvedValue(PNG_BYTES)
    mockGeneratedResult()

    const failure = generateImages({ novelId: 'n1', prompt: '一幅封面', referencePaths: [relPath] })
    await expect(failure).rejects.toThrow(`参考图读取失败：${relPath}（文件不存在或不可读）`)
    await failure.catch((err: Error) => { expect((err.cause as Error).message).toBe('参考图不是普通文件') })
    expect(mockReadFileFs).not.toHaveBeenCalled()
    expect(mockGenerateImage).not.toHaveBeenCalled()
  })

  it('参考图扩展名在白名单内但无签名规则（tiff 等）：按非受支持图像拒绝', async () => {
    // allowedExtensions 取自 mediaTypes 值集（白名单），而 hasConfirmedImageSignature
    // 只对有签名规则的扩展名返回 true；无规则者一律落到 return false 拒绝（fail-closed）
    const original = C()
    setAppConstants({
      ...original,
      imageGeneration: { ...original.imageGeneration, mediaTypes: { ...original.imageGeneration.mediaTypes, 'image/tiff': '.tiff' } },
    })
    try {
      const bytes = Buffer.from([0x49, 0x49, 0x2a, 0x00])
      seedReferenceFile('素材/位图.tiff', bytes)
      mockReadFileFs.mockResolvedValue(bytes)
      mockGeneratedResult()

      await expect(generateImages({ novelId: 'n1', prompt: '一幅封面', referencePaths: ['素材/位图.tiff'] }))
        .rejects.toThrow('参考图不是受支持的图像文件：素材/位图.tiff')
      expect(mockGenerateImage).not.toHaveBeenCalled()
    } finally {
      setAppConstants(original)
    }
  })

  it('参考图读取后消失（lstat 通过但读盘 ENOENT）：按读取失败包装中文错误', async () => {
    const relPath = '素材/瞬时.png'
    seedReferenceFile(relPath, PNG_BYTES)
    const enoent = Object.assign(new Error(`ENOENT: no such file or directory, open '${join(novelDir, '素材', '瞬时.png')}'`), { code: 'ENOENT' })
    mockReadFileFs.mockRejectedValueOnce(enoent).mockResolvedValue(PNG_BYTES)
    mockGeneratedResult()

    // 首次读盘（第一张参考图）失败 → 整体拒绝；第二张的解析虽已发起但 Promise.all 短路上抛
    await expect(generateImages({ novelId: 'n1', prompt: '一幅封面', referencePaths: [relPath] }))
      .rejects.toThrow(`参考图读取失败：${relPath}（文件不存在或不可读）`)
    expect(mockGenerateImage).not.toHaveBeenCalled()
  })

  it('多张产物共享时间戳并按序追加 -1/-2 序号', async () => {
    mockGeneratedResult([png([1]), png([2, 2], 'image/jpeg')])
    const outcome = await generateImages({ novelId: 'n1', prompt: '一幅封面', n: 2 })
    expect(outcome.files).toHaveLength(2)
    expect(outcome.files[0].path).toMatch(/封面-\d+-[0-9a-f]{8}-1\.png$/)
    expect(outcome.files[1].path).toMatch(/封面-\d+-[0-9a-f]{8}-2\.jpg$/)
    // 共享同一生成时刻时间戳（文件名中段一致）
    const timestampOf = (path: string) => /封面-(\d+)-[0-9a-f]{8}-\d+\./.exec(path)?.[1]
    expect(timestampOf(outcome.files[0].path)).toBe(timestampOf(outcome.files[1].path))
    expect(mockWriteFile).toHaveBeenCalledTimes(2)
  })
})

describe('generateImages google-generative-ai 协议分支', () => {
  const googleReq = (extra: Record<string, unknown> = {}) =>
    generateImages({ novelId: 'n1', prompt: '一幅封面', modelId: 'g1:gemini-img', ...extra })

  it('成功生成：官方端点缺省（无 baseURL 键）、maxImagesPerCall=1、size 换算宽高比 2:3', async () => {
    mockGeneratedResult()
    const outcome = await googleReq({ size: '1024x1536' })
    expect(mockCreateGoogle).toHaveBeenCalledWith({ apiKey: 'key-of-cipher-g1' })
    expect(mockImageFactory).toHaveBeenCalledWith('gemini-img')
    const sdkArg = mockGenerateImage.mock.calls[0][0]
    expect(sdkArg.maxImagesPerCall).toBe(1)
    expect(sdkArg.aspectRatio).toBe('2:3')
    expect(sdkArg.size).toBeUndefined()
    expect(outcome.model).toBe('g1:gemini-img')
  })

  it('供应商自带 baseUrl（含尾随空白）时传入 baseURL', async () => {
    mockReadModelsFile.mockResolvedValue({
      providers: [],
      imageProviders: [{ id: 'g1', api: 'google-generative-ai', baseUrl: ' https://gemini.example/v1 ', models: [{ id: 'gemini-img' }] }],
      defaultImageModelId: null
    } as unknown as ModelsFile)
    mockGeneratedResult()
    await googleReq()
    expect(mockCreateGoogle).toHaveBeenCalledWith({ apiKey: 'key-of-cipher-g1', baseURL: 'https://gemini.example/v1' })
  })

  it('约分后不在 SDK 枚举内的尺寸回退模型默认比例并留中文告警', async () => {
    mockGeneratedResult()
    const outcome = await googleReq({ size: '1024x1792' }) // 4:7 不在枚举
    expect(outcome.warnings).toEqual(['当前模型不支持精确尺寸 1024x1792，将使用模型默认画面比例'])
    expect(mockGenerateImage.mock.calls[0][0].aspectRatio).toBeUndefined()
  })

  it('1:1 等其余受支持比例正常换算（16:9 / 9:16 / 1:8）', async () => {
    mockGeneratedResult()
    await googleReq({ size: '1024x1024' })
    expect(mockGenerateImage.mock.calls[0][0].aspectRatio).toBe('1:1')
  })

  it('openai 协议下不做宽高比换算（googleAspectRatio 仅 google 分支）', async () => {
    mockGeneratedResult()
    await generateImages({ novelId: 'n1', prompt: '一幅封面', size: '1024x1792' })
    expect(mockGenerateImage.mock.calls[0][0].aspectRatio).toBeUndefined()
    expect(mockCreateGoogle).not.toHaveBeenCalled()
  })
})

describe('generateImages 非标准尺寸形态（常量快照定制）', () => {
  const original: AppConstants = C()
  afterEach(() => { setAppConstants(original) })

  it('白名单内非 NxN 形态尺寸：google 换算返回 null 走默认比例告警', async () => {
    setAppConstants({ ...original, imageGeneration: { ...original.imageGeneration, sizePresets: [...original.imageGeneration.sizePresets, 'auto'] } })
    mockGeneratedResult()
    const outcome = await generateImages({ novelId: 'n1', prompt: '一幅封面', modelId: 'g1:gemini-img', size: 'auto' })
    expect(outcome.warnings).toEqual(['当前模型不支持精确尺寸 auto，将使用模型默认画面比例'])
  })

  it('0x0 尺寸：gcd 为 0 时按 1 约分，0:0 不在枚举回退 null', async () => {
    setAppConstants({ ...original, imageGeneration: { ...original.imageGeneration, sizePresets: [...original.imageGeneration.sizePresets, '0x0'] } })
    mockGeneratedResult()
    const outcome = await generateImages({ novelId: 'n1', prompt: '一幅封面', modelId: 'g1:gemini-img', size: '0x0' })
    expect(outcome.warnings).toEqual(['当前模型不支持精确尺寸 0x0，将使用模型默认画面比例'])
  })
})

describe('generateImages SDK 结果与错误处理', () => {
  it('SDK 告警转写：unsupported 参数/英文 message/未知对象/非对象四种形态', async () => {
    mockGeneratedResult([png()], [
      { type: 'unsupported', feature: 'negativePrompt' },
      { type: 'unsupported' },
      { message: 'rate limit soon' },
      { message: '' },
      { code: 42 },
      'plain-string-warning',
      null
    ])
    const outcome = await generateImages({ novelId: 'n1', prompt: '一幅封面' })
    expect(outcome.warnings).toEqual([
      '当前模型不支持参数 negativePrompt，已忽略',
      '模型告警：{"type":"unsupported"}',
      'rate limit soon',
      '模型告警：{"message":""}',
      '模型告警：{"code":42}',
      'plain-string-warning',
      'null'
    ])
  })

  it('模型未返回任何图片抛中文错误', async () => {
    mockGeneratedResult([])
    await expect(generateImages({ novelId: 'n1', prompt: '一幅封面' })).rejects.toThrow('图片生成失败：模型未返回任何图片')
    expect(mockMkdir).not.toHaveBeenCalled()
  })

  it('调用方信号已中止：AbortError 转写「图片生成已取消」', async () => {
    const controller = new AbortController()
    controller.abort()
    const abortError = Object.assign(new Error('This operation was aborted'), { name: 'AbortError' })
    mockGenerateImage.mockRejectedValue(abortError)
    await expect(generateImages({ novelId: 'n1', prompt: '一幅封面', signal: controller.signal })).rejects.toThrow('图片生成已取消')
  })

  it('超时中止（信号未 abort）：TimeoutError 转写超时秒数中文错误', async () => {
    const timeoutError = Object.assign(new Error('timed out'), { name: 'TimeoutError' })
    mockGenerateImage.mockRejectedValue(timeoutError)
    const seconds = Math.round(C().imageGeneration.timeoutMs / 1000)
    await expect(generateImages({ novelId: 'n1', prompt: '一幅封面' })).rejects.toThrow(`图片生成超时（超过 ${seconds} 秒）`)
  })

  it('调用方信号存在但未中止时超时错误仍按超时口径', async () => {
    const controller = new AbortController()
    mockGenerateImage.mockRejectedValue(Object.assign(new Error('aborted'), { name: 'AbortError' }))
    await expect(generateImages({ novelId: 'n1', prompt: '一幅封面', signal: controller.signal }))
      .rejects.toThrow(`图片生成超时（超过 ${Math.round(C().imageGeneration.timeoutMs / 1000)} 秒）`)
    expect(mockGenerateImage.mock.calls[0][0].abortSignal).toBeInstanceOf(AbortSignal)
  })

  it('普通 SDK 错误包中文前缀并保留 cause；非 Error 抛出转字符串', async () => {
    const sdkError = new Error('invalid api key')
    mockGenerateImage.mockRejectedValue(sdkError)
    const failure = generateImages({ novelId: 'n1', prompt: '一幅封面' })
    await expect(failure).rejects.toThrow('图片生成失败：invalid api key')
    await failure.catch((err: Error) => { expect(err.cause).toBe(sdkError) })

    mockGenerateImage.mockRejectedValue('raw-string-failure')
    await expect(generateImages({ novelId: 'n1', prompt: '一幅封面' })).rejects.toThrow('图片生成失败：raw-string-failure')
  })

  it('生成失败时不落盘任何产物', async () => {
    mockGenerateImage.mockRejectedValue(new Error('boom'))
    await expect(generateImages({ novelId: 'n1', prompt: '一幅封面' })).rejects.toThrow()
    expect(mockMkdir).not.toHaveBeenCalled()
    expect(mockWriteFile).not.toHaveBeenCalled()
  })

  it('错误诊断日志：合法 URL 脱敏凭据与查询串，空串/非法 URL 返回 undefined，非字符串不输出字段', async () => {
    const errorSpy = vi.mocked(console.error)
    const cases: Array<{ url: unknown; expected: string | undefined; hasKey: boolean }> = [
      { url: 'https://user:secret@api.example.com:8443/v1/images?key=secret#frag', expected: 'https://api.example.com:8443/v1/images', hasKey: true },
      { url: 'not a valid url', expected: undefined, hasKey: true },
      { url: '', expected: undefined, hasKey: true },
      { url: 42, expected: undefined, hasKey: false },
    ]
    for (const item of cases) {
      errorSpy.mockClear()
      const failure = Object.assign(new Error('upstream error'), {
        name: 'APICallError',
        statusCode: 502,
        url: item.url,
        responseBody: 'x'.repeat(1100),
        cause: 'socket closed',
      })
      mockGenerateImage.mockRejectedValueOnce(failure)
      await expect(generateImages({ novelId: 'n1', prompt: '一幅封面' })).rejects.toThrow('图片生成失败：upstream error')
      const logCall = errorSpy.mock.calls.find(call => String(call[0]).includes('[image-service] 生成失败'))
      expect(logCall).toBeTruthy()
      const detail = logCall![1] as Record<string, unknown>
      expect(detail.errorName).toBe('APICallError')
      expect(detail.statusCode).toBe(502)
      expect('requestUrl' in detail).toBe(item.hasKey)
      if (item.hasKey) expect(detail.requestUrl).toBe(item.expected)
      expect(detail.responseBodyPreview).toBe('x'.repeat(1000))
      expect(detail.cause).toBe('socket closed')
    }
  })
})

describe('resolveImageOperation：文生图 / 图生图 / 图片编辑模式裁决', () => {
  it('auto 按输入推导：无参考图为文生图，有参考图为图生图，带蒙版为图片编辑', () => {
    expect(resolveImageOperation({})).toBe('text-to-image')
    expect(resolveImageOperation({ referencePaths: ['底图.png'] })).toBe('image-to-image')
    expect(resolveImageOperation({ referencePaths: ['底图.png'], maskPath: '蒙版.png' })).toBe('image-edit')
  })

  it('显式模式与输入一致时放行，矛盾组合给出中文原因', () => {
    expect(resolveImageOperation({ mode: 'text-to-image' })).toBe('text-to-image')
    expect(resolveImageOperation({ mode: 'image-to-image', referencePaths: ['底图.png'] })).toBe('image-to-image')
    expect(resolveImageOperation({ mode: 'image-edit', referencePaths: ['底图.png'] })).toBe('image-edit')
    expect(() => resolveImageOperation({ mode: 'text-to-image', referencePaths: ['底图.png'] })).toThrow('文生图模式（text-to-image）不能传入参考图')
    expect(() => resolveImageOperation({ mode: 'image-to-image' })).toThrow('图生图模式必须提供参考图（referencePaths）')
    expect(() => resolveImageOperation({ mode: 'image-edit' })).toThrow('图片编辑模式必须提供参考图（referencePaths）')
    expect(() => resolveImageOperation({ mode: 'bogus' })).toThrow('图片模式无效')
  })

  it('蒙版图只能配合单张底图用于图片编辑模式', () => {
    expect(() => resolveImageOperation({ mode: 'text-to-image', referencePaths: ['底图.png'], maskPath: '蒙版.png' })).toThrow('蒙版图只能用于图片编辑模式')
    expect(() => resolveImageOperation({ mode: 'image-to-image', referencePaths: ['底图.png'], maskPath: '蒙版.png' })).toThrow('蒙版图只能用于图片编辑模式')
    expect(() => resolveImageOperation({ maskPath: '蒙版.png' })).toThrow('图片编辑模式使用蒙版图时必须同时提供底图（referencePaths）')
    expect(() => resolveImageOperation({ referencePaths: ['a.png', 'b.png'], maskPath: '蒙版.png' })).toThrow('使用蒙版图进行图片编辑时只能提供 1 张底图')
  })
})

describe('OpenAI 官方模式与参数（文生图 / 图生图 / 图片编辑）', () => {
  it('文生图透传 quality/style/moderation/background/output_format/output_compression/user 到 providerOptions.openai', async () => {
    mockGeneratedResult()
    await generateImages({
      novelId: 'n1',
      prompt: '一幅封面',
      mode: 'text-to-image',
      quality: 'high',
      style: 'natural',
      moderation: 'low',
      background: 'opaque',
      outputFormat: 'webp',
      outputCompression: 80,
      user: '  user-1  '
    })
    const sdkArg = mockGenerateImage.mock.calls[0][0]
    expect(typeof sdkArg.prompt).toBe('string')
    expect(sdkArg.providerOptions).toEqual({
      openai: {
        quality: 'high',
        style: 'natural',
        moderation: 'low',
        background: 'opaque',
        outputFormat: 'webp',
        outputCompression: 80,
        user: 'user-1'
      }
    })
  })

  it('文生图忽略 input_fidelity 并产生中文告警', async () => {
    mockGeneratedResult()
    const outcome = await generateImages({ novelId: 'n1', prompt: '一幅封面', inputFidelity: 'high' })
    expect(mockGenerateImage.mock.calls[0][0].providerOptions).toBeUndefined()
    expect(outcome.warnings).toContain('输入保真度（input_fidelity）仅在图片编辑/图生图模式生效，已忽略')
  })

  it('图生图传参考图并透传 input_fidelity；style/moderation 忽略并告警', async () => {
    seedReferenceFile('素材/底图.png')
    mockReadFileFs.mockResolvedValue(PNG_BYTES)
    mockGeneratedResult()
    const outcome = await generateImages({
      novelId: 'n1',
      prompt: '改成雪景',
      mode: 'image-to-image',
      referencePaths: ['素材/底图.png'],
      inputFidelity: 'high',
      style: 'vivid',
      moderation: 'low',
      coverText: false
    })
    const sdkArg = mockGenerateImage.mock.calls[0][0]
    expect(sdkArg.prompt).toEqual({
      text: '改成雪景',
      images: [new Uint8Array(PNG_BYTES)]
    })
    expect(sdkArg.providerOptions).toEqual({ openai: { inputFidelity: 'high' } })
    expect(outcome.warnings).toEqual(expect.arrayContaining([
      '图片风格（style）仅在文生图模式生效，已忽略',
      '内容审核级别（moderation）仅在文生图模式生效，已忽略'
    ]))
  })

  it('图片编辑（带蒙版）把底图与 PNG 蒙版组装为 prompt 对象；非 PNG 蒙版拒绝', async () => {
    seedReferenceFile('素材/底图.png')
    seedReferenceFile('素材/蒙版.png')
    mockReadFileFs.mockResolvedValue(PNG_BYTES)
    mockGeneratedResult()
    await generateImages({
      novelId: 'n1',
      prompt: '局部替换招牌',
      referencePaths: ['素材/底图.png'],
      maskPath: '素材/蒙版.png',
      coverText: false
    })
    expect(mockGenerateImage.mock.calls[0][0].prompt).toEqual({
      text: '局部替换招牌',
      images: [new Uint8Array(PNG_BYTES)],
      mask: new Uint8Array(PNG_BYTES)
    })

    seedReferenceFile('素材/蒙版.jpg', Buffer.from([...JPEG_SIGNATURE, 1]))
    mockReadFileFs.mockResolvedValue(PNG_BYTES)
    mockGenerateImage.mockClear()
    await expect(generateImages({
      novelId: 'n1',
      prompt: '局部替换招牌',
      referencePaths: ['素材/底图.png'],
      maskPath: '素材/蒙版.jpg',
      coverText: false
    })).rejects.toThrow('蒙版图必须是 PNG 格式：素材/蒙版.jpg')
    expect(mockGenerateImage).not.toHaveBeenCalled()
  })

  it('coverText=false 时不追加书名作者名也不强制作者名；显式 title/author 仍追加', async () => {
    mockGeneratedResult()
    await generateImages({ novelId: 'n1', prompt: '一份角色三视图提示词', coverText: false })
    expect(mockGenerateImage.mock.calls[0][0].prompt).toBe('一份角色三视图提示词')

    mockGenerateImage.mockClear()
    await generateImages({ novelId: 'n1', prompt: '一份角色三视图提示词', coverText: false, title: '书名甲', author: '作者乙' })
    const prompt = mockGenerateImage.mock.calls[0][0].prompt as string
    expect(prompt).toContain('书名甲')
    expect(prompt).toContain('作者乙')
    expect(prompt).not.toContain(C().app.untitledNovelName)
  })

  it('Google 协议拒绝蒙版图编辑，OpenAI 专属参数忽略并告警', async () => {
    seedReferenceFile('素材/底图.png')
    seedReferenceFile('素材/蒙版.png')
    mockReadFileFs.mockResolvedValue(PNG_BYTES)
    mockGeneratedResult()
    await expect(generateImages({
      novelId: 'n1',
      prompt: '局部替换',
      modelId: 'g1:gemini-img',
      referencePaths: ['素材/底图.png'],
      maskPath: '素材/蒙版.png',
      quality: 'high'
    })).rejects.toThrow('当前图像供应商协议（Google）不支持蒙版图编辑，请改用 OpenAI 兼容图像接口')

    mockGenerateImage.mockClear()
    const outcome = await generateImages({
      novelId: 'n1',
      prompt: '一幅封面',
      modelId: 'g1:gemini-img',
      quality: 'high',
      background: 'transparent'
    })
    expect(mockGenerateImage.mock.calls[0][0].providerOptions).toBeUndefined()
    expect(outcome.warnings).toContain('当前图像模型协议不支持 OpenAI 专属图像参数，已忽略')
  })
})
