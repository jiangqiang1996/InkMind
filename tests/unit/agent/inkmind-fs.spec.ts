/**
 * InkMindFileSystem 提供方与 fs-access 执法单测（官方 read/write/edit 工具的宿主策略层）：
 *
 * - resolve：读范围三段顺序（绑定技能资源 → 本轮 grant → cwd 围栏 + .inkmind 黑名单）与系统回退；
 * - readText / streamText：grant 读取路由与授权失效（授权链错误按 FsError 上抛）；
 * - writeText：写执法链（浮窗目标锁定 / 黑名单 / 文件锁）、正文改道（改写会话例外）、对齐选区装配、
 *   直写车道 onWrite 全参数、官方 outcome 形状（operation / version / before / after）；
 * - editText：官方字面替换语义（LF 归一、唯一匹配 / replace_all、行尾风格保持）与同一写执法；
 * - 调用上下文桥：signal 映射（rememberCallIdentity）与 fs/write-intent 目标关联兜底；
 * - fs-access：locateBoundSkillResource 入参守卫与容错、isConfigPath 平台口径。
 *
 * 依赖边界：真实临时文件系统 + 真实 Cordis Context（服务与事件系统），skill 种子用出厂 defaults/，
 * 无模型无网络。writeAgentFile 侧的小说归属重键（全局会话 `<novel>/…`）由 agent-write 自身
 * 规格覆盖，此处只断言提供方交给直写车道的参数（职责分界）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, mkdir, readFile, stat, symlink, writeFile } from 'node:fs/promises'
import { sep, join } from 'node:path'
import { tmpdir } from 'node:os'
import type * as Fs from 'node:fs'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { FsError } from '@deepseek-ai/dsh-fs'
import { InkMindFileSystem } from '../../../src/main/agent/inkmind-fs'
import { setAgentIdentity, type AgentIdentity } from '../../../src/main/agent/dsh-tools'
import { isConfigPath, locateBoundSkillResource, writePermissionViolation } from '../../../src/main/agent/fs-access'
import { rememberCallIdentity } from '../../../src/main/agent/fs-context'
import { seedWorkspaceDefaults } from '../../../src/main/fs/workspace-seed'
import {
  clearTaskReadGrantState,
  consumeSelectionTicket,
  createTaskReadGrant,
  issueContextSelectionTicket,
  issueNativeSelectionTicket,
} from '../../../src/main/agent/task-read-grant'
import { INKMIND_DIR } from '../../../src/shared/protocol'
import { C } from '../../../src/shared/app-config'
import { rmWithRetry } from '../../helpers/cleanup'

const { mockFs, fsActual, mockResolveSkillDir, mockWorkspaceRoot } = vi.hoisted(() => ({
  mockFs: { realpathSync: vi.fn() },
  fsActual: { realpathSync: null as unknown as typeof Fs.realpathSync },
  mockResolveSkillDir: vi.fn(),
  mockWorkspaceRoot: { current: null as string | null },
}))

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof Fs>()
  fsActual.realpathSync = actual.realpathSync
  mockFs.realpathSync.mockImplementation(actual.realpathSync as never)
  return { ...actual, default: actual, realpathSync: mockFs.realpathSync }
})

// 技能资源定位经 resolveSkillsForAgent 的技能绑定清单裁决；工作空间根随临时目录切换
vi.mock('../../../src/main/fs/workspace-init', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/main/fs/workspace-init')>()
  return { ...actual, getWorkspaceRoot: async () => mockWorkspaceRoot.current }
})

// resolveSkillDir 走可注入桩（缺省委托真实实现）：容错分支需要按目录一次性故障注入
vi.mock('../../../src/main/skills/skills-manager', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/main/skills/skills-manager')>()
  mockResolveSkillDir.mockImplementation(actual.resolveSkillDir as never)
  return { ...actual, resolveSkillDir: mockResolveSkillDir }
})

// 小说归属解析桩：全局会话写 `<小说目录>/...` 的正文改道需要重键到书域坐标系。
// 真实实现依赖 novels.json 台账；本组只验证「写执法按落盘归属判定」这一件事。
vi.mock('../../../src/main/agent/novel-path.js', () => ({
  resolveNovelTarget: async (cwd: string, relPath: string, sessionNovelId: string | null | undefined) => {
    if (sessionNovelId) return null
    const prefix = '书甲/'
    if (!relPath.startsWith(prefix)) return null
    return { cwd: join(cwd, '书甲'), relPath: relPath.slice(prefix.length), novelId: 'n-novel' }
  },
}))

function makeIdentity(cwd: string, overrides: Partial<AgentIdentity> = {}): AgentIdentity {
  return {
    agentId: 'novel-writer',
    cwd,
    agentDir: join(cwd, INKMIND_DIR),
    scope: { novelId: 'n-fs', sessionId: 's1', taskId: 't1', hostSurface: 'novel' },
    // 覆盖出厂 writer 的技能依赖（de-ai-flavor 声明 read/chapter_write/chapter_patch/inspect_body）
    allowedTools: ['read', 'write', 'edit', 'chapter_write', 'chapter_patch', 'inspect_body'],
    ...overrides,
  }
}

/** 提供方实例（真实 Cordis Context）：登记调用身份后返回实例与该 signal */
function makeProvider(
  identity: AgentIdentity | undefined,
  config: { diffBasisMaxBytes?: number; sandboxPolicy?: unknown } = {},
): { fs: InkMindFileSystem; signal: AbortSignal } {
  const ctx = new Context()
  // 沙箱策略服务可选注入：能力位与「服务是否在位」必须同源（官方工具层对此 fail-loud）
  if (config.sandboxPolicy !== undefined) {
    ctx.provide('sandboxPolicy')
    ctx.set('sandboxPolicy', config.sandboxPolicy as never)
  }
  const fs = new InkMindFileSystem(ctx, { diffBasisMaxBytes: config.diffBasisMaxBytes ?? 10 * 1024 * 1024 })
  const signal = new AbortController().signal
  if (identity) rememberCallIdentity(signal, identity)
  return { fs, signal }
}

/** 直写车道桩：记录请求并真实落盘（供 update/stat 形状断言）；forceSkipWrite 模拟不落盘 */
function makeDirectWrite(cwd: string, forceSkipWrite = false): {
  calls: Array<{ relPath: string; content: string; agentId: string; taskId: string }>
  onWrite: (params: { relPath: string; content: string; agentId: string; taskId: string }) => Promise<{ filePath: string }>
} {
  const calls: Array<{ relPath: string; content: string; agentId: string; taskId: string }> = []
  return {
    calls,
    onWrite: async params => {
      calls.push(params)
      if (!forceSkipWrite) await writeFile(join(cwd, params.relPath), params.content, 'utf-8')
      return { filePath: params.relPath }
    },
  }
}

async function rejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise
  } catch (error) {
    return error
  }
  throw new Error('预期拒绝但成功')
}

let platformDescriptor: PropertyDescriptor | undefined

beforeEach(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  platformDescriptor = Object.getOwnPropertyDescriptor(process, 'platform')
  mockWorkspaceRoot.current = null
})

afterEach(() => {
  vi.restoreAllMocks()
  mockFs.realpathSync.mockImplementation(fsActual.realpathSync as never)
  mockResolveSkillDir.mockClear()
  if (platformDescriptor) Object.defineProperty(process, 'platform', platformDescriptor)
})

// ---------------------------------------------------------------------------
// resolve：读范围执法
// ---------------------------------------------------------------------------

