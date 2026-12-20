/**
 * 真实模型集成测试：封面图生成（面板路径 + 封面代理 generate_image 工具路径）。
 *
 * 分工（与 tests/integration/real-model|real-file-write|workflow-real.spec.ts 同族）：
 * - 文本与图像模型均走用户自备的真实服务：端点/凭据经环境变量注入（仓内不留明文，
 *   测试代码豁免硬编码禁令），文本模型驱动封面代理、图像模型出图：
 *   INKMIND_COVER_TEST_BASE_URL / INKMIND_COVER_TEST_API_KEY / INKMIND_COVER_TEST_MODEL，
 *   INKMIND_COVER_TEST_TEXT_MODEL（缺省取同端点的对话模型）、INKMIND_COVER_TEST_ARTIFACT_DIR
 *   （可选）把产物复制到指定目录供人工核对。缺任一必填项整组 skip：常规运行不假设联网、不假设已配凭据。
 *
 * 需求矩阵：
 * 【面板路径 IMAGE_GENERATE（ipc/image.ts）】
 * P1. 书名/作者名文字渲染约束经 applyTitleAuthor 追加进提示词，产物落 设计/封面设计/
 * P2. PNG 签名与画面比例同请求尺寸一致（比例而非绝对像素：兼容服务按比例出图，像素档位各家自定）
 * P3. 落盘即推送 IMAGE_GENERATED（聊天图片卡与文件树刷新消费）
 * P4. 在途取消以「图片生成已取消」收场且不留半成品
 * P5. 多张候选共享时间戳并按序追加 -1/-2 序号
 * 【封面代理工具路径（dsh-tools generate_image）】
 * A1. 出厂工具矩阵授权下 publish 代理可见 generate_image，调用后产物落 设计/封面设计/
 * A2. 工具未显式传 title/author 时由小说记录兜底（作者名门禁先于出图拒绝空作者名，产物落盘即证明解析成功）
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtemp, mkdir, readdir, readFile, copyFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { rmWithRetry } from '../helpers/cleanup'
import { C } from '@shared/app-config'
import { INKMIND_DIR } from '@shared/protocol'
import type { WindowManager } from '../../src/main/window-manager.js'

// ── 真实服务配置（环境变量注入，缺任一即整组 skip） ──
const IMAGE_BASE_URL = (process.env.INKMIND_COVER_TEST_BASE_URL ?? '').trim()
const IMAGE_API_KEY = (process.env.INKMIND_COVER_TEST_API_KEY ?? '').trim()
const IMAGE_MODEL = (process.env.INKMIND_COVER_TEST_MODEL ?? '').trim()
const ARTIFACT_DIR = (process.env.INKMIND_COVER_TEST_ARTIFACT_DIR ?? '').trim()
const imageConfigured = Boolean(IMAGE_BASE_URL && IMAGE_API_KEY && IMAGE_MODEL)

// 驱动封面代理的对话模型：同端点同凭据的 OpenAI 兼容对话模型（缺省值可经环境变量覆盖）
const TEXT_MODEL_ID = (process.env.INKMIND_COVER_TEST_TEXT_MODEL ?? '').trim() || 'agnes-2.5-flash'

const TEXT_PROVIDER_ID = 'img-real-cover-text'
const IMAGE_PROVIDER_ID = 'img-real-cover'
const NOVEL_ID = '测试小说'
const NOVEL_NAME = '星海拾荒人'
const NOVEL_AUTHOR = '墨客'
/** 面板形态提示词（与 build-cover 技能产出的 FINAL_PROMPT 块正文同形态） */
const COVER_PROMPT = [
  '主体：少年拾荒者站在倾覆的星舟残骸前，肩披破损斗篷，掌心悬浮一枚发出幽蓝微光的旧星图。',
  '构图：略仰视中景，主体居左三分之二，右侧留出竖向空白供标题排布，浅景深虚化远景星尘。',
  '氛围：冷蓝与暗金交叠，孤寂苍凉中透出一线微光。',
  '风格：厚涂科幻插画，胶片颗粒质感，边缘光勾勒轮廓。',
  '画面比例：3:4 竖版构图。',
  '文字渲染：书名与作者名完整清晰，落在右侧留白区域，字体为粗犷手写体。',
  '负面约束：不出现现代服饰、现代建筑、英文文字、水印。'
].join('\n')

