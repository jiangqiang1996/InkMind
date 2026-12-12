// 应用版本解析（单一来源）：版本真源 = apps/desktop/package.json 的 version。
// 导出清单 appVersion 字段、CLI version 命令、对外 MCP 服务版本、设置窗版本号展示共用本模块。
//
// 两级取数：
// ① 首选官方来源 app.getVersion()（打包态取的是 asar 根 package.json 的 version，正确）；
// ② 开发/e2e 态 Electron 以 out/main/index.js 启动，应用路径（out/main）下没有 package.json，
//    app.getVersion() 会回退成 Electron 自身版本（实测 44.7.0）——该值显然不是应用版本，
//    此时改走「自应用路径逐级上溯读应用根 package.json」（开发态命中应用树根，打包态同 asar 根）。
// 全程不猜、不回退到 Electron 版本：读不到即占位值 '0.0.0'。
import { app } from 'electron'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

/** 进程内缓存：版本号运行期不变，解析一次即固定（导出/展示等读取点不再重复读盘） */
let cached: string | null = null

/** 读某一层目录的 package.json 版本（非字符串/空串/文件损坏/不存在一律视为「此处不是应用根」） */
function readVersionAt(dir: string): string | null {
  const pkgPath = join(dir, 'package.json')
  if (!existsSync(pkgPath)) return null
  try {
    const parsed = JSON.parse(readFileSync(pkgPath, 'utf-8')) as { version?: unknown }
    return typeof parsed.version === 'string' && parsed.version ? parsed.version : null
  } catch {
    return null
  }
}

/** 自应用路径逐级上溯找应用根的 package.json（打包态 = asar 根；开发态 = 应用树根） */
function resolveFromPackageJson(): string | null {
  let dir: string
  try { dir = app.getAppPath() } catch { return null }
  for (;;) {
    const version = readVersionAt(dir)
    if (version) return version
    const parent = dirname(dir)
    if (parent === dir) return null
    dir = parent
  }
}

/** 应用版本号；应用根 package.json 不可读（安装损坏/纯 Node 单测）时回退占位值 */
export function resolveAppVersion(): string {
  if (cached) return cached
  let resolved: string | null = null
  try {
    const version = app.getVersion()
    // 与 Electron 自身版本相同 = 应用路径下无 package.json 时的回退值，不是应用版本
    if (version && version !== process.versions.electron) resolved = version
  } catch {
    // electron 不可用（纯 Node 单测）：落到 package.json 解析
  }
  cached = resolved ?? resolveFromPackageJson() ?? '0.0.0'
  return cached
}
