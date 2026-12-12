// 打包依赖闭包契约（electron-builder 采集口径的唯一真源：package.json 的 dependencies 边）。
//
// 背景（0.9.1 实测踩中）：dsh 官方栈把跨包依赖声明成 **peerDependencies**
// （如 dsh-app-boot → cordis-plugin-group / cordis-plugin-include，
//   dsh-ptc-runtime-node → dsh-ptc-runtime）。npm 会自动把 peer 装进 node_modules 根，
// 但 electron-builder 只沿 dependencies / optionalDependencies 边采集产物，
// peer 边不进包 —— 于是「开发态跑得好好的、打包产物启动即
// ERR_MODULE_NOT_FOUND（Cannot find package '@deepseek-ai/cordis-plugin-group'）」。
//
// 契约：打包闭包（根 dependencies 起、只走非 peer 边、含嵌套 node_modules 的解析规则）
// 内每个包对 @deepseek-ai/* 的运行时裸导入，目标必须在闭包内。
// 少声明一个 → 本用例当场报红（修法：在 package.json 里显式声明该包并刷新锁文件，
// 不允许改本用例、不允许在打包脚本里手工补拷贝）。
//
// 口径说明：
//   - 只扫 @deepseek-ai/* 目标：dsh 生态以 peer 声明跨包依赖，是缺件高发区；
//     其余生态（react / sharp / koffi 等平台变体）走 optionalDependencies 正常采集，不在本契约内。
//   - 只认运行时裸导入（静态 import、动态 import()、require()）；相对路径与 node: 内置不计。
//   - 类型声明（.d.ts）不计：dsh-invariants 等纯类型 peer 不需进包。
import { describe, expect, it } from 'vitest'
import { readFileSync, readdirSync, statSync, type Dirent } from 'node:fs'
import { join } from 'node:path'

interface LockPackage {
  name?: string
  version?: string
  resolved?: string
  dependencies?: Record<string, string>
  optionalDependencies?: Record<string, string>
  peerDependencies?: Record<string, string>
  peer?: boolean
  dev?: boolean
  link?: boolean
}

const APP_ROOT = process.cwd()
const LOCK_PATH = join(APP_ROOT, 'package-lock.json')

/** 锁文件 packages 映射（根条目为 ''） */
const lock = JSON.parse(readFileSync(LOCK_PATH, 'utf8')) as { packages: Record<string, LockPackage> }
const lockPackages = lock.packages

/**
 * 采集入口 = package.json 的 dependencies / optionalDependencies（electron-builder 的真实起点）。
 * 刻意不取锁文件根条目：锁是 package.json 的镜像，用锁当起点会让「漏声明」在用例里看不出来。
 */
const appPackageJson = JSON.parse(readFileSync(join(APP_ROOT, 'package.json'), 'utf8')) as {
  dependencies?: Record<string, string>
  optionalDependencies?: Record<string, string>
}

/**
 * Node 的模块解析：从 fromPath 所在包起，逐层向上找 `node_modules/<name>`。
 * 返回锁文件中的路径键（找不到即 null）。
 */
function resolveLockPath(fromPath: string, name: string): string | null {
  const segments = fromPath === '' ? [] : fromPath.split('/')
  // 逐层剥掉「<pkg>/node_modules/<scope?>/<name>」的尾部，得到候选目录链
  const candidates: string[] = []
  let current = segments.slice()
  while (true) {
    const candidate = [...current, 'node_modules', ...name.split('/')].join('/')
    candidates.push(candidate)
    // 回退一层：找到最后一个 node_modules 段并截断
    const idx = current.lastIndexOf('node_modules')
    if (idx < 0) break
    current = current.slice(0, idx)
  }
  for (const candidate of candidates) {
    if (lockPackages[candidate]) return candidate
  }
  return null
}

/**
 * 打包闭包：自 package.json 的依赖起，只沿 dependencies / optionalDependencies 边走
 * （peer 边不进包，与 electron-builder 的采集口径一致），解析时遵守嵌套 node_modules 的就近规则。
 * `link` 条目（file: 依赖）同样进包：electron-builder 会把它拷进产物。
 */
