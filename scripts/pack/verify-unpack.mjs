// 打包产物解包校验（fail-closed）：由真实 Node 子进程执行的运行时入口必须是 asar 外的真实文件。
//
// electron-builder 的 asarUnpack 规则一旦漏配，开发态（仓库真实路径）一切正常，只有打包产物会在
// 运行期 ERR_MODULE_NOT_FOUND——故在打包链路末尾逐条核对入口的 unpacked 标记与实体文件。
//
// 用法：node scripts/pack/verify-unpack.mjs [应用目录...]（缺省扫描 dist/ 下的产物目录）
import { closeSync, existsSync, fstatSync, openSync, readFileSync, readSync, readdirSync } from 'node:fs'
import { join, dirname, relative } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { archOfAppDir, verifyNativeVariants } from './native-variants.mjs'

const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))))

/** 打包依赖锁文件（原生依赖变体真源）：按需读取一次缓存 */
let cachedLock = null
function defaultLock() {
  if (!cachedLock) cachedLock = JSON.parse(readFileSync(join(ROOT, 'package-lock.json'), 'utf8'))
  return cachedLock
}

/** asar 头解析：asar 格式 = 4 字节头 + JSON 目录树（pickle 布局，见 @electron/asar 的 disk.ts）。
 *  自行解析而非依赖 @electron/asar（后者是 electron-builder 的传递依赖，不宜在打包脚本里直接引用）。 */
export function parseAsarHeader(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 16) return null
  // 前四段 uint32：pickle 长度、字符串长度、字符串长度、JSON 字节长度
  const jsonSize = buffer.readUInt32LE(12)
  if (jsonSize <= 0 || jsonSize > buffer.length - 16) return null
  const json = buffer.subarray(16, 16 + jsonSize).toString('utf8')
  try {
    const header = JSON.parse(json)
    return header && typeof header === 'object' ? header : null
  } catch {
    return null
  }
}

/** 只读 asar 头部（前 16 字节 + JSON 目录树），不把整份 app.asar 读进内存：
 *  产物 asar 常达数百 MB，而校验只需要 11MB 量级的头；整文件 readFileSync 在每平台打包后
 *  白付一次全量 I/O 与内存峰值。文件句柄异常/头截断一律返回 null（由调用方 fail-closed）。 */
