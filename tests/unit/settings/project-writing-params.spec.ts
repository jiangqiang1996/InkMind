// 写作参数存储与生效解析：结构化 JSON 固定位置（工作空间默认 + 项目覆盖）、迁移、并发与工具回执。
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtemp, mkdir, writeFile, rm, readFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const state = vi.hoisted(() => ({ workspaceRoot: '' }))
vi.mock('../../../src/main/fs/workspace-init', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/main/fs/workspace-init')>()
  return { ...actual, getWorkspaceRoot: async () => state.workspaceRoot }
})

const {
  globalWritingParamsPath,
  projectWritingParamsPath,
  getGlobalWritingParams,
  saveGlobalWritingParams,
  resolveProjectWritingParams,
  saveProjectWritingParams,
  resolveChapterWordRange,
  resolveScriptRanges,
  buildGlobalWritingParamsToolResult,
  buildProjectWritingParamsToolResult,
} = await import('../../../src/main/settings/writing-params.js')

let workspaceRoot: string
let cwd: string

beforeEach(async () => {
  workspaceRoot = await mkdtemp(join(tmpdir(), 'writing-params-root-'))
  cwd = join(workspaceRoot, 'nv-test')
  await mkdir(join(cwd, '.inkmind'), { recursive: true })
  state.workspaceRoot = workspaceRoot
})

afterEach(async () => {
  await rm(workspaceRoot, { recursive: true, force: true })
})

const GLOBAL_FILE = () => globalWritingParamsPath(workspaceRoot)
const PROJECT_FILE = () => projectWritingParamsPath(cwd)

async function writeJson(path: string, value: unknown): Promise<void> {
  await mkdir(join(path, '..'), { recursive: true })
  await writeFile(path, typeof value === 'string' ? value : JSON.stringify(value, null, 2), 'utf-8')
}

async function writeLegacyMd(text: string): Promise<void> {
  await mkdir(join(cwd, '设计', '剧本设定'), { recursive: true })
  await writeFile(join(cwd, '设计', '剧本设定', '00-剧本设定.md'), text, 'utf-8')
}

