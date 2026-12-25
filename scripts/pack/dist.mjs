// 全平台打包驱动：build → stage-pack → electron-builder，按 pack.config.json 的平台/口味矩阵展开目标。
// 用法：node scripts/pack/dist.mjs [win|mac|linux|all] [all|setup|portable|zip] [--arch=x64] [--target=zip] [--dir] [--fresh]
//   平台缺省 = win；产物缺省 = Windows x64 zip（未显式给口味/目标时只出 `win zip --arch=x64`）。
//   --dir 显式只产出免安装目录（win-unpacked / mac* / linux-unpacked，按宿主架构）。
//   --arch / --target 从 pack.config.json 的 archFlags 与该口味目标清单里取子集（缺省 = 全量），
//   合法值校验在昂贵构建之前完成；--dir 按宿主架构产出单架构目录，与 --arch 互斥。
//   --fresh 跳过构建缓存（src/defaults/resources/scripts/pack/构建配置/锁文件/.env.pack 未变时，
//   默认复用 out/ 与 .pack-staging/，只重跑 electron-builder；vendor 经 node_modules 收集、不参与指纹）。
// 宿主限制降级：mac 的 dmg/zip 均依赖 macOS 宿主（pack.config.json hosts 限定 darwin），异宿主整平台跳过并记日志。
// 全程输出 tee 到 logs/dist-<时间戳>.log（硬性约束：日志落盘，出问题凭日志定位）。
import { spawn } from 'node:child_process'
import { createWriteStream, existsSync, readFileSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import process from 'node:process'
import { once } from 'node:events'
import {
  BUILD_CACHE_VERSION,
  hashBuildInputs,
  hashTree,
  isBuildCacheHit,
  readBuildCache,
  writeBuildCache,
} from './build-cache.mjs'

const osPlatform = () => process.platform

const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))))
const CONFIG_PATH = join(ROOT, 'pack.config.json')

if (!existsSync(CONFIG_PATH)) {
  console.error('[dist] 缺少 pack.config.json，无法读取平台矩阵')
  process.exit(1)
}
// 解析失败/结构缺失必须在 logStream 建立前也给中文报错（与上方 existsSync 口径一致）：
// 裸 JSON.parse 抛英文 SyntaxError 且此时日志文件尚未创建，违背「日志落盘、凭日志定位」约束
let config
try {
  config = JSON.parse(readFileSync(CONFIG_PATH, 'utf8'))
} catch (err) {
  console.error(`[dist] pack.config.json 解析失败：${err instanceof Error ? err.message : String(err)}`)
  process.exit(1)
}
if (!config || typeof config !== 'object' || !config.platforms || typeof config.platforms !== 'object') {
  console.error('[dist] pack.config.json 缺少 platforms 对象，无法展开平台矩阵')
  process.exit(1)
}

// ---------- 参数解析 ----------
const args = process.argv.slice(2)
// --fresh：显式绕过构建缓存（改了构建期环境变量等缓存判据覆盖不到的情况）
const fresh = args.includes('--fresh')
// 位置参数只取真正的位置值：`--arch x64` / `--target portable` 的空格形态里，
// 旗标后一位是旗标取值而不是平台/口味，必须一并剔除（否则 `dist.mjs --arch x64`
// 会把 x64 当成平台名而报「未知平台」）。
const flagValueIndexes = new Set()
for (let index = 0; index < args.length; index++) {
  const arg = args[index]
  if ((arg === '--arch' || arg === '--target') && index + 1 < args.length && !args[index + 1].startsWith('--')) {
    flagValueIndexes.add(index + 1)
  }
}
const positional = args.filter((a, index) => !a.startsWith('--') && a !== 'dir' && !flagValueIndexes.has(index))
const platformArg = positional[0] ?? 'win'
const flavor = positional[1] ?? 'all'

