// 打包构建缓存（只复用 electron-vite build + stage-pack 的产物，不跳过 electron-builder）。
//
// 为什么需要：`npm run dist` 的重复执行（改一版打一次、连打多平台口味）每次都全量重建
// renderer/main/preload 并重新快照 defaults/resources。构建本身约 13-20s，stage 复制
// 另有数秒；而打包耗时的大头 electron-builder 仍会照常执行（其输入是 dist.staging，缓存只证明
// 这份输入与上次成功打包时完全一致）。vendor 不参与快照与指纹：它经 file: 依赖 junction 由
// electron-builder 从 node_modules 实时收集、不进 out/。
//
// 真源与失效判据：构建输入（src/defaults/resources/scripts/pack + 构建配置 +
// 锁文件 + .env.pack）逐文件内容 SHA-256；产物 out/ 也记一份 SHA-256，二者同时命中才复用。
// 任何源文件、注入地址或构建配置变化都会改指纹；`--fresh` 显式绕过。
//
// 缓存文件写在 .pack-staging/.build-cache.json（只存在于快照目录，不会进 asar）。
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { lstat, readFile, readdir, readlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

export const BUILD_CACHE_FILE = '.build-cache.json'
export const BUILD_CACHE_VERSION = 2

/** 并发读取上限：源树数千个文件，全量并发读会撞 EMFILE；32 路已足够把 1.8s 压到亚秒级 */
const HASH_CONCURRENCY = 32
let hashActive = 0
const hashWaiters = []

async function acquireHashSlot() {
  await new Promise(resolve => {
    const grant = () => {
      hashActive += 1
      resolve()
    }
    // 名额可用且无人排队才直接占用；否则一律排队，由 releaseHashSlot 唤醒后在同一处加计数，
    // 避免旧实现「先 resolve 后 increment」之间被新来者插队，把并发顶过上限（EMFILE）
    if (hashActive < HASH_CONCURRENCY && hashWaiters.length === 0) grant()
    else hashWaiters.push(grant)
  })
}

function releaseHashSlot() {
  hashActive = Math.max(0, hashActive - 1)
  const next = hashWaiters.shift()
  if (next) next()
}

/** 构建输入清单（相对应用根；目录递归、文件单取；缺失项以 "missing:" 参与哈希） */
export const BUILD_INPUT_PATHS = Object.freeze([
  'src',
  'defaults',
  'resources',
  'scripts/pack',
  'package.json',
  'package-lock.json',
  // npm 实际安装树的锁（依赖被手动重装/剪枝时 package-lock 可能未变）
  'node_modules/.package-lock.json',
  'electron.vite.config.ts',
  'tsconfig.json',
  'tsconfig.node.json',
  '.env.pack',
])

async function hashFile(hash, absPath) {
  await acquireHashSlot()
  try {
    for await (const chunk of createReadStream(absPath)) hash.update(chunk)
    return hash.digest('hex')
  } finally {
    releaseHashSlot()
  }
}

/** 收集一棵子树的内容指纹片段（并发读文件，最终按相对路径排序后入总哈希）：
 *  指纹与 readdir 顺序、并发完成顺序无关，同一棵树任何机器/任何一次运行结果一致。 */
async function collectEntry(root, relPath, tokens) {
  const absPath = join(root, relPath)
  let info
  try {
    info = await lstat(absPath)
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error
    tokens.push(`missing:${relPath}`)
    return
  }
  if (info.isSymbolicLink()) {
    // 源树里的链接按「链接目标字面量」参与指纹（不跟随，避免跨出应用根读取）
    tokens.push(`link:${relPath}:${await readlink(absPath)}`)
    return
  }
  if (info.isFile()) {
    tokens.push(`file:${relPath}:${await hashFile(createHash('sha256'), absPath)}`)
    return
  }
  if (!info.isDirectory()) {
    tokens.push(`other:${relPath}`)
    return
  }
  tokens.push(`dir:${relPath}`)
  const entries = await readdir(absPath, { withFileTypes: true })
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  await Promise.all(entries.map(entry => collectEntry(root, `${relPath}/${entry.name}`, tokens)))
}

/**
 * 计算一组应用根相对路径的内容指纹。
 * @param {string} root 应用根
 * @param {readonly string[]} paths 文件或目录（目录递归）
 * @param {string} [extra] 额外参与指纹的环境标记（调用方显式传入）
 * @returns {Promise<string>} sha256 hex
 */
export async function hashBuildInputs(root, paths = BUILD_INPUT_PATHS, extra = '') {
  const tokens = []
  for (const relPath of paths) await collectEntry(root, relPath.replace(/\\/g, '/'), tokens)
  // 排序后入哈希：并发完成顺序不影响指纹
  tokens.sort()
  const hash = createHash('sha256')
  hash.update(`cache-version:${BUILD_CACHE_VERSION}\n`)
  if (extra) hash.update(`extra:${extra}\n`)
  hash.update(`${tokens.join('\n')}\n`)
  return hash.digest('hex')
}

/** 计算单个目录树的指纹（out/ 产物一致性核对） */
export async function hashTree(root, relPath) {
  return hashBuildInputs(root, [relPath], '')
}

/** 读缓存文件；缺失/损坏一律按未命中（不阻断打包） */
export async function readBuildCache(stagingDir) {
  try {
    const parsed = JSON.parse(await readFile(join(stagingDir, BUILD_CACHE_FILE), 'utf8'))
    return parsed && typeof parsed === 'object' ? parsed : null
  } catch {
    return null
  }
}

/** 写缓存文件：失败只警告（缓存是加速手段，不是打包正确性的依赖） */
export async function writeBuildCache(stagingDir, payload) {
  try {
    await writeFile(join(stagingDir, BUILD_CACHE_FILE), `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
    return true
  } catch (error) {
    console.warn(`[build-cache] 缓存写入失败（不影响本次打包）：${error instanceof Error ? error.message : String(error)}`)
    return false
  }
}

/** 缓存是否命中：版本、构建输入指纹与 out/ 指纹三者必须同时一致。
 *  outFingerprint 缺省 = 只预检构建输入（两段式短路用：构建输入已不匹配时 out/ 指纹
 *  白算——out 反正要重建，命中路径才补算 out 指纹做二次确认） */
export function isBuildCacheHit(cache, buildFingerprint, outFingerprint) {
  if (!cache
    || cache.version !== BUILD_CACHE_VERSION
    || typeof cache.buildFingerprint !== 'string'
    || cache.buildFingerprint !== buildFingerprint) return false
  if (outFingerprint === undefined) return true
  return typeof cache.outFingerprint === 'string' && cache.outFingerprint === outFingerprint
}
