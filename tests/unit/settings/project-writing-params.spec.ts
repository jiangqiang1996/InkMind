// 写作参数存储与生效解析：结构化 JSON 固定位置（工作空间默认 + 项目覆盖）、并发与工具回执。
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtemp, mkdir, writeFile, rm, readFile } from 'node:fs/promises'
import { existsSync, readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'

const state = vi.hoisted(() => ({ workspaceRoot: '', failRoot: false, copyFileError: null as Error | null }))
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...actual,
    // 备份失败注入：损坏文件覆盖前的留底动作必须可验证「失败即拒绝」路径
    copyFile: async (...args: Parameters<typeof actual.copyFile>) => {
      if (state.copyFileError) {
        const error = state.copyFileError
        state.copyFileError = null
        throw error
      }
      return actual.copyFile(...args)
    },
  }
})
vi.mock('../../../src/main/fs/workspace-init', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/main/fs/workspace-init')>()
  return {
    ...actual,
    getWorkspaceRoot: async () => {
      if (state.failRoot) throw new Error('工作空间根读取失败')
      return state.workspaceRoot
    },
  }
})
import { C, setAppConstants } from '../../../src/shared/app-config'
import { factoryWritingParamRange, writingParamSpec } from '../../../src/shared/project-writing-params'

const {
  globalWritingParamsPath,
  projectWritingParamsPath,
  getGlobalWritingParams,
  saveGlobalWritingParams,
  mergeGlobalWritingParams,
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
  state.failRoot = false
  state.copyFileError = null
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

  it('项目文件含另一作品类型的覆盖：expectedRevision 按当前类型比对，保存不吞掉另一类型的覆盖', async () => {
    await saveProjectWritingParams(cwd, { overrides: { 'screenplay.episodeSeconds': { min: 90, max: 120 } } }, 'screenplay')
    const novelView = await resolveProjectWritingParams(cwd, 'novel')
    const saved = await saveProjectWritingParams(cwd, {
      expectedRevision: novelView.projectRevision,
      overrides: { 'novel.chapterWords': { min: 2200, max: 2800 } },
    }, 'novel')
    expect(saved.project['novel.chapterWords']).toEqual({ min: 2200, max: 2800 })
    // 剧本的覆盖仍在盘上，未被小说保存整体替换掉
    const screenplayView = await resolveProjectWritingParams(cwd, 'screenplay')
    expect(screenplayView.project['screenplay.episodeSeconds']).toEqual({ min: 90, max: 120 })
  })

  it('局部合并（set_setting）只更新指定字段并保留其余字段', async () => {
    await saveGlobalWritingParams({
      params: {
        'novel.chapterWords': { min: 2000, max: 3000 },
        'screenplay.episodeSeconds': { min: 80, max: 140 },
      },
    })
    const merged = await mergeGlobalWritingParams({ 'novel.chapterWords': { min: 2100, max: 2600 } })
    expect(merged.params['novel.chapterWords']).toEqual({ min: 2100, max: 2600 })
    expect(merged.params['screenplay.episodeSeconds']).toEqual({ min: 80, max: 140 })
    await expect(saveGlobalWritingParams({ params: { unknown: { min: 1, max: 2 } } as never })).rejects.toThrow('不支持字段')
  })

  it('剧本项目清空项目覆盖后删除空文件并恢复继承', async () => {
    await saveProjectWritingParams(cwd, { overrides: { 'screenplay.episodeSeconds': { min: 90, max: 90 } } }, 'screenplay')
    expect(existsSync(PROJECT_FILE())).toBe(true)
    await saveProjectWritingParams(cwd, { overrides: {} }, 'screenplay')
    expect(existsSync(PROJECT_FILE())).toBe(false)
    expect((await resolveProjectWritingParams(cwd, 'screenplay')).effective['screenplay.episodeSeconds']).toEqual({ min: 60, max: 120 })
  })
})

