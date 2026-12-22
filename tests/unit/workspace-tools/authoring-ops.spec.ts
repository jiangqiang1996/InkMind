// MCP 创作事务适配执行体（workspace-tools/authoring-ops）单测：
// 剧本事务 / 章节事务 / 字数 / 正文体检 / 标题查重 / 草稿保存走真实临时工作空间与真实事务模块。
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises'
import { existsSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { rmWithRetry } from '../../helpers/cleanup'
import { INKMIND_DIR } from '../../../src/shared/protocol.js'

const state = vi.hoisted(() => ({
  root: '',
  chapterWords: '1-20000',
  scriptRanges: { seconds: { min: 1, max: 20000 } } as { seconds: { min: number; max: number } },
  chapterWordsFail: false,
  scriptRangesFail: false,
  flavorAvailable: false,
  imageConfigured: true,
  imageMetaThrow: false,
  imageGenerate: null as null | ((req: Record<string, unknown>) => Promise<Record<string, unknown>>),
  imageEmit: vi.fn(),
  failReadFile: false,
  hideDraftTargets: new Set<string>(),
}))

vi.mock('../../../src/main/agent/chapter-draft.js', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../../../src/main/agent/chapter-draft.js')>()
  return {
    ...mod,
    chapterDraftWriteTarget: (draftId: string) => state.hideDraftTargets.has(draftId)
      ? null
      : mod.chapterDraftWriteTarget(draftId),
  }
})

vi.mock('node:fs/promises', async (importOriginal) => {
  const mod = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...mod,
    readFile: (async (...args: Parameters<typeof mod.readFile>) => {
      if (state.failReadFile) throw new Error('模拟文件读取失败')
      return mod.readFile(...args)
    }) as typeof mod.readFile,
  }
})

vi.mock('electron', () => ({
  app: { getPath: vi.fn(() => '/fake/userData'), getAppPath: () => process.cwd() },
  ipcMain: { handle: vi.fn() },
  safeStorage: { isEncryptionAvailable: () => false },
  utilityProcess: { fork: vi.fn() },
  webContents: { getAllWebContents: () => [] },
}))

vi.mock('../../../src/main/fs/workspace-init', () => ({
  getWorkspaceRoot: async () => (state.root ? state.root : null),
  getAppConfigPath: () => `${state.root}/.inkmind/app.json`,
}))

vi.mock('../../../src/main/settings/writing-params', () => {
  const parseRange = (text: string, fallback: { min: number; max: number }) => {
    const matched = /^(\d+)-(\d+)$/.exec(text)
    const min = Number(matched?.[1])
    const max = Number(matched?.[2])
    return matched && Number.isSafeInteger(min) && Number.isSafeInteger(max) && min < max ? { min, max } : fallback
  }
  const scriptSeconds = () => state.scriptRangesFail ? { min: 60, max: 120 } : state.scriptRanges.seconds
  const chapterRange = () => state.chapterWordsFail ? { min: 2100, max: 2500 } : parseRange(state.chapterWords, { min: 2100, max: 2500 })
  return {
    resolveChapterWordRange: async () => chapterRange(),
    resolveScriptRanges: async () => ({ seconds: scriptSeconds() }),
    resolveProjectWritingParams: async () => {
      const range = scriptSeconds()
      return {
        schemaVersion: 1,
        kind: 'screenplay',
        revision: 'rev-test',
        effective: { 'screenplay.episodeSeconds': range },
        sources: { 'screenplay.episodeSeconds': state.scriptRangesFail ? 'factory' : 'global' },
      }
    },
    buildProjectWritingParamsToolResult: async () => ({}),
    buildGlobalWritingParamsToolResult: async () => ({}),
  }
})

vi.mock('../../../src/main/image/image-service.js', () => ({
  hasImageModelConfigured: vi.fn(async () => state.imageConfigured),
  getEffectiveNovelMeta: vi.fn(async () => {
    if (state.imageMetaThrow) throw new Error('meta failed')
    return { title: '书名', author: '作者' }
  }),
  generateImages: vi.fn(async (req: Record<string, unknown>) => state.imageGenerate
    ? state.imageGenerate(req)
    : { files: [{ path: '设计/封面设计/cover.png', mediaType: 'image/png', bytes: 12 }], model: 'p:m', warnings: [] }),
  emitGeneratedImages: (...args: unknown[]) => state.imageEmit(...args),
}))

vi.mock('../../../src/main/skills/body-inspect-context.js', () => ({
  resolveFlavorLexicons: vi.fn(async () => new Map([[
    'skills/de-ai-flavor/references/AI特征词库.md',
    state.flavorAvailable
      ? { available: true, lexicon: { hitsPer1000Max: 5, maxIssuesPerFile: 20, phrases: [{ word: '仿佛', suggestion: '删掉' }], frequent: [] } }
      : { available: false },
  ]])),
  traditionalCharSet: vi.fn(async () => new Set<string>()),
}))

const {
  scriptOperation,
  chapterWriteOperation,
  chapterPatchOperation,
  chapterBeginOperation,
  chapterAppendOperation,
  chapterCommitOperation,
  chapterAbortOperation,
  generateImageOperation,
  renameScanOperation,
  countWordsOperation,
  inspectBodyOperation,
  checkChapterTitlesOperation,
  saveDraftOperation,
  runSkillScriptOperation,
} = await import('../../../src/main/workspace-tools/authoring-ops.js')
const { createNovel } = await import('../../../src/main/fs/novel-ops.js')
const { chapterDraftSnapshot, discardChapterDraft } = await import('../../../src/main/agent/chapter-draft.js')
const { setSkillDisabled } = await import('../../../src/main/skills/skills-manager.js')
const { C } = await import('../../../src/shared/app-config.js')
const { hasImageModelConfigured } = await import('../../../src/main/image/image-service.js')

const SCRIPT_SAMPLE = `〔集〕第1集 夜雨

场1 内景 老宅书房 夜
人物：沈砚、管家

△ 雨点砸在窗棂上，院门在风里轻轻晃动。

沈砚（低声）：把灯点上。
管家：是。
沈砚：今晚谁来过了？
管家：回少爷，没人来过，只是风大。
沈砚：门闩是从里面断的。

→ 切至：外景 老宅院 夜
场2 外景 老宅院 夜
人物：沈砚、管家

△ 沈砚蹲在院门前，指尖捻起断掉的木屑。

沈砚：这不是风，是有人从里面撞开的。
管家：可家里上下都问过了，没人听见动静。
沈砚：那就再问一遍，从守夜的开始问。
管家：是，我这就去把人叫来。

→ 切至：外景 老宅院 夜
场3 内景 老宅书房 夜
人物：沈砚、管家

△ 灯芯重新亮起，墙上遗像的影子被拉得很长。

沈砚：把门关上，今晚谁也不许出去。
管家：那送信的伙计呢？
沈砚：让他等着，天亮之前谁也不能离开这座院子。
管家：明白了。
沈砚：还有，去把账房叫来，我有话要问。
管家：是。
`

