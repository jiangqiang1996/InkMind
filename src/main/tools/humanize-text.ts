// 内置工具 humanize_text（降得快）：把正文送云端做一次 AI 味重写，返回改写后的正文全文。
//
// 通道：宿主内置工具（官方 defineTool 直注注册表），不是 MCP 服务器。运行时配置真源
// defaults/constants.json builtinTools.tools[id=jiang_de_kuai].runtime，密钥经 SafeStorage
// 加密存工作空间 .inkmind/local/auth.json，注册时由 builtin-tools 读取注入。
import { defineTool } from '@deepseek-ai/dsh-tools'
import { C } from '../../shared/app-config.js'
import {
  requirePositiveInt,
  requireConfigString,
  requireConfigStringArray,
} from './runtime-config.js'

const DEF_ID = 'jiang_de_kuai'
const LABEL = '降得快'

/** 运行时配置（真源 constants builtinTools） */
interface HumanizeRuntimeConfig {
  endpoint: string
  chunkMaxChars: number
  paragraphJoiner: string
  sentenceEnd: string
  requestTimeoutMs: number
  maxInputChars: number
  maxOutputBytes: number
  levelMin: number
  levelMax: number
  defaultLevel: number
  textTypes: string[]
  serviceVersion: string
}

/** 读取并校验运行时配置（形状不符即抛错：后果是工具缺席并留痕，优于每次调用报错） */
export function readHumanizeRuntimeConfig(): HumanizeRuntimeConfig {
  const def = C().builtinTools.tools.find(item => item.id === DEF_ID)
  if (!def) throw new Error(`${LABEL} 工具声明缺失（constants builtinTools.tools）`)
  const config = def.runtime
  return {
    endpoint: requireConfigString(config, 'endpoint', LABEL),
    chunkMaxChars: requirePositiveInt(config, 'chunkMaxChars', LABEL),
    paragraphJoiner: requireConfigString(config, 'paragraphJoiner', LABEL),
    sentenceEnd: requireConfigString(config, 'sentenceEnd', LABEL),
    requestTimeoutMs: requirePositiveInt(config, 'requestTimeoutMs', LABEL),
    maxInputChars: requirePositiveInt(config, 'maxInputChars', LABEL),
    maxOutputBytes: requirePositiveInt(config, 'maxOutputBytes', LABEL),
    levelMin: requirePositiveInt(config, 'levelMin', LABEL),
    levelMax: requirePositiveInt(config, 'levelMax', LABEL),
    defaultLevel: requirePositiveInt(config, 'defaultLevel', LABEL),
    textTypes: requireConfigStringArray(config, 'textTypes', LABEL),
    serviceVersion: requireConfigString(config, 'serviceVersion', LABEL),
  }
}

/**
 * 按段落边界切块到 chunkMaxChars；单段超限按句末标点硬切。
 * 每块记 joiner = 接在该块之前的原分隔符：段落边界断开记原空行，段内硬切记空串，
 * 拼接时据此还原原文的块间结构，接缝不会凭空多出或少掉空行。
 */
export function chunkHumanizeText(
  text: string,
  config: Pick<HumanizeRuntimeConfig, 'chunkMaxChars' | 'paragraphJoiner' | 'sentenceEnd'>,
): Array<{ text: string; joiner: string }> {
  const chunks: Array<{ text: string; joiner: string }> = []
  let pending: string[] = []
  let pendingChars = 0
  /** pending 块与上一块之间是否该用段落分隔（false = 上一块是本段硬切后的续行） */
  let pendingStartsParagraph = true
  const closePending = (): void => {
    if (pending.length === 0) return
    const body = pending.join(config.paragraphJoiner)
    pending = []
    pendingChars = 0
    if (body.trim()) {
      chunks.push({
        text: body,
        joiner: chunks.length === 0 ? '' : (pendingStartsParagraph ? config.paragraphJoiner : ''),
      })
    }
  }
  for (const paragraph of text.split(/\n{2,}/)) {
    if (!paragraph.trim()) continue
    if (pending.length > 0 && pendingChars + config.paragraphJoiner.length + paragraph.length > config.chunkMaxChars) {
      closePending()
    }
    if (paragraph.length <= config.chunkMaxChars) {
      if (pending.length === 0) pendingStartsParagraph = true
      pending.push(paragraph)
      pendingChars += (pending.length > 1 ? config.paragraphJoiner.length : 0) + paragraph.length
      continue
    }
    closePending()
    let rest = paragraph
    let firstPiece = true
    while (rest.length > config.chunkMaxChars) {
      // 在不超过上限的窗口内找句末标点（匹配起点与标点长度都必须落在上限内），
      // 找不到则整窗硬切；块长恒不超过 chunkMaxChars，避免上游按上限拒收
      const searchFrom = config.chunkMaxChars - config.sentenceEnd.length
      const cut = searchFrom >= 0 ? rest.lastIndexOf(config.sentenceEnd, searchFrom) : -1
      const end = cut >= 0 ? cut + config.sentenceEnd.length : config.chunkMaxChars
      chunks.push({
        text: rest.slice(0, end),
        // 首段硬切与上一块的接缝仍是段落边界；段内后续硬切用空串，不能凭空插空行
        joiner: firstPiece && chunks.length > 0 ? config.paragraphJoiner : '',
      })
      firstPiece = false
      rest = rest.slice(end)
    }
    if (rest.trim()) {
      pending = [rest]
      pendingChars = rest.length
      pendingStartsParagraph = false
    }
  }
  closePending()
  return chunks
}

