// 相对路径词法守卫（单一真源）：写盘、版本仓库、导入、外部授权等所有以
// 「工作空间相对路径」为输入的入口共用本判定。刻意保持纯词法（不触碰文件系统），
// 真实路径包含性与符号链接逃逸由 main/fs/path-fence.ts 的 validatePath 承担。
/** 词法绝对路径判定（不在共享模块依赖 node:path：渲染进程/设置页也会加载本模块）。
 *  同时拒绝 POSIX 根路径、Windows 盘符与 UNC/反斜杠根形态，跨平台口径一致。 */
function looksAbsolute(value: string): boolean {
  return value.startsWith('/') || value.startsWith('\\') || /^[A-Za-z]:[\\/]/.test(value)
}

/**
 * 词法合法的工作空间相对路径判定：
 * - 非空串、不含 NUL、不含冒号（NTFS 备用数据流 `foo.txt:zone.identifier` 会绕开
 *   文件锁与版本历史，必须在词法层就拒）；
 * - 非绝对路径、非盘符形态，首尾无 `/`（`//a` 与 `/a` 都不接受）；
 * - 无 `.` / `..` / 空路径段（`..` 会被 resolve 吃掉形成上溯逃逸）；
 * - 每一段都过 isSafePathSegment 同一把尺：拒绝控制字符、Windows 非法字符
 *   （`<>"|?*`）、段尾空格/点（Win32 CreateFileW 会静默剥离，`正文/0001-开端.txt `
 *   与 `正文/0001-开端.txt` 落到同一物理文件却绕过正文改道/版本历史/文件锁）与
 *   Windows 保留设备名（`CON` / `NUL` / `COM1` 等）。
 * 通过时调用方按 `\` 归一为 `/` 拼路径不会因平台分隔符失配。
 */
export function isSafeRelativePath(value: unknown): value is string {
  if (typeof value !== 'string') return false
  if (value === '' || value.includes('\0') || value.includes(':')) return false
  if (value.startsWith('/') || value.endsWith('/')) return false
  if (looksAbsolute(value)) return false
  return value.split(/[\\/]/).every(part => isSafePathSegment(part))
}

/**
 * 单级路径段（目录名 / 文件名）的词法合法性：只允许占一段的外部输入（卷名等）走这里。
 * - 空串、`.`、`..` 拒；
 * - 含路径分隔符（`/`、`\`）、NUL、Windows 非法字符（`<>:"|?*`）或控制字符拒
 *   （分隔符会把单级输入悄悄变成多级路径，冒号是 NTFS 备用数据流）；
 * - 以空格或点结尾拒（win32 会静默归一，`第一卷 ` 与 `第一卷` 落到同一目录）；
 * - Windows 保留设备名拒（`CON` / `PRN` / `AUX` / `NUL` / `COM1-9` / `LPT1-9`，含带扩展名形态）。
 * 与 isSafeRelativePath 同属纯词法层，不触碰文件系统。
 */
export function isSafePathSegment(value: unknown): value is string {
  if (typeof value !== 'string') return false
  if (value === '' || value === '.' || value === '..') return false
  if (/[\u0000-\u001f\u007f<>:"\\/|?*]/.test(value)) return false
  if (/[ .]$/.test(value)) return false
  return !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i.test(value)
}

/** 反斜杠归一为 '/'（POSIX 分隔的工作空间相对路径；与 isSafeRelativePath 的归一口径同源）。 */
export function toPosixRelativePath(value: string): string {
  return value.split('\\').join('/')
}

/**
 * 单级路径段的文件系统身份归一（比较用，不用于拼路径）：
 * Windows 与 macOS 默认文件系统大小写不敏感；Win32 在 CreateFileW 时静默剥离尾随点/空格。
 * 所有「同一目录/文件」的比较（正文目录判定、小说目录归属、配置目录黑名单）必须经本函数，
 * 否则 `正文` 与 `正文.`、`NV-AB` 与 `nv-ab` 会在同一物理文件上得到不同裁决。
 */
export function normalizePathSegmentForCompare(segment: string): string {
  // 渲染进程（sandbox/contextIsolation）没有 Node 的 process 全局；本函数也会被渲染层
  // 的路径识别调用（剧本/正文判定）。缺失时退回大小写敏感的词法比较，磁盘事实仍由主进程围栏裁决。
  const caseInsensitiveFs = typeof process !== 'undefined'
    && (process.platform === 'win32' || process.platform === 'darwin')
  return caseInsensitiveFs ? segment.replace(/[ .]+$/, '').toLowerCase() : segment
}

/** 相对路径整体归一（逐段走 normalizePathSegmentForCompare，POSIX 分隔） */
export function normalizePathForCompare(path: string): string {
  return path.replace(/\\/g, '/').split('/').map(normalizePathSegmentForCompare).join('/')
}
