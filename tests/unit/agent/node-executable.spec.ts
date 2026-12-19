// Node 可执行文件解析单测：官方 PTC/workflow 编排栈的工作进程执行体。
//
// 解析顺序（首个可用即返回）：INKMIND_NODE_EXECUTABLE → 非 Electron 的 process.execPath
// → 打包态 resources/node/<平台>-<架构> → PATH。这里用 fs mock + 进程字段改写覆盖全部分支：
// Electron 运行期只有模拟，才可能走到随包 Node 与 PATH 两条路。
import { afterEach, describe, expect, it, vi } from 'vitest'
import { dirname, join } from 'node:path'

const fsState = vi.hoisted(() => ({ existing: new Set<string>(), nonExecutable: new Set<string>(), throwing: new Set<string>() }))

vi.mock('node:fs', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs')>()
  return {
    ...actual,
    existsSync: (path: string) => {
      if (fsState.throwing.has(String(path))) throw new Error('EIO')
      return fsState.existing.has(String(path))
    },
    accessSync: (path: string) => {
      // 白名单语义：默认放行，只有显式登记为不可执行的路径抛 EACCES
      if (!fsState.nonExecutable.has(String(path))) return
      const error = new Error('EACCES') as NodeJS.ErrnoException
      error.code = 'EACCES'
      throw error
    },
  }
})

const { resolveNodeExecutable, resolvePtcBootstrapPath } = await import('../../../src/main/agent/node-executable.js')

const originalPath = process.env.PATH
const execDir = dirname(process.execPath)

/** 伪装 Electron 运行期（process.versions.electron 存在即走随包 Node / PATH 分支） */
function pretendElectron(): () => void {
  const descriptor = Object.getOwnPropertyDescriptor(process.versions, 'electron')
  Object.defineProperty(process.versions, 'electron', { value: '44.0.0', configurable: true })
  return () => {
    if (descriptor) Object.defineProperty(process.versions, 'electron', descriptor)
    else delete (process.versions as Record<string, unknown>).electron
  }
}

function pretendPlatform(platform: NodeJS.Platform, arch: string): () => void {
  const platformDescriptor = Object.getOwnPropertyDescriptor(process, 'platform')
  const archDescriptor = Object.getOwnPropertyDescriptor(process, 'arch')
  Object.defineProperty(process, 'platform', { value: platform, configurable: true })
  Object.defineProperty(process, 'arch', { value: arch, configurable: true })
  return () => {
    if (platformDescriptor) Object.defineProperty(process, 'platform', platformDescriptor)
    if (archDescriptor) Object.defineProperty(process, 'arch', archDescriptor)
  }
}

afterEach(() => {
  fsState.existing.clear()
  fsState.nonExecutable.clear()
  fsState.throwing.clear()
  delete process.env.INKMIND_NODE_EXECUTABLE
  process.env.PATH = originalPath
})

