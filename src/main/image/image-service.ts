// 图片生成服务（封面图）：main 侧唯一底层实现，ipc/image.ts（面板路径）与 dsh-tools generate_image（工具路径）共用。
// 供应商协议两种（真源 C().imageGeneration.apiTypes）：openai-images（OpenAI 兼容 /images/*）与
// google-generative-ai（Gemini generateContent）；配置读 models.json imageProviders 段，
// API Key 读 local/auth.json（键名 image:<providerId>，SafeStorageHelper 解密，与文本供应商同口径）。
import { join, extname, basename } from 'node:path'
import { mkdir, readFile, writeFile, lstat } from 'node:fs/promises'
import type { Stats } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { C, compiledRegex } from '../../shared/app-config.js'
import { INKMIND_DIR } from '../../shared/protocol.js'
import type { WindowManager } from '../window-manager.js'
import { getWorkspaceRoot, readAppConfigStrict } from '../fs/workspace-init.js'
import { readModelsFile, type ModelsFile, type ImageProviderEntry } from '../fs/models-config.js'
import { assertNovelPath } from '../fs/novel-ops.js'
import { assertCanonicalWorkspacePath, isInkmindPathSegment } from '../fs/workspace-path-guard.js'
import { loadAuthMap } from '../fs/local-credentials.js'
import { SafeStorageHelper } from '../safe-storage.js'
import type { GeneratedImageFile, ImageGenerateRequest, ImageGeneratedPayload } from '../../shared/types/image.js'
import { sendRendererEvent } from '../renderer-events.js'

import { describeError } from '../../shared/error-text.js'
import { replacePlaceholder } from '../../shared/text-template.js'
import { createOpenAiImageFetch } from './openai-image-fetch.js'
export type { GeneratedImageFile } from '../../shared/types/image.js'

/** 生成请求（契约 §3）：IPC 载荷 ImageGenerateRequest + 调用方注入的取消信号 */
interface GenerateImageRequest extends ImageGenerateRequest {
  signal?: AbortSignal
}

interface GenerateImageOutcome {
  files: GeneratedImageFile[]
  /** 实际使用的完整模型引用（providerId:modelId） */
  model: string
  /** 中文告警（不支持的参数被忽略、SDK 告警转写等；不阻断产物） */
  warnings: string[]
}

// ---------------------------------------------------------------------------
// 任务注册表（UI 路径取消：ipc/image.ts 注册 AbortController，IMAGE_CANCEL 触发 abort）
// ---------------------------------------------------------------------------

const imageTasks = new Map<string, { controller: AbortController; novelId: string }>()

/** 注册生成任务，并绑定发起它的小说窗口。 */
export function registerImageTask(taskId: string, controller: AbortController, novelId = ''): void {
  imageTasks.set(taskId, { controller, novelId })
}

/** 仅允许同一小说窗口取消自己的任务；测试及内部兼容调用可省略归属。 */
export function cancelImageTask(taskId: string, novelId?: string): boolean {
  const task = imageTasks.get(taskId)
  if (!task || (novelId !== undefined && task.novelId !== novelId)) return false
  task.controller.abort()
  return true
}

/** 注销任务（生成结束——成功/失败/取消——后由调用方清理，防注册表泄漏） */
export function unregisterImageTask(taskId: string): void {
  imageTasks.delete(taskId)
}

// ---------------------------------------------------------------------------
// IMAGE_GENERATED 推送（工具路径 dsh-tools 拿不到 windowManager：注册 IPC 时挂接模块级引用）
// ---------------------------------------------------------------------------

let imageWindowManager: WindowManager | null = null

/** registerImageIpc 启动时挂接窗口管理器（image-service 不直接依赖窗口装配顺序） */
export function attachImageWindowManager(windowManager: WindowManager): void {
  imageWindowManager = windowManager
}

/**
 * 向对应 novel 窗口推送 IMAGE_GENERATED（聊天图片结果卡与文件树刷新消费）。
 * 尽力而为：窗口未打开/管理器未挂接仅留痕，不抛错——产物已落盘，推送失败不构成生成失败。
 */
export function emitGeneratedImages(novelId: string, files: GeneratedImageFile[], model: string, source: ImageGeneratedPayload['source']): void {
  try {
    const webContents = imageWindowManager?.getWebContents(novelId)
    if (!webContents) {
      console.warn('[image-service] 图片生成事件推送跳过（窗口不可用）:', { novelId, source })
      return
    }
    const payload: ImageGeneratedPayload = { novelId, files, model, source }
    sendRendererEvent(webContents, C().ipcChannels.IMAGE_GENERATED, payload)
  } catch (err) {
    console.error('[image-service] 图片生成事件推送失败:', err)
  }
}

// ---------------------------------------------------------------------------
// 配置解析（models.json imageProviders + auth.json）
// ---------------------------------------------------------------------------

/** auth.json 中图像供应商 API Key 的键名（契约 §1：image:<providerId>；写侧 ipc/image.ts 同源） */
export function imageAuthKey(providerId: string): string {
  return `image:${providerId}`
}

/** 已配置图像模型清单（工具可见性门控 / 设置面板默认模型下拉 / 解析失败错误提示共用） */
export async function listConfiguredImageModels(agentDir: string): Promise<Array<{ providerId: string; providerName: string; modelId: string; label: string }>> {
  const models = await readModelsFile(join(agentDir, C().paths.modelsFile))
  return collectImageModels(models)
}

