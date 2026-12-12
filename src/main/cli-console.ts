// CLI 控制台接驳（Windows 打包产物可见性边界的改善，best-effort）：
//
// Electron 在 Windows 是 GUI 子系统进程——直接双击或从控制台调用打包产物时 stdout 句柄可能无效
// （写 fd 1 被静默丢弃，CLI 输出不可见）。这里在探测到 fd 1 不可用时，尽力挂回父控制台
// （kernel32 AttachConsole(ATTACH_PARENT_PROCESS)）并把 CLI 输出改写到 CONOUT$；
// 任一步不支持/失败都返回 null，调用方回落 process.stdout 原路径——接驳失败绝不阻断命令执行。
//
// 输入侧同理：Electron 主进程的 `process.stdin` 流在 Windows 上不可用（挂监听即读到 EOF），
// 但继承的 fd 0 原始读可用——行读取器直接在 fd 0 上 readSync 并自行分行（跨块多字节安全）。
//
// 依赖边界：koffi（应用随 dsh-fs-local 携带的原生调用桥；探针只在 cli-console 内动态载入）。
// 测试把 platform/canWriteFd/attach/read/writePrompt 作为依赖注入，不触真实控制台。
import { closeSync, fstatSync, openSync, readSync, writeSync } from 'node:fs'
import { StringDecoder } from 'node:string_decoder'

/** CLI 输出通道（接管成功时写出到父控制台；restore 释放控制台与句柄） */
interface CliOutputSink {
  out: (chunk: string) => void
  err: (chunk: string) => void
  restore: () => void
}

interface CliConsoleDeps {
  /** 平台判定（测试注入） */
  platform?: NodeJS.Platform
  /** stdout 探测 fd（测试注入；缺省 1） */
  stdoutFd?: number
  /** fd 可写探测（测试注入；缺省 fstatSync） */
  canWriteFd?: (fd: number) => boolean
  /** 接管实现（测试注入；缺省走 koffi + AttachConsole + CONOUT$） */
  attach?: () => Promise<CliOutputSink | null> | CliOutputSink | null
}

function defaultCanWriteFd(fd: number): boolean {
  try {
    fstatSync(fd)
    return true
  } catch {
    return false
  }
}

/** kernel32 直达：AttachConsole 成功且 CONOUT$ 可开才算接管成功，否则还原 FreeConsole */
async function attachViaKoffi(): Promise<CliOutputSink | null> {
  const module = (await import('koffi')) as { default?: unknown } & Record<string, unknown>
  const koffi = (module.default ?? module) as {
    load: (name: string) => { func: (prototype: string) => (...args: never[]) => unknown }
  }
  const lib = koffi.load('kernel32.dll')
  const attach = lib.func('bool AttachConsole(uint32 dwProcessId)') as unknown as (pid: number) => boolean
  // ATTACH_PARENT_PROCESS = 0xFFFFFFFF（无父控制台——如双击启动——时 attach 失败，天然跳过）
  if (!attach(0xffffffff)) return null
  const free = lib.func('void FreeConsole()') as unknown as () => void
  let outFd = -1
  let errFd = -1
  try {
    outFd = openSync('CONOUT$', 'a')
  } catch {
    // 控制台无输出设备：回退到 stderr 句柄
  }
  try {
    errFd = openSync('CONOUT$', 'a')
  } catch {
    // 同上
  }
  const primary = outFd >= 0 ? outFd : errFd
  if (primary < 0) {
    free()
    return null
  }
  const write = (fd: number, chunk: string): void => {
    try {
      writeSync(fd, Buffer.from(chunk, 'utf8'))
    } catch {
      // 控制台在退出窗口可能已断开：丢弃即可，不得掀翻 CLI 收尾
    }
  }
  return {
    out: chunk => { write(primary, chunk) },
    err: chunk => { write(errFd >= 0 ? errFd : primary, chunk) },
    restore: () => {
      if (outFd >= 0) {
        try {
          closeSync(outFd)
        } catch {
          // 已关闭
        }
      }
      if (errFd >= 0) {
        try {
          closeSync(errFd)
        } catch {
          // 已关闭
        }
      }
      free()
    },
  }
}