describe('resolveNodeExecutable', () => {
  it('环境变量覆盖优先（存在且可执行才采纳）', () => {
    fsState.existing.add('C:/tools/node.exe')
    process.env.INKMIND_NODE_EXECUTABLE = 'C:/tools/node.exe'
    expect(resolveNodeExecutable()).toBe('C:/tools/node.exe')
  })

  it('环境变量不可用时继续向下解析（不因坏覆盖值整体失败）', () => {
    fsState.existing.add('C:/tools/node.exe')
    fsState.nonExecutable.add('C:/tools/node.exe')
    process.env.INKMIND_NODE_EXECUTABLE = 'C:/tools/node.exe'
    expect(resolveNodeExecutable()).toBe(process.execPath)
  })

  it('非 Electron 运行期直接取 process.execPath', () => {
    delete process.env.INKMIND_NODE_EXECUTABLE
    expect(resolveNodeExecutable()).toBe(process.execPath)
  })

  it('非 Electron 且本进程自身不可执行时返回 null（极端环境兜底）', () => {
    delete process.env.INKMIND_NODE_EXECUTABLE
    fsState.nonExecutable.add(process.execPath)
    expect(resolveNodeExecutable()).toBeNull()
  })

  it('Electron 运行期优先随包 Node（Windows 落 resourcesPath/node/win-<arch>/bin/node.exe）', () => {
    const restoreElectron = pretendElectron()
    const restorePlatform = pretendPlatform('win32', 'x64')
    const resourcesRoot = join(execDir, 'resources')
    const bundled = join(resourcesRoot, 'node', 'win-x64', 'bin', 'node.exe')
    fsState.existing.add(bundled)
    try {
      expect(resolveNodeExecutable()).toBe(bundled)
    } finally {
      restorePlatform()
      restoreElectron()
    }
  })

  it('Electron 运行期：随包缺失时回落 PATH 查找（首个可执行命中）', () => {
    const restoreElectron = pretendElectron()
    const restorePlatform = pretendPlatform('linux', 'arm64')
    const first = join('/usr/bin', 'node')
    const second = join('/opt/node/bin', 'node')
    process.env.PATH = `/missing:/not-executable:${'/usr/bin'}:${'/opt/node/bin'}`
    fsState.existing.add(join('/not-executable', 'node'))
    fsState.nonExecutable.add(join('/not-executable', 'node'))
    fsState.existing.add(first)
    fsState.existing.add(second)
    try {
      expect(resolveNodeExecutable()).toBe(first)
    } finally {
      restorePlatform()
      restoreElectron()
    }
  })

  it('Electron 运行期：随包 Node 存在但不可执行时继续回落（不采纳坏候选）', () => {
    const restoreElectron = pretendElectron()
    const restorePlatform = pretendPlatform('win32', 'x64')
    const bundled = join(execDir, 'resources', 'node', 'win-x64', 'bin', 'node.exe')
    fsState.existing.add(bundled)
    fsState.nonExecutable.add(bundled)
    process.env.PATH = ''
    try {
      expect(resolveNodeExecutable()).toBeNull()
    } finally {
      restorePlatform()
      restoreElectron()
    }
  })

  it('Electron 运行期：随包与 PATH 全落空返回 null（调用方据此跳过编排栈）', () => {
    const restoreElectron = pretendElectron()
    const restorePlatform = pretendPlatform('darwin', 'arm64')
    process.env.PATH = '/nonexistent/bin'
    try {
      expect(resolveNodeExecutable()).toBeNull()
    } finally {
      restorePlatform()
      restoreElectron()
    }
  })

  it('PTC bootstrap：打包态优先取 app.asar.unpacked 下的真实文件（Node 子进程读不到 asar）', () => {
    const resources = 'C:/Program Files/InkMind/resources'
    const expected = join(resources, 'app.asar.unpacked', 'node_modules', '@deepseek-ai', 'dsh-ptc-runtime-node', 'lib', 'process.js')
    fsState.existing.add(expected)
    expect(resolvePtcBootstrapPath(resources)).toBe(expected)
  })

  it('PTC bootstrap：解包文件缺失或未提供 resourcesPath 时返回 null（交给官方缺省解析）', () => {
    expect(resolvePtcBootstrapPath('/no/such/resources')).toBeNull()
    expect(resolvePtcBootstrapPath(undefined)).toBeNull()
  })

  it('PTC bootstrap：探测抛错按缺失处理（不把启动期 IO 故障抛给调用方）', () => {
    const resources = 'C:/Program Files/InkMind/resources'
    const expected = join(resources, 'app.asar.unpacked', 'node_modules', '@deepseek-ai', 'dsh-ptc-runtime-node', 'lib', 'process.js')
    fsState.throwing.add(expected)
    expect(resolvePtcBootstrapPath(resources)).toBeNull()
  })

  it('平台候选路径按平台命名（darwin 用 process.resourcesPath；linux → resources/node/linux-<arch>/bin/node）', () => {
    const restoreElectron = pretendElectron()
    const resourcesDescriptor = Object.getOwnPropertyDescriptor(process, 'resourcesPath')
    const fakeResources = join(execDir, 'InkMind.app', 'Contents', 'Resources')
    Object.defineProperty(process, 'resourcesPath', { value: fakeResources, configurable: true })
    const macNode = join(fakeResources, 'node', 'mac-arm64', 'bin', 'node')
    fsState.existing.add(macNode)
    const restoreMac = pretendPlatform('darwin', 'arm64')
    try {
      expect(resolveNodeExecutable()).toBe(macNode)
    } finally {
      restoreMac()
    }
    if (resourcesDescriptor) Object.defineProperty(process, 'resourcesPath', resourcesDescriptor)
    else delete (process as { resourcesPath?: string }).resourcesPath
    const restoreLinux = pretendPlatform('linux', 'x64')
    const linuxNode = join(execDir, 'resources', 'node', 'linux-x64', 'bin', 'node')
    fsState.existing.add(linuxNode)
    try {
      expect(resolveNodeExecutable()).toBe(linuxNode)
    } finally {
      restoreLinux()
      restoreElectron()
    }
  })
})
