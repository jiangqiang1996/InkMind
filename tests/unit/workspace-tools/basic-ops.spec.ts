/** 内部/外部共用的基础确定性操作：工作空间/小说上下文与清单。 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { join } from 'node:path'

const state = vi.hoisted(() => ({
  root: '' as string,
  records: [] as Array<{ id: string; name: string; author?: string; path: string; lastOpenedAt: string | null; chapterCount: number }>,
  novel: null as null | { id: string; name: string; path: string },
}))
vi.mock('../../../src/main/fs/workspace-init', () => ({
  getWorkspaceRoot: async () => (state.root ? state.root : null),
  getAppConfigPath: () => `${state.root}/.inkmind/app.json`,
}))
vi.mock('../../../src/main/fs/novel-ops', () => ({
  listNovelRecords: async () => state.records,
  getNovelRecord: async (_root: string, id: string) => (state.novel && state.novel.id === id ? state.novel : null),
  createNovel: async () => ({ id: 'new', name: '新书', path: `${state.root}/new`, author: '' }),
}))
vi.mock('../../../src/main/mcp-server/broadcast', () => ({
  broadcastNovelsChanged: vi.fn(),
}))

const { createNovelRecord, listNovelOptions, listNovelSummaries, novelContext, requireWorkspace } = await import('../../../src/main/workspace-tools/basic-ops.js')
const { C } = await import('../../../src/shared/app-config.js')

beforeEach(() => {
  state.root = 'C:/ws'
  state.novel = { id: 'n1', name: '书一', path: 'C:/ws/n1' }
  state.records = [
    { id: 'n1', name: '书一', author: '作者', path: 'C:/ws/n1', lastOpenedAt: '2026-01-01T00:00:00.000Z', chapterCount: 2 },
    { id: 'n2', name: '书二', path: 'C:/ws/n2', lastOpenedAt: null, chapterCount: 0 },
  ]
})

describe('workspace-tools/basic-ops', () => {
  it('requireWorkspace / novelContext：正常与未就绪/不存在', async () => {
    expect(await requireWorkspace()).toEqual({ root: 'C:/ws', agentDir: join('C:/ws', '.inkmind') })
    expect(await novelContext('n1')).toEqual({ novelId: 'n1', cwd: 'C:/ws/n1' })
    await expect(novelContext('nope')).rejects.toThrow('小说不存在')

    state.root = ''
    await expect(requireWorkspace()).rejects.toThrow(C().uiMessages.workspaceNotReady)
  })

  it('内部清单保持 id/name/author/path(+kind)；外部清单附加 AGENTS.md 并按最近打开倒序', async () => {
    expect(await listNovelSummaries()).toEqual([
      { id: 'n1', name: '书一', author: '作者', path: 'C:/ws/n1', kind: 'novel' },
      { id: 'n2', name: '书二', author: '', path: 'C:/ws/n2', kind: 'novel' },
    ])
    const options = await listNovelOptions()
    expect(options[0].id).toBe('n1')
    expect(options[0].instructionsPath).toBe(join('C:/ws/n1', C().paths.workspaceInstructionsFile))
    expect(options[1].id).toBe('n2')
  })

  it('createNovelRecord 走同一建书入口', async () => {
    const novel = await createNovelRecord({ name: '新书' })
    expect(novel.id).toBe('new')
  })
})
