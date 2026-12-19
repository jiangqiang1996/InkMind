// 跨平台 koffi 原生二进制补齐：npm 安装 optionalDependencies 时按宿主 os/cpu 静默跳过不匹配变体，
// 交叉打包（如在 win32-x64 上构建 mac/linux/win-arm64 包）前必须手工物化目标平台变体，
// 否则产物运行期 ERR_MODULE_NOT_FOUND（app-builder-lib 不按 os/cpu 过滤，只打包 node_modules 实存文件）。
// 变体清单与版本以 package-lock.json 为唯一来源（禁止硬编码）；下载源 registry 读 pack.config.json。
// 用法：node scripts/pack/fetch-koffi.mjs [win|mac|linux ...] [--arch=x64]
//   缺省补齐 pack.config.json 全部平台的变体并集；--arch 只物化该架构的变体（后缀形如 `${平台}-${架构}`，
//   与 dist.mjs 的 --arch 同口径），单架构构建省掉异架构变体整包下载。
import { createHash } from 'node:crypto'
import { spawn } from 'node:child_process'
import { resolveTarExecutable } from './tar-executable.mjs'
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))))
const NM = join(ROOT, 'node_modules')


// 配置/锁文件缺失或损坏时给中文指引（裸 JSON.parse 抛英文 ENOENT/SyntaxError 无从排查）
function readJsonOrFail(file, hint) {
  if (!existsSync(file)) {
    console.error(`[fetch-koffi] ✖ 缺少 ${file}：${hint}`)
    process.exit(1)
  }
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch (err) {
    console.error(`[fetch-koffi] ✖ ${file} 解析失败（JSON 损坏？）：${err?.message ?? String(err)}`)
    process.exit(1)
  }
}

const config = readJsonOrFail(join(ROOT, 'pack.config.json'), '仓库根应有 pack.config.json（打包平台配置）')
const registry = config.npmRegistry
if (!registry) {
  console.error('[fetch-koffi] pack.config.json 缺少 npmRegistry，无法确定下载源')
  process.exit(1)
}

const lock = readJsonOrFail(join(ROOT, 'package-lock.json'), '先执行 npm install 生成 package-lock.json')
// 目标变体 = 平台参数对应 config.platforms[p].koffi 的精确后缀集合（缺省 = 全平台并集）
// --arch=x64,arm64 进一步按变体后缀尾段（`${平台}-${架构}`）收窄，单架构构建省掉异架构整包下载
const rawArgs = process.argv.slice(2)
const archArgs = rawArgs
  .filter((a) => a.startsWith('--arch='))
  .flatMap((a) => a.slice('--arch='.length).split(',').map((s) => s.trim()).filter(Boolean))
const platformArgs = rawArgs.filter((a) => !a.startsWith('--'))
const platformKeys = platformArgs.length ? platformArgs : Object.keys(config.platforms)
for (const p of platformKeys) {
  if (!config.platforms[p]) {
    console.error(`[fetch-koffi] 未知平台 "${p}"，可选：${Object.keys(config.platforms).join(' | ')}`)
    process.exit(1)
  }
  // 缺 koffi 键时下方 flatMap 解引用会抛英文 TypeError，与「所有失败模式给中文指引」口径相悖
  if (!Array.isArray(config.platforms[p].koffi) || config.platforms[p].koffi.length === 0) {
    console.error(`[fetch-koffi] ✖ 平台 "${p}" 缺少 koffi 变体清单（pack.config.json）`)
    process.exit(1)
  }
}
const wantedAll = new Set(platformKeys.flatMap((p) => config.platforms[p].koffi))
const wanted = new Set(
  [...wantedAll].filter((suffix) => !archArgs.length || archArgs.some((arch) => suffix.endsWith(`-${arch}`))),
)
if (!wanted.size) {
  console.error(
    `[fetch-koffi] ✖ --arch=${archArgs.join(',')} 在所选平台（${platformKeys.join(',')}）下无匹配变体，可选架构后缀：${[...wantedAll].join(' | ')}`,
  )
  process.exit(1)
}

// 锁文件提供每个变体的 version/resolved/integrity；config 声明的后缀必须在锁文件中存在
const bySuffix = new Map(
  Object.entries(lock.packages)
    .filter(([k]) => k.startsWith('node_modules/@koromix/koffi-'))
    .map(([k, v]) => [k.slice('node_modules/@koromix/koffi-'.length), { name: k.slice('node_modules/@koromix/'.length), ...v }]),
)
const targets = []
for (const suffix of wanted) {
  const v = bySuffix.get(suffix)
  if (!v) {
    console.error(`[fetch-koffi] ✖ package-lock.json 缺少 @koromix/koffi-${suffix}，请确认 koffi 版本与 optionalDependencies 声明一致`)
    process.exit(1)
  }
  targets.push(v)
}