const { handlers, state, senderEvents, fakeUserData } = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  state: { workspaceRoot: '' },
  senderEvents: [] as Array<{ channel: string; payload: unknown }>,
  // app.getPath('userData') 落盘根：config.json（工作空间/小说记录）与真实 dsh 链路的 usage-ledger
  // 都写这里（real-file-write 同口径指临时目录，杜绝向真实 C 盘用户目录写数据）
  fakeUserData: { path: '' }
}))

vi.mock('electron', () => ({
  ipcMain: {
    handle: vi.fn((channel: string, handler: (...args: unknown[]) => unknown) => handlers.set(channel, handler)),
    on: vi.fn()
  },
  // 非打包态：授权守卫豁免，封面产物推送可被断言
  app: { getPath: vi.fn(() => fakeUserData.path), isPackaged: false },
  // safeStorage 桩：可逆倒序 + base64，密文链路与「落盘值不含明文 Key」同时可验
  safeStorage: {
    isEncryptionAvailable: vi.fn(() => true),
    encryptString: vi.fn((value: string) => Buffer.from([...value].reverse().join(''), 'utf-8')),
    decryptString: vi.fn((buffer: Buffer) => [...buffer.toString('utf-8')].reverse().join(''))
  }
}))

const { writeAppConfig } = await import('../../src/main/fs/workspace-init.js')
const { registerImageIpc } = await import('../../src/main/ipc/image.js')
const { getSessionManager } = await import('../../src/main/ipc/agent.js')

const IPC = C().ipcChannels
const FAKE_SENDER = { id: 'real-cover-sender' }
const EVENT = { sender: FAKE_SENDER }

let novelDir = ''
let windowManager: WindowManager

interface GenerateResponse {
  success: boolean
  reason?: string
  model?: string
  warnings?: string[]
  files?: Array<{ path: string; mediaType: string; bytes: number }>
}

function call(channel: string, data: unknown): Promise<GenerateResponse> {
  const handler = handlers.get(channel)
  if (!handler) throw new Error(`handler missing: ${channel}`)
  return handler(EVENT, data) as Promise<GenerateResponse>
}

function eventsOf(channel: string): unknown[] {
  return senderEvents.filter(event => event.channel === channel).map(event => event.payload)
}

/** PNG 头解析（签名守卫 image-service 内已有一道，此处复核落盘字节真实身份） */
function readPngHeader(bytes: Buffer): { width: number; height: number } {
  expect([...bytes.subarray(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  expect(bytes.subarray(12, 16).toString('latin1')).toBe('IHDR')
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) }
}

async function saveArtifact(relativePath: string): Promise<string | null> {
  if (!ARTIFACT_DIR) return null
  await mkdir(ARTIFACT_DIR, { recursive: true })
  const target = join(ARTIFACT_DIR, relativePath.split('/').pop()!)
  await copyFile(join(novelDir, relativePath), target)
  return target
}

/** 等任务注册推送抵达后取 taskId（面板路径：注册事件先于出图完成发出） */
async function waitForTaskId(timeoutMs = 15_000): Promise<string> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const [payload] = eventsOf(IPC.IMAGE_TASK_REGISTERED) as Array<{ taskId: string }>
    if (payload) return payload.taskId
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  throw new Error('任务注册推送未抵达')
}

/** 等待指定任务终态（真实模型链路 5-30s；超时报错附已收通道便于定位） */
function waitDone(taskId: string, timeoutMs = 180_000): Promise<void> {
  const { promise, resolve, reject } = Promise.withResolvers<void>()
  const deadline = Date.now() + timeoutMs
  const check = () => {
    const settled = senderEvents.some(event =>
      (event.channel === IPC.AGENT_DONE || event.channel === IPC.AGENT_ERROR)
      && (event.payload as { taskId?: string }).taskId === taskId)
    if (settled) resolve()
    else if (Date.now() > deadline) {
      reject(new Error(`等待任务 ${taskId} 终态超时；已收到通道: ${[...new Set(senderEvents.map(e => e.channel))].join(', ') || '（无）'}`))
    } else setTimeout(check, 50)
  }
  check()
  return promise
}

const describeImage = imageConfigured ? describe : describe.skip