// `--arch=x64,arm64` / `--target=portable`（也接受空格分隔的 `--arch x64 --target portable`
// 两形态，与 electron-builder 自身的 CLI 习惯一致）：命令行只做收窄，合法值与真源恒在
// pack.config.json（架构取 archFlags 条目去前缀，目标取当前口味清单）；缺省 = 该维度全量
const flagList = (name) => {
  const eq = args.find((a) => a.startsWith(`--${name}=`))
  const flag = eq ?? args.find((a) => a === `--${name}`)
  if (flag === undefined) return null
  // 空格形态的取值是紧随其后的一个参数；等号形态直接取等号右侧
  const raw = eq !== undefined
    ? eq.slice(name.length + 3)
    : args[args.indexOf(flag) + 1] ?? ''
  if (!raw || raw.startsWith('--')) {
    console.error(`[dist] --${name} 未给出取值（如 --${name}=x64）`)
    process.exit(1)
  }
  const list = raw.split(',').map((s) => s.trim()).filter(Boolean)
  if (!list.length) {
    console.error(`[dist] --${name} 取值非法（如 --${name}=x64）`)
    process.exit(1)
  }
  return list
}
const archFilter = flagList('arch')
const targetFilter = flagList('target')
// `dir`（位置参数任意处）或 --dir 旗标：只产出免安装目录，跳过 target 矩阵。
// 缺省（没有口味 / 目标 / --dir）按 Windows x64 zip 处理：用户未明确说别的就只出这一个。
const explicitDir = args.includes('--dir') || args.includes('dir')
const flavorExplicit = positional.length >= 2
const defaultZip = !explicitDir && !flavorExplicit && targetFilter === null
const dirOnly = explicitDir
const effectiveFlavor = defaultZip ? 'zip' : flavor
// 缺省 zip 固定 x64；显式口味（win zip / all / setup / portable）保持该口味原有的全架构语义。
const effectiveArchFilter = dirOnly ? null : (archFilter ?? (flavorExplicit ? null : ['x64']))

// --dir 是「只出 unpacked 目录」的单一口径：与目标/口味/架构同时给出时语义冲突，构建前 fail-closed。
if (explicitDir && (flavorExplicit || targetFilter !== null)) {
  console.error('[dist] --dir 与口味/目标互斥：--dir 只产出免安装目录；要指定产物请去掉 --dir 并显式给出目标（如 --target=zip）')
  process.exit(1)
}
if (dirOnly && archFilter) {
  console.error('[dist] --dir 与 --arch 互斥：--dir 按宿主架构产出单个免安装目录，请去掉 --arch')
  process.exit(1)
}

const platforms =
  platformArg === 'all' ? Object.keys(config.platforms) : platformArg.split(',')
for (const p of platforms) {
  const entry = config.platforms[p]
  // 平台条目结构校验：缺 flavors 对象时下方口味校验会抛英文 TypeError（配置损坏给中文诊断）
  if (!entry || typeof entry !== 'object') {
    console.error(`[dist] 平台 "${p}" 的 pack.config.json 条目无效（应为对象），可选：${Object.keys(config.platforms).join(' | ')} | all | dir`)
    process.exit(1)
  }
  if (!entry.flavors || typeof entry.flavors !== 'object') {
    console.error(`[dist] 平台 "${p}" 缺少 flavors 配置（pack.config.json 结构损坏）`)
    process.exit(1)
  }
  // 数组字段形态校验：损坏时下方展开/filter 会抛英文 TypeError，且发生在昂贵构建之后
  if (!Array.isArray(entry.archFlags)) {
    console.error(`[dist] 平台 "${p}" 的 archFlags 无效（应为数组，pack.config.json 结构损坏）`)
    process.exit(1)
  }
  for (const [flavorName, targets] of Object.entries(entry.flavors)) {
    if (!Array.isArray(targets)) {
      console.error(`[dist] 平台 "${p}" 的口味 "${flavorName}" 目标清单无效（应为数组，pack.config.json 结构损坏）`)
      process.exit(1)
    }
  }
}
// 口味前置校验：错误参数在昂贵构建前失败，而非 fetch-native/build/stage 全跑完后
if (!dirOnly) {
  for (const p of platforms) {
    const entry = config.platforms[p]
    if (!entry.flavors[effectiveFlavor]) {
      console.error(`[dist] 平台 ${p} 无口味 "${effectiveFlavor}"，可选：${Object.keys(entry.flavors).join(' | ')}`)
      process.exit(1)
    }
    if (targetFilter) {
      const allowed = entry.flavors[effectiveFlavor]
      const unknown = targetFilter.filter((t) => !allowed.includes(t))
      if (unknown.length) {
        console.error(
          `[dist] 平台 ${p} 口味 ${effectiveFlavor} 无目标 ${unknown.join(' | ')}，可选：${allowed.join(' | ') || '无'}`,
        )
        process.exit(1)
      }
    }
    if (effectiveArchFilter) {
      const allowed = entry.archFlags.map((f) => f.replace(/^--/, ''))
      const unknown = effectiveArchFilter.filter((a) => !allowed.includes(a))
      if (unknown.length) {
        console.error(`[dist] 平台 ${p} 无架构 ${unknown.join(' | ')}，可选：${allowed.join(' | ')}`)
        process.exit(1)
      }
    }
  }
}

