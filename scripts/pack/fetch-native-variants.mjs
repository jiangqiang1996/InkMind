// 跨平台原生依赖变体补齐：npm 安装 optionalDependencies 时按宿主 os/cpu 静默跳过不匹配变体，
// 交叉打包（如在 win32-x64 上构建 mac/linux/win-arm64 包）前必须按 package-lock 物化目标平台变体，
// 否则产物运行时 ERR_MODULE_NOT_FOUND（app-builder-lib 不按 os/cpu 过滤，只打包 node_modules 实存文件）。
// 变体清单以 package-lock.json 为唯一真源（native-variants.mjs 选择口径，不维护手写名单）；
// 下载源取 pack.config.json 的 npmRegistry。
// 用法：node scripts/pack/fetch-native-variants.mjs [win|mac|linux ...] [--arch=x64]
//   缺省补齐 pack.config.json 全部平台 archFlags 的变体并集；--arch 只物化该架构的变体
//   （与 dist.mjs 的 --arch 同口径），单架构构建省掉异架构变体整包下载。
import { createHash } from 'node:crypto'
import { spawn } from 'node:child_process'
import { resolveTarExecutable } from './tar-executable.mjs'
import { NATIVE_BINARY_PATTERN, TARGET_OS, selectNativeVariants } from './native-variants.mjs'
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))))
const NM = join(ROOT, 'node_modules')
const PREFIX = '[fetch-native]'

function readJsonOrFail(file, hint) {
  if (!existsSync(file)) {
    console.error(`${PREFIX} 缺少 ${file}：${hint}`)
    process.exit(1)
  }
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch (err) {
    console.error(`${PREFIX} ${file} 解析失败（JSON 损坏？）：${err?.message ?? String(err)}`)
    process.exit(1)
  }
}

const config = readJsonOrFail(join(ROOT, 'pack.config.json'), '仓库根应有 pack.config.json（打包平台配置）')
const registry = config.npmRegistry
if (!registry) {
  console.error(`${PREFIX} pack.config.json 缺少 npmRegistry，无法确定下载源`)
  process.exit(1)
}
if (!config.platforms || typeof config.platforms !== 'object') {
  console.error(`${PREFIX} pack.config.json 缺少 platforms 对象`)
  process.exit(1)
}
const lock = readJsonOrFail(join(ROOT, 'package-lock.json'), '先执行 npm install 生成 package-lock.json')

const rawArgs = process.argv.slice(2)
const archArgs = rawArgs
  .filter(a => a.startsWith('--arch='))
  .flatMap(a => a.slice('--arch='.length).split(',').map(s => s.trim()).filter(Boolean))
const platformArgs = rawArgs.filter(a => !a.startsWith('--'))
const platformKeys = platformArgs.length ? platformArgs : Object.keys(config.platforms)
for (const p of platformKeys) {
  if (!TARGET_OS[p] || !config.platforms[p]) {
    console.error(`${PREFIX} 未知平台 "${p}"，可选：${Object.keys(TARGET_OS).join(' | ')}`)
    process.exit(1)
  }
}

// 目标矩阵 = 各平台自身的 archFlags（pack.config.json 唯一真源）；--arch 收窄为子集
const targets = []
const seenNames = new Map()
for (const platform of platformKeys) {
  const archFlags = config.platforms[platform].archFlags
  if (!Array.isArray(archFlags) || archFlags.length === 0) {
    console.error(`${PREFIX} 平台 "${platform}" 缺少 archFlags（架构矩阵唯一真源）`)
    process.exit(1)
  }
  const matrix = archFlags.map(flag => String(flag).replace(/^--/, ''))
  for (const arch of archArgs.length ? archArgs : matrix) {
    if (!matrix.includes(arch)) {
      console.error(`${PREFIX} --arch=${arch} 不在平台 "${platform}" 的架构矩阵内（可选：${matrix.join(' | ')}）`)
      process.exit(1)
    }
    const variants = selectNativeVariants(lock, platform, arch)
    if (variants.length === 0) {
      console.error(`${PREFIX} package-lock.json 未声明 ${platform}-${arch} 的任何原生依赖变体（锁文件异常）`)
      process.exit(1)
    }
    for (const variant of variants) {
      if (typeof variant.resolved !== 'string' || !variant.resolved) {
        console.error(`${PREFIX} ${variant.name} 缺少 resolved 字段（package-lock.json 未登记该变体），无法定位下载源`)
        process.exit(1)
      }
      if (typeof variant.integrity !== 'string' || !variant.integrity.includes('-')) {
        console.error(`${PREFIX} ${variant.name} 缺少 integrity 字段，无法校验下载内容（package-lock.json 异常）`)
        process.exit(1)
      }
      const prior = seenNames.get(variant.name)
      if (prior) continue
      seenNames.set(variant.name, { ...variant, platform, arch })
      targets.push({ ...variant, platform, arch })
    }
  }
}

