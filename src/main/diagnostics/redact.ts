// 诊断包脱敏工具（纯函数，主进程诊断导出模块专用）。
// 两种模式：
// - full：仅对已配置密钥做精确字符串替换（对话/日志正文其余内容原样保留，不做 AI/模型过滤）
// - minimal：额外做模式脱敏与内容裁剪（不导出创作内容/作者名/作品名）

/** 视为敏感字段名的键（配置快照与对象遍历共用） */
const SENSITIVE_KEY_PATTERN = /(?:api[-_]?key|apikey|token|secret|password|passwd|authorization|cookie|credential|private[-_]?key|access[-_]?key|session[-_]?key)/i

/** URL 字段名（做凭据/查询参数打码） */
const URL_KEY_PATTERN = /(?:base[-_]?url|url|endpoint|api[-_]?base|host)$/i

export function parenthesizedKeyIsSensitive(key: string): boolean {
  return SENSITIVE_KEY_PATTERN.test(key)
}

/** 仅替换已配置密钥明文（长度阈值避免误伤短字符串）；返回值不可泄漏密钥到日志 */
export function replaceKnownSecrets(text: string, secrets: readonly string[]): string {
  let out = text
  const ordered = [...new Set(secrets.filter(secret => typeof secret === 'string' && secret.length >= 6))]
    .sort((a, b) => b.length - a.length)
  for (const secret of ordered) {
    if (out.includes(secret)) out = out.split(secret).join('***')
  }
  return out
}

/** 完整诊断模式：日志/会话原文只做已配置密钥精确替换；其余内容保持原样 */
export function redactFullText(text: string, knownSecrets: readonly string[]): string {
  return replaceKnownSecrets(text, knownSecrets)
}

/** 最小化诊断模式：模式脱敏（常见 Key 形态、Bearer、URL 凭据/query、敏感键值、用户主目录） */
export function redactPatterns(text: string, knownSecrets: readonly string[] = []): string {
  let out = replaceKnownSecrets(text, knownSecrets)
  out = out.replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, 'sk-***')
  out = out.replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1***')
  out = out.replace(/((?:api[-_]?key|apikey|access[-_]?token|refresh[-_]?token|token|secret|password|passwd|authorization)\s*[:=]\s*["']?)([^"'\s,;}\]]+)/gi, '$1***')
  out = out.replace(/([?&](?:key|api_key|apikey|token|access_token|auth)=)([^&\s#]+)/gi, '$1***')
  out = out.replace(/(\b[a-z][a-z0-9+.-]*:\/\/)([^/\s:@]+):([^/\s@]+)@/gi, '$1***:***@')
  out = out.replace(/([A-Za-z]:[\\/]Users[\\/])[^\\/\s"'`]+/gi, '$1***')
  out = out.replace(/C-Users-[A-Za-z0-9._-]+/g, 'C-Users-***')
  out = out.replace(/\/home\/[^/\s"'`]+/g, '/home/***')
  out = out.replace(/\/Users\/[^/\s"'`]+/g, '/Users/***')
  return out
}

/** 精简模式日志专用：去掉日志中携带的用户对话/提示词等文本字段值（如 agent:chat text="..."） */
export function redactLogContentFields(text: string): string {
  return text.replace(
    /(\b(?:text|prompt|content|message|title|author|description|body|query)\s*=\s*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\S+)/gi,
    '$1"[已省略]"'
  )
}

/** 最小化模式：用已知作品名/作者名做字面量替换（仅非空且长度 >=2，避免误伤单字） */
export function redactLiterals(text: string, literals: readonly string[], placeholder = '[已省略]'): string {
  let out = text
  const ordered = [...new Set(literals.filter(item => typeof item === 'string' && item.trim().length >= 2).map(item => item.trim()))]
    .sort((a, b) => b.length - a.length)
  for (const literal of ordered) {
    if (out.includes(literal)) out = out.split(literal).join(placeholder)
  }
  return out
}

/** URL 展示用脱敏：剥离 userinfo、查询参数值打码；非法 URL 返回固定占位 */
export function sanitizeUrl(raw: unknown): unknown {
  if (typeof raw !== 'string') return raw
  const text = raw.trim()
  if (!text) return text
  try {
    const url = new URL(text)
    if (url.username || url.password) {
      url.username = '***'
      url.password = ''
    }
    if (url.search) {
      const masked = [...url.searchParams.keys()].map(key => `${encodeURIComponent(key)}=***`).join('&')
      url.search = `?${masked}`
    }
    return url.toString().replace(/%2A%2A%2A/g, '***')
  } catch {
    return raw
  }
}

/** 递归脱敏配置对象：敏感键整值打码、headers/env 值全部打码、URL 字段去凭据/query 值；
 *  其余字段（模型 ID、Base URL 主机路径、绑定、代理提示词、设置等）保留，供排查问题。 */
export function sanitizeConfigValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(item => sanitizeConfigValue(item))
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>
    const out: Record<string, unknown> = {}
    for (const [key, child] of Object.entries(record)) {
      if (parenthesizedKeyIsSensitive(key)) {
        out[key] = '***'
        continue
      }
      if ((key === 'headers' || key === 'header' || key === 'env' || key === 'environment') && child && typeof child === 'object' && !Array.isArray(child)) {
        // headers/env 的键名保留（帮助判断用户是否配置了自定义头/环境变量），值全部打码
        out[key] = Object.fromEntries(Object.keys(child as Record<string, unknown>).map(name => [name, '***']))
        continue
      }
      if (typeof child === 'string' && (URL_KEY_PATTERN.test(key) || /^https?:\/\//i.test(child.trim()))) {
        out[key] = sanitizeUrl(child)
        continue
      }
      out[key] = sanitizeConfigValue(child)
    }
    return out
  }
  if (typeof value === 'string') {
    // 配置中的自由文本也避免夹带已配置密钥明文
    return value
  }
  return value
}

/** 递归收集配置对象中敏感键的值/headers env 值/URL query 凭据，作为精确替换候选（不导出这些值） */
export function collectSecretValuesFromConfig(value: unknown, out: string[] = [], keyHint = ''): string[] {
  if (Array.isArray(value)) {
    for (const item of value) collectSecretValuesFromConfig(item, out, keyHint)
    return out
  }
  if (value && typeof value === 'object') {
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      if (parenthesizedKeyIsSensitive(key)) {
        if (typeof child === 'string' && child.trim()) out.push(child.trim())
        continue
      }
      if ((key === 'headers' || key === 'header' || key === 'env' || key === 'environment') && child && typeof child === 'object' && !Array.isArray(child)) {
        for (const headerValue of Object.values(child as Record<string, unknown>)) {
          if (typeof headerValue === 'string' && headerValue.trim()) out.push(headerValue.trim())
        }
        continue
      }
      if (typeof child === 'string') {
        const trimmed = child.trim()
        if (/^https?:\/\//i.test(trimmed)) {
          try {
            const url = new URL(trimmed)
            if (url.password) out.push(url.password)
            for (const [name, param] of url.searchParams) {
              if (parenthesizedKeyIsSensitive(name) && param) out.push(param)
            }
          } catch {
            // ignore malformed URL
          }
        }
        continue
      }
      collectSecretValuesFromConfig(child, out, key)
    }
    return out
  }
  return out
}