describe('写作参数 JSON 存储与生效优先级', () => {
  it('无任何文件时使用出厂默认（结构化区间）；项目未覆盖时跟随工作空间默认', async () => {
    const payload = await resolveProjectWritingParams(cwd, 'novel')
    expect(payload.project).toEqual({})
    expect(payload.effective['novel.chapterWords']).toEqual({ min: 2100, max: 2500 })
    expect(payload.sources['novel.chapterWords']).toBe('factory')
    expect(payload.inherited['novel.chapterWords']).toEqual({ value: { min: 2100, max: 2500 }, source: 'factory' })
    expect(payload.effective['screenplay.episodeSeconds']).toBeUndefined()
    expect(await resolveChapterWordRange(cwd)).toEqual({ min: 2100, max: 2500 })
    expect(await resolveScriptRanges(cwd)).toEqual({ seconds: { min: 60, max: 120 } })
    expect(await resolveChapterWordRange()).toEqual({ min: 2100, max: 2500 })
    expect(await resolveScriptRanges()).toEqual({ seconds: { min: 60, max: 120 } })
  })

  it('工作空间默认写入 JSON 固定位置；项目覆盖优先且按字段独立', async () => {
    const saved = await saveGlobalWritingParams({
      params: {
        'novel.chapterWords': { min: 2000, max: 3000 },
        'screenplay.episodeSeconds': { min: 80, max: 140 },
      },
    })
    expect(saved.sources['novel.chapterWords']).toBe('global')
    expect(saved.params['screenplay.episodeSeconds']).toEqual({ min: 80, max: 140 })
    const disk = JSON.parse(await readFile(GLOBAL_FILE(), 'utf-8')) as Record<string, unknown>
    expect(disk).toEqual({
      schemaVersion: 1,
      params: {
        'novel.chapterWords': { min: 2000, max: 3000 },
        'screenplay.episodeSeconds': { min: 80, max: 140 },
      },
    })

    const novel = await resolveProjectWritingParams(cwd, 'novel')
    expect(novel.effective['novel.chapterWords']).toEqual({ min: 2000, max: 3000 })
    expect(novel.sources['novel.chapterWords']).toBe('global')

    await saveProjectWritingParams(cwd, { overrides: { 'novel.chapterWords': { min: 2200, max: 2800 } } }, 'novel')
    const overridden = await resolveProjectWritingParams(cwd, 'novel')
    expect(overridden.project).toEqual({ 'novel.chapterWords': { min: 2200, max: 2800 } })
    expect(overridden.effective['novel.chapterWords']).toEqual({ min: 2200, max: 2800 })
    expect(overridden.sources['novel.chapterWords']).toBe('project')
    expect(overridden.inherited['novel.chapterWords']).toEqual({ value: { min: 2000, max: 3000 }, source: 'global' })
    expect(await resolveChapterWordRange(cwd)).toEqual({ min: 2200, max: 2800 })
    const projectDisk = JSON.parse(await readFile(PROJECT_FILE(), 'utf-8')) as Record<string, unknown>
    expect(projectDisk).toEqual({
      schemaVersion: 1,
      overrides: { 'novel.chapterWords': { min: 2200, max: 2800 } },
    })
  })

  it('区间对象允许 min == max 表示固定目标；非法结构/越界/未知字段拒绝保存且不落盘', async () => {
    await saveGlobalWritingParams({ params: { 'novel.chapterWords': { min: 2100, max: 2100 } } })
    expect((await resolveProjectWritingParams(cwd, 'novel')).effective['novel.chapterWords']).toEqual({ min: 2100, max: 2100 })

    await expect(saveProjectWritingParams(cwd, {
      overrides: { 'novel.chapterWords': { min: 3000, max: 2000 } },
    }, 'novel')).rejects.toThrow('下限不能大于上限')
    await expect(saveProjectWritingParams(cwd, {
      overrides: { 'novel.chapterWords': '2100-2500' as never },
    }, 'novel')).rejects.toThrow('区间对象')
    await expect(saveProjectWritingParams(cwd, {
      overrides: { 'novel.chapterWord': { min: 2000, max: 3000 } } as never,
    }, 'novel')).rejects.toThrow('不支持字段')
    await expect(saveProjectWritingParams(cwd, {
      overrides: { 'novel.chapterWords': { min: 1.5, max: 2 } },
    }, 'novel')).rejects.toThrow('整数')
    await expect(saveProjectWritingParams(cwd, {
      overrides: { 'screenplay.episodeSeconds': { min: 60, max: 90 } },
    }, 'novel')).rejects.toThrow('不适用于当前作品类型')
    expect(existsSync(PROJECT_FILE())).toBe(false)
    // 失败保存未污染全局
    expect((await getGlobalWritingParams()).params['novel.chapterWords']).toEqual({ min: 2100, max: 2100 })
  })

  it('expectedRevision 并发保护：版本不一致拒绝覆盖，版本一致放行', async () => {
    const first = await saveGlobalWritingParams({ params: { 'novel.chapterWords': { min: 2000, max: 3000 } } })
    await expect(saveGlobalWritingParams({
      expectedRevision: 'stale',
      params: { 'novel.chapterWords': { min: 2100, max: 2600 } },
    })).rejects.toThrow('其他窗口')
    const second = await saveGlobalWritingParams({
      expectedRevision: first.revision,
      params: { 'novel.chapterWords': { min: 2100, max: 2600 } },
    })
    expect(second.revision).not.toBe(first.revision)

    const loaded = await resolveProjectWritingParams(cwd, 'novel')
    await expect(saveProjectWritingParams(cwd, {
      expectedRevision: 'stale',
      overrides: { 'novel.chapterWords': { min: 2300, max: 2700 } },
    }, 'novel')).rejects.toThrow('其他窗口')
    const saved = await saveProjectWritingParams(cwd, {
      expectedRevision: loaded.projectRevision,
      overrides: { 'novel.chapterWords': { min: 2300, max: 2700 } },
    }, 'novel')
    expect(saved.project['novel.chapterWords']).toEqual({ min: 2300, max: 2700 })
    expect(saved.revision).not.toBe(loaded.revision)

    // 清空覆盖：小说项目删除空覆盖文件，恢复继承
    await saveProjectWritingParams(cwd, { overrides: {} }, 'novel')
    expect(existsSync(PROJECT_FILE())).toBe(false)
    expect((await resolveProjectWritingParams(cwd, 'novel')).sources['novel.chapterWords']).toBe('global')
  })
})

