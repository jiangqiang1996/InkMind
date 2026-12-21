// 打包期补齐随应用分发的 Node 运行时（官方 workflow / PTC 编排栈的工作进程执行体）。
//
// 为什么必须随包分发：官方 dsh-ptc-runtime-node 拉起工作进程时**显式剥离**子进程环境里的
// ELECTRON_RUN_AS_NODE，因此 Electron 二进制不能被当作 Node 使用（它会当作 GUI 应用启动）。
// 宿主必须给出一个真实 node 可执行文件，否则 workflow 工具与工作流引擎整条栈不可用
// （见 src/main/agent/node-executable.ts 的解析顺序：环境变量 → 随包 Node → PATH）。
//
// 用法：node scripts/pack/fetch-node.mjs [win|mac|linux ...] [--arch=x64]
//   缺省补齐 pack.config.json 全平台并集与其 archFlags 的全部架构；--arch 只物化该架构。
// 产物落 node_modules/node-dist/<平台>-<架构>/（electron-builder 走 extraResources 原样打包），
// 版本与下载地址取自 scripts/pack/node-runtimes/package-lock.json——node 变体的专属钉板锁文件
// （为什么不放应用自身的 package-lock：node-* 包自带 bin/node，装进应用安装树会在 npm script 的
// PATH 前置里遮蔽系统 Node，且整包二进制会被打进 asar；机制与刷新方式见该目录 package.json）。
// 清单与 fetch-native-variants 同款：锁文件是唯一真源，禁止硬编码。
import { spawn } from 'node:child_process'
import { resolveTarExecutable } from './tar-executable.mjs'
import { createHash } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))))
const NM = join(ROOT, 'node_modules')
const OUT_ROOT = join(NM, 'node-dist')

/**
 * 有界并发池：首个 worker 失败后不再派发新任务，等待在跑 worker（含取消清理）收尾后再把首个错误抛回。
 * @template T
 * @param {readonly T[]} items
 * @param {(item: T) => Promise<void>} worker
 * @param {number} limit
 * @returns {Promise<void>}
 */
export async function runBoundedPool(items, worker, limit) {
  let index = 0
  let firstError = null
  const run = async () => {
    while (index < items.length) {
      if (firstError !== null) return
      const item = items[index++]
      try {
        await worker(item)
      } catch (error) {
        if (firstError === null) firstError = error
        return
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, run))
  if (firstError !== null) throw firstError
}

/**
 * 异步子进程执行（并发池内不得使用 spawnSync：同步等待会冻结事件循环，把其余 worker 的
 * fetch/哈希/解压全部串行化）。返回退出码与收集到的 stdout/stderr；spawn 失败（如 ENOENT）
 * 原样 reject；AbortSignal 取消时先杀子进程并等待 close 再以取消原因 reject，避免遗留孤儿进程。
 * @param {string} command
 * @param {readonly string[]} args
 * @param {{ signal?: AbortSignal, encoding?: BufferEncoding }} [options]
 * @returns {Promise<{ status: number | null, signal: NodeJS.Signals | null, stdout: string, stderr: string }>}
 */
export function spawnProcess(command, args, { signal, encoding = 'utf8' } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason instanceof Error ? signal.reason : new Error('进程已取消'))
      return
    }
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    let settled = false
    let abortReason = null
    const cleanup = () => {
      settled = true
      signal?.removeEventListener('abort', onAbort)
    }
    const onAbort = () => {
      if (settled) return
      abortReason = signal.reason instanceof Error ? signal.reason : new Error('进程已取消')
      child.kill()
    }
    child.stdout.setEncoding(encoding)
    child.stderr.setEncoding(encoding)
    child.stdout.on('data', chunk => { stdout += chunk })
    child.stderr.on('data', chunk => { stderr += chunk })
    child.once('error', error => {
      if (settled) return
      cleanup()
      reject(error)
    })
    child.once('close', (code, closeSignal) => {
      if (settled) return
      cleanup()
      if (abortReason) reject(abortReason)
      else resolve({ status: code, signal: closeSignal, stdout, stderr })
    })
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function readJsonOrFail(path, hint) {
  if (!existsSync(path)) {
    console.error(`[fetch-node] ✖ 缺少 ${path}：${hint}`)
    process.exit(1)
  }
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch (err) {
    console.error(`[fetch-node] ✖ ${path} 解析失败（JSON 损坏？）：${err?.message ?? String(err)}`)
    process.exit(1)
  }
}