/**
 * 打开 CLI 控制台接驳：仅 Windows + fd 1 不可写（GUI 子系统无控制台句柄）时尝试接管。
 * 其余情况返回 null（stdout 可用，或平台不支持），调用方走 process.stdout。
 */
export async function openCliConsole(deps: CliConsoleDeps = {}): Promise<CliOutputSink | null> {
  const platform = deps.platform ?? process.platform
  if (platform !== 'win32') return null
  const canWriteFd = deps.canWriteFd ?? defaultCanWriteFd
  if (canWriteFd(deps.stdoutFd ?? 1)) return null
  try {
    const attach = deps.attach ?? attachViaKoffi
    return await attach()
  } catch {
    // koffi 不可用/系统调用失败：降级为原路径
    return null
  }
}

/** 行读取器依赖注入面（测试用；缺省 fd 0 阻塞读 + 真实 sleep + 写 fd 1） */
interface StdinLineReaderDeps {
  /** 单次底层读：把字节写进给定缓冲并返回字节数（0 = EOF）；缺省 fd 0 阻塞读 */
  read?: (buffer: Buffer) => number
  /** 重试等待（缺省 setTimeout；EAGAIN 时短暂轮询，不空转主线程） */
  sleep?: (ms: number) => Promise<void>
  /** 提示符输出（缺省写 fd 1；调用方可改为控制台接驳通道） */
  writePrompt?: (chunk: string) => void
}

/**
 * 交互式行读取（交互式 shell 的输入通道）：
 * - Electron 的 `process.stdin` 流不可用 → 直接在 fd 0 上读（正常终端阻塞到回车）；
 * - 句柄非阻塞时 readSync 抛 EAGAIN/EWOULDBLOCK/EINTR → 短暂 sleep 后重试（保事件循环）；
 * - 读回 0（EOF）后仍有未完行（无尾换行）则返回该行一次，之后返回 null；
 * - StringDecoder 保证跨块的多字节字符不截断。
 */
export function createStdinLineReader(deps: StdinLineReaderDeps = {}): (prompt: string) => Promise<string | null> {
  const read = deps.read ?? ((buffer: Buffer): number => readSync(0, buffer, 0, buffer.length, null))
  const sleep = deps.sleep ?? ((ms: number): Promise<void> => new Promise(resolvePromise => { setTimeout(resolvePromise, ms) }))
  const writePrompt = deps.writePrompt ?? ((chunk: string): void => {
    try {
      writeSync(1, chunk)
    } catch {
      // 输出接管失败只影响提示符可见性，不阻断读取
    }
  })
  const decoder = new StringDecoder('utf8')
  let buffer = ''
  let closed = false
  const takeLine = (): string | null => {
    const index = buffer.indexOf('\n')
    if (index < 0) return null
    const line = buffer.slice(0, index)
    buffer = buffer.slice(index + 1)
    return line.endsWith('\r') ? line.slice(0, -1) : line
  }
  return async (prompt: string): Promise<string | null> => {
    if (!closed) writePrompt(prompt)
    for (;;) {
      const line = takeLine()
      if (line !== null) return line
      if (closed) {
        const rest = buffer
        buffer = ''
        return rest === '' ? null : rest
      }
      let count = 0
      const chunk = Buffer.alloc(512)
      try {
        count = read(chunk)
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (code === 'EAGAIN' || code === 'EWOULDBLOCK' || code === 'EINTR') {
          await sleep(30)
          continue
        }
        closed = true
        continue
      }
      if (count <= 0) {
        closed = true
        continue
      }
      buffer += decoder.write(chunk.subarray(0, count))
    }
  }
}
