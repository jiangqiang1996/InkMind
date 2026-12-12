/**
 * 集成测试：外部小说导入全链——**模型车道可切换**（统一接缝 tests/helpers/model-preflight）。
 *
 * 同一条用例、同一批断言，只换 `INKMIND_TEST_MODEL_TARGET`：
 * - `mock`：本机脚本化引擎（tests/helpers/mock-model + import-chain-script）扮演模型，
 *   真宿主工具逐步执行——链路、落盘、回读校验、导入态全是真代码，只有「模型说了什么」是脚本；
 * - `provider`：env 注入的 OpenAI 兼容供应商，使用明确免费模型。
 *
 * 断言口径（两车道一致）：
 * ① 工具链真被调用（import_novel → import_place → import_finish，模型没有绕开技能自行写文件）；
 * ② 四件产物落盘（台账 / 候选表 / 搬运计划 / 搬运校验）+ 原件保留来源目录结构；
 * ③ 正文逐字复核：正文每一行都必须能在源稿里逐字找到（禁止镀金的机械验证）；
 * ④ 书名由计划回写（不是占位名）、导入态收口（书可进入工作空间）。
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { cp, mkdir, mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { rmWithRetry } from '../helpers/cleanup'
import {
  createScriptedModelServer,
  createTestWriteLane,
  mockModelTarget,
  probeModelViaSession,
  resolveTestModelLane,
  resolveTestModelTarget,
  seedTestModel,
  type RealModelTarget,
  type ScriptedModelServer,
} from '../helpers/model-preflight'
import { createImportChainScript } from '../helpers/import-chain-script'
import { listBundledSkills, readBundledSkillBindings, readBundledToolBindings } from '../../src/main/fs/builtin-defaults.js'
import { readFactoryAgentPresets } from '../../src/main/agent/agent-presets.js'
import { serializeAgentPresets } from '../../src/main/fs/agent-presets-format.js'
import { C } from '../../src/shared/app-config.js'

const lane = resolveTestModelLane()

const REPORT_PATH = join(tmpdir(), 'opencode', 'import-model-chain-report.txt')
const report: string[] = []
const log = (text: string): void => { report.push(text) }

let mockServer: ScriptedModelServer | null = null
let target: RealModelTarget | null = null
let workspaceRoot = ''
let agentDir = ''
let externalDir = ''
let appConfigDir = ''

const { fakeUserData } = vi.hoisted(() => ({ fakeUserData: { path: '' } }))
vi.mock('electron', () => ({
  app: { getPath: vi.fn(() => fakeUserData.path), getVersion: vi.fn(() => '0.1.0'), isPackaged: false },
  safeStorage: {
    isEncryptionAvailable: vi.fn(() => true),
    encryptString: vi.fn((value: string) => Buffer.from(value, 'utf-8')),
    decryptString: vi.fn((buffer: Buffer) => Buffer.from(buffer).toString('utf-8')),
  },
}))

const mockRoot = vi.hoisted(() => ({ current: '' }))
vi.mock('../../src/main/fs/workspace-init', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/fs/workspace-init')>()
  return { ...actual, getWorkspaceRoot: vi.fn(async () => mockRoot.current || null) }
})

const factoryBindings = await readBundledToolBindings()
const factorySkillBindings = await readBundledSkillBindings()
const factoryPresets = await readFactoryAgentPresets()
const bundledSkills = await listBundledSkills()

/** 夹具：正文两份 + 设定稿一份（任意目录结构：子目录 + 非 utf8 无关，链路只认内容） */
const CHAPTER_ONE = ['第1章 半夜的排位赛', '', '凌晨两点十七分，网吧里只剩林越一个人。', '他把手放回键盘上，指尖搭在键上，没按。'].join('\n')
const CHAPTER_TWO = ['第2章 笔记本', '', '殡仪馆在城西，挨着一条河。'].join('\n')
const DESIGN_DOC = '# 设定\n深夜网吧是这座城市最后的庇护所。\n'
const IMPORT_TITLE = '退役后我还在打排位'

