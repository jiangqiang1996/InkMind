// 图像生成 OpenAI 兼容可选参数的单一校验实现：
// image-service（底层入口）、ipc/image（面板路径）、dsh-tools（内置工具）与
// workspace-tools/authoring-ops（MCP 能力）共用，避免各入口值域与文案漂移。
// 未传/undefined 视为缺省；值域与 OpenAI 官方图像接口一致。

const QUALITIES = ['auto', 'low', 'medium', 'high', 'xhigh', 'max', 'standard', 'hd'] as const
const BACKGROUNDS = ['auto', 'transparent', 'opaque'] as const
const OUTPUT_FORMATS = ['png', 'jpeg', 'webp'] as const
const MODERATIONS = ['auto', 'low'] as const
const STYLES = ['vivid', 'natural'] as const
const INPUT_FIDELITIES = ['high', 'low'] as const

export interface ImageRequestOptions {
  quality?: unknown
  style?: unknown
  background?: unknown
  outputFormat?: unknown
  outputCompression?: unknown
  moderation?: unknown
  inputFidelity?: unknown
  user?: unknown
  coverText?: unknown
}

/** 校验 OpenAI 兼容图像可选参数与封面文字开关；值非法时抛中文原因 */
export function validateImageRequestOptions(options: ImageRequestOptions): void {
  const checks: Array<[keyof ImageRequestOptions, readonly string[], string, string]> = [
    ['quality', QUALITIES, '图片质量', 'auto、low、medium、high、xhigh、max、standard、hd'],
    ['background', BACKGROUNDS, '图片背景', 'auto、transparent、opaque'],
    ['outputFormat', OUTPUT_FORMATS, '输出格式', 'png、jpeg、webp'],
    ['moderation', MODERATIONS, '内容审核级别', 'auto、low'],
    ['style', STYLES, '图片风格', 'vivid、natural'],
    ['inputFidelity', INPUT_FIDELITIES, '输入保真度', 'high、low'],
  ]
  for (const [key, allowed, label, optionsText] of checks) {
    const value = options[key]
    if (value === undefined) continue
    if (typeof value !== 'string' || !allowed.includes(value)) {
      throw new Error(`${label}参数无效：${String(value)}（可选：${optionsText}）`)
    }
  }
  if (options.outputCompression !== undefined) {
    const value = options.outputCompression
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 100) {
      throw new Error('输出压缩率参数无效（须为 0-100 的整数）')
    }
  }
  if (options.user !== undefined && (typeof options.user !== 'string' || options.user.length > 256 || options.user.includes('\0'))) {
    throw new Error('用户标识参数无效')
  }
  if (options.coverText !== undefined && typeof options.coverText !== 'boolean') {
    throw new Error('封面文字开关参数无效')
  }
}