let novel: Awaited<ReturnType<typeof createNovel>>
let screenplay: Awaited<ReturnType<typeof createNovel>>

beforeEach(async () => {
  state.root = await mkdtemp(join(tmpdir(), 'inkmind-authoring-'))
  state.chapterWords = '1-20000'
  state.scriptRanges = { seconds: { min: 1, max: 20000 } }
  state.chapterWordsFail = false
  state.scriptRangesFail = false
  state.flavorAvailable = false
  state.imageConfigured = true
  state.imageMetaThrow = false
  state.imageGenerate = null
  state.imageEmit.mockReset()
  state.failReadFile = false
  state.hideDraftTargets.clear()
  await mkdir(join(state.root, '.inkmind'), { recursive: true })
  await writeFile(join(state.root, '.inkmind/app.json'), '{"novels":[]}', 'utf-8')
  novel = await createNovel(state.root, { name: '小说甲', kind: 'novel' }, `${state.root}/.inkmind/app.json`)
  screenplay = await createNovel(state.root, { name: '剧本乙', kind: 'screenplay' }, `${state.root}/.inkmind/app.json`)
})

afterEach(async () => {
  await rmWithRetry(state.root)
})

describe('MCP 创作事务适配执行体', () => {
  it('剧本事务 write/patch/inspect：真实落盘、场号归一与体检回执', async () => {
    const rel = `${C().dirNames.screenplayBody}/0001-夜雨.script`
    const written = await scriptOperation({ action: 'write', novelId: screenplay.id, file_path: rel, content: SCRIPT_SAMPLE }) as {
      filePath: string; scenes: number; words: number; range: { ok: boolean }
    }
    expect(written.filePath).toBe(rel)
    expect(written.scenes).toBe(3)
    expect(written.words).toBeGreaterThan(0)
    expect(written.range.ok).toBe(true)
    expect(existsSync(join(screenplay.path, rel))).toBe(true)

    const inspected = await scriptOperation({ action: 'inspect', novelId: screenplay.id, paths: rel }) as {
      files: Array<{ path: string; scenes: number; issues: unknown[] }>
    }
    expect(inspected.files[0].scenes).toBe(3)
    expect(inspected.files[0].issues).toEqual([])

    const lineNumber = SCRIPT_SAMPLE.split('\n').findIndex(line => line.startsWith('沈砚（低声）')) + 1
    const patched = await scriptOperation({
      action: 'patch', novelId: screenplay.id, file_path: rel,
      patches: [{ start_line: lineNumber, end_line: lineNumber, text: '沈砚（低声）：把灯点上，别惊动旁人。' }],
    }) as { scenes: number; addedLines: number }
    expect(patched.scenes).toBe(3)
    expect(await readFile(join(screenplay.path, rel), 'utf-8')).toContain('把灯点上，别惊动旁人。')

    // 含格式错误的剧本 inspect：issues 非空时走 some 判断并标记不通过
    const badRel = `${C().dirNames.screenplayBody}/0009-坏格式.script`
    await writeFile(join(screenplay.path, badRel), '〔集〕第1集 坏格式\n\n场1 内景 房间 夜\n> 动作。\n场1 外景 街道 夜\n> 动作。\n', 'utf-8')
    const badInspect = await scriptOperation({ action: 'inspect', novelId: screenplay.id, paths: badRel }) as {
      ok: boolean; files: Array<{ validation?: { formatOk: boolean } }>
    }
    expect(badInspect.ok).toBe(false)
    expect(badInspect.files[0].validation?.formatOk).toBe(false)
  })

  it('剧本事务：缺参/非剧本路径/非法 action 均报可读错误', async () => {
    await expect(scriptOperation({ action: 'write', novelId: screenplay.id, file_path: '正文/0001.txt', content: 'x' }))
      .rejects.toThrow('剧本')
    await expect(scriptOperation({ action: 'patch', novelId: screenplay.id, file_path: `${C().dirNames.screenplayBody}/0001.script`, patches: [] }))
      .rejects.toThrow('缺少 patches')
    await expect(scriptOperation({ action: 'inspect', novelId: screenplay.id, paths: '' }))
      .rejects.toThrow('paths')
    await expect(scriptOperation({ action: 'bogus' })).rejects.toThrow('action 必须是')
  })

  it('章节事务 chapter_write / chapter_patch 走宿主装配闸门', async () => {
    const rel = `${C().dirNames.mainText}/0001-开端.txt`
    const written = await chapterWriteOperation({
      novelId: novel.id,
      file_path: rel,
      content: '开端\n第一段正文。\n第二段正文。',
    }) as { filePath: string; blocks: number; words: number; range: { within: boolean } }
    expect(written.filePath).toBe(rel)
    expect(written.blocks).toBe(3)
    expect(written.words).toBeGreaterThan(0)
    const disk = await readFile(join(novel.path, rel), 'utf-8')
    expect(disk.split('\n')[0]).toContain('第1章 开端')

    const patched = await chapterPatchOperation({
      novelId: novel.id,
      file_path: rel,
      patches: [{ start_line: 3, end_line: 3, text: '改后的第一段。' }],
    }) as { patched: number }
    expect(patched.patched).toBe(1)
    expect(await readFile(join(novel.path, rel), 'utf-8')).toContain('改后的第一段。')
  })

  it('字数统计与正文体检（工作空间相对路径 / novelId 作品内相对路径）', async () => {
    const rel = `${C().dirNames.mainText}/0001-开端.txt`
    await chapterWriteOperation({ novelId: novel.id, file_path: rel, content: '开端\n第一段正文。\n第二段正文。' })
    const count = await countWordsOperation({ path: `${novel.id}/${rel}` }) as {
      total: number; within: boolean; autoRange: string; files: Array<{ path: string; words: number }>
    }
    expect(count.total).toBeGreaterThan(0)
    expect(count.autoRange).toBe('chapter')
    expect(typeof count.within).toBe('boolean')

    const countByNovel = await countWordsOperation({ novelId: novel.id, path: rel }) as { total: number }
    expect(countByNovel.total).toBe(count.total)

    const inspected = await inspectBodyOperation({ paths: `${novel.id}/${rel}`, mode: 'format' }) as {
      mode: string; files: Array<{ path: string; inspection: { mode: string } }>
    }
    expect(inspected.mode).toBe('format')
    expect(inspected.files[0].inspection.mode).toBe('format')
    await expect(inspectBodyOperation({ paths: 'x', mode: 'bad' })).rejects.toThrow('mode 只能是')
  })

  it('章节标题查重与草稿保存', async () => {
    const duplicate = await checkChapterTitlesOperation({ novelId: novel.id })
    expect(duplicate).toHaveProperty('duplicates')
    const workspaceCheck = await checkChapterTitlesOperation({ scope: 'all' })
    expect(workspaceCheck).toHaveProperty('total')
    await expect(checkChapterTitlesOperation({ scope: 'bad' })).rejects.toThrow('scope')

    const draft = await saveDraftOperation({ draftName: '构想', fileName: '设定.md', content: '# 设定' }) as {
      ok: boolean; draftName: string; fileName: string; chars: number
    }
    expect(draft).toEqual({ ok: true, draftName: '构想', fileName: '设定.md', chars: 4 })
    expect(existsSync(join(state.root, '.inkmind', C().globalAssistant.draftsDir, '构想', '设定.md'))).toBe(true)
    await expect(saveDraftOperation({ draftName: '构想', fileName: 'x.docx', content: 'x' })).rejects.toThrow('文本扩展名')
    await expect(saveDraftOperation({ draftName: '', fileName: 'x.md', content: 'x' })).rejects.toThrow('draftName')
  })
})