/** 调一次降得快（HTTP 非 2xx 按失败抛中文原因） */
async function callRewrite(text: string, apiKey: string, type: string, level: number, config: HumanizeRuntimeConfig): Promise<string> {
  const response = await fetch(config.endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({ text, type, version: config.serviceVersion, level }),
    signal: AbortSignal.timeout(config.requestTimeoutMs),
  })
  if (!response.ok) {
    const raw = await response.text().catch(() => '')
    throw new Error(`HTTP ${response.status}：${raw.slice(0, 200) || response.statusText}`)
  }
  const rewritten = await response.text()
  if (!rewritten.trim()) throw new Error('响应为空正文')
  return rewritten
}

/** 参数归一：text 必填；level/type 非法取值按中文用法错误拒绝（不静默回退） */
export function normalizeHumanizeArgs(
  args: Record<string, unknown>,
  config: HumanizeRuntimeConfig,
): { text: string; level: number; type: string } {
  const text = typeof args.text === 'string' ? args.text : ''
  if (!text.trim()) throw new Error('text 不能为空：请把要改写的正文全文传入')
  if (text.length > config.maxInputChars) throw new Error(`文本超过 ${config.maxInputChars} 字符上限，请按章节分次送改`)
  const rawLevel = args.level
  let level = config.defaultLevel
  if (rawLevel !== undefined && rawLevel !== null) {
    const parsed = Number(rawLevel)
    if (!Number.isInteger(parsed) || parsed < config.levelMin || parsed > config.levelMax) {
      throw new Error(`level 必须是 ${config.levelMin}~${config.levelMax} 的整数：${String(rawLevel)}`)
    }
    level = parsed
  }
  const rawType = typeof args.type === 'string' ? args.type.trim() : ''
  let type = config.textTypes[0]
  if (rawType) {
    if (!config.textTypes.includes(rawType)) throw new Error(`type 必须是 ${config.textTypes.join('|')}：${rawType}`)
    type = rawType
  }
  return { text, level, type }
}

/** humanize_text 工具：逐块送改后按原结构拼接，返回改写后的正文全文 */
export function createHumanizeTextTool(apiKey: string) {
  const config = readHumanizeRuntimeConfig()
  return defineTool({
    name: 'humanize_text',
    description: `把传入的正文文本送${LABEL}云端接口做一次 AI 味重写，返回改写后的正文全文（直接可作新正文；落盘由调用方用正文写入车道完成）。只改语言质感，不改情节与结构。单次最多 ${config.maxInputChars} 字，超长会按段落边界自动分块送改并拼回。`,
    parameters: {
      text: { type: 'string', required: true, description: '要改写的正文全文（先用 read 取得目标文章内容，原样传入）' },
      level: { type: 'integer', description: `改写强度 ${config.levelMin}~${config.levelMax}，缺省 ${config.defaultLevel}（${config.levelMax} 为最强）` },
      type: { type: 'string', description: `文本类型（${config.textTypes.join('|')}），缺省 ${config.textTypes[0]}` },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value) }],
    },
    async execute(args) {
      const { text, level, type } = normalizeHumanizeArgs(args as Record<string, unknown>, config)
      // 切块前已过非空校验：切块结果必非空（所有段落均为空白时 normalize 已拒绝）
      const chunks = chunkHumanizeText(text, config)
      // 逐块送改后按原结构拼接：块响应只裁换行空白——头部换行与尾部空白都由 joiner 按原结构补回，
      // 避免接缝处空行叠加。缩进不动：段首两个全角空格（U+3000，属 \s）必须原样保留，
      // 故只裁 [\r\n] 与尾部空白，不用 trim。
      let rewritten = ''
      for (const chunk of chunks) {
        const response = (await callRewrite(chunk.text, apiKey, type, level, config))
          .replace(/^[\r\n]+/, '')
          .replace(/\s+$/, '')
        rewritten += chunk.joiner + response
      }
      const outputBytes = Buffer.byteLength(rewritten, 'utf8')
      if (outputBytes > config.maxOutputBytes) {
        throw new Error(`改写结果 ${outputBytes} 字节超出单次回传上限 ${config.maxOutputBytes} 字节，请按章节分次送改`)
      }
      return rewritten
    },
  })
}
