/**
 * 集成测试：斜杠技能（/技能名 参数）全链路 —— 官方 dsh-tool-skill 手势注入契约
 *
 * 官方契约（@deepseek-ai/dsh-tool-skill README「用户显式调用注入」+ 源码 SKILL_GESTURE）：
 * 用户消息里任意位置出现「空白包围的 `/name` token」即视为用户显式调用，监听器经注册表
 * （本仓 provider 的代理绑定门控在内）把该技能正文以 `<skill_content>` 形态作为 user 角色
 * 指令上下文注入当轮。产品侧的责任只有两条：手势原样进入用户消息、注册表侧 userInvocable 放行。
 *
 * 本文件回答「用户在输入框敲 /技能名 发送后，模型到底收到了什么」：
 *   ① 渲染层解析（展示名归一为 id，命中/未命中判定）
 *   ② 会话层：本轮用户消息含官方手势文法可识别的 token
 *   ③ 注册表侧：本仓 provider 的候选与定义均 userInvocable（官方注入的准入条件）
 *   ④ 反向契约：产品侧不再自建系统层技能块（与官方渲染重复且形态劣于官方）
 *
 * 真实工作空间 + 真实出厂技能包 + 真实 resolveSkillsForAgent；仅 dsh 会话装配（createDshSession）
 * 与 electron 边界打桩，以便捕获会话 persona（身份段 + 收尾段）与本轮用户提示词。
 */
import { describe, expect, it, beforeAll, afterAll, vi } from 'vitest'
import { cp, mkdir, mkdtemp, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const mockRoot = vi.hoisted(() => ({ current: '' }))
vi.mock('../../src/main/fs/workspace-init', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/fs/workspace-init.js')>()
  return { ...actual, getWorkspaceRoot: vi.fn(async () => mockRoot.current) }
})

const { fakeUserData } = vi.hoisted(() => ({ fakeUserData: { path: '' } }))
vi.mock('electron', () => ({
  app: { getPath: vi.fn(() => fakeUserData.path) },
  safeStorage: {
    isEncryptionAvailable: vi.fn(() => true),
    encryptString: vi.fn((value: string) => Buffer.from(value, 'utf-8')),
    decryptString: vi.fn((buffer: Buffer) => buffer.toString('utf-8')),
  },
}))

/** 捕获的会话装配参数与本轮用户提示词（按调用序）：
 *  personaText = persona.prefix + persona.suffix（系统层身份与收尾段的文本合计） */
const captured: Array<{ personaText: string; userPrompt: string }> = []
vi.mock('../../src/main/agent/dsh-runtime.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/agent/dsh-runtime.js')>()
  return {
    ...actual,
    createDshSession: vi.fn(async (options: Record<string, unknown>) => {
      const persona = options.persona as { prefix?: string; suffix?: string } | undefined
      const record = {
        personaText: [persona?.prefix, persona?.suffix].filter(Boolean).join('\n\n'),
        userPrompt: '',
      }
      captured.push(record)
      let subscriber: ((event: unknown) => void) | null = null
      return {
        subscribe: (cb: (event: unknown) => void) => { subscriber = cb; return () => { subscriber = null } },
        prompt: async (text: string) => {
          record.userPrompt = text
          subscriber?.({ type: 'text_delta', delta: 'ok' })
          return { text: 'ok', interrupted: false }
        },
        abort: () => {},
        dispose: async () => {},
        lastRunError: () => undefined,
        lastTurnEndReason: () => 'completed',
        steer: () => 'dsh-steer-1',
        followup: () => 'dsh-followup-1',
        removePending: () => true,
        pending: () => ({ nextStep: [], nextTurn: [] }),
        // fork 回退面（会话门面契约）：runChat 建会话后取一次日志长度记任务锚点；0 = 空会话无锚点
        sessionSeq: () => 0,
        forkSeedThrough: () => [],
        anchorSeqOfUserMessage: () => undefined,
      }
    }),
  }
})

import { SessionManager } from '../../src/main/agent/session-manager.js'
import { setAgentIdentity } from '../../src/main/agent/dsh-tools.js'
import { createInkMindSkillProvider } from '../../src/main/skills/skill-provider.js'
import { resolveSkillsForAgent } from '../../src/main/skills/skills-manager.js'
import { parseSlashSkill } from '../../src/renderer/utils/message-stream.js'
import { C } from '../../src/shared/app-config.js'
import { rmWithRetry } from '../helpers/cleanup'
import type { WindowManager } from '../../src/main/window-manager.js'