describe('InkMindFileSystem.resolve（读范围执法）', () => {
  let root: string
  let cwd: string

  beforeEach(async () => {
    clearTaskReadGrantState()
    root = await mkdtemp(join(tmpdir(), 'inkmind-fs-resolve-'))
    cwd = join(root, 'novel')
    await mkdir(join(cwd, '卷纲'), { recursive: true })
    await writeFile(join(cwd, '卷纲', '开篇.md'), '正文内容', 'utf-8')
  })

  afterEach(async () => {
    clearTaskReadGrantState()
    await rmWithRetry(root)
  })

  it('cwd 内路径放行并可读；越界与 .inkmind 黑名单按 FsError 拒绝', async () => {
    const { fs, signal } = makeProvider(makeIdentity(cwd))
    const target = await fs.resolve('卷纲/开篇.md', { cwd, signal })
    await expect(fs.readText(target, signal)).resolves.toBe('正文内容')
    const stream = await fs.streamText(target, signal)
    let streamed = ''
    for await (const chunk of stream) streamed += chunk
    expect(streamed).toBe('正文内容')

    const escaped = await rejection(fs.resolve('../逃逸.txt', { cwd, signal }))
    expect(escaped).toBeInstanceOf(FsError)
    expect((escaped as FsError).message).toContain('外部文件需由用户选择后授权访问；写入仅限文件域内路径')
    expect((escaped as FsError).message).toContain('只允许影响当前工作空间内')

    // .inkmind 探测宽进（插件/工具的存在性检查要 stat 得到）；内容读取严出
    const configProbe = await fs.resolve(`${INKMIND_DIR}/config.json`, { cwd, signal })
    const configDenied = await rejection(fs.readText(configProbe, signal))
    expect((configDenied as FsError).message).toContain(`${INKMIND_DIR} 配置目录不可读取`)
    await expect(fs.resolve(INKMIND_DIR, { cwd, signal })).resolves.toBeTruthy()
  })

  it('junction 指向工作空间外：真实路径包含性判定拒绝，外部内容不外泄', async () => {
    const external = join(root, 'external')
    await mkdir(external, { recursive: true })
    await writeFile(join(external, '外部档.txt'), '不该外泄的内容', 'utf-8')
    await mkdir(join(cwd, '资料库'), { recursive: true })
    await symlink(external, join(cwd, '资料库', '外链'), 'junction')

    const { fs, signal } = makeProvider(makeIdentity(cwd))
    await expect(fs.resolve('资料库', { cwd, signal })).resolves.toBeTruthy()
    // 别名条目读到即被围栏拒绝（validatePath 的 realpath 包含性），内容不触达
    const escaped = await rejection(fs.resolve('资料库/外链/外部档.txt', { cwd, signal }))
    expect((escaped as FsError).message).toContain('外部文件需由用户选择后授权访问')
  })

  it('绝对路径落在 cwd 外（跨盘形态）：统一按外部裁决（不泄漏路径形态内部错误）', async () => {
    const { fs, signal } = makeProvider(makeIdentity(cwd))
    const error = await rejection(fs.resolve(process.platform === 'win32' ? 'D:/外部绝对.txt' : '/外部绝对.txt', { cwd, signal }))
    expect((error as FsError).message).toContain('文件操作只允许影响当前工作空间内的文件')
  })

  it('无调用身份（系统调用）：原样委派本机后端，绝对路径可读', async () => {
    const { fs } = makeProvider(undefined)
    const target = await fs.resolve(join(cwd, '卷纲', '开篇.md'))
    await expect(fs.readText(target)).resolves.toBe('正文内容')
  })

  it('绝对路径与 cwd 拼写不同（8.3 短名/别名）：canonical 投影后仍按工作区内放行', async () => {
    const aliasCwd = join(root, 'novel-alias-long')
    const aliasTarget = join(aliasCwd, '卷纲', '开篇.md')
    const base = mockFs.realpathSync.getMockImplementation() as (path: string) => string
    mockFs.realpathSync.mockImplementation((target: string) => {
      const raw = String(target)
      if (raw === aliasCwd) return cwd
      if (raw.startsWith(`${aliasCwd}${sep}`)) return join(cwd, raw.slice(aliasCwd.length + 1))
      return base(raw)
    })
    try {
      const { fs, signal } = makeProvider(makeIdentity(cwd))
      const target = await fs.resolve(aliasTarget, { cwd, signal })
      await expect(fs.readText(target, signal)).resolves.toBe('正文内容')
    } finally {
      mockFs.realpathSync.mockImplementation(base as never)
    }
  })
})

// ---------------------------------------------------------------------------
// 读取观察回报（读即观察：模型读到的内容即该路径的写入基线）
// ---------------------------------------------------------------------------

describe('InkMindFileSystem（读取观察回报）', () => {
  let root: string
  let cwd: string

  /** 观察回报桩：记录模型读到了什么 */
  function makeObserver(): { calls: Array<{ relPath: string; content: string }>; onRead: (params: { relPath: string; content: string }) => void } {
    const calls: Array<{ relPath: string; content: string }> = []
    return { calls, onRead: params => { calls.push(params) } }
  }

  beforeEach(async () => {
    clearTaskReadGrantState()
    root = await mkdtemp(join(tmpdir(), 'inkmind-fs-observe-'))
    cwd = join(root, 'novel')
    await mkdir(join(cwd, '资料库', '参考资料'), { recursive: true })
    await writeFile(join(cwd, '资料库', '参考资料', '题材.md'), '原始正文', 'utf-8')
  })

  afterEach(async () => {
    clearTaskReadGrantState()
    await rmWithRetry(root)
  })

  it('readText 读成功后回报观察（相对路径 + 完整内容）', async () => {
    const observer = makeObserver()
    const { fs, signal } = makeProvider(makeIdentity(cwd, { onRead: observer.onRead }))
    const target = await fs.resolve('资料库/参考资料/题材.md', { cwd, signal })
    await expect(fs.readText(target, signal)).resolves.toBe('原始正文')
    expect(observer.calls).toEqual([{ relPath: '资料库/参考资料/题材.md', content: '原始正文' }])
  })

  it('streamText 完整消费后回报观察；中途放弃不回报（半截内容不能当基线）', async () => {
    const observer = makeObserver()
    const { fs, signal } = makeProvider(makeIdentity(cwd, { onRead: observer.onRead }))
    const target = await fs.resolve('资料库/参考资料/题材.md', { cwd, signal })
    const stream = await fs.streamText(target, signal)
    for await (const _chunk of stream) break
    expect(observer.calls).toEqual([])
    const again = await fs.streamText(target, signal)
    let text = ''
    for await (const chunk of again) text += chunk
    expect(text).toBe('原始正文')
    expect(observer.calls).toEqual([{ relPath: '资料库/参考资料/题材.md', content: '原始正文' }])
  })

  it('无调用身份（系统读取）：不回报观察（非模型读取不进台账）', async () => {
    const observer = makeObserver()
    const { fs } = makeProvider(undefined)
    const target = await fs.resolve(join(cwd, '资料库', '参考资料', '题材.md'))
    await expect(fs.readText(target)).resolves.toBe('原始正文')
    expect(observer.calls).toEqual([])
  })

  it('外部授权文件：不回报观察（cwd 外的目标本就不可写，不进台账）', async () => {
    const observer = makeObserver()
    const external = join(root, 'external')
    await mkdir(external, { recursive: true })
    await writeFile(join(external, '外部.txt'), '外部内容', 'utf-8')
    const ticket = await issueNativeSelectionTicket({
      novelId: 'n-fs', senderId: 88, cwd, files: [join(external, '外部.txt')],
    })
    const grant = createTaskReadGrant('task-observe', consumeSelectionTicket(ticket, 88, 'n-fs'))
    const { fs, signal } = makeProvider(makeIdentity(cwd, { readGrant: grant, onRead: observer.onRead }))
    const target = await fs.resolve(join(external, '外部.txt'), { cwd, signal })
    await expect(fs.readText(target, signal)).resolves.toBe('外部内容')
    expect(observer.calls).toEqual([])
  })

  it('超过读取体量上限的文件：不建观察（内容残缺即失真，回落「未观察」裁决）', async () => {
    const observer = makeObserver()
    const oversize = join(cwd, '资料库', '参考资料', '大档.md')
    await writeFile(oversize, 'x'.repeat(C().limits.readMaxBytes + 1), 'utf-8')
    const { fs, signal } = makeProvider(makeIdentity(cwd, { onRead: observer.onRead }))
    const target = await fs.resolve('资料库/参考资料/大档.md', { cwd, signal })
    const stream = await fs.streamText(target, signal)
    let bytes = 0
    for await (const chunk of stream) bytes += Buffer.byteLength(chunk, 'utf8')
    expect(bytes).toBe(C().limits.readMaxBytes + 1)
    expect(observer.calls).toEqual([])
  })
})

// ---------------------------------------------------------------------------
// grant：读取路由与授权失效
// ---------------------------------------------------------------------------

