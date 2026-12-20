/**
 * 集成测试：读过的既有文件可写（观察台账全链）——真 dsh 栈 + 脚本化 mock 模型。
 *
 * 背景（用户报障）：模型 read 了工作空间里既有的资料文件再 write 同一路径，被
 * 「文件在本轮任务开始后已被改动」反复拒绝。根因是写入基线只登记了「任务开始时
 * 已知的目标」（编辑器当前打开的文件 / 批量目标），其余文件一律按「必须仍不存在」
 * 裁决——而模型对既有文件的读，从未被记成基线。
 *
 * 本组用脚本化 mock 模型（tests/helpers/mock-model.ts）走完整条链：
 * 官方 read 工具 → InkMindFileSystem 提供方 → identity.onRead → 会话观察台账 →
 * 官方 write 工具 → 直写车道 → writeAgentFile（内容 CAS）→ 版本仓库 → 磁盘。
 * 链路上除「模型说了什么」外全是生产代码，故断言即产品契约。
 *
 * 三条断言：
 * ① 读过的既有文件（非编辑器打开的文件、非批量目标）能写进去，落盘内容正确，
 *    并留 ai 版本节点 + 文件变更事件（版本历史即回滚安全网）；
 * ② 从未读过的既有文件按官方 FS_NOT_OBSERVED 口径被拒（磁盘一字不动）；
 * ③ 自动审批对会话工作空间内的正文写入直接放行，全程不弹审批卡。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { rmWithRetry } from '../helpers/cleanup'
import { createScriptedModelServer, mockModelTarget, seedTestModel, type ScriptedModelServer } from '../helpers/model-preflight'
import { mockToolResults, type MockModelScript } from '../helpers/mock-model'
import { C } from '../../src/shared/app-config.js'
import type { WindowManager } from '../../src/main/window-manager.js'
import { readBundledToolBindings } from '../../src/main/fs/builtin-defaults.js'
import { readFactoryAgentPresets } from '../../src/main/agent/agent-presets.js'
import { serializeAgentPresets } from '../../src/main/fs/agent-presets-format.js'
import { resetApprovalHostForTests } from '../../src/main/agent/approval-host.js'

const IPC_CHANNELS = C().ipcChannels

// ── Electron IPC 捕获 ──
const handlers = vi.hoisted(() => new Map<string, (...args: unknown[]) => unknown>())
const { fakeUserData } = vi.hoisted(() => ({ fakeUserData: { path: '' } }))
vi.mock('electron', () => ({
  ipcMain: { handle: vi.fn((channel: string, fn: (...args: unknown[]) => unknown) => handlers.set(channel, fn)) },
  app: { getPath: vi.fn(() => fakeUserData.path) },
  safeStorage: {
    isEncryptionAvailable: vi.fn(() => true),
    encryptString: vi.fn((value: string) => Buffer.from(value, 'utf-8')),
    decryptString: vi.fn((buffer: Buffer) => buffer.toString('utf-8')),
  },
}))

const mockRoot = vi.hoisted(() => ({ current: '' }))
vi.mock('../../src/main/fs/workspace-init', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/fs/workspace-init')>()
  return { ...actual, getWorkspaceRoot: vi.fn(async () => mockRoot.current || null) }
})

interface SentPayload {
  taskId?: string
  filePath?: string
  [key: string]: unknown
}
const sent: Array<{ channel: string; payload: SentPayload }> = []
const webContents = { send: (channel: string, payload: unknown) => sent.push({ channel, payload: payload as SentPayload }) }
const getWebContents = () => webContents
const ev = { sender: webContents }

const TARGET = '资料库/参考资料/题材.md'
const ORIGINAL = '原始素材：明朝背景下的市井百业。'
const SUFFIX = '改写稿：明朝市井的烟火与人心。'
const CHAPTER_TARGET = '正文/0001-开端.txt'

let mockServer: ScriptedModelServer | null = null
let root = ''
let novelDir = ''
let appConfigDir = ''
let mockWindowManager: WindowManager

const factoryBindings = await readBundledToolBindings()
const factoryPresets = await readFactoryAgentPresets()

/** 官方 read 工具的回执是带行号与脚注的信封（`<path>/<type>/<content>`）：取出正文原文 */
function readContentOf(envelope: string): string {
  const body = /<content>\n([\s\S]*?)\n<\/content>/.exec(envelope)?.[1] ?? ''
  return body
    .split('\n')
    .filter(line => /^\d+: /.test(line))
    .map(line => line.replace(/^\d+: /, ''))
    .join('\n')
}