describe('authoring-ops 错误分支与补充路径', () => {
  const SCRIPT_REL = `${C().dirNames.screenplayBody}/0001-夜雨.script`

  it('script：参数/路径/格式/回执 notes 与范围回退', async () => {
    state.scriptRanges = { seconds: { min: 60, max: 120 } }
    const limits = await scriptOperation({ action: 'limits', novelId: screenplay.id }) as {
      episodeSeconds: { min: number; max: number }; maxSeconds: number; enforced: boolean
      sceneSeconds: { enforced: boolean }; source: string
    }
    expect(limits.episodeSeconds).toEqual({ min: 60, max: 120 })
    expect(limits.maxSeconds).toBe(120)
    expect(limits.enforced).toBe(true)
    expect(limits.sceneSeconds.enforced).toBe(false)
    expect(limits.source).toBe('global')
  })

  it('script：参数/路径/格式/回执 notes 与范围回退', async () => {
    await expect(scriptOperation({ action: 'write', novelId: screenplay.id, content: 'x' })).rejects.toThrow('file_path')
    await expect(scriptOperation({ action: 'write', novelId: 'ghost', file_path: SCRIPT_REL, content: SCRIPT_SAMPLE })).rejects.toThrow('小说不存在')
    await expect(scriptOperation({
      action: 'write', novelId: screenplay.id, file_path: '/tmp/outside.script', content: SCRIPT_SAMPLE,
    })).rejects.toThrow('必须位于作品目录内')
    await expect(scriptOperation({ action: 'write', file_path: '/tmp/outside.script', content: SCRIPT_SAMPLE })).rejects.toThrow('不在任何作品目录内')
    await expect(scriptOperation({ action: 'write', file_path: SCRIPT_REL, content: SCRIPT_SAMPLE })).rejects.toThrow('作品目录前缀')
    await expect(scriptOperation({ action: 'write', novelId: screenplay.id, file_path: SCRIPT_REL, content: '   ' })).rejects.toThrow('缺少 content')
    await expect(scriptOperation({ action: 'write', novelId: screenplay.id, file_path: '正文/x.txt', content: SCRIPT_SAMPLE })).rejects.toThrow('剧本')
    await expect(scriptOperation({
      action: 'write', novelId: screenplay.id, file_path: SCRIPT_REL, content: '场X 内景 地点 夜',
    })).rejects.toThrow('剧本格式错误')

    // 作品内相对路径带作品目录前缀 + 绝对路径两种写法
    const absScript = join(screenplay.path, C().dirNames.screenplayBody, '0002-绝对.script')
    const writtenAbs = await scriptOperation({ action: 'write', novelId: screenplay.id, file_path: absScript, content: SCRIPT_SAMPLE }) as { filePath: string }
    expect(writtenAbs.filePath).toBe(`${C().dirNames.screenplayBody}/0002-绝对.script`)
    const prefixed = `${screenplay.id}/${C().dirNames.screenplayBody}/0003-前缀.script`
    const writtenPrefixed = await scriptOperation({ action: 'write', novelId: screenplay.id, file_path: prefixed, content: SCRIPT_SAMPLE }) as { filePath: string }
    expect(writtenPrefixed.filePath).toBe(`${C().dirNames.screenplayBody}/0003-前缀.script`)

    // 区间读取失败按出厂默认回退；默认区间不达标时 notes 写出未达标项
    state.scriptRangesFail = true
    try {
      const shortScript = '〔集〕第1集 短\n\n场1 内景 房间 日\n> 短。\n'
      const fallback = await scriptOperation({
        action: 'write', novelId: screenplay.id,
        file_path: `${C().dirNames.screenplayBody}/0004-回退.script`,
        content: shortScript,
      }) as { range: { ok: boolean }; notes?: string[] }
      expect(fallback.range.ok).toBe(false)
      expect(fallback.notes?.length).toBeGreaterThan(0)
    } finally {
      state.scriptRangesFail = false
    }
    state.scriptRanges = { seconds: { min: 1, max: 2 } }
    try {
      const narrowRel = `${C().dirNames.screenplayBody}/0005-区间.script`
      const narrow = await scriptOperation({
        action: 'write', novelId: screenplay.id,
        file_path: narrowRel,
        content: SCRIPT_SAMPLE,
      }) as { notes?: string[]; rangeFailures?: string[]; validation?: { ok: boolean } }
      expect(narrow.notes?.join('|')).toContain('单集时长')
      expect(narrow.rangeFailures?.join('|')).toContain('高于上限')
      expect(narrow.validation?.ok).toBe(false)
      const narrowInspect = await scriptOperation({
        action: 'inspect', novelId: screenplay.id, paths: narrowRel,
      }) as { ok: boolean; files: Array<{ ok?: boolean; validation?: { ok: boolean; rangeOk: boolean }; rangeFailures?: string[]; sceneList?: Array<Record<string, unknown>> }> }
      expect(narrowInspect.ok).toBe(false)
      expect(narrowInspect.files[0]?.ok).toBe(false)
      expect(narrowInspect.files[0]?.validation).toMatchObject({ ok: false, rangeOk: false })
      expect(narrowInspect.files[0]?.rangeFailures?.join('|')).toContain('单集时长')
      expect(narrowInspect.files[0]?.sceneList?.[0]).not.toHaveProperty('withinSceneSeconds')
    } finally {
      state.scriptRanges = { seconds: { min: 1, max: 20000 } }
    }

    // patch：补丁形态错误、非剧本路径、目标缺失与补丁后格式错误
    await expect(scriptOperation({ action: 'patch', novelId: screenplay.id, file_path: SCRIPT_REL, patches: 'x' })).rejects.toThrow('补丁数组')
    await expect(scriptOperation({ action: 'patch', novelId: screenplay.id, file_path: SCRIPT_REL, patches: [{}] })).rejects.toThrow('start_line')
    await expect(scriptOperation({ action: 'patch', novelId: screenplay.id, file_path: SCRIPT_REL, patches: [{ start_line: 1, end_line: 1 }] })).rejects.toThrow('缺 text')
    await expect(scriptOperation({ action: 'patch', novelId: screenplay.id, file_path: '正文/x.txt', patches: [] })).rejects.toThrow('剧本')
    await expect(scriptOperation({
      action: 'patch', novelId: screenplay.id,
      file_path: `${C().dirNames.screenplayBody}/9999-缺失.script`,
      patches: [{ start_line: 1, end_line: 1, text: 'x' }],
    })).rejects.toThrow('读取剧本失败')
    await expect(scriptOperation({
      action: 'patch', novelId: screenplay.id,
      file_path: `${C().dirNames.screenplayBody}/0002-绝对.script`,
      patches: [{ start_line: 1, end_line: 1, text: '场X 内景 地点 夜' }],
    })).rejects.toThrow('剧本格式错误')

    // inspect：数组 paths、非剧本路径、缺失文件、解析失败 catch
    const inspected = await scriptOperation({
      action: 'inspect', novelId: screenplay.id,
      paths: [
        '正文/x.txt',
        `${C().dirNames.screenplayBody}/9999-缺失.script`,
        '../escape.script',
        `${C().dirNames.screenplayBody}/0002-绝对.script`,
      ],
    }) as { ok: boolean; files: Array<{ error?: string; scenes?: number }> }
    expect(inspected.files).toHaveLength(4)
    expect(inspected.files[0].error).toContain('剧本')
    expect(inspected.files[1].error).toContain('读取剧本失败')
    expect(inspected.files[2].error).toBeTruthy()
    expect(inspected.files[3].scenes).toBe(3)
    expect(inspected.ok).toBe(false)
  })

  it('script：无 novelId 的绝对路径解析与 inspect 无有效路径', async () => {
    const abs = join(screenplay.path, C().dirNames.screenplayBody, '0001-夜雨.script')
    const written = await scriptOperation({ action: 'write', file_path: abs, content: SCRIPT_SAMPLE }) as { filePath: string }
    expect(written.filePath).toContain('0001-夜雨.script')
    await expect(scriptOperation({ action: 'inspect', paths: ' , ' })).rejects.toThrow('paths')
  })

  it('无 novelId 前缀路径解析：目录名命中作品并剥离前缀，仅给作品目录名时拒绝空相对路径', async () => {
    const { resolveAuthoringTarget } = await import('../../../src/main/workspace-tools/authoring-ops.js')
    const prefixed = `${screenplay.id}/${C().dirNames.screenplayBody}/0001-夜雨.script`
    const target = await resolveAuthoringTarget(undefined, prefixed, 'file_path')
    expect(target.novelId).toBe(screenplay.id)
    expect(target.relPath).toBe(`${C().dirNames.screenplayBody}/0001-夜雨.script`)
    await expect(resolveAuthoringTarget(undefined, screenplay.id, 'file_path')).rejects.toThrow('不是合法的作品内相对路径')
  })

  it('chapter_write / chapter_patch：校验、失败、区间提示与章节域读取回退', async () => {
    const rel = `${C().dirNames.mainText}/0001-开端.txt`
    await expect(chapterWriteOperation({ novelId: novel.id, file_path: rel })).rejects.toThrow('content')
    await expect(chapterWriteOperation({ novelId: novel.id, file_path: `${C().dirNames.mainOutline}/00-总纲.md`, content: 'x' })).rejects.toThrow()
    await expect(chapterWriteOperation({ novelId: novel.id, file_path: rel, content: '开端\n正文。' })).resolves.toHaveProperty('filePath')
    // 区间不达标只进 notes，不阻断落盘
    state.chapterWords = '1-2'
    try {
      const narrow = await chapterWriteOperation({ novelId: novel.id, file_path: `${C().dirNames.mainText}/0002-区间.txt`, content: '区间\n正文。' }) as { notes?: string[] }
      expect(narrow.notes?.join('|')).toContain('不在')
    } finally {
      state.chapterWords = '1-20000'
    }
    // 读取章节区间失败回退默认
    state.chapterWordsFail = true
    try {
      const fallback = await countWordsOperation({ novelId: novel.id, path: rel }) as { autoRange?: string }
      expect(fallback.autoRange).toBe('chapter')
    } finally {
      state.chapterWordsFail = false
    }

    await expect(chapterPatchOperation({ novelId: novel.id, file_path: rel, patches: [{}] })).rejects.toThrow('start_line')
    await expect(chapterPatchOperation({ novelId: novel.id, file_path: rel, patches: [{ start_line: 1, end_line: 1 }] })).rejects.toThrow('缺 text')
    await expect(chapterPatchOperation({ novelId: novel.id, file_path: `${C().dirNames.mainOutline}/00-总纲.md`, patches: [] })).rejects.toThrow()
    await expect(chapterPatchOperation({
      novelId: novel.id, file_path: `${C().dirNames.mainText}/9999-缺失.txt`,
      patches: [{ start_line: 3, end_line: 3, text: '改' }],
    })).rejects.toThrow()
  })

  it('章节草稿：begin/append/commit/abort 主链与错误分支', async () => {
    const rel = `${C().dirNames.mainText}/0003-草稿.txt`
    const begun = await chapterBeginOperation({ novelId: novel.id, file_path: rel }) as { draftId: string; filePath: string }
    expect(begun.filePath).toBe(rel)
    const appended = await chapterAppendOperation({ draftId: begun.draftId, blocks: ['草稿', '', '第一段。', '第二段。'] }) as {
      accepted: number; rejected: number; hardStopped: boolean; totalBlocks: number
    }
    expect(appended.accepted).toBe(3)
    expect(appended.rejected).toBe(1)
    state.chapterWords = '1-2'
    try {
      const committed = await chapterCommitOperation({ draftId: begun.draftId }) as { words: number; notes?: string[] }
      expect(committed.notes?.join('|')).toContain('不在')
    } finally {
      state.chapterWords = '1-20000'
    }
    expect(await readFile(join(novel.path, rel), 'utf-8')).toContain('第一段。')

    // 提交进行中的 abort 被拒绝（committing 分支）
    const second = await chapterBeginOperation({ novelId: novel.id, file_path: `${C().dirNames.mainText}/0004-并发.txt` }) as { draftId: string }
    await chapterAppendOperation({ draftId: second.draftId, blocks: ['并发', '正文。'] })
    const committing = chapterCommitOperation({ draftId: second.draftId })
    for (let i = 0; i < 50; i += 1) {
      if (chapterDraftSnapshot(second.draftId)?.committing) break
      if (!chapterDraftSnapshot(second.draftId)) break
      await new Promise(resolve => setTimeout(resolve, 1))
    }
    if (chapterDraftSnapshot(second.draftId)?.committing) {
      await expect(chapterAbortOperation({ draftId: second.draftId })).rejects.toThrow('提交')
    }
    await committing

    const third = await chapterBeginOperation({ novelId: novel.id, file_path: `${C().dirNames.mainText}/0005-放弃.txt` }) as { draftId: string }
    await expect(chapterAbortOperation({ draftId: third.draftId })).resolves.toEqual({ aborted: true, draftId: third.draftId })

    await expect(chapterBeginOperation({ novelId: novel.id, file_path: SCRIPT_REL })).rejects.toThrow()
    await expect(chapterAppendOperation({ blocks: [] })).rejects.toThrow('draftId')
    await expect(chapterAppendOperation({ draftId: 'x', blocks: 'not-array' })).rejects.toThrow('blocks')
    await expect(chapterAppendOperation({ draftId: 'missing-draft', blocks: [] })).rejects.toThrow('不存在')
    await expect(chapterCommitOperation({ draftId: 'missing-draft' })).rejects.toThrow('不存在')
    await expect(chapterAbortOperation({ draftId: 'missing-draft' })).rejects.toThrow('不存在')
    await expect(chapterCommitOperation({ draftId: '' })).rejects.toThrow('draftId')
    await expect(chapterAbortOperation({ draftId: '' })).rejects.toThrow('draftId')

    // 空草稿提交被拒绝
    const empty = await chapterBeginOperation({ novelId: novel.id, file_path: `${C().dirNames.mainText}/0006-空.txt` }) as { draftId: string }
    await expect(chapterCommitOperation({ draftId: empty.draftId })).rejects.toThrow()
    await chapterAbortOperation({ draftId: empty.draftId })

    // 非本 MCP 任务创建的草稿走 fallback 归属解析：append/abort 归属不符拒绝
    const { beginChapterDraft } = await import('../../../src/main/agent/chapter-draft.js')
    const foreignOwner = { novelId: novel.id, cwd: novel.path, ownerTaskId: 'other-task' }
    const foreign = beginChapterDraft(foreignOwner, { novelId: novel.id, cwd: novel.path }, `${C().dirNames.mainText}/0007-外来.txt`)
    if (!foreign.ok) throw new Error(foreign.reason)
    await expect(chapterAppendOperation({ draftId: foreign.draftId, blocks: ['标题'] })).rejects.toThrow()
    await expect(chapterAbortOperation({ draftId: foreign.draftId })).rejects.toThrow()
    expect(chapterDraftSnapshot(foreign.draftId)).not.toBeNull()
    discardChapterDraft(foreign.draftId, foreignOwner)
  })

  it('章节草稿：多客户端独立归属互不覆盖，空闲超时回收后释放占位', async () => {
    const rel = `${C().dirNames.mainText}/0010-独立.txt`
    const first = await chapterBeginOperation({ novelId: novel.id, file_path: rel }) as { draftId: string }
    // 第二个客户端对同一文件发起 begin 不会被当成同一任务重置草稿
    await expect(chapterBeginOperation({ novelId: novel.id, file_path: rel })).rejects.toThrow()
    expect(chapterDraftSnapshot(first.draftId)).not.toBeNull()

    const base = Date.now()
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(base + C().mcpServer.authoringDraftTtlMs + 1)
    try {
      const next = await chapterBeginOperation({ novelId: novel.id, file_path: rel }) as { draftId: string }
      expect(chapterDraftSnapshot(first.draftId)).toBeNull()
      expect(next.draftId).not.toBe(first.draftId)
      await expect(chapterAbortOperation({ draftId: first.draftId })).rejects.toThrow('不存在')
      await expect(chapterAbortOperation({ draftId: next.draftId })).resolves.toEqual({ aborted: true, draftId: next.draftId })
    } finally {
      nowSpy.mockRestore()
    }
  })

  it('章节草稿：宿主草稿目标失联时清理 MCP 归属（立即清理与过期回收）', async () => {
    const stale = await chapterBeginOperation({
      novelId: novel.id,
      file_path: `${C().dirNames.mainText}/0020-失联.txt`,
    }) as { draftId: string }
    state.hideDraftTargets.add(stale.draftId)
    // 归属存在但宿主草稿目标已消失（未过期）：删除归属并返回 null
    await expect(chapterAppendOperation({ draftId: stale.draftId, blocks: ['标题'] }))
      .rejects.toThrow(C().uiMessages.chapterDraftNotFound)

    // 过期回收路径：草稿目标已失联的过期条目直接删除并继续，不中断后续 begin
    const expired = await chapterBeginOperation({
      novelId: novel.id,
      file_path: `${C().dirNames.mainText}/0021-过期失联.txt`,
    }) as { draftId: string }
    state.hideDraftTargets.add(expired.draftId)
    const base = Date.now()
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(base + C().mcpServer.authoringDraftTtlMs + 1)
    let nextDraftId = ''
    try {
      const next = await chapterBeginOperation({
        novelId: novel.id,
        file_path: `${C().dirNames.mainText}/0022-续开.txt`,
      }) as { draftId: string }
      nextDraftId = next.draftId
      expect(nextDraftId).not.toBe(expired.draftId)
    } finally {
      nowSpy.mockRestore()
    }
    state.hideDraftTargets.delete(expired.draftId)
    // 过期清理已移除归属：即使宿主目标重新可见也不放行
    await expect(chapterAppendOperation({ draftId: expired.draftId, blocks: ['标题'] }))
      .rejects.toThrow(C().uiMessages.chapterDraftNotFound)
    state.hideDraftTargets.delete(stale.draftId)
    if (nextDraftId) await chapterAbortOperation({ draftId: nextDraftId })
  })

  it('作品类型隔离与锁定拒绝：剧本事务仅限剧本项目，章节事务仅限小说项目，锁定目标提前拒绝', async () => {
    const scriptRel = `${C().dirNames.screenplayBody}/0099-类型.script`
    const chapterRel = `${C().dirNames.mainText}/0099-类型.txt`
    await expect(scriptOperation({ action: 'write', novelId: novel.id, file_path: scriptRel, content: SCRIPT_SAMPLE }))
      .rejects.toThrow('仅适用于剧本项目')
    await expect(chapterWriteOperation({ novelId: screenplay.id, file_path: chapterRel, content: '标题\n正文。' }))
      .rejects.toThrow('仅适用于小说项目')
    await expect(chapterBeginOperation({ novelId: screenplay.id, file_path: chapterRel }))
      .rejects.toThrow('仅适用于小说项目')
    await expect(chapterPatchOperation({ novelId: screenplay.id, file_path: chapterRel, patches: [] }))
      .rejects.toThrow('仅适用于小说项目')
    await expect(scriptOperation({ action: 'patch', novelId: novel.id, file_path: scriptRel, patches: [] }))
      .rejects.toThrow('仅适用于剧本项目')

    const { StatusStore } = await import('../../../src/main/fs/status-store.js')
    const lockedRel = `${C().dirNames.mainText}/0098-锁定.txt`
    const store = await StatusStore.load(novel.path)
    store.setStatus(lockedRel, 'file', 'locked')
    await store.save(novel.path)
    await expect(chapterWriteOperation({ novelId: novel.id, file_path: lockedRel, content: '标题\n正文。' }))
      .rejects.toThrow(C().uiMessages.entryLocked)
    await expect(chapterBeginOperation({ novelId: novel.id, file_path: lockedRel }))
      .rejects.toThrow(C().uiMessages.entryLocked)
    const lockedScript = `${C().dirNames.screenplayBody}/0098-锁定.script`
    const screenplayStore = await StatusStore.load(screenplay.path)
    screenplayStore.setStatus(lockedScript, 'file', 'locked')
    await screenplayStore.save(screenplay.path)
    await expect(scriptOperation({ action: 'write', novelId: screenplay.id, file_path: lockedScript, content: SCRIPT_SAMPLE }))
      .rejects.toThrow(C().uiMessages.entryLocked)
    await expect(scriptOperation({ action: 'patch', novelId: screenplay.id, file_path: lockedScript, patches: [] }))
      .rejects.toThrow(C().uiMessages.entryLocked)
  })

  it('generate_image：参数校验、未配置/元信息/路径错误与成功请求透传', async () => {
    await expect(generateImageOperation({ prompt: 'x' })).rejects.toThrow('novelId')
    await expect(generateImageOperation({ novelId: novel.id })).rejects.toThrow('prompt')
    await expect(generateImageOperation({ novelId: novel.id, prompt: 'x', mode: 'bad' })).rejects.toThrow('图片模式参数无效')
    await expect(generateImageOperation({ novelId: novel.id, prompt: 'x', reference_images: 'x' })).rejects.toThrow('参考图路径参数无效')
    await expect(generateImageOperation({ novelId: novel.id, prompt: 'x', reference_images: [1] })).rejects.toThrow('参考图路径')
    await expect(generateImageOperation({ novelId: novel.id, prompt: 'x', mask_image: 42 })).rejects.toThrow('蒙版图路径参数无效')
    await expect(generateImageOperation({ novelId: novel.id, prompt: 'x', quality: 'ultra' })).rejects.toThrow('图片质量参数无效：ultra')
    await expect(generateImageOperation({ novelId: novel.id, prompt: 'x', output_compression: 101 })).rejects.toThrow('输出压缩率参数无效')
    await expect(generateImageOperation({ novelId: novel.id, prompt: 'x', cover_text: 'yes' })).rejects.toThrow('封面文字开关参数无效')
    await expect(generateImageOperation({ novelId: novel.id, prompt: 'x', output_dir: '.inkmind/x' })).rejects.toThrow(`${INKMIND_DIR} 配置目录不可写入: .inkmind/x`)
    await expect(generateImageOperation({ novelId: novel.id, prompt: 'x', mode: 'image-edit' })).rejects.toThrow('底图')
    await expect(generateImageOperation({ novelId: 'ghost', prompt: 'x' })).rejects.toThrow('小说不存在')
    await expect(generateImageOperation({ novelId: novel.id, prompt: 'x'.repeat(C().misc.promptMaxLength + 1) })).rejects.toThrow('提示词超长')
    await mkdir(join(novel.path, '设计', '封面设计'), { recursive: true })
    await writeFile(join(novel.path, '设计', '封面设计', 'ref.png'), 'x', 'utf-8')
    await writeFile(join(novel.path, '设计', '封面设计', 'mask.png'), 'x', 'utf-8')
    state.imageConfigured = false
    await expect(generateImageOperation({ novelId: novel.id, prompt: 'x' })).rejects.toThrow('未配置图像生成模型')
    state.imageConfigured = true
    const captured: { current: Record<string, unknown> | null } = { current: null }
    state.imageGenerate = async req => {
      captured.current = req
      return { files: [], model: 'p:m', warnings: ['w'] }
    }
    const ok = await generateImageOperation({
      novelId: novel.id, prompt: '封面', mode: 'image-edit',
      reference_images: ['设计/封面设计/ref.png'], mask_image: '设计/封面设计/mask.png',
      title: '自定义书名', author: '自定义作者', model: 'p:m', size: '1024x1024', n: 1, seed: 3,
      quality: 'high', style: 'vivid', background: 'transparent', output_format: 'webp',
      output_compression: 80, moderation: 'low', input_fidelity: 'high', user: 'user-1',
    }) as { warnings: string[] }
    expect(ok.warnings).toEqual(['w'])
    expect(captured.current).toMatchObject({
      novelId: novel.id, mode: 'image-edit', title: '自定义书名', author: '自定义作者',
      modelId: 'p:m', size: '1024x1024', n: 1, seed: 3,
      quality: 'high', style: 'vivid', background: 'transparent', outputFormat: 'webp',
      outputCompression: 80, moderation: 'low', inputFidelity: 'high', user: 'user-1',
    })
    expect(captured.current?.maskPath).toBe('设计/封面设计/mask.png')
    // 显式 model 必须透传给配置门禁：默认模型未配置/悬空时，请求模型已配置仍可出图
    expect(hasImageModelConfigured).toHaveBeenCalledWith(join(state.root, '.inkmind'), 'p:m')
    expect(state.imageEmit).toHaveBeenCalledWith(novel.id, expect.any(Array), 'p:m', 'tool')
    // 封面口径自动解析书名/作者；元信息读取失败按未提供处理
    captured.current = null
    state.imageMetaThrow = true
    await generateImageOperation({ novelId: novel.id, prompt: '封面', cover_text: true })
    expect(captured.current).toMatchObject({ coverText: true })
    state.imageMetaThrow = false
    state.imageGenerate = null
    await generateImageOperation({ novelId: novel.id, prompt: '普通图', cover_text: false, mask_image: undefined })
  })

  it('rename_scan：成功、参数错误、来源不存在与扫描失败', async () => {
    await writeFile(join(novel.path, '资料库', '人物笔记.md'), '沈砚出场。', 'utf-8')
    const scanned = await renameScanOperation({ novelId: novel.id, oldName: '沈砚' }) as { ok: boolean; hitCount: number }
    expect(scanned.ok).toBe(true)
    expect(scanned.hitCount).toBeGreaterThan(0)
    await expect(renameScanOperation({ oldName: 'x' })).rejects.toThrow('novelId')
    await expect(renameScanOperation({ novelId: 'ghost', oldName: 'x' })).rejects.toThrow('小说不存在')
    await expect(renameScanOperation({ novelId: novel.id })).rejects.toThrow('oldName')
    const doomed = await createNovel(state.root, { name: '将删除', kind: 'novel' }, `${state.root}/.inkmind/app.json`)
    await rm(doomed.path, { recursive: true, force: true })
    await expect(renameScanOperation({ novelId: doomed.id, oldName: 'x' })).rejects.toThrow()
  })

  it('count_words：目录展开/截断/超限/错误、剧本自动区间与 min/max', async () => {
    const bodyDir = join(novel.path, C().dirNames.mainText)
    await mkdir(join(bodyDir, '合订'), { recursive: true })
    await writeFile(join(bodyDir, '合订', 'a.md'), '甲甲甲', 'utf-8')
    await writeFile(join(bodyDir, '合订', 'b.txt'), '乙乙', 'utf-8')
    await writeFile(join(bodyDir, '合订', 'c.bin'), '不算', 'utf-8')
    await writeFile(join(bodyDir, '合订', '.hidden.md'), '不算', 'utf-8')
    const dirCount = await countWordsOperation({ path: `${novel.id}/${C().dirNames.mainText}/合订` }) as {
      files: Array<{ path: string; words?: number; error?: string }>; total: number
    }
    expect(dirCount.total).toBe(5)
    expect(dirCount.files).toHaveLength(2)
    // 目录条目超过上限：truncated/omitted
    const prevLimit = C().limits.countWordsMaxDirEntries
    C().limits.countWordsMaxDirEntries = 1
    try {
      const omitted = await countWordsOperation({ path: `${novel.id}/${C().dirNames.mainText}/合订` }) as { truncated?: boolean; omitted?: number }
      expect(omitted.truncated).toBe(true)
      expect(omitted.omitted).toBe(1)
    } finally {
      C().limits.countWordsMaxDirEntries = prevLimit
    }
    // 单文件过大：逐文件 error 不中断
    const prevRead = C().limits.readMaxBytes
    C().limits.readMaxBytes = 1
    try {
      const tooBig = await countWordsOperation({ path: `${novel.id}/${C().dirNames.mainText}/合订/a.md` }) as { files: Array<{ error?: string }> }
      expect(tooBig.files[0].error).toContain('文件过大')
    } finally {
      C().limits.readMaxBytes = prevRead
    }
    // 读取失败：逐文件记录 error，不中断整批
    state.failReadFile = true
    try {
      const failed = await countWordsOperation({ path: `${novel.id}/${C().dirNames.mainText}/合订/a.md` }) as { files: Array<{ error?: string }> }
      expect(failed.files[0].error).toContain('模拟文件读取失败')
    } finally {
      state.failReadFile = false
    }
    await expect(countWordsOperation({})).rejects.toThrow('path')
    await expect(countWordsOperation({ path: `${novel.id}/${C().dirNames.mainText}/缺失.md` })).rejects.toThrow()
    await expect(countWordsOperation({ path: join(state.root, '缺失绝对路径.md') })).rejects.toThrow('文件不存在')
    await expect(countWordsOperation({ path: `${novel.id}/${C().dirNames.mainText}/合订/a.md`, min: 10, max: 1 })).rejects.toThrow('区间反了')
    await expect(countWordsOperation({ path: '../escape.md' })).rejects.toThrow('路径无效')
    // 配置目录与链接逃逸统一受 canonical 围栏保护（novelId 与绝对路径两条解析分支）
    await expect(countWordsOperation({ novelId: novel.id, path: '.inkmind/app.json' })).rejects.toThrow('.inkmind')
    const externalRoot = await mkdtemp(join(tmpdir(), 'inkmind-authoring-ext-'))
    try {
      await writeFile(join(externalRoot, 'secret.txt'), '外部机密', 'utf-8')
      const link = join(novel.path, C().dirNames.material, '外部链接')
      let linked = false
      try {
        symlinkSync(externalRoot, link, process.platform === 'win32' ? 'junction' : 'dir')
        linked = true
      } catch {
        // 环境不允许创建链接（权限受限）：跳过链接逃逸断言
      }
      if (linked) {
        await expect(countWordsOperation({ novelId: novel.id, path: `${C().dirNames.material}/外部链接/secret.txt` }))
          .rejects.toThrow('路径包含链接')
        await expect(countWordsOperation({ path: join(link, 'secret.txt') })).rejects.toThrow('路径包含链接')
      }
    } finally {
      await rmWithRetry(externalRoot)
    }
    // 剧本 .script 仅统计字数，不自动核对字数区间；显式 min/max 仍可生效
    const scriptRel = `${C().dirNames.screenplayBody}/0001-夜雨.script`
    await scriptOperation({ action: 'write', novelId: screenplay.id, file_path: scriptRel, content: SCRIPT_SAMPLE })
    const scriptCount = await countWordsOperation({ path: `${screenplay.id}/${scriptRel}` }) as { autoRange?: string; within?: boolean; files?: Array<{ words: number }> }
    expect(scriptCount.autoRange).toBeUndefined()
    expect(scriptCount.within).toBeUndefined()
    expect(scriptCount.files?.[0]?.words).toBeGreaterThan(0)
    const manual = await countWordsOperation({ path: `${screenplay.id}/${scriptRel}`, min: 1, max: 2 }) as { within: boolean; autoRange?: string }
    expect(manual.within).toBe(false)
    expect(manual.autoRange).toBeUndefined()
    // 绝对路径 + novelId 路径解析
    const absolute = await countWordsOperation({ path: join(bodyDir, '合订', 'a.md') }) as { total: number }
    expect(absolute.total).toBe(3)
  })

  it('inspect_body：flavor 可用/不可用、数组 paths、目录/过大/缺失条目与批上限', async () => {
    const bodyRel = `${C().dirNames.mainText}/0001-开端.txt`
    await chapterWriteOperation({ novelId: novel.id, file_path: bodyRel, content: '开端\n第一段正文。' })
    const flavorMissing = await inspectBodyOperation({ paths: `${novel.id}/${bodyRel}`, mode: 'flavor' }) as { unavailable?: boolean }
    expect(flavorMissing.unavailable).toBe(true)
    state.flavorAvailable = true
    const flavorOk = await inspectBodyOperation({ paths: `${novel.id}/${bodyRel}`, mode: 'flavor' }) as { files: Array<{ inspection: unknown }> }
    expect(flavorOk.files).toHaveLength(1)
    const list = await inspectBodyOperation({ paths: [`${novel.id}/${bodyRel}`], mode: 'format' }) as { files: unknown[] }
    expect(list.files).toHaveLength(1)
    // 剧本 .script 走 format 体检时附带区间核对（script 分支）
    const scriptRel = `${C().dirNames.screenplayBody}/0001-夜雨.script`
    await scriptOperation({ action: 'write', novelId: screenplay.id, file_path: scriptRel, content: SCRIPT_SAMPLE })
    const scriptInspect = await inspectBodyOperation({ paths: `${screenplay.id}/${scriptRel}`, mode: 'format' }) as {
      files: Array<{ screenplay?: { ok: boolean; rangeFailures: string[] } }>
    }
    expect(scriptInspect.files[0].screenplay?.ok).toBe(true)
    expect(scriptInspect.files[0].screenplay?.rangeFailures).toEqual([])
    const dirAndMissing = await inspectBodyOperation({
      paths: `${novel.id}/${C().dirNames.mainText},${novel.id}/${C().dirNames.mainText}/9999-缺失.txt`,
      mode: 'format',
    }) as { files: Array<{ error?: string }> }
    expect(dirAndMissing.files[0].error).toBe('不是文件')
    expect(dirAndMissing.files[1].error).toBeTruthy()
    const prevMax = C().bodyInspect.inspectMaxFileBytes
    C().bodyInspect.inspectMaxFileBytes = 1
    try {
      const oversized = await inspectBodyOperation({ paths: `${novel.id}/${bodyRel}`, mode: 'format' }) as { files: Array<{ error?: string }> }
      expect(oversized.files[0].error).toContain('文件过大')
    } finally {
      C().bodyInspect.inspectMaxFileBytes = prevMax
    }
    await expect(inspectBodyOperation({ mode: 'format' })).rejects.toThrow('paths')
    const many = Array.from({ length: C().bodyInspect.inspectMaxFiles + 1 }, () => `${novel.id}/${bodyRel}`).join(',')
    await expect(inspectBodyOperation({ paths: many, mode: 'format' })).rejects.toThrow('一次最多体检')
  })

  it('check_chapter_titles 小说不存在与 save_draft 内容/非法字符校验', async () => {
    await expect(checkChapterTitlesOperation({ novelId: 'ghost' })).rejects.toThrow('小说不存在')
    await expect(saveDraftOperation({ draftName: 'g', fileName: '', content: 'x' })).rejects.toThrow('fileName')
    await expect(saveDraftOperation({ draftName: 'g', fileName: 'a.md', content: '   ' })).rejects.toThrow('content')
    await expect(saveDraftOperation({ draftName: 'a/b', fileName: 'a.md', content: 'x' })).rejects.toThrow('draftName 含非法字符')
    await expect(saveDraftOperation({ draftName: 'g', fileName: '..', content: 'x' })).rejects.toThrow('fileName 含非法字符')
    await expect(saveDraftOperation({ draftName: '尾随点.', fileName: 'a.md', content: 'x' })).rejects.toThrow('draftName 含非法字符')
    await expect(saveDraftOperation({ draftName: 'g', fileName: 'CON.md', content: 'x' })).rejects.toThrow('fileName 含非法字符')
    // 内容字节数超过 limits.readMaxBytes：保存前拒绝
    const prevReadMaxBytes = C().limits.readMaxBytes
    C().limits.readMaxBytes = 4
    try {
      await expect(saveDraftOperation({ draftName: 'g', fileName: 'a.md', content: '超过上限' }))
        .rejects.toThrow('草稿内容过大（上限 4 字节）')
    } finally {
      C().limits.readMaxBytes = prevReadMaxBytes
    }
  })

  it('run_skill_script：安装/停用/单文件/缺失/越界/边界参数与真实执行', async () => {
    const skillsDir = join(state.root, '.inkmind', C().paths.skillsDir)
    const skillDir = join(skillsDir, 'demo-skill')
    await mkdir(join(skillDir, 'scripts'), { recursive: true })
    await writeFile(join(skillDir, 'SKILL.md'), '---\nname: 演示技能\ndescription: 测试脚本执行。\n---\n\n正文。\n', 'utf-8')
    await writeFile(join(skillDir, 'skill.json'), JSON.stringify({
      id: 'demo-skill',
      scripts: [{ path: 'scripts/echo.mjs', pathArgs: { positionals: true } }],
    }), 'utf-8')
    await writeFile(join(skillDir, 'scripts', 'echo.mjs'), "const input = process.argv[2] ?? ''\nconsole.log('OUT:' + input)\n", 'utf-8')
    const otherDir = join(skillsDir, 'other-skill', 'scripts')
    await mkdir(otherDir, { recursive: true })
    await writeFile(join(otherDir, 'echo.mjs'), 'console.log(1)\n', 'utf-8')

    await expect(runSkillScriptOperation({})).rejects.toThrow('skillId')
    await expect(runSkillScriptOperation({ skillId: 'demo-skill' })).rejects.toThrow('script 不能为空')
    await expect(runSkillScriptOperation({ skillId: 'not-installed', script: 'scripts/echo.mjs' })).rejects.toThrow('不存在或未安装')
    const ok = await runSkillScriptOperation({ skillId: 'demo-skill', script: 'scripts/echo.mjs', args: ['hello', 1] }) as {
      exitCode: number; stdout: string
    }
    expect(ok.exitCode).toBe(0)
    expect(ok.stdout).toContain('OUT:')
    // 非数组 args 按空参数执行
    const noArgs = await runSkillScriptOperation({ skillId: 'demo-skill', script: 'scripts/echo.mjs', args: 'x' }) as { exitCode: number }
    expect(noArgs.exitCode).toBe(0)
    await expect(runSkillScriptOperation({ skillId: 'demo-skill', script: 'scripts/missing.mjs' })).rejects.toThrow('脚本不存在或无法解析')
    await expect(runSkillScriptOperation({ skillId: 'demo-skill', script: '../other-skill/scripts/echo.mjs' })).rejects.toThrow('越出技能包目录')
    await expect(runSkillScriptOperation({ skillId: 'demo-skill', script: 'scripts/echo.mjs', args: ['.inkmind/settings.yaml'] })).rejects.toThrow()
    // 非边界类错误原样抛出（脚本超时）
    await writeFile(join(skillDir, 'scripts', 'hang.mjs'), 'setInterval(() => {}, 1000)\n', 'utf-8')
    await writeFile(join(skillDir, 'skill.json'), JSON.stringify({
      id: 'demo-skill',
      scripts: [{ path: 'scripts/echo.mjs', pathArgs: { positionals: true } }, { path: 'scripts/hang.mjs' }],
    }), 'utf-8')
    const prevTimeout = C().skillScript.timeoutMs
    C().skillScript.timeoutMs = 30
    try {
      await expect(runSkillScriptOperation({ skillId: 'demo-skill', script: 'scripts/hang.mjs' })).rejects.toThrow('超时')
    } finally {
      C().skillScript.timeoutMs = prevTimeout
    }
    await setSkillDisabled(join(state.root, '.inkmind'), 'demo-skill', true)
    await expect(runSkillScriptOperation({ skillId: 'demo-skill', script: 'scripts/echo.mjs' })).rejects.toThrow('停用')
    await setSkillDisabled(join(state.root, '.inkmind'), 'demo-skill', false)
    // 单文件技能没有可执行脚本
    await writeFile(join(skillsDir, 'single-skill.md'), '---\nname: 单文件技能\ndescription: 单文件形态。\n---\n\n正文。\n', 'utf-8')
    await expect(runSkillScriptOperation({ skillId: 'single-skill', script: 'echo.mjs' })).rejects.toThrow('不是目录形态')
  })
})