describeImage('封面图生成 · 面板路径（真实图像模型）', () => {
  beforeEach(async () => {
    handlers.clear()
    senderEvents.length = 0
    fakeUserData.path = await mkdtemp(join(tmpdir(), 'inkmind-real-cover-ud-'))
    state.workspaceRoot = await mkdtemp(join(tmpdir(), 'inkmind-real-cover-ws-'))
    // 小说目录须为工作空间根的直接子目录且目录名恒等于小说 ID（assertNovelPath 单一守卫）
    novelDir = join(state.workspaceRoot, NOVEL_ID)
    await mkdir(join(novelDir, C().imageGeneration.outputDir), { recursive: true })
    await writeAppConfig({
      workspaceRoot: state.workspaceRoot,
      novels: [{
        id: NOVEL_ID,
        name: NOVEL_NAME,
        path: novelDir,
        createdAt: new Date().toISOString(),
        lastOpenedAt: null,
        chapterCount: 0,
        author: NOVEL_AUTHOR
      }],
      uiPreferences: {},
      defaultAuthorName: ''
    })
    const inkmindDir = join(state.workspaceRoot, INKMIND_DIR)
    await mkdir(join(inkmindDir, C().paths.localDir), { recursive: true })
    // 图像供应商与凭据按设置页落盘形态播种（models.json imageProviders + local/auth.json）
    await writeFile(join(inkmindDir, C().paths.modelsFile), JSON.stringify({
      providers: [],
      imageProviders: [{
        id: IMAGE_PROVIDER_ID,
        name: '真实测试图像服务',
        api: 'openai-images',
        baseUrl: IMAGE_BASE_URL,
        models: [{ id: IMAGE_MODEL, label: IMAGE_MODEL }]
      }],
      defaultImageModelId: `${IMAGE_PROVIDER_ID}:${IMAGE_MODEL}`
    }, null, 2), 'utf-8')
    await writeFile(join(inkmindDir, C().paths.localDir, C().paths.authFile), JSON.stringify({
      [`image:${IMAGE_PROVIDER_ID}`]: Buffer.from([...IMAGE_API_KEY].reverse().join(''), 'utf-8').toString('base64')
    }), 'utf-8')

    windowManager = {
      getNovelIdByWebContents: vi.fn((sender: unknown) => (sender === FAKE_SENDER ? NOVEL_ID : null)),
      getNovelCwdByEvent: vi.fn(() => novelDir),
      getNovelCwd: vi.fn(() => novelDir),
      getWebContents: vi.fn(() => ({
        isDestroyed: () => false,
        send: (channel: string, payload: unknown) => senderEvents.push({ channel, payload })
      })),
      onNovelWindowClosed: vi.fn()
    } as unknown as WindowManager
    registerImageIpc(windowManager)
  }, 60_000)

  afterEach(async () => {
    if (fakeUserData.path) await rmWithRetry(fakeUserData.path)
    if (state.workspaceRoot) await rmWithRetry(state.workspaceRoot)
  })

  it('P1+P2+P3：出图落 设计/封面设计/，PNG 比例同请求尺寸，产物推送 IMAGE_GENERATED', { timeout: 300_000 }, async () => {
    const resp = await call(IPC.IMAGE_GENERATE, {
      novelId: NOVEL_ID,
      prompt: COVER_PROMPT,
      size: C().imageGeneration.defaultSize,
      n: 1
    })
    // 真实通道的失败原因是排查第一手证据，不折叠成断言失败
    if (!resp.success) throw new Error(`真实出图失败：${resp.reason}`)
    expect(resp.model).toBe(`${IMAGE_PROVIDER_ID}:${IMAGE_MODEL}`)
    expect(resp.files).toHaveLength(1)
    const file = resp.files![0]
    expect(file.path.startsWith(`${C().imageGeneration.outputDir}/`)).toBe(true)
    expect(file.path.endsWith('.png')).toBe(true)
    expect(file.mediaType).toBe('image/png')
    // 真实封面图不会是几 KB 的纯色块；下限取 64KB 以滤掉占位图/错误页
    expect(file.bytes).toBeGreaterThan(64 * 1024)

    const bytes = await readFile(join(novelDir, ...file.path.split('/')))
    expect(bytes.byteLength).toBe(file.bytes)
    const { width, height } = readPngHeader(bytes)
    const [wantW, wantH] = C().imageGeneration.defaultSize.split('x').map(Number)
    expect(width * wantH).toBe(height * wantW)
    expect(height).toBeGreaterThan(width)

    const artifact = await saveArtifact(file.path)
    if (artifact) console.log(`[real-cover] 封面产物：${artifact}（${width}x${height}）`)

    const [pushed] = eventsOf(IPC.IMAGE_GENERATED) as Array<{ novelId: string; source: string; files: Array<{ path: string }> }>
    expect(pushed.novelId).toBe(NOVEL_ID)
    expect(pushed.source).toBe('panel')
    expect(pushed.files[0].path).toBe(file.path)
  })

  it('P4：在途取消以「图片生成已取消」收场且不留半成品', { timeout: 300_000 }, async () => {
    const outputAbs = join(novelDir, C().imageGeneration.outputDir)
    const before = await readdir(outputAbs)
    const pending = call(IPC.IMAGE_GENERATE, {
      novelId: NOVEL_ID,
      prompt: COVER_PROMPT,
      size: C().imageGeneration.defaultSize,
      n: 1
    })
    const taskId = await waitForTaskId()
    const cancelled = await call(IPC.IMAGE_CANCEL, { taskId })
    expect(cancelled.success).toBe(true)
    const resp = await pending
    expect(resp.success).toBe(false)
    expect(resp.reason).toBe('图片生成已取消')
    expect(await readdir(outputAbs)).toEqual(before)
    // 任务终态推送到位：渲染层进度态据此收尾
    expect((eventsOf(IPC.IMAGE_TASK_SETTLED) as Array<{ taskId: string }>).some(p => p.taskId === taskId)).toBe(true)
  })

  it('P5：多张候选共享时间戳并按序追加 -1/-2 序号', { timeout: 600_000 }, async () => {
    const resp = await call(IPC.IMAGE_GENERATE, {
      novelId: NOVEL_ID,
      prompt: COVER_PROMPT,
      size: C().imageGeneration.defaultSize,
      n: 2
    })
    if (!resp.success) throw new Error(`真实出图失败：${resp.reason}`)
    expect(resp.files).toHaveLength(2)
    const names = resp.files!.map(file => file.path.split('/').pop()!)
    const stem = names[0].replace(/-1\.png$/, '')
    expect(names).toEqual([`${stem}-1.png`, `${stem}-2.png`])
    for (const file of resp.files!) {
      const bytes = await readFile(join(novelDir, ...file.path.split('/')))
      readPngHeader(bytes)
      const artifact = await saveArtifact(file.path)
      if (artifact) console.log(`[real-cover] 候选封面产物：${artifact}`)
    }
  })
})

