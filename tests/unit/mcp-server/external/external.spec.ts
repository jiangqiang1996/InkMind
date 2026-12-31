/**
 * 统一 MCP 工具集的单元覆盖（无内置模型、全部绝对路径）：
 * 直接在真实临时工作空间上调用能力执行体，覆盖建书/路径/格式/校验/导入/关系图/提示词。
 * 协议层由 tests/integration/external-mcp.spec.ts 覆盖；本文件只验证能力本身与格式规范。
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const workspaceState = vi.hoisted(() => ({ root: '' }))
vi.mock('../../../../src/main/fs/workspace-init', () => ({
  getWorkspaceRoot: async () => (workspaceState.root ? workspaceState.root : null),
  getAppConfigPath: () => `${workspaceState.root}/.inkmind/app.json`,
}))

const fsEdgeState = vi.hoisted(() => ({
  failReaddirSuffix: '',
  failLstatSuffix: '',
  nonFileSuffix: '',
  failReadFileSuffix: '',
}))
vi.mock('node:fs/promises', async (importOriginal) => {
  const mod = await importOriginal<typeof import('node:fs/promises')>()
  const normalized = (target: unknown): string => {
    const text = typeof target === 'string' ? target : target instanceof URL ? target.pathname : String(target)
    return text.replace(/\\/g, '/')
  }
  const matches = (target: unknown, suffix: string): boolean => suffix !== '' && normalized(target).endsWith(suffix)
  const originalReaddir = mod.readdir as unknown as (...args: unknown[]) => Promise<unknown>
  const originalLstat = mod.lstat as unknown as (...args: unknown[]) => Promise<unknown>
  const originalStat = mod.stat as unknown as (...args: unknown[]) => Promise<unknown>
  const originalReadFile = mod.readFile as unknown as (...args: unknown[]) => Promise<unknown>
  return {
    ...mod,
    readdir: (async (...args: unknown[]) => {
      if (matches(args[0], fsEdgeState.failReaddirSuffix)) throw new Error('模拟目录不可读')
      return originalReaddir(...args)
    }) as unknown as typeof mod.readdir,
    lstat: (async (...args: unknown[]) => {
      if (matches(args[0], fsEdgeState.failLstatSuffix)) throw new Error('模拟 lstat 失败')
      return originalLstat(...args)
    }) as unknown as typeof mod.lstat,
    stat: (async (...args: unknown[]) => {
      if (matches(args[0], fsEdgeState.nonFileSuffix)) {
        return { isFile: () => false, isDirectory: () => false, size: 0 } as unknown as Awaited<ReturnType<typeof mod.stat>>
      }
      return originalStat(...args)
    }) as unknown as typeof mod.stat,
    readFile: (async (...args: unknown[]) => {
      if (matches(args[0], fsEdgeState.failReadFileSuffix)) throw new Error('模拟读取章节失败')
      return originalReadFile(...args)
    }) as unknown as typeof mod.readFile,
  }
})

const flavorState = vi.hoisted(() => ({ available: true }))
vi.mock('../../../../src/main/skills/body-inspect-context', () => ({
  resolveFlavorLexicons: vi.fn(async () => ({
    get: () => flavorState.available
      ? {
        available: true,
        lexicon: { hitsPer1000Max: 5, maxIssuesPerFile: 20, phrases: [{ word: '仿佛', suggestion: '删掉' }], frequent: [] },
      }
      : undefined,
  })),
  traditionalCharSet: vi.fn(async () => new Set<string>()),
}))

const { C, setAppConstants } = await import('../../../../src/shared/app-config.js')
const { externalCapabilities } = await import('../../../../src/main/mcp-server/external/capabilities.js')
const { buildExternalInstructions } = await import('../../../../src/main/mcp-server/external/instructions.js')
const { createExternalMcpServer } = await import('../../../../src/main/mcp-server/external/index.js')
const { externalPromptSpecs, externalPromptNames, registerExternalPrompts, renderWorkflow } = await import('../../../../src/main/mcp-server/external/prompts.js')
const { formatSpec, formatSpecKinds } = await import('../../../../src/main/mcp-server/external/format-specs.js')
const { parseMindmap } = await import('../../../../src/shared/mindmap-format.js')
const { countWords } = await import('../../../../src/shared/word-count.js')
const { parseTimeline } = await import('../../../../src/shared/timeline-format.js')
const { readCharacterCard } = await import('../../../../src/shared/character-card-format.js')
const { effectiveScriptRanges } = await import('../../../../src/shared/script-format.js')

let root = ''
const baseConstants = C()

function tool(name: string) {
  const found = externalCapabilities.find(item => item.name === name)
  if (!found) throw new Error(`缺少工具 ${name}`)
  return found
}

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'inkmind-external-unit-'))
  await mkdir(join(root, '.inkmind'), { recursive: true })
  await writeFile(join(root, '.inkmind', 'app.json'), '{"novels":[]}', 'utf-8')
  await writeFile(join(root, '.inkmind', 'writing-params.json'), JSON.stringify({
    schemaVersion: 1,
    params: { 'novel.chapterWords': { min: 1, max: 100 } },
  }), 'utf-8')
  workspaceState.root = root
})

/** 写入/损坏全局写作参数 JSON（模拟读取异常回退出厂默认） */
async function writeGlobalChapterParams(value: unknown): Promise<void> {
  await writeFile(join(root, '.inkmind', 'writing-params.json'), typeof value === 'string' ? value : JSON.stringify(value), 'utf-8')
}

afterAll(() => {
  // 临时目录由 OS 清理；本测试不持有跨用例状态
})