async function main() {
  const config = readJsonOrFail(join(ROOT, 'pack.config.json'), '仓库根应有 pack.config.json（打包平台配置）')
  const registry = config.npmRegistry
  if (!registry) {
    console.error('[fetch-node] ✖ pack.config.json 缺少 npmRegistry，无法确定下载源')
    process.exit(1)
  }
  const lock = readJsonOrFail(join(ROOT, 'scripts/pack/node-runtimes/package-lock.json'), '在 scripts/pack/node-runtimes 目录执行 npm install --package-lock-only 生成该锁文件')

  // 平台 → npm 变体前缀（node 官方二进制包用 darwin，electron-builder ${os} 用 mac，
  // 两者在此收敛一次：产物目录名一律按 electron-builder 的 ${os} 命名，extraResources 才能原样映射）
  const VARIANT_BY_PLATFORM = { win: 'win', mac: 'darwin', linux: 'linux' }

  const rawArgs = process.argv.slice(2)
  const archArgs = rawArgs
    .filter(a => a.startsWith('--arch='))
    .flatMap(a => a.slice('--arch='.length).split(',').map(s => s.trim()).filter(Boolean))
  const platformArgs = rawArgs.filter(a => !a.startsWith('--'))
  const platformKeys = platformArgs.length ? platformArgs : Object.keys(VARIANT_BY_PLATFORM)
  for (const p of platformKeys) {
    if (!VARIANT_BY_PLATFORM[p]) {
      console.error(`[fetch-node] ✖ 未知平台 "${p}"，可选：${Object.keys(VARIANT_BY_PLATFORM).join(' | ')}`)
      process.exit(1)
    }
  }

  const byVariant = new Map(
    Object.entries(lock.packages)
      .filter(([key]) => key.startsWith('node_modules/node-'))
      .map(([key, value]) => [key.slice('node_modules/node-'.length), { key, ...value }]),
  )

  // 目标矩阵：缺省 = 各平台 archFlags 的全部架构（与 electron-builder 实际构建的架构矩阵同源）；
  // --arch 收窄为子集（单架构构建省掉异架构整包下载）。每个变体必须在锁文件中存在——不存在在此
  // fail-closed：锁里少一个变体时，对应架构的安装包会没有 PTC 执行体，而构建全程不报错（静默缺件）。
  const targets = []
  for (const platform of platformKeys) {
    const variant = VARIANT_BY_PLATFORM[platform]
    const archFlags = config.platforms?.[platform]?.archFlags
    if (!Array.isArray(archFlags) || archFlags.length === 0) {
      console.error(`[fetch-node] ✖ pack.config.json 的平台 "${platform}" 缺少 archFlags（架构矩阵唯一真源）`)
      process.exit(1)
    }
    const matrix = archFlags.map(flag => String(flag).replace(/^--/, ''))
    for (const arch of archArgs.length ? archArgs : matrix) {
      if (!matrix.includes(arch)) {
        console.error(`[fetch-node] ✖ --arch=${arch} 不在平台 "${platform}" 的架构矩阵内（可选：${matrix.join(' | ')}）`)
        process.exit(1)
      }
      const suffix = `${variant}-${arch}`
      const entry = byVariant.get(suffix)
      if (!entry) {
        console.error(`[fetch-node] ✖ 锁文件缺少 node-${suffix}；请在 scripts/pack/node-runtimes/package.json 声明该变体并刷新其 package-lock.json`)
        process.exit(1)
      }
      targets.push({ platform, arch, suffix, entry })
    }
  }

  function variantMarker(dir) {
    return join(dir, '.fetched-version')
  }

  /** 变体内 node 可执行文件相对路径（win 带 .exe；其余平台无后缀） */
  function nodeExecutableRelative(platform) {
    return platform === 'win' ? join('bin', 'node.exe') : join('bin', 'node')
  }

  // 清理上次中断遗留的解压暂存目录（.staging-*）：它们不是产物，只会占空间并让后续排查混淆
  if (existsSync(OUT_ROOT)) {
    for (const entry of readdirSync(OUT_ROOT, { withFileTypes: true })) {
      if (entry.isDirectory() && entry.name.startsWith('.staging-')) {
        rmSync(join(OUT_ROOT, entry.name), { recursive: true, force: true })
      }
    }
  }

  let fetched = 0
  let skipped = 0

  // 待下载清单（已就位的变体先行跳过）；全矩阵打包时 6 个 30-60MB tarball 串行下载会拖慢
  // 打包 2-5 分钟——下载+校验阶段并发池化（限 4 路防镜像限流）；解压段同样池化（见第二阶段），
  // 落位段保持串行。
  const needFetch = targets.filter(target => {
    const dest = join(OUT_ROOT, `${target.platform}-${target.arch}`)
    const marker = variantMarker(dest)
    // 标记文件只证明「曾经完整落地过」：后半步磁盘清理/部分删除会留下标记而缺执行体，
    // 只看标记会把「打包产物没有 Node 执行体」静默放行（workflow/PTC 整栈不可用）。
    const executable = join(dest, nodeExecutableRelative(target.platform))
    if (existsSync(marker) && readFileSync(marker, 'utf8').trim() === target.entry.version && existsSync(executable)) {
      console.log(`[fetch-node] 跳过 ${target.platform}-${target.arch}（已就位 ${target.entry.version}）`)
      skipped++
      return false
    }
    if (typeof target.entry.resolved !== 'string' || !target.entry.resolved) {
      console.error(`[fetch-node] ✖ node-${target.suffix} 缺少 resolved 字段，无法定位下载源`)
      process.exit(1)
    }
    return true
  })

  /** 下载 + sha512 校验 + tarball 落盘（staging 目录）：只做网络与哈希，不碰解压落位。
   *  返回 staging 路径供第二阶段在其上解压（并发段各自独立目录，串行段按矩阵序复用）。 */
  function downloadOne(target) {
    const url = target.entry.resolved.replace(/^https?:\/\/[^/]+/, registry.replace(/\/+$/, ''))
    console.log(`[fetch-node] 下载 node-${target.suffix}@${target.entry.version} ← ${url}`)
    return fetch(url, { signal: AbortSignal.timeout(120_000) }).then(async res => {
      if (!res.ok) {
        console.error(`[fetch-node] ✖ node-${target.suffix} 下载失败：HTTP ${res.status}`)
        process.exit(1)
      }
      const bytes = Buffer.from(await res.arrayBuffer())
      // 缺 integrity 属锁文件异常：与 fetch-native-variants 同口径 fail-closed——静默跳过校验会让
      // 镜像源/中间人投毒无痕迹（Node 运行时会被打进安装包执行任意代码）
      const integrity = target.entry.integrity
      if (typeof integrity !== 'string' || !integrity.startsWith('sha512-')) {
        console.error(`[fetch-node] ✖ node-${target.suffix} 缺少 sha512 integrity 字段，无法校验下载内容（package-lock.json 异常）`)
        process.exit(1)
      }
      const actual = createHash('sha512').update(bytes).digest('base64')
      if (actual !== integrity.slice('sha512-'.length)) {
        console.error(`[fetch-node] ✖ node-${target.suffix} 校验失败（下载内容与锁文件 integrity 不符）`)
        process.exit(1)
      }
      // 解压目录与目标目录同卷（OUT_ROOT 下）：tarball 先落 staging，解压落位在第二阶段串行执行
      mkdirSync(OUT_ROOT, { recursive: true })
      const staging = join(OUT_ROOT, `.staging-${target.platform}-${target.arch}-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`)
      rmSync(staging, { recursive: true, force: true })
      mkdirSync(staging, { recursive: true })
      writeFileSync(join(staging, 'pkg.tgz'), bytes)
      return staging
    }).catch(err => {
      console.error(`[fetch-node] ✖ node-${target.suffix} 网络错误：${err?.message ?? String(err)}`)
      process.exit(1)
    })
  }

  const downloaded = []
  await runBoundedPool(needFetch, async target => { downloaded.push({ target, staging: await downloadOne(target) }) }, 4)
  // 按目标矩阵原序落位（下载完成序不定，日志与旧实现一样按矩阵序可读）
  downloaded.sort((a, b) => targets.indexOf(a.target) - targets.indexOf(b.target))

  // 第二阶段分两段：解压段并发池化——各变体的 staging 目录与目标目录两两不相交，解压无共享
  // 状态（Windows + 杀软扫描下单次解压数千文件可达 10-30s，全矩阵 6 变体串行可拖慢 1-3 分钟）；
  // 落位段（让位/回滚/写标记）保持串行，fail-closed 语义逐变体独立不变。
  // 解压用异步 spawn（禁止 spawnSync 冻结其余并发 worker）；首个失败通过 AbortSignal 取消其余
  // 在途 tar 子进程并清理各自 staging，等全部 worker 收尾后统一失败退出。
  const extractAbort = new AbortController()
  try {
    await runBoundedPool(downloaded, async ({ target, staging }) => {
      const tarball = join(staging, 'pkg.tgz')
      const extracted = join(staging, 'out')
      mkdirSync(extracted, { recursive: true })
      try {
        const untar = await spawnProcess(
          resolveTarExecutable(),
          ['-xzf', tarball, '-C', extracted, '--strip-components', '1'],
          { encoding: 'utf8', signal: extractAbort.signal },
        )
        if (untar.status !== 0) {
          throw new Error(`node-${target.suffix} 解压失败：${untar.stderr || 'tar 不可用'}`)
        }
        // 解压成功但缺执行体属锁文件/包内容异常：不得写标记放行（整条 workflow/PTC 栈会静默不可用）
        if (!existsSync(join(extracted, nodeExecutableRelative(target.platform)))) {
          throw new Error(`node-${target.suffix} 包内缺少执行体 ${nodeExecutableRelative(target.platform)}（锁文件变体异常）`)
        }
      } catch (error) {
        if (!extractAbort.signal.aborted) extractAbort.abort(error)
        rmSync(staging, { recursive: true, force: true })
        throw error
      }
    }, 3)
  } catch (error) {
    for (const { staging } of downloaded) rmSync(staging, { recursive: true, force: true })
    console.error(`[fetch-node] ✖ ${error instanceof Error ? error.message : String(error)}`)
    process.exit(1)
  }

  for (const { target, staging } of downloaded) {
    const dest = join(OUT_ROOT, `${target.platform}-${target.arch}`)
    const extracted = join(staging, 'out')

    // 旧目录先改名让位（同卷 rename 原子）；新目录落位失败则把旧目录改回。
    const backup = `${dest}.old-${process.pid}`
    rmSync(backup, { recursive: true, force: true })
    if (existsSync(dest)) {
      try {
        renameSync(dest, backup)
      } catch (err) {
        rmSync(staging, { recursive: true, force: true })
        console.error(`[fetch-node] ✖ node-${target.suffix} 旧目录让位失败（${err?.code || err?.message}），请关闭占用 node.exe 的进程后重试`)
        process.exit(1)
      }
    }
    try {
      renameSync(extracted, dest)
    } catch (err) {
      // 同卷 rename 理论上不会 EXDEV；兜底跨卷复制仍失败时回滚旧目录
      try {
        if (err?.code === 'EXDEV') {
          cpSync(extracted, dest, { recursive: true })
        } else {
          throw err
        }
      } catch (copyErr) {
        rmSync(dest, { recursive: true, force: true })
        if (existsSync(backup)) renameSync(backup, dest)
        rmSync(staging, { recursive: true, force: true })
        console.error(`[fetch-node] ✖ node-${target.suffix} 落地失败（${copyErr?.code || copyErr?.message}），旧目录已回滚`)
        process.exit(1)
      }
    }
    rmSync(backup, { recursive: true, force: true })
    writeFileSync(variantMarker(dest), target.entry.version, 'utf8')
    rmSync(staging, { recursive: true, force: true })
    fetched++
    console.log(`[fetch-node] ✓ node-${target.suffix} 就位：${dest}`)
  }

  console.log(`[fetch-node] 完成：新装 ${fetched} 个，跳过 ${skipped} 个；产物目录 ${OUT_ROOT}`)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main()
}