const TESTS_DIR = dirname(fileURLToPath(import.meta.url))
const APP_ROOT = join(TESTS_DIR, '..', '..')
const BUNDLED_SKILLS = join(APP_ROOT, 'defaults', 'skills')

const NOVEL_ID = '斜杠链路'
const CHAPTER_REL = '正文/第一章.txt'

/** 官方手势文法（dsh-tool-skill 源码 SKILL_GESTURE）：空白包围的 kebab-case `/name` token。
 *  产品侧文本必须命中它，官方监听器才会注入技能正文 */
const OFFICIAL_SKILL_GESTURE = /(^|\s)\/([a-z0-9]+(?:-[a-z0-9]+)*)(?=\s|$)/

let root = ''
let novelDir = ''
let agentDir = ''
let manager: SessionManager

const mockWindowManager = {
  getNovelCwd: (novelId: string) => (novelId === NOVEL_ID ? novelDir : null),
  getWebContents: () => ({ send: () => {} }),
  onNovelWindowClosed: () => () => undefined,
  unregisterBackgroundCwd: () => {},
  send: () => {},
} as unknown as WindowManager

/** 播种最小可用工作空间：小说目录 + 工作空间级 .inkmind（出厂技能包整目录复制 + 代理配置；
 *  代理配置按新契约只需技能绑定与工具绑定两张表（权限矩阵已退役：文件可达范围由会话 cwd 围栏裁决）） */
async function seedWorkspace(): Promise<void> {
  await mkdir(join(novelDir, '正文'), { recursive: true })
  await mkdir(join(novelDir, '设计'), { recursive: true })
  const inkmind = join(root, '.inkmind')
  await mkdir(join(inkmind, 'agents'), { recursive: true })
  await mkdir(join(inkmind, 'skills'), { recursive: true })
  for (const name of await readdir(BUNDLED_SKILLS)) {
    await cp(join(BUNDLED_SKILLS, name), join(inkmind, 'skills', name), { recursive: true })
  }
  await cp(join(APP_ROOT, 'defaults', 'agents', 'skill-bindings.json'), join(inkmind, 'agents', 'skill-bindings.json'))
  await cp(join(APP_ROOT, 'defaults', 'agents', 'tool-bindings.json'), join(inkmind, 'agents', 'tool-bindings.json'))
  await cp(join(APP_ROOT, 'defaults', C().paths.agentPresetsFile), join(inkmind, C().paths.agentPresetsFile))
}

beforeAll(async () => {
  fakeUserData.path = await mkdtemp(join(tmpdir(), 'inkmind-slash-ud-'))
  root = await mkdtemp(join(tmpdir(), 'inkmind-slash-'))
  mockRoot.current = root
  novelDir = join(root, NOVEL_ID)
  agentDir = join(root, '.inkmind')
  await seedWorkspace()
  manager = new SessionManager(mockWindowManager)
})

afterAll(async () => {
  if (root) await rmWithRetry(root)
  if (fakeUserData.path) await rmWithRetry(fakeUserData.path)
})