describe('InkMindFileSystem（grant 读取路由）', () => {
  let root: string
  let workspace: string
  let external: string
  const SENDER_ID = 88
  const NOVEL_ID = 'novel-fs-grant'

  beforeEach(async () => {
    clearTaskReadGrantState()
    root = await mkdtemp(join(tmpdir(), 'inkmind-fs-grant-'))
    workspace = join(root, 'workspace')
    external = join(root, 'external')
    await mkdir(join(workspace, '允许'), { recursive: true })
    await mkdir(external, { recursive: true })
    await writeFile(join(workspace, '允许', '矩阵外.txt'), '矩阵外内容', 'utf-8')
    await writeFile(join(external, '外部.txt'), '外部内容', 'utf-8')
    await writeFile(join(external, '兄弟.txt'), '兄弟内容', 'utf-8')
  })

  afterEach(async () => {
    clearTaskReadGrantState()
    await rmWithRetry(root)
  })

  it('工作空间内外文件均按 grant 放行并可读；未授权兄弟文件拒绝', async () => {
    const workspaceTicket = await issueContextSelectionTicket({
      novelId: NOVEL_ID, senderId: SENDER_ID, cwd: workspace, files: ['允许/矩阵外.txt'],
    })
    const workspaceGrant = createTaskReadGrant('task-workspace', consumeSelectionTicket(workspaceTicket, SENDER_ID, NOVEL_ID))
    const { fs, signal } = makeProvider(makeIdentity(workspace, { readGrant: workspaceGrant }))
    const inner = await fs.resolve('允许/矩阵外.txt', { cwd: workspace, signal })
    await expect(fs.readText(inner, signal)).resolves.toBe('矩阵外内容')

    const externalTicket = await issueNativeSelectionTicket({
      novelId: NOVEL_ID, senderId: SENDER_ID, cwd: workspace, files: [join(external, '外部.txt')],
    })
    const externalGrant = createTaskReadGrant('task-external', consumeSelectionTicket(externalTicket, SENDER_ID, NOVEL_ID))
    const { fs: fs2, signal: signal2 } = makeProvider(makeIdentity(workspace, { readGrant: externalGrant }))
    const outer = await fs2.resolve(join(external, '外部.txt'), { cwd: workspace, signal: signal2 })
    await expect(fs2.readText(outer, signal2)).resolves.toBe('外部内容')
    await expect(fs2.streamText(outer, signal2).then(async stream => {
      let text = ''
      for await (const chunk of stream) text += chunk
      return text
    })).resolves.toBe('外部内容')

    const sibling = await rejection(fs2.resolve(join(external, '兄弟.txt'), { cwd: workspace, signal: signal2 }))
    expect((sibling as FsError).message).toContain('外部文件需由用户选择后授权访问')
  })

  it('授权目录：readText 返回一级条目清单（目录被选中后可被模型读取）', async () => {
    const dir = join(external, '素材目录')
    await mkdir(join(dir, '子目录'), { recursive: true })
    await writeFile(join(dir, 'a.txt'), 'a', 'utf-8')
    const ticket = await issueNativeSelectionTicket({
      novelId: NOVEL_ID, senderId: SENDER_ID, cwd: workspace, files: [], directoryRoots: [dir],
    })
    const grant = createTaskReadGrant('task-dir', consumeSelectionTicket(ticket, SENDER_ID, NOVEL_ID))
    const { fs, signal } = makeProvider(makeIdentity(workspace, { readGrant: grant }))
    const target = await fs.resolve(dir, { cwd: workspace, signal })
    const listing = await fs.readText(target, signal)
    expect(listing.split('\n').sort()).toEqual(['a.txt', '子目录/'])
  })

  it('grant 命中外部 .inkmind 目录：探测分支越界按统一 FS_PERMISSION_DENIED 拒绝（错误形态与同函数其余路径一致）', async () => {
    // grant 只读授权的外部路径落在名为 .inkmind 的目录里：读侧判配置目录（EAGENT_PERM），
    // resolve 的探测兜底按 cwd 围栏复核时绝对路径越界会抛 WorkspaceBoundaryError——
    // 就地转成同形态 FsError，不泄漏边界文案的内部差异
    const stubGrant = {
      resolvePath: async () => ({
        absPath: join(external, INKMIND_DIR, '机密.txt'),
        normalizedRel: `${INKMIND_DIR}/机密.txt`,
        realPath: join(external, INKMIND_DIR, '机密.txt'),
      }),
      readFileContent: async () => 'x',
    } as never
    const { fs, signal } = makeProvider(makeIdentity(workspace, { readGrant: stubGrant }))
    // resolve 即拒绝（探测兜底在路径解析层统一裁决）
    const denied = await rejection(fs.resolve(join(external, INKMIND_DIR, '机密.txt'), { cwd: workspace, signal })) as FsError
    expect(denied.code).toBe('FS_PERMISSION_DENIED')
    expect(denied.message).toContain(`${INKMIND_DIR} 配置目录不可读取`)

    // 探测兜底里 validatePath 的非边界故障（路径含 NUL）原样上抛：不伪装成授权拒绝
    const nulGrant = {
      resolvePath: async () => ({
        absPath: join(external, INKMIND_DIR, '机密.txt'),
        normalizedRel: `${INKMIND_DIR}/机密.txt`,
        realPath: join(external, INKMIND_DIR, '机密.txt'),
      }),
      readFileContent: async () => 'x',
    } as never
    const { fs: fsNul, signal: signalNul } = makeProvider(makeIdentity(workspace, { readGrant: nulGrant }))
    await expect(fsNul.resolve(`外部${String.fromCharCode(0)}.txt`, { cwd: workspace, signal: signalNul }))
      .rejects.toThrow('路径无效')
  })

  it('目录 grant：目录与子树内文件按挂载实况放行（含未逐个选中的兄弟文件）', async () => {
    const ticket = await issueNativeSelectionTicket({
      novelId: NOVEL_ID, senderId: SENDER_ID, cwd: workspace, files: [join(external, '外部.txt')], directoryRoots: [external],
    })
    const grant = createTaskReadGrant('task-dir', consumeSelectionTicket(ticket, SENDER_ID, NOVEL_ID))
    const { fs, signal } = makeProvider(makeIdentity(workspace, { readGrant: grant }))
    await expect(fs.resolve(external, { cwd: workspace, signal })).resolves.toBeTruthy()
    const sibling = await fs.resolve(join(external, '兄弟.txt'), { cwd: workspace, signal })
    await expect(fs.readText(sibling, signal)).resolves.toBe('兄弟内容')
  })

  it('grant 目标只读：写与编辑都按围栏拒绝（外部文件只读）', async () => {
    const ticket = await issueNativeSelectionTicket({
      novelId: NOVEL_ID, senderId: SENDER_ID, cwd: workspace, files: [join(external, '外部.txt')],
    })
    const grant = createTaskReadGrant('task-ro', consumeSelectionTicket(ticket, SENDER_ID, NOVEL_ID))
    const { fs, signal } = makeProvider(makeIdentity(workspace, { readGrant: grant, onWrite: makeDirectWrite(workspace).onWrite }))
    const target = await fs.resolve(join(external, '外部.txt'), { cwd: workspace, signal })
    const writeDenied = await rejection(fs.writeText(target, 'x', undefined, signal))
    expect((writeDenied as FsError).message).toContain('外部文件只读')
    const editDenied = await rejection(fs.editText(target, { oldString: '外部', newString: '内', replaceAll: false }, undefined, signal))
    expect((editDenied as FsError).message).toContain('外部文件只读')
  })

  it('grant 是文本授权：二进制读取（read_image 车道）按 FS_PERMISSION_DENIED 拒绝', async () => {
    const imagePath = join(external, '封面.png')
    await writeFile(imagePath, Buffer.from([0x89, 0x50, 0x4e, 0x47]))
    const ticket = await issueNativeSelectionTicket({
      novelId: NOVEL_ID, senderId: SENDER_ID, cwd: workspace, files: [imagePath],
    })
    const grant = createTaskReadGrant('task-bytes', consumeSelectionTicket(ticket, SENDER_ID, NOVEL_ID))
    const { fs, signal } = makeProvider(makeIdentity(workspace, { readGrant: grant }))
    const target = await fs.resolve(imagePath, { cwd: workspace, signal })
    const bytes = await rejection(fs.readBytes(target, signal, 16))
    expect((bytes as FsError).code).toBe('FS_PERMISSION_DENIED')
    expect((bytes as FsError).message).toContain('只支持文本读取')
    const range = await rejection(fs.readByteRange(target, { offset: 0, length: 4 }, signal))
    expect((range as FsError).code).toBe('FS_PERMISSION_DENIED')
  })

  it('grant 句柄丢失（授权被清）：读取按授权失效拒绝', async () => {
    const ticket = await issueNativeSelectionTicket({
      novelId: NOVEL_ID, senderId: SENDER_ID, cwd: workspace, files: [join(external, '外部.txt')],
    })
    const grant = createTaskReadGrant('task-lost', consumeSelectionTicket(ticket, SENDER_ID, NOVEL_ID))
    const identity = makeIdentity(workspace, { readGrant: grant })
    const { fs, signal } = makeProvider(identity)
    const target = await fs.resolve(join(external, '外部.txt'), { cwd: workspace, signal })
    delete (identity as { readGrant?: unknown }).readGrant
    const error = await rejection(fs.readText(target, signal))
    expect((error as FsError).message).toBe('临时读取授权失效')
  })

  it('授权解析异常 → resolve 按授权失效拒绝；授权内容读取抛错 → readText 携具体原因', async () => {
    const brokenResolve = makeIdentity(workspace, {
      readGrant: { resolvePath: vi.fn().mockRejectedValue(new Error('授权快照已变化')) } as never,
    })
    const { fs, signal } = makeProvider(brokenResolve)
    const denied = await rejection(fs.resolve('允许/矩阵外.txt', { cwd: workspace, signal }))
    expect((denied as FsError).message).toBe('临时读取授权失效: 授权快照已变化')

    const brokenRead = makeIdentity(workspace, {
      readGrant: {
        resolvePath: vi.fn().mockResolvedValue({
          absPath: join(external, '外部.txt'),
          normalizedRel: '外部.txt',
          realPath: join(external, '外部.txt'),
        }),
        readFileContent: vi.fn().mockRejectedValue(new Error('授权文件已被替换')),
      } as never,
    })
    const { fs: fs2, signal: signal2 } = makeProvider(brokenRead)
    const target = await fs2.resolve(join(external, '外部.txt'), { cwd: workspace, signal: signal2 })
    const readError = await rejection(fs2.readText(target, signal2))
    expect((readError as FsError).message).toBe('临时读取授权失效: 授权文件已被替换')
  })
})

// ---------------------------------------------------------------------------
// 绑定技能包资源放行
// ---------------------------------------------------------------------------