/** 脚本模型：先 read 再 write（把读到的原文加上固定后缀写回同一路径） */
function makeScript(options: { skipRead?: boolean } = {}): MockModelScript {
  return request => {
    const results = mockToolResults(request.messages)
    const readDone = options.skipRead === true || results.some(r => r.name === 'read')
    const writeDone = results.some(r => r.name === 'write')
    if (!readDone) return { toolCall: { name: 'read', args: { file_path: TARGET } } }
    if (!writeDone) {
      const seen = readContentOf(results.find(r => r.name === 'read')?.content ?? '')
      return { toolCall: { name: 'write', args: { file_path: TARGET, content: `${seen}\n${SUFFIX}` } } }
    }
    return { text: '已改写并写回。' }
  }
}

/** 脚本模型：在工作空间内整章写入一次后收尾。 */
function makeChapterWriteScript(): MockModelScript {
  return request => {
    const written = mockToolResults(request.messages).some(result => result.name === 'chapter_write')
    if (!written) return { toolCall: { name: 'chapter_write', args: { file_path: CHAPTER_TARGET, content: '开端\n第一段。' } } }
    return { text: '已写入第一章。' }
  }
}

beforeEach(async () => {
  resetApprovalHostForTests()
  sent.length = 0
  root = await mkdtemp(join(tmpdir(), 'inkmind-read-write-'))
  appConfigDir = await mkdtemp(join(tmpdir(), 'inkmind-read-write-ud-'))
  mockRoot.current = root
  fakeUserData.path = appConfigDir
  novelDir = join(root, '测试小说')
  const agentDir = join(root, '.inkmind')
  await mkdir(join(novelDir, '资料库', '参考资料'), { recursive: true })
  await mkdir(join(novelDir, '正文'), { recursive: true })
  // 小说目录自带 .inkmind（生产如此：版本仓库落在 <小说>/.inkmind/history）。
  // 这不只是版本仓库的落点——AGENTS.md 指令插件按 projectRootMarkers 从 cwd 向上找项目根，
  // 该探测经官方 fs 的 resolve 走宿主围栏：小说目录内有标记即落在围栏内，探测终止；
  // 没有标记则会向上逃到工作空间根（小说目录之外）→ 围栏判越界 → 整轮 pre-step 报错。
  await mkdir(join(novelDir, '.inkmind'), { recursive: true })
  await mkdir(join(agentDir, 'agents'), { recursive: true })
  await writeFile(join(novelDir, '资料库', '参考资料', '题材.md'), ORIGINAL, 'utf-8')
  await writeFile(join(agentDir, 'agents', 'tool-bindings.json'), JSON.stringify({
    // 工具面：writer 只有 read、write 与章节整写（其余工具一律不绑定，确保链路最短且可判读）
    bindings: { ...factoryBindings, 'novel-writer': ['read', 'write', 'chapter_write'] },
  }), 'utf-8')
  await writeFile(join(agentDir, 'agent-presets.yml'), serializeAgentPresets({ base: '你是小说写作助手。', agents: factoryPresets.agents }), 'utf-8')

  mockWindowManager = {
    getNovelIdByWebContents: vi.fn(() => '测试小说'),
    getNovelCwdByEvent: vi.fn(() => novelDir),
    getNovelCwd: vi.fn(() => novelDir),
    getWebContents: vi.fn(getWebContents),
    onNovelWindowClosed: vi.fn(),
  } as unknown as WindowManager
  const agentMod = await import('../../src/main/ipc/agent.js')
  agentMod.registerAgentIpc(mockWindowManager)
}, 120_000)