/** 全部图像模型引用清单（'providerId:modelId'）：默认图像模型自动补位与悬空引用判定共用同一枚举 */
export function collectImageModelRefs(models: ModelsFile): string[] {
  return collectImageModels(models).map(item => `${item.providerId}:${item.modelId}`)
}

/**
 * 图像工具是否已完整配置（未配置时不注入 generate_image / edit_image 到代理循环）：
 * 需要至少一个图像供应商同时具备 Base URL（Google 可用官方端点）、模型 ID、默认图像模型引用与已保存的 API Key；
 * 任一缺失都按未配置处理，工具对模型不可见。
 */
export async function hasImageModelConfigured(agentDir: string): Promise<boolean> {
  const models = await readModelsFile(join(agentDir, C().paths.modelsFile))
  if (collectImageModels(models).length === 0) return false
  let resolved: ResolvedImageModel
  try {
    resolved = resolveImageModelRef(models)
  } catch {
    return false
  }
  const provider = resolved.provider
  if (provider.api !== 'google-generative-ai' && !provider.baseUrl?.trim()) return false
  if (!provider.models?.some(model => model && model.id === resolved.modelId)) return false
  try {
    const auth = await loadAuthMap(agentDir)
    const encrypted = auth[imageAuthKey(provider.id)]
    return typeof encrypted === 'string' && encrypted.trim() !== ''
  } catch {
    return false
  }
}

/** ModelsFile → 全量图像模型清单（readModelsFile 已做元素级自愈，此处再过滤缺字符串 id 的损坏条目） */
function collectImageModels(models: ModelsFile): Array<{ providerId: string; providerName: string; modelId: string; label: string }> {
  const result: Array<{ providerId: string; providerName: string; modelId: string; label: string }> = []
  for (const provider of models.imageProviders ?? []) {
    if (!provider || typeof provider.id !== 'string' || !provider.id) continue
    for (const model of provider.models ?? []) {
      if (!model || typeof model.id !== 'string' || !model.id) continue
      result.push({
        providerId: provider.id,
        providerName: provider.name?.trim() || provider.id,
        modelId: model.id,
        label: model.label?.trim() || model.id
      })
    }
  }
  return result
}

/** 模型引用解析结果 */
interface ResolvedImageModel {
  provider: ImageProviderEntry
  /** 供应商内模型 ID（不含 providerId: 前缀） */
  modelId: string
  /** 完整引用（providerId:modelId），用于结果回显与日志 */
  fullId: string
}

/**
 * 解析 'providerId:modelId' 引用（导出供单测）：缺省用 defaultImageModelId；
 * 未配置/形态非法/供应商或模型不存在一律抛中文 Error（附已配置模型清单，用户可自纠）。
 */
export function resolveImageModelRef(models: ModelsFile, modelId?: string | null): ResolvedImageModel {
  const ref = (modelId ?? '').trim() || (models.defaultImageModelId ?? '').trim()
  // 缺省引用有两种未配置形态，给出各自的引导：完全没配图像模型（去添加供应商与模型）
  // 与配了模型但没设默认（去设默认模型）——混用同一条会把用户引回已完成的动作
  if (!ref) {
    throw new Error(collectImageModels(models).length > 0
      ? C().imageGeneration.noDefaultModelMessage
      : C().imageGeneration.notConfiguredMessage)
  }
  const sepIndex = ref.indexOf(':')
  if (sepIndex <= 0 || sepIndex === ref.length - 1) {
    throw new Error(`图像模型引用无效：${ref}（应为 providerId:modelId 形态）`)
  }
  const providerId = ref.slice(0, sepIndex)
  const bareModelId = ref.slice(sepIndex + 1)
  // 条目级守卫（readModelsFile 已过滤 null 元素，此处再防直调方传入损坏数据抛英文 TypeError）
  const provider = (models.imageProviders ?? []).find(p => p && p.id === providerId)
  const model = (provider?.models ?? []).find(m => m && m.id === bareModelId)
  if (!provider || !model) {
    const configured = collectImageModels(models).map(m => m.providerId + ':' + m.modelId)
    throw new Error(`图像模型不存在：${ref}（已配置模型：${configured.length > 0 ? configured.join('、') : '无'}）`)
  }
  return { provider, modelId: bareModelId, fullId: `${providerId}:${bareModelId}` }
}

/** 读取供应商 API Key 明文（auth.json 密文经 SafeStorageHelper 解密；未配置抛中文错误） */
async function loadImageApiKey(inkmindDir: string, providerId: string): Promise<string> {
  const auth = await loadAuthMap(inkmindDir)
  const encrypted = auth[imageAuthKey(providerId)]
  if (!encrypted) throw new Error(`图像供应商 ${providerId} 未配置 API Key，请到 设置 → 模型工具 → 图像生成与编辑工具 中填写`)
  return SafeStorageHelper.decrypt(encrypted)
}

// ---------------------------------------------------------------------------
// 提示词与落盘纯函数（导出供单测）
// ---------------------------------------------------------------------------

/**
 * 书名/作者名文字渲染约束追加（纯函数）：title/author 各自 trim 非空才追加对应模板
 * （模板真源 C().imageGeneration.titleInstructionTemplate / authorInstructionTemplate）。
 * 书名/作者名是用户或模型自由文本：占位符替换单源 replacePlaceholder，
 * 值含 $&/$' 等序列时不被解释为替换模式（authorInstructionTemplate 含两处 {author}，全量替换）。
 */