beforeAll(async () => {
  // mock 车道：本机脚本化引擎（真宿主工具照跑）；其余车道：真实模型目标
  if (lane === 'mock') {
    mockServer = await createScriptedModelServer(createImportChainScript({
      title: IMPORT_TITLE,
      chapterTitle: '半夜的排位赛',
      bodyFileMatch: 'chapter-01',
      designFileMatch: '设定',
      designTarget: '设计/世界观/舞台/舞台.md',
    }))
    target = mockModelTarget(mockServer.url)
  } else {
    target = await resolveTestModelTarget()
  }
  if (!target) return

  workspaceRoot = await mkdtemp(join(tmpdir(), 'inkmind-import-chain-'))
  appConfigDir = await mkdtemp(join(tmpdir(), 'inkmind-import-chain-ud-'))
  mockRoot.current = workspaceRoot
  fakeUserData.path = appConfigDir
  agentDir = join(workspaceRoot, '.inkmind')
  await Promise.all([
    mkdir(join(agentDir, 'agents'), { recursive: true }),
    mkdir(join(agentDir, 'skills'), { recursive: true }),
    mkdir(join(agentDir, 'local'), { recursive: true }),
  ])
  // 统一播种：mock/provider 均写供应商条目与凭据
  await seedTestModel(agentDir, target, plain => Buffer.from(plain, 'utf-8').toString('base64'), { agentIds: ['global'] })
  // 技能包：出厂技能整包复制进工作空间（会话的技能目录读这里；导入技能是流程唯一载体）
  for (const skill of bundledSkills) {
    await cp(skill.dir, join(agentDir, 'skills', skill.id), { recursive: true })
  }
  await Promise.all([
    writeFile(join(agentDir, 'agents', 'tool-bindings.json'), JSON.stringify({ bindings: factoryBindings }), 'utf-8'),
    writeFile(join(agentDir, 'agents', 'skill-bindings.json'), JSON.stringify({ bindings: factorySkillBindings, disabled: [] }), 'utf-8'),
    // 全量代理配置文件 agent-presets.yml：覆盖 base，agents 沿用出厂人设
    writeFile(join(agentDir, 'agent-presets.yml'), serializeAgentPresets({ base: '你是小说创作助手。', agents: factoryPresets.agents }), 'utf-8'),
  ])
  externalDir = await mkdtemp(join(tmpdir(), 'inkmind-import-chain-src-'))
  await mkdir(join(externalDir, '稿', '第一卷'), { recursive: true })
  await writeFile(join(externalDir, '稿', '第一卷', 'chapter-01.txt'), `${CHAPTER_ONE}\n`, 'utf-8')
  await writeFile(join(externalDir, '稿', '第一卷', 'chapter-02.txt'), `${CHAPTER_TWO}\n`, 'utf-8')
  await writeFile(join(externalDir, '稿', '设定.md'), DESIGN_DOC, 'utf-8')
}, 120_000)

beforeEach(async (ctx) => {
  if (!target) {
    ctx.skip(`模型车道 ${lane} 不可用（未解析到目标）`)
    return
  }
  if (lane === 'mock') return
  // 真实车道：权威预检走产品同款会话路径；不可用即整组跳过。
  // 钩子预算放宽到 120s：预检要走网络（目录 + 对话面冒烟，限流时带退避），默认 10s 不够
  const probe = await probeModelViaSession({ agentDir, cwd: workspaceRoot, channelLabel: '注入的模型供应商' })
  if (!probe.ready) ctx.skip(probe.reason)
}, 120_000)

afterAll(async () => {
  await writeFile(REPORT_PATH, report.join('\n'), 'utf-8').catch(() => undefined)
  await mockServer?.close()
  if (workspaceRoot) await rmWithRetry(workspaceRoot)
  if (appConfigDir) await rmWithRetry(appConfigDir)
  if (externalDir) await rmWithRetry(externalDir)
})

/** 正文内容归一（与搬运层回读校验同口径：去 BOM、CRLF→LF、去行尾空白、丢空行、去缩进） */
function normalizedLines(text: string): string[] {
  return text
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(/﻿/g, '')
    .split('\n')
    .map(line => line.replace(/^[ 　\t]+/, '').replace(/[\s　]+$/, ''))
    .filter(line => line.trim() !== '')
}

/** 递归收集指定扩展名的文件（正文可按卷分子目录；与产品 countTxtFiles 的递归口径一致） */
async function collectFiles(root: string, ext: string): Promise<string[]> {
  const out: string[] = []
  for (const entry of await readdir(root, { withFileTypes: true })) {
    const full = join(root, entry.name)
    if (entry.isDirectory()) out.push(...await collectFiles(full, ext))
    else if (entry.name.endsWith(ext)) out.push(full)
  }
  return out
}

/** 工作空间下已登记的小说目录名快照（重试友好：本轮只认新出现的那本） */
function listNovelDirs(): Promise<string[]> {
  return readdir(workspaceRoot).then(entries => entries.filter(entry => entry.startsWith('nv-')))
}

/** 本轮新出现的小说目录（重试时旧书仍在，按快照差集取新的那本） */
async function findNewNovelRoot(before: ReadonlySet<string>): Promise<string | null> {
  for (const entry of await readdir(workspaceRoot)) {
    if (!entry.startsWith('nv-') || before.has(entry)) continue
    const candidate = join(workspaceRoot, entry)
    if (existsSync(join(candidate, '资料库', '导入原稿', '清单.json'))) return candidate
  }
  return null
}