afterEach(async () => {
  resetApprovalHostForTests()
  await mockServer?.close()
  mockServer = null
  if (appConfigDir) await rmWithRetry(appConfigDir)
  if (root) await rmWithRetry(root)
})

/** 起脚本模型并播种（provider 指向本机脚本服务器：模型说什么由脚本决定，其余全是生产代码） */
async function startScriptedModel(script: MockModelScript): Promise<void> {
  mockServer = await createScriptedModelServer(script)
  const agentDir = join(root, '.inkmind')
  await seedTestModel(agentDir, mockModelTarget(mockServer.url), plain => Buffer.from(plain, 'utf-8').toString('base64'), { agentIds: ['novel-writer'] })
}

/** 等待指定任务的 DONE/ERROR 终态 */
function waitDone(taskId: string, timeoutMs = 60_000): Promise<void> {
  const { promise, resolve, reject } = Promise.withResolvers<void>()
  const deadline = Date.now() + timeoutMs
  const check = () => {
    if (sent.some(s => (s.channel === IPC_CHANNELS.AGENT_DONE || s.channel === IPC_CHANNELS.AGENT_ERROR) && s.payload.taskId === taskId)) resolve()
    else if (Date.now() > deadline) reject(new Error(`等待任务 ${taskId} 终态超时；已收到通道: ${sent.map(s => s.channel).join(', ') || '（无）'}`))
    else setTimeout(check, 20)
  }
  check()
  return promise
}

describe('观察台账全链（读过的既有文件可写）', () => {
  it('read 既有文件后 write 同一路径：落盘成功 + ai 版本节点 + 文件变更事件', { timeout: 180_000 }, async () => {
    await startScriptedModel(makeScript())
    const chat = handlers.get(IPC_CHANNELS.AGENT_CHAT)!
    const { taskId } = await chat(ev, {
      agentId: 'novel-writer', text: '把这个资料文件改写一下写回原路径', sessionId: 'read-then-write',
    }) as { taskId: string }
    await waitDone(taskId)

    // ① 落盘：内容 = 模型基于读到的原文写出的新内容
    const onDisk = await readFile(join(novelDir, '资料库', '参考资料', '题材.md'), 'utf-8')
    expect(onDisk).toBe(`${ORIGINAL}\n${SUFFIX}`)
    // ② 版本节点（ai 来源）+ 文件变更事件
    const versions = (await handlers.get(IPC_CHANNELS.AGENT_VERSION_LIST)!(ev, undefined) as { items: Array<{ filePath: string; source: string }> }).items
    expect(versions.some(s => s.filePath === TARGET && s.source === 'ai')).toBe(true)
    expect(sent.some(s => s.channel === IPC_CHANNELS.AGENT_FILE_CHANGE && s.payload.filePath === TARGET)).toBe(true)
    // 任务正常收口（无错误帧）
    expect(sent.some(s => s.channel === IPC_CHANNELS.AGENT_ERROR && s.payload.taskId === taskId)).toBe(false)
  })

  it('从未读过的既有文件：写入被拒（官方 FS_NOT_OBSERVED 口径），磁盘一字不动', { timeout: 180_000 }, async () => {
    // 脚本模型跳过 read 直接 write：观察台账里没有该文件 → 按「必须仍不存在」裁决
    await startScriptedModel(makeScript({ skipRead: true }))
    const chat = handlers.get(IPC_CHANNELS.AGENT_CHAT)!
    const { taskId } = await chat(ev, {
      agentId: 'novel-writer', text: '把这个资料文件改写一下写回原路径', sessionId: 'write-without-read',
    }) as { taskId: string }
    await waitDone(taskId)

    const onDisk = await readFile(join(novelDir, '资料库', '参考资料', '题材.md'), 'utf-8')
    expect(onDisk).toBe(ORIGINAL)
    const versions = (await handlers.get(IPC_CHANNELS.AGENT_VERSION_LIST)!(ev, undefined) as { items: Array<{ filePath: string; source: string }> }).items
    expect(versions.some(s => s.filePath === TARGET && s.source === 'ai')).toBe(false)
  })

  it('自动审批：工作空间内正文写入直接放行，全程不弹审批卡', { timeout: 180_000 }, async () => {
    await startScriptedModel(makeChapterWriteScript())
    const chat = handlers.get(IPC_CHANNELS.AGENT_CHAT)!
    const { taskId } = await chat(ev, {
      agentId: 'novel-writer', text: `使用 chapter_write 创建 ${CHAPTER_TARGET}`, sessionId: 'auto-workspace-write',
    }) as { taskId: string }
    await waitDone(taskId)

    expect(sent.some(s => s.channel === IPC_CHANNELS.AGENT_APPROVAL_ASKED && s.payload.taskId === taskId)).toBe(false)
    expect(await readFile(join(novelDir, CHAPTER_TARGET), 'utf-8')).toBe('第1章 开端\n\n　　第一段。\n')
    const versions = (await handlers.get(IPC_CHANNELS.AGENT_VERSION_LIST)!(ev, undefined) as { items: Array<{ filePath: string; source: string }> }).items
    expect(versions.some(s => s.filePath === CHAPTER_TARGET && s.source === 'ai')).toBe(true)
    expect(sent.some(s => s.channel === IPC_CHANNELS.AGENT_ERROR && s.payload.taskId === taskId)).toBe(false)
  })
})