export function applyTitleAuthor(prompt: string, title?: string, author?: string): string {
  const cfg = C().imageGeneration
  let result = prompt
  const trimmedTitle = title?.trim()
  if (trimmedTitle) result += `\n\n${replacePlaceholder(cfg.titleInstructionTemplate, '{title}', trimmedTitle)}`
  const trimmedAuthor = author?.trim()
  if (trimmedAuthor) result += `\n\n${replacePlaceholder(cfg.authorInstructionTemplate, '{author}', trimmedAuthor)}`
  return result
}

/**
 * 生成产物文件名（纯函数）：模板 {timestamp} 替换为生成时刻毫秒数；total>1 时追加 -1/-2 序号；
 * 扩展名按 mediaType 经 C().imageGeneration.mediaTypes 映射，未知 mediaType 回退 image/png 的映射值。
 */
export function buildImageFileName(template: string, timestamp: number | string, mediaType: string, index: number, total: number): string {
  const mediaTypes = C().imageGeneration.mediaTypes
  const ext = Object.hasOwn(mediaTypes, mediaType) ? mediaTypes[mediaType] : mediaTypes['image/png']
  const withTimestamp = replacePlaceholder(template, '{timestamp}', String(timestamp))
  const existingExt = extname(withTimestamp)
  const stem = existingExt ? withTimestamp.slice(0, -existingExt.length) : withTimestamp
  const sequence = total > 1 ? `-${index + 1}` : ''
  const fileName = `${stem}${sequence}${ext}`
  assertSafeImageFileName(fileName)
  return fileName
}

function assertSafeImageFileName(fileName: string): void {
  if (!fileName || fileName === '.' || fileName === '..' || fileName !== basename(fileName)
    || /[\\/:\0]/.test(fileName) || compiledRegex(C().validation.entryNameForbiddenChars).test(fileName)) {
    throw new Error('图片文件名无效')
  }
}

function hasConfirmedImageSignature(bytes: Uint8Array, extension: string): boolean {
  const ext = extension.toLowerCase()
  if (ext === '.png') return bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a
  if (ext === '.jpg' || ext === '.jpeg') return bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff
  if (ext === '.gif') {
    const header = bytes.length >= 6 ? String.fromCharCode(...bytes.slice(0, 6)) : ''
    return header === 'GIF87a' || header === 'GIF89a'
  }
  if (ext === '.webp') return bytes.length >= 12 && String.fromCharCode(...bytes.slice(0, 4)) === 'RIFF' && String.fromCharCode(...bytes.slice(8, 12)) === 'WEBP'
  if (ext === '.bmp') return bytes.length >= 2 && bytes[0] === 0x42 && bytes[1] === 0x4d
  if (ext === '.ico') return bytes.length >= 4 && bytes[0] === 0x00 && bytes[1] === 0x00 && bytes[2] === 0x01 && bytes[3] === 0x00
  if (ext === '.svg') {
    const prefix = new TextDecoder().decode(bytes.slice(0, 256)).trimStart().toLowerCase()
    return prefix.startsWith('<svg') || prefix.startsWith('<?xml') && prefix.includes('<svg')
  }
  return false
}

/**
 * .inkmind 段黑名单判定（输出目录守卫与参考图守卫共用）：Windows/macOS 默认文件系统大小写不敏感，
 * 且 Win32 会剥离路径分量的尾部点/空格；统一委托 canonical 守卫的平台归一，
 * 覆盖 '.InkMind'、'.inkmind.' 等变体。
 */
function isInkmindSegment(segment: string): boolean {
  return isInkmindPathSegment(segment)
}

/** 工作空间相对路径守卫文案（各场景措辞由调用方注入，规则本身单一实现） */
interface WorkspaceRelativeMessages {
  /** 空值/NUL/归一后为空（指向小说目录本身） */
  invalid: string
  /** 绝对路径或盘符 */
  absolute: string
  /** '..' 遍历段 */
  traversal: string
  /** .inkmind 配置目录段 */
  inkmind: string
}

/**
 * 工作空间相对路径守卫内核（输出目录与参考图共用同一威胁模型）：拒绝空值/NUL、绝对路径与盘符、
 * '..' 遍历段与 .inkmind 配置目录段（win32 归一小写比较），返回折叠 '.'/空段后的 POSIX 相对路径。
 * 两处守卫曾各持一份实现，任一侧后续补规则而另一侧遗漏即静默放行——规则收在此单一实现。
 */
function normalizeWorkspaceRelative(value: string, messages: WorkspaceRelativeMessages): string {
  const text = value.trim()
  if (!text || text.includes('\0')) throw new Error(messages.invalid)
  const posix = text.replace(/\\/g, '/')
  if (posix.startsWith('/') || /^[A-Za-z]:/.test(posix)) throw new Error(messages.absolute)
  const segments = posix.split('/')
  if (segments.some(segment => segment === '..')) throw new Error(messages.traversal)
  // 任意段拒绝 .inkmind（与 dsh-tools validatePath 写黑名单同口径：设计/.inkmind/x 不得绕过）
  if (segments.some(isInkmindSegment)) throw new Error(messages.inkmind)
  // 折叠 '.' 段与空段（'设计//封面'、'./设计' 等变体归一），尾段为空说明以 '/' 结尾，直接去除
  const normalized = segments.filter(segment => segment && segment !== '.').join('/')
  if (!normalized) throw new Error(messages.invalid)
  return normalized
}