function hasNativeBinary(dir) {
  try {
    return readdirSync(dir, { recursive: true }).some(name => NATIVE_BINARY_PATTERN.test(String(name)))
  } catch {
    return false
  }
}

let fetched = 0
let skipped = 0

// 待下载清单（已就位变体先行跳过）：package.json 版本一致且原生二进制真实在位才算就位
const needFetch = targets.filter(v => {
  const dest = join(NM, ...v.name.split('/'))
  const destPkg = join(dest, 'package.json')
  try {
    if (existsSync(dest)) {
      const installed = existsSync(destPkg) ? JSON.parse(readFileSync(destPkg, 'utf8')) : null
      if (installed?.version === v.version && hasNativeBinary(dest)) {
        console.log(`${PREFIX} 跳过 ${v.name}@${v.version}（已安装）`)
        skipped++
        return false
      }
      if (installed?.version === v.version && !hasNativeBinary(dest)) {
        console.log(`${PREFIX} ${v.name} 缺少原生二进制（安装不完整），重新下载`)
      } else if (installed) {
        console.log(`${PREFIX} ${v.name} 已装 ${installed.version}，需 ${v.version}，重新下载`)
      } else {
        console.log(`${PREFIX} ${v.name} 目录损坏（package.json 不可读），重新下载`)
      }
    }
  } catch {
    console.log(`${PREFIX} ${v.name} 目录不可读（安装不完整），重新下载`)
  }
  return true
})

async function runDownloadPool(items, worker, limit = 4) {
  let index = 0
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (index < items.length) {
      await worker(items[index++])
    }
  }))
}

/** 异步 tar 解压（并发池内禁用 spawnSync：同步等待会阻塞事件循环冻结其余下载/哈希） */
function untarAsync(tarball, stage) {
  return new Promise(resolve => {
    // npm tarball 顶层为 package/，剥掉后落到临时目录
    const tar = spawn(resolveTarExecutable(), ['-xzf', tarball, '-C', stage, '--strip-components=1'], { stdio: 'inherit' })
    tar.on('error', err => resolve({ error: err }))
    tar.on('close', code => resolve({ status: code }))
  })
}

/** 下载 → 哈希校验 → 解压到临时目录（全部成功后才有资格进入落位段；任一步失败 node_modules 原样可用） */
async function downloadOne(v) {
  const url = v.resolved.replace(/^https?:\/\/[^/]+/, registry.replace(/\/+$/, ''))
  console.log(`${PREFIX} 下载 ${v.name}@${v.version} ← ${url}`)
  let res
  try {
    res = await fetch(url, { signal: AbortSignal.timeout(120_000) })
  } catch (err) {
    const code = err?.cause?.code ? `（${err.cause.code}）` : ''
    console.error(`${PREFIX} ${v.name} 下载失败：网络错误 ${err?.message ?? String(err)}${code}`)
    process.exit(1)
  }
  if (!res.ok) {
    console.error(`${PREFIX} ${v.name} 下载失败：HTTP ${res.status}`)
    process.exit(1)
  }
  const buf = Buffer.from(await res.arrayBuffer())
  const dash = v.integrity.indexOf('-')
  const algo = v.integrity.slice(0, dash)
  const expected = v.integrity.slice(dash + 1)
  const actual = createHash(algo).update(buf).digest('base64')
  if (actual !== expected) {
    console.error(`${PREFIX} ${v.name} 完整性校验失败：期望 ${expected}，实际 ${actual}`)
    process.exit(1)
  }
  console.log(`${PREFIX} ${v.name} sha 校验通过（${algo}），大小 ${buf.length} 字节`)

  const stage = join(tmpdir(), `fetch-native-${v.name.replace(/[\\/]/g, '-')}-${process.pid}-${Math.random().toString(36).slice(2, 8)}`)
  const tgz = `${stage}.tgz`
  rmSync(stage, { recursive: true, force: true })
  mkdirSync(stage, { recursive: true })
  writeFileSync(tgz, buf)
  const tar = await untarAsync(tgz, stage)
  rmSync(tgz, { force: true })
  if (tar.error) {
    rmSync(stage, { recursive: true, force: true })
    console.error(`${PREFIX} ${v.name} tar 不可用：${tar.error.message}（需系统 tar 在 PATH 中）`)
    process.exit(1)
  }
  if (tar.status !== 0 || !existsSync(join(stage, 'package.json')) || !hasNativeBinary(stage)) {
    rmSync(stage, { recursive: true, force: true })
    console.error(`${PREFIX} ${v.name} 解压失败或包内缺少原生二进制（tar 退出码 ${tar.status}）`)
    process.exit(1)
  }
  return stage
}