describe('InkMindFileSystem（绑定技能包资源）', () => {
  let workspaceRoot: string
  let agentDir: string
  const referenceRel = `${INKMIND_DIR}/skills/de-ai-flavor/references/AI特征词库.md`

  beforeEach(async () => {
    workspaceRoot = await mkdtemp(join(tmpdir(), 'inkmind-fs-skill-'))
    agentDir = join(workspaceRoot, INKMIND_DIR)
    mockWorkspaceRoot.current = workspaceRoot
    await mkdir(agentDir, { recursive: true })
    await seedWorkspaceDefaults(workspaceRoot, agentDir)
  })

  afterEach(async () => {
    await rmWithRetry(workspaceRoot)
  })

  it('工作空间相对与绝对路径两种形态可读绑定技能资源；未绑定技能仍拒绝', async () => {
    const { fs, signal } = makeProvider(makeIdentity(workspaceRoot))
    const relative = await fs.resolve(referenceRel, { cwd: workspaceRoot, signal })
    expect(await fs.readText(relative, signal)).toContain('AI 特征词库')

    const absolute = await fs.resolve(join(agentDir, 'skills', 'de-ai-flavor', 'SKILL.md'), { cwd: workspaceRoot, signal })
    expect(await fs.readText(absolute, signal)).toContain('去AI味')

    const unbound = await fs.resolve(`${INKMIND_DIR}/skills/build-outline/SKILL.md`, { cwd: workspaceRoot, signal })
    const unboundRead = await rejection(fs.readText(unbound, signal))
    expect((unboundRead as FsError).message).toContain(`${INKMIND_DIR} 配置目录不可读取`)
  })

  it('绑定技能内不存在的文件：解析放行、读取按不存在上报', async () => {
    const { fs, signal } = makeProvider(makeIdentity(workspaceRoot))
    const missing = await fs.resolve(`${INKMIND_DIR}/skills/de-ai-flavor/references/不存在.md`, { cwd: workspaceRoot, signal })
    const error = await rejection(fs.readText(missing, signal))
    expect((error as FsError).code).toBe('FS_NOT_FOUND')
  })

  it('解析内部异常（非围栏）：原样上抛，不误报为围栏拒绝', async () => {
    const { fs, signal } = makeProvider(makeIdentity(workspaceRoot))
    mockResolveSkillDir.mockRejectedValueOnce(new Error('技能目录解析故障'))
    const error = await rejection(fs.resolve(`${INKMIND_DIR}/skills/de-ai-flavor/SKILL.md`, { cwd: workspaceRoot, signal }))
    expect((error as Error).message).toBe('技能目录解析故障')
  })

  it('相对路径的内部异常同样原样上抛（外部裁决只认绝对形态）', async () => {
    const { fs, signal } = makeProvider(makeIdentity(workspaceRoot))
    mockResolveSkillDir.mockRejectedValueOnce(new Error('技能目录解析故障'))
    const error = await rejection(fs.resolve('.inkmind/skills/de-ai-flavor/SKILL.md', { cwd: workspaceRoot, signal }))
    expect((error as Error).message).toBe('技能目录解析故障')
  })
})

// ---------------------------------------------------------------------------
// writeText：写执法链 + 直写车道
// ---------------------------------------------------------------------------

describe('InkMindFileSystem 沙箱闸门（四档权限模式的文件沙箱轴）', () => {
  let root: string
  let cwd: string

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'inkmind-fs-sandbox-'))
    cwd = join(root, 'novel')
    await mkdir(join(cwd, '卷纲'), { recursive: true })
  })

  afterEach(async () => {
    await rmWithRetry(root)
  })

  it('策略服务缺席时后端不声明约束（官方工具层要求有约束后端必须能取到策略服务）', () => {
    const { fs } = makeProvider(undefined)
    expect(fs.sandboxMode).toBeUndefined()
  })

  it('策略服务在位时后端声明约束（策略由写入口逐次执法）', () => {
    const { fs } = makeProvider(undefined, { sandboxPolicy: { resolve: () => ({}) } })
    expect(fs.sandboxMode).toBe('danger-full-access')
  })

  it('read-only：写入一律被沙箱拒绝，磁盘一字不动', async () => {
    const { onWrite, calls } = makeDirectWrite(cwd)
    const { fs, signal } = makeProvider(makeIdentity(cwd, { onWrite }), { sandboxPolicy: { resolve: () => ({}) } })
    const target = await fs.resolve('卷纲/新章.md', { cwd, signal })
    await expect(fs.writeText(target, '不应落盘', undefined, signal, {
      mode: 'read-only', workspaceRoot: cwd,
    } as never)).rejects.toThrow(/仅可查看/)
    // 直写车道根本没被调用（拒绝发生在沙箱闸门，早于 onWrite）
    expect(calls).toEqual([])
    await expect(stat(join(cwd, '卷纲', '新章.md'))).rejects.toThrow()
  })

  it('workspace-write：工作区内放行；工作区外由宿主围栏先拒（沙箱之外还有第二道边界）', async () => {
    const { onWrite, calls } = makeDirectWrite(cwd)
    const { fs, signal } = makeProvider(makeIdentity(cwd, { onWrite }), { sandboxPolicy: { resolve: () => ({}) } })
    const inside = await fs.resolve('卷纲/新章.md', { cwd, signal })
    await fs.writeText(inside, '允许', undefined, signal, { mode: 'workspace-write', workspaceRoot: cwd } as never)
    expect(calls).toHaveLength(1)

    // 工作区外的目标在 resolve 解析阶段就被工作空间围栏拒绝（比沙箱更早的一道边界）
    await expect(fs.resolve(join(root, '外部.md'), { cwd, signal })).rejects.toThrow(/工作空间/)
  })

  it('danger-full-access：不施加沙箱限制', async () => {
    const { onWrite, calls } = makeDirectWrite(cwd)
    const { fs, signal } = makeProvider(makeIdentity(cwd, { onWrite }), { sandboxPolicy: { resolve: () => ({}) } })
    const target = await fs.resolve('卷纲/新章.md', { cwd, signal })
    await fs.writeText(target, '允许', undefined, signal, { mode: 'danger-full-access', workspaceRoot: cwd } as never)
    expect(calls).toHaveLength(1)
  })

  it('editText 同样过沙箱闸门（只写一次就拒绝，不产生第二条落盘路径）', async () => {
    await writeFile(join(cwd, '卷纲', '既有.md'), '原文', 'utf-8')
    const { onWrite, calls } = makeDirectWrite(cwd)
    const { fs, signal } = makeProvider(makeIdentity(cwd, { onWrite }), { sandboxPolicy: { resolve: () => ({}) } })
    const target = await fs.resolve('卷纲/既有.md', { cwd, signal })
    await expect(fs.editText(target, { oldString: '原文', newString: '新文', replaceAll: false }, undefined, signal, {
      mode: 'read-only', workspaceRoot: cwd,
    } as never)).rejects.toThrow(/仅可查看/)
    expect(calls).toEqual([])
    await expect(readFile(join(cwd, '卷纲', '既有.md'), 'utf-8')).resolves.toBe('原文')
  })
})