function collectPackagedClosure(): Set<string> {
  const closure = new Set<string>()
  const queue: Array<{ from: string; name: string }> = []
  for (const name of Object.keys(appPackageJson.dependencies ?? {})) queue.push({ from: '', name })
  for (const name of Object.keys(appPackageJson.optionalDependencies ?? {})) queue.push({ from: '', name })
  while (queue.length > 0) {
    const { from, name } = queue.shift() as { from: string; name: string }
    const path = resolveLockPath(from, name)
    if (path === null) continue
    const entry = lockPackages[path]
    if (entry.dev === true) continue
    if (closure.has(path)) continue
    closure.add(path)
    // file: 依赖（link 条目）的真实清单在目标路径下
    const manifestPath = entry.link === true ? (entry.resolved ?? path) : path
    const manifest = lockPackages[manifestPath] ?? entry
    for (const dep of Object.keys(manifest.dependencies ?? {})) queue.push({ from: path, name: dep })
    for (const dep of Object.keys(manifest.optionalDependencies ?? {})) queue.push({ from: path, name: dep })
  }
  return closure
}

/** 闭包内包名（供导入目标比对） */
function closureNames(closure: Set<string>): Set<string> {
  const names = new Set<string>()
  for (const path of closure) {
    const marker = 'node_modules/'
    const idx = path.lastIndexOf(marker)
    if (idx < 0) continue
    const rest = path.slice(idx + marker.length)
    const parts = rest.split('/')
    names.add(rest.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0])
  }
  return names
}

/** 收集一个已安装包目录下的 JS 文件（跳过嵌套 node_modules） */
function collectJsFiles(dir: string, depth = 0): string[] {
  if (depth > 6) return []
  const out: string[] = []
  let entries: Array<Dirent>
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return out
  }
  for (const entry of entries) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules') continue
      out.push(...collectJsFiles(full, depth + 1))
    } else if (/\.(js|mjs|cjs)$/.test(entry.name)) {
      out.push(full)
    }
  }
  return out
}

/** 运行时裸导入（静态 import / 动态 import() / require()） */
const IMPORT_PATTERN = /(?:from|import\s*\(|require\s*\()\s*["']([^"']+)["']/g

/** 从包目录名反推 node_modules 下的实际安装路径（就近解析） */
function locateInstalledDir(name: string): string | null {
  let current = APP_ROOT
  while (true) {
    const candidate = join(current, 'node_modules', ...name.split('/'))
    try {
      if (statSync(join(candidate, 'package.json')).isFile()) return candidate
    } catch {
      // 继续向上找
    }
    const parent = join(current, '..')
    if (parent === current) return null
    current = parent
  }
}

describe('打包依赖闭包契约（peer 声明的运行时依赖必须显式进 dependencies）', () => {
  it('闭包内每个包对 @deepseek-ai/* 的运行时裸导入都在闭包内', () => {
    const closure = collectPackagedClosure()
    const names = closureNames(closure)
    const violations = new Map<string, Set<string>>()

    for (const name of names) {
      if (!name.startsWith('@deepseek-ai/')) continue
      const dir = locateInstalledDir(name)
      if (dir === null) continue
      for (const file of collectJsFiles(dir)) {
        const source = readFileSync(file, 'utf8')
        for (const match of source.matchAll(IMPORT_PATTERN)) {
          const specifier = match[1]
          if (!specifier.startsWith('@deepseek-ai/')) continue
          const target = specifier.split('/').slice(0, 2).join('/')
          if (names.has(target)) continue
          if (!violations.has(target)) violations.set(target, new Set())
          violations.get(target)?.add(name)
        }
      }
    }

    const report = [...violations.entries()]
      .map(([target, importers]) => `${target} ← ${[...importers].join('、')}`)
      .join('；')
    expect(
      report,
      `以下包在运行时被导入，但不在打包闭包内（打包产物启动即 ERR_MODULE_NOT_FOUND）：${report}。` +
        '修法：在 apps/desktop/package.json 的 dependencies 显式声明该包并刷新锁文件（不要改本用例，也不要在打包脚本里手工补拷贝）。',
    ).toBe('')
  })

  it('本次缺件的三个包已在 dependencies 中显式声明', () => {
    const deps = appPackageJson.dependencies ?? {}
    expect(deps['@deepseek-ai/cordis-plugin-group']).toBeTruthy()
    expect(deps['@deepseek-ai/cordis-plugin-include']).toBeTruthy()
    expect(deps['@deepseek-ai/dsh-ptc-runtime']).toBeTruthy()
  })
})
