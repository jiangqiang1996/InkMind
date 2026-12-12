// JSON 文件读写工具
import { readFile, writeFile, mkdir, rename, rm, open } from 'node:fs/promises'
import { readFileSync, writeFileSync, mkdirSync, renameSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { C } from '../../shared/app-config.js'

export async function readJson<T = unknown>(filePath: string, defaultValue: T): Promise<T> {
  try {
    const raw = await readFile(filePath, 'utf-8')
    return JSON.parse(raw) as T
  } catch (err) {
    // 文件不存在或 JSON 解析失败时返回默认值（自愈机制 NFR-001 §8.2）
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return defaultValue
    }
    console.error(`[json-ops] 读取 JSON 失败（文件可能损坏），返回默认值: ${filePath}`, err)
    return defaultValue
  }
}

export async function writeJson(filePath: string, data: unknown): Promise<void> {
  await writeTextAtomically(filePath, JSON.stringify(data, null, 2))
}

/** 原子写临时文件名前缀（paths.atomicWriteTmpPrefix 真源）：file-ops 的文件树构建与 fs.watch 过滤共用单一来源，
 *  保存瞬间的 .tmp-* 不得闪现为树节点或触发多余的树刷新事件。
 *  原子写 rename 重试参数（limits.atomicWrite*）：Windows 上杀毒软件/索引服务会短暂占用目标文件句柄导致
 *  rename 报 EPERM/EBUSY，短退避重试（3 次 × 50ms 线性递增）覆盖典型占用窗口；
 *  仍失败则抛错交由调用方（临时文件由 finally 清理，不残留） */
export async function writeTextAtomically(filePath: string, content: string): Promise<void> {
  const dir = dirname(filePath)
  await mkdir(dir, { recursive: true })
  const tmpPath = join(dir, `${C().paths.atomicWriteTmpPrefix}${Date.now()}-${Math.random().toString(36).slice(2)}`)
  let committed = false
  let created = false
  try {
    // wx 避免极低概率的临时文件名碰撞覆盖其他写入。
    // 非 EEXIST 的写入失败（ENOSPC/EIO 等）意味着 tmpPath 已由本次调用独占创建（wx 语义），
    // 半截文件同样计入 created 交给 finally 清理，否则永久遗留工作区（无孤儿 tmp 回收机制）
    try {
      await writeFile(tmpPath, content, { encoding: 'utf-8', flag: 'wx' })
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') created = true
      throw err
    }
    created = true
    // 数据落盘后再 rename：只 rename 不 fsync 时，掉电可能留下「文件已在但内容为空/半截」
    // （延迟分配下 rename 的元数据可先于数据持久化）。与 atomic-conditional-write 同为持久化口径。
    const handle = await open(tmpPath, 'r+')
    try {
      await handle.sync()
    } finally {
      await handle.close()
    }
    // retries 被覆盖为 0/负数时循环一次不跑即静默丢写入：Math.max(1,…) 兜底至少尝试一次
    const retries = Math.max(1, C().limits.atomicWriteRenameRetries)
    for (let attempt = 0; attempt < retries; attempt++) {
      try {
        await rename(tmpPath, filePath)
        committed = true
        return
      } catch (error) {
        if (attempt === retries - 1) throw error
        // Promise.withResolvers：Electron 43（Node 22+）原生支持
        const { promise, resolve } = Promise.withResolvers<void>()
        setTimeout(resolve, C().limits.atomicWriteRetryBackoffMs * (attempt + 1))
        await promise
      }
    }
  } finally {
    // 仅清理归本次调用所有的临时文件（成功创建或写入中途失败）：wx 因 EEXIST 失败时 tmpPath 属于并发写入者，删除会破坏对方提交
    if (!committed && created) await rm(tmpPath, { force: true }).catch(() => undefined)
  }
}

/** 同步读 JSON（退出路径等不可 await 的场景）：语义同 readJson，ENOENT/损坏返回默认值 */
export function readJsonSync<T = unknown>(filePath: string, defaultValue: T): T {
  try {
    return JSON.parse(readFileSync(filePath, 'utf-8')) as T
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return defaultValue
    console.error(`[json-ops] 同步读取 JSON 失败（文件可能损坏），返回默认值: ${filePath}`, err)
    return defaultValue
  }
}

/** 同步原子写 JSON（tmp + renameSync）：退出路径 bounds 落盘等不可 await 的场景，避免异步写与进程退出竞态丢数据。
 *  与异步版 writeTextAtomically 的差异（有意，勿按异步版「补齐」）：退出路径不做 EPERM/EBUSY 短退避重试——
 *  主进程内同步退避会阻塞事件循环，失败由调用方留痕降级（ipc/window-bounds.saveBounds 的 try/catch + warn 兜底） */
export function writeJsonSync(filePath: string, data: unknown): void {
  const dir = dirname(filePath)
  mkdirSync(dir, { recursive: true })
  const tmpPath = join(dir, `${C().paths.atomicWriteTmpPrefix}${Date.now()}-${Math.random().toString(36).slice(2)}`)
  let committed = false
  // created 标记与异步版 writeTextAtomically 同口径：wx 因 EEXIST 失败时 tmpPath 归并发写入者所有，
  // 删除会破坏对方提交；非 EEXIST 的写入失败意味着 tmpPath 已由本次调用独占创建（含半截文件），计入清理
  let created = false
  try {
    try {
      writeFileSync(tmpPath, JSON.stringify(data, null, 2), { encoding: 'utf-8', flag: 'wx' })
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') created = true
      throw err
    }
    created = true
    renameSync(tmpPath, filePath)
    committed = true
  } finally {
    // 清理自身包 try/catch：rmSync 失败（EBUSY 等）不得掩盖 try 块抛出的原始错误
    if (!committed && created) {
      try { rmSync(tmpPath, { force: true }) } catch { /* preserve original error */ }
    }
  }
}
