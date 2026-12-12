// 工具回执文本的单一实现（内部能力清单、全局助手、外部驱动模式共用）：
// 结构化数据给 JSON；超过上限截断并标注原文长度。
import { C } from '../../shared/app-config.js'

export function capabilityResultText(data: unknown, limit: number = C().mcpServer.maxOutputChars): string {
  const json = JSON.stringify(data, null, 2) ?? 'null'
  return json.length > limit ? `${json.slice(0, limit)}\n…（已截断，原文 ${json.length} 字符）` : json
}
