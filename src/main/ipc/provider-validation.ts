// 供应商设置 IPC 共享基础守卫（settings.ts 对话供应商与 image.ts 图像供应商两域同源消费）：
// EAGENT_CONFIG 错误工厂、工作空间 .inkmind 守卫、URL 语法守卫与模型发现元素守卫。
// 领域字段校验（validateProvider / validateImageProvider / rebuild* 白名单）保留在各模块：
// 两域字段集与落盘形态不同，合并只会把差异做成参数分支。

/** 设置域校验错误（EAGENT_CONFIG 编码，渲染端据此归类展示） */
export function invalidConfigInput(message: string): Error & { code: 'EAGENT_CONFIG' } {
  return Object.assign(new Error(message), { code: 'EAGENT_CONFIG' as const })
}

/** 工作空间 .inkmind 配置目录（未初始化统一抛「工作空间未初始化」）：
 *  静默返回空值会让渲染端落入空态，误导用户以为配置丢失。
 *  实现单一真源 = `ipc/workspace-dir.ts`；settings.ts / image.ts 经本模块统一取用。 */
export { requireInkmindDir } from './workspace-dir.js'

/** URL 语法/协议守卫（允许内网/本地地址：Ollama、vLLM 等本地 OpenAI 兼容服务是合法接入目标），
 *  仅拦坏地址；错误文案与工厂由调用方给定（settings 发现路径缺省纯 Error，图像域携 EAGENT_CONFIG） */
export function assertValidHttpUrl(raw: unknown, message: string, fail: (message: string) => Error = msg => new Error(msg)): void {
  let url: URL
  try {
    url = new URL(String(raw))
  } catch {
    throw fail(message)
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw fail(message)
}

/** 模型发现响应的元素级守卫（外部接口数据，信任边界）：id 必须为非空字符串，
 *  name 缺省/undefined 放行、出现时必须为字符串——坏元素跳过而不是让消费方抛英文 TypeError */
export function isDiscoveredModel(model: unknown): model is { id: string; name?: string; [key: string]: unknown } {
  if (!model || typeof model !== 'object' || !('id' in model) || typeof model.id !== 'string' || !model.id.trim()) return false
  return !('name' in model) || model.name === undefined || typeof model.name === 'string'
}

/** 受限读取外部服务 JSON 响应（settings.ts 模型发现与 image.ts 连接测试同源消费）：
 *  按实际解码字节累计，超限即 cancel 停止响应继续占用内存，不累积整个 body 再量体积。
 *  无 body（HEAD/204 等）退化走 text() 单读取面（真实 fetch Response 恒有 text 读取面）。
 *  超限/非法 JSON 的错误文案由调用方给定（两域措辞不同，保留各自文案真源）。 */
export async function readLimitedJsonResponse(
  response: Response,
  maxBytes: number,
  messages: { oversize: string; invalidJson: string },
): Promise<unknown> {
  const reader = response.body?.getReader()
  if (!reader) {
    // 无读取面（畸形 Response 形态）一并归入「非 JSON 响应」中文错误，不让内部 TypeError 直达渲染端
    if (typeof response.text !== 'function') throw new Error(messages.invalidJson)
    const text = await response.text()
    if (Buffer.byteLength(text, 'utf8') > maxBytes) throw new Error(messages.oversize)
    try { return JSON.parse(text) as unknown } catch { throw new Error(messages.invalidJson) }
  }
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (true) {
      const part = await reader.read()
      if (part.done) break
      if (!part.value) continue
      total += part.value.byteLength
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined)
        throw new Error(messages.oversize)
      }
      chunks.push(part.value)
    }
  } finally {
    reader.releaseLock()
  }
  const bytes = Buffer.concat(chunks.map(chunk => Buffer.from(chunk)), total)
  try { return JSON.parse(bytes.toString('utf8')) as unknown } catch { throw new Error(messages.invalidJson) }
}
