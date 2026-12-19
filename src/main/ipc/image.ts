// 17-image-generation IPC 处理器：封面图生成（面板路径）与图像供应商设置（CRUD/测试/默认模型）。
// 生成底层单一来源 main/image/image-service.ts（dsh generate_image 工具路径同口径复用）；
// EDITOR_READ_IMAGE 在 editor.ts、SETTINGS_AUTHOR_* 在 settings.ts（契约 §4 分工）。
// 写 models.json/local/auth.json 的读改写段并入 settings.ts 同一条串行队列
//（settings/settings-write-queue.ts withSettingsFileLock 共享模块；对话供应商与图像供应商
// 写同一对文件，两模块各持一把锁会互斥落空、并发交错时后写者以旧快照整档覆盖丢条目），
// 校验失败一律 EAGENT_CONFIG 中文（渲染端据此归类展示，settings.ts invalidSettingsInput 同口径）。
import { ipcMain } from 'electron'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { readFile } from 'node:fs/promises'
import { C } from '../../shared/app-config.js'
import type { WindowManager } from '../window-manager.js'
import { writeJson } from '../fs/json-ops.js'
import { readModelsFile, type ModelsFile, type ImageProviderEntry, type ImageApiType } from '../fs/models-config.js'
import { loadAuthMap } from '../fs/local-credentials.js'
import { SafeStorageHelper } from '../safe-storage.js'
import { writeLog } from '../logger.js'
import { withSettingsFileLock } from '../settings/settings-write-queue.js'
import { withProviderConfigTransaction, writeProviderConfigPair } from '../settings/provider-config-transaction.js'
import { sendRendererEvent } from '../renderer-events.js'
import { requireRecord, requireString, requireRelativePath } from './validation.js'
import { invalidConfigInput as invalidImageInput, requireInkmindDir, assertValidHttpUrl, isDiscoveredModel, readLimitedJsonResponse } from './provider-validation.js'
import {
  attachImageWindowManager,
  cancelImageTask,
  collectImageModelRefs,
  emitGeneratedImages,
  generateImages,
  imageAuthKey,
  registerImageTask,
  resolveImageModelRef,
  unregisterImageTask
} from '../image/image-service.js'
import type { ImageCancelResponse, ImageGenerateRequest, ImageProviderInfo, ImageTaskPayload } from '../../shared/types/image.js'

import { describeError } from '../../shared/error-text.js'
import { validateImageRequestOptions } from '../../shared/image-options.js'
// models.json（imageProviders 段）/local/auth.json 读改写走 withSettingsFileLock 共享队列
//（settings.ts 对话供应商保存/删除同一条）：并发保存不得互相覆盖丢供应商条目或 API Key

/** 供应商保存入参校验 + 落盘白名单重建（settings.ts validateProvider/rebuildSavedModel 同口径）：
 *  仅保留已校验字段，丢弃请求携带的多余字段进 models.json */
