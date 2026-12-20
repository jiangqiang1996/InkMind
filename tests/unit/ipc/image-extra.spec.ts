/**
 * 17-image-generation IPC 处理器补充单元测试（ipc/image.ts）
 *
 * 覆盖（SAVE/DELETE/LIST 基础路径见 image.spec.ts；electron mock 捕获 ipcMain.handle 同款口径）：
 * - IMAGE_GENERATE：入参逐项校验失败、模型解析先行失败、成功路径（任务注册/生命周期推送/
 *   generateImages 载荷映射/emitGeneratedImages panel 来源/SETTLED 收尾注销）、失败路径 toReason 归一
 * - IMAGE_CANCEL：坏参/未命中统一 { success:false, reason } 返回值形态、命中 success:true、非 Error 兜底
 * - SETTINGS_IMAGE_DEFAULT_SAVE：null 清除、字符串经 resolveImageModelRef 校验后 trim 落盘
 * - PROVIDER_SAVE 补充：baseUrl/apiKey/models/headers 剩余校验分支、safeStorage 不可用时
 *   带 Key 入口拒绝（明文密钥不落盘）与未填 Key 照常保存、串行锁并发次序与失败后队列延续
 * - SETTINGS_IMAGE_TEST 响应体受限读取：text() 回退读取面、声明 content-length 预检、
 *   分块累计拼接/空分块跳过/超限取消流（cancel 失败不掩盖原因）/读完判格式、畸形响应桩归一中文错误
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import type { WindowManager } from '../../../src/main/window-manager'
import { C } from '@shared/app-config'
import { INKMIND_DIR } from '../../../src/shared/protocol'
import { join } from 'node:path'
// handler 返回类型不统一（各 IPC 结构不同），测试中按需断言，故保留 any（image.spec.ts 同款）
const handlers = vi.hoisted(() => new Map<string, (...args: unknown[]) => any>())

vi.mock('electron', () => ({
  app: { isPackaged: false },
  ipcMain: {
    handle: vi.fn((channel: string, handler: (...args: unknown[]) => unknown) => {
      handlers.set(channel, handler)
    })
  }
}))

const { mockGetWorkspaceRoot } = vi.hoisted(() => ({
  mockGetWorkspaceRoot: vi.fn()
}))
vi.mock('../../../src/main/fs/workspace-init.js', () => ({
  getWorkspaceRoot: mockGetWorkspaceRoot
}))

const { mockSafeStorageHelper } = vi.hoisted(() => ({
  mockSafeStorageHelper: {
    isAvailable: vi.fn(),
    encrypt: vi.fn(),
    decrypt: vi.fn()
  }
}))
vi.mock('../../../src/main/safe-storage.js', () => ({
  SafeStorageHelper: mockSafeStorageHelper
}))

const { mockWriteJson } = vi.hoisted(() => ({
  mockWriteJson: vi.fn()
}))
vi.mock('../../../src/main/fs/json-ops.js', () => ({
  writeJson: mockWriteJson
}))

const { mockLoadAuthMap, mockSaveAuthMap } = vi.hoisted(() => ({
  mockLoadAuthMap: vi.fn(),
  mockSaveAuthMap: vi.fn()
}))
vi.mock('../../../src/main/fs/local-credentials.js', () => ({
  loadAuthMap: mockLoadAuthMap,
  saveAuthMap: mockSaveAuthMap
}))

const { mockReadModelsFile } = vi.hoisted(() => ({
  mockReadModelsFile: vi.fn()
}))
vi.mock('../../../src/main/fs/models-config.js', () => ({
  readModelsFile: mockReadModelsFile
}))

const { mockFsReadFile } = vi.hoisted(() => ({
  mockFsReadFile: vi.fn()
}))
vi.mock('node:fs/promises', async importOriginal => ({
  ...(await importOriginal<typeof import('node:fs/promises')>()),
  readFile: mockFsReadFile,
}))

// image-service 整体 mock（生成执行与模型解析在 image-service-extra.spec.ts 覆盖，此处只验处理器编排）
const {
  mockGenerateImages,
  mockEmitGeneratedImages,
  mockAttachImageWindowManager,
  mockRegisterImageTask,
  mockCancelImageTask,
  mockUnregisterImageTask,
  mockResolveImageModelRef
} = vi.hoisted(() => ({
  mockGenerateImages: vi.fn(),
  mockEmitGeneratedImages: vi.fn(),
  mockAttachImageWindowManager: vi.fn(),
  mockRegisterImageTask: vi.fn(),
  mockCancelImageTask: vi.fn(),
  mockUnregisterImageTask: vi.fn(),
  mockResolveImageModelRef: vi.fn()
}))
vi.mock('../../../src/main/image/image-service.js', () => ({
  generateImages: mockGenerateImages,
  emitGeneratedImages: mockEmitGeneratedImages,
  attachImageWindowManager: mockAttachImageWindowManager,
  registerImageTask: mockRegisterImageTask,
  cancelImageTask: mockCancelImageTask,
  unregisterImageTask: mockUnregisterImageTask,
  resolveImageModelRef: mockResolveImageModelRef,
  imageAuthKey: (providerId: string) => `image:${providerId}`,
  collectImageModelRefs: (models: { imageProviders?: Array<{ id?: string; models?: Array<{ id?: string }> | undefined }> }) =>
    (models.imageProviders ?? []).flatMap(provider => (provider?.models ?? []).map(model => `${provider.id}:${model.id}`))
}))

import { registerImageIpc } from '../../../src/main/ipc/image.js'

const mockGetWebContents = vi.fn()
// 归属校验直调强类型方法（image.ts 已删 typeof 探测死分支）：桩默认 sender 绑定 'n1'
const mockGetNovelIdByWebContents = vi.fn<() => string | null>()
/** 关窗中止钩子捕获：image.ts 用模块级布尔保证只挂载一次，普通函数稳定留存引用（不受 vi.clearAllMocks 影响） */
let windowClosedHook: ((novelId: string) => void) | null = null
const mockWindowManager = {
  getWebContents: mockGetWebContents,
  getNovelIdByWebContents: mockGetNovelIdByWebContents,
  onNovelWindowClosed: (hook: (novelId: string) => void) => { windowClosedHook = hook },
} as unknown as WindowManager

function getHandler(channel: string) {
  const h = handlers.get(channel)
  if (!h) throw new Error(`Handler not found for channel: ${channel}`)
  return h
}

const channels = C().ipcChannels
const inkmindDir = join('/mock/root', INKMIND_DIR)
const modelsPath = join(inkmindDir, C().paths.modelsFile)

function resetAndRegister() {
  handlers.clear()
  vi.clearAllMocks()
  mockGetWorkspaceRoot.mockResolvedValue('/mock/root')
  mockReadModelsFile.mockResolvedValue({ providers: [], imageProviders: [], defaultImageModelId: null })
  mockFsReadFile.mockResolvedValue(JSON.stringify({ providers: [], imageProviders: [], defaultImageModelId: null }))
  mockLoadAuthMap.mockResolvedValue({})
  mockSaveAuthMap.mockResolvedValue(undefined)
  mockWriteJson.mockResolvedValue(undefined)
  mockSafeStorageHelper.isAvailable.mockReturnValue(true)
  mockSafeStorageHelper.encrypt.mockReturnValue('encrypted-key')
  mockSafeStorageHelper.decrypt.mockReturnValue('sk-key')
  mockGetWebContents.mockReturnValue(null)
  mockGetNovelIdByWebContents.mockReturnValue('n1')
  mockCancelImageTask.mockReturnValue(true)
  mockResolveImageModelRef.mockReturnValue({ provider: { id: 'p1' }, modelId: 'm1', fullId: 'p1:m1' })
  registerImageIpc(mockWindowManager)
}