describe('InkMindFileSystem.writeText（写执法与直写车道）', () => {
  let root: string
  let cwd: string

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'inkmind-fs-write-'))
    cwd = join(root, 'novel')
    await mkdir(join(cwd, '卷纲'), { recursive: true })
    await mkdir(join(cwd, C().dirNames.mainText), { recursive: true })
  })

  afterEach(async () => {
    await rmWithRetry(root)
  })

  it('新建与覆盖：onWrite 全参数、官方 outcome 形状（before/after/operation/version）', async () => {
    const { calls, onWrite } = makeDirectWrite(cwd)
    const { fs, signal } = makeProvider(makeIdentity(cwd, { onWrite }))

    const createTarget = await fs.resolve('卷纲/新章.md', { cwd, signal })
    const created = await fs.writeText(createTarget, '第一版', undefined, signal)
    expect(created.operation).toBe('create')
    expect(created.before).toBeNull()
    expect(created.after).toBe('第一版')
    expect(typeof created.version).toBe('string')
    expect(created.version).toBeTruthy()
    expect(calls).toEqual([{ relPath: '卷纲/新章.md', content: '第一版', agentId: 'novel-writer', taskId: 't1' }])

    const updateTarget = await fs.resolve('卷纲/新章.md', { cwd, signal })
    const updated = await fs.writeText(updateTarget, '第二版', undefined, signal)
    expect(updated.operation).toBe('update')
    expect(updated.before).toBe('第一版')
    expect(updated.after).toBe('第二版')
    await expect(readFile(join(cwd, '卷纲', '新章.md'), 'utf-8')).resolves.toBe('第二版')
  })

  it('覆盖已有大文件时 before 置空：上限按既有文件体积判（小内容盖大文件同样不读旧文）', async () => {
    await writeFile(join(cwd, '卷纲', '大文件.md'), '1234567890', 'utf-8')
    const { onWrite } = makeDirectWrite(cwd)
    const { fs, signal } = makeProvider(makeIdentity(cwd, { onWrite }), { diffBasisMaxBytes: 4 })
    const target = await fs.resolve('卷纲/大文件.md', { cwd, signal })
    // 新内容 'x' 只有 1 字节（远小于上限），仍须因旧文 10 字节超限而不读——旧实现只比新内容体积
    const outcome = await fs.writeText(target, 'x', undefined, signal)
    expect(outcome.operation).toBe('update')
    expect(outcome.before).toBeNull()
    await expect(readFile(join(cwd, '卷纲', '大文件.md'), 'utf-8')).resolves.toBe('x')
  })

  it('差分基线：二进制与非法 UTF-8 旧文不建基线，行尾归一后再交比较', async () => {
    const { onWrite } = makeDirectWrite(cwd)
    const { fs, signal } = makeProvider(makeIdentity(cwd, { onWrite }))

    await writeFile(join(cwd, '卷纲', '二进制.md'), Buffer.from([0x61, 0x00, 0x62]))
    const binary = await fs.resolve('卷纲/二进制.md', { cwd, signal })
    expect((await fs.writeText(binary, '文本', undefined, signal)).before).toBeNull()

    await writeFile(join(cwd, '卷纲', '坏编码.md'), Buffer.from([0xff, 0xfe, 0x61]))
    const invalid = await fs.resolve('卷纲/坏编码.md', { cwd, signal })
    expect((await fs.writeText(invalid, '文本', undefined, signal)).before).toBeNull()

    await writeFile(join(cwd, '卷纲', 'CRLF.md'), '甲\r\n乙\r\n', 'utf-8')
    const crlf = await fs.resolve('卷纲/CRLF.md', { cwd, signal })
    const outcome = await fs.writeText(crlf, '甲\n乙', undefined, signal)
    // 两侧同为 LF 归一口径：CRLF 旧文与 LF 新文不会在 diff 里逐行全差
    expect(outcome.before).toBe('甲\n乙\n')
    expect(outcome.after).toBe('甲\n乙')
  })

  it('剧本正文路径改道：writeText 拒绝整集覆盖并指向剧本事务', async () => {
    await mkdir(join(cwd, C().dirNames.screenplayBody), { recursive: true })
    const { fs, signal } = makeProvider(makeIdentity(cwd, { onWrite: makeDirectWrite(cwd).onWrite }))
    const target = await fs.resolve(`${C().dirNames.screenplayBody}/0001-夜雨.script`, { cwd, signal })
    const error = await rejection(fs.writeText(target, '△ x。', undefined, signal)) as FsError
    expect(error.code).toBe('FS_PERMISSION_DENIED')
    expect(error.message).toContain('剧本正文只接受剧本事务写入')
  })

  it('剧本选区改写：登记目标按 write 放行并按选区拼接，其它剧本仍改道', async () => {
    const scriptDir = join(cwd, C().dirNames.screenplayBody)
    await mkdir(scriptDir, { recursive: true })
    const relPath = `${C().dirNames.screenplayBody}/0001-夜雨.script`
    const otherPath = `${C().dirNames.screenplayBody}/0002-晴昼.script`
    await writeFile(join(cwd, ...relPath.split('/')), '〔集〕第1集 夜雨\n场1 内景 客栈 夜\n> 雨声。\n', 'utf-8')
    const { calls, onWrite } = makeDirectWrite(cwd)
    const { fs, signal } = makeProvider(makeIdentity(cwd, {
      onWrite,
      rewriteTargetPath: relPath,
      selection: { text: '> 雨声。', range: { startLine: 3, endLine: 3 } },
    }))
    const target = await fs.resolve(relPath, { cwd, signal })
    await fs.writeText(target, '> 雨打窗棂。', undefined, signal)
    expect(calls[0]?.content).toBe('〔集〕第1集 夜雨\n场1 内景 客栈 夜\n> 雨打窗棂。\n')
    const other = await fs.resolve(otherPath, { cwd, signal })
    const denied = await rejection(fs.writeText(other, '〔集〕第2集 晴昼', undefined, signal)) as FsError
    expect(denied.message).toContain('剧本正文只接受剧本事务写入')
    expect(calls).toHaveLength(1)
  })

  it('目标不是常规文件：按官方语义以 FS_NOT_REGULAR_FILE 拒绝，不进入直写车道', async () => {
    const { calls, onWrite } = makeDirectWrite(cwd)
    const { fs, signal } = makeProvider(makeIdentity(cwd, { onWrite }))
    const directory = await fs.resolve('卷纲', { cwd, signal })
    const error = await rejection(fs.writeText(directory, 'x', undefined, signal))
    expect(error).toBeInstanceOf(FsError)
    expect((error as FsError).code).toBe('FS_NOT_REGULAR_FILE')
    expect(calls).toEqual([])
  })

  it('直写车道未落盘（onWrite 仅记录）：after 回落写入内容、version 走兜底', async () => {
    const { onWrite } = makeDirectWrite(cwd, true)
    const { fs, signal } = makeProvider(makeIdentity(cwd, { onWrite }))
    const target = await fs.resolve('卷纲/只记录.md', { cwd, signal })
    const outcome = await fs.writeText(target, '内容', undefined, signal)
    expect(outcome.after).toBe('内容')
    expect(outcome.version).toBe('inkmind-write')
  })

  it('选区改写：模型输出按选区拼接回原文后交给直写车道；源文件不存在则抛错', async () => {
    await writeFile(join(cwd, '卷纲', '选区.md'), 'l1\nl2\nl3', 'utf-8')
    const { calls, onWrite } = makeDirectWrite(cwd)
    const { fs, signal } = makeProvider(makeIdentity(cwd, {
      onWrite,
      selection: { text: 'l2', range: { startLine: 2, endLine: 2 } },
    }))
    const target = await fs.resolve('卷纲/选区.md', { cwd, signal })
    await fs.writeText(target, '替换段', undefined, signal)
    expect(calls[0]?.content).toBe('l1\n替换段\nl3')

    const { fs: fs2, signal: signal2 } = makeProvider(makeIdentity(cwd, {
      onWrite: makeDirectWrite(cwd).onWrite,
      selection: { text: '不存在的选区' },
    }))
    const drifted = await fs2.resolve('卷纲/漂移.md', { cwd, signal: signal2 })
    const error = await rejection(fs2.writeText(drifted, 'x', undefined, signal2))
    expect((error as Error).message).toBe('源文件已不存在，无法可靠改写原选区')
  })

  it('浮窗目标锁定：其它文件拒绝（不落盘）、同一文件放行', async () => {
    const { calls, onWrite } = makeDirectWrite(cwd)
    const { fs, signal } = makeProvider(makeIdentity(cwd, { onWrite, allowedTargetPath: '卷纲/打开.md' }))
    const other = await fs.resolve('卷纲/其他.md', { cwd, signal })
    const denied = await rejection(fs.writeText(other, 'x', undefined, signal))
    expect((denied as FsError).message).toBe('该会话只能写入指定文件')
    expect(calls).toHaveLength(0)

    const allowed = await fs.resolve('卷纲/打开.md', { cwd, signal })
    await fs.writeText(allowed, 'x', undefined, signal)
    expect(calls).toHaveLength(1)
  })

  it('正文改道：普通会话拒绝（文案不泄漏未授权动词），.md 与改写会话例外放行', async () => {
    const { calls, onWrite } = makeDirectWrite(cwd)
    const { fs, signal } = makeProvider(makeIdentity(cwd, { onWrite }))
    const body = await fs.resolve(`${C().dirNames.mainText}/第1章.txt`, { cwd, signal })
    const denied = await rejection(fs.writeText(body, '　　段一。', undefined, signal))
    expect((denied as FsError).message).toContain('章节事务')
    for (const name of ['chapter_write', 'chapter_begin', 'chapter_append', 'chapter_commit', 'chapter_patch']) {
      expect((denied as FsError).message).not.toContain(name)
    }
    expect(calls).toHaveLength(0)

    const markdown = await fs.resolve(`${C().dirNames.mainText}/第1章.md`, { cwd, signal })
    await fs.writeText(markdown, 'x', undefined, signal)
    expect(calls).toHaveLength(1)

    // 改写会话：登记目标整体放行；选区上下文按拼接规则缝回原文
    await writeFile(join(cwd, C().dirNames.mainText, '第一章.txt'), '第一段。\n第二段。\n', 'utf-8')
    const rewriteCwd = cwd
    const { calls: rewriteCalls, onWrite: rewriteWrite } = makeDirectWrite(rewriteCwd)
    const { fs: fs2, signal: signal2 } = makeProvider(makeIdentity(cwd, {
      onWrite: rewriteWrite,
      rewriteTargetPath: `${C().dirNames.mainText}/第一章.txt`,
      selection: { text: '第二段。', range: { startLine: 2, endLine: 2 } },
    }))
    const rewriteTarget = await fs2.resolve(`${C().dirNames.mainText}/第一章.txt`, { cwd, signal: signal2 })
    await fs2.writeText(rewriteTarget, '【润色】第二段改。', undefined, signal2)
    expect(rewriteCalls[0]?.content).toBe('第一段。\n【润色】第二段改。\n')

    // 改写目标之外的正文仍改道
    const other = await fs2.resolve(`${C().dirNames.mainText}/第二章.txt`, { cwd, signal: signal2 })
    const otherDenied = await rejection(fs2.writeText(other, '整章内容', undefined, signal2))
    expect((otherDenied as FsError).message).toContain('章节事务')
    expect(rewriteCalls).toHaveLength(1)
  })

  it('正文改道：全局会话写 <小说目录>/正文 同样拒绝（按落盘归属坐标系判定）', async () => {
    const novelCwd = join(cwd, '书甲')
    await mkdir(join(novelCwd, C().dirNames.mainText), { recursive: true })
    const { calls, onWrite } = makeDirectWrite(novelCwd)
    const { fs, signal } = makeProvider(makeIdentity(cwd, {
      onWrite,
      scope: { novelId: C().globalAssistant.sessionId, sessionId: 's-global', taskId: 't1', hostSurface: 'list' },
    }))
    const body = await fs.resolve(`书甲/${C().dirNames.mainText}/第1章.txt`, { cwd, signal })
    const denied = await rejection(fs.writeText(body, '　　段一。', undefined, signal))
    expect((denied as FsError).message).toContain('章节事务')
    expect(calls).toHaveLength(0)
  })

  it('.inkmind 路径探测可 stat（宽进）；内容读取与写入按黑名单拒绝（严出）', async () => {
    const { fs, signal } = makeProvider(makeIdentity(cwd, { onWrite: makeDirectWrite(cwd).onWrite }))
    const target = await fs.resolve(`${INKMIND_DIR}/config.json`, { cwd, signal })
    for (const denied of [
      await rejection(fs.readText(target, signal)),
      await rejection(fs.streamText(target, signal)),
      await rejection(fs.readBytes(target, signal, 1024)),
      await rejection(fs.readByteRange(target, { offset: 0, length: 4 }, signal)),
    ]) {
      expect((denied as FsError).message).toContain(`${INKMIND_DIR} 配置目录不可读取`)
    }
    const writeDenied = await rejection(fs.writeText(target, 'x', undefined, signal))
    expect((writeDenied as FsError).message).toContain(`${INKMIND_DIR} 配置目录不可写入`)
    const violation = await writePermissionViolation(makeIdentity(cwd), { normalizedRel: '.inkmind./config.json' }, 'write')
    expect(violation?.message).toContain(`${INKMIND_DIR} 配置目录不可写入`)
  })

  it('StatusStore 锁定的文件拒绝写入', async () => {
    await mkdir(join(cwd, INKMIND_DIR), { recursive: true })
    await writeFile(join(cwd, INKMIND_DIR, C().paths.novelStatusFile), JSON.stringify({
      schemaVersion: 3,
      files: { '卷纲/锁定.md': { status: 'locked', updatedAt: new Date().toISOString() } },
    }), 'utf-8')
    const { calls, onWrite } = makeDirectWrite(cwd)
    const { fs, signal } = makeProvider(makeIdentity(cwd, { onWrite }))
    const target = await fs.resolve('卷纲/锁定.md', { cwd, signal })
    const denied = await rejection(fs.writeText(target, 'x', undefined, signal))
    expect((denied as FsError).message).toContain('该文件已锁定，请先解除锁定后再修改: 卷纲/锁定.md')
    expect(calls).toHaveLength(0)
  })

  it('越出文件域、只读会话与直写车道抛错：各自上抛（不静默成功）', async () => {
    const { fs, signal } = makeProvider(makeIdentity(cwd, { onWrite: makeDirectWrite(cwd).onWrite }))
    // grant 之外的越界路径在 resolve 阶段即拒（写侧从无 grant）
    const escaped = await rejection(fs.resolve('../外部.txt', { cwd, signal }))
    expect((escaped as FsError).message).toContain('外部文件需由用户选择后授权访问')

    const { fs: readonly, signal: readonlySignal } = makeProvider(makeIdentity(cwd))
    const readonlyTarget = await readonly.resolve('卷纲/只读.md', { cwd, signal: readonlySignal })
    const denied = await rejection(readonly.writeText(readonlyTarget, 'x', undefined, readonlySignal))
    expect((denied as FsError).message).toBe('当前会话为只读会话，无权写入文件')

    const { fs: failing, signal: failingSignal } = makeProvider(makeIdentity(cwd, {
      onWrite: async () => { throw new Error('直写失败') },
    }))
    const failTarget = await failing.resolve('卷纲/失败.md', { cwd, signal: failingSignal })
    const writeError = await rejection(failing.writeText(failTarget, 'x', undefined, failingSignal))
    expect((writeError as Error).message).toBe('直写失败')
  })
})