function validateImageProvider(data: Record<string, unknown>): { name: string; api: ImageApiType; baseUrl?: string; models: Array<{ id: string; label?: string }>; headers?: Record<string, string>; apiKey?: string } {
  const cfg = C().imageGeneration
  const name = requireString(data.name, '请输入供应商名称', C().validation.providerNameMaxLength, invalidImageInput)
  if (typeof data.api !== 'string' || !cfg.apiTypes.includes(data.api)) throw invalidImageInput('API 类型无效')
  const api = data.api as ImageApiType
  // baseUrl：openai-images 必填（SDK 缺省会指向官方 api.openai.com，兼容服务必须显式配置）；
  // google-generative-ai 可空（空 = 官方端点）。提供时一律做长度/语法/协议校验
  let baseUrl: string | undefined
  if (data.baseUrl !== undefined && data.baseUrl !== null && String(data.baseUrl).trim() !== '') {
    if (typeof data.baseUrl !== 'string' || data.baseUrl.length > C().validation.providerUrlMaxLength || data.baseUrl.includes('\0')) {
      throw invalidImageInput('图像服务地址无效')
    }
    assertValidHttpUrl(data.baseUrl.trim(), '图像服务地址无效', invalidImageInput)
    baseUrl = data.baseUrl.trim()
  } else if (api === 'openai-images') {
    throw invalidImageInput('请输入 Base URL')
  }
  // apiKey 与 baseUrl 同口径接受 null（渲染端表单未填时序列化可能传 null，视为未提供）：
  // 此前 null 会命中 typeof !== 'string' 误报「API Key 无效」
  if (data.apiKey !== undefined && data.apiKey !== null && (typeof data.apiKey !== 'string' || data.apiKey.length > C().validation.providerApiKeyMaxLength || data.apiKey.includes('\0'))) {
    throw invalidImageInput('API Key 无效')
  }
  if (!Array.isArray(data.models)) throw invalidImageInput('模型列表参数无效')
  const models = data.models.map((model): { id: string; label?: string } => {
    const record = requireRecord(model, '模型列表参数无效', invalidImageInput)
    // 完整引用为 providerId:modelId，解析端（image-service resolveImageModelRef）按**首个冒号**切分：
    // 模型段内的冒号不会产生歧义（网关模型名常见形态如 `xxx-v1.0:free`），故只拒绝首/尾冒号——
    // 那会切出空模型段，落盘后引用永远解析失败。
    const id = requireString(record.id, '请输入模型 ID', C().validation.providerNameMaxLength, invalidImageInput)
    if (id.startsWith(':') || id.endsWith(':')) throw invalidImageInput('模型 ID 不得以冒号开头或结尾')
    if (record.label !== undefined && typeof record.label !== 'string') throw invalidImageInput('模型显示名无效')
    return { id, ...(typeof record.label === 'string' && record.label.trim() ? { label: record.label.trim() } : {}) }
  })
  if (models.length === 0) throw invalidImageInput('请至少填写一个模型 ID')
  // headers 深度形状校验（settings.ts validateProvider 同口径）：值必须全为字符串
  let headers: Record<string, string> | undefined
  if (data.headers !== undefined) {
    const isPlainObject = (value: unknown): value is Record<string, unknown> =>
      typeof value === 'object' && value !== null && !Array.isArray(value)
    if (!isPlainObject(data.headers) || Object.values(data.headers).some(v => typeof v !== 'string')) {
      throw invalidImageInput('headers 必须是值全为字符串的对象')
    }
    headers = data.headers as Record<string, string>
  }
  return { name, api, ...(baseUrl ? { baseUrl } : {}), models, ...(headers ? { headers } : {}), ...(typeof data.apiKey === 'string' ? { apiKey: data.apiKey } : {}) }
}