export function readAsarHeaderFile(asarPath) {
  let fd
  try {
    fd = openSync(asarPath, 'r')
    const size = fstatSync(fd).size
    if (size < 16) return null
    const head = Buffer.alloc(16)
    if (readSync(fd, head, 0, 16, 0) !== 16) return null
    const jsonSize = head.readUInt32LE(12)
    if (jsonSize <= 0 || jsonSize > size - 16) return null
    const json = Buffer.alloc(jsonSize)
    if (readSync(fd, json, 0, jsonSize, 16) !== jsonSize) return null
    // 复用 parseAsarHeader 的尺寸/JSON 校验，读文件与纯函数解析保持同一口径
    return parseAsarHeader(Buffer.concat([head, json]))
  } catch {
    return null
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

/** 在 asar 目录树里查某个相对路径的条目（路径分隔符统一为 posix；返回条目或 null） */
export function findAsarEntry(header, entryPath) {
  const segments = entryPath.replace(/\\/g, '/').split('/').filter(Boolean)
  let node = header
  for (const segment of segments) {
    const files = node?.files
    if (!files || typeof files !== 'object') return null
    node = files[segment]
    if (!node) return null
  }
  return node ?? null
}

/** 应用目录内的资源根（win/linux = resources；mac = Contents/Resources） */
export function resourceRootOf(appDir) {
  const mac = join(appDir, 'Contents', 'Resources')
  if (existsSync(mac)) return mac
  return join(appDir, 'resources')
}

/** 非通道入口、但必须解包才能被真实子进程执行的运行时文件（真源与 src/main/agent/node-executable.ts 同相对路径）。 */
export const REQUIRED_UNPACKED_FILES = [
  {
    id: 'ptc-bootstrap',
    label: 'PTC 工作进程入口',
    entry: 'node_modules/@deepseek-ai/dsh-ptc-runtime-node/lib/process.js',
    consequence: 'workflow 工具与工作流在 worker-exit 阶段整条失败（Node 子进程读不到 asar 内的文件）',
  },
]

/** 产物校验结果：ok=false 时 problems 给中文原因 */
export function verifyAppDir(appDir, requiredFiles = REQUIRED_UNPACKED_FILES, options = {}) {
  const problems = []
  const resourceRoot = resourceRootOf(appDir)
  const asarPath = join(resourceRoot, 'app.asar')
  if (!existsSync(asarPath)) {
    return { ok: false, problems: [`应用目录缺少 app.asar（${relative(ROOT, asarPath)}）`] }
  }
  // 只读头：整文件读取在数百 MB 的产物上既慢又抬高打包机内存峰值
  const header = readAsarHeaderFile(asarPath)
  if (!header) {
    return { ok: false, problems: [`app.asar 头解析失败（${relative(ROOT, asarPath)}）`] }
  }
  const unpackedRoot = join(resourceRoot, 'app.asar.unpacked')
  for (const item of requiredFiles) {
    const entry = findAsarEntry(header, item.entry)
    if (!entry) {
      problems.push(`${item.label}未打进产物：${item.entry}`)
      continue
    }
    if (entry.unpacked !== true) {
      problems.push(`${item.label}未解包（${item.consequence}）：${item.entry}`)
      continue
    }
    const realPath = join(unpackedRoot, ...item.entry.split(/[\\/]/))
    if (!existsSync(realPath)) problems.push(`${item.label}在 app.asar.unpacked 下缺失：${item.entry}`)
  }
  // 原生依赖变体（koffi / sharp+libvips / node-addon-*）：目标平台/架构变体必须在包内且带原生二进制，
  // 非目标平台/架构变体不得混入产物（漏配物化或 extglob 过滤时打包期即失败）
  const platform = platformOfAppDir(appDir)
  const arch = options.arch ?? archOfAppDir(appDir)
  const lock = options.lock ?? defaultLock()
  problems.push(...verifyNativeVariants(header, appDir, platform, arch, lock, unpackedRoot))
  return { ok: problems.length === 0, problems }
}

/** 应用目录所属平台（electron-builder 输出目录以平台名打头：win-unpacked / mac / linux-unpacked） */
export function platformOfAppDir(dir) {
  const base = dir.replace(/\\/g, '/').split('/').filter(Boolean).pop() ?? ''
  if (/^win(?:-|$)/.test(base)) return 'win'
  if (/^mac(?:-|$)/.test(base) || base.endsWith('.app')) return 'mac'
  if (/^linux(?:-|$)/.test(base)) return 'linux'
  return null
}

/** 扫描产物目录（缺省 dist/）：找出含 app.asar 的应用目录（win-unpacked / linux-unpacked / mac *.app）。
 *  platforms 非空时只回该平台的目录——dist/ 里历史遗留的其它平台产物不得让本次校验假失败。 */
export function findBuiltAppDirs(distDir, platforms) {
  const found = []
  if (!existsSync(distDir)) return found
  const isAppDir = dir => existsSync(join(resourceRootOf(dir), 'app.asar'))
  const walk = (dir, depth) => {
    if (isAppDir(dir)) {
      found.push(dir)
      return
    }
    if (depth > 3) return
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const item of entries) {
      if (!item.isDirectory()) continue
      walk(join(dir, item.name), depth + 1)
    }
  }
  walk(distDir, 0)
  if (!platforms?.length) return found
  const allowed = new Set(platforms)
  return found.filter(dir => {
    const platform = platformOfAppDir(dir)
    // 未知形态目录（显式传入的产物路径/自定义输出目录）保留：过滤只用于剔除「明确属于其它平台」的陈旧产物
    return platform === null || allowed.has(platform)
  })
}

/** CLI 主体（仅直接执行时运行；被 import 时只导出纯函数供单测） */
async function main() {
  const argv = process.argv.slice(2)
  const platformArg = argv.find(item => item.startsWith('--platform='))
  const platforms = platformArg
    ? platformArg.slice('--platform='.length).split(',').map(item => item.trim()).filter(Boolean)
    : []
  const pathArgs = argv.filter(item => !item.startsWith('--'))
  const appDirs = pathArgs.length > 0 ? pathArgs : findBuiltAppDirs(join(ROOT, 'dist'), platforms)
  if (appDirs.length === 0) {
    console.error(`[verify-unpack] ✖ 未找到含 app.asar 的产物目录${platforms.length ? `（平台：${platforms.join(',')}）` : ''}（dist/ 下无 win-unpacked / linux-unpacked / mac *.app）`)
    process.exit(1)
  }
  let failed = false
  for (const appDir of appDirs) {
    const result = verifyAppDir(appDir, REQUIRED_UNPACKED_FILES)
    if (result.ok) {
      console.log(`[verify-unpack] ✔ ${relative(ROOT, appDir)}：${REQUIRED_UNPACKED_FILES.length} 个运行时入口与目标平台原生依赖变体校验通过`)
      continue
    }
    failed = true
    console.error(`[verify-unpack] ✖ ${relative(ROOT, appDir)}：`)
    for (const problem of result.problems) console.error(`  - ${problem}`)
  }
  if (failed) {
    console.error('[verify-unpack] 打包产物校验失败：检查 electron-builder.yml 的 asarUnpack 规则、平台 files 排除规则以及 scripts/pack/fetch-native-variants.mjs 物化是否完整')
    process.exit(1)
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main()
}