// ---------------------------------------------------------------------------
// editText：官方字面替换语义 + 同一写执法
// ---------------------------------------------------------------------------

describe('InkMindFileSystem.editText（字面替换与写执法）', () => {
  let root: string
  let cwd: string

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'inkmind-fs-edit-'))
    cwd = join(root, 'novel')
    await mkdir(join(cwd, '卷纲'), { recursive: true })
    await mkdir(join(cwd, C().dirNames.mainText), { recursive: true })
  })

  afterEach(async () => {
    await rmWithRetry(root)
  })

  it('唯一匹配替换经直写车道落盘：before/after 为 LF 归一文本、写回保持行尾风格', async () => {
    await writeFile(join(cwd, '卷纲', '角色.md'), '甲\r\n乙\r\n丙\r\n', 'utf-8')
    const { calls, onWrite } = makeDirectWrite(cwd)
    const { fs, signal } = makeProvider(makeIdentity(cwd, { onWrite }))
    const target = await fs.resolve('卷纲/角色.md', { cwd, signal })
    const outcome = await fs.editText(target, { oldString: '乙', newString: '乙改', replaceAll: false }, undefined, signal)
    expect(outcome.before).toBe('甲\n乙\n丙\n')
    expect(outcome.after).toBe('甲\n乙改\n丙\n')
    expect(typeof outcome.version).toBe('string')
    // 行尾风格保持：CRLF 文件编辑后仍为 CRLF
    expect(calls[0]?.content).toBe('甲\r\n乙改\r\n丙\r\n')
    await expect(readFile(join(cwd, '卷纲', '角色.md'), 'utf-8')).resolves.toBe('甲\r\n乙改\r\n丙\r\n')
  })

  it('replace_all 替换全部匹配；多匹配未开启时报歧义错误', async () => {
    await writeFile(join(cwd, '卷纲', '重复.md'), '同一句\n同一句\n', 'utf-8')
    const { onWrite } = makeDirectWrite(cwd)
    const { fs, signal } = makeProvider(makeIdentity(cwd, { onWrite }))
    const target = await fs.resolve('卷纲/重复.md', { cwd, signal })
    const ambiguous = await rejection(fs.editText(target, { oldString: '同一句', newString: '改写', replaceAll: false }, undefined, signal))
    expect((ambiguous as FsError).message).toContain('matched 2 times')

    const outcome = await fs.editText(target, { oldString: '同一句', newString: '改写', replaceAll: true }, undefined, signal)
    expect(outcome.after).toBe('改写\n改写\n')
  })

  it('无匹配与空 oldString 按官方错误码拒绝；文件缺失按不存在拒绝', async () => {
    await writeFile(join(cwd, '卷纲', '文本.md'), '内容', 'utf-8')
    const { onWrite } = makeDirectWrite(cwd)
    const { fs, signal } = makeProvider(makeIdentity(cwd, { onWrite }))
    const target = await fs.resolve('卷纲/文本.md', { cwd, signal })
    const notFound = await rejection(fs.editText(target, { oldString: '不存在', newString: 'x', replaceAll: false }, undefined, signal))
    expect((notFound as FsError).message).toContain('was not found')
    const empty = await rejection(fs.editText(target, { oldString: '', newString: 'x', replaceAll: false }, undefined, signal))
    expect((empty as FsError).message).toContain('non-empty')

    const gone = await fs.resolve('卷纲/已删.md', { cwd, signal })
    const missing = await rejection(fs.editText(gone, { oldString: 'a', newString: 'b', replaceAll: false }, undefined, signal))
    expect((missing as FsError).message).toContain('not found')
    expect((missing as FsError).code).toBe('FS_NOT_FOUND')
  })

  it('二进制与非法 UTF-8 按 FS_NOT_TEXT 拒绝，磁盘一字不动', async () => {
    const { calls, onWrite } = makeDirectWrite(cwd)
    const { fs, signal } = makeProvider(makeIdentity(cwd, { onWrite }))

    const binaryPath = join(cwd, '卷纲', '图片.md')
    await writeFile(binaryPath, Buffer.from([0x61, 0x00, 0x62]))
    const binary = await fs.resolve('卷纲/图片.md', { cwd, signal })
    const binaryDenied = await rejection(fs.editText(binary, { oldString: 'a', newString: 'x', replaceAll: false }, undefined, signal))
    expect((binaryDenied as FsError).code).toBe('FS_NOT_TEXT')
    expect((binaryDenied as FsError).message).toContain('binary file')
    await expect(readFile(binaryPath)).resolves.toEqual(Buffer.from([0x61, 0x00, 0x62]))

    const invalidPath = join(cwd, '卷纲', '坏编码.md')
    await writeFile(invalidPath, Buffer.from([0xff, 0xfe, 0x61]))
    const invalid = await fs.resolve('卷纲/坏编码.md', { cwd, signal })
    const invalidDenied = await rejection(fs.editText(invalid, { oldString: 'a', newString: 'x', replaceAll: false }, undefined, signal))
    expect((invalidDenied as FsError).code).toBe('FS_NOT_TEXT')
    expect((invalidDenied as FsError).message).toContain('not valid UTF-8')
    expect(calls).toEqual([])
  })

  it('目录目标按 FS_NOT_REGULAR_FILE 拒绝', async () => {
    await mkdir(join(cwd, '卷纲', '目录.md'), { recursive: true })
    const { onWrite } = makeDirectWrite(cwd)
    const { fs, signal } = makeProvider(makeIdentity(cwd, { onWrite }))
    const directory = await fs.resolve('卷纲/目录.md', { cwd, signal })
    const denied = await rejection(fs.editText(directory, { oldString: 'a', newString: 'b', replaceAll: false }, undefined, signal))
    expect((denied as FsError).code).toBe('FS_NOT_REGULAR_FILE')
  })

  it('读取阶段中止：按 FS_ABORTED 拒绝（stat 已通过，readFile 收到中止信号）', async () => {
    await writeFile(join(cwd, '卷纲', '中止.md'), '内容', 'utf-8')
    const { onWrite } = makeDirectWrite(cwd)
    const { fs, signal } = makeProvider(makeIdentity(cwd, { onWrite }))
    const target = await fs.resolve('卷纲/中止.md', { cwd, signal })
    vi.spyOn(fs, 'stat').mockResolvedValue({ version: 'v', type: 'file', size: 6 } as never)
    const aborted = new AbortController()
    aborted.abort()
    const denied = await rejection(fs.editText(target, { oldString: '内容', newString: '改', replaceAll: false }, undefined, aborted.signal))
    expect((denied as FsError).code).toBe('FS_ABORTED')
  })

  it('stat 之后读取遇到非中止 IO 故障：原样上抛（不伪装成陈旧版本）', async () => {
    await mkdir(join(cwd, '卷纲', '坏读.md'), { recursive: true })
    const { onWrite } = makeDirectWrite(cwd)
    const { fs, signal } = makeProvider(makeIdentity(cwd, { onWrite }))
    const target = await fs.resolve('卷纲/坏读.md', { cwd, signal })
    vi.spyOn(fs, 'stat').mockResolvedValue({ version: 'v', type: 'file', size: 1 } as never)
    const denied = await rejection(fs.editText(target, { oldString: 'a', newString: 'b', replaceAll: false }, undefined, signal))
    expect(['EISDIR', 'EPERM']).toContain((denied as NodeJS.ErrnoException).code)
  })

  it('写执法同源：正文改道、越界与只读会话各自拒绝', async () => {
    const { onWrite } = makeDirectWrite(cwd)
    const { fs, signal } = makeProvider(makeIdentity(cwd, { onWrite }))
    const body = await fs.resolve(`${C().dirNames.mainText}/第1章.txt`, { cwd, signal })
    const bodyDenied = await rejection(fs.editText(body, { oldString: 'a', newString: 'b', replaceAll: false }, undefined, signal))
    expect((bodyDenied as FsError).message).toContain('章节事务')

    const readonly = makeProvider(makeIdentity(cwd))
    const readonlyTarget = await readonly.fs.resolve('卷纲/文本2.md', { cwd, signal: readonly.signal })
    const denied = await rejection(readonly.fs.editText(readonlyTarget, { oldString: 'a', newString: 'b', replaceAll: false }, undefined, readonly.signal))
    expect((denied as FsError).message).toBe('当前会话为只读会话，无权写入文件')
  })

  it('无调用身份（系统调用）：委派本机后端执行官方编辑语义', async () => {
    await writeFile(join(cwd, '卷纲', '系统.md'), 'before', 'utf-8')
    const { fs } = makeProvider(undefined)
    const target = await fs.resolve(join(cwd, '卷纲', '系统.md'))
    const outcome = await fs.editText(target, { oldString: 'before', newString: 'after', replaceAll: false })
    expect(outcome.after).toBe('after')
    await expect(readFile(join(cwd, '卷纲', '系统.md'), 'utf-8')).resolves.toBe('after')
  })
})