// ---------- 日志落盘 ----------
const stamp = new Date().toISOString().replace(/[:.]/g, '-')
const logDir = join(ROOT, config.logDir ?? 'logs')
await mkdir(logDir, { recursive: true })
const logPath = join(logDir, `dist-${stamp}.log`)
const logStream = createWriteStream(logPath, { flags: 'a' })
// 日志通道故障（磁盘满/权限/句柄错误）时 WriteStream 会以 'error' 事件冒泡：
// 未注册监听即裸抛英文堆栈（EventEmitter 默认行为），日志落盘约束失效——转中文诊断后退出
logStream.on('error', (err) => {
  console.error(`[dist] 日志写入失败：${err instanceof Error ? err.message : String(err)}`)
  process.exit(1)
})
function log(line) {
  console.log(line)
  logStream.write(line + '\n')
}

log(
  `[dist] 平台=${platforms.join(',')} 口味=${effectiveFlavor} 目标=${targetFilter?.join(',') ?? '全部'} 架构=${effectiveArchFilter?.join(',') ?? '全部'} dirOnly=${dirOnly} defaultZip=${defaultZip} fresh=${fresh} 宿主=${osPlatform()}`,
)
if (defaultZip) log('[dist] 未指定口味/目标：默认产出 zip（平台缺省 win、架构缺省 x64；--arch 可覆盖）')
log(`[dist] 日志文件：${logPath}`)

// ---------- 子进程执行（stdout/stderr 同时进控制台与日志） ----------
function run(label, script, scriptArgs) {
  return new Promise((resolve, reject) => {
    log(`[dist] ▶ ${label}: ${process.execPath} ${script} ${scriptArgs.join(' ')}`)
    const child = spawn(process.execPath, [script, ...scriptArgs], {
      cwd: ROOT,
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: false,
    })
    const pipe = (stream, name) =>
      stream.on('data', (chunk) => {
        process[name].write(chunk)
        logStream.write(chunk)
      })
    pipe(child.stdout, 'stdout')
    pipe(child.stderr, 'stderr')
    child.on('error', reject)
    child.on('close', (code, signal) => {
      if (code === 0) resolve()
      // (code, signal) 一并透出：被信号杀死（OOM/SIGTERM）时 code 为 null，只报「退出码 null」无从排查
      else reject(new Error(`${label} 退出码 ${code}${signal ? `（信号 ${signal}）` : ''}`))
    })
  })
}

