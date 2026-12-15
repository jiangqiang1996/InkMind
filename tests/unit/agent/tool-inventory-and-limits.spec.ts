/**
 * 工具清册与写入规模闸门的承重契约（跨工具面的回归守卫）。
 *
 * 两条需求在此钉死，别处没有同等守卫：
 *   1. **工具清册**：57 个自研工具（17 + 39 + 1，与 tool-dispatch-matrix 同口径）在册且名字唯一。任何一次误删或重命名都会
 *      让「绑定表 × 注册表求交」静默从模型可见目录里滤掉它——没有报错、没有日志，
 *      只是模型永远看不到这个工具。逐工具行为见各自的 spec，本文件只管「还在不在、重不重名」。
 *   2. **「一次写完」**：文件创建/编辑工具不限行数、段落数、区间数。这里守两件事——
 *      常量与类型面不得把闸门加回来（constants.json / app-constants.ts 的缺席断言），
 *      以及真实规模下确实跑得通（500 段整章、100 区间补丁、20000 字单区间、3000 行整文件）。
 *      单段的畸形闸门（maxBlockChars）与连续拒收硬停（maxConsecutiveRejections）是刻意保留的，
 *      不属于「不限」范围。
 *
 * 字数口径（全文含章节标题行）在 `tests/unit/shared/body-inspect.spec.ts` +
 * `tests/unit/agent/{count-words-tool,dsh-tools-inspect-body}.spec.ts` 钉住；
 * 真实模型测试车道在 `tests/unit/scripts/real-model-lane.spec.ts` 钉住。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

vi.mock('electron', () => ({
  app: { getPath: vi.fn(() => '/fake/userData'), getAppPath: () => process.cwd() },
  ipcMain: { handle: vi.fn() },
  safeStorage: { isEncryptionAvailable: () => false },
  utilityProcess: { fork: vi.fn() },
  webContents: { getAllWebContents: () => [] },
}))

import * as dshTools from '../../../src/main/agent/dsh-tools'
import { createGetSelectionTool } from '../../../src/main/agent/selection-tool'
import { createWritingParamsTool } from '../../../src/main/tools/writing-params'
import * as globalTools from '../../../src/main/agent/global-tools'
import { createGlobalCapabilityTools } from '../../../src/main/agent/global-capability-tools'
import * as renameTools from '../../../src/main/agent/rename-tools'
import {
  beginChapterDraft,
  appendChapterBlocks,
  discardChapterDraft,
  patchChapterBody,
  writeWholeChapter,
} from '../../../src/main/agent/chapter-draft'
import { C } from '../../../src/shared/app-config'
import { Context } from '@deepseek-ai/cordis'
import { InkMindFileSystem } from '../../../src/main/agent/inkmind-fs'
import { rememberCallIdentity } from '../../../src/main/agent/fs-context'
import { INKMIND_DIR } from '../../../src/shared/protocol'
import { rmWithRetry } from '../../helpers/cleanup'

describe('工具清册（57 个自研工具在册且名字唯一；read/write/edit 已迁官方 dsh-tool-fs）', () => {
  it('17（dsh-tools）+ 39（global）+ 1（rename）= 57，名字无重复', () => {
    const dsh = [
      dshTools.createChapterWriteTool(),
      dshTools.createChapterBeginTool(), dshTools.createChapterAppendTool(), dshTools.createChapterCommitTool(),
      dshTools.createChapterPatchTool(), dshTools.createChapterAbortTool(), dshTools.createRunSkillScriptTool(),
      dshTools.createGenerateImageTool(), dshTools.createCountWordsTool(), dshTools.createInspectBodyTool(),
      dshTools.createGetCurrentFileTool(), createGetSelectionTool(), createWritingParamsTool(),
      dshTools.createCheckChapterTitlesTool(),
      dshTools.createScriptWriteTool(), dshTools.createScriptPatchTool(), dshTools.createScriptInspectTool(),
    ]
    const globals = [
      globalTools.createSaveDraftTool(), globalTools.createCreateNovelTool(), globalTools.createUpdateAppSettingsTool(),
      globalTools.createUpdateMcpConfigTool(), globalTools.createManageSkillsTool(), globalTools.createListNovelsTool(),
      globalTools.createDelegateTaskTool(), globalTools.createImportNovelTool(),
      globalTools.createImportPlaceTool(), globalTools.createImportFinishTool(),
      globalTools.createUpdateToolBindingsTool(), globalTools.createFactoryResetTool(),
      globalTools.createListPipelinesTool(), globalTools.createCreatePipelineTool(),
      globalTools.createRunPipelineTool(), globalTools.createPipelineStatusTool(),
      // 工作空间级能力工具（与对外 MCP 同一份能力清单）
      ...createGlobalCapabilityTools(),
    ]
    const all = [...dsh, ...globals, renameTools.createRenameScanTool()]
    expect([dsh.length, globals.length]).toEqual([17, 39])
    expect(all).toHaveLength(57)
    const names = all.map(tool => tool.name)
    expect(new Set(names).size, `工具名重复：${names.filter((n, i) => names.indexOf(n) !== i).join('、')}`).toBe(57)
  })

  it('工具清册与出厂绑定表的可用子集自洽（绑定表里的自研名都能找到定义）', () => {
    const all = [
      dshTools.createChapterWriteTool(),
      dshTools.createChapterBeginTool(), dshTools.createChapterAppendTool(), dshTools.createChapterCommitTool(),
      dshTools.createChapterPatchTool(), dshTools.createChapterAbortTool(), dshTools.createRunSkillScriptTool(),
      dshTools.createGenerateImageTool(), dshTools.createCountWordsTool(), dshTools.createInspectBodyTool(),
      dshTools.createGetCurrentFileTool(), createGetSelectionTool(), createWritingParamsTool(),
      dshTools.createCheckChapterTitlesTool(),
      dshTools.createScriptWriteTool(), dshTools.createScriptPatchTool(), dshTools.createScriptInspectTool(),
      globalTools.createSaveDraftTool(), globalTools.createCreateNovelTool(), globalTools.createUpdateAppSettingsTool(),
      globalTools.createUpdateMcpConfigTool(), globalTools.createManageSkillsTool(), globalTools.createListNovelsTool(),
      globalTools.createDelegateTaskTool(), globalTools.createImportNovelTool(),
      globalTools.createImportPlaceTool(), globalTools.createImportFinishTool(),
      globalTools.createUpdateToolBindingsTool(), globalTools.createFactoryResetTool(),
      globalTools.createListPipelinesTool(), globalTools.createCreatePipelineTool(),
      globalTools.createRunPipelineTool(), globalTools.createPipelineStatusTool(),
      // 工作空间级能力工具（与对外 MCP 同一份能力清单）
      ...createGlobalCapabilityTools(),
      renameTools.createRenameScanTool(),
    ]
    const defined = new Set(all.map(tool => tool.name))
    const bindings = JSON.parse(
      readFileSync(new URL('../../../defaults/agents/tool-bindings.json', import.meta.url), 'utf-8'),
    ) as { bindings: Record<string, string[]> }
    expect(defined).toContain('inspect_body')
    expect(defined).toContain('count_words')
    // 绑定表引用的自研工具名必须都有定义（官方工具、MCP 通配与内置 MCP 服务工具不在此断言范围）
    const official = new Set([
      // read_image 同属官方 dsh-tool-fs 套件（仅在 attachments 挂载时注册，绑定面见出厂绑定表）
      'read', 'write', 'edit', 'read_image', 'ask_user_question', 'skill', 'subagent', 'fork_subagent', 'get_goal', 'create_goal', 'update_goal',
      'pwsh', 'bash', 'web_search', 'web_fetch', 'platform_search', 'advanced_search',
      'free_search_test', 'multi_search', 'video_search',
      'weather', 'research', 'cache_search', 'domain_search',
      // 官方 workflow 编排工具（dsh-tool-workflow；工具名真源 constants dsh.workflow.toolName）
      C().dsh.workflow.toolName,
    ])
    // 内置工具（降得快 humanize_text / 朱雀检测 detect_ai_text）的模型侧工具名真源 =
    // constants builtinTools 段：宿主自实现，不在本仓 dsh-tools 的自研清册里
    const builtinTools = new Set(C().builtinTools.tools.map(tool => tool.toolName))
    const orphan = Object.values(bindings.bindings).flat()
      .filter(name => !official.has(name) && !defined.has(name) && !builtinTools.has(name))
    expect(orphan, `绑定表引用了未定义的工具：${orphan.join('、')}`).toEqual([])
  })

  it('count_words 与 inspect_body 的参数面按职责分离（字数模式不再重复）', () => {
    const propsOf = (tool: unknown): string[] =>
      Object.keys((tool as { parameters: { properties: Record<string, unknown> } }).parameters.properties)
    const count = dshTools.createCountWordsTool()
    const inspect = dshTools.createInspectBodyTool()

    expect(propsOf(count)).toEqual(expect.arrayContaining(['path', 'min', 'max']))
    // path 升为必填（此前靠工具体兜，Schema 层无语义）
    const required = (count as unknown as { parameters: { required?: string[] } }).parameters.required ?? []
    expect(required).toContain('path')

    expect(propsOf(inspect)).toEqual(expect.arrayContaining(['paths', 'mode']))
    expect(propsOf(inspect)).not.toContain('min')
    expect(propsOf(inspect)).not.toContain('max')
    expect(propsOf(inspect)).not.toContain('max_hits_per_1000')
  })
})

describe('「一次写完」闸门不得回归（常量与类型面缺席断言）', () => {
  it('constants.json 不含被删的四道闸门与 chapterPatch 配置段', () => {
    const constants = readFileSync(join(process.cwd(), 'defaults', 'constants.json'), 'utf-8')
    for (const key of ['maxBlocksPerCall', 'maxBlocksPerDraft', 'maxRangesPerCall', 'maxRangeChars', '"chapterPatch"']) {
      expect(constants, `constants.json 重新出现 ${key}（「一次写完」禁止段数/区间数闸门）`).not.toContain(key)
    }
    // 刻意保留的两道闸门必须在册（防止「顺手全删」把必要防线也删掉）
    expect(constants).toContain('maxBlockChars')
    expect(constants).toContain('maxConsecutiveRejections')
  })

  it('app-constants.ts 不含 ChapterPatchConfig 与段数闸门字段', () => {
    const iface = readFileSync(join(process.cwd(), 'src', 'shared', 'app-constants.ts'), 'utf-8')
    expect(iface).not.toContain('ChapterPatchConfig')
    expect(iface).not.toContain('maxBlocksPerCall')
    expect(iface).not.toContain('maxBlocksPerDraft')
    expect(iface).not.toContain('maxRangesPerCall')
    expect(iface).not.toContain('maxRangeChars')
    // 保留的两道闸门字段仍在（chapterDraft 段未整个消失）
    expect(iface).toContain('maxBlockChars')
    expect(iface).toContain('maxConsecutiveRejections')
  })

  it('inspect_body 的 AI 味阈值无调用侧覆盖入口（阈值唯一真源 = 词库）', () => {
    const src = readFileSync(join(process.cwd(), 'src', 'shared', 'pipeline', 'body-inspect.ts'), 'utf-8')
    // 死字段 maxHitsPer1000 已删（流水线判定项自带的阈值在 checks.ts 内自行比对，不经本模块）
    expect(src).not.toContain('maxHitsPer1000')
    // 段落重组函数 bodyText 已删（注释提及历史允许，故查定义与调用形态）
    expect(src).not.toMatch(/function\s+bodyText\s*\(/)
    const codeOnly = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '')
    expect(codeOnly).not.toMatch(/(?<![a-zA-Z])bodyText\s*\(/)
  })
})

describe('「一次写完」真实规模跑得通（不限行数/段落数/区间数）', () => {
  let cwd = ''
  const NOVEL = 'n-verify-022'
  const BODY = `${C().dirNames.mainText}/0001-开端.txt`
  const owner = (): { novelId: string; cwd: string; ownerTaskId: string } => ({ novelId: NOVEL, cwd, ownerTaskId: 't1' })

  beforeEach(async () => {
    cwd = await mkdtemp(join(tmpdir(), 'inkmind-verify-022-'))
    await mkdir(join(cwd, C().dirNames.mainText), { recursive: true })
  })
  afterEach(async () => {
    await rmWithRetry(cwd)
  })

  it('chapter_write：500 段整章一次写入成功（旧 maxBlocksPerDraft=200 会整篇拒收）', async () => {
    const blocks = ['第1章 起风', ...Array.from({ length: 500 }, (_, i) => `第${i + 2}段内容。`)]
    const written = await writeWholeChapter(owner(), BODY, blocks.join('\n'), { agentId: 'writer', taskId: 't1' })
    expect(written.ok).toBe(true)
    if (!written.ok) throw new Error(written.reason)
    expect(written.blocks).toBe(501)
  })

  it('chapter_append：500 段一次提交全部受理（旧 maxBlocksPerCall/PerDraft=200 会整次拒收）', async () => {
    const begun = beginChapterDraft(owner(), owner(), BODY)
    expect(begun.ok).toBe(true)
    if (!begun.ok) throw new Error(begun.reason)
    const blocks = ['第1章 起风', ...Array.from({ length: 499 }, (_, i) => `第${i + 2}段。`)]
    const outcome = appendChapterBlocks(begun.draftId, blocks, owner())
    expect(outcome.ok).toBe(true)
    if (!outcome.ok) throw new Error(outcome.reason)
    expect(outcome.acceptedCount).toBe(500)
    discardChapterDraft(begun.draftId, owner())
  })

  it('chapter_patch：100 个区间 + 单区间 20000 字一次成功（旧 maxRanges=20 / maxRangeChars=8000 会拒）', async () => {
    const paragraphs = Array.from({ length: 100 }, (_, i) => `　　原第${i + 1}段。`)
    await writeFile(join(cwd, BODY), `第1章 起风\n\n${paragraphs.join('\n')}\n`, 'utf-8')
    const patches = Array.from({ length: 100 }, (_, i) => ({
      startLine: 3 + i,
      endLine: 3 + i,
      text: i === 0 ? '长'.repeat(20_000) : `改后第${i + 1}段。`,
    }))
    const patched = await patchChapterBody(owner(), BODY, patches, { agentId: 'writer', taskId: 't1' })
    expect(patched.ok).toBe(true)
    if (!patched.ok) throw new Error(patched.reason)
    expect(patched.patched).toBe(100)
  })

  it('write 车道（官方工具经 InkMindFileSystem 提供方）：3000 行整文件一次写入（不限行数）', async () => {
    const ctx = new Context()
    const fsProvider = new InkMindFileSystem(ctx, { diffBasisMaxBytes: 10 * 1024 * 1024 })
    const written: Array<{ relPath: string; content: string }> = []
    const signal = new AbortController().signal
    rememberCallIdentity(signal, {
      agentId: 'writer',
      cwd,
      agentDir: join(cwd, INKMIND_DIR),
      scope: { novelId: NOVEL, sessionId: 's', taskId: 't', hostSurface: 'novel' },
      allowedTools: ['write'],
      onWrite: async (req: { relPath: string; content: string }) => { written.push(req) },
    } as never)
    const content = Array.from({ length: 3000 }, (_, i) => `第 ${i + 1} 行`).join('\n')
    const target = await fsProvider.resolve('总纲/00-总纲.md', { cwd, signal })
    const outcome = await fsProvider.writeText(target, content, undefined, signal)
    expect(outcome.after).toBe(content)
    expect(written).toHaveLength(1)
    expect(written[0].content.split('\n')).toHaveLength(3000)
  })

  it('描述面已声明「不限」且不再教模型分批（避免模型自我限流）', () => {
    expect(dshTools.createChapterWriteTool().description).toContain('段落数与篇幅不限')
    expect(dshTools.createChapterPatchTool().description).toContain('区间数与替换文本长度不限')
    expect(dshTools.createChapterAppendTool().description).toContain('段数不限')
    expect(dshTools.createCountWordsTool().description).toContain('章节标题行计入')
  })
})