/**
 * 落盘目录守卫（纯函数）：outputDir 为小说工作空间相对路径——拒绝绝对路径/盘符、'..' 遍历段
 * 与 .inkmind 配置目录前缀（dsh-tools validatePath 同口径），返回归一后的 POSIX 相对路径。
 */
export function assertSafeOutputDir(outputDir: string): string {
  return normalizeWorkspaceRelative(outputDir, {
    invalid: '图片输出目录无效',
    absolute: '图片输出目录必须是工作空间内的相对路径',
    traversal: '图片输出目录不得包含路径遍历（..）',
    inkmind: '图片输出目录不得指向应用配置目录（.inkmind）'
  })
}

/**
 * 参考图 / 蒙版图路径守卫：与输出目录同口径（工作空间内相对路径、禁 ..、禁 .inkmind——win32 归一小写比较）
 */
function assertSafeReferencePath(imagePath: string, label: '参考图' | '蒙版图' = '参考图'): string {
  // 参考图场景的遍历段与 .inkmind 目录共用一条文案（既有测试钉住的措辞）
  return normalizeWorkspaceRelative(imagePath, {
    invalid: `${label}路径无效`,
    absolute: `${label}必须是工作空间内的相对路径`,
    traversal: `${label}路径无效（禁止路径遍历与 .inkmind 目录）`,
    inkmind: `${label}路径无效（禁止路径遍历与 .inkmind 目录）`
  })
}

// ---------------------------------------------------------------------------
// 图像工作模式与 OpenAI 官方参数（纯函数，导出供单测）
// ---------------------------------------------------------------------------

const IMAGE_MODES: readonly string[] = ['auto', 'text-to-image', 'image-to-image', 'image-edit']
const IMAGE_QUALITIES: readonly string[] = ['auto', 'low', 'medium', 'high', 'xhigh', 'max', 'standard', 'hd']
const IMAGE_BACKGROUNDS: readonly string[] = ['auto', 'transparent', 'opaque']
const IMAGE_OUTPUT_FORMATS: readonly string[] = ['png', 'jpeg', 'webp']
const IMAGE_MODERATIONS: readonly string[] = ['auto', 'low']
const IMAGE_STYLES: readonly string[] = ['vivid', 'natural']
const IMAGE_INPUT_FIDELITIES: readonly string[] = ['high', 'low']

export type ResolvedImageMode = 'text-to-image' | 'image-to-image' | 'image-edit'

/** 裁决图像工作模式（auto 按输入推导）并拦截互相矛盾的组合（抛出中文原因） */
export function resolveImageOperation(input: {
  mode?: unknown
  referencePaths?: readonly string[]
  maskPath?: string
}): ResolvedImageMode {
  const rawMode = input.mode === undefined || input.mode === null ? 'auto' : input.mode
  if (typeof rawMode !== 'string' || !IMAGE_MODES.includes(rawMode)) {
    throw new Error(`图片模式无效：${String(rawMode)}（可选：auto、text-to-image、image-to-image、image-edit）`)
  }
  const mode = rawMode as ImageGenerateRequest['mode'] ?? 'auto'
  const hasReferences = (input.referencePaths?.length ?? 0) > 0
  const hasMask = typeof input.maskPath === 'string' && input.maskPath.trim().length > 0
  if (hasMask) {
    if (mode === 'text-to-image' || mode === 'image-to-image') {
      throw new Error('蒙版图只能用于图片编辑模式（image-edit）')
    }
    if (!hasReferences) throw new Error('图片编辑模式使用蒙版图时必须同时提供底图（referencePaths）')
    if ((input.referencePaths?.length ?? 0) !== 1) throw new Error('使用蒙版图进行图片编辑时只能提供 1 张底图')
    return 'image-edit'
  }
  if (mode === 'auto') return hasReferences ? 'image-to-image' : 'text-to-image'
  if (mode === 'text-to-image') {
    if (hasReferences) throw new Error('文生图模式（text-to-image）不能传入参考图')
    return 'text-to-image'
  }
  if (mode === 'image-to-image' || mode === 'image-edit') {
    if (!hasReferences) throw new Error(`${mode === 'image-to-image' ? '图生图' : '图片编辑'}模式必须提供参考图（referencePaths）`)
    return mode
  }
  return hasReferences ? 'image-to-image' : 'text-to-image'
}

/** 校验 OpenAI 官方可选参数（值域与官方文档一致；未传/空串视为缺省） */
function validateImageOptions(req: GenerateImageRequest): void {
  const checks: Array<[keyof GenerateImageRequest, readonly string[], string, string]> = [
    ['quality', IMAGE_QUALITIES, '图片质量', 'auto、low、medium、high、xhigh、max、standard、hd'],
    ['background', IMAGE_BACKGROUNDS, '图片背景', 'auto、transparent、opaque'],
    ['outputFormat', IMAGE_OUTPUT_FORMATS, '输出格式', 'png、jpeg、webp'],
    ['moderation', IMAGE_MODERATIONS, '内容审核级别', 'auto、low'],
    ['style', IMAGE_STYLES, '图片风格', 'vivid、natural'],
    ['inputFidelity', IMAGE_INPUT_FIDELITIES, '输入保真度', 'high、low']
  ]
  for (const [key, allowed, label, options] of checks) {
    const value = req[key]
    if (value === undefined) continue
    if (typeof value !== 'string' || !allowed.includes(value)) {
      throw new Error(`${label}参数无效：${String(value)}（可选：${options}）`)
    }
  }
  if (req.outputCompression !== undefined) {
    if (typeof req.outputCompression !== 'number' || !Number.isInteger(req.outputCompression) || req.outputCompression < 0 || req.outputCompression > 100) {
      throw new Error('输出压缩率参数无效（须为 0-100 的整数）')
    }
  }
  if (req.user !== undefined && (typeof req.user !== 'string' || req.user.length > 256 || req.user.includes('\0'))) {
    throw new Error('用户标识参数无效')
  }
  if (req.coverText !== undefined && typeof req.coverText !== 'boolean') {
    throw new Error('封面文字开关参数无效')
  }
}