describe('统一 MCP 能力集', () => {
  it('工具面不含内置模型/代理对话/版本工具，但含完整文件 IO', () => {
    const names = externalCapabilities.map(item => item.name)
    expect(new Set(names).size, '工具名不得重复').toBe(names.length)
    for (const forbidden of ['chat', 'chat_status', 'chat_abort', 'generate_image', 'list_versions', 'read_version_diff', 'rollback_version']) {
      expect(names, forbidden).not.toContain(forbidden)
    }
    for (const required of ['read_file', 'write_file', 'delete_path', 'get_memory', 'set_memory', 'list_agents', 'list_tools', 'get_settings', 'set_setting']) {
      expect(names, required).toContain(required)
    }
  })

  it('全局工具：建书、列书、选书、布局、指令、提示词、格式规范', async () => {
    const created = await tool('create_novel').run({ name: '单元测试书', author: '作者' }) as {
      novelId: string
      novelPath: string
      kind: string
      projectInstructionsPath: string
      context: { novelId: string }
    }
    expect(created.novelId).toBeTruthy()
    expect(created.kind).toBe('novel')
    expect(created.context.novelId).toBe(created.novelId)
    // 非法 kind 在创建前拒绝
    await expect(tool('create_novel').run({ kind: 'bogus' })).rejects.toThrow('kind 只能是')
    // 建剧本（独立项目）并基于小说复制参考资料
    const screenplay = await tool('create_screenplay').run({ name: '单元测试剧本', author: '作者', sourceNovelId: created.novelId }) as {
      novelId: string
      novelPath: string
      kind: string
    }
    expect(screenplay.kind).toBe('screenplay')
    expect(existsSync(join(screenplay.novelPath, '剧本'))).toBe(true)
    expect(existsSync(join(screenplay.novelPath, '正文'))).toBe(false)
    expect(existsSync(join(screenplay.novelPath, '资料库', '来源参考'))).toBe(true)
    // 剧本布局按剧本目录枚举（与小说同构：设计/总纲/集纲/剧本/伏笔/资料库）
    await mkdir(join(screenplay.novelPath, '剧本'), { recursive: true })
    await writeFile(join(screenplay.novelPath, '剧本', '0007-夜雨.script'), '〔集〕第7集 夜雨\n\n场1 内景 老宅 夜\n人物：沈砚\n△ 灯亮了。\n沈砚：是谁？\n', 'utf-8')
    const spLayout = await tool('get_novel_layout').run({ novelId: screenplay.novelId }) as {
      kind: string
      nextChapterNumber: number
      chapterCount: number
      volumes: string[]
      directories: Array<{ absPath: string }>
      screenplay?: { settingsPath: string; outlineBatch: number | null; outlineFileMode: 'per-episode' | 'per-batch' | null; ranges: { seconds?: { min: number; max: number } } }
    }
    expect(spLayout.kind).toBe('screenplay')
    expect(spLayout.chapterCount).toBe(1)
    expect(spLayout.nextChapterNumber).toBe(8)
    expect(spLayout.volumes).toEqual([])
    expect(spLayout.directories.some(entry => entry.absPath === join(screenplay.novelPath, '剧本'))).toBe(true)
    expect(spLayout.directories.some(entry => entry.absPath === join(screenplay.novelPath, '正文'))).toBe(false)
    expect(spLayout.directories.some(entry => entry.absPath === join(screenplay.novelPath, '集纲'))).toBe(true)
    expect(spLayout.directories.some(entry => entry.absPath === join(screenplay.novelPath, '总纲'))).toBe(true)
    expect(spLayout.directories.some(entry => entry.absPath === join(screenplay.novelPath, '卷纲'))).toBe(false)
    expect(spLayout.screenplay?.settingsPath).toBe(join(screenplay.novelPath, '设计/剧本设定/00-剧本设定.md'))
    expect(spLayout.screenplay?.outlineBatch).toBeNull()
    expect(spLayout.screenplay?.outlineFileMode).toBeNull()
    expect(spLayout.screenplay?.ranges).toEqual({ seconds: { min: 60, max: 120 } })
    // 剧本项目不得落回小说章节规划（否则会产出小说正文路径）
    await expect(tool('plan_chapter').run({ novelId: screenplay.novelId, title: '误用' })).rejects.toThrow('只服务小说项目')
    // create_novel 也支持 kind=screenplay 与跨类型来源；基于剧本建小说复制到 来源剧本
    await expect(tool('create_screenplay').run({ sourceNovelId: screenplay.novelId })).rejects.toThrow()
    const novelized = await tool('create_novel').run({
      name: '单元测试小说化', kind: 'novel', sourceNovelId: screenplay.novelId,
    }) as { novelId: string; novelPath: string; kind: string }
    expect(novelized.kind).toBe('novel')
    expect(existsSync(join(novelized.novelPath, '资料库', '来源参考'))).toBe(true)
    expect(existsSync(created.projectInstructionsPath)).toBe(true)

    const list = await tool('list_novels').run({}) as Array<{ id: string }>
    expect(list.map(item => item.id)).toContain(created.novelId)

    const resolved = await tool('resolve_novel').run({ query: '单元测试书' }) as { selected: { novelId: string } | null; needsChoice: boolean }
    expect(resolved.needsChoice).toBe(false)
    expect(resolved.selected?.novelId).toBe(created.novelId)

    // 空查询/多命中/无命中分支：不猜，返回候选或空列表
    const all = await tool('resolve_novel').run({}) as { needsChoice: boolean; matches: unknown[] }
    expect(all.needsChoice).toBe(true)
    expect(all.matches.length).toBeGreaterThan(0)
    const noMatch = await tool('resolve_novel').run({ query: '不存在的书名' }) as { selected: unknown; needsChoice: boolean }
    expect(noMatch.selected).toBeNull()
    expect(noMatch.needsChoice).toBe(false)

    await expect(tool('get_novel_layout').run({ novelId: 'not-exist' })).rejects.toThrow('小说不存在')

    const workspace = await tool('get_workspace_layout').run({}) as { workspaceRoot: string; novels: unknown[] }
    expect(workspace.workspaceRoot).toBe(root)
    expect(workspace.novels.length).toBeGreaterThan(0)

    const layout = await tool('get_novel_layout').run({ novelId: created.novelId }) as {
      nextChapterNumber: number
      chapterWords: { text: string }
      directories: unknown[]
    }
    expect(layout.nextChapterNumber).toBe(1)
    expect(layout.chapterWords.text).toBe('1-100')
    expect(layout.directories.length).toBeGreaterThan(0)

    // 写作参数直接读取工具：结构化 JSON 回执（数值/单位/来源），不依赖设定文档
    const wp = await tool('get_writing_params').run({ novelId: created.novelId }) as {
      ok: boolean
      scope: string
      kind: string
      params: Record<string, { min: number; max: number; unit: string; source: string }>
    }
    expect(wp).toMatchObject({ ok: true, scope: 'project', kind: 'novel' })
    expect(wp.params).toEqual({
      'novel.chapterWords': { min: 1, max: 100, unit: 'word', source: 'global' },
    })
    await expect(tool('get_writing_params').run({})).rejects.toThrow('小说')

    const instructions = await tool('get_instructions').run({ novelId: created.novelId, includeContent: true }) as {
      global: { path: string; exists: boolean; content?: string }
      project: { path: string; exists: boolean }
    }
    expect(instructions.project.path).toBe(created.projectInstructionsPath)
    expect(instructions.project.exists).toBe(true)
    expect(typeof instructions.global.path).toBe('string')

    const workflow = await tool('get_workflow').run({ workflow: 'inkmind_workspace_guide' }) as { text: string }
    expect(workflow.text).toContain('工作空间')
    expect(workflow.text).not.toContain('{{')
    await expect(tool('get_workflow').run({ workflow: 'nope' })).rejects.toThrow('未知流程')
    // 写作参数提供独立只读工具直接读取（结构化 JSON），不再要求模型从设定文档猜区间
    expect(externalCapabilities.map(item => item.name)).toContain('get_writing_params')

    for (const kind of formatSpecKinds) {
      const spec = await tool('get_format_spec').run({ kind, novelId: created.novelId, name: '示例' }) as {
        kind: string
        target: { dirAbs: string | null; exampleFileName: string }
        example: unknown
        prompt: string
        validation: { tool: string }
      }
      expect(spec.kind).toBe(kind)
      expect(spec.target.dirAbs).toBeTruthy()
      expect(spec.target.exampleFileName).toBeTruthy()
      expect(spec.prompt).toContain('validate_file')
      expect(spec.validation.tool).toBe('validate_file')
    }
  }, 60000)

  it('剧本项目：count_words 仅统计不设字数门槛，剧本口径以单集时长为唯一约束，项目设定覆盖全局区间', async () => {
    const screenplay = await tool('create_screenplay').run({ name: '剧本体检书' }) as { novelId: string; novelPath: string }
    const scriptContent = '〔集〕第1集 雨夜\n\n场1 内景 老宅 夜\n人物：沈砚\n△ 灯亮了。\n沈砚：是谁？\n'
    const d = C().dirNames
    const scriptPath = join(screenplay.novelPath, d.screenplayBody, '0001-雨夜.script')
    await mkdir(join(screenplay.novelPath, d.screenplayBody), { recursive: true })
    await writeFile(scriptPath, scriptContent, 'utf-8')
    const settingsPath = join(screenplay.novelPath, d.design, d.screenplaySettingsDir, d.screenplaySettingsFile)
    await writeFile(settingsPath, [
      '- 单集时长：1-120 秒',
      '- 单集字数：1-200',
      '- 每集场数：1-2',
      '- 大纲分组：每 3 集一纲',
      '- 集纲文件：每批一个',
    ].join('\n'), 'utf-8')
    // 生效时长只来自结构化 JSON 写作参数（设定文档里的旧数值不参与区间）
    await writeFile(join(screenplay.novelPath, '.inkmind', 'writing-params.json'), JSON.stringify({
      schemaVersion: 1,
      overrides: { 'screenplay.episodeSeconds': { min: 1, max: 120 } },
    }), 'utf-8')

    const layout = await tool('get_novel_layout').run({ novelId: screenplay.novelId }) as {
      screenplay?: { outlineBatch: number | null; outlineFileMode: 'per-episode' | 'per-batch' | null; ranges: { seconds?: { min: number; max: number } } }
    }
    expect(layout.screenplay?.outlineBatch).toBe(3)
    expect(layout.screenplay?.outlineFileMode).toBe('per-batch')
    expect(layout.screenplay?.ranges).toEqual({ seconds: { min: 1, max: 120 } })

    const count = await tool('count_words').run({ path: scriptPath }) as {
      words: number
      autoRange?: string
      range?: { min: number; max: number }
      screenplay?: unknown
    }
    expect(count.words).toBeGreaterThan(0)
    expect(count.autoRange).toBeUndefined()
    expect(count.range).toBeUndefined()
    expect(count.screenplay).toBeUndefined()

    const format = await tool('inspect_body').run({ path: scriptPath, mode: 'format' }) as {
      inspection: { blockers: unknown[]; script: { scenes: number; sceneDurations: unknown[] } }
      screenplay: { range: { ok: boolean; seconds: { actual: number } } }
    }
    expect(format.inspection.blockers).toEqual([])
    expect(format.inspection.script.scenes).toBe(1)
    expect(format.inspection.script.sceneDurations).toHaveLength(1)
    expect(format.screenplay.range.ok).toBe(true)
    expect(format.screenplay.range.seconds.actual).toBeGreaterThan(0)

    const validatedScript = await tool('validate_file').run({ path: scriptPath }) as {
      kind: string
      ok: boolean
      format?: { scenes?: number; range?: { ok: boolean } }
    }
    expect(validatedScript.kind).toBe('script')
    expect(validatedScript.ok, JSON.stringify(validatedScript)).toBe(true)
    expect(validatedScript.format?.scenes).toBe(1)
    expect(validatedScript.format?.range?.ok).toBe(true)

    const flavor = await tool('inspect_body').run({ path: scriptPath, mode: 'flavor' }) as {
      inspection?: { mode: string }
      screenplay: { range: { ok: boolean } }
    }
    expect(flavor.inspection?.mode).toBe('flavor')
  })

  it('export_script：单集与全剧真实导出 TXT/HTML，参数裁决与默认输出目录', async () => {
    const screenplay = await tool('create_screenplay').run({ name: '剧本导出书' }) as { novelId: string; novelPath: string }
    const d = C().dirNames
    const scriptDir = join(screenplay.novelPath, d.screenplayBody)
    await mkdir(scriptDir, { recursive: true })
    await writeFile(join(scriptDir, '0001-夜雨.script'), '〔集〕第1集 夜雨\n\n场1 内景 老宅 夜\n人物：沈砚\n> 雨点砸在窗棂上。\n沈砚（低声）：把灯点上。\n', 'utf-8')
    await writeFile(join(scriptDir, '0002-回声.script'), '〔集〕第2集 回声\n\n场1 内景 书房 日\n人物：顾秋\n顾秋：有人吗？\n', 'utf-8')

    // 单集 TXT：显式绝对输出路径
    const txtPath = join(screenplay.novelPath, '导出', '单集.txt')
    const txt = await tool('export_script').run({
      novelId: screenplay.novelId, format: 'txt', path: '剧本/0001-夜雨.script', outputPath: txtPath,
    }) as { ok: boolean; path: string; format: string; episodeCount: number; bytes: number }
    expect(txt).toMatchObject({ ok: true, path: txtPath, format: 'txt', episodeCount: 1 })
    expect(txt.bytes).toBeGreaterThan(0)
    expect(await readFile(txtPath, 'utf-8')).toContain('沈砚（低声）：把灯点上。')

    // 全剧 HTML：缺省输出到 <作品目录>/导出/，两集合并
    const html = await tool('export_script').run({ novelId: screenplay.novelId, format: 'html', all: true }) as {
      path: string
      episodeCount: number
    }
    expect(html.episodeCount).toBe(2)
    expect(html.path.startsWith(join(screenplay.novelPath, '导出'))).toBe(true)
    expect(await readFile(html.path, 'utf-8')).toContain('第2集 回声')

    // 参数裁决：path/all 二选一、格式白名单、作品必须存在、路径不得越出作品目录
    await expect(tool('export_script').run({ novelId: screenplay.novelId, format: 'txt' })).rejects.toThrow('path 与 all 只能二选一')
    await expect(tool('export_script').run({ novelId: screenplay.novelId, format: 'epub', all: true })).rejects.toThrow('format')
    await expect(tool('export_script').run({ novelId: 'not-exist', format: 'txt', all: true })).rejects.toThrow('作品不存在')
    await expect(tool('export_script').run({
      novelId: screenplay.novelId, format: 'txt', path: join(tmpdir(), '0001-越界.script'),
    })).rejects.toThrow('必须位于作品目录内')
  })

  it('小说清单按最近打开倒序（lastOpenedAt 不同）', async () => {
    const recordsPath = join(root, '.inkmind', 'app.json')
    const doc = JSON.parse(await readFile(recordsPath, 'utf-8')) as { novels: Array<{ id: string; lastOpenedAt: string | null }> }
    doc.novels[0].lastOpenedAt = '2026-01-01T00:00:00.000Z'
    await writeFile(recordsPath, JSON.stringify(doc), 'utf-8')
    await tool('create_novel').run({ name: '排序书' })
    const list = await tool('list_novels').run({}) as Array<{ id: string; lastOpenedAt: string | null }>
    expect(list[0].lastOpenedAt).toBe('2026-01-01T00:00:00.000Z')
    expect(list.some(item => item.lastOpenedAt === null)).toBe(true)
  })

  it('章节规划、正文校验、字数与体检', async () => {
    const [novel] = await tool('list_novels').run({}) as Array<{ id: string; path: string }>
    const plan = await tool('plan_chapter').run({ novelId: novel.id, title: '开端', chapterNumber: 1 }) as {
      chapter: { absPath: string; titleLine: string }
      bodyFormat: { paragraphIndent: string }
      chapterWords: { min: number; max: number }
    }
    expect(plan.chapter.titleLine).toContain('第1章')
    const body = `${plan.chapter.titleLine}\n\n${plan.bodyFormat.paragraphIndent}第一段正文。\n${plan.bodyFormat.paragraphIndent}第二段正文。\n`
    await mkdir(join(novel.path, C().dirNames.mainText), { recursive: true })
    await writeFile(plan.chapter.absPath, body, 'utf-8')

    const validated = await tool('validate_file').run({ path: plan.chapter.absPath }) as { ok: boolean; words: number; errors: string[] }
    expect(validated.ok, JSON.stringify(validated.errors)).toBe(true)
    expect(validated.words).toBeGreaterThan(0)

    // 段落之间出现空白行：MCP 校验必须拒绝（只有标题后允许一个空行）
    const blank = body.replace(`${plan.bodyFormat.paragraphIndent}第二段`, `\n${plan.bodyFormat.paragraphIndent}第二段`)
    await writeFile(plan.chapter.absPath, blank, 'utf-8')
    const blankValidated = await tool('validate_file').run({ path: plan.chapter.absPath }) as { ok: boolean; errors: string[] }
    expect(blankValidated.ok).toBe(false)
    expect(blankValidated.errors.join('\n')).toContain('正文格式')
    const checked = await tool('check_body_text').run({ path: plan.chapter.absPath, content: blank }) as {
      ok: boolean
      format?: { expectedContent: string }
    }
    expect(checked.ok).toBe(false)
    expect(checked.format?.expectedContent).not.toContain(`\n\n${plan.bodyFormat.paragraphIndent}第二段`)
    await writeFile(plan.chapter.absPath, body, 'utf-8')

    const count = await tool('count_words').run({ path: plan.chapter.absPath }) as {
      words: number
      chapterWords: { min: number; max: number; text: string }
      within: boolean
      autoRange: string
    }
    expect(count.words).toBe(validated.words)
    expect(count.chapterWords).toMatchObject({ min: 1, max: 100, text: '1-100' })
    expect(count.within).toBe(true)
    expect(count.autoRange).toBe('chapter')

    const format = await tool('inspect_body').run({ path: plan.chapter.absPath, mode: 'format' }) as { inspection: { mode: string; stats: { words: number } } }
    expect(format.inspection.mode).toBe('format')
    expect(format.inspection.stats.words).toBeGreaterThan(0)

    const flavor = await tool('inspect_body').run({ path: plan.chapter.absPath, mode: 'flavor' }) as { inspection?: { mode: string }; unavailable?: boolean }
    expect(flavor.inspection?.mode ?? (flavor.unavailable ? 'unavailable' : '')).toBe('flavor')

    flavorState.available = false
    const unavailable = await tool('inspect_body').run({ path: plan.chapter.absPath, mode: 'flavor' }) as { unavailable?: boolean }
    expect(unavailable.unavailable).toBe(true)
    flavorState.available = true

    const invalid = await tool('validate_file').run({ path: plan.chapter.absPath, kind: 'mindmap' }) as { ok: boolean; errors: string[] }
    expect(invalid.ok).toBe(false)
    expect(invalid.errors.length).toBeGreaterThan(0)

    // 文本格式（非正文/非角色卡）走 inspectText + countWords 分支
    const textPath = join(join(novel.path, C().dirNames.material), '笔记.md')
    await mkdir(join(novel.path, C().dirNames.material), { recursive: true })
    await writeFile(textPath, '一段普通资料。\n', 'utf-8')
    const textValid = await tool('validate_file').run({ path: textPath }) as { ok: boolean; words: number }
    expect(textValid.ok).toBe(true)
    expect(textValid.words).toBeGreaterThan(0)
  }, 60000)

  it('格式规范的全部 purpose 分支与非法 kind（路径均为绝对路径）', async () => {
    for (const purpose of ['worldview', 'character', 'outline', 'volume', 'chapter', 'research'] as const) {
      expect(formatSpec('mindmap', { novelPath: root, purpose }).target.dirAbs).toBeTruthy()
      expect(formatSpec('timeline', { novelPath: root, purpose }).target.dirAbs).toBeTruthy()
    }
    for (const kind of ['character-card', 'character-graph', 'chapter-body', 'chapter-outline', 'main-outline', 'volume-outline'] as const) {
      expect(formatSpec(kind, { novelPath: root }).target.dirAbs).toBeTruthy()
    }
    const [novel] = await tool('list_novels').run({}) as Array<{ id: string }>
    await expect(tool('get_format_spec').run({ kind: 'nope', novelId: novel.id })).rejects.toThrow('kind 必须是')
  })

  it('思维导图 / 时间轴 / 角色卡 / 关系图创建与校验', async () => {
    const [novel] = await tool('list_novels').run({}) as Array<{ id: string; path: string }>
    for (const kind of ['mindmap', 'timeline'] as const) {
      const spec = formatSpec(kind, { novelPath: novel.path, name: '示例' })
      const dir = spec.target.dirAbs!
      await mkdir(dir, { recursive: true })
      const path = join(dir, spec.target.exampleFileName)
      await writeFile(path, `${JSON.stringify(spec.example, null, 2)}\n`, 'utf-8')
      const parsed = kind === 'mindmap' ? parseMindmap(await readFile(path, 'utf-8')) : parseTimeline(await readFile(path, 'utf-8'))
      expect(parsed.ok).toBe(true)
      const result = await tool('validate_file').run({ path }) as { ok: boolean; errors: string[] }
      expect(result.ok, JSON.stringify(result.errors)).toBe(true)
    }

    const cardSpec = formatSpec('character-card', { novelPath: novel.path, name: '林舟' })
    await mkdir(cardSpec.target.dirAbs!, { recursive: true })
    const cardPath = join(cardSpec.target.dirAbs!, cardSpec.target.exampleFileName)
    await writeFile(cardPath, cardSpec.example as string, 'utf-8')
    const cardRead = readCharacterCard(await readFile(cardPath, 'utf-8'), '林舟')
    expect(cardRead.state).toBe('registered')
    const cardValid = await tool('validate_file').run({ path: cardPath }) as { ok: boolean; errors: string[] }
    expect(cardValid.ok, JSON.stringify(cardValid.errors)).toBe(true)

    const graphSpec = formatSpec('character-graph', { novelPath: novel.path, name: '人物关系' })
    const graphPath = join(graphSpec.target.dirAbs!, graphSpec.target.exampleFileName)
    await writeFile(graphPath, `${JSON.stringify(graphSpec.example, null, 2)}\n`, 'utf-8')
    await writeFile(join(graphSpec.target.dirAbs!, '苏晚.md'), '---\nid: su-wan\nname: 苏晚\n---\n\n苏晚。\n', 'utf-8')
    const graphValid = await tool('validate_file').run({ path: graphPath }) as { ok: boolean; errors: string[] }
    expect(graphValid.ok, JSON.stringify(graphValid.errors)).toBe(true)
    const graph = await tool('read_character_graph').run({ novelId: novel.id, relPath: graphPath }) as { ok: boolean; nodes: unknown[]; edges: unknown[] }
    expect(graph.ok).toBe(true)
    expect(graph.nodes.length).toBeGreaterThanOrEqual(2)
    expect(graph.edges.length).toBeGreaterThanOrEqual(1)
  }, 60000)

  it('导入置备 / 搬运 / 收口：不写版本、原稿与台账保留', async () => {
    await expect(tool('import_novel').run({ sources: [join(tmpdir(), 'inkmind-not-exist-原稿.txt')] })).rejects.toThrow('原稿路径不存在')
    const sourceDir = await mkdtemp(join(tmpdir(), 'inkmind-external-unit-src-'))
    const source = join(sourceDir, '原稿.txt')
    await writeFile(source, ['测试导入书', '第一章 开端', '第一段。', '第二章 继续', '第二段。', ''].join('\n'), 'utf-8')
    const staged = await tool('import_novel').run({ sources: [source] }) as {
      novelId: string
      novelPath: string
      sourceArchiveDir: string
      candidateFile: string
      planFile: string
    }
    expect(existsSync(staged.sourceArchiveDir)).toBe(true)
    const candidates = JSON.parse(await readFile(staged.candidateFile, 'utf-8')) as {
      files: Array<{ lines: number; candidates: Array<{ id: string; line: number }> }>
    }
    const file = candidates.files[0]
    const [first, second] = file.candidates
    const plan = {
      version: 1,
      title: '测试导入书',
      chapters: [
        { index: 1, title: '开端', startCandidate: first.id, endLine: second.line - 1 },
        { index: 2, title: '继续', startCandidate: second.id, endLine: file.lines },
      ],
      design: [],
    }
    await writeFile(staged.planFile, `${JSON.stringify(plan, null, 2)}\n`, 'utf-8')
    const placed = await tool('import_place').run({ novelId: staged.novelId, planPath: staged.planFile }) as { ok: boolean; chapterCount: number; failed: unknown[]; rejections: unknown[] }
    expect(placed.failed, JSON.stringify(placed.failed)).toEqual([])
    expect(placed.rejections, JSON.stringify(placed.rejections)).toEqual([])
    expect(placed.chapterCount).toBe(2)
    const finished = await tool('import_finish').run({ novelId: staged.novelId, outcome: 'done' }) as { ok: boolean; sourceArchiveDir: string }
    expect(finished.ok).toBe(true)
    expect(existsSync(finished.sourceArchiveDir)).toBe(true)
    expect(existsSync(join(staged.novelPath, '.inkmind', 'history'))).toBe(false)
  }, 90000)

  it('提示词元数据、instructions 与外部 MCP 服务装配', async () => {
    expect(new Set(externalPromptNames).size).toBe(externalPromptSpecs.length)
    const toolNames = new Set(externalCapabilities.map(item => item.name))
    const allTools = [...toolNames]
    for (const spec of externalPromptSpecs) {
      for (const toolName of spec.tools) expect(toolNames, `${spec.name} -> ${toolName}`).toContain(toolName)
      // 声明的工具元数据必须与提示词正文实际引用的工具集一致，避免长期漂移
      const text = await renderWorkflow(spec.name)
      // 两侧排除文件扩展名/技能 slug 片段（如 .script、write-script、script-doctor），
      // 后缀排除 `:` 以免把能力参数键（如 run_skill_script 的 script: "..."）误当工具引用
      const mentioned = allTools.filter(tool => new RegExp(`(^|[^A-Za-z0-9_./-])${tool}([^A-Za-z0-9_:-]|$)`).test(text))
      expect([...new Set(spec.tools)].sort(), `${spec.name} 声明工具与正文引用不一致`).toEqual(mentioned.sort())
    }
    const instructions = await buildExternalInstructions()
    expect(instructions).toContain('墨灵统一 MCP 服务')
    expect(instructions).toContain('get_format_spec')
    // 通用 instructions 不硬编码小说专属格式与冲突优先级（由各作品项目 AGENTS.md 承载），版本历史口径须准确
    expect(instructions).not.toContain('世界观设定 > 角色设定 > 总纲 > 卷纲 > 章纲 > 正文/伏笔')
    expect(instructions).not.toContain('外部写入不记版本历史')
    expect(instructions).toContain('它们复用宿主格式装配、完整性闸门与版本快照；用 `write_file` 直接改写不留墨灵版本历史')
    expect(instructions).toContain('所有工具回执中的路径字段均为完整绝对路径')
    expect(instructions).toContain('不提供内置模型或代理对话')
    expect(instructions).toContain('create_screenplay')
    const server = await createExternalMcpServer('test', '1.0.0')
    expect(server).toBeTruthy()
    await server.close()
  })

  it('全部流程文件可渲染，且不出现内部模型/文件 IO/版本工具名', async () => {
    const forbidden = ['chat_status', 'chat_abort', 'chapter_write', 'chapter_commit', 'snapshot_files', 'list_versions', 'rollback_version', 'write_file', 'read_file', 'list_files', 'update_tool_bindings', 'create_skill', 'install_plugin']
    for (const spec of externalPromptSpecs) {
      const text = await renderWorkflow(spec.name)
      expect(text.length, spec.name).toBeGreaterThan(0)
      expect(text, spec.name).not.toContain('{{')
      for (const name of forbidden) expect(text, `${spec.name} 不应出现 ${name}`).not.toContain(name)
    }
  })

  it('写正文流程内嵌完整质量闭环：写前体检、落盘校验与 AI 味自查；可选参数不得内嵌进调用示例', async () => {
    const body = await renderWorkflow('inkmind_write_body')
    expect(body).toContain('check_body_text')
    expect(body).toContain('inspect_body')
    expect(body).toContain('"mode": "flavor"')
    expect(body).toContain('validate_file')
    expect(body).toContain('get_writing_params')
    expect(body).toContain('chapterWords')
    // 可选参数（如 volume）只能作为说明出现，不得内嵌进 JSON 调用示例——占位文本会被外部模型照抄进工具调用
    expect(body).not.toContain('"volume"')
    const golden = await renderWorkflow('inkmind_golden_three_chapters')
    expect(golden).toContain('inspect_body')
    const style = await renderWorkflow('inkmind_webnovel_style')
    expect(style).toContain('inspect_body')
    // 平台作家课堂的投稿前口径必须落到外部流程里，外部接入与内置技能同面
    expect(body).toContain('动笔前想清五件事')
    expect(body).toContain('章首不进现场就是失分')
    const deai = await renderWorkflow('inkmind_deai_flavor')
    expect(deai).toContain('基础硬伤清底')
    expect(deai).toContain('章尾升华')
    const check = await renderWorkflow('inkmind_consistency_guard')
    expect(check).toContain('前后设定矛盾')
    expect(check).toContain('金手指太万能')
    expect(check).toContain('基础文字硬伤')
  })

  it('章节上下文 / 卷 / 错误分支与格式差异', async () => {
    const resolvedNovel = await tool('resolve_novel').run({ query: '单元测试书' }) as { selected: { novelId: string; novelPath: string } | null }
    if (!resolvedNovel.selected) throw new Error('未找到单元测试书')
    const novel = { id: resolvedNovel.selected.novelId, path: resolvedNovel.selected.novelPath }
    const bodyDir = join(novel.path, C().dirNames.mainText)
    await mkdir(bodyDir, { recursive: true })
    // 四件上下文路径：总纲/卷纲/章纲各造一份，覆盖 planChapter 的映射回调
    await mkdir(join(novel.path, C().dirNames.mainOutline), { recursive: true })
    await writeFile(join(novel.path, C().dirNames.mainOutline, '总纲.md'), '# 总纲\n', 'utf-8')
    // .tl/.mind 形态与 .md 同权（大纲三目录走 listOutlineFiles 同一扩展名表，与 GUI/工作流车道同口径）
    await writeFile(join(novel.path, C().dirNames.mainOutline, '编年.tl'), '{"version":1,"marks":[],"events":[]}\n', 'utf-8')
    await mkdir(join(novel.path, C().dirNames.volumeOutline), { recursive: true })
    await writeFile(join(novel.path, C().dirNames.volumeOutline, '第一卷.md'), '# 第一卷\n', 'utf-8')
    await mkdir(join(novel.path, C().dirNames.chapterOutline), { recursive: true })
    await writeFile(join(novel.path, C().dirNames.chapterOutline, '0001-开端.md'), '# 第1章 开端\n', 'utf-8')
    // 仅 .mind 形态的章纲：.md 缺席时 .mind 必须顶上（大纲扩展名表三车道同源）
    await writeFile(join(novel.path, C().dirNames.chapterOutline, '0002-回忆.mind'), '{"version":1,"title":"第2章 回忆","children":[]}\n', 'utf-8')
    await writeFile(join(bodyDir, `0002-回忆${C().dirNames.bodyFileExt}`), '第2章 回忆\n\n　　回忆正文。\n', 'utf-8')
    // 已有第 1 章：补第 3 章，规划第 2 章可同时命中前后章分支
    await writeFile(join(bodyDir, `0003-后章${C().dirNames.bodyFileExt}`), '第3章 后章\n\n　　后章正文。\n', 'utf-8')
    const middle = await tool('plan_chapter').run({ novelId: novel.id, title: '中段', chapterNumber: 2 }) as {
      context: { previousBody: unknown; nextBody: unknown }
    }
    expect(middle.context.previousBody).toBeTruthy()
    expect(middle.context.nextBody).toBeTruthy()

    // 已有正文绝对路径分支
    const byPath = await tool('plan_chapter').run({
      novelId: novel.id,
      chapterPath: join(bodyDir, `0002-回忆${C().dirNames.bodyFileExt}`),
    }) as { chapter: { number: number }; context: { mainOutline: Array<{ absPath: string }>; chapterOutline: Array<{ absPath: string }> } }
    expect(byPath.chapter.number).toBe(2)
    // .tl 总纲与 .mind 章纲进入统一 MCP 的写作上下文（大纲扩展名表三车道同源；
    // 同 stem 同时有 .md 与 .mind 时按自然序取先者，单件语义不变）
    expect(byPath.context.mainOutline.map(item => item.absPath)).toContain(join(novel.path, C().dirNames.mainOutline, '编年.tl'))
    expect(byPath.context.chapterOutline.map(item => item.absPath))
      .toContain(join(novel.path, C().dirNames.chapterOutline, '0002-回忆.mind'))

    await expect(tool('plan_chapter').run({ novelId: novel.id, chapterPath: join(novel.path, '资料库', 'x.txt') })).rejects.toThrow('正文目录')
    await expect(tool('plan_chapter').run({ novelId: novel.id, title: '坏章号', chapterNumber: 0 })).rejects.toThrow('1 起的整数')
    await expect(tool('plan_chapter').run({ novelId: novel.id, title: '坏卷', volume: 'a/b' })).rejects.toThrow('单级目录名')
    await expect(tool('plan_chapter').run({ novelId: novel.id })).rejects.toThrow('需要章节标题')

    // 多卷：不传 volume 必须让用户选择
    for (const [volume, stem] of [['第一卷', '0001-甲'], ['第二卷', '0002-乙']] as const) {
      const dir = join(bodyDir, volume)
      await mkdir(dir, { recursive: true })
      await writeFile(join(dir, `${stem}${C().dirNames.bodyFileExt}`), `第1章 甲\n\n　　正文。\n`, 'utf-8')
    }
    await expect(tool('plan_chapter').run({ novelId: novel.id, title: '新章' })).rejects.toThrow('需要先确定卷')
    // 显式卷名 + 卷纲/章纲命中：覆盖四件路径映射回调
    await mkdir(join(novel.path, C().dirNames.chapterOutline, '第一卷'), { recursive: true })
    await writeFile(join(novel.path, C().dirNames.chapterOutline, '第一卷', '0003-卷章.md'), '# 第3章 卷章\n', 'utf-8')
    const withVolume = await tool('plan_chapter').run({ novelId: novel.id, title: '卷章', chapterNumber: 3, volume: '第一卷' }) as {
      context: { volumeOutline: unknown[]; chapterOutline: unknown[] }
    }
    expect(withVolume.context.volumeOutline.length).toBeGreaterThan(0)
    expect(withVolume.context.chapterOutline.length).toBeGreaterThan(0)

    // 关系图：不传 relPath 自动扫描；非法路径拒绝
    const graph = await tool('read_character_graph').run({ novelId: novel.id }) as { ok: boolean }
    expect(graph.ok).toBe(true)
    await expect(tool('read_character_graph').run({ novelId: novel.id, relPath: join(novel.path, 'x.txt') })).rejects.toThrow('.rel 结尾')

    // 文本格式、正文不在正文目录、完整性、装配差异、字数区间、.rel 非法字段
    const note = join(novel.path, C().dirNames.material, 'note.json')
    await mkdir(join(novel.path, C().dirNames.material), { recursive: true })
    await writeFile(note, '{"a":1}\n', 'utf-8')
    expect((await tool('validate_file').run({ path: note }) as { kind: string }).kind).toBe('text')
    await expect(tool('validate_file').run({ path: note, kind: 'mystery' })).rejects.toThrow('kind 必须是')

    // 角色设计目录下的纯 Markdown（无 front matter，如剧本种子 角色表.md）按 text 校验应通过；
    // 显式指定 character-card 时才按受管角色卡严格要求 front matter
    const plainCharacterDoc = join(novel.path, C().dirNames.design, C().dirNames.characterDesign, '角色表.md')
    await mkdir(join(novel.path, C().dirNames.design, C().dirNames.characterDesign), { recursive: true })
    await writeFile(plainCharacterDoc, '| 角色 | 定位 |\n| --- | --- |\n| 林舟 | 主角 |\n', 'utf-8')
    const plainValidated = await tool('validate_file').run({ path: plainCharacterDoc }) as { ok: boolean; kind: string; errors: string[] }
    expect(plainValidated.kind).toBe('text')
    expect(plainValidated.ok, JSON.stringify(plainValidated.errors)).toBe(true)
    const strictCard = await tool('validate_file').run({ path: plainCharacterDoc, kind: 'character-card' }) as { ok: boolean; errors: string[] }
    expect(strictCard.ok).toBe(false)
    expect(strictCard.errors.join('')).toContain('缺少受管 front matter')

    const outside = join(novel.path, C().dirNames.material, 'body.txt')
    await writeFile(outside, '第1章 外\n\n　　正文。\n', 'utf-8')
    expect((await tool('validate_file').run({ path: outside, kind: 'chapter-body' }) as { ok: boolean }).ok).toBe(false)

    const broken = join(bodyDir, `0009-坏字${C().dirNames.bodyFileExt}`)
    await writeFile(broken, '第9章 坏字\n\n　　\uFFFD坏了\n', 'utf-8')
    expect((await tool('validate_file').run({ path: broken }) as { ok: boolean }).ok).toBe(false)

    const malformed = join(bodyDir, `0010-格式${C().dirNames.bodyFileExt}`)
    await writeFile(malformed, '第10章 格式\n正文没有空行和缩进\n', 'utf-8')
    const malformedResult = await tool('validate_file').run({ path: malformed }) as { ok: boolean; format?: { firstMismatchLine: number } }
    expect(malformedResult.ok).toBe(false)
    expect(malformedResult.format?.firstMismatchLine).toBeGreaterThan(0)

    const long = join(bodyDir, `0011-长章${C().dirNames.bodyFileExt}`)
    await writeFile(long, `第11章 长章\n\n　　${'字'.repeat(150)}\n`, 'utf-8')
    expect((await tool('validate_file').run({ path: long }) as { ok: boolean }).ok).toBe(false)

    // 写作参数文件损坏：layout 与 count_words 都按出厂区间兜底（不阻断外部创作）
    await writeGlobalChapterParams('{broken')
    const fallbackLayout = await tool('get_novel_layout').run({ novelId: novel.id }) as { chapterWords: { text: string } }
    expect(fallbackLayout.chapterWords.text).toBe(C().writing.defaultChapterWords)
    await tool('validate_file').run({ path: long })
    const fallbackCount = await tool('count_words').run({ path: long }) as {
      chapterWords: { text: string }
      autoRange?: string
    }
    expect(fallbackCount.chapterWords.text).toBe(C().writing.defaultChapterWords)
    expect(fallbackCount.autoRange).toBe('chapter')
    await writeGlobalChapterParams({ schemaVersion: 1, params: { 'novel.chapterWords': { min: 1, max: 100 } } })

    const graphWithNodes = join(novel.path, C().dirNames.design, C().dirNames.characterDesign, '非法.rel')
    await writeFile(graphWithNodes, '{"version":1,"nodes":[],"exclude":[]}\n', 'utf-8')
    const graphResult = await tool('validate_file').run({ path: graphWithNodes }) as { ok: boolean; warnings: string[] }
    expect(graphResult.ok).toBe(true)
    expect(graphResult.warnings.join()).toContain('nodes')
  }, 60000)

  it('关系图目录扫描 / 单卷自动选择 / 显式卷名 / GRAPH_NOT_FOUND', async () => {
    // 导入书没有角色设计目录：无 relPath 时走 readdir 失败 → GRAPH_NOT_FOUND
    const imported = await tool('resolve_novel').run({ query: '测试导入书' }) as { selected: { novelId: string } | null }
    if (!imported.selected) throw new Error('未找到导入书')
    const notFound = await tool('read_character_graph').run({ novelId: imported.selected.novelId }) as { ok: boolean; code: string }
    expect(notFound.ok).toBe(false)
    expect(notFound.code).toBe('GRAPH_NOT_FOUND')

    // 角色设计目录存在但没有 .rel（有子目录）：递归扫描到底返回 null
    const empty = await tool('create_novel').run({ name: '空图书' }) as { novelId: string; novelPath: string }
    await mkdir(join(empty.novelPath, C().dirNames.design, C().dirNames.characterDesign, '空目录'), { recursive: true })
    const emptyGraph = await tool('read_character_graph').run({ novelId: empty.novelId }) as { ok: boolean; code: string }
    expect(emptyGraph.ok).toBe(false)
    expect(emptyGraph.code).toBe('GRAPH_NOT_FOUND')

    // 嵌套子目录里的 .rel：无 relPath 时必须递归找到
    const created = await tool('create_novel').run({ name: '图扫描书' }) as { novelId: string; novelPath: string }
    const graphDir = join(created.novelPath, C().dirNames.design, C().dirNames.characterDesign, '第一卷')
    await mkdir(graphDir, { recursive: true })
    await writeFile(join(graphDir, '人物.rel'), '{"version":1,"exclude":[]}\n', 'utf-8')
    const scanned = await tool('read_character_graph').run({ novelId: created.novelId }) as { ok: boolean; graphPath: string }
    expect(scanned.ok).toBe(true)
    expect(scanned.graphPath).toContain('人物.rel')

    // 单卷自动选择 + 显式卷名
    const single = await tool('create_novel').run({ name: '单卷书' }) as { novelId: string; novelPath: string }
    const singleVolumeDir = join(single.novelPath, C().dirNames.mainText, '第一卷')
    await mkdir(singleVolumeDir, { recursive: true })
    await writeFile(join(singleVolumeDir, `0001-甲${C().dirNames.bodyFileExt}`), '第1章 甲\n\n　　正文。\n', 'utf-8')
    const auto = await tool('plan_chapter').run({ novelId: single.novelId, title: '乙', chapterNumber: 2 }) as { chapter: { volume: string } }
    expect(auto.chapter.volume).toBe('第一卷')
    const explicit = await tool('plan_chapter').run({ novelId: single.novelId, title: '丙', chapterNumber: 3, volume: '第一卷' }) as { chapter: { volume: string } }
    expect(explicit.chapter.volume).toBe('第一卷')
  }, 60000)

  it('MCP Prompts 注册与回调：全局/小说级流程均可渲染', async () => {
    const registered: Array<{ name: string; callback: (args: Record<string, unknown>) => Promise<{ messages: Array<{ content: { text: string } }> }> }> = []
    const server = {
      registerPrompt: (name: string, _config: unknown, callback: (args: Record<string, unknown>) => Promise<{ messages: Array<{ content: { text: string } }> }>) => {
        registered.push({ name, callback })
      },
    }
    registerExternalPrompts(server as never)
    expect(registered.length).toBe(externalPromptSpecs.length)
    const create = await registered.find(item => item.name === 'inkmind_create_novel')!.callback({})
    expect(create.messages[0].content.text).toContain('create_novel')
    const write = await registered.find(item => item.name === 'inkmind_write_body')!.callback({})
    expect(write.messages[0].content.text).toContain('plan_chapter')
    expect(write.messages[0].content.text).not.toContain('{{')
    const again = await registered.find(item => item.name === 'inkmind_write_body')!.callback({})
    expect(again.messages[0].content.text).toBe(write.messages[0].content.text)
  })

  it('流程提示词不接受参数：缺省小说时由工具引导，文本本身保持静态', async () => {
    await expect(tool('get_novel_layout').run({})).rejects.toThrow('必须指定小说')
    const workflow = await renderWorkflow('inkmind_write_body')
    expect(workflow).toContain('resolve_novel')
    expect(workflow).toContain('list_novels')
    expect(workflow).not.toContain('{{')
    const prompt = await renderWorkflow('inkmind_create_novel')
    expect(prompt).toContain('create_novel')
    expect(prompt).not.toContain('{{')
  })

  it('整书统计：总计 / 卷聚合 / 逐章明细 / 卷过滤 / 上限', async () => {
    const created = await tool('create_novel').run({ name: '统计书' }) as { novelId: string; novelPath: string }
    const bodyDir = join(created.novelPath, C().dirNames.mainText)
    await mkdir(join(bodyDir, '第一卷'), { recursive: true })
    const writeRel = async (rel: string, text: string): Promise<void> => writeFile(join(created.novelPath, ...rel.split('/')), text, 'utf-8')
    await writeRel(`${C().dirNames.mainText}/0001-开篇${C().dirNames.bodyFileExt}`, '第1章 开篇\n\n　　正文。')
    await writeRel(`${C().dirNames.mainText}/第一卷/0002-卷章${C().dirNames.bodyFileExt}`, '第2章 卷章\n\n　　卷章正文。')
    await writeRel(`${C().dirNames.mainText}/第一卷/0003-又章${C().dirNames.bodyFileExt}`, '第3章 又章\n\n　　又章正文。')
    await writeRel(`${C().dirNames.mainText}/随手记.txt`, '随手记。')

    const stats = await tool('book_stats').run({ novelId: created.novelId }) as {
      ok: boolean
      totalWords: number
      chapterCount: number
      volumes: Array<{ name: string | null; chapterCount: number; words: number }>
      chapters: Array<{ number: number; title: string; volume: string | null; absPath: string; words: number }>
      chaptersTruncated: boolean
      skipped: Array<{ absPath: string; reason: string }>
    }
    expect(stats.ok).toBe(true)
    expect(stats.chapterCount).toBe(3)
    expect(stats.totalWords).toBe(stats.chapters.reduce((sum, chapter) => sum + chapter.words, 0))
    expect(stats.chapters.map(chapter => chapter.number)).toEqual([1, 2, 3])
    expect(stats.chapters[0].words).toBe(countWords('第1章 开篇\n\n　　正文。'))
    expect(stats.chapters[1].volume).toBe('第一卷')
    expect(stats.volumes.find(entry => entry.name === '第一卷')?.chapterCount).toBe(2)
    expect(stats.volumes.find(entry => entry.name === null)?.chapterCount).toBe(1)
    expect(stats.chaptersTruncated).toBe(false)
    expect(stats.skipped.some(item => item.absPath.includes('随手记'))).toBe(true)

    // 目录占位与超限文件：按 skipped 逐条回报，不中断整书统计
    await mkdir(join(bodyDir, '0009-目录.txt'), { recursive: true })
    await writeRel(`${C().dirNames.mainText}/0010-大文件.txt`, 'x'.repeat(64))
    const maxBytesBackup = C().bodyInspect.inspectMaxFileBytes
    C().bodyInspect.inspectMaxFileBytes = 16
    try {
      const skippedStats = await tool('book_stats').run({ novelId: created.novelId }) as {
        skipped: Array<{ absPath: string; reason: string }>
      }
      expect(skippedStats.skipped.some(item => item.reason.includes('超过单文件上限'))).toBe(true)
    } finally {
      C().bodyInspect.inspectMaxFileBytes = maxBytesBackup
    }

    const filtered = await tool('book_stats').run({ novelId: created.novelId, volume: '第一卷' }) as { chapterCount: number; volume: string | null; totalWords: number }
    expect(filtered.chapterCount).toBe(2)
    expect(filtered.volume).toBe('第一卷')
    expect(filtered.totalWords).toBe(stats.chapters.filter(chapter => chapter.volume === '第一卷').reduce((sum, chapter) => sum + chapter.words, 0))

    // 上限分支：正文文件数超过上限时结构化拒绝（提示按卷分批）
    setAppConstants({ ...baseConstants, mcpServer: { ...baseConstants.mcpServer, external: { ...baseConstants.mcpServer.external, bookStatsMaxChapters: 2 } } })
    try {
      await expect(tool('book_stats').run({ novelId: created.novelId })).rejects.toThrow('超过统计上限')
    } finally {
      setAppConstants(baseConstants)
    }
  }, 60000)

  it('正文写前体检：合法 / 格式差异带期望全文 / 非正文路径', async () => {
    const created = await tool('create_novel').run({ name: '体检书' }) as { novelId: string }
    const plan = await tool('plan_chapter').run({ novelId: created.novelId, title: '体检', chapterNumber: 21 }) as {
      chapter: { absPath: string; titleLine: string }
      bodyFormat: { paragraphIndent: string }
    }
    const good = `${plan.chapter.titleLine}\n\n${plan.bodyFormat.paragraphIndent}第一段正文。\n${plan.bodyFormat.paragraphIndent}第二段正文。\n`
    const passed = await tool('check_body_text').run({ path: plan.chapter.absPath, content: good }) as {
      ok: boolean
      words: number
      titleLine: string
      wordsRange: { min: number; max: number; text: string }
    }
    expect(passed.ok).toBe(true)
    expect(passed.titleLine).toBe(plan.chapter.titleLine)
    expect(passed.words).toBe(countWords(good))
    expect(passed.wordsRange.max).toBeGreaterThan(0)

    const bad = '第21章 体检\n没有空行直接写正文'
    const badResult = await tool('check_body_text').run({ path: plan.chapter.absPath, content: bad }) as {
      ok: boolean
      format?: { firstMismatchLine: number; expectedContent: string; expectedLine: string }
    }
    expect(badResult.ok).toBe(false)
    expect(badResult.format?.firstMismatchLine).toBeGreaterThan(0)
    expect(badResult.format?.expectedContent).toContain('第21章 体检')
    // 装配器把缺缩进的正文行归一为「两个全角空格缩进」的期望形态
    expect(badResult.format?.expectedContent).toContain('　　没有空行直接写正文')

    const [novel] = await tool('list_novels').run({}) as Array<{ path: string }>
    await expect(tool('check_body_text').run({ path: join(novel.path, C().dirNames.design, 'x.md'), content: '任意' })).rejects.toThrow('正文')
    await expect(tool('check_body_text').run({ path: plan.chapter.absPath, content: '   ' })).rejects.toThrow('content')
  }, 60000)

  it('小说文件发现：递归列出 / 跳过 .inkmind / 子目录 / 截断预算', async () => {
    const created = await tool('create_novel').run({ name: '发现书' }) as { novelId: string; novelPath: string }
    await mkdir(join(created.novelPath, C().dirNames.mainText), { recursive: true })
    await writeFile(join(created.novelPath, C().dirNames.mainText, `0001-甲${C().dirNames.bodyFileExt}`), '第1章 甲\n\n　　正文。', 'utf-8')
    await mkdir(join(created.novelPath, C().dirNames.design, C().dirNames.characterDesign), { recursive: true })
    await writeFile(join(created.novelPath, C().dirNames.design, C().dirNames.characterDesign, '林舟.md'), '---\nid: lin-zhou\nname: 林舟\n---\n\n林舟。\n', 'utf-8')
    await mkdir(join(created.novelPath, C().dirNames.material), { recursive: true })
    await writeFile(join(created.novelPath, C().dirNames.material, '参考.png'), 'binary-ish', 'utf-8')

    const listed = await tool('list_novel_files').run({ novelId: created.novelId }) as {
      ok: boolean
      fileCount: number
      truncated: boolean
      files: Array<{ absPath: string; bytes: number }>
    }
    expect(listed.ok).toBe(true)
    expect(listed.truncated).toBe(false)
    const abs = listed.files.map(file => file.absPath)
    expect(abs.some(path => path === join(created.novelPath, C().dirNames.mainText, `0001-甲${C().dirNames.bodyFileExt}`))).toBe(true)
    expect(abs.some(path => path.endsWith('林舟.md'))).toBe(true)
    expect(abs.some(path => path.endsWith('参考.png'))).toBe(true)
    expect(abs.every(path => !path.includes('.inkmind'))).toBe(true)
    expect(listed.files.every(file => file.bytes >= 0)).toBe(true)

    const scoped = await tool('list_novel_files').run({ novelId: created.novelId, dir: join(created.novelPath, C().dirNames.mainText) }) as { files: Array<{ absPath: string }> }
    expect(scoped.files.every(file => file.absPath.startsWith(join(created.novelPath, C().dirNames.mainText)))).toBe(true)

    // 小说根以绝对路径传入：列同一棵树，dir 也回传完整绝对路径
    const fromRoot = await tool('list_novel_files').run({ novelId: created.novelId, dir: created.novelPath }) as { ok: boolean; dir: string; files: Array<{ absPath: string }> }
    expect(fromRoot.ok).toBe(true)
    expect(fromRoot.dir).toBe(created.novelPath)
    expect(fromRoot.files.map(file => file.absPath).sort()).toEqual(listed.files.map(file => file.absPath).sort())

    setAppConstants({ ...baseConstants, mcpServer: { ...baseConstants.mcpServer, external: { ...baseConstants.mcpServer.external, fileListLimit: 2 } } })
    try {
      const truncated = await tool('list_novel_files').run({ novelId: created.novelId }) as { fileCount: number; truncated: boolean }
      expect(truncated.truncated).toBe(true)
      expect(truncated.fileCount).toBeGreaterThan(0)
      expect(truncated.fileCount).toBeLessThanOrEqual(2)
    } finally {
      setAppConstants(baseConstants)
    }

    await expect(tool('list_novel_files').run({ novelId: created.novelId, dir: '../outside' })).rejects.toThrow('dir 必须是')
    // 绝对路径但不在小说目录内：同样拒绝（不是「绝对路径一律放行」）
    await expect(tool('list_novel_files').run({ novelId: created.novelId, dir: join(created.novelPath, '..', 'outside-abs') })).rejects.toThrow('dir 必须是')
    await expect(tool('list_novel_files').run({ novelId: created.novelId, dir: join(created.novelPath, '不存在') })).rejects.toThrow('目录不存在')
    for (const dir of ['.inkmind', '.INKMIND', '集纲/.inkmind']) {
      await expect(tool('list_novel_files').run({ novelId: created.novelId, dir })).rejects.toThrow('.inkmind')
    }
  }, 60000)

  it('AGENTS.md 由工具读取：布局回执 / get_instructions 有内容；流程提示词保持静态', async () => {
    await writeFile(join(root, 'AGENTS.md'), '全局规则令牌 GLOBAL_RULE_TOKEN\n', 'utf-8')
    const created = await tool('create_novel').run({ name: '指令书' }) as { novelId: string; novelPath: string }
    await writeFile(join(created.novelPath, 'AGENTS.md'), '项目规则令牌 PROJECT_RULE_TOKEN\n', 'utf-8')

    const layout = await tool('get_novel_layout').run({ novelId: created.novelId }) as {
      instructions: { global: { exists: boolean; content?: string }; project: { exists: boolean; content?: string } }
    }
    expect(layout.instructions.global.exists).toBe(true)
    expect(layout.instructions.global.content).toContain('GLOBAL_RULE_TOKEN')
    expect(layout.instructions.project.content).toContain('PROJECT_RULE_TOKEN')

    const workflow = await tool('get_workflow').run({ workflow: 'inkmind_write_body' }) as { text: string }
    expect(workflow.text).toContain('get_instructions')
    expect(workflow.text).not.toContain('GLOBAL_RULE_TOKEN')
    expect(workflow.text).not.toContain('PROJECT_RULE_TOKEN')

    const globalOnly = await tool('get_workflow').run({ workflow: 'inkmind_create_novel' }) as { text: string }
    expect(globalOnly.text).not.toContain('GLOBAL_RULE_TOKEN')

    const instructions = await tool('get_instructions').run({ novelId: created.novelId }) as {
      global: { content?: string; path: string }
      project: { content?: string }
    }
    expect(instructions.global.content).toContain('GLOBAL_RULE_TOKEN')
    expect(instructions.project.content).toContain('PROJECT_RULE_TOKEN')
    const pathsOnly = await tool('get_instructions').run({ novelId: created.novelId, includeContent: false }) as { global: { content?: string; path: string } }
    expect(pathsOnly.global.content).toBeUndefined()
    expect(typeof pathsOnly.global.path).toBe('string')

    // 超限截断：全局 AGENTS.md 超过 instructionsInlineMaxChars 时带 truncated 标记且不超限
    await writeFile(join(root, 'AGENTS.md'), `${'长'.repeat(C().mcpServer.external.instructionsInlineMaxChars + 100)}\n`, 'utf-8')
    const truncatedLayout = await tool('get_novel_layout').run({ novelId: created.novelId }) as {
      instructions: { global: { truncated?: boolean; content?: string } }
    }
    expect(truncatedLayout.instructions.global.truncated).toBe(true)
    expect((truncatedLayout.instructions.global.content ?? '').length).toBeLessThanOrEqual(C().mcpServer.external.instructionsInlineMaxChars)
  }, 60000)



  it('技能三件套：列表（停用不出列）/ 读文件 / 执行声明脚本', async () => {
    const skillsDir = join(root, '.inkmind', C().paths.skillsDir)
    const skillDir = join(skillsDir, 'external-skill')
    await mkdir(join(skillDir, 'scripts'), { recursive: true })
    await writeFile(join(skillDir, 'SKILL.md'), '---\nname: 外部测试技能\ndescription: 外部模式技能面单测夹具。\n---\n\n测试技能正文。\n', 'utf-8')
    await writeFile(join(skillDir, 'skill.json'), JSON.stringify({ id: 'external-skill', scripts: [{ path: 'scripts/echo.mjs', pathArgs: { positionals: true } }], tools: ['read'] }), 'utf-8')
    await writeFile(join(skillDir, 'scripts', 'echo.mjs'), "const arg = process.argv[2] ?? ''\nconsole.log('ECHO_TOKEN:' + arg)\n", 'utf-8')
    await writeFile(join(skillDir, 'scripts', 'undeclared.mjs'), "console.log('nope')\n", 'utf-8')

    const disabledDir = join(skillsDir, 'hidden-skill')
    await mkdir(join(root, '.inkmind', 'agents'), { recursive: true })
    await mkdir(disabledDir, { recursive: true })
    await writeFile(join(disabledDir, 'SKILL.md'), '---\nname: 停用技能\ndescription: 已停用。\n---\n\n正文。\n', 'utf-8')
    await mkdir(join(disabledDir, 'scripts'), { recursive: true })
    await writeFile(join(disabledDir, 'skill.json'), JSON.stringify({ id: 'hidden-skill', scripts: [{ path: 'scripts/echo.mjs' }], tools: ['read'] }), 'utf-8')
    await writeFile(join(disabledDir, 'scripts', 'echo.mjs'), "console.log('HIDDEN')\n", 'utf-8')
    const { setSkillDisabled } = await import('../../../../src/main/skills/skills-manager.js')
    await setSkillDisabled(join(root, '.inkmind'), 'hidden-skill', true)

    const listed = await tool('list_skills').run({}) as {
      ok: boolean
      count: number
      skillsDir: string
      skills: Array<{ id: string; form: string; absPath: string; scripts: Array<{ absPath: string }>; internalTools: string[] }>
    }
    expect(listed.ok).toBe(true)
    const ids = listed.skills.map(skill => skill.id)
    expect(ids).toContain('external-skill')
    expect(ids).not.toContain('hidden-skill')
    const found = listed.skills.find(skill => skill.id === 'external-skill')!
    expect(found.form).toBe('dir')
    expect(found.absPath).toBe(skillDir)
    expect(found.scripts.map(script => script.absPath)).toContain(join(skillDir, 'scripts/echo.mjs'))
    expect(found.internalTools).toContain('read')

    const file = await tool('read_skill_file').run({ skillId: 'external-skill', path: 'SKILL.md' }) as { ok: boolean; absPath: string; content: string }
    expect(file.ok).toBe(true)
    expect(file.absPath).toBe(join(skillDir, 'SKILL.md'))
    expect(file.content).toContain('测试技能正文')
    await expect(tool('read_skill_file').run({ skillId: 'external-skill', path: '../outside.md' })).rejects.toThrow()

    const ran = await tool('run_skill_script').run({ skillId: 'external-skill', script: 'scripts/echo.mjs', args: ['统一 MCP'] }) as {
      ok: boolean
      scriptAbsPath: string
      exitCode: number
      stdout: string
    }
    expect(ran.scriptAbsPath).toBe(join(skillDir, 'scripts/echo.mjs'))
    expect(ran.exitCode).toBe(0)
    expect(ran.stdout).toContain('ECHO_TOKEN:统一 MCP')
    // 与内置 run_skill_script 同一权限裁决：配置目录不得被脚本读取
    await expect(tool('run_skill_script').run({ skillId: 'external-skill', script: 'scripts/echo.mjs', args: ['.inkmind/settings.yaml'] })).rejects.toThrow('配置目录')
    // 非边界类错误（脚本超时）由外层 catch 原样抛出
    await writeFile(join(skillDir, 'scripts', 'hang.mjs'), 'setInterval(() => {}, 1000)\n', 'utf-8')
    await writeFile(join(skillDir, 'skill.json'), JSON.stringify({
      id: 'external-skill',
      scripts: [{ path: 'scripts/echo.mjs', pathArgs: { positionals: true } }, { path: 'scripts/hang.mjs' }],
      tools: ['read'],
    }), 'utf-8')
    const prevScriptTimeout = C().skillScript.timeoutMs
    C().skillScript.timeoutMs = 30
    try {
      await expect(tool('run_skill_script').run({ skillId: 'external-skill', script: 'scripts/hang.mjs' })).rejects.toThrow('超时')
    } finally {
      C().skillScript.timeoutMs = prevScriptTimeout
    }

    await expect(tool('run_skill_script').run({ skillId: 'external-skill', script: 'scripts/undeclared.mjs' })).rejects.toThrow('声明')
    await expect(tool('read_skill_file').run({ skillId: 'hidden-skill', path: 'SKILL.md' })).rejects.toThrow('停用')
    await expect(tool('run_skill_script').run({ skillId: 'hidden-skill', script: 'scripts/echo.mjs' })).rejects.toThrow('停用')
    // 借道已授权技能穿越到停用技能包：脚本必须留在请求的技能包内
    await expect(tool('run_skill_script').run({ skillId: 'external-skill', script: '../hidden-skill/scripts/echo.mjs' })).rejects.toThrow('越出技能包目录')
    // 清单声明了脚本但磁盘缺失：realpath 失败按不可解析拒绝，不把英文 ENOENT 透给外部模型
    await expect(tool('run_skill_script').run({ skillId: 'external-skill', script: 'scripts/missing.mjs' })).rejects.toThrow('脚本不存在或无法解析')
    // 单文件技能没有可执行脚本目录
    await writeFile(join(skillsDir, 'single-skill.md'), '---\nname: 单文件技能\ndescription: 单文件形态。\n---\n\n正文。\n', 'utf-8')
    await expect(tool('run_skill_script').run({ skillId: 'single-skill', script: 'echo.mjs' })).rejects.toThrow('不是目录形态')
    await expect(tool('read_skill_file').run({ skillId: 'not-installed', path: 'SKILL.md' })).rejects.toThrow('不存在或未安装')
  }, 60000)

  it('边界分支：遍历/统计异常兜底、剧本校验错误与告警、剧本区间回退', async () => {
    // 有界树遍历：子目录 readdir 失败返回 false（不抛错、不截断）；lstat 失败字节记 0
    const walkNovel = await tool('create_novel').run({ name: '遍历异常书' }) as { novelId: string; novelPath: string }
    await mkdir(join(walkNovel.novelPath, '私有目录'), { recursive: true })
    await writeFile(join(walkNovel.novelPath, '私有目录', '隐藏.txt'), '内容', 'utf-8')
    await mkdir(join(walkNovel.novelPath, C().dirNames.material), { recursive: true })
    await writeFile(join(walkNovel.novelPath, C().dirNames.material, '幽灵字节.bin'), 'abc', 'utf-8')
    fsEdgeState.failReaddirSuffix = '/私有目录'
    try {
      const unreadable = await tool('list_novel_files').run({ novelId: walkNovel.novelId, dir: '私有目录' }) as {
        ok: boolean; fileCount: number; truncated: boolean; files: unknown[]
      }
      expect(unreadable).toMatchObject({ ok: true, fileCount: 0, truncated: false, files: [] })
    } finally {
      fsEdgeState.failReaddirSuffix = ''
    }
    fsEdgeState.failLstatSuffix = '幽灵字节.bin'
    try {
      const withGhost = await tool('list_novel_files').run({ novelId: walkNovel.novelId }) as {
        files: Array<{ absPath: string; bytes: number }>
      }
      const ghost = withGhost.files.find(file => file.absPath.endsWith('幽灵字节.bin'))
      expect(ghost).toBeDefined()
      expect(ghost?.bytes).toBe(0)
    } finally {
      fsEdgeState.failLstatSuffix = ''
    }

    // book_stats：stat 判定非普通文件与读取异常均进 skipped；写作参数读取失败回退默认
    const statsNovel = await tool('create_novel').run({ name: '统计异常书' }) as { novelId: string; novelPath: string }
    const statsBody = join(statsNovel.novelPath, C().dirNames.mainText)
    await mkdir(statsBody, { recursive: true })
    await writeFile(join(statsBody, '0001-正常.txt'), '第1章 正常\n\n　　正文。', 'utf-8')
    await writeFile(join(statsBody, '0091-非文件.txt'), '不会被当普通文件。', 'utf-8')
    await writeFile(join(statsBody, '0092-读失败.txt'), '读取会失败。', 'utf-8')
    fsEdgeState.nonFileSuffix = '0091-非文件.txt'
    fsEdgeState.failReadFileSuffix = '0092-读失败.txt'
    try {
      const skippedStats = await tool('book_stats').run({ novelId: statsNovel.novelId }) as {
        chapterCount: number
        skipped: Array<{ absPath: string; reason: string }>
      }
      expect(skippedStats.chapterCount).toBe(1)
      expect(skippedStats.skipped.some(item => item.absPath.includes('0091-非文件') && item.reason === '不是普通文件')).toBe(true)
      expect(skippedStats.skipped.some(item => item.absPath.includes('0092-读失败') && item.reason.includes('模拟读取章节失败'))).toBe(true)
    } finally {
      fsEdgeState.nonFileSuffix = ''
      fsEdgeState.failReadFileSuffix = ''
    }
    await writeGlobalChapterParams('{broken')
    try {
      const fallbackStats = await tool('book_stats').run({ novelId: statsNovel.novelId }) as { chapterWords: { text: string } }
      expect(fallbackStats.chapterWords.text).toBe(C().writing.defaultChapterWords)
    } finally {
      await writeGlobalChapterParams({ schemaVersion: 1, params: { 'novel.chapterWords': { min: 1, max: 100 } } })
    }

    // validate_file 对剧本：error 进 errors，warning 进 warnings；book_stats 只服务小说项目
    const badScriptNovel = await tool('create_screenplay').run({ name: '剧本校验书' }) as { novelId: string; novelPath: string }
    await expect(tool('book_stats').run({ novelId: badScriptNovel.novelId })).rejects.toThrow('book_stats 只服务小说项目')
    const badScriptBody = join(badScriptNovel.novelPath, C().dirNames.screenplayBody)
    await mkdir(badScriptBody, { recursive: true })
    const badScriptPath = join(badScriptBody, '0001-问题.script')
    await writeFile(badScriptPath, [
      '〔集〕第1集 问题',
      '',
      '场1 内景 房间 夜',
      '',
      '场1 内景 房间 日',
      '',
    ].join('\n'), 'utf-8')
    const validatedBad = await tool('validate_file').run({ path: badScriptPath }) as {
      kind: string; ok: boolean; errors: string[]; warnings: string[]
    }
    expect(validatedBad.kind).toBe('script')
    expect(validatedBad.ok).toBe(false)
    expect(validatedBad.errors.join('\n')).toContain('场号 1 重复')
    expect(validatedBad.warnings.join('\n')).toContain('没有动作或对白')

    // 剧本区间设置读取失败：布局与 validate_file/count_words 均按默认区间回退
    const rangeScreenplay = await tool('create_screenplay').run({ name: '剧本回退书' }) as { novelId: string; novelPath: string }
    const rangeBody = join(rangeScreenplay.novelPath, C().dirNames.screenplayBody)
    await mkdir(rangeBody, { recursive: true })
    const rangeScriptPath = join(rangeBody, '0001-回退.script')
    await writeFile(rangeScriptPath, '〔集〕第1集 回退\n\n场1 内景 房间 夜\n人物：甲\n> 灯亮。\n甲：谁？\n', 'utf-8')
    const expectedRanges = effectiveScriptRanges()
    // 项目写作参数文件为高版本不可识别：回退到工作空间默认/出厂默认（不崩、不覆盖）
    await mkdir(join(rangeScreenplay.novelPath, '.inkmind'), { recursive: true })
    await writeFile(join(rangeScreenplay.novelPath, '.inkmind', 'writing-params.json'), JSON.stringify({ schemaVersion: 99, overrides: {} }), 'utf-8')
    const fallbackLayout = await tool('get_novel_layout').run({ novelId: rangeScreenplay.novelId }) as {
      screenplay?: { ranges: unknown }
    }
    expect(fallbackLayout.screenplay?.ranges).toEqual(expectedRanges)

    const fallbackValidation = await tool('validate_file').run({ path: rangeScriptPath }) as {
      kind: string
      format?: { range?: { seconds: { min: number | null; max: number | null } } }
    }
    expect(fallbackValidation.kind).toBe('script')
    expect(fallbackValidation.format?.range?.seconds).toMatchObject({
      min: expectedRanges.seconds?.min ?? null,
      max: expectedRanges.seconds?.max ?? null,
    })

    const fallbackCount = await tool('count_words').run({ path: rangeScriptPath }) as {
      screenplay?: unknown
      words?: number
    }
    expect(fallbackCount.screenplay).toBeUndefined()
    expect(fallbackCount.words).toBeGreaterThan(0)
  }, 60000)
})