// ---------------------------------------------------------------------------
// patchText / 未支持变更操作的 fail-closed（不得绕过写执法落到本机后端）
// ---------------------------------------------------------------------------

describe('InkMindFileSystem.patchText 与未支持变更操作', () => {
  let root: string
  let cwd: string

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'inkmind-fs-patch-'))
    cwd = join(root, 'novel')
    await mkdir(join(cwd, '卷纲'), { recursive: true })
  })

  afterEach(async () => {
    await rmWithRetry(root)
  })

  const hunk = (oldLine: string, newLine: string) => ({
    lineNumber: 1,
    oldLines: [oldLine],
    newLines: [newLine],
    isEndOfFile: false,
  })

  it('补丁经官方纯文本算法求值后走直写车道：before/after 为 LF 归一文本，写回保持行尾风格', async () => {
    await writeFile(join(cwd, '卷纲', '角色.md'), '甲\r\n乙\r\n', 'utf-8')
    const { calls, onWrite } = makeDirectWrite(cwd)
    const { fs, signal } = makeProvider(makeIdentity(cwd, { onWrite }))
    const target = await fs.resolve('卷纲/角色.md', { cwd, signal })
    const outcome = await fs.patchText(target, [hunk('乙', '乙改')], undefined, signal)
    expect(outcome.before).toBe('甲\n乙\n')
    expect(outcome.after).toBe('甲\n乙改\n')
    expect(calls[0]?.content).toBe('甲\r\n乙改\r\n')
    await expect(readFile(join(cwd, '卷纲', '角色.md'), 'utf-8')).resolves.toBe('甲\r\n乙改\r\n')
  })

  it('写后 stat 缺失时 version 走兜底形状', async () => {
    await writeFile(join(cwd, '卷纲', '兜底.md'), 'a\n', 'utf-8')
    const { onWrite } = makeDirectWrite(cwd)
    const { fs, signal } = makeProvider(makeIdentity(cwd, { onWrite }))
    const target = await fs.resolve('卷纲/兜底.md', { cwd, signal })
    // 第一次 stat 裁决文件存在，写后第二次 stat 模拟目标已消失（并发删除窗口）
    vi.spyOn(fs, 'stat')
      .mockResolvedValueOnce({ version: 'v', type: 'file', size: 2 } as never)
      .mockResolvedValueOnce(undefined as never)
    const outcome = await fs.patchText(target, [hunk('a', 'b')], undefined, signal)
    expect(outcome.version).toBe('inkmind-patch')
  })

  it('补丁不匹配按 FS_PATCH_MISMATCH 拒绝，磁盘不变', async () => {
    await writeFile(join(cwd, '卷纲', '不匹配.md'), '原文\n', 'utf-8')
    const { calls, onWrite } = makeDirectWrite(cwd)
    const { fs, signal } = makeProvider(makeIdentity(cwd, { onWrite }))
    const target = await fs.resolve('卷纲/不匹配.md', { cwd, signal })
    const denied = await rejection(fs.patchText(target, [hunk('不存在', 'x')], undefined, signal))
    expect((denied as FsError).code).toBe('FS_PATCH_MISMATCH')
    expect(calls).toEqual([])
  })

  it('缺失文件与目录目标按官方错误码拒绝', async () => {
    await mkdir(join(cwd, '卷纲', '目录.md'), { recursive: true })
    const { onWrite } = makeDirectWrite(cwd)
    const { fs, signal } = makeProvider(makeIdentity(cwd, { onWrite }))
    const gone = await fs.resolve('卷纲/已删.md', { cwd, signal })
    const missing = await rejection(fs.patchText(gone, [hunk('a', 'b')], undefined, signal))
    expect((missing as FsError).code).toBe('FS_NOT_FOUND')
    const directory = await fs.resolve('卷纲/目录.md', { cwd, signal })
    const notFile = await rejection(fs.patchText(directory, [hunk('a', 'b')], undefined, signal))
    expect((notFile as FsError).code).toBe('FS_NOT_REGULAR_FILE')
  })

  it('二进制与非法 UTF-8 按 FS_NOT_TEXT 拒绝', async () => {
    const { onWrite } = makeDirectWrite(cwd)
    const { fs, signal } = makeProvider(makeIdentity(cwd, { onWrite }))
    await writeFile(join(cwd, '卷纲', '图片.md'), Buffer.from([0x61, 0x00, 0x62]))
    const binary = await fs.resolve('卷纲/图片.md', { cwd, signal })
    expect(((await rejection(fs.patchText(binary, [hunk('a', 'b')], undefined, signal))) as FsError).code).toBe('FS_NOT_TEXT')
    await writeFile(join(cwd, '卷纲', '坏编码.md'), Buffer.from([0xff, 0xfe, 0x61]))
    const invalid = await fs.resolve('卷纲/坏编码.md', { cwd, signal })
    const denied = await rejection(fs.patchText(invalid, [hunk('a', 'b')], undefined, signal))
    expect((denied as FsError).code).toBe('FS_NOT_TEXT')
  })

  it('读取阶段中止按 FS_ABORTED 拒绝；非中止 IO 故障原样上抛', async () => {
    await writeFile(join(cwd, '卷纲', '中止.md'), '内容', 'utf-8')
    await mkdir(join(cwd, '卷纲', '坏读.md'), { recursive: true })
    const { onWrite } = makeDirectWrite(cwd)
    const { fs, signal } = makeProvider(makeIdentity(cwd, { onWrite }))
    const target = await fs.resolve('卷纲/中止.md', { cwd, signal })
    vi.spyOn(fs, 'stat').mockResolvedValue({ version: 'v', type: 'file', size: 6 } as never)
    const aborted = new AbortController()
    aborted.abort()
    const abortedDenied = await rejection(fs.patchText(target, [hunk('内容', '改')], undefined, aborted.signal))
    expect((abortedDenied as FsError).code).toBe('FS_ABORTED')

    const badRead = await fs.resolve('卷纲/坏读.md', { cwd, signal })
    const ioDenied = await rejection(fs.patchText(badRead, [hunk('a', 'b')], undefined, signal))
    expect(['EISDIR', 'EPERM']).toContain((ioDenied as NodeJS.ErrnoException).code)
  })

  it('无调用身份（系统调用）：委派本机后端执行官方补丁语义', async () => {
    await writeFile(join(cwd, '卷纲', '系统.md'), 'before\n', 'utf-8')
    const { fs } = makeProvider(undefined)
    const target = await fs.resolve(join(cwd, '卷纲', '系统.md'))
    await fs.patchText(target, [hunk('before', 'after')])
    await expect(readFile(join(cwd, '卷纲', '系统.md'), 'utf-8')).resolves.toBe('after\n')
  })

  it('代理会话内 writeBytes / deleteFile / moveFile 一律 fail-closed，不落盘', async () => {
    await writeFile(join(cwd, '卷纲', '目标.txt'), 'keep', 'utf-8')
    const { onWrite } = makeDirectWrite(cwd)
    const { fs, signal } = makeProvider(makeIdentity(cwd, { onWrite }))
    const target = await fs.resolve('卷纲/目标.txt', { cwd, signal })
    const destination = await fs.resolve('卷纲/移动后.txt', { cwd, signal })

    const writeDenied = await rejection(fs.writeBytes(target, new Uint8Array([1, 2, 3]), undefined, signal))
    expect((writeDenied as FsError).code).toBe('FS_PERMISSION_DENIED')
    const deleteDenied = await rejection(fs.deleteFile(target, undefined, signal))
    expect((deleteDenied as FsError).code).toBe('FS_PERMISSION_DENIED')
    const moveDenied = await rejection(fs.moveFile(target, destination, {}, signal))
    expect((moveDenied as FsError).code).toBe('FS_PERMISSION_DENIED')
    await expect(readFile(join(cwd, '卷纲', '目标.txt'), 'utf-8')).resolves.toBe('keep')
    await expect(stat(join(cwd, '卷纲', '移动后.txt'))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('无调用身份：writeBytes / deleteFile / moveFile 照常委派本机后端', async () => {
    const { fs } = makeProvider(undefined)
    const target = await fs.resolve(join(cwd, '卷纲', '系统.txt'))
    await fs.writeBytes(target, new Uint8Array([1, 2, 3]))
    await expect(readFile(join(cwd, '卷纲', '系统.txt'))).resolves.toEqual(Buffer.from([1, 2, 3]))

    const destination = await fs.resolve(join(cwd, '卷纲', '系统-移动.txt'))
    await fs.moveFile(target, destination, {})
    await expect(readFile(join(cwd, '卷纲', '系统-移动.txt'))).resolves.toEqual(Buffer.from([1, 2, 3]))
    await fs.deleteFile(destination)
    await expect(stat(join(cwd, '卷纲', '系统-移动.txt'))).rejects.toMatchObject({ code: 'ENOENT' })
  })
})

// ---------------------------------------------------------------------------
// 调用上下文桥：目标关联兜底
// ---------------------------------------------------------------------------

describe('调用上下文桥（fs/write-intent 目标关联兜底）', () => {
  let root: string
  let cwd: string

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'inkmind-fs-bridge-'))
    cwd = join(root, 'novel')
    await mkdir(join(cwd, '卷纲'), { recursive: true })
  })

  afterEach(async () => {
    await rmWithRetry(root)
  })

  it('signal 未登记时经 fs/write-intent 关联 actor 身份，写执法仍生效', async () => {    const ctx = new Context()
    const fs = new InkMindFileSystem(ctx, { diffBasisMaxBytes: 10 * 1024 * 1024 })
    const identity = makeIdentity(cwd, { onWrite: makeDirectWrite(cwd).onWrite })
    const agent = {} as Agent
    setAgentIdentity(agent, identity)

    // 无 signal：resolve 走系统分支（无 meta），随后 intent waterfall 把 target 与身份关联
    const target = await fs.resolve('卷纲/桥.md', { cwd })
    const intent = await ctx.waterfall('fs/write-intent', target, { agent }, () => undefined)
    expect(intent).toBeUndefined()

    const outcome = await fs.writeText(target, '桥内容')
    expect(outcome.after).toBe('桥内容')
    await expect(readFile(join(cwd, '卷纲', '桥.md'), 'utf-8')).resolves.toBe('桥内容')

    // 身份未注册的 actor 不产生关联：仍按系统调用委派（此处以 .inkmind 黑名单在系统分支不生效为证）
    const stranger = await fs.resolve('.inkmind/笔记.md', { cwd })
    await ctx.waterfall('fs/write-intent', stranger, { agent: {} as Agent }, () => undefined)
    await expect(fs.writeText(stranger, 'x')).resolves.toBeTruthy()
  })

  it('fs/edit-intent 关联目标身份：无 signal 的字面编辑仍走直写车道', async () => {
    await writeFile(join(cwd, '卷纲', '桥编.md'), '前后', 'utf-8')
    const ctx = new Context()
    const fs = new InkMindFileSystem(ctx, { diffBasisMaxBytes: 10 * 1024 * 1024 })
    const writes = makeDirectWrite(cwd)
    const identity = makeIdentity(cwd, { onWrite: writes.onWrite })
    const agent = {} as Agent
    setAgentIdentity(agent, identity)

    const target = await fs.resolve('卷纲/桥编.md', { cwd })
    const intent = await ctx.waterfall('fs/edit-intent', target, { agent }, () => undefined)
    expect(intent).toBeUndefined()
    const outcome = await fs.editText(target, { oldString: '后', newString: '末', replaceAll: false })
    expect(outcome.after).toBe('前末')
    expect(writes.calls[0]?.content).toBe('前末')
  })

  it('写围栏遇到非法相对形态（NTFS 备用数据流形态）：原样上抛，不伪装成围栏拒绝', async () => {
    const ctx = new Context()
    const fs = new InkMindFileSystem(ctx, { diffBasisMaxBytes: 10 * 1024 * 1024 })
    const identity = makeIdentity(cwd, { onWrite: makeDirectWrite(cwd).onWrite })
    const signal = new AbortController().signal
    rememberCallIdentity(signal, identity)
    // 目标来自系统分支（displayPath 绝对）；写侧现算相对后命中路径形态校验（围栏之内但非法）
    const target = await fs.resolve(join(cwd, '卷纲', 'bad:stream.md'), { cwd })
    const error = await rejection(fs.writeText(target, 'x', undefined, signal))
    expect((error as Error).message).toContain('路径无效')
  })
})