describe(`外部小说导入全链（模型车道：${lane}）`, () => {
  it('模型走完三工具链：置备 → 计划 → 逐字搬运 → 收口，正文与源稿逐字一致', { timeout: 900_000, retry: 1 }, async () => {
    const { createDshSession } = await import('../../src/main/agent/dsh-runtime.js')
    const { registerImportIntent } = await import('../../src/main/agent/global-mount-registry.js')
    const sessionId = 'import-chain-session'
    // 宿主侧来源授权（弹窗/挂载同一条登记）：模型只能导入这一批路径
    registerImportIntent(sessionId, [join(externalDir, '稿')])
    // 诊断留痕：登记对工具侧可见（授权闸门放行的前置）
    const { resolveImportIntent } = await import('../../src/main/agent/global-mount-registry.js')
    log(`授权登记可见：${resolveImportIntent(sessionId, [join(externalDir, '稿')]) !== null}`)

    const novelsBefore = new Set(await listNovelDirs())
    const toolCalls: string[] = []
    const session = await createDshSession({
      agentDir,
      cwd: workspaceRoot,
      agentId: 'global',
      scope: { novelId: 'global', sessionId, taskId: 'import-chain-task', hostSurface: 'list' },
      feature: 'global-assistant',
      // 真宿主写车道：模型侧 write / 章节事务动词与真实会话同路（版本快照 + 装配闸门）
      onWrite: createTestWriteLane({ workspaceRoot, novelId: 'global', agentId: 'global', taskId: 'import-chain-task' }),
    })
    const unsubscribe = session.subscribe(event => {
      if (event.type === 'tool_start' && event.tool) toolCalls.push(event.tool)
    })
    let outcomeText = ''
    try {
      // 官方斜杠技能手势：把技能正文注入当轮（等价于弹窗那句指令 + 技能在手）。
      // 指令文本直接复用产品模板：路径位于句末，避免「<路径> 小说」相邻被模型误读成路径的一部分。
      const importInstruction = C().novelImport.assistantTemplate.replaceAll('{sources}', () => join(externalDir, '稿'))
      const outcome = await session.prompt(`/import-novel ${importInstruction}`)
      outcomeText = outcome.text
      log(`车道=${lane} 工具调用序：${toolCalls.join(' → ')}`)
      log(`模型收尾文本：${outcomeText.slice(0, 600)}`)
      expect(outcome.interrupted).toBe(false)
    } finally {
      unsubscribe()
      await session.dispose()
    }

    // ① 三工具链真被调用（模型没有绕开技能自行写文件）
    expect(toolCalls).toContain('import_novel')
    expect(toolCalls).toContain('import_place')
    expect(toolCalls).toContain('import_finish')

    // ② 四件产物落盘：台账 / 候选表 / 计划（模型产出）/ 搬运校验（程序产出）
    const novelRoot = await findNewNovelRoot(novelsBefore)
    expect(novelRoot).not.toBeNull()
    const importDir = join(novelRoot!, '资料库', '导入原稿')
    for (const name of ['清单.json', '章节候选.json', '搬运计划.json', '搬运校验.json']) {
      expect(existsSync(join(importDir, name)), `缺少 ${name}`).toBe(true)
    }
    // 原件全量镜像保留来源目录结构
    expect(existsSync(join(importDir, '原件', '稿', '第一卷', 'chapter-01.txt'))).toBe(true)
    expect(existsSync(join(importDir, '原件', '稿', '设定.md'))).toBe(true)

    // ③ 正文逐字复核（禁止镀金的机械验证）：正文段落必须能在源稿里逐行找到
    const bodyFiles = await collectFiles(join(novelRoot!, '正文'), '.txt')
    log(`正文落盘：${bodyFiles.join('、') || '(空)'}`)
    expect(bodyFiles.length).toBeGreaterThan(0)
    const sourceLines = normalizedLines(`${CHAPTER_ONE}\n${CHAPTER_TWO}\n`)
    for (const file of bodyFiles) {
      const written = await readFile(file, 'utf-8')
      const lines = normalizedLines(written)
      // 首行是宿主装配的标题行（第N章 标题），其余段落逐行必须在源稿里逐字出现
      expect(lines[0]).toMatch(/^第\d+章 /)
      for (const line of lines.slice(1)) {
        expect(sourceLines, `正文出现源稿里没有的行：${line}`).toContain(line)
      }
    }
    // 设计稿逐字搬运（原文一字不改）：目标目录与文件名由模型裁决，故按内容在全设计层里找
    const designFiles = await collectFiles(join(novelRoot!, '设计'), '.md').catch(() => [] as string[])
    const designTexts = await Promise.all(designFiles.map(file => readFile(file, 'utf-8').catch(() => '')))
    expect(designTexts.some(text => text.includes('深夜网吧是这座城市最后的庇护所。')), `设计层未找到原稿设定（已落盘：${designFiles.join('、') || '无'}）`).toBe(true)

    // ④ 书名由计划回写（不是占位名），导入态收口（可进入工作空间）
    const records = JSON.parse(await readFile(join(appConfigDir, 'config.json'), 'utf-8')) as {
      novels: Array<{ id: string; name: string; importState?: string }>
    }
    const record = records.novels.find(item => join(workspaceRoot, item.id) === novelRoot)
    log(`记录：${JSON.stringify(record ?? null)}`)
    expect(record?.name ?? '').not.toContain('匿名小说')
    expect(record?.importState).toBeUndefined()
    const plan = JSON.parse(await readFile(join(importDir, '搬运计划.json'), 'utf-8')) as { title?: string }
    expect(record?.name).toBe(plan.title)
  })
})