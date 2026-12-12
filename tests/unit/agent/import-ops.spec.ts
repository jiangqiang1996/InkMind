/**
 * 导入搬运工具层：计划路径归一、候选表读取、外部模式 recordVersion=false 透传。
 * 真实搬运由 import-place 的用例与 integration/external-mcp 覆盖；本文件只测编排层。
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const state = vi.hoisted(() => ({
  root: '',
  record: null as null | { id: string; path: string },
  plan: null as unknown,
  placed: null as unknown,
}))
vi.mock('../../../src/main/fs/workspace-init', () => ({
  getWorkspaceRoot: async () => (state.root ? state.root : null),
  getAppConfigPath: () => `${state.root}/.inkmind/app.json`,
}))
vi.mock('../../../src/main/fs/novel-ops', () => ({
  getNovelRecord: async () => state.record,
}))
vi.mock('../../../src/main/agent/import-place', () => ({
  importSourceDirAbs: (novelPath: string) => join(novelPath, '资料库', '导入原稿'),
  readImportPlan: async () => state.plan,
  placeImportPlan: async (input: unknown) => {
    state.placed = input
    return { titleApplied: '书', chapters: [], failed: [], design: [], holes: [], rejections: [] }
  },
}))

const { normalizePlanPath, placeImportFromDisk, readCandidateTable } = await import('../../../src/main/agent/import-ops.js')
const { C } = await import('../../../src/shared/app-config.js')

beforeEach(async () => {
  state.root = await mkdtemp(join(tmpdir(), 'inkmind-import-ops-'))
  state.record = { id: 'n1', path: join(state.root, 'n1') }
  state.plan = { version: 1, chapters: [], design: [] }
  state.placed = null
})

describe('import-ops', () => {
  it('计划路径归一：目录内绝对/相对通过，越界与非法拒绝', () => {
    const novelPath = join(state.root, 'n1')
    expect(normalizePlanPath(novelPath, join(novelPath, '资料库', '导入原稿', '搬运计划.json'))).toBe('资料库/导入原稿/搬运计划.json')
    expect(normalizePlanPath(novelPath, '资料库/导入原稿/搬运计划.json')).toBe('资料库/导入原稿/搬运计划.json')
    expect(normalizePlanPath(novelPath, '../outside.json')).toBeNull()
    expect(normalizePlanPath(novelPath, join(state.root, 'outside.json'))).toBeNull()
    expect(normalizePlanPath(novelPath, '')).toBeNull()
  })

  it('读取候选表：合法 JSON 返回，缺失/损坏返回 null', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'inkmind-import-candidates-'))
    const valid = join(dir, 'candidates.json')
    await writeFile(valid, JSON.stringify({ version: 1, files: [] }), 'utf-8')
    expect(await readCandidateTable(valid)).toEqual({ version: 1, files: [] })
    const invalid = join(dir, 'invalid.json')
    await writeFile(invalid, JSON.stringify({ files: 'nope' }), 'utf-8')
    expect(await readCandidateTable(invalid)).toBeNull()
    const broken = join(dir, 'broken.json')
    await writeFile(broken, '{', 'utf-8')
    expect(await readCandidateTable(broken)).toBeNull()
    expect(await readCandidateTable(join(dir, 'missing.json'))).toBeNull()
  })

  it('搬运编排：解析记录、读计划/候选表，recordVersion=false 透传', async () => {
    const result = await placeImportFromDisk({
      novelId: 'n1',
      planPath: '资料库/导入原稿/搬运计划.json',
      agentId: 'external-mcp',
      taskId: 't1',
      recordVersion: false,
    })
    expect(result.planPath).toBe('资料库/导入原稿/搬运计划.json')
    expect(result.outcome.titleApplied).toBe('书')
    expect(state.placed).toMatchObject({
      novelId: 'n1',
      agentId: 'external-mcp',
      taskId: 't1',
      recordVersion: false,
    })
  })

  it('工作空间未初始化 / 小说不存在 / 计划路径非法 / 计划缺失均中文拒绝', async () => {
    state.root = ''
    await expect(placeImportFromDisk({ novelId: 'n1', planPath: 'x.json', agentId: 'a', taskId: 't' }))
      .rejects.toThrow(C().uiMessages.workspaceNotReady)

    state.root = await mkdtemp(join(tmpdir(), 'inkmind-import-ops-'))
    state.record = null
    await expect(placeImportFromDisk({ novelId: 'n1', planPath: 'x.json', agentId: 'a', taskId: 't' }))
      .rejects.toThrow('小说不存在')

    state.record = { id: 'n1', path: join(state.root, 'n1') }
    await expect(placeImportFromDisk({ novelId: 'n1', planPath: '../x.json', agentId: 'a', taskId: 't' }))
      .rejects.toThrow('planPath 必须是小说目录内')

    state.plan = null
    await expect(placeImportFromDisk({ novelId: 'n1', planPath: '资料库/导入原稿/搬运计划.json', agentId: 'a', taskId: 't' }))
      .rejects.toThrow('搬运计划不存在或格式非法')
  })
})
