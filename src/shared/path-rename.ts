// 路径重命名规则单一真源（V-1 闭环）：version-repository 的 versions.json renames 台账与
// 写入车道的目标路径映射共用形态与映射函数。git 提交元数据不可改写，重命名/移动后
// 历史条目经台账映射到新路径——「恢复此版本」写新路径、列表/差异同口径。
// 规则形态 { from, to, at }：at 为重命名时刻（ISO 串）。时间戳过滤由调用方执行——
// 仅映射早于 at 的条目，重命名后在旧路径新建的文件不受影响；同一源路径的多次重命名
// 不合并旧规则，调用方按登记序逐条应用即链式可解（单跳映射）。
// 形态闸门：from/to 必须是规范的小说 cwd 相对 posix 路径——绝对路径、盘符、NTFS 备用数据流
// （`a.json::$DATA`）、NUL、反斜杠、空段、`.`/`..` 段一律拒绝。台账可被手工编辑，
// 恶意/畸形规则若放行，历史条目会被改写到围栏外路径或让「恢复此版本」写向任意文件。
import { isSafePathSegment } from './rel-path.js'

/** 重命名台账规则：from/to 为小说 cwd 相对 posix 路径，at 为重命名时刻 ISO 串 */
export interface PathRenameRule {
  from: string
  to: string
  at: string
}

/**
 * 相对 posix 路径形态闸门（返回拒绝理由码，合法返回 null）：
 *  - 空串、绝对路径（以 `/` 开头）、Windows 盘符（`C:` / `C:/`）
 *  - 含 `:`（NTFS 备用数据流 `file.txt::$DATA` 与盘符同形，逐段拒绝）
 *  - 含 NUL（路径截断）、反斜杠（win32 路径分隔符，须统一 posix）
 *  - 空段（`a//b`）、`.` 段、.. 段（目录穿越）
 *  - 段尾随空格或点（win32 归一化别名，`a.json ` 与 `a.json` 指同一文件）
 *  - 其余非法段形态与 isSafePathSegment 同口径：控制字符、Windows 非法字符 `<>"|?*`、
 *    Windows 保留设备名（`CON` / `NUL` / `COM1` 等）
 */
export function novelRelativePathRejectReason(path: string): string | null {
  if (path.length === 0) return 'empty'
  if (path.includes('\0')) return 'nul'
  if (path.includes('\\')) return 'backslash'
  if (path.startsWith('/')) return 'absolute'
  // 冒号逐路径拒：同时覆盖盘符（`C:`）与 NTFS 备用数据流（`auth.json::$DATA`）
  if (path.includes(':')) return 'colon'
  for (const segment of path.split('/')) {
    if (segment.length === 0) return 'empty-segment'
    if (segment === '.') return 'dot-segment'
    if (segment === '..') return 'parent-segment'
    if (segment !== segment.replace(/[ .]+$/, '')) return 'trailing-space-or-dot'
    if (!isSafePathSegment(segment)) return 'illegal-segment'
  }
  return null
}

/** 磁盘台账（versions.json renames 段）条目守卫：畸形/越界/手工篡改条目静默剔除，不阻断历史加载 */
export function isPathRenameRule(value: unknown): value is PathRenameRule {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const rule = value as Record<string, unknown>
  if (typeof rule.from !== 'string' || typeof rule.to !== 'string' || typeof rule.at !== 'string') return false
  if (novelRelativePathRejectReason(rule.from) !== null) return false
  if (novelRelativePathRejectReason(rule.to) !== null) return false
  return Number.isFinite(Date.parse(rule.at))
}

/** 台账规则的身份键（from/to/at 三元组）：跨实例合并与去重共用 */
export function renameRuleKey(rule: PathRenameRule): string {
  return `${rule.from}\u0000${rule.to}\u0000${rule.at}`
}

/**
 * 平台路径大小写语义：win32 与 macOS 常见默认卷大小写不敏感，Linux 敏感。
 * case-only 重命名（`第1章.md` → `第1章.MD`）在敏感卷上产生新文件，规则 from 与磁盘旧路径
 * 大小写完全一致；在不敏感卷上磁盘旧路径可能是任一拼写（如 `chapter.md` vs `Chapter.md`），
 * 精确比较会漏配，历史条目滞留旧路径。判定以规则 from 为准按平台语义归一比较。
 * 平台读取走 globalThis.process（沙箱渲染层的 process 子集不含 platform 时的安全回落）。
 */
function caseInsensitivePlatform(): boolean {
  const platform = (globalThis as { process?: { platform?: string } }).process?.platform
  return platform === 'win32' || platform === 'darwin'
}

/** 命中比较键：不敏感平台取小写（Unicode 简单折叠，与主流文件系统行为一致） */
function matchKey(path: string): string {
  return caseInsensitivePlatform() ? path.toLowerCase() : path
}

/**
 * 单跳映射：精确文件命中或目录前缀命中（from + '/'）改写，其余原样返回。
 * 命中后返回规则 to 的**规范拼写**（case-only 重命名因此把历史条目统一到新拼写）；
 * 目录前缀命中时子树相对部分按平台大小写语义判定（不敏感卷上 `Dir/a.md` 命中 `dir/`）。
 */
export function applyRenameRule(path: string, rule: PathRenameRule): string {
  if (novelRelativePathRejectReason(path) !== null) return path
  if (path === rule.from) return rule.to
  if (matchKey(path) === matchKey(rule.from)) return rule.to
  const prefix = `${rule.from}/`
  if (path.startsWith(prefix)) return `${rule.to}/${path.slice(prefix.length)}`
  if (caseInsensitivePlatform()) {
    const foldedPrefix = `${matchKey(rule.from)}/`
    if (matchKey(path).startsWith(foldedPrefix)) return `${rule.to}/${path.slice(rule.from.length + 1)}`
  }
  return path
}