describe('旧数据迁移（一次性迁入 JSON，此后不再读取旧来源）', () => {
  it('旧 settings.yaml inkmind-writing 段迁入工作空间 JSON 并清理旧段', async () => {
    await mkdir(join(workspaceRoot, '.inkmind'), { recursive: true })
    await writeFile(join(workspaceRoot, '.inkmind', 'settings.yaml'), [
      'inkmind-writing:',
      '  chapterWords: 2000-3000',
      '  episodeSeconds: 90-150',
      'inkmind-other:',
      '  keep: true',
      '',
    ].join('\n'), 'utf-8')
    const payload = await getGlobalWritingParams()
    expect(payload.params['novel.chapterWords']).toEqual({ min: 2000, max: 3000 })
    expect(payload.params['screenplay.episodeSeconds']).toEqual({ min: 90, max: 150 })
    expect(payload.sources['novel.chapterWords']).toBe('global')
    expect(JSON.parse(await readFile(GLOBAL_FILE(), 'utf-8'))).toEqual({
      schemaVersion: 1,
      params: {
        'novel.chapterWords': { min: 2000, max: 3000 },
        'screenplay.episodeSeconds': { min: 90, max: 150 },
      },
    })
    const YAML = await import('yaml')
    const yaml = YAML.parse(await readFile(join(workspaceRoot, '.inkmind', 'settings.yaml'), 'utf-8')) as Record<string, unknown>
    expect(yaml).toEqual({ 'inkmind-other': { keep: true } })
  })

  it('旧项目文件字符串区间 → 新版 structured overrides；设定文件数值只在无项目覆盖时导入一次', async () => {
    await writeLegacyMd('- 单集时长：90-150 秒\n- 单集字数：400-800\n- 每集场数：4-8\n- 单场时长：1-20 秒\n')
    await writeJson(PROJECT_FILE(), { version: 1, screenplay: { seconds: '45-60' } })
    const payload = await resolveProjectWritingParams(cwd, 'screenplay')
    expect(payload.project['screenplay.episodeSeconds']).toEqual({ min: 45, max: 60 })
    expect(payload.sources['screenplay.episodeSeconds']).toBe('project')
    expect(payload.effective['screenplay.episodeSeconds']).toEqual({ min: 45, max: 60 })
    const disk = JSON.parse(await readFile(PROJECT_FILE(), 'utf-8')) as Record<string, unknown>
    expect(disk).toMatchObject({
      schemaVersion: 1,
      overrides: { 'screenplay.episodeSeconds': { min: 45, max: 60 } },
    })
    // 旧 md 中其他字数/场数/单场字段不再生效，也不进入 JSON
    expect(Object.keys(payload.effective)).toEqual(['screenplay.episodeSeconds'])
  })

  it('剧本项目无项目覆盖时从 00-剧本设定.md 导入单集时长（含单值 90 秒），之后修改/清空不再受旧文件影响', async () => {
    await writeLegacyMd('- 单集时长：90秒\n- 单集字数：400\n- 每集场数：4\n- 单场时长：15秒\n')
    const payload = await resolveProjectWritingParams(cwd, 'screenplay')
    expect(payload.effective['screenplay.episodeSeconds']).toEqual({ min: 90, max: 90 })
    expect(payload.sources['screenplay.episodeSeconds']).toBe('project')
    expect(await resolveScriptRanges(cwd)).toEqual({ seconds: { min: 90, max: 90 } })

    // 迁移后改 md 不再生效
    await writeLegacyMd('- 单集时长：200-260 秒\n')
    expect((await resolveProjectWritingParams(cwd, 'screenplay')).effective['screenplay.episodeSeconds']).toEqual({ min: 90, max: 90 })

    // 用户清空项目值后回到工作空间默认/出厂默认，而不是重新导入旧 md 数字
    await saveProjectWritingParams(cwd, { overrides: {} }, 'screenplay')
    const cleared = await resolveProjectWritingParams(cwd, 'screenplay')
    expect(cleared.effective['screenplay.episodeSeconds']).toEqual({ min: 60, max: 120 })
    expect(cleared.sources['screenplay.episodeSeconds']).toBe('factory')
    // 剧本项目保留带迁移标记的空文件，避免旧 md 复活
    const disk = JSON.parse(await readFile(PROJECT_FILE(), 'utf-8')) as Record<string, unknown>
    expect(disk).toMatchObject({ schemaVersion: 1, overrides: {}, migrations: { screenplayMarkdown: true } })
  })

  it('小说项目不读取 00-剧本设定.md；旧小说项目文件字符串迁入新 schema', async () => {
    await writeLegacyMd('- 单集时长：90-150 秒\n')
    await writeJson(PROJECT_FILE(), { version: 1, chapterWords: '2200-2800', screenplay: { seconds: '30-40' } })
    const payload = await resolveProjectWritingParams(cwd, 'novel')
    expect(payload.project).toEqual({ 'novel.chapterWords': { min: 2200, max: 2800 } })
    expect(payload.warnings).toEqual([])
    const disk = JSON.parse(await readFile(PROJECT_FILE(), 'utf-8')) as Record<string, unknown>
    expect(disk).toEqual({ schemaVersion: 1, overrides: { 'novel.chapterWords': { min: 2200, max: 2800 } } })
  })
})