/** 读取工作空间内图像输入（参考图 / 蒙版图）：路径守卫 + canonical 围栏 + 大小上限 + 图像签名确认 */
async function readWorkspaceImageInput(
  cwd: string,
  inputPath: string,
  label: '参考图' | '蒙版图'
): Promise<Uint8Array> {
  const safeRel = assertSafeReferencePath(inputPath, label)
  // allowMissing：缺失由下方 exists 判定转成面向用户的中文原因（带相对路径），
  // 不用 canonical 默认的「路径不存在：<绝对路径>」把本机绝对路径抛到渲染层
  const target = assertCanonicalWorkspacePath(cwd, safeRel, { kind: 'file', allowMissing: true, blockConfig: true })
  if (!target.exists) throw new Error(`${label}读取失败：${inputPath}（文件不存在或不可读）`)
  let info: Stats
  try {
    info = await lstat(target.absPath)
    // 具体拒绝原因在 cause 里保留（调用方 toast 见统一外层消息），不在此处直达渲染层
    if (info.isSymbolicLink() || !info.isFile()) throw new Error(`${label}不是普通文件`)
  } catch (err) {
    throw new Error(`${label}读取失败：${inputPath}（文件不存在或不可读）`, { cause: err })
  }
  // 单文件体积上限（真源 limits.externalPickMaxFileSize，与 IPC 面板 stat 先行同口径）：
  // 读盘前判限，超限文件不进内存；上限拒绝在 try 外抛出（原因直达，不入「读取失败」包装）
  if (info.size > C().limits.externalPickMaxFileSize) {
    throw new Error(`${label}超出单文件大小上限（${C().limits.externalPickMaxFileSize} 字节）：${inputPath}`)
  }
  let bytes: Buffer
  try {
    bytes = await readFile(target.absPath)
    assertCanonicalWorkspacePath(cwd, safeRel, { kind: 'file', blockConfig: true })
  } catch (err) {
    throw new Error(`${label}读取失败：${inputPath}（文件不存在或不可读）`, { cause: err })
  }
  const extension = extname(safeRel).toLowerCase()
  if (label === '蒙版图' && extension !== '.png') throw new Error(`蒙版图必须是 PNG 格式：${inputPath}`)
  const allowedExtensions = new Set(Object.values(C().imageGeneration.mediaTypes).map(value => value.toLowerCase()))
  if (!allowedExtensions.has(extension) || !hasConfirmedImageSignature(bytes, extension)) {
    throw new Error(`${label}不是受支持的图像文件：${inputPath}`)
  }
  return new Uint8Array(bytes)
}

// ---------------------------------------------------------------------------
// 书名/作者名（书名+作者名唯一解析点：封面系统提示注入与 generate_image 工具共用）
// ---------------------------------------------------------------------------

/** 有效书籍元信息（书名=记录展示名、占位名兜底恒非空；作者名=单本 author → 全局 defaultAuthorName → 空串）。
 *  全局会话（novelId=__global__）与记录缺失显式返回 null——消费方跳过注入，封面门禁按空作者名拒绝。
 *  读取失败（配置损坏等）同样降级 null 并留痕 */
interface EffectiveNovelMeta {
  title: string
  author: string
}

export async function getEffectiveNovelMeta(novelId: string): Promise<EffectiveNovelMeta | null> {
  if (!novelId || novelId === C().globalAssistant.sessionId) return null
  try {
    const config = await readAppConfigStrict()
    const novel = config.novels.find(item => item && item.id === novelId)
    if (!novel) return null
    const title = typeof novel.name === 'string' && novel.name.trim() ? novel.name.trim() : C().app.untitledNovelName
    const author = novel.author?.trim() || config.defaultAuthorName?.trim() || ''
    return { title, author }
  } catch (err) {
    console.warn('[image-service] 书名/作者名解析失败，按 null 降级:', err)
    return null
  }
}

// ---------------------------------------------------------------------------
// 生成主流程
// ---------------------------------------------------------------------------

/** novelId → 小说目录绝对路径；记录路径与目录名/真实身份统一由 novel-ops canonical 守卫裁决。 */
async function resolveNovelCwd(workspaceRoot: string, novelId: string): Promise<string> {
  const config = await readAppConfigStrict()
  const record = config.novels.find(item => item && item.id === novelId)
  if (!record || typeof record.path !== 'string' || !record.path) throw new Error(`小说记录不存在：${novelId}`)
  assertNovelPath(workspaceRoot, record.path, novelId)
  assertCanonicalWorkspacePath(workspaceRoot, record.path, { kind: 'directory', blockConfig: true })
  return record.path
}