const downloaded = []
await runDownloadPool(needFetch, async v => { downloaded.push({ v, stage: await downloadOne(v) }) })
// 按目标清单原序落位（下载完成序不定，日志与旧实现一样按清单序可读）
downloaded.sort((a, b) => targets.indexOf(a.v) - targets.indexOf(b.v))

for (const { v, stage } of downloaded) {
  const dest = join(NM, ...v.name.split('/'))
  // 替换旧目录：先整体改名让位（同卷 rename 原子且可回滚），新目录落位失败时把旧目录改回，
  // 避免「旧目录已删 + 新目录落位失败」导致变体彻底缺失；Windows 上 .node 可能被占用，让位带重试
  const backup = `${dest}.old-${process.pid}`
  rmSync(backup, { recursive: true, force: true })
  if (existsSync(dest)) {
    for (let attempt = 0; ; attempt++) {
      try {
        renameSync(dest, backup)
        break
      } catch (e) {
        if (attempt >= 4) {
          rmSync(stage, { recursive: true, force: true })
          console.error(`${PREFIX} ${v.name} 旧目录让位失败（${e.code || e.message}），请关闭正在运行的墨灵/electron 进程后重试`)
          process.exit(1)
        }
        await new Promise(r => setTimeout(r, 1000))
      }
    }
  }
  mkdirSync(dirname(dest), { recursive: true })
  try {
    renameSync(stage, dest)
  } catch (e) {
    if (e.code !== 'EXDEV') {
      rmSync(stage, { recursive: true, force: true })
      try {
        if (existsSync(backup)) renameSync(backup, dest)
      } catch (rollbackErr) {
        console.error(`${PREFIX} ${v.name} 旧目录回滚失败（${rollbackErr.code || rollbackErr.message}），请手动恢复 ${backup}`)
        process.exit(1)
      }
      console.error(`${PREFIX} ${v.name} 新目录落位失败（${e.code || e.message}），旧目录已回滚`)
      process.exit(1)
    }
    // EXDEV 跨卷回退 cp+rm：复制失败同样回滚旧目录，中文报错指引
    try {
      cpSync(stage, dest, { recursive: true })
    } catch (copyErr) {
      rmSync(dest, { recursive: true, force: true })
      try {
        if (existsSync(backup)) renameSync(backup, dest)
      } catch (rollbackErr) {
        console.error(`${PREFIX} ${v.name} 跨卷复制失败且旧目录回滚失败（${rollbackErr.code || rollbackErr.message}），请手动恢复 ${backup}`)
        process.exit(1)
      }
      console.error(`${PREFIX} ${v.name} 跨卷复制失败（${copyErr.code || copyErr.message}），旧目录已回滚`)
      process.exit(1)
    }
    rmSync(stage, { recursive: true, force: true })
  }
  rmSync(backup, { recursive: true, force: true })
  console.log(`${PREFIX} ${v.name}@${v.version} 已物化到 ${dest}`)
  fetched++
}

console.log(`${PREFIX} 完成：物化 ${fetched} 个，跳过 ${skipped} 个（目标 ${targets.length} 个变体）`)