describe('损坏/高版本文件与工具回执', () => {
  it('损坏 JSON 回退继承值并带 warning；保存可修复；高版本 schema 拒绝覆盖', async () => {
    await writeJson(PROJECT_FILE(), '{broken')
    const broken = await resolveProjectWritingParams(cwd, 'novel')
    expect(broken.effective['novel.chapterWords']).toEqual({ min: 2100, max: 2500 })
    expect(broken.warnings[0]?.code).toBe('INVALID_JSON')

    const repaired = await saveProjectWritingParams(cwd, {
      expectedRevision: broken.projectRevision,
      overrides: { 'novel.chapterWords': { min: 2000, max: 2600 } },
    }, 'novel')
    expect(repaired.project['novel.chapterWords']).toEqual({ min: 2000, max: 2600 })

    await writeJson(PROJECT_FILE(), { schemaVersion: 99, overrides: {} })
    const future = await resolveProjectWritingParams(cwd, 'novel')
    expect(future.warnings.some(item => item.code === 'UNSUPPORTED_SCHEMA')).toBe(true)
    await expect(saveProjectWritingParams(cwd, { overrides: {} }, 'novel')).rejects.toThrow('更高版本')
  })

  it('get_writing_params 回执：项目按类型只返回适用字段（数值+单位+来源+revision）', async () => {
    await saveGlobalWritingParams({ params: { 'screenplay.episodeSeconds': { min: 70, max: 130 } } })
    await saveProjectWritingParams(cwd, { overrides: { 'screenplay.episodeSeconds': { min: 90, max: 150 } } }, 'screenplay')
    const result = await buildProjectWritingParamsToolResult(cwd, 'screenplay', 'nv-test')
    expect(result.scope).toBe('project')
    expect(result.projectId).toBe('nv-test')
    expect(result.kind).toBe('screenplay')
    expect(result.params).toEqual({
      'screenplay.episodeSeconds': { min: 90, max: 150, unit: 'second', source: 'project' },
    })
    expect(result.params).not.toHaveProperty('novel.chapterWords')
    expect(result.revision).toMatch(/^[0-9a-f]{16}$/)

    await saveProjectWritingParams(cwd, { overrides: {} }, 'screenplay')
    const inherited = await buildProjectWritingParamsToolResult(cwd, 'screenplay', 'nv-test')
    expect(inherited.params['screenplay.episodeSeconds']).toEqual({ min: 70, max: 130, unit: 'second', source: 'global' })

    const globalResult = await buildGlobalWritingParamsToolResult()
    expect(globalResult.scope).toBe('global')
    expect(globalResult.params['novel.chapterWords']).toEqual({ min: 2100, max: 2500, unit: 'word', source: 'factory' })
    expect(globalResult.params['screenplay.episodeSeconds']).toEqual({ min: 70, max: 130, unit: 'second', source: 'global' })
  })
})