/** size 预设（'1024x1536'）→ Google imageConfig 支持的宽高比（'2:3'）：约分后不在 SDK 枚举内返回 null */
function sizeToGoogleAspectRatio(size: string): `${number}:${number}` | null {
  const match = /^(\d+)x(\d+)$/.exec(size)
  if (!match) return null
  const width = Number(match[1])
  const height = Number(match[2])
  const gcd = (a: number, b: number): number => (b === 0 ? a : gcd(b, a % b))
  const divisor = gcd(width, height) || 1
  const ratio = `${width / divisor}:${height / divisor}` as `${number}:${number}`
  // @ai-sdk/google imageConfig.aspectRatio 的 zod 枚举（协议级清单，与 SDK 版本对齐）：
  // 枚举外的比值会被 provider 校验拒绝，宁缺毋滥回退模型默认比例
  const supported: readonly string[] = ['1:1', '2:3', '3:2', '3:4', '4:3', '4:5', '5:4', '9:16', '16:9', '21:9', '1:8', '8:1', '1:4', '4:1']
  return supported.includes(ratio) ? ratio : null
}

/** SDK 告警（英文对象）→ 中文字符串（并入 outcome.warnings 供 UI/工具结果展示） */
function describeSdkWarning(warning: unknown): string {
  if (!warning || typeof warning !== 'object') return String(warning)
  const record = warning as { type?: unknown; feature?: unknown; message?: unknown; details?: unknown }
  if (record.type === 'unsupported' && typeof record.feature === 'string') {
    return `当前模型不支持参数 ${record.feature}，已忽略`
  }
  if (typeof record.message === 'string' && record.message) return record.message
  return `模型告警：${JSON.stringify(warning)}`
}

function isAbortError(err: unknown): boolean {
  return err instanceof Error && (err.name === 'AbortError' || err.name === 'TimeoutError')
}

/** 错误消息归一：非 Error 值转字符串；Error 取其 message 原样透传——
 *  调用方（generateImages 的 throw）统一拼接中文前缀「图片生成失败：」，
 *  SDK 英文详情保留在前缀之后供用户排查（不做逐码翻译，映射表会随 SDK 演进失准） */
function toChineseMessage(err: unknown): string {
  return describeError(err)
}

/**
 * 生成封面图片（契约 §3 唯一底层入口）：解析模型与凭据 → applyTitleAuthor 组装提示词 →
 * AI SDK generateImage → 产物落盘 设计/封面设计（可覆盖）→ 返回工作空间相对路径清单。
 * cwd 由 novelId 经 config.json novels 记录内部解析（IPC 面板与 dsh 工具两条路径同口径）。
 */