// ═══════════════════════════════════════════════════════════════
// 封面代理工具路径：真实 dsh 会话 + 真实图像模型
// ═══════════════════════════════════════════════════════════════
const describeAgent = imageConfigured ? describe : describe.skip

describeAgent('封面图生成 · 封面代理 generate_image 工具路径（真实对话模型 + 真实图像模型）', () => {
  beforeEach(async () => {
    handlers.clear()
    senderEvents.length = 0
    fakeUserData.path = await mkdtemp(join(tmpdir(), 'inkmind-real-cover-agent-ud-'))
    state.workspaceRoot = await mkdtemp(join(tmpdir(), 'inkmind-real-cover-agent-ws-'))
    novelDir = join(state.workspaceRoot, NOVEL_ID)
    await mkdir(join(novelDir, C().imageGeneration.outputDir), { recursive: true })
    await writeAppConfig({
      workspaceRoot: state.workspaceRoot,
      novels: [{
        id: NOVEL_ID,
        name: NOVEL_NAME,
        path: novelDir,
        createdAt: new Date().toISOString(),
        lastOpenedAt: null,
        chapterCount: 0,
        author: NOVEL_AUTHOR
      }],
      uiPreferences: {},
      defaultAuthorName: ''
    })
    const inkmindDir = join(state.workspaceRoot, INKMIND_DIR)
    await mkdir(join(inkmindDir, C().paths.localDir), { recursive: true })
    await mkdir(join(inkmindDir, C().paths.agentDir), { recursive: true })
    // 对话供应商（驱动封面代理）+ 图像供应商（出图）：同端点同凭据，两段凭据同落 auth.json
    await writeFile(join(inkmindDir, C().paths.modelsFile), JSON.stringify({
      providers: [{
        id: TEXT_PROVIDER_ID,
        name: '真实测试对话服务',
        baseUrl: IMAGE_BASE_URL,
        models: [{ id: TEXT_MODEL_ID, label: TEXT_MODEL_ID }]
      }],
      imageProviders: [{
        id: IMAGE_PROVIDER_ID,
        name: '真实测试图像服务',
        api: 'openai-images',
        baseUrl: IMAGE_BASE_URL,
        models: [{ id: IMAGE_MODEL, label: IMAGE_MODEL }]
      }],
      defaultImageModelId: `${IMAGE_PROVIDER_ID}:${IMAGE_MODEL}`
    }, null, 2), 'utf-8')
    await writeFile(join(inkmindDir, C().paths.localDir, C().paths.authFile), JSON.stringify({
      [TEXT_PROVIDER_ID]: Buffer.from([...IMAGE_API_KEY].reverse().join(''), 'utf-8').toString('base64'),
      [`image:${IMAGE_PROVIDER_ID}`]: Buffer.from([...IMAGE_API_KEY].reverse().join(''), 'utf-8').toString('base64')
    }), 'utf-8')
    // 封面代理绑定真实对话模型（绑定文件真源在 .inkmind/ 根，非 agents/ 子目录；
    // 缺省 + 逐代理绑定同写，代理身份解析以逐代理条目为准）
    const textRef = `${TEXT_PROVIDER_ID}:${TEXT_MODEL_ID}`
    await writeFile(join(inkmindDir, C().paths.modelBindingsFile), JSON.stringify({
      defaultModelId: textRef,
      bindings: [{ agentId: 'novel-publish', modelId: textRef }]
    }, null, 2), 'utf-8')

    windowManager = {
      getNovelIdByWebContents: vi.fn((sender: unknown) => (sender === FAKE_SENDER ? NOVEL_ID : null)),
      getNovelCwdByEvent: vi.fn(() => novelDir),
      getNovelCwd: vi.fn(() => novelDir),
      getWebContents: vi.fn(() => ({
        isDestroyed: () => false,
        send: (channel: string, payload: unknown) => senderEvents.push({ channel, payload })
      })),
      onNovelWindowClosed: vi.fn()
    } as unknown as WindowManager
    const [{ registerAgentIpc }, { registerImageIpc: registerImage }] = await Promise.all([
      import('../../src/main/ipc/agent.js'),
      import('../../src/main/ipc/image.js')
    ])
    registerAgentIpc(windowManager)
    registerImage(windowManager)
  }, 60_000)

  afterEach(async () => {
    // SessionManager 单例：先中止并排空前序用例的遗留任务，防迟到终态混入本例断言
    const manager = getSessionManager()
    if (manager) await manager.abort(NOVEL_ID).catch(() => undefined)
    if (fakeUserData.path) await rmWithRetry(fakeUserData.path)
    if (state.workspaceRoot) await rmWithRetry(state.workspaceRoot)
  }, 60_000)

  it('A1+A2：封面代理经 generate_image 出图，产物落 设计/封面设计/ 且书名作者名取记录有效值', { timeout: 600_000, retry: 2 }, async () => {
    const chat = handlers.get(IPC.AGENT_CHAT)!
    const { taskId } = await chat(EVENT, {
      agentId: 'novel-publish',
      sessionId: 'real-cover-agent',
      // 显式要求不传 title/author：A2 由记录解析兜底——作者名门禁（authorRequiredMessage）会先于
      // 出图拒绝空作者名，产物落盘即证明 getEffectiveNovelMeta 从小说记录解析出了有效作者名；
      // 书名/作者名是否真的渲染进画面由人工核对产物（applyTitleAuthor 追加的约束是同一出口）
      text: '请直接调用 generate_image 工具生成一张封面图，不要读写任何其它文件。\n' +
        `工具参数：只传 prompt，值用下面这段提示词全文，不要改写，不要传 title 与 author（服务端会按小说记录补齐）。\n` +
        `提示词原文如下：\n${COVER_PROMPT}\n` +
        '调用完成后只回复一行「已生成」。'
    }) as { taskId: string }
    await waitDone(taskId)

    const outputAbs = join(novelDir, C().imageGeneration.outputDir)
    const produced = await readdir(outputAbs)
    // 失败时把任务终态与已收通道带进断言信息：真实模型链路失败原因只能从事件流还原
    const trace = `AGENT_ERROR=${JSON.stringify(eventsOf(IPC.AGENT_ERROR)).slice(0, 600)} 通道=${[...new Set(senderEvents.map(e => e.channel))].join(',')}`
    expect(produced.length, trace).toBeGreaterThan(0)
    for (const name of produced) {
      const bytes = await readFile(join(outputAbs, name))
      expect(bytes.byteLength).toBeGreaterThan(64 * 1024)
      readPngHeader(bytes)
      const artifact = await saveArtifact(`${C().imageGeneration.outputDir}/${name}`)
      if (artifact) console.log(`[real-cover] 代理出图产物：${artifact}`)
    }
    // 工具路径推送 source='tool'（与面板路径区分，聊天图片卡按此归类）
    const [pushed] = eventsOf(IPC.IMAGE_GENERATED) as Array<{ source: string }>
    expect(pushed?.source).toBe('tool')
  })
})
