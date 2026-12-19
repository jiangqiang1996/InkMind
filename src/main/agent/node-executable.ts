// Node 可执行文件解析（官方 PTC/workflow 引擎的进程执行体）。
//
// 为什么需要它：官方 dsh-ptc-runtime-node 以 `nodeExecutable` 配置项拉起工作进程，
// 且**显式剥离**子进程环境里的 ELECTRON_RUN_AS_NODE（ptc-runtime-node 的启动环境
// 过滤）。Electron 主进程的 process.execPath 是 electron.exe，直接交给它会在没有
// 该环境变量的情况下被当作 GUI 应用启动（打开一个新窗口而不是执行 bootstrap）。
// 本产品其余子进程（技能脚本 / 官方 subprocess runner）靠继承 ELECTRON_RUN_AS_NODE
// 工作，那条路对 PTC 不可复用——必须给出一个真实的 Node 二进制。
//
// 解析顺序（首个可用即返回）：
//   1. INKMIND_NODE_EXECUTABLE 环境变量（运维/测试显式覆盖）
//   2. 非 Electron 运行期（单测 / CLI）：process.execPath 本身就是 node
//   3. 打包态随应用分发的 Node：resources/node/<平台目录>
//   4. PATH 查找 node / node.exe（开发态天然命中）
// 全部落空返回 null：调用方据此跳过 workflow 栈挂载（留痕），不影响其它能力。
import { existsSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { accessSync, constants } from 'node:fs'

/** PTC 工作进程入口在包内的相对路径（真源：@deepseek-ai/dsh-ptc-runtime-node 的 ./process 导出）。 */
const PTC_BOOTSTRAP_RELATIVE = join('node_modules', '@deepseek-ai', 'dsh-ptc-runtime-node', 'lib', 'process.js')

/**
 * 打包态 PTC bootstrap 路径：Node 子进程不能读 asar（只有 Electron 主进程有 asar 补丁），
 * 官方 ptc-runtime-node 缺省把 `import.meta.url` 指向 asar 内的 `lib/process.js`，子进程
 * 启动即 `MODULE_NOT_FOUND`（0.9.1 便携版实测：编排在 worker-exit 阶段整条失败）。
 * 故打包态显式给出 app.asar.unpacked 下的真实文件路径（electron-builder.yml 的 asarUnpack
 * 负责把它解包出来），开发态返回 null 走官方缺省解析。
 *
 * 纯探测、无副作用；resourcesPath 可注入以便单测不依赖真实安装目录。
 */
export function resolvePtcBootstrapPath(resourcesPath: string | undefined = (process as { resourcesPath?: string }).resourcesPath): string | null {
  if (!resourcesPath) return null
  const candidate = join(resourcesPath, 'app.asar.unpacked', PTC_BOOTSTRAP_RELATIVE)
  try {
    return existsSync(candidate) ? candidate : null
  } catch {
    return null
  }
}

/** 打包态随应用分发的 Node 根目录（electron-builder extraResources → resources/node） */
function bundledNodeCandidates(): string[] {
  if (!process.versions.electron) return []
  // 打包态资源根：Electron 的 process.resourcesPath 在 macOS 是 Contents/Resources（而非可执行文件旁的 resources），
  // 直接由 execPath 拼目录会让 macOS 包内 Node 永远找不到；非 Electron 模拟/测试回退到可执行文件旁 resources
  const resourcesRoot = (process as { resourcesPath?: string }).resourcesPath
    ?? join(dirname(process.execPath), 'resources')
  // 统一布局 = 各平台变体包的解压形态（fetch-node 按包根 strip 一层）：Windows 与
  // macOS/Linux 一样落在 bin/ 下——npm 的 node-* 变体包都把可执行文件放在包内 bin/，
  // 不是官方 Windows zip 的根目录形态（node-dist/win-<arch>/bin/node.exe）
  const arch = process.arch
  if (process.platform === 'win32') return [join(resourcesRoot, 'node', `win-${arch}`, 'bin', 'node.exe')]
  if (process.platform === 'darwin') return [join(resourcesRoot, 'node', `mac-${arch}`, 'bin', 'node')]
  return [join(resourcesRoot, 'node', `linux-${arch}`, 'bin', 'node')]
}

/** PATH 查找（返回首个可执行命中；win32 附带 PATHEXT 兼容由 access 判定承担） */
function fromPath(): string | null {
  const pathValue = process.env.PATH ?? ''
  const names = process.platform === 'win32' ? ['node.exe', 'node'] : ['node']
  for (const dir of pathValue.split(process.platform === 'win32' ? ';' : ':')) {
    if (!dir) continue
    for (const name of names) {
      const candidate = join(dir.trim(), name)
      try {
        if (existsSync(candidate)) {
          accessSync(candidate, constants.X_OK)
          return candidate
        }
      } catch {
        // 不可执行/不可读：继续找下一个候选
      }
    }
  }
  return null
}

/**
 * 解析真实 Node 可执行文件绝对路径；解析不到返回 null（调用方降级跳过 workflow 栈）。
 * 纯函数式探测，无副作用；每次调用重新探测（打包态 resources 在运行期不变，
 * 但开发态 PATH 与 dev server 重启相关，缓存会掩盖环境变化）。
 */
export function resolveNodeExecutable(): string | null {
  // 1) 显式覆盖（最高优先：CI / 便携包 / 测试注入）
  const override = process.env.INKMIND_NODE_EXECUTABLE?.trim()
  if (override) {
    try {
      if (existsSync(override)) {
        accessSync(override, constants.X_OK)
        return override
      }
    } catch {
      // 覆盖值不可用：继续向下解析（不因错误覆盖值整体失败）
    }
  }
  // 2) 非 Electron：本进程就是 Node
  if (!process.versions.electron) {
    try {
      accessSync(process.execPath, constants.X_OK)
      return process.execPath
    } catch {
      return null
    }
  }
  // 3) 打包态随应用分发的 Node（electron-builder extraResources：resources/node/<os>-<arch>）
  for (const candidate of bundledNodeCandidates()) {
    try {
      if (existsSync(candidate)) {
        accessSync(candidate, constants.X_OK)
        return candidate
      }
    } catch {
      // 不存在或不可执行：继续
    }
  }
  // 4) PATH（开发态）
  return fromPath()
}