export async function generateImages(req: GenerateImageRequest): Promise<GenerateImageOutcome> {
  const startedAt = Date.now()
  const cfg = C().imageGeneration
  const prompt = req.prompt?.trim()
  if (!prompt) throw new Error('图片生成提示词不能为空')

  const workspaceRoot = await getWorkspaceRoot()
  if (!workspaceRoot) throw new Error(C().uiMessages.workspaceNotReady)
  const inkmindDir = join(workspaceRoot, INKMIND_DIR)
  const cwd = await resolveNovelCwd(workspaceRoot, req.novelId)
  // 列表页会话（全局助手）按技能正文习惯给 `<小说目录>/…` 前缀；本函数内所有路径参数都相对小说 cwd。
  // 统一剥掉与本小说目录同名的一层前缀，两种写法都收敛到同一口径（只剥一层，且只剥目录名本身）。
  const novelPrefix = `${basename(cwd)}/`
  const stripNovelPrefix = (value: string): string => {
    const posix = value.replace(/\\/g, '/')
    return posix.startsWith(novelPrefix) ? posix.slice(novelPrefix.length) : value
  }
  const requestedOutputDir = req.outputDir === undefined ? undefined : stripNovelPrefix(req.outputDir)
  const requestedReferencePaths = req.referencePaths?.map(stripNovelPrefix)
  const requestedMaskPath = req.maskPath === undefined ? undefined : stripNovelPrefix(req.maskPath)

  // 参数白名单校验（IPC 层已校验一道，工具路径直调此处兜底）；size 非字符串先归默认值再 trim，避免英文 TypeError 先于白名单校验抛出
  const size = (typeof req.size === 'string' ? req.size : cfg.defaultSize).trim()
  if (!cfg.sizePresets.includes(size)) throw new Error(`图片尺寸无效：${size}（可选：${cfg.sizePresets.join('、')}）`)
  const n = req.n ?? 1
  if (!Number.isInteger(n) || n < 1 || n > cfg.maxCandidates) throw new Error(`生成张数无效：${n}（1-${cfg.maxCandidates}）`)

  // 图像工作模式与 OpenAI 官方参数校验（auto 按输入推导：无参考图=文生图；有参考图=图生图；带蒙版=图片编辑）
  const referencePaths = requestedReferencePaths ?? []
  if (referencePaths.length > C().limits.externalPickMaxFileCount) {
    throw new Error(`参考图数量超出上限（最多 ${C().limits.externalPickMaxFileCount} 张）`)
  }
  const maskPath = typeof requestedMaskPath === 'string' && requestedMaskPath.trim() ? requestedMaskPath.trim() : undefined
  const operation = resolveImageOperation({ mode: req.mode, referencePaths, maskPath })
  validateImageOptions(req)

  const models = await readModelsFile(join(inkmindDir, C().paths.modelsFile))
  const resolved = resolveImageModelRef(models, req.modelId)
  const apiKey = await loadImageApiKey(inkmindDir, resolved.provider.id)
  // 封面口径（coverText 缺省 true）：强迫书名/作者名渲染进画面——title 缺省取记录展示名（占位名兜底恒非空）；
  // author 两级回退（单本 → 全局默认）后仍为空 = 拒绝生成，中文引导设置作者名。
  // 非封面（coverText=false，角色三视图/场景/道具等）：不解析书目元信息、不强制作者名，仅追加显式传入的文字约束。
  let finalPrompt = prompt
  if (req.coverText !== false) {
    const meta = await getEffectiveNovelMeta(req.novelId)
    const title = req.title?.trim() || meta?.title || C().app.untitledNovelName
    const author = (req.author !== undefined ? req.author : meta?.author ?? '').trim()
    if (!author) throw new Error(C().imageGeneration.authorRequiredMessage)
    finalPrompt = applyTitleAuthor(prompt, title, author)
  } else {
    const explicitTitle = req.title?.trim() || undefined
    const explicitAuthor = req.author?.trim() || undefined
    if (explicitTitle || explicitAuthor) finalPrompt = applyTitleAuthor(prompt, explicitTitle, explicitAuthor)
  }

  const warnings: string[] = []

  // 参考图 / 蒙版图：读盘转 Uint8Array 经 prompt 对象形态 { text, images, mask }；
  // openai-images 走 /images/edits（无参考图走 /images/generations），google 经 generateContent file 部件内联。
  // 条数上限复用 externalPickMaxFileCount 真源（IPC 面板同源，工具路径直调在此兜底）：先拦截再读盘，
  // 模型构造大量路径时不得造成内存放大与请求体膨胀。
  // 并行读取（Promise.all 保序：images 下标与 referencePaths 对齐）；
  // 读盘失败包装中文错误——英文 ENOENT/EISDIR 详情保留在 cause 中，不直达渲染层
  const images = await Promise.all(referencePaths.map(referencePath => readWorkspaceImageInput(cwd, referencePath, '参考图')))
  const mask = maskPath ? await readWorkspaceImageInput(cwd, maskPath, '蒙版图') : undefined

  const isGoogle = resolved.provider.api === 'google-generative-ai'
  if (!isGoogle && !resolved.provider.baseUrl?.trim()) {
    throw new Error(`图像供应商 ${resolved.provider.id} 未配置 Base URL`)
  }
  const hasOpenAiOptions = [req.quality, req.style, req.background, req.outputFormat, req.outputCompression, req.moderation, req.inputFidelity, req.user]
    .some(value => value !== undefined)
  if (isGoogle) {
    if (mask) throw new Error('当前图像供应商协议（Google）不支持蒙版图编辑，请改用 OpenAI 兼容图像接口')
    if (hasOpenAiOptions) warnings.push('当前图像模型协议不支持 OpenAI 专属图像参数，已忽略')
  }
  // AI SDK 三件套（ai / @ai-sdk/openai / @ai-sdk/google）只在真正出图时加载：
  // 它们在模块求值期合计 ~0.3–0.4s，而列表首屏与日常对话完全不需要——静态导入会把这段成本
  // 拖进主进程启动热路径（ipc/image → ipc/index 在首窗前加载）。按协议只取需要的那一个 provider。
  const [{ generateImage }, providerFactory] = await Promise.all([
    import('ai'),
    isGoogle
      ? import('@ai-sdk/google').then(module => module.createGoogleGenerativeAI({
          apiKey,
          ...(resolved.provider.baseUrl?.trim() ? { baseURL: resolved.provider.baseUrl.trim() } : {})
        }))
      : import('@ai-sdk/openai').then(module => module.createOpenAI({
          baseURL: resolved.provider.baseUrl?.trim(),
          apiKey,
          // 官方 fetch 扩展点：兼容只返回 data[].url 的 OpenAI 兼容图像网关。
          fetch: createOpenAiImageFetch(),
          // headers 元素级形状过滤：手工改坏 models.json（非字符串键值）不透传 SDK，避免英文报错
          ...(resolved.provider.headers ? { headers: Object.fromEntries(Object.entries(resolved.provider.headers).filter(([, v]) => typeof v === 'string')) } : {})
        }))
  ])
  const model = providerFactory.image(resolved.modelId)

  // OpenAI 官方 providerOptions（值域由 AI SDK 与官方接口双端约束；按文生图 / 图像编辑各自可用的字段分发）
  const openaiProviderOptions: Record<string, string | number> = {}
  if (!isGoogle) {
    if (req.quality !== undefined) openaiProviderOptions.quality = req.quality
    if (req.background !== undefined) openaiProviderOptions.background = req.background
    if (req.outputFormat !== undefined) openaiProviderOptions.outputFormat = req.outputFormat
    if (req.outputCompression !== undefined) openaiProviderOptions.outputCompression = req.outputCompression
    if (req.user !== undefined && req.user.trim()) openaiProviderOptions.user = req.user.trim()
    if (operation === 'text-to-image') {
      if (req.style !== undefined) openaiProviderOptions.style = req.style
      if (req.moderation !== undefined) openaiProviderOptions.moderation = req.moderation
      if (req.inputFidelity !== undefined) warnings.push('输入保真度（input_fidelity）仅在图片编辑/图生图模式生效，已忽略')
    } else {
      if (req.inputFidelity !== undefined) openaiProviderOptions.inputFidelity = req.inputFidelity
      if (req.style !== undefined) warnings.push('图片风格（style）仅在文生图模式生效，已忽略')
      if (req.moderation !== undefined) warnings.push('内容审核级别（moderation）仅在文生图模式生效，已忽略')
    }
  }

  // google 单次调用仅支持 1 张（doGenerate 对 n>1 抛错）：maxImagesPerCall=1 让 SDK 拆成 n 次单张调用
  const googleAspectRatio = isGoogle ? sizeToGoogleAspectRatio(size) : null
  if (isGoogle && !googleAspectRatio) warnings.push(`当前模型不支持精确尺寸 ${size}，将使用模型默认画面比例`)

  const signals: AbortSignal[] = [AbortSignal.timeout(cfg.timeoutMs)]
  if (req.signal) signals.unshift(req.signal)

  console.log('[image-service] 开始生成', { providerId: resolved.provider.id, model: resolved.modelId, mode: operation, size, n })
  let result
  try {
    result = await generateImage({
      model,
      prompt: images.length > 0
        ? { text: finalPrompt, images, ...(mask ? { mask } : {}) }
        : finalPrompt,
      n,
      ...(isGoogle
        ? { maxImagesPerCall: 1, ...(googleAspectRatio ? { aspectRatio: googleAspectRatio } : {}) }
        // size='auto' 交给模型默认尺寸（OpenAI 官方 auto）；其余按白名单尺寸传递
        : (size === 'auto' ? {} : { size: size as `${number}x${number}` })),
      ...(req.seed !== undefined ? { seed: req.seed } : {}),
      ...(Object.keys(openaiProviderOptions).length > 0 ? { providerOptions: { openai: openaiProviderOptions } } : {}),
      abortSignal: AbortSignal.any(signals)
    })
  } catch (err) {
    const elapsedMs = Date.now() - startedAt
    if (isAbortError(err)) {
      const cancelled = req.signal?.aborted === true
      const message = cancelled ? '图片生成已取消' : `图片生成超时（超过 ${Math.round(cfg.timeoutMs / 1000)} 秒）`
      console.warn(`[image-service] 生成中止（耗时 ${elapsedMs}ms）: ${message}`, { model: resolved.fullId })
      throw new Error(message)
    }
    console.error(`[image-service] 生成失败（耗时 ${elapsedMs}ms）:`, { model: resolved.fullId, error: toChineseMessage(err) })
    throw new Error(`图片生成失败：${toChineseMessage(err)}`, { cause: err })
  }
  for (const warning of result.warnings) warnings.push(describeSdkWarning(warning))

  if (result.images.length === 0) {
    console.warn(`[image-service] 生成结束但无产物（耗时 ${Date.now() - startedAt}ms）`, { model: resolved.fullId })
    throw new Error('图片生成失败：模型未返回任何图片')
  }

  // 落盘：outputDir 相对小说 cwd，守卫后递归建目录；文件名经模板 + mediaType 扩展名映射。
  // 已存在为普通文件时 kind:'directory' 当场抛中文「路径不是普通目录」——缺省 kind:'any'
  // 会放行文件，随后 mkdir 抛英文 EEXIST 直达渲染端
  const outputDir = assertSafeOutputDir(requestedOutputDir?.trim() || cfg.outputDir)
  const outputState = assertCanonicalWorkspacePath(cwd, outputDir, { kind: 'directory', allowMissing: true, blockConfig: true })
  const outputAbs = outputState.absPath
  await mkdir(outputAbs, { recursive: true })
  assertCanonicalWorkspacePath(cwd, outputDir, { kind: 'directory', blockConfig: true })
  const timestamp = `${Date.now()}-${randomUUID().slice(0, 8)}`
  const total = result.images.length
  // 并行落盘（Promise.all 保序：files 下标与 result.images 对齐）
  const files: GeneratedImageFile[] = await Promise.all(result.images.map(async (image, index) => {
    const fileName = buildImageFileName(cfg.fileNameTemplate, timestamp, image.mediaType, index, total)
    const fileAbs = join(outputAbs, fileName)
    const existing = assertCanonicalWorkspacePath(cwd, `${outputDir}/${fileName}`, { allowMissing: true, blockConfig: true })
    if (existing.exists) {
      const info = await lstat(fileAbs)
      if (info.isSymbolicLink() || !info.isFile()) throw new Error('图片输出目标不是普通文件')
    }
    // 生成结果再次做扩展名/签名确认，并复核目标真实身份后才写入。
    const extension = extname(fileName).toLowerCase()
    if (!hasConfirmedImageSignature(image.uint8Array, extension)) throw new Error('供应商返回的图片格式无效')
    assertCanonicalWorkspacePath(cwd, `${outputDir}/${fileName}`, { allowMissing: true, blockConfig: true })
    await writeFile(fileAbs, image.uint8Array)
    return {
      path: `${outputDir}/${fileName}`,
      mediaType: image.mediaType,
      bytes: image.uint8Array.byteLength
    }
  }))
  console.log('[image-service] 生成完成', { model: resolved.fullId, count: total, elapsedMs: Date.now() - startedAt, outputDir })
  return { files, model: resolved.fullId, warnings }
}