/** 连接测试（GET 模型清单口径，settings.ts MODEL_DISCOVER 同型）：按供应商 api 分流 */
async function testImageProvider(provider: Pick<ImageProviderEntry, 'api' | 'baseUrl' | 'headers'>, apiKey: string): Promise<Array<{ id: string; name?: string }>> {
  const timeoutMs = C().imageGeneration.testConnectionTimeoutMs
  const isGoogle = provider.api === 'google-generative-ai'
  const base = (provider.baseUrl?.trim() || (isGoogle ? C().imageGeneration.googleOfficialBaseUrl : '')).replace(/\/+$/, '')
  if (!base) throw invalidImageInput('图像服务地址无效')
  // google 官方端点以 ?key= 查询参数携带凭据；openai 兼容端点走 Bearer 头（用户 headers 最后展开=覆盖默认，
  // 与 settings.ts discoveryEndpointFor「用户自定义值优先」同口径；空密钥不携带畸形鉴权头/空 key 参数，
  // 让本地免密端点可用，需要密钥的端点返回 401/403 由用户补填）
  const url = isGoogle
    ? `${base}/models${apiKey ? `?key=${encodeURIComponent(apiKey)}` : ''}`
    : `${base}/models`
  const headers: Record<string, string> = {
    Accept: 'application/json',
    ...(isGoogle || !apiKey ? {} : { Authorization: `Bearer ${apiKey}` }),
    ...(provider.headers ?? {})
  }
  let response: Response
  try {
    // redirect:'error' 与 settings.ts MODEL_DISCOVER 同口径：30x 跳转会把 Authorization/?key= 凭据
    // 随行带到跳转目标（被测 baseUrl 为用户手填任意地址），拒绝跟随防凭据外泄
    response = await fetch(url, { headers, signal: AbortSignal.timeout(timeoutMs), redirect: 'error' })
  } catch (err) {
    const aborted = err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')
    // redirect:'error' 的重定向单独提示（settings.ts MODEL_DISCOVER 同款按 cause 精确区分）：
    // undici 对一般网络故障（ECONNREFUSED/DNS/TLS）同样抛 TypeError，无差别归为重定向会把
    // 「服务未启动」误报成「安全拒绝」，带偏排查方向
    if (!aborted && err instanceof TypeError && String((err as Error).cause ?? '').includes('redirect')) {
      throw new Error('图像服务发生了重定向，已出于安全考虑拒绝')
    }
    if (aborted) throw new Error(`图像服务请求超时（${Math.round(timeoutMs / 1000)} 秒）`)
    const cause = (err as Error).cause
    throw new Error(`图像服务请求失败，请检查地址与网络${cause instanceof Error ? `：${cause.message}` : ''}`)
  }
  if (!response.ok) throw new Error(`图像服务请求失败（HTTP ${response.status}）`)
  const declaredBytes = Number(response.headers?.get?.('content-length') ?? Number.NaN)
  if (Number.isFinite(declaredBytes) && declaredBytes > C().misc.modelDiscoveryMaxResponseBytes) {
    throw new Error('图像服务响应体过大，已拒绝解析')
  }
  // readLimitedJsonResponse 只会以调用方给定的两条中文文案抛错（超限/非 JSON），
  // 无需再包一层错误翻译——兜底翻译分支是构造不可达的死代码（§0.12）
  const payload: unknown = await readLimitedJsonResponse(response, C().misc.modelDiscoveryMaxResponseBytes, {
    oversize: '图像服务响应体过大，已拒绝解析',
    invalidJson: '图像服务响应不是合法 JSON',
  })
  const listKey = isGoogle ? 'models' : 'data'
  const rawList = payload && typeof payload === 'object' ? (payload as Record<string, unknown>)[listKey] : undefined
  if (!Array.isArray(rawList)) throw new Error('图像服务响应缺少模型清单')
  // google 元素为 { name: 'models/<id>', displayName }：归一为 { id, name }（settings.ts normalizeDiscoveredEntry 同口径）
  return rawList
    .map((entry): unknown => {
      if (!isGoogle) return entry
      if (!entry || typeof entry !== 'object') return null
      const { name, displayName } = entry as { name?: unknown; displayName?: unknown }
      if (typeof name !== 'string' || !name) return null
      const id = name.replace(/^models\//, '')
      return { id, name: typeof displayName === 'string' && displayName ? displayName : id }
    })
    .filter((entry): entry is { id: string; name?: string } => isDiscoveredModel(entry))
    .map(entry => ({ ...entry, name: typeof entry.name === 'string' && entry.name.trim() ? entry.name : entry.id }))
}

/** 错误消息归一：本模块与 image-service 抛出的已是中文；意外错误兜底转通用文案 */
function toReason(err: unknown): string {
  return err instanceof Error && err.message ? err.message : '图片生成失败，请查看主进程日志'
}

// ── I-1 关窗中止在途图像生成断链修复 ──
// 背景：小说窗口关闭后，面板路径在途的图像生成任务原本没有取消出口——渲染端已随窗口销毁，
// 无人再能发 IMAGE_CANCEL，底层请求继续烧图像 API 配额直至自然结束。
// image-service 的 imageTasks 注册表不支持按 novelId 枚举（且该文件不在本次所有权范围），
// 故本模块对面板路径登记 taskId → novelId 镜像索引；关窗钩子据此复用 cancelImageTask
// 既有 abort 语义（AbortController.abort → generateImages 以取消收场），不重复实现取消逻辑。
const panelImageTasks = new Map<string, string>()
let imageWindowClosedHookMounted = false

/** 中止某小说全部在途面板图像任务（关窗钩子）；逐任务留痕便于日志定位关窗期终止原因 */
function cancelImageTasksForNovel(novelId: string): void {
  let cancelledCount = 0
  for (const [taskId, ownerNovelId] of panelImageTasks) {
    if (ownerNovelId !== novelId) continue
    if (cancelImageTask(taskId, novelId)) {
      cancelledCount += 1
      writeLog('info', 'image', `window_close_cancel task=${taskId} novel=${novelId}`)
    }
  }
  if (cancelledCount > 0) {
    writeLog('info', 'image', `window_close_cancel_summary novel=${novelId} count=${cancelledCount}`)
  }
}

export function registerImageIpc(windowManager: WindowManager): void {
  // image-service 的 IMAGE_GENERATED 推送经模块级引用取窗口（dsh 工具路径拿不到 windowManager 入参）
  attachImageWindowManager(windowManager)

  // I-1 关窗中止钩子（模块级布尔防重复挂载：registerImageIpc 若被多次调用，钩子只挂一次，
  // 与 pipeline-executor 构造期一次性挂载姿态对齐）
  if (!imageWindowClosedHookMounted) {
    imageWindowClosedHookMounted = true
    windowManager.onNovelWindowClosed(cancelImageTasksForNovel)
  }

  // 任务生命周期推送 helper：小说窗口不存在（已关闭）时静默跳过——事件仅服务 UI 进度态
  const sendTaskEvent = (channel: string, payload: ImageTaskPayload): void => {
    try {
      sendRendererEvent(windowManager.getWebContents(payload.novelId), channel, payload)
    } catch (err) {
      console.error('[ipc-image] 任务事件推送失败:', err)
    }
  }

  // EP-17-generate：封面图生成（独立面板路径；工具路径经 dsh-tools 直调 image-service）
  ipcMain.handle(C().ipcChannels.IMAGE_GENERATE, async (event, data: unknown) => {
    let novelId = ''
    let taskId = ''
    try {
      const cfg = C().imageGeneration
      const input = requireRecord(data, '图片生成参数无效', invalidImageInput)
      novelId = requireString(input.novelId, '小说 ID 无效', undefined, invalidImageInput)
      // getNovelIdByWebContents 为 WindowManager 的强类型公开方法，恒存在（此前的 typeof 探测
      // else 死分支会以入参 novelId 冒充归属校验结果，削弱跨小说越权防线）——直接调用
      const senderNovelId = windowManager.getNovelIdByWebContents(event.sender)
      if (!senderNovelId) throw invalidImageInput('当前窗口未绑定小说')
      if (novelId !== senderNovelId) throw invalidImageInput('小说窗口归属不匹配')
      const prompt = requireString(input.prompt, '图片生成提示词不能为空', C().misc.promptMaxLength, invalidImageInput)
      if (input.size !== undefined && (typeof input.size !== 'string' || !cfg.sizePresets.includes(input.size))) {
        throw invalidImageInput(`图片尺寸无效（可选：${cfg.sizePresets.join('、')}）`)
      }
      if (input.n !== undefined && (typeof input.n !== 'number' || !Number.isInteger(input.n) || input.n < 1 || input.n > cfg.maxCandidates)) {
        throw invalidImageInput(`生成张数无效（1-${cfg.maxCandidates}）`)
      }
      if (input.seed !== undefined && (typeof input.seed !== 'number' || !Number.isInteger(input.seed))) throw invalidImageInput('随机种子必须是整数')
      const title = input.title === undefined ? undefined : requireString(input.title, '书名无效', undefined, invalidImageInput)
      const author = input.author === undefined ? undefined : requireString(input.author, '作者名无效', undefined, invalidImageInput)
      const modelId = input.modelId === undefined ? undefined : requireString(input.modelId, '模型 ID 无效', undefined, invalidImageInput)
      // 工作空间相对路径统一口径：拒绝冒号（NTFS ADS）与纯空白段，并保留裁剪/归一后的返回值消费
      const imagePathRules = { rejectColon: true, rejectBlankSegments: true } as const
      const outputDir = input.outputDir === undefined ? undefined : requireRelativePath(input.outputDir, '图片输出目录无效', imagePathRules)
      let referencePaths: string[] | undefined
      if (input.referencePaths !== undefined) {
        if (!Array.isArray(input.referencePaths) || input.referencePaths.length > C().limits.externalPickMaxFileCount) {
          throw invalidImageInput('参考图路径参数无效')
        }
        referencePaths = input.referencePaths.map(path => requireRelativePath(path, '参考图路径参数无效', imagePathRules))
      }
      // 图像工作模式与 OpenAI 官方可选参数（新增字段逐项校验，坏类型不回显到服务层）
      const modes = ['auto', 'text-to-image', 'image-to-image', 'image-edit']
      if (input.mode !== undefined && (typeof input.mode !== 'string' || !modes.includes(input.mode))) {
        throw invalidImageInput(`图片模式无效（可选：${modes.join('、')}）`)
      }
      const maskPath = input.maskPath === undefined ? undefined : requireRelativePath(input.maskPath, '蒙版图路径参数无效', imagePathRules)
      try {
        validateImageRequestOptions({
          quality: input.quality,
          style: input.style,
          background: input.background,
          outputFormat: input.outputFormat,
          outputCompression: input.outputCompression,
          moderation: input.moderation,
          inputFidelity: input.inputFidelity,
          user: input.user,
          coverText: input.coverText,
        })
      } catch (error) {
        throw invalidImageInput(describeError(error))
      }
      // 模型引用先行解析（任务注册前快速失败）：未配置/引用损坏直接返回中文原因，不进入生成流程
      const inkmindDir = await requireInkmindDir()
      const models = await readModelsFile(join(inkmindDir, C().paths.modelsFile))
      resolveImageModelRef(models, modelId)

      taskId = randomUUID()
      const controller = new AbortController()
      registerImageTask(taskId, controller, novelId)
      // 面板路径镜像索引登记（I-1 关窗中止钩子按 novelId 查在途任务）
      panelImageTasks.set(taskId, novelId)
      sendTaskEvent(C().ipcChannels.IMAGE_TASK_REGISTERED, { taskId, novelId })

      const outcome = await generateImages({
        novelId,
        prompt,
        ...(typeof input.mode === 'string' ? { mode: input.mode as ImageGenerateRequest['mode'] } : {}),
        ...(title !== undefined ? { title } : {}),
        ...(author !== undefined ? { author } : {}),
        ...(typeof input.coverText === 'boolean' ? { coverText: input.coverText } : {}),
        ...(modelId !== undefined ? { modelId } : {}),
        ...(typeof input.size === 'string' ? { size: input.size } : {}),
        ...(typeof input.n === 'number' ? { n: input.n } : {}),
        ...(typeof input.seed === 'number' ? { seed: input.seed } : {}),
        ...(referencePaths ? { referencePaths } : {}),
        ...(maskPath !== undefined ? { maskPath } : {}),
        ...(typeof input.quality === 'string' ? { quality: input.quality as ImageGenerateRequest['quality'] } : {}),
        ...(typeof input.style === 'string' ? { style: input.style as ImageGenerateRequest['style'] } : {}),
        ...(typeof input.background === 'string' ? { background: input.background as ImageGenerateRequest['background'] } : {}),
        ...(typeof input.outputFormat === 'string' ? { outputFormat: input.outputFormat as ImageGenerateRequest['outputFormat'] } : {}),
        ...(typeof input.outputCompression === 'number' ? { outputCompression: input.outputCompression } : {}),
        ...(typeof input.moderation === 'string' ? { moderation: input.moderation as ImageGenerateRequest['moderation'] } : {}),
        ...(typeof input.inputFidelity === 'string' ? { inputFidelity: input.inputFidelity as ImageGenerateRequest['inputFidelity'] } : {}),
        ...(typeof input.user === 'string' && input.user.trim() ? { user: input.user } : {}),
        ...(outputDir !== undefined ? { outputDir } : {}),
        signal: controller.signal
      })
      // 落盘成功即推送（聊天图片结果卡与文件树刷新消费；面板路径 source='panel'）
      emitGeneratedImages(novelId, outcome.files, outcome.model, 'panel')
      return { success: true as const, files: outcome.files, model: outcome.model, warnings: outcome.warnings }
    } catch (err) {
      console.error('[ipc-image] 图片生成失败:', { novelId, taskId, reason: toReason(err) })
      return { success: false as const, reason: toReason(err) }
    } finally {
      // 结束（成功/失败/取消）恒推 SETTLED 并注销任务：渲染层进度态据 taskId 收尾，注册表不泄漏
      if (taskId && novelId) {
        sendTaskEvent(C().ipcChannels.IMAGE_TASK_SETTLED, { taskId, novelId })
        unregisterImageTask(taskId)
        panelImageTasks.delete(taskId)
      }
    }
  })

  ipcMain.handle(C().ipcChannels.IMAGE_CANCEL, async (event, data: unknown): Promise<ImageCancelResponse> => {
    try {
      const input = requireRecord(data, '取消参数无效', invalidImageInput)
      const taskId = requireString(input.taskId, '任务 ID 无效', undefined, invalidImageInput)
      // 归属校验直调强类型方法（IMAGE_GENERATE 同口径，删除 typeof 探测死分支）：
      // sender 未绑定小说即拒，取消必须带 novelId 限定归属
      const senderNovelId = windowManager.getNovelIdByWebContents(event.sender)
      if (!senderNovelId) return { success: false, reason: '当前窗口未绑定小说' }
      return cancelImageTask(taskId, senderNovelId) ? { success: true } : { success: false, reason: '任务不存在或不属于当前小说' }
    } catch (err) {
      return { success: false, reason: describeError(err) }
    }
  })

  // EP-17-provider-list：图像供应商清单（去密文；hasKey 标记 auth.json 键存在性）
  ipcMain.handle(C().ipcChannels.SETTINGS_IMAGE_PROVIDER_LIST, async () => {
    // 工作空间未初始化统一抛错（settings.ts PROVIDER_LIST 同口径，渲染端 store catch 展示引导）
    const inkmindDir = await requireInkmindDir()
    const models = await readModelsFile(join(inkmindDir, C().paths.modelsFile))
    const auth = await loadAuthMap(inkmindDir)
    const providers: ImageProviderInfo[] = (models.imageProviders ?? [])
      .filter(provider => typeof provider.id === 'string' && provider.id)
      .map(provider => ({
        id: provider.id,
        // 字段类型收窄（readModelsFile 只做元素级过滤，不归一字段类型）：手工改坏成数字/对象时
        // 不得让 .trim() 抛英文 TypeError 打挂整个图像设置面板
        name: (typeof provider.name === 'string' ? provider.name.trim() : '') || provider.id,
        api: typeof provider.api === 'string' ? provider.api : '',
        baseUrl: typeof provider.baseUrl === 'string' ? provider.baseUrl : '',
        models: (provider.models ?? [])
          .filter(model => typeof model.id === 'string' && model.id)
          .map(model => ({ id: model.id, ...(typeof model.label === 'string' && model.label ? { label: model.label } : {}) })),
        ...(provider.headers ? { headers: provider.headers } : {}),
        hasKey: !!auth[imageAuthKey(provider.id)]
      }))
    return { providers, defaultImageModelId: models.defaultImageModelId ?? null }
  })

  // EP-17-provider-save：创建/更新图像供应商（含 API Key 加密，settings.ts PROVIDER_SAVE 同口径）
  ipcMain.handle(C().ipcChannels.SETTINGS_IMAGE_PROVIDER_SAVE, async (_event, data: unknown) => {
    try {
      const input = requireRecord(data, '供应商参数无效', invalidImageInput)
      // 纯校验先行（锁外）：非法入参不占用串行队列槽位
      const validated = validateImageProvider(input)
      const hasKey = typeof validated.apiKey === 'string' && !!validated.apiKey.trim()
      if (hasKey && !SafeStorageHelper.isAvailable()) {
        throw invalidImageInput(C().settings.form.apiKeyStorageUnavailable)
      }
      // 读改写段经设置共享串行锁（settings.ts 对话供应商保存同队列）：进入锁后才重新取得工作空间。
      return await withSettingsFileLock(async () => {
        const inkmindDir = await requireInkmindDir()
        const modelsPath = join(inkmindDir, C().paths.modelsFile)
        return withProviderConfigTransaction(inkmindDir, async transaction => {
          const models = await readModelsFile(modelsPath, { strict: true })
          const auth = await loadAuthMap(inkmindDir)
          const entry: ImageProviderEntry = {
            id: '',
            name: validated.name,
            ...(validated.baseUrl ? { baseUrl: validated.baseUrl } : {}),
            api: validated.api,
            models: validated.models,
            ...(validated.headers ? { headers: validated.headers } : {})
          }
          if (typeof input.id === 'string' && input.id.trim()) {
            // 编辑模式：整字段覆盖为契约（渲染端表单恒全量回传，settings.ts PROVIDER_SAVE 同口径）
            const providerId = input.id.trim()
            const providers = models.imageProviders ?? []
            const idx = providers.findIndex(p => p.id === providerId)
            if (idx < 0) throw invalidImageInput(`供应商不存在: ${providerId}`)
            entry.id = providerId
            providers[idx] = entry
            models.imageProviders = providers
            // 编辑模式整字段覆盖后，默认图像模型可能指向本供应商已被移除的模型条目：
            // 悬空引用同 PROVIDER_DELETE 口径清空，否则封面缺省生成抛「供应商或模型不存在」
            if (models.defaultImageModelId?.startsWith(`${providerId}:`)) {
              const defaultModelId = models.defaultImageModelId.slice(providerId.length + 1)
              if (!validated.models.some(model => model.id === defaultModelId)) models.defaultImageModelId = null
            }
          } else {
            // 创建模式：时间戳 + 随机后缀（settings.ts 供应商创建同款），同毫秒并发创建不得碰撞 id
            entry.id = `img-${Date.now()}-${randomUUID().slice(0, 8)}`
            models.imageProviders = [...(models.imageProviders ?? []), entry]
          }
          // API Key 加密存储：safeStorage 不可用时入口已拒绝带 Key 保存；空串保留既有密文。
          if (hasKey) auth[imageAuthKey(entry.id)] = SafeStorageHelper.encrypt((validated.apiKey as string).trim())
          // 唯一图像模型直接设为默认：供应商与模型都配好却因未设默认而无法出图是纯配置陷阱
          // （面板入口与 generate_image 工具都以 defaultImageModelId 为准）。
          // 仅在「无有效默认」时补位：用户已显式选过别的默认（多模型场景）一律不动，
          // 显式清除默认后保存新供应商也会按本规则补回（清除语义由 DEFAULT_SAVE 单独表达）。
          const allRefs = collectImageModelRefs(models)
          const currentDefault = models.defaultImageModelId
          const defaultAlive = typeof currentDefault === 'string' && allRefs.includes(currentDefault)
          const defaultApplied = !defaultAlive && allRefs.length === 1
          if (defaultApplied) models.defaultImageModelId = allRefs[0]
          await writeProviderConfigPair(transaction, inkmindDir, modelsPath, models, auth)
          return { success: true as const, id: entry.id, ...(defaultApplied ? { defaultApplied: true } : {}) }
        })
      })
    } catch (err) {
      return { success: false as const, reason: toReason(err) }
    }
  })

  // EP-17-provider-delete：删除图像供应商（同步删 auth 键与 defaultImageModelId 指向清理）
  ipcMain.handle(C().ipcChannels.SETTINGS_IMAGE_PROVIDER_DELETE, async (_event, data: unknown) => {
    try {
      const input = requireRecord(data, '供应商删除参数无效', invalidImageInput)
      // 纯校验先行（锁外）：非法入参不占用串行队列槽位
      const providerId = requireString(input.id, '供应商删除参数无效', undefined, invalidImageInput)
      // 读改写段经共享设置文件串行锁：进入锁后才重新取得工作空间。
      return await withSettingsFileLock(async () => {
        const inkmindDir = await requireInkmindDir()
        const modelsPath = join(inkmindDir, C().paths.modelsFile)
        return withProviderConfigTransaction(inkmindDir, async transaction => {
          const models = await readModelsFile(modelsPath, { strict: true })
          const auth = await loadAuthMap(inkmindDir)
          const exists = (models.imageProviders ?? []).some(provider => provider.id === providerId)
          if (!exists) throw invalidImageInput('供应商不存在')
          models.imageProviders = (models.imageProviders ?? []).filter(provider => provider.id !== providerId)
          delete auth[imageAuthKey(providerId)]
          // 默认图像模型指向被删供应商时清空（前缀匹配 providerId:），避免悬空引用
          if (models.defaultImageModelId?.startsWith(`${providerId}:`)) models.defaultImageModelId = null
          await writeProviderConfigPair(transaction, inkmindDir, modelsPath, models, auth)
          return { success: true }
        })
      })
    } catch (err) {
      return { success: false as const, reason: toReason(err) }
    }
  })

  // EP-17-test：连接测试（GET 模型清单发现口径，settings.ts MODEL_DISCOVER 同型）
  ipcMain.handle(C().ipcChannels.SETTINGS_IMAGE_TEST, async (_event, data: unknown) => {
    try {
      const input = requireRecord(data, '连接测试参数无效', invalidImageInput)
      const providerId = requireString(input.id, '连接测试参数无效', undefined, invalidImageInput)
      const inkmindDir = await requireInkmindDir()
      const models = await readModelsFile(join(inkmindDir, C().paths.modelsFile))
      const provider = (models.imageProviders ?? []).find(p => p.id === providerId)
      if (!provider) throw invalidImageInput('供应商不存在')
      const auth = await loadAuthMap(inkmindDir)
      const encryptedKey = auth[imageAuthKey(providerId)]
      if (!encryptedKey) throw invalidImageInput('请先填写 API Key 后再测试连接')
      const apiKey = SafeStorageHelper.decrypt(encryptedKey)
      return { success: true as const, models: await testImageProvider(provider, apiKey) }
    } catch (err) {
      return { success: false as const, reason: toReason(err) }
    }
  })

  // EP-17-discover：获取模型列表（支持已保存供应商与配置弹窗未保存草稿）。
  // 与文本供应商「获取模型」同口径：按 api 分流 GET /models；草稿 apiKey 留空时编辑态回退已保存密钥，
  // 新建/无密钥场景按匿名请求探测（本地免密图像服务可用，需要密钥的端点由 HTTP 错误文案引导）。
  ipcMain.handle(C().ipcChannels.SETTINGS_IMAGE_DISCOVER, async (_event, data: unknown) => {
    try {
      const input = requireRecord(data, '模型发现参数无效', invalidImageInput)
      let providerId = ''
      if (input.providerId !== undefined && input.providerId !== null) {
        if (typeof input.providerId !== 'string' || input.providerId.includes('\0')) throw invalidImageInput('模型发现参数无效')
        providerId = input.providerId.trim()
      }
      const inkmindDir = await requireInkmindDir()
      let savedProvider: ImageProviderEntry | undefined
      if (providerId) {
        const models = await readModelsFile(join(inkmindDir, C().paths.modelsFile))
        savedProvider = (models.imageProviders ?? []).find(p => p && p.id === providerId)
        if (!savedProvider) throw invalidImageInput('供应商不存在')
      }
      const cfg = C().imageGeneration
      const rawApi = input.api !== undefined && input.api !== null && input.api !== ''
        ? input.api
        : savedProvider?.api
      if (typeof rawApi !== 'string' || !cfg.apiTypes.includes(rawApi)) throw invalidImageInput('API 类型无效')
      const api = rawApi as ImageApiType
      let baseUrl: string | undefined
      if (input.baseUrl !== undefined && input.baseUrl !== null && String(input.baseUrl).trim() !== '') {
        if (typeof input.baseUrl !== 'string' || input.baseUrl.length > C().validation.providerUrlMaxLength || input.baseUrl.includes('\0')) {
          throw invalidImageInput('图像服务地址无效')
        }
        assertValidHttpUrl(input.baseUrl.trim(), '图像服务地址无效', invalidImageInput)
        baseUrl = input.baseUrl.trim()
      } else if (savedProvider && typeof savedProvider.baseUrl === 'string' && savedProvider.baseUrl.trim()) {
        baseUrl = savedProvider.baseUrl.trim()
      }
      if (api !== 'google-generative-ai' && !baseUrl) throw invalidImageInput('图像服务地址无效')
      let headers: Record<string, string> | undefined
      if (input.headers !== undefined) {
        const isPlainObject = (value: unknown): value is Record<string, unknown> =>
          typeof value === 'object' && value !== null && !Array.isArray(value)
        if (!isPlainObject(input.headers) || Object.values(input.headers).some(v => typeof v !== 'string')) {
          throw invalidImageInput('headers 必须是值全为字符串的对象')
        }
        headers = input.headers as Record<string, string>
      } else if (savedProvider?.headers && typeof savedProvider.headers === 'object' && !Array.isArray(savedProvider.headers)) {
        const safeHeaders: Record<string, string> = {}
        for (const [key, value] of Object.entries(savedProvider.headers)) {
          if (typeof value === 'string') safeHeaders[key] = value
        }
        if (Object.keys(safeHeaders).length > 0) headers = safeHeaders
      }
      let draftKey = ''
      if (input.apiKey !== undefined && input.apiKey !== null) {
        if (typeof input.apiKey !== 'string' || input.apiKey.length > C().validation.providerApiKeyMaxLength || input.apiKey.includes('\0')) {
          throw invalidImageInput('API Key 无效')
        }
        draftKey = input.apiKey.trim()
      }
      let apiKey = draftKey
      if (!apiKey && providerId) {
        const auth = await loadAuthMap(inkmindDir)
        const encryptedKey = auth[imageAuthKey(providerId)]
        if (encryptedKey) apiKey = SafeStorageHelper.decrypt(encryptedKey)
      }
      const discovered = await testImageProvider({ api, baseUrl, headers }, apiKey)
      return { success: true as const, models: discovered }
    } catch (err) {
      return { success: false as const, reason: toReason(err) }
    }
  })

  // EP-17-default-save：默认图像模型（null=清除；字符串必须为已配置的 providerId:modelId 引用）
  ipcMain.handle(C().ipcChannels.SETTINGS_IMAGE_DEFAULT_SAVE, async (_event, data: unknown) => {
    try {
      const input = requireRecord(data, '默认图像模型参数无效', invalidImageInput)
      const raw = input.modelId
      if (raw !== null && typeof raw !== 'string') throw invalidImageInput('默认图像模型参数无效')
      // 空/纯空白串是畸形载荷：resolveImageModelRef 把空引用视作「未提供」回退当前默认值，
      // 存在性校验会放行，随后被落成 '' 空引用（本通道契约是 null=清除），
      // 且 '' 经 ?? null 原样下发渲染端，与「未设置」语义分叉
      if (typeof raw === 'string' && !raw.trim()) throw invalidImageInput('默认图像模型参数无效')
      // 读改写段经设置共享串行锁：进入锁后才重新取得工作空间。
      return await withSettingsFileLock(async () => {
        const inkmindDir = await requireInkmindDir()
        const modelsPath = join(inkmindDir, C().paths.modelsFile)
        // 双文件事务 + 严格 JSON 快照：models.json 损坏/不可读时连同备份拒绝，绝不能用
        // readModelsFile 的宽容默认值回写覆盖全部供应商；只改 defaultImageModelId 单个字段，
        // 原文件其余字段（含手工扩展未知键）原样保留。
        return await withProviderConfigTransaction(inkmindDir, async transaction => {
          const models: ModelsFile = await readModelsFile(modelsPath, { strict: true })
          let target: Record<string, unknown>
          try {
            const parsed: unknown = JSON.parse(await readFile(modelsPath, 'utf-8'))
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('models.json 顶层不是对象')
            target = parsed as Record<string, unknown>
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
            target = { providers: [] }
          }
          if (typeof raw === 'string') {
            // 存在性经 resolveImageModelRef 单一来源校验（引用形态/供应商/模型三级，中文报错）
            resolveImageModelRef(models, raw)
            target.defaultImageModelId = raw.trim()
          } else {
            target.defaultImageModelId = null
          }
          await transaction.write(async () => {
            await writeJson(modelsPath, target)
          })
          return { success: true }
        })
      })
    } catch (err) {
      return { success: false as const, reason: toReason(err) }
    }
  })
}