describe('零兼容：旧格式数据不被迁移或读取', () => {
  it('旧版项目文件 { version: 1, chapterWords, screenplay } 不迁移，回退继承值并告警', async () => {
    await writeJson(PROJECT_FILE(), { version: 1, chapterWords: '2200-2800', screenplay: { seconds: '45-60' } })
    const payload = await resolveProjectWritingParams(cwd, 'novel')
    expect(payload.project).toEqual({})
    expect(payload.effective['novel.chapterWords']).toEqual({ min: 2100, max: 2500 })
    expect(payload.warnings.some(item => item.code === 'INVALID_JSON')).toBe(true)
    expect(JSON.parse(await readFile(PROJECT_FILE(), 'utf-8'))).toEqual({ version: 1, chapterWords: '2200-2800', screenplay: { seconds: '45-60' } })
  })

  it('00-剧本设定.md 中的旧时长数值不参与写作参数', async () => {
    await mkdir(join(cwd, '设计', '剧本设定'), { recursive: true })
    await writeFile(join(cwd, '设计', '剧本设定', '00-剧本设定.md'), '- 单集时长：90秒\n', 'utf-8')
    const payload = await resolveProjectWritingParams(cwd, 'screenplay')
    expect(payload.effective['screenplay.episodeSeconds']).toEqual({ min: 60, max: 120 })
    expect(payload.sources['screenplay.episodeSeconds']).toBe('factory')
    expect(existsSync(PROJECT_FILE())).toBe(false)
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
    // 损坏原件先留底再覆盖：坏编辑的原始字节可回查
    const backups = readdirSync(dirname(PROJECT_FILE())).filter(name => name.includes(C().paths.configCorruptBackupSuffix))
    expect(backups).toHaveLength(1)
    expect(await readFile(join(dirname(PROJECT_FILE()), backups[0]!), 'utf-8')).toBe('{broken')

    await writeJson(PROJECT_FILE(), { schemaVersion: 99, overrides: {} })
    const future = await resolveProjectWritingParams(cwd, 'novel')
    expect(future.warnings.some(item => item.code === 'UNSUPPORTED_SCHEMA')).toBe(true)
    await expect(saveProjectWritingParams(cwd, { overrides: {} }, 'novel')).rejects.toThrow('更高版本')
  })

  it('损坏文件备份失败：拒绝覆盖并保留原字节', async () => {
    await writeJson(PROJECT_FILE(), '{broken')
    const broken = await resolveProjectWritingParams(cwd, 'novel')
    state.copyFileError = new Error('EPERM: 备份不可写')
    await expect(saveProjectWritingParams(cwd, {
      expectedRevision: broken.projectRevision,
      overrides: { 'novel.chapterWords': { min: 2000, max: 2600 } },
    }, 'novel')).rejects.toThrow('无法备份')
    expect(await readFile(PROJECT_FILE(), 'utf-8')).toBe('{broken')
  })

  it('工作空间默认文件损坏：保存前留底，成功写入新值', async () => {
    await writeJson(GLOBAL_FILE(), '{broken')
    const payload = await saveGlobalWritingParams({ params: { 'novel.chapterWords': { min: 2000, max: 2200 } } })
    expect(payload.params['novel.chapterWords']).toEqual({ min: 2000, max: 2200 })
    const backups = readdirSync(dirname(GLOBAL_FILE())).filter(name => name.includes(C().paths.configCorruptBackupSuffix))
    expect(backups).toHaveLength(1)
    expect(await readFile(join(dirname(GLOBAL_FILE()), backups[0]!), 'utf-8')).toBe('{broken')
  })

  it('非对象/未知字段/不适用字段回退并告警', async () => {
    await writeJson(PROJECT_FILE(), '[]')
    expect((await resolveProjectWritingParams(cwd, 'novel')).warnings[0]?.code).toBe('INVALID_JSON')
    await writeJson(GLOBAL_FILE(), {
      schemaVersion: 1,
      params: {
        'novel.chapterWords': { min: 2000, max: 3000 },
        'screenplay.episodeSeconds': { min: 80, max: 140 },
        unknown: { min: 1, max: 2 },
        bad: 'x',
      },
    })
    const payload = await resolveProjectWritingParams(cwd, 'novel')
    expect(payload.warnings.some(item => item.code === 'UNKNOWN_FIELD')).toBe(true)
    expect(payload.effective['novel.chapterWords']).toEqual({ min: 2000, max: 3000 })
    // 项目文件含不适用字段：忽略并告警，不删除原文件
    await writeJson(PROJECT_FILE(), { schemaVersion: 1, overrides: { 'screenplay.episodeSeconds': { min: 70, max: 90 } } })
    const screenplayInNovel = await resolveProjectWritingParams(cwd, 'novel')
    expect(screenplayInNovel.warnings.some(item => item.scope === 'project' && item.code === 'UNKNOWN_FIELD')).toBe(true)
  })

  it('非对象 params/overrides 告警回退；文件不可读（目录占用）回退；工作空间根读取失败按无根处理', async () => {
    await writeJson(GLOBAL_FILE(), { schemaVersion: 1, params: [] })
    expect((await getGlobalWritingParams()).warnings[0]).toMatchObject({ code: 'INVALID_FIELD', scope: 'global' })
    await writeJson(PROJECT_FILE(), { schemaVersion: 1, overrides: [] })
    const projectPayload = await resolveProjectWritingParams(cwd, 'novel')
    expect(projectPayload.warnings.some(item => item.scope === 'project' && item.code === 'INVALID_FIELD')).toBe(true)

    await rm(GLOBAL_FILE(), { recursive: true, force: true })
    await rm(PROJECT_FILE(), { recursive: true, force: true })
    await mkdir(GLOBAL_FILE(), { recursive: true })
    await mkdir(PROJECT_FILE(), { recursive: true })
    const unreadableGlobal = await getGlobalWritingParams()
    expect(unreadableGlobal.warnings[0]?.code).toBe('INVALID_JSON')
    const unreadableProject = await resolveProjectWritingParams(cwd, 'novel')
    expect(unreadableProject.warnings.some(item => item.scope === 'project' && item.code === 'INVALID_JSON')).toBe(true)

    state.failRoot = true
    const noRoot = await getGlobalWritingParams()
    expect(noRoot.warnings).toEqual([])
    expect(noRoot.params['novel.chapterWords']).toEqual({ min: 2100, max: 2500 })
  })

  it('出厂区间非法时回退到 1..rangeMaxValue；未知参数键拒绝', () => {
    const original = structuredClone(C())
    try {
      const next = structuredClone(original)
      next.writing.defaultChapterWords = 'bad'
      next.writing.screenplay.defaultEpisodeSeconds = 'bad'
      setAppConstants(next)
      expect(factoryWritingParamRange('novel.chapterWords')).toEqual({ min: 1, max: next.writing.rangeMaxValue })
      expect(factoryWritingParamRange('screenplay.episodeSeconds')).toEqual({ min: 1, max: next.writing.rangeMaxValue })
      expect(() => writingParamSpec('unknown' as never)).toThrow('未知写作参数')
    } finally {
      setAppConstants(original)
    }
  })

  it('工作空间文件损坏/高版本/非法字段：回退默认且高版本拒绝保存', async () => {
    await writeJson(GLOBAL_FILE(), '{bad')
    expect((await getGlobalWritingParams()).warnings[0]?.code).toBe('INVALID_JSON')
    await writeJson(GLOBAL_FILE(), '[]')
    expect((await getGlobalWritingParams()).warnings[0]?.code).toBe('INVALID_JSON')
    await writeJson(GLOBAL_FILE(), { schemaVersion: 99, params: {} })
    expect((await getGlobalWritingParams()).warnings[0]?.code).toBe('UNSUPPORTED_SCHEMA')
    await expect(saveGlobalWritingParams({ params: {} })).rejects.toThrow('更高版本')
    await writeJson(GLOBAL_FILE(), {
      schemaVersion: 1,
      params: {
        'novel.chapterWords': '2100-2500',
        unknown: { min: 1, max: 2 },
      },
    })
    const payload = await getGlobalWritingParams()
    expect(payload.warnings.map(item => item.code)).toEqual(['INVALID_FIELD', 'UNKNOWN_FIELD'])
    expect(payload.params['novel.chapterWords']).toEqual({ min: 2100, max: 2500 })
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
