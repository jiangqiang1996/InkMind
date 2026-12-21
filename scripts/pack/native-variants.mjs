// 原生依赖变体选择（scripts/pack/fetch-native-variants.mjs 与 verify-unpack.mjs 共用唯一口径）：
// package-lock.json 是唯一真源——所有 optional、非 dev、按 os/cpu（Linux 另按 libc=glibc）声明的
// 顶层包即目标平台/架构需要物化的原生变体（koffi、sharp/libvips、node-addon-require-builtin、
// @deepseek-ai/node-addon-system 等，新增同类依赖无需改脚本或配置清单）。
import { existsSync } from 'node:fs'
import { join } from 'node:path'

/** pack.config.json 平台名 → npm 包 os 字段口径 */
export const TARGET_OS = { win: 'win32', mac: 'darwin', linux: 'linux' }

/** 原生二进制文件扩展名（含带版本号后缀的 .so.42） */
export const NATIVE_BINARY_PATTERN = /\.(?:node|dll|dylib|so(?:\.\d+)*)$/i

function topLevelLockPackageName(path) {
  if (!path.startsWith('node_modules/')) return null
  const name = path.slice('node_modules/'.length)
  if (!name || name.includes('/node_modules/') || name.includes('\\')) return null
  return name
}

function isOptionalRuntimeVariant(entry) {
  return !!entry && entry.optional === true && entry.dev !== true
    && (Array.isArray(entry.os) || Array.isArray(entry.cpu))
}

/**
 * 选出目标平台/架构需要物化与打包的原生变体包（保持 package-lock 顺序，测试与日志确定）。
 * @param {{ packages?: Record<string, any> }} lock
 * @param {'win'|'mac'|'linux'} platform
 * @param {'x64'|'arm64'} arch
 */
export function selectNativeVariants(lock, platform, arch) {
  const os = TARGET_OS[platform]
  if (!os) throw new Error(`未知平台 "${platform}"，可选：${Object.keys(TARGET_OS).join(' | ')}`)
  if (arch !== 'x64' && arch !== 'arm64') throw new Error(`未知架构 "${arch}"，可选：x64 | arm64`)
  const selected = []
  for (const [path, entry] of Object.entries(lock?.packages ?? {})) {
    const name = topLevelLockPackageName(path)
    if (!name || !isOptionalRuntimeVariant(entry)) continue
    if (!Array.isArray(entry.os) || !entry.os.includes(os)) continue
    if (!Array.isArray(entry.cpu) || !entry.cpu.includes(arch)) continue
    // Linux 官方 Electron 运行时为 glibc：libc 声明的变体必须含 glibc（排除 musl 副本）
    if (entry.libc !== undefined && (!Array.isArray(entry.libc) || !entry.libc.includes('glibc'))) continue
    selected.push({
      name,
      path,
      version: entry.version,
      resolved: entry.resolved,
      integrity: entry.integrity,
    })
  }
  return selected
}

/** 锁文件中全部运行时平台变体包名（用于校验产物未夹带非目标平台的变体） */
export function allNativeVariantNames(lock) {
  const names = []
  for (const [path, entry] of Object.entries(lock?.packages ?? {})) {
    const name = topLevelLockPackageName(path)
    if (name && isOptionalRuntimeVariant(entry)) names.push(name)
  }
  return names
}

/** 从产物目录名推断目标架构（win-unpacked / win-arm64-unpacked / mac-arm64/xx.app / linux-unpacked） */
export function archOfAppDir(dir) {
  const parts = dir.replace(/\\/g, '/').split('/').filter(Boolean)
  const base = parts.at(-1) ?? ''
  const parse = name => {
    const match = /^(?:win|linux|mac)(?:-(arm64|x64))?(?:-unpacked)?$/.exec(name)
    return match ? (match[1] ?? 'x64') : null
  }
  if (base.endsWith('.app')) return parse(parts.at(-2) ?? '') ?? null
  return parse(base)
}

/** 收集 asar 目录树内某前缀目录下的全部文件条目（rel 为相对 app 根的 POSIX 路径） */
export function collectAsarFiles(header, prefix) {
  const segments = prefix.replace(/\\/g, '/').split('/').filter(Boolean)
  let node = header
  for (const segment of segments) {
    node = node?.files?.[segment]
    if (!node) return []
  }
  const files = []
  const walk = (current, relBase) => {
    const children = current?.files
    if (!children || typeof children !== 'object') return
    for (const [name, child] of Object.entries(children)) {
      if (!child || typeof child !== 'object') continue
      const rel = relBase ? `${relBase}/${name}` : name
      if (child.files && typeof child.files === 'object') walk(child, rel)
      else files.push({ rel: `${prefix.replace(/\\/g, '/').replace(/\/+$/, '')}/${rel}`, entry: child })
    }
  }
  walk(node, '')
  return files
}

/**
 * 原生依赖变体校验：目标平台/架构的每个预期变体必须打进 asar 且带原生二进制，
 * 其中标记 unpacked 的文件必须在 app.asar.unpacked 真实存在；同时不得夹带其它平台/架构的变体。
 * @returns {string[]} 中文问题清单（空 = 通过）
 */
export function verifyNativeVariants(header, appDir, platform, arch, lock, unpackedRoot) {
  const problems = []
  if (!platform) return [`无法从产物目录名识别目标平台：${appDir}`]
  if (!arch) return [`无法从产物目录名识别目标架构：${appDir}`]
  const expected = selectNativeVariants(lock, platform, arch)
  if (expected.length === 0) return [`package-lock.json 未声明 ${platform}-${arch} 的任何原生依赖变体（锁文件异常）`]
  const expectedNames = new Set(expected.map(item => item.name))
  for (const variant of expected) {
    const files = collectAsarFiles(header, `node_modules/${variant.name}`)
    if (files.length === 0) {
      problems.push(`原生依赖变体未打进产物：${variant.name}（目标 ${platform}-${arch}）`)
      continue
    }
    if (!files.some(file => NATIVE_BINARY_PATTERN.test(file.rel))) {
      problems.push(`原生依赖变体缺少原生二进制：${variant.name}`)
    }
    for (const file of files) {
      if (file.entry.unpacked === true && !existsSync(join(unpackedRoot, ...file.rel.split('/')))) {
        problems.push(`原生依赖文件未解包落地：${file.rel}`)
      }
    }
  }
  for (const name of allNativeVariantNames(lock)) {
    if (expectedNames.has(name)) continue
    if (collectAsarFiles(header, `node_modules/${name}`).length > 0) {
      problems.push(`打包了非目标平台/架构的原生依赖变体：${name}（目标 ${platform}-${arch}）`)
    }
  }
  return problems
}