let fetched = 0
let skipped = 0

// 待下载清单（已就位的变体先行跳过）：下载+校验+解压阶段并发池化（限 4 路防镜像限流），
// 替换旧目录的落位段保持串行（让位重试与回滚逻辑逐字保留）。
const needFetch = targets.filter(v => {
  const dest = join(NM, '@koromix', v.name)
  const destPkg = join(dest, 'package.json')
  // 已安装且版本一致、且原生 .node 二进制真实在位才跳过：package.json 存在但 .node 缺失/被杀毒隔离
  // 时仅比版本会误判「已就位」，打包产物运行期 ERR_MODULE_NOT_FOUND。
  try {
    if (existsSync(dest)) {
      const hasNative = readdirSync(dest, { recursive: true }).some(name => String(name).endsWith('.node'))
      const installed = existsSync(destPkg) ? JSON.parse(readFileSync(destPkg, 'utf8')) : null
      if (installed?.version === v.version && hasNative) {
        console.log(`[fetch-koffi] 跳过 ${v.name}@${v.version}（已安装）`)
        skipped++
        return false
      }
      if (installed?.version === v.version && !hasNative) {
        console.log(`[fetch-koffi] ${v.name} 缺少原生 .node 二进制（安装不完整），重新下载`)
      } else if (installed) {
        console.log(`[fetch-koffi] ${v.name} 已装 ${installed.version}，需 ${v.version}，重新下载`)
      } else {
        console.log(`[fetch-koffi] ${v.name} 目录损坏（package.json 不可读），重新下载`)
      }
    }
  } catch {
    console.log(`[fetch-koffi] ${v.name} 目录不可读（安装不完整），重新下载`)
  }
  // resolved 指向 registry.npmjs.org，统一改写到 pack.config.json 配置的镜像源
  if (typeof v.resolved !== 'string' || !v.resolved) {
    console.error(`[fetch-koffi] ✖ ${v.name} 缺少 resolved 字段（package-lock.json 未登记该变体），无法定位下载源`)
    process.exit(1)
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

/** 异步 tar 解压（并发池内禁用 spawnSync：同步等待会阻塞事件循环，把其余 worker 的
 *  fetch/哈希全部冻结——「下载+校验+解压并发池化」会在每个解压处退化成串行） */
function untarAsync(tarball, stage) {
  return new Promise(resolve => {
    // npm tarball 顶层是 package/，剥掉后落到临时目录；
    // Windows 自带 bsdtar（System32/tar.exe），无需 shell 包装
    const tar = spawn(resolveTarExecutable(), ['-xzf', tarball, '-C', stage, '--strip-components=1'], { stdio: 'inherit' })
    tar.on('error', err => resolve({ error: err }))
    tar.on('close', code => resolve({ status: code }))
  })
}

/** 下载 → sha 校验 → 解压到临时目录（全部成功后才有资格进入落位段；任一步失败 node_modules 原样可用） */
async function downloadOne(v) {
  const url = v.resolved.replace(/^https?:\/\/[^/]+/, registry.replace(/\/+$/, ''))
  console.log(`[fetch-koffi] 下载 ${v.name}@${v.version} ← ${url}`)
  let res
  try {
    // 60s 超时：镜像源挂起时不得让构建流程无限等待（超时经下方网络错误分支中文报错）
    res = await fetch(url, { signal: AbortSignal.timeout(60_000) })
  } catch (err) {
    // 网络层故障（DNS/代理/断网）fetch 直接 reject TypeError，裸英文堆栈无从排查——
    // 与本脚本其他失败模式同口径：中文报错 + cause.code（如 ENOTFOUND/ECONNREFUSED）+ exit(1)
    const code = err?.cause?.code ? `（${err.cause.code}）` : ''
    console.error(`[fetch-koffi] ✖ ${v.name} 下载失败：网络错误 ${err?.message ?? String(err)}${code}`)
    process.exit(1)
  }
  if (!res.ok) {
    console.error(`[fetch-koffi] ✖ ${v.name} 下载失败：HTTP ${res.status}`)
    process.exit(1)
  }
  const buf = Buffer.from(await res.arrayBuffer())
  // 缺 integrity 属锁文件异常：与缺 resolved 同口径 fail-closed——
  // 静默跳过校验会让镜像源/中间人投毒无痕迹（原生 .node 会被打进安装包）
  if (typeof v.integrity !== 'string' || !v.integrity) {
    console.error(`[fetch-koffi] ✖ ${v.name} 缺少 integrity 字段，无法校验下载内容（package-lock.json 异常）`)
    process.exit(1)
  }
  const [algo, expected] = v.integrity.split('-', 2)
  const actual = createHash(algo).update(buf).digest('base64')
  if (actual !== expected) {
    console.error(`[fetch-koffi] ✖ ${v.name} 完整性校验失败：期望 ${expected}，实际 ${actual}`)
    process.exit(1)
  }
  console.log(`[fetch-koffi] ${v.name} sha 校验通过（${algo}），大小 ${buf.length} 字节`)

  const stage = join(tmpdir(), `fetch-koffi-${v.name}-${process.pid}-${Math.random().toString(36).slice(2, 8)}`)
  const tgz = `${stage}.tgz`
  rmSync(stage, { recursive: true, force: true })
  mkdirSync(stage, { recursive: true })
  writeFileSync(tgz, buf)
  const tar = await untarAsync(tgz, stage)
  rmSync(tgz, { force: true })
  // tar 不在 PATH 时 spawn 返回 error(ENOENT)+无 close，报错需指示真实原因
  // （脚本依赖 Windows System32/tar.exe 或 *nix tar，缺失时用户无从排查）
  if (tar.error) {
    rmSync(stage, { recursive: true, force: true })
    console.error(`[fetch-koffi] ✖ ${v.name} tar 不可用：${tar.error.message}（需系统 tar 在 PATH 中）`)
    process.exit(1)
  }
  if (tar.status !== 0 || !existsSync(join(stage, 'package.json'))) {
    rmSync(stage, { recursive: true, force: true })
    console.error(`[fetch-koffi] ✖ ${v.name} 解压失败（tar 退出码 ${tar.status}）`)
    process.exit(1)
  }
  return stage
}

const downloaded = []
await runDownloadPool(needFetch, async v => { downloaded.push({ v, stage: await downloadOne(v) }) })
// 按目标清单原序落位（下载完成序不定，日志与旧实现一样按清单序可读）
downloaded.sort((a, b) => targets.indexOf(a.v) - targets.indexOf(b.v))

for (const { v, stage } of downloaded) {
  const dest = join(NM, '@koromix', v.name)
  // 替换旧目录：先整体改名让位（同卷 rename 原子且可回滚），新目录落位失败时把旧目录改回，
  // 避免「旧目录已删 + 新目录落位失败」导致变体彻底缺失；Windows 上 .node 可能被运行中进程占用，让位带重试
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
          console.error(`[fetch-koffi] ✖ ${v.name} 旧目录让位失败（${e.code || e.message}），请关闭正在运行的墨灵/electron 进程后重试`)
          process.exit(1)
        }
        await new Promise((r) => setTimeout(r, 1000))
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
        console.error(`[fetch-koffi] ✖ ${v.name} 旧目录回滚失败（${rollbackErr.code || rollbackErr.message}），请手动恢复 ${backup}`)
        process.exit(1)
      }
      console.error(`[fetch-koffi] ✖ ${v.name} 新目录落位失败（${e.code || e.message}），旧目录已回滚`)
      process.exit(1)
    }
    // EXDEV 跨卷回退 cp+rm：复制失败同样回滚旧目录（半截 dest 不得留存），中文报错指引
    try {
      cpSync(stage, dest, { recursive: true })
    } catch (copyErr) {
      rmSync(dest, { recursive: true, force: true })
      try {
        if (existsSync(backup)) renameSync(backup, dest)
      } catch (rollbackErr) {
        console.error(`[fetch-koffi] ✖ ${v.name} 跨卷复制失败且旧目录回滚失败（${rollbackErr.code || rollbackErr.message}），请手动恢复 ${backup}`)
        process.exit(1)
      }
      console.error(`[fetch-koffi] ✖ ${v.name} 跨卷复制失败（${copyErr.code || copyErr.message}），旧目录已回滚`)
      process.exit(1)
    }
    rmSync(stage, { recursive: true, force: true })
  }
  rmSync(backup, { recursive: true, force: true })
  console.log(`[fetch-koffi] ✔ ${v.name}@${v.version} 已物化到 ${dest}`)
  fetched++
}

console.log(`[fetch-koffi] 完成：物化 ${fetched} 个，跳过 ${skipped} 个（目标 ${targets.length} 个变体）`)
