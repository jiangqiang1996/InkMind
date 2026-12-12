// 应用图标路径解析（任务栏/标题栏/托盘三处共用单一真源）：
// Windows 优先多分辨率 ICO（任务栏/标题栏缩放清晰），其余平台用 PNG；
// 开发态 resources 在仓库根，打包态在应用根；资源缺失时返回 undefined（调用方回落默认图标）。
import { join, dirname } from 'node:path'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

/** 候选基目录：开发态 main 产物在 out/main（../../ = 仓库根），单文件/chunk 拆分布局再上探一层；
 *  打包态 Electron 提供 process.resourcesPath。顺序即优先级，首个命中者胜出 */
function candidateBases(moduleDir: string): string[] {
  const bases = [join(moduleDir, '../../resources'), join(moduleDir, '../../../resources')]
  if (process.resourcesPath) bases.push(process.resourcesPath)
  return bases
}

/** 纯函数解析（平台与存在性判定由入参注入，单测两侧平台都可覆盖） */
export function resolveAppIconPath(
  platform: NodeJS.Platform,
  bases: readonly string[],
  exists: (path: string) => boolean,
): string | undefined {
  const names = platform === 'win32' ? ['icon.ico', 'icon.png'] : ['icon.png', 'icon.ico']
  for (const name of names) {
    for (const base of bases) {
      const p = join(base, name)
      if (exists(p)) return p
    }
  }
  return undefined
}

// 本模块所在目录（ESM 模块的 import.meta.url 推导；与 window-manager 同口径——
// electron-vite 的 ESM 产物会注入 CJS 垫片，模块内再声明同名绑定会撞名，故不叫 __dirname）
const MODULE_DIR = dirname(fileURLToPath(import.meta.url))

export const APP_ICON_PATH: string | undefined = resolveAppIconPath(process.platform, candidateBases(MODULE_DIR), existsSync)