// ---------------------------------------------------------------------------
// fs-access：守卫与容错
// ---------------------------------------------------------------------------

describe('fs-access 守卫与容错', () => {
  let workspaceRoot: string
  let agentDir: string
  let skillDir: string
  const referenceRel = `${INKMIND_DIR}/skills/de-ai-flavor/references/AI特征词库.md`

  beforeEach(async () => {
    workspaceRoot = await mkdtemp(join(tmpdir(), 'inkmind-fsaccess-'))
    agentDir = join(workspaceRoot, INKMIND_DIR)
    mockWorkspaceRoot.current = workspaceRoot
    await mkdir(agentDir, { recursive: true })
    await seedWorkspaceDefaults(workspaceRoot, agentDir)
    skillDir = join(agentDir, 'skills', 'de-ai-flavor')
  })

  afterEach(async () => {
    await rmWithRetry(workspaceRoot)
  })

  it('locateBoundSkillResource 入参守卫：含 \\0、非字符串与空白路径都不按技能资源放行', async () => {
    const identity = makeIdentity(workspaceRoot)
    await expect(locateBoundSkillResource(identity, '.inkmind/skills/de-ai-flavor/\0SKILL.md')).resolves.toBeNull()
    await expect(locateBoundSkillResource(identity, 5 as never)).resolves.toBeNull()
    await expect(locateBoundSkillResource(identity, '   ')).resolves.toBeNull()
    // 技能根之外直接返回（零额外 IO 的早筛分支）
    await expect(locateBoundSkillResource(identity, '卷纲/随便.md')).resolves.toBeNull()
  })

  it('绝对路径拼写与技能根不一致（8.3 短名/大小写）：realpath 归一后仍按绑定技能资源放行', async () => {
    // 模型从 resourceBase 拿到的绝对路径与 cwd 可能是同一目录的两种拼写（Windows 8.3 短名、
    // 卷大小写差异）。纯词法比较会把合法资源误判成工作空间外——realpath 归一是唯一可靠口径。
    const canonicalRoot = join(tmpdir(), 'inkmind-canonical-skills')
    const canonicalTarget = join(canonicalRoot, 'de-ai-flavor', 'references', 'AI特征词库.md')
    const realTarget = join(skillDir, 'references', 'AI特征词库.md')
    mockFs.realpathSync.mockImplementation((target: string) => {
      if (String(target) === canonicalTarget) return realTarget
      return fsActual.realpathSync(target)
    })
    await expect(locateBoundSkillResource(makeIdentity(workspaceRoot), canonicalTarget)).resolves.toBe(realTarget)
  })

  it('绑定清单内技能目录缺失时跳过该技能（其余绑定技能仍可读）', async () => {
    const bindingsPath = join(agentDir, 'agents', 'skill-bindings.json')
    const raw = JSON.parse(await readFile(bindingsPath, 'utf-8')) as { bindings: Record<string, string[]> }
    raw.bindings['novel-writer'] = ['ghost-skill', ...(raw.bindings['novel-writer'] ?? [])]
    await writeFile(bindingsPath, JSON.stringify(raw), 'utf-8')
    const resolved = await locateBoundSkillResource(makeIdentity(workspaceRoot), referenceRel)
    expect(resolved).not.toBeNull()
    expect(String(resolved)).toContain('de-ai-flavor')
  })

  it('技能目录 realpath 故障时跳过该技能（资源回落配置目录黑名单而非崩溃）', async () => {
    mockFs.realpathSync.mockImplementation((target: string) => {
      if (String(target) === skillDir) throw Object.assign(new Error('桩故障'), { code: 'EACCES' })
      return fsActual.realpathSync(target)
    })
    await expect(locateBoundSkillResource(makeIdentity(workspaceRoot), referenceRel)).resolves.toBeNull()
  })

  it('isConfigPath 平台口径：win32 折叠尾点/空格与大小写，linux 不折叠', () => {
    expect(isConfigPath('.inkmind/config.json')).toBe(true)
    expect(isConfigPath('.InkMind/config.json')).toBe(true)
    expect(isConfigPath('.inkmind./config.json')).toBe(true)
    expect(isConfigPath('卷纲/.inkmind')).toBe(true)

    Object.defineProperty(process, 'platform', { value: 'linux' })
    expect(isConfigPath('.inkmind./notes.md')).toBe(false)
  })
})