beforeEach(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

// ---------------------------------------------------------------------------
// IMAGE_GENERATE
// ---------------------------------------------------------------------------

describe('IMAGE_GENERATE 校验失败路径', () => {
  beforeEach(resetAndRegister)
  const generate = (data: unknown) => getHandler(channels.IMAGE_GENERATE)({}, data)
  const base = { novelId: 'n1', prompt: '一幅封面' }

  it('拒绝非对象入参与非法 novelId/prompt', async () => {
    await expect(generate(null)).resolves.toEqual({ success: false, reason: '图片生成参数无效' })
    await expect(generate({ prompt: '一幅封面' })).resolves.toEqual({ success: false, reason: '小说 ID 无效' })
    await expect(generate({ novelId: 'n1' })).resolves.toEqual({ success: false, reason: '图片生成提示词不能为空' })
    await expect(generate({ novelId: 'n1', prompt: '   ' })).resolves.toEqual({ success: false, reason: '图片生成提示词不能为空' })
    const tooLong = 'x'.repeat(C().misc.promptMaxLength + 1)
    await expect(generate({ novelId: 'n1', prompt: tooLong })).resolves.toEqual({ success: false, reason: '图片生成提示词不能为空' })
  })

  it('拒绝白名单外/非字符串 size', async () => {
    const reason = `图片尺寸无效（可选：${C().imageGeneration.sizePresets.join('、')}）`
    await expect(generate({ ...base, size: '999x999' })).resolves.toEqual({ success: false, reason })
    await expect(generate({ ...base, size: 1024 })).resolves.toEqual({ success: false, reason })
  })

  it('拒绝非数字/非整数/越界的 n', async () => {
    const reason = `生成张数无效（1-${C().imageGeneration.maxCandidates}）`
    await expect(generate({ ...base, n: '2' })).resolves.toEqual({ success: false, reason })
    await expect(generate({ ...base, n: 1.5 })).resolves.toEqual({ success: false, reason })
    await expect(generate({ ...base, n: 0 })).resolves.toEqual({ success: false, reason })
    await expect(generate({ ...base, n: C().imageGeneration.maxCandidates + 1 })).resolves.toEqual({ success: false, reason })
  })

  it('拒绝非整数 seed、非法 title/author/modelId', async () => {
    await expect(generate({ ...base, seed: 'x' })).resolves.toEqual({ success: false, reason: '随机种子必须是整数' })
    await expect(generate({ ...base, seed: 1.5 })).resolves.toEqual({ success: false, reason: '随机种子必须是整数' })
    await expect(generate({ ...base, title: 5 })).resolves.toEqual({ success: false, reason: '书名无效' })
    await expect(generate({ ...base, author: 5 })).resolves.toEqual({ success: false, reason: '作者名无效' })
    await expect(generate({ ...base, modelId: 5 })).resolves.toEqual({ success: false, reason: '模型 ID 无效' })
    await expect(generate({ ...base, modelId: '   ' })).resolves.toEqual({ success: false, reason: '模型 ID 无效' })
  })

  it('拒绝非法 outputDir 与 referencePaths（含冒号/空白段/结尾空段）', async () => {
    await expect(generate({ ...base, outputDir: '/abs/dir' })).resolves.toEqual({ success: false, reason: '图片输出目录无效' })
    await expect(generate({ ...base, outputDir: '资产/a:stream' })).resolves.toEqual({ success: false, reason: '图片输出目录无效' })
    await expect(generate({ ...base, outputDir: '资产/ /封面' })).resolves.toEqual({ success: false, reason: '图片输出目录无效' })
    await expect(generate({ ...base, outputDir: '资产/' })).resolves.toEqual({ success: false, reason: '图片输出目录无效' })
    await expect(generate({ ...base, referencePaths: 'a.png' })).resolves.toEqual({ success: false, reason: '参考图路径参数无效' })
    await expect(generate({ ...base, referencePaths: ['素材//a.png'] })).resolves.toEqual({ success: false, reason: '参考图路径参数无效' })
    await expect(generate({ ...base, referencePaths: ['素材/a:b.png'] })).resolves.toEqual({ success: false, reason: '参考图路径参数无效' })
    const tooMany = Array.from({ length: C().limits.externalPickMaxFileCount + 1 }, (_, i) => `素材/${i}.png`)
    await expect(generate({ ...base, referencePaths: tooMany })).resolves.toEqual({ success: false, reason: '参考图路径参数无效' })
    await expect(generate({ ...base, referencePaths: ['../逃逸.png'] })).resolves.toEqual({ success: false, reason: '参考图路径参数无效' })
    await expect(generate({ ...base, maskPath: '蒙版/x:y.png' })).resolves.toEqual({ success: false, reason: '蒙版图路径参数无效' })
  })

  it('拒绝非法 mode / 枚举参数 / output_compression / user', async () => {
    const modes = ['auto', 'text-to-image', 'image-to-image', 'image-edit']
    await expect(generate({ ...base, mode: 'bogus' })).resolves.toEqual({
      success: false,
      reason: `图片模式无效（可选：${modes.join('、')}）`,
    })
    await expect(generate({ ...base, mode: 7 })).resolves.toEqual({
      success: false,
      reason: `图片模式无效（可选：${modes.join('、')}）`,
    })
    await expect(generate({ ...base, quality: 'ultra' })).resolves.toEqual({
      success: false,
      reason: '图片质量参数无效：ultra（可选：auto、low、medium、high、xhigh、max、standard、hd）',
    })
    await expect(generate({ ...base, outputCompression: 101 })).resolves.toEqual({
      success: false,
      reason: '输出压缩率参数无效（须为 0-100 的整数）',
    })
    await expect(generate({ ...base, outputCompression: 1.5 })).resolves.toEqual({
      success: false,
      reason: '输出压缩率参数无效（须为 0-100 的整数）',
    })
    await expect(generate({ ...base, user: 5 })).resolves.toEqual({ success: false, reason: '用户标识参数无效' })
    await expect(generate({ ...base, user: 'a\0b' })).resolves.toEqual({ success: false, reason: '用户标识参数无效' })
  })

  it('校验失败不注册任务、不推送生命周期事件', async () => {
    await generate({ ...base, size: '999x999' })
    expect(mockRegisterImageTask).not.toHaveBeenCalled()
    expect(mockGetWebContents).not.toHaveBeenCalled()
    expect(mockUnregisterImageTask).not.toHaveBeenCalled()
  })

  it('sender 未绑定小说或归属不匹配时拒绝（跨小说越权防线，先于任务注册）', async () => {
    mockGetNovelIdByWebContents.mockReturnValue(null)
    await expect(generate(base)).resolves.toEqual({ success: false, reason: '当前窗口未绑定小说' })
    mockGetNovelIdByWebContents.mockReturnValue('other-novel')
    await expect(generate(base)).resolves.toEqual({ success: false, reason: '小说窗口归属不匹配' })
    expect(mockRegisterImageTask).not.toHaveBeenCalled()
  })

  it('工作空间未初始化：success=false 且不进入任务流程', async () => {
    mockGetWorkspaceRoot.mockResolvedValue(null)
    await expect(generate(base)).resolves.toEqual({ success: false, reason: C().uiMessages.workspaceNotReady })
    expect(mockRegisterImageTask).not.toHaveBeenCalled()
  })

  it('模型引用解析失败先行返回中文原因（不注册任务）', async () => {
    mockResolveImageModelRef.mockImplementation(() => { throw new Error(C().imageGeneration.notConfiguredMessage) })
    await expect(generate({ ...base, modelId: 'ghost:m1' })).resolves
      .toEqual({ success: false, reason: C().imageGeneration.notConfiguredMessage })
    expect(mockResolveImageModelRef).toHaveBeenCalledWith(expect.anything(), 'ghost:m1')
    expect(mockRegisterImageTask).not.toHaveBeenCalled()
  })

  it('未提供 modelId 时以 undefined 解析（走 defaultImageModelId）', async () => {
    mockGenerateImages.mockResolvedValue({ files: [], model: 'p1:m1', warnings: [] })
    await generate(base)
    expect(mockResolveImageModelRef).toHaveBeenCalledWith(expect.anything(), undefined)
  })
})

describe('IMAGE_GENERATE 成功与失败路径', () => {
  beforeEach(resetAndRegister)
  const generate = (data: unknown) => getHandler(channels.IMAGE_GENERATE)({}, data)
  const base = { novelId: 'n1', prompt: '一幅封面' }
  const outcome = {
    files: [{ path: '设计/封面设计/封面-1.png', mediaType: 'image/png', bytes: 3 }],
    model: 'p1:m1',
    warnings: ['告警一']
  }

  function capturedTask(): { taskId: string; controller: AbortController } {
    const [taskId, controller] = mockRegisterImageTask.mock.calls[0]
    return { taskId: taskId as string, controller: controller as AbortController }
  }

  it('最小载荷成功：注册任务、注入取消信号、panel 推送、SETTLED 收尾注销', async () => {
    mockGenerateImages.mockResolvedValue(outcome)
    const result = await generate(base)
    expect(result).toEqual({ success: true, ...outcome })

    // 任务注册：taskId 为随机 UUID，controller 的 signal 注入生成调用
    expect(mockRegisterImageTask).toHaveBeenCalledTimes(1)
    const { taskId, controller } = capturedTask()
    expect(controller).toBeInstanceOf(AbortController)
    expect(taskId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
    expect(mockGenerateImages).toHaveBeenCalledWith({ novelId: 'n1', prompt: '一幅封面', signal: controller.signal })

    // 落盘成功即按 panel 来源推送 IMAGE_GENERATED
    expect(mockEmitGeneratedImages).toHaveBeenCalledWith('n1', outcome.files, outcome.model, 'panel')
    // 收尾恒注销任务（窗口不可用时生命周期事件静默跳过）
    expect(mockUnregisterImageTask).toHaveBeenCalledWith(taskId)
  })

  it('全字段载荷按条件透传（title/author/modelId/size/n/seed/referencePaths/outputDir/maskPath）', async () => {
    mockGenerateImages.mockResolvedValue(outcome)
    const full = {
      ...base,
      title: '星海',
      author: '墨客',
      modelId: 'p1:m1',
      size: C().imageGeneration.sizePresets[0],
      n: 2,
      seed: 7,
      referencePaths: ['素材/a.png', '素材/b.png'],
      outputDir: '资产/封面',
      maskPath: '蒙版/a.png'
    }
    await generate(full)
    const { controller } = capturedTask()
    expect(mockGenerateImages).toHaveBeenCalledWith({
      novelId: 'n1',
      prompt: '一幅封面',
      title: '星海',
      author: '墨客',
      modelId: 'p1:m1',
      size: C().imageGeneration.sizePresets[0],
      n: 2,
      seed: 7,
      referencePaths: ['素材/a.png', '素材/b.png'],
      outputDir: '资产/封面',
      maskPath: '蒙版/a.png',
      signal: controller.signal
    })
  })

  it('路径与文本字段使用裁剪后的值（IPC 校验返回的 trim 值透传下游）', async () => {
    mockGenerateImages.mockResolvedValue(outcome)
    await generate({
      ...base,
      title: '  星海  ',
      author: '  墨客  ',
      modelId: '  p1:m1  ',
      referencePaths: ['  素材/a.png  '],
      outputDir: '  资产/封面  ',
      maskPath: '  蒙版/a.png  ',
    })
    const { controller } = capturedTask()
    expect(mockResolveImageModelRef).toHaveBeenCalledWith(expect.anything(), 'p1:m1')
    expect(mockGenerateImages).toHaveBeenCalledWith(expect.objectContaining({
      title: '星海',
      author: '墨客',
      modelId: 'p1:m1',
      referencePaths: ['素材/a.png'],
      outputDir: '资产/封面',
      maskPath: '蒙版/a.png',
      signal: controller.signal,
    }))
  })

  it('窗口可用时推送 REGISTERED 与 SETTLED 生命周期事件（taskId 关联）', async () => {
    const send = vi.fn()
    mockGetWebContents.mockReturnValue({ send })
    mockGenerateImages.mockResolvedValue(outcome)
    await generate(base)
    const { taskId } = capturedTask()
    expect(send).toHaveBeenCalledWith(channels.IMAGE_TASK_REGISTERED, { taskId, novelId: 'n1' })
    expect(send).toHaveBeenCalledWith(channels.IMAGE_TASK_SETTLED, { taskId, novelId: 'n1' })
    // REGISTERED 先于 SETTLED
    const registeredAt = send.mock.calls.findIndex(call => call[0] === channels.IMAGE_TASK_REGISTERED)
    const settledAt = send.mock.calls.findIndex(call => call[0] === channels.IMAGE_TASK_SETTLED)
    expect(registeredAt).toBeLessThan(settledAt)
  })

  it('生命周期推送抛错仅留痕，不阻断生成结果', async () => {
    mockGetWebContents.mockImplementation(() => { throw new Error('窗口已销毁') })
    mockGenerateImages.mockResolvedValue(outcome)
    await expect(generate(base)).resolves.toEqual({ success: true, ...outcome })
  })

  it('生成失败：中文原因回传，SETTLED 与注销仍执行', async () => {
    const send = vi.fn()
    mockGetWebContents.mockReturnValue({ send })
    mockGenerateImages.mockRejectedValue(new Error('图片生成已取消'))
    await expect(generate(base)).resolves.toEqual({ success: false, reason: '图片生成已取消' })
    const { taskId } = capturedTask()
    expect(send).toHaveBeenCalledWith(channels.IMAGE_TASK_SETTLED, { taskId, novelId: 'n1' })
    expect(mockUnregisterImageTask).toHaveBeenCalledWith(taskId)
    expect(mockEmitGeneratedImages).not.toHaveBeenCalled()
  })

  it('非 Error / 空消息异常经 toReason 归一为通用中文文案', async () => {
    mockGenerateImages.mockRejectedValue('raw-string-failure')
    await expect(generate(base)).resolves.toEqual({ success: false, reason: '图片生成失败，请查看主进程日志' })
    mockGenerateImages.mockRejectedValue(new Error(''))
    await expect(generate(base)).resolves.toEqual({ success: false, reason: '图片生成失败，请查看主进程日志' })
  })

  it('关窗钩子只中止该小说在途面板任务：他小说在途任务不被牵连', async () => {
    const first = Promise.withResolvers<typeof outcome>()
    const second = Promise.withResolvers<typeof outcome>()
    mockGenerateImages.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
    const pendingFirst = generate(base)
    await vi.waitFor(() => expect(mockRegisterImageTask).toHaveBeenCalledTimes(1))
    const firstTaskId = mockRegisterImageTask.mock.calls[0][0] as string
    mockGetNovelIdByWebContents.mockReturnValue('n2')
    const pendingSecond = generate({ novelId: 'n2', prompt: '另一部封面' })
    await vi.waitFor(() => expect(mockRegisterImageTask).toHaveBeenCalledTimes(2))
    const secondTaskId = mockRegisterImageTask.mock.calls[1][0] as string

    // 真实 cancelImageTask 语义：归属匹配才中止
    mockCancelImageTask.mockImplementation((taskId: string, novelId: string) => taskId === firstTaskId && novelId === 'n1')
    windowClosedHook?.('n1')
    expect(mockCancelImageTask).toHaveBeenCalledTimes(1)
    expect(mockCancelImageTask).toHaveBeenCalledWith(firstTaskId, 'n1')

    // 无归属任务的关窗调用不触达任何取消（cancelledCount 为 0 时不写汇总日志）
    mockCancelImageTask.mockClear()
    windowClosedHook?.('n3')
    expect(mockCancelImageTask).not.toHaveBeenCalled()

    first.resolve(outcome)
    second.resolve(outcome)
    await Promise.all([pendingFirst, pendingSecond])
    // 在途任务随生成结束从镜像索引移除：再次关窗不重复取消
    mockCancelImageTask.mockClear()
    windowClosedHook?.('n1')
    expect(mockCancelImageTask).not.toHaveBeenCalled()
    expect(secondTaskId).not.toBe(firstTaskId)
  })
})

// ---------------------------------------------------------------------------
// IMAGE_CANCEL
// ---------------------------------------------------------------------------

describe('IMAGE_CANCEL', () => {
  beforeEach(resetAndRegister)
  const cancel = (data: unknown) => getHandler(channels.IMAGE_CANCEL)({}, data)

  it('坏参以 { success:false, reason } 返回（与同域通道统一，不再 throw）', async () => {
    await expect(cancel(null)).resolves.toEqual({ success: false, reason: '取消参数无效' })
    await expect(cancel('x')).resolves.toEqual({ success: false, reason: '取消参数无效' })
    await expect(cancel({})).resolves.toEqual({ success: false, reason: '任务 ID 无效' })
    await expect(cancel({ taskId: '  ' })).resolves.toEqual({ success: false, reason: '任务 ID 无效' })
    expect(mockCancelImageTask).not.toHaveBeenCalled()
  })

  it('命中任务返回 success:true；未命中返回中文原因（归属校验直调 getNovelIdByWebContents）', async () => {
    mockCancelImageTask.mockReturnValue(true)
    await expect(cancel({ taskId: 't1' })).resolves.toEqual({ success: true })
    expect(mockCancelImageTask).toHaveBeenCalledWith('t1', 'n1')
    mockCancelImageTask.mockReturnValue(false)
    await expect(cancel({ taskId: 'ghost' })).resolves.toEqual({ success: false, reason: '任务不存在或不属于当前小说' })
  })

  it('sender 未绑定小说时拒绝取消（归属校验前置）', async () => {
    mockGetNovelIdByWebContents.mockReturnValue(null)
    await expect(cancel({ taskId: 't1' })).resolves.toEqual({ success: false, reason: '当前窗口未绑定小说' })
    expect(mockCancelImageTask).not.toHaveBeenCalled()
  })

  it('处理过程抛非 Error 时兜底转字符串原因', async () => {
    mockCancelImageTask.mockImplementation(() => { throw 'raw-cancel-failure' })
    await expect(cancel({ taskId: 't1' })).resolves.toEqual({ success: false, reason: 'raw-cancel-failure' })
  })
})

// ---------------------------------------------------------------------------
// SETTINGS_IMAGE_TEST（连接测试 = testImageProvider 双协议分流）
// ---------------------------------------------------------------------------

describe('SETTINGS_IMAGE_TEST', () => {
  beforeEach(resetAndRegister)
  const test = (data: unknown) => getHandler(channels.SETTINGS_IMAGE_TEST)({}, data)
  const mockFetch = vi.fn()

  const openaiProvider = { id: 'p1', name: '甲', api: 'openai-images', baseUrl: 'https://a.example/v1', models: [{ id: 'm1' }] }
  const googleProvider = { id: 'g1', name: '乙', api: 'google-generative-ai', models: [{ id: 'gemini' }] }

  function setupProviders(providers: unknown[], auth: Record<string, string> = { 'image:p1': 'cipher', 'image:g1': 'cipher-g' }) {
    mockReadModelsFile.mockResolvedValue({ providers: [], imageProviders: providers, defaultImageModelId: null })
    mockLoadAuthMap.mockResolvedValue(auth)
    vi.stubGlobal('fetch', mockFetch)
  }

  // 桩与真实 fetch Response 同读取面：readLimitedImageJson 只用 body/text（json 兜底分支已删除）
  const jsonResponse = (payload: unknown, ok = true, status = 200) => ({
    ok,
    status,
    text: async () => JSON.stringify(payload)
  })

  it('拒绝非对象/缺 id 入参与不存在的供应商', async () => {
    setupProviders([])
    await expect(test(null)).resolves.toEqual({ success: false, reason: '连接测试参数无效' })
    await expect(test({})).resolves.toEqual({ success: false, reason: '连接测试参数无效' })
    await expect(test({ id: 'ghost' })).resolves.toEqual({ success: false, reason: '供应商不存在' })
    // imageProviders 段整体缺失：find 前 ?? [] 兜底同样返回供应商不存在
    mockReadModelsFile.mockResolvedValue({ providers: [] })
    await expect(test({ id: 'p1' })).resolves.toEqual({ success: false, reason: '供应商不存在' })
  })

  it('未配置 API Key 时按匿名请求测试本机免密服务', async () => {
    setupProviders([openaiProvider], {})
    mockFetch.mockResolvedValue(jsonResponse({ data: [{ id: 'local-model' }] }))
    await expect(test({ id: 'p1' })).resolves.toEqual({ success: true, models: [{ id: 'local-model', name: 'local-model' }] })
    const [url, init] = mockFetch.mock.calls[0]
    expect(url).toBe('https://a.example/v1/models')
    expect(init.headers).toEqual({ Accept: 'application/json' })
    expect(mockSafeStorageHelper.decrypt).not.toHaveBeenCalled()
  })

  it('工作空间未初始化返回失败原因', async () => {
    mockGetWorkspaceRoot.mockResolvedValue(null)
    await expect(test({ id: 'p1' })).resolves.toEqual({ success: false, reason: C().uiMessages.workspaceNotReady })
  })

  it('openai 兼容协议：GET <base>/models 携带 Bearer 头，data 清单按元素守卫过滤且 name 缺省回退 id', async () => {
    setupProviders([openaiProvider])
    mockFetch.mockResolvedValue(jsonResponse({ data: [{ id: 'm1' }, { id: 'm2', name: '模型二' }, { id: '' }, null, { id: 3 }, 'junk' ] }))
    const result = await test({ id: 'p1' })
    // 上游缺 name 的条目按 id 回退（与 google 分支 normalizeDiscoveredEntry 同口径，
    // 渲染端下拉恒有可展示名）；元素守卫过滤掉的空/非对象条目不出现
    expect(result).toEqual({ success: true, models: [{ id: 'm1', name: 'm1' }, { id: 'm2', name: '模型二' }] })
    const [url, init] = mockFetch.mock.calls[0]
    expect(url).toBe('https://a.example/v1/models')
    expect(init.headers).toEqual({ Accept: 'application/json', Authorization: 'Bearer sk-key' })
    expect(init.signal).toBeInstanceOf(AbortSignal)
    expect(mockSafeStorageHelper.decrypt).toHaveBeenCalledWith('cipher')
  })

  it('用户 headers 最后展开=覆盖默认（含 Authorization，settings.ts discoveryEndpointFor 用户自定义值优先同口径）', async () => {
    setupProviders([{ ...openaiProvider, headers: { Accept: 'text/plain', 'X-H': 'v', Authorization: 'custom' } }])
    mockFetch.mockResolvedValue(jsonResponse({ data: [] }))
    await test({ id: 'p1' })
    expect(mockFetch.mock.calls[0][1].headers).toEqual({
      Accept: 'text/plain',
      'X-H': 'v',
      Authorization: 'custom'
    })
    // 防凭据随行外泄：redirect:'error'（与 settings.ts MODEL_DISCOVER 同口径）
    expect(mockFetch.mock.calls[0][1].redirect).toBe('error')
  })

  it('openai 供应商缺 baseUrl 时拒绝测试', async () => {
    setupProviders([{ id: 'p1', name: '甲', api: 'openai-images', models: [{ id: 'm1' }] }])
    await expect(test({ id: 'p1' })).resolves.toEqual({ success: false, reason: '图像服务地址无效' })
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('google 协议：官方端点 + ?key= 查询参数凭据，models 条目归一为 {id,name}', async () => {
    setupProviders([googleProvider])
    mockSafeStorageHelper.decrypt.mockReturnValue('sk?&=中文')
    mockFetch.mockResolvedValue(jsonResponse({
      models: [
        { name: 'models/gemini-2.0-flash', displayName: 'Gemini Flash' },
        { name: 'gemini-x' },
        { name: 'models/y', displayName: 7 },
        { name: 'models/' },
        { name: 5 },
        { displayName: '无名' },
        null,
        'junk'
      ]
    }))
    const result = await test({ id: 'g1' })
    expect(result).toEqual({
      success: true,
      models: [
        { id: 'gemini-2.0-flash', name: 'Gemini Flash' },
        { id: 'gemini-x', name: 'gemini-x' },
        { id: 'y', name: 'y' }
      ]
    })
    const [url, init] = mockFetch.mock.calls[0]
    expect(url).toBe(`https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent('sk?&=中文')}`)
    expect(init.headers).toEqual({ Accept: 'application/json' })
  })

  it('google 自带 baseUrl 尾随斜杠剥除后拼接', async () => {
    setupProviders([{ ...googleProvider, baseUrl: 'https://g.example/v1beta//' }])
    mockFetch.mockResolvedValue(jsonResponse({ models: [] }))
    await test({ id: 'g1' })
    expect(mockFetch.mock.calls[0][0]).toBe(`https://g.example/v1beta/models?key=${encodeURIComponent('sk-key')}`)
  })

  it('请求超时（TimeoutError/AbortError）转写为超时秒数中文错误', async () => {
    setupProviders([openaiProvider])
    const seconds = Math.round(C().imageGeneration.testConnectionTimeoutMs / 1000)
    mockFetch.mockRejectedValue(Object.assign(new Error('timed out'), { name: 'TimeoutError' }))
    await expect(test({ id: 'p1' })).resolves.toEqual({ success: false, reason: `图像服务请求超时（${seconds} 秒）` })
    mockFetch.mockRejectedValue(Object.assign(new Error('aborted'), { name: 'AbortError' }))
    await expect(test({ id: 'p1' })).resolves.toEqual({ success: false, reason: `图像服务请求超时（${seconds} 秒）` })
  })

  it('网络错误转写为检查地址与网络提示', async () => {
    setupProviders([openaiProvider])
    mockFetch.mockRejectedValue(new Error('ECONNREFUSED'))
    await expect(test({ id: 'p1' })).resolves.toEqual({ success: false, reason: '图像服务请求失败，请检查地址与网络' })
    mockFetch.mockRejectedValue('raw-failure')
    await expect(test({ id: 'p1' })).resolves.toEqual({ success: false, reason: '图像服务请求失败，请检查地址与网络' })
  })

  it('30x 跳转（TypeError 带 redirect cause）单独提示安全拒绝，不混入网络故障文案', async () => {
    setupProviders([openaiProvider])
    // undici 对 redirect:'error' 的拒绝形态：TypeError + cause 含 redirect
    mockFetch.mockRejectedValue(Object.assign(new TypeError('fetch failed'), { cause: new Error('unexpected redirect') }))
    await expect(test({ id: 'p1' })).resolves.toEqual({ success: false, reason: '图像服务发生了重定向，已出于安全考虑拒绝' })
    // 一般网络故障的 TypeError（cause 不含 redirect）仍走网络提示，不被误报成安全拒绝
    mockFetch.mockRejectedValue(Object.assign(new TypeError('fetch failed'), { cause: new Error('ECONNREFUSED') }))
    await expect(test({ id: 'p1' })).resolves.toEqual({ success: false, reason: '图像服务请求失败，请检查地址与网络：ECONNREFUSED' })
  })

  it('HTTP 非 2xx 带状态码转写', async () => {
    setupProviders([openaiProvider])
    mockFetch.mockResolvedValue(jsonResponse({}, false, 500))
    await expect(test({ id: 'p1' })).resolves.toEqual({ success: false, reason: '图像服务请求失败（HTTP 500）' })
  })

  it('响应非合法 JSON / 缺模型清单转写中文错误', async () => {
    setupProviders([openaiProvider])
    mockFetch.mockResolvedValue({ ok: true, status: 200, text: async () => '<html>502</html>' })
    await expect(test({ id: 'p1' })).resolves.toEqual({ success: false, reason: '图像服务响应不是合法 JSON' })
    mockFetch.mockResolvedValue(jsonResponse(42))
    await expect(test({ id: 'p1' })).resolves.toEqual({ success: false, reason: '图像服务响应缺少模型清单' })
    mockFetch.mockResolvedValue(jsonResponse({}))
    await expect(test({ id: 'p1' })).resolves.toEqual({ success: false, reason: '图像服务响应缺少模型清单' })
    // google 协议读 models 键而非 data
    setupProviders([googleProvider])
    mockFetch.mockResolvedValue(jsonResponse({ data: [{ id: 'm1' }] }))
    await expect(test({ id: 'g1' })).resolves.toEqual({ success: false, reason: '图像服务响应缺少模型清单' })
  })

  it('声明 content-length 超过上限时在读取前拒绝（不撑爆主进程内存）', async () => {
    setupProviders([openaiProvider])
    const text = vi.fn()
    mockFetch.mockResolvedValue({
      ok: true,
      status: 200,
      text,
      headers: { get: () => String(C().misc.modelDiscoveryMaxResponseBytes + 1) }
    })
    await expect(test({ id: 'p1' })).resolves.toEqual({ success: false, reason: '图像服务响应体过大，已拒绝解析' })
    expect(text).not.toHaveBeenCalled()
  })

  it('text() 读取面：合法 JSON 正常解析出清单', async () => {
    setupProviders([openaiProvider])
    mockFetch.mockResolvedValue({ ok: true, status: 200, text: async () => JSON.stringify({ data: [{ id: 'm1' }] }) })
    await expect(test({ id: 'p1' })).resolves.toEqual({ success: true, models: [{ id: 'm1', name: 'm1' }] })
  })

  it('text() 读取面：响应体超限按解码字节拒绝；非 JSON 转中文错误', async () => {
    setupProviders([openaiProvider])
    mockFetch.mockResolvedValue({
      ok: true,
      status: 200,
      text: async () => 'x'.repeat(C().misc.modelDiscoveryMaxResponseBytes + 1)
    })
    await expect(test({ id: 'p1' })).resolves.toEqual({ success: false, reason: '图像服务响应体过大，已拒绝解析' })
    mockFetch.mockResolvedValue({ ok: true, status: 200, text: async () => '<html>502</html>' })
    await expect(test({ id: 'p1' })).resolves.toEqual({ success: false, reason: '图像服务响应不是合法 JSON' })
  })

  it('畸形响应桩缺读取面时仍归一为中文非 JSON 错误（英文 TypeError 不直达渲染端）', async () => {
    setupProviders([openaiProvider])
    // 真实 fetch Response 恒有 text：桩违约仅用于钉住「读取故障统一中文归因」这一兜底契约
    mockFetch.mockResolvedValue({ ok: true, status: 200 })
    await expect(test({ id: 'p1' })).resolves.toEqual({ success: false, reason: '图像服务响应不是合法 JSON' })
  })

  it('分块响应按实际解码字节累计拼接后解析成功（空分块跳过、读锁必归还）', async () => {
    setupProviders([openaiProvider])
    const encoder = new TextEncoder()
    const reader = {
      read: vi.fn()
        .mockResolvedValueOnce({ done: false, value: encoder.encode('{"data":') })
        // 空分块（value 缺省）不计字节也不产出内容
        .mockResolvedValueOnce({ done: false, value: undefined })
        .mockResolvedValueOnce({ done: false, value: encoder.encode('[{"id":"m1"}]}') })
        .mockResolvedValueOnce({ done: true, value: undefined }),
      cancel: vi.fn(),
      releaseLock: vi.fn()
    }
    mockFetch.mockResolvedValue({ ok: true, status: 200, body: { getReader: () => reader } })
    await expect(test({ id: 'p1' })).resolves.toEqual({ success: true, models: [{ id: 'm1', name: 'm1' }] })
    expect(reader.cancel).not.toHaveBeenCalled()
    expect(reader.releaseLock).toHaveBeenCalledTimes(1)
  })

  it('分块累计超限时取消上游流并拒绝（cancel 自身失败不掩盖超限原因）', async () => {
    setupProviders([openaiProvider])
    const chunk = new TextEncoder().encode('x'.repeat(1024 * 1024))
    const reader = {
      read: vi.fn().mockImplementation(() => Promise.resolve({ done: false, value: chunk })),
      // 取消失败（流已关闭）不得掩盖「响应体过大」这一真实原因
      cancel: vi.fn(() => Promise.reject(new Error('流已关闭'))),
      releaseLock: vi.fn()
    }
    mockFetch.mockResolvedValue({ ok: true, status: 200, body: { getReader: () => reader } })
    await expect(test({ id: 'p1' })).resolves.toEqual({ success: false, reason: '图像服务响应体过大，已拒绝解析' })
    expect(reader.cancel).toHaveBeenCalledTimes(1)
    expect(reader.releaseLock).toHaveBeenCalledTimes(1)
  })

  it('分块累计字节非 JSON 时转中文错误（读完才判格式，不半途下结论）', async () => {
    setupProviders([openaiProvider])
    const encoder = new TextEncoder()
    const reader = {
      read: vi.fn()
        .mockResolvedValueOnce({ done: false, value: encoder.encode('<html>') })
        .mockResolvedValueOnce({ done: false, value: encoder.encode('502</html>') })
        .mockResolvedValueOnce({ done: true, value: undefined }),
      cancel: vi.fn(),
      releaseLock: vi.fn()
    }
    mockFetch.mockResolvedValue({ ok: true, status: 200, body: { getReader: () => reader } })
    await expect(test({ id: 'p1' })).resolves.toEqual({ success: false, reason: '图像服务响应不是合法 JSON' })
  })
})

// ---------------------------------------------------------------------------
// SETTINGS_IMAGE_DEFAULT_SAVE
// ---------------------------------------------------------------------------

describe('SETTINGS_IMAGE_DEFAULT_SAVE', () => {
  beforeEach(resetAndRegister)
  const save = (data: unknown) => getHandler(channels.SETTINGS_IMAGE_DEFAULT_SAVE)({}, data)

  it('拒绝非对象入参与 null/字符串之外的 modelId', async () => {
    await expect(save(null)).resolves.toEqual({ success: false, reason: '默认图像模型参数无效' })
    await expect(save({})).resolves.toEqual({ success: false, reason: '默认图像模型参数无效' })
    await expect(save({ modelId: 42 })).resolves.toEqual({ success: false, reason: '默认图像模型参数无效' })
    // 空/纯空白串：本通道契约是 null=清除，空串会被落成 '' 空引用（与「未设置」语义分叉）
    await expect(save({ modelId: '' })).resolves.toEqual({ success: false, reason: '默认图像模型参数无效' })
    await expect(save({ modelId: '   ' })).resolves.toEqual({ success: false, reason: '默认图像模型参数无效' })
    expect(mockWriteJson).not.toHaveBeenCalled()
  })

  it('工作空间未初始化返回失败原因', async () => {
    mockGetWorkspaceRoot.mockResolvedValue(null)
    await expect(save({ modelId: null })).resolves.toEqual({ success: false, reason: C().uiMessages.workspaceNotReady })
  })

  it('字符串引用经 resolveImageModelRef 校验后 trim 落盘，原文件未知字段原样保留', async () => {
    const models = { providers: [], imageProviders: [], defaultImageModelId: null }
    mockReadModelsFile.mockResolvedValue(models)
    const diskFile = { providers: [], imageProviders: [], defaultImageModelId: null, customField: { keep: true } }
    mockFsReadFile.mockResolvedValue(JSON.stringify(diskFile))
    await expect(save({ modelId: ' p1:m1 ' })).resolves.toEqual({ success: true })
    expect(mockResolveImageModelRef).toHaveBeenCalledWith(models, ' p1:m1 ')
    expect(mockWriteJson).toHaveBeenCalledWith(modelsPath, { ...diskFile, defaultImageModelId: 'p1:m1' })
  })

  it('引用不存在时透出解析中文错误且不落盘', async () => {
    mockResolveImageModelRef.mockImplementation(() => { throw new Error('图像模型不存在：ghost:m1') })
    await expect(save({ modelId: 'ghost:m1' })).resolves.toEqual({ success: false, reason: '图像模型不存在：ghost:m1' })
    expect(mockWriteJson).not.toHaveBeenCalled()
  })

  it('null 清除默认模型（不经解析校验）且保留原文件其它字段', async () => {
    mockReadModelsFile.mockResolvedValue({ providers: [], imageProviders: [], defaultImageModelId: 'p1:m1' })
    const diskFile = { providers: [], imageProviders: [], defaultImageModelId: 'p1:m1', customField: 1 }
    mockFsReadFile.mockResolvedValue(JSON.stringify(diskFile))
    await expect(save({ modelId: null })).resolves.toEqual({ success: true })
    expect(mockResolveImageModelRef).not.toHaveBeenCalled()
    expect(mockWriteJson).toHaveBeenCalledWith(modelsPath, { ...diskFile, defaultImageModelId: null })
  })

  it('磁盘 models.json 损坏或顶层非对象：拒绝回写，不用宽容默认值覆盖供应商', async () => {
    for (const content of ['{bad', '[]', '"x"']) {
      mockWriteJson.mockClear()
      mockFsReadFile.mockResolvedValueOnce(content)
      const out = await save({ modelId: null }) as { success: boolean }
      expect(out.success, content).toBe(false)
      expect(mockWriteJson, content).not.toHaveBeenCalled()
    }
  })

  it('磁盘文件缺失：新建最小对象并写入默认模型字段', async () => {
    mockFsReadFile.mockRejectedValueOnce(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }))
    await expect(save({ modelId: 'p1:m1' })).resolves.toEqual({ success: true })
    expect(mockWriteJson).toHaveBeenCalledWith(modelsPath, { providers: [], defaultImageModelId: 'p1:m1' })
  })
})

// ---------------------------------------------------------------------------
// SETTINGS_IMAGE_PROVIDER_SAVE 补充分支
// ---------------------------------------------------------------------------

describe('SETTINGS_IMAGE_PROVIDER_SAVE 补充分支', () => {
  beforeEach(resetAndRegister)
  const save = (data: unknown) => getHandler(channels.SETTINGS_IMAGE_PROVIDER_SAVE)({}, data)

  const validInput = {
    name: '图像服务甲',
    api: 'openai-images',
    baseUrl: 'https://api.example.com/v1',
    models: [{ id: 'gpt-image-1' }]
  }

  it('拒绝非字符串/超长/内嵌 \\0 的 baseUrl，null 视同缺省', async () => {
    await expect(save({ ...validInput, baseUrl: 123 })).resolves.toEqual({ success: false, reason: '图像服务地址无效' })
    const tooLong = `https://a.example/${'x'.repeat(C().validation.providerUrlMaxLength)}`
    await expect(save({ ...validInput, baseUrl: tooLong })).resolves.toEqual({ success: false, reason: '图像服务地址无效' })
    await expect(save({ ...validInput, baseUrl: 'https://a.example\0.com' })).resolves.toEqual({ success: false, reason: '图像服务地址无效' })
    await expect(save({ ...validInput, baseUrl: null })).resolves.toEqual({ success: false, reason: '请输入 Base URL' })
  })

  it('拒绝非字符串 apiKey', async () => {
    await expect(save({ ...validInput, apiKey: 123 })).resolves.toEqual({ success: false, reason: 'API Key 无效' })
  })

  it('拒绝非对象模型条目与超长模型 ID', async () => {
    await expect(save({ ...validInput, models: ['gpt-image-1'] })).resolves.toEqual({ success: false, reason: '模型列表参数无效' })
    const longId = 'm'.repeat(C().validation.providerNameMaxLength + 1)
    await expect(save({ ...validInput, models: [{ id: longId }] })).resolves.toEqual({ success: false, reason: '请输入模型 ID' })
  })

  it('拒绝非字符串 label；空白 label 不落条目', async () => {
    await expect(save({ ...validInput, models: [{ id: 'm1', label: 5 }] })).resolves.toEqual({ success: false, reason: '模型显示名无效' })
    const result = await save({ ...validInput, models: [{ id: 'm1', label: '   ' }] })
    expect(result.success).toBe(true)
    expect(mockWriteJson.mock.calls[0][1].imageProviders[0].models).toEqual([{ id: 'm1' }])
  })

  it('拒绝数组/null 形态 headers；空对象 headers 原样落盘', async () => {
    await expect(save({ ...validInput, headers: [] })).resolves.toEqual({ success: false, reason: 'headers 必须是值全为字符串的对象' })
    await expect(save({ ...validInput, headers: null })).resolves.toEqual({ success: false, reason: 'headers 必须是值全为字符串的对象' })
    const result = await save({ ...validInput, headers: {} })
    expect(result.success).toBe(true)
    expect(mockWriteJson.mock.calls[0][1].imageProviders[0].headers).toEqual({})
  })

  it('safeStorage 不可用时带 Key 保存被入口拒绝（明文密钥不得落盘、无密文槽位）', async () => {
    mockSafeStorageHelper.isAvailable.mockReturnValue(false)
    const result = await save({ ...validInput, apiKey: 'sk-test-key' })
    expect(result).toEqual({ success: false, reason: C().settings.form.apiKeyStorageUnavailable })
    // 绝不加密/写入明文密文槽位，也不触碰 models.json
    expect(mockSafeStorageHelper.encrypt).not.toHaveBeenCalled()
    expect(mockSaveAuthMap).not.toHaveBeenCalled()
    expect(mockWriteJson).not.toHaveBeenCalled()
  })

  it('safeStorage 不可用但未填 Key（缺省/纯空白）时照常保存供应商，既有密文槽位不覆盖', async () => {
    mockSafeStorageHelper.isAvailable.mockReturnValue(false)
    const blank = await save({ ...validInput, apiKey: '   ' })
    expect(blank.success).toBe(true)
    expect(mockSafeStorageHelper.encrypt).not.toHaveBeenCalled()
    expect(mockSaveAuthMap).toHaveBeenCalledWith(inkmindDir, {})
    mockSaveAuthMap.mockClear()
    const missing = await save(validInput)
    expect(missing.success).toBe(true)
    expect(mockSafeStorageHelper.encrypt).not.toHaveBeenCalled()
    expect(mockSaveAuthMap).toHaveBeenCalledWith(inkmindDir, {})
  })

  it('编辑模式整字段覆盖且保留其余供应商', async () => {
    mockReadModelsFile.mockResolvedValue({
      providers: [],
      imageProviders: [
        { id: 'img-0', name: '别家', api: 'google-generative-ai', models: [{ id: 'g' }] },
        { id: 'img-1', name: '旧名', api: 'openai-images', baseUrl: 'https://old.example/v1', models: [{ id: 'old' }] }
      ],
      defaultImageModelId: null
    })
    const result = await save({ ...validInput, id: ' img-1 ', apiKey: 'sk-new' })
    expect(result).toEqual({ success: true, id: 'img-1' })
    const written = mockWriteJson.mock.calls[0][1]
    expect(written.imageProviders.map((p: { id: string }) => p.id)).toEqual(['img-0', 'img-1'])
    expect(written.imageProviders[1]).toEqual({
      id: 'img-1',
      name: '图像服务甲',
      baseUrl: 'https://api.example.com/v1',
      api: 'openai-images',
      models: [{ id: 'gpt-image-1' }]
    })
    expect(mockSaveAuthMap).toHaveBeenCalledWith(inkmindDir, { 'image:img-1': 'encrypted-key' })
  })

  it('工作空间未初始化返回失败原因且不落盘', async () => {
    mockGetWorkspaceRoot.mockResolvedValue(null)
    await expect(save(validInput)).resolves.toEqual({ success: false, reason: C().uiMessages.workspaceNotReady })
    expect(mockWriteJson).not.toHaveBeenCalled()
  })

  it('imageProviders 段缺失：编辑模式按供应商不存在拒绝，创建模式落首条目', async () => {
    mockReadModelsFile.mockResolvedValue({ providers: [] })
    await expect(save({ ...validInput, id: 'img-1' })).resolves.toEqual({ success: false, reason: '供应商不存在: img-1' })
    const created = await save(validInput)
    expect(created.success).toBe(true)
    const written = mockWriteJson.mock.calls[0][1]
    expect(written.imageProviders).toHaveLength(1)
    expect(written.imageProviders[0].id).toBe(created.id)
  })

  it('落盘失败经 toReason 归一；失败任务不阻塞串行队列后续保存', async () => {
    mockWriteJson.mockRejectedValueOnce('raw-fs-failure')
    await expect(save(validInput)).resolves.toEqual({ success: false, reason: '图片生成失败，请查看主进程日志' })
    // 队列已延续：第二次保存正常执行
    const second = await save(validInput)
    expect(second.success).toBe(true)
    expect(mockWriteJson).toHaveBeenCalledTimes(2)
  })

  it('并发保存串行执行：第二次读改写发生在第一次落盘之后', async () => {
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    mockWriteJson.mockImplementationOnce(async () => { await gate })

    const first = save({ ...validInput, name: '甲' })
    const second = save({ ...validInput, name: '乙' })
    // 让出微任务：第一个保存已持锁进入 writeJson，第二个仍在排队
    await vi.waitFor(() => expect(mockWriteJson).toHaveBeenCalledTimes(1))
    expect(mockReadModelsFile).toHaveBeenCalledTimes(1)

    release()
    await expect(first).resolves.toMatchObject({ success: true })
    await expect(second).resolves.toMatchObject({ success: true })
    // 第二个任务在第一个完成后才读改写：两个供应商条目都可见
    expect(mockReadModelsFile).toHaveBeenCalledTimes(2)
    const secondWritten = mockWriteJson.mock.calls[1][1]
    expect(secondWritten.imageProviders).toHaveLength(2)
    expect(secondWritten.imageProviders[1].name).toBe('乙')
  })

  it('编辑移除默认指向的模型条目：悬空默认被清理，且全库仅剩一个模型时补位为默认（B41 回归）', async () => {
    mockReadModelsFile.mockResolvedValue({
      providers: [],
      imageProviders: [{ id: 'img-1', name: '旧名', api: 'openai-images', baseUrl: 'https://old.example/v1', models: [{ id: 'gpt-image-1' }, { id: 'dall-e-3' }] }],
      defaultImageModelId: 'img-1:dall-e-3'
    })
    // 编辑全量回传不再包含 dall-e-3：整字段覆盖后默认指向不得悬空
    //（否则封面缺省生成经 resolveImageModelRef 抛「供应商或模型不存在」）；
    // 清理后全库只剩 img-1:gpt-image-1 一个模型 → 直接补位为默认，封面即刻可用
    const result = await save({ ...validInput, id: 'img-1', models: [{ id: 'gpt-image-1' }] })
    expect(result.success).toBe(true)
    expect((result as { defaultApplied?: boolean }).defaultApplied).toBe(true)
    expect(mockWriteJson.mock.calls[0][1].defaultImageModelId).toBe('img-1:gpt-image-1')
  })

  it('编辑保留默认指向模型或默认指向其他供应商：defaultImageModelId 不误清', async () => {
    mockReadModelsFile.mockResolvedValue({
      providers: [],
      imageProviders: [
        { id: 'img-0', name: '别家', api: 'google-generative-ai', models: [{ id: 'g' }] },
        { id: 'img-1', name: '旧名', api: 'openai-images', baseUrl: 'https://old.example/v1', models: [{ id: 'gpt-image-1' }] }
      ],
      defaultImageModelId: 'img-1:gpt-image-1'
    })
    const kept = await save({ ...validInput, id: 'img-1', models: [{ id: 'gpt-image-1' }] })
    expect(kept.success).toBe(true)
    expect(mockWriteJson.mock.calls[0][1].defaultImageModelId).toBe('img-1:gpt-image-1')
    // 默认指向的供应商已不存在（悬空引用）且全库唯一模型：悬空值不得留下，补位为幸存模型
    mockWriteJson.mockClear()
    mockReadModelsFile.mockResolvedValue({
      providers: [],
      imageProviders: [{ id: 'img-1', name: '旧名', api: 'openai-images', baseUrl: 'https://old.example/v1', models: [{ id: 'gpt-image-1' }] }],
      defaultImageModelId: 'img-0:g'
    })
    const other = await save({ ...validInput, id: 'img-1' })
    expect(other.success).toBe(true)
    expect((other as { defaultApplied?: boolean }).defaultApplied).toBe(true)
    expect(mockWriteJson.mock.calls[0][1].defaultImageModelId).toBe('img-1:gpt-image-1')
  })
})

// ---------------------------------------------------------------------------
// SETTINGS_IMAGE_PROVIDER_DELETE / LIST 补充分支
// ---------------------------------------------------------------------------

describe('SETTINGS_IMAGE_PROVIDER_DELETE 补充分支', () => {
  beforeEach(resetAndRegister)
  const remove = (data: unknown) => getHandler(channels.SETTINGS_IMAGE_PROVIDER_DELETE)({}, data)

  it('工作空间未初始化返回失败原因', async () => {
    mockGetWorkspaceRoot.mockResolvedValue(null)
    await expect(remove({ id: 'p1' })).resolves.toEqual({ success: false, reason: C().uiMessages.workspaceNotReady })
  })

  it('imageProviders 段缺失时按不存在处理', async () => {
    mockReadModelsFile.mockResolvedValue({ providers: [] })
    await expect(remove({ id: 'p1' })).resolves.toEqual({ success: false, reason: '供应商不存在' })
  })

  it('imageProviders 读取间隙退化为缺失时按空清单过滤（防御 ?? [] 兜底）', async () => {
    // readModelsFile 自愈后仍可能拿到异常对象（getter/竞态改写）：首次读到数组判定存在，
    // 二次读取退化 undefined 时 ?? [] 兜底不抛 TypeError
    let reads = 0
    const state: { value: unknown } = { value: [{ id: 'p1', api: 'openai-images', models: [] }] }
    mockReadModelsFile.mockResolvedValue({
      providers: [],
      defaultImageModelId: null,
      get imageProviders() {
        reads++
        return reads === 1 ? state.value : undefined
      },
      set imageProviders(v: unknown) {
        state.value = v
      }
    })
    await expect(remove({ id: 'p1' })).resolves.toEqual({ success: true })
    expect(mockWriteJson).toHaveBeenCalledTimes(1)
    expect(state.value).toEqual([])
  })

  it('落盘失败经 toReason 归一为通用文案', async () => {
    mockReadModelsFile.mockResolvedValue({ providers: [], imageProviders: [{ id: 'p1', api: 'openai-images', models: [] }] })
    mockWriteJson.mockRejectedValue(new Error(''))
    await expect(remove({ id: 'p1' })).resolves.toEqual({ success: false, reason: '图片生成失败，请查看主进程日志' })
  })
})

describe('SETTINGS_IMAGE_PROVIDER_LIST 补充分支', () => {
  beforeEach(resetAndRegister)

  it('imageProviders/defaultImageModelId 段缺失时返回空态', async () => {
    mockReadModelsFile.mockResolvedValue({ providers: [] })
    await expect(getHandler(channels.SETTINGS_IMAGE_PROVIDER_LIST)({})).resolves.toEqual({ providers: [], defaultImageModelId: null })
  })

  it('供应商缺 models 段时归一为空清单', async () => {
    mockReadModelsFile.mockResolvedValue({
      providers: [],
      imageProviders: [{ id: 'p1', name: '甲', api: 'google-generative-ai' }]
    })
    const result = await getHandler(channels.SETTINGS_IMAGE_PROVIDER_LIST)({})
    expect(result.providers[0].models).toEqual([])
  })

  it('损坏供应商与损坏模型条目被过滤，label 缺省不落键', async () => {
    // readModelsFile 已做元素级自愈（null/非对象条目不会到达处理器），此处用自愈后仍可能残留的损坏形态
    mockReadModelsFile.mockResolvedValue({
      providers: [],
      imageProviders: [
        { id: 42, name: '非字符串 id' },
        { id: 'p1', api: 'openai-images', baseUrl: 'https://a.example/v1', models: [{ id: 'm1' }, { id: '' }, { id: 7 }] }
      ]
    })
    const result = await getHandler(channels.SETTINGS_IMAGE_PROVIDER_LIST)({})
    expect(result).toEqual({
      providers: [{ id: 'p1', name: 'p1', api: 'openai-images', baseUrl: 'https://a.example/v1', models: [{ id: 'm1' }], hasKey: false }],
      defaultImageModelId: null
    })
  })
})

describe('registerImageIpc 挂接', () => {
  it('注册时把窗口管理器挂接到 image-service 模块级引用', () => {
    resetAndRegister()
    expect(mockAttachImageWindowManager).toHaveBeenCalledWith(mockWindowManager)
    // 六个图像通道全部注册
    for (const channel of [
      channels.IMAGE_GENERATE,
      channels.IMAGE_CANCEL,
      channels.SETTINGS_IMAGE_PROVIDER_LIST,
      channels.SETTINGS_IMAGE_PROVIDER_SAVE,
      channels.SETTINGS_IMAGE_PROVIDER_DELETE,
      channels.SETTINGS_IMAGE_TEST,
      channels.SETTINGS_IMAGE_DEFAULT_SAVE
    ]) {
      expect(handlers.has(channel)).toBe(true)
    }
  })
})