/** 发一轮并等装配捕获就绪，返回该轮的（persona 文本，本轮用户提示词） */
async function sendAndCapture(data: {
  agentId: string
  text: string
  sessionId: string
  sourcePath?: string
}): Promise<{ personaText: string; userPrompt: string }> {
  const before = captured.length
  const result = await manager.chat(NOVEL_ID, data)
  expect(result).toMatchObject({ accepted: true })
  for (let i = 0; i < 600 && captured.length === before; i++) {
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  expect(captured.length).toBeGreaterThan(before)
  return captured[captured.length - 1]
}

describe('斜杠技能全链路：官方 dsh-tool-skill 手势注入契约（无模型）', () => {
  it('T1 渲染层：每个出厂技能的 id 与展示名都归一为官方手势文法可识别的 token', async () => {
    const skills = await resolveSkillsForAgent(agentDir, C().agents.novelGeneralId)
    expect(skills.length).toBeGreaterThan(0)
    // 出厂技能 id 自身必须符合官方手势文法（kebab-case ASCII），否则敲出来官方不认
    const badIds = skills.filter(skill => !OFFICIAL_SKILL_GESTURE.test(`/${skill.id} 参数`)).map(skill => skill.id)
    expect(badIds).toEqual([])
    // 渲染层解析保留手势、展示名归一为 id
    const named = skills.find(skill => skill.name !== skill.id)!
    expect(parseSlashSkill(`/${named.name} 参数`, skills).text).toBe(`/${named.id} 参数`)
    expect(parseSlashSkill(`/${named.id}`, skills).text).toBe(`/${named.id}`)
    // 大小写变体归一为精确 id（官方手势只收小写 kebab）
    expect(parseSlashSkill(`/${named.id.toUpperCase()} 参数`, skills).text).toBe(`/${named.id} 参数`)
    // 未命中：原样发送并置位提示标记（调用方给可见提示）
    expect(parseSlashSkill('/no-such-skill 内容', skills)).toEqual({ text: '/no-such-skill 内容', unmatched: true })
    // 非斜杠文本零改写
    expect(parseSlashSkill('第三章 5/8 分', skills)).toEqual({ text: '第三章 5/8 分' })
  })

  it('T2 会话层：本轮用户消息含官方手势 token，正文未被产品侧剥离', async () => {
    const { userPrompt } = await sendAndCapture({
      agentId: 'novel-writer',
      text: '/de-ai-flavor 第三章',
      sessionId: 'slash-de-ai',
      sourcePath: CHAPTER_REL,
    })
    const gesture = OFFICIAL_SKILL_GESTURE.exec(userPrompt)
    expect(gesture?.[2]).toBe('de-ai-flavor')
    expect(userPrompt).toContain('第三章')
  })

  it('T3 注册表侧：provider 候选与定义均 userInvocable（官方手势注入的准入条件）', async () => {
    const agent = { id: 'slash-probe-agent' } as never
    setAgentIdentity(agent, {
      agentId: 'novel-writer',
      cwd: novelDir,
      agentDir,
      // 身份契约：文件可达范围 = 会话 cwd 围栏 + 用户选择票据（无路径权限字段），
      // 工具面 = 绑定表 × 本次运行注册表求交的结果
      // de-ai-flavor 依赖 read/chapter_write/chapter_patch/inspect_body：工具面求交结果为它放行
      allowedTools: ['read', 'skill', 'chapter_write', 'chapter_patch', 'inspect_body'],
      scope: { novelId: NOVEL_ID, sessionId: 'slash-probe', taskId: 'slash-probe', hostSurface: 'novel' },
    })
    const provider = createInkMindSkillProvider({ invalidate: () => {} })
    const candidates = await provider.list({ scope: agent })
    const candidate = candidates.find(item => item.name === 'de-ai-flavor')
    expect(candidate).toBeDefined()
    expect(candidate!.invocation.userInvocable).toBe(true)
    // 未绑定该代理的技能对注册表彻底不存在（官方注入同样取不到）
    expect(candidates.find(item => item.name === 'build-cover')).toBeUndefined()
    const definition = await provider.get(candidate!, { scope: agent })
    expect(definition?.invocation.userInvocable).toBe(true)
    expect(definition?.content).toContain('消除模型腔')
  })

  it('T4 反向契约：产品侧不再自建系统层技能块（与官方 <skill_content> 渲染重复）', async () => {
    const { personaText } = await sendAndCapture({
      agentId: 'novel-writer',
      text: '/de-ai-flavor 第三章',
      sessionId: 'slash-de-ai-sys',
      sourcePath: CHAPTER_REL,
    })
    expect(personaText).not.toContain('【技能｜')
    expect(personaText).not.toContain('<skill_content')
  })

  it('T5 普通对话不含任何斜杠技能痕迹', async () => {
    const { personaText, userPrompt } = await sendAndCapture({
      agentId: 'novel-writer',
      text: '第三章讲了什么',
      sessionId: 'plain-turn',
      sourcePath: CHAPTER_REL,
    })
    expect(OFFICIAL_SKILL_GESTURE.test(userPrompt)).toBe(false)
    expect(personaText).not.toContain('【技能｜')
  })
})