// ---------- 构建与快照（多平台共用一次产物） ----------
let builtCount = 0
try {
  // 两条物化链互不依赖（原生依赖变体 vs Node 运行时），且都只读锁文件 + 下载/解压到 node_modules，
  // 串行执行等于把网络等待叠加；并发后冷构建的补齐耗时取两者较大值。
  // 免安装目录按宿主架构产出，物化时也只取宿主架构，避免为 --dir 下载另一架构的 Node/原生依赖变体。
  const hostArch = process.arch === 'arm64' ? 'arm64' : 'x64'
  const materializeArchFilter = dirOnly ? [hostArch] : effectiveArchFilter
  const nativeArgs = [...platforms, ...(materializeArchFilter ? [`--arch=${materializeArchFilter.join(',')}`] : [])]
  const nodeArgs = [...platforms, ...(materializeArchFilter ? [`--arch=${materializeArchFilter.join(',')}`] : [])]
  await Promise.all([
    // 跨平台原生依赖变体补齐（koffi / sharp+libvips / node-addon-require-builtin / node-addon-system）：
    // npm 只装宿主匹配变体，异平台/异架构包由本步按 package-lock 的 os/cpu/libc 声明物化
    // （--arch 收窄时只物化会进产物的架构变体，省掉整包下载）
    run('fetch-native', join(ROOT, 'scripts/pack/fetch-native-variants.mjs'), nativeArgs),
    // 官方 workflow / PTC 编排栈的工作进程执行体：npm 只装宿主匹配变体，异平台/异架构包由本步物化
    run('fetch-node', join(ROOT, 'scripts/pack/fetch-node.mjs'), nodeArgs),
  ])

  // 构建缓存：只跳过 electron-vite build + stage-pack；electron-builder 永远照常执行。
  // 指纹覆盖全部构建输入与 out/ 产物，.pack-staging 缺失/被清理时缓存文件也随之消失 → 自然未命中。
  const stagingDir = join(ROOT, '.pack-staging')
  const stagingComplete = ['out', 'defaults', 'resources']
    .every(name => existsSync(join(stagingDir, name)))
  // --fresh 明确要求重建：预检指纹（源树 + out/ 两次全量哈希）对其结果没有影响，直接跳过；
  // 构建完成后再取一份指纹写入缓存，下一次常规构建仍可命中。
  let buildFingerprint = ''
  let outFingerprint = ''
  let cacheHit = false
  if (!fresh) {
    // 两段式短路：staging 不完整（首次打包/被清理）缓存必不命中，两份全量哈希都白算；
    // staging 完整但 buildFingerprint 已不匹配（改过源码，最常见 miss）时 out/ 指纹白算
    //（out 反正要重建）——先比构建输入（outFingerprint 缺省 = 只预检），命中才算 out
    // 指纹做二次确认
    buildFingerprint = await hashBuildInputs(ROOT)
    cacheHit = stagingComplete
      && isBuildCacheHit(await readBuildCache(stagingDir), buildFingerprint, undefined)
    if (cacheHit) {
      outFingerprint = await hashTree(ROOT, 'out')
      cacheHit = isBuildCacheHit(await readBuildCache(stagingDir), buildFingerprint, outFingerprint)
    }
  }
  if (cacheHit) {
    log('[dist] 构建缓存命中：构建输入与 out/ 指纹均未变，复用 out/ 与 .pack-staging/（跳过 electron-vite build 与 stage-pack；--fresh 可强制重建）')
  } else {
    if (fresh) log('[dist] --fresh：跳过构建缓存，执行全量构建与快照')
    await run('electron-vite build', join(ROOT, 'node_modules/electron-vite/bin/electron-vite.js'), ['build'])
    await run('stage-pack', join(ROOT, 'scripts/pack/stage-pack.mjs'), [])
    // 缓存只在 stage-pack 成功后落盘：失败运行留下的半成品快照不能被下次当成有效输入
    await writeBuildCache(stagingDir, {
      version: BUILD_CACHE_VERSION,
      buildFingerprint: fresh
        ? await hashBuildInputs(ROOT)
        : buildFingerprint,
      outFingerprint: await hashTree(ROOT, 'out'),
    })
  }

  // 平台间刻意串行（不做跨平台并行）：electron-builder 的下载缓存（electron zip、NSIS/wine
  // 工具链）与 dist/ 产物目录在多平台并发写时互相踩踏，独立输出目录的隔离改造收益（仅
  // dist:all 全矩阵可用）不抵风险——缺省只出单平台单产物（§0.16⑦），并行没有主路径收益。
  for (const name of platforms) {
    const entry = config.platforms[name]
    // yargs 数组选项：target 列表必须紧跟平台旗标，--publish 等旗标置于末尾
    const builderArgs = [`--${name}`]

    if (dirOnly) {
      // --dir 免安装目录仅用于本机快速验证：不传 entry.archFlags，electron-builder 按宿主架构
      // 产出单架构 unpacked 目录（异架构 unpacked 在本机无法运行，交叉构建无意义）。
      // 宿主限制与常规分支同规则降级：平台声明的全部 targetHosts 都不含本机时跳过该平台
      // （如 win 宿主发 mac --dir——v26 对 mac 构建入口整体限 darwin，直接发只会裸英文报错）
      const hostSpecs = entry.targetHosts ?? {}
      const hostAdmissible = !Object.keys(hostSpecs).length
        || Object.values(hostSpecs).some((spec) => (spec.hosts ?? []).includes(osPlatform()))
      if (!hostAdmissible) {
        log(`[dist] ⚠ ${name}: --dir 免安装目录在本机 ${osPlatform()} 不可构建（该平台工具链宿主受限），跳过`)
        continue
      }
      builderArgs.push('--dir', '--publish', 'never')
    } else {
      // 宿主限制降级：pack.config.json targetHosts 按目标声明允许宿主，异宿主剔除并记日志
      let targets = entry.flavors[effectiveFlavor]
      if (targetFilter) targets = targets.filter((t) => targetFilter.includes(t))
      const hostSpecs = entry.targetHosts ?? {}
      const blockedOnHost = (t) => hostSpecs[t] && !(hostSpecs[t].hosts ?? []).includes(osPlatform())
      const dropped = targets.filter(blockedOnHost)
      if (dropped.length) {
        targets = targets.filter((t) => !blockedOnHost(t))
        const detail = dropped
          .map((t) => `${t}→需 ${(hostSpecs[t].hosts ?? []).join('/')} 宿主（${hostSpecs[t].reason ?? '工具链宿主受限'}）`)
          .join('；')
        log(`[dist] ⚠ ${name}: 本机 ${osPlatform()} 降级剔除目标：${detail}（剩余：${targets.join(', ') || '无'}）`)
      }
      if (!targets.length) {
        log(`[dist] ⚠ ${name}: 降级后无可构建目标，跳过该平台`)
        continue
      }
      // 架构子集（--arch）：archFlags 是唯一真源，命令行按去前缀后的架构名取子集
      const archFlags = effectiveArchFilter
        ? entry.archFlags.filter((f) => effectiveArchFilter.includes(f.replace(/^--/, '')))
        : entry.archFlags
      builderArgs.push(...targets, ...archFlags, '--publish', 'never')
    }

    // 无证书构建也要在修改 Electron fuses 后重签，避免保留无效的上游签名。
    // 本地默认使用 ad hoc。提供证书、指定签名身份或显式启用自动发现时走原有签名路径。
    if (name === 'mac' && process.env.CSC_IDENTITY_AUTO_DISCOVERY !== 'true'
      && !process.env.CSC_LINK && !process.env.CSC_NAME && !process.env.CSC_KEYCHAIN) {
      builderArgs.push('--config.mac.identity=-')
    }
    await run(`electron-builder ${name}`, join(ROOT, 'node_modules/electron-builder/cli.js'), builderArgs)
    // 产物解包校验（fail-closed）：受管服务通道的入口必须真实位于 app.asar.unpacked，
    // 否则打包产物里该通道恒「暂不可用」（0.9.1 便携版实测：asarUnpack 规则写反了匹配口径）。
    // 只校验本次平台：dist/ 里上一个平台/上一次打包的产物不应让本次构建假失败。
    await run('verify-unpack', join(ROOT, 'scripts/pack/verify-unpack.mjs'), [`--platform=${name}`])
    builtCount++
    log(`[dist] ✔ ${name} 完成${dirOnly ? '（--dir）' : `（${effectiveFlavor}）`}`)
  }

  // 全部平台都被宿主降级跳过 = 零产物：按失败退出，防止 CI 把空结果当成功
  // 零产物一律失败（含 --dir：此前只校验非 dir 分支，空目录产物会被 CI 当成功）
  if (builtCount === 0) {
    throw new Error(`所有请求平台（${platforms.join(',')}）均无可构建目标或零产物：${dirOnly ? '--dir 免安装目录未产出任何平台' : `口味 ${effectiveFlavor} 的目标全部依赖 ${osPlatform()} 之外的宿主`}，请换宿主构建或改口味`)
  }
  log(`[dist] 构建成功（${dirOnly ? '--dir' : builtCount + ' 个平台'}），产物见 dist/`)
} catch (error) {
  log(`[dist] ✖ 失败：${error instanceof Error ? error.message : String(error)}`)
  // 等日志真正刷盘再退出：固定短等待在慢盘上会截断尾部关键失败日志；3s 超时兜底防 end 挂死
  logStream.end()
  await Promise.race([
    once(logStream, 'finish'),
    new Promise((resolve) => setTimeout(resolve, 3000)),
  ])
  process.exit(1)
} finally {
  logStream.end()
}