// ============================================================
// 权限模式四档的沙箱轴（仅可查看 / 工作区内修改 直接决定「写不写得进去」）
// ============================================================
describe('权限模式的沙箱轴（文件沙箱模式执法）', () => {
  /** 把工作空间权限模式落盘（settings.yaml 的 inkmind-approval 段） */
  async function setMode(mode: string): Promise<void> {
    const { saveApprovalMode } = await import('../../src/main/settings/runtime-settings.js')
    await saveApprovalMode(mode as never)
    const { invalidateApprovalModeCache } = await import('../../src/main/agent/approval-host.js')
    invalidateApprovalModeCache()
  }

  it('仅可查看：写文件被沙箱拒绝，磁盘一字不动', { timeout: 180_000 }, async () => {
    await setMode('read-only')
    await startScriptedModel(makeScript())
    const chat = handlers.get(IPC_CHANNELS.AGENT_CHAT)!
    const { taskId } = await chat(ev, {
      agentId: 'novel-writer', text: '把这个资料文件改写一下写回原路径', sessionId: 'sandbox-read-only',
    }) as { taskId: string }
    await waitDone(taskId)

    // 沙箱拒绝发生在写入口：内容必须保持原样（观察台账本身是通过的，挡它的是沙箱档位）
    expect(await readFile(join(novelDir, '资料库', '参考资料', '题材.md'), 'utf-8')).toBe(ORIGINAL)
    const versions = (await handlers.get(IPC_CHANNELS.AGENT_VERSION_LIST)!(ev, undefined) as { items: Array<{ filePath: string; source: string }> }).items
    expect(versions.some(s => s.filePath === TARGET && s.source === 'ai')).toBe(false)
  })

  it('工作区内修改：同一路径写入放行（档位切回来即可写）', { timeout: 180_000 }, async () => {
    await setMode('workspace-write')
    await startScriptedModel(makeScript())
    const chat = handlers.get(IPC_CHANNELS.AGENT_CHAT)!
    const { taskId } = await chat(ev, {
      agentId: 'novel-writer', text: '把这个资料文件改写一下写回原路径', sessionId: 'sandbox-workspace-write',
    }) as { taskId: string }
    await waitDone(taskId)

    // 与「仅可查看」同一脚本、同一路径：档位不同，结果相反
    expect(await readFile(join(novelDir, '资料库', '参考资料', '题材.md'), 'utf-8')).toBe(`${ORIGINAL}\n${SUFFIX}`)
  })
})
