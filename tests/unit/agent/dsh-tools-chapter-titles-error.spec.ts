/**
 * check_chapter_titles 工具异常收口：扫描器抛错时返回 EAGENT_MODEL 中文错误文本
 * （逐书扫描/工作空间记录读取等 IO 异常不得掀翻代理循环）。
 */
import { describe, it, expect, vi } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'

vi.mock('electron', () => ({
  app: { getPath: vi.fn(() => '/fake/userData'), getAppPath: () => process.cwd() },
  ipcMain: { handle: vi.fn() },
  safeStorage: { isEncryptionAvailable: () => false },
  utilityProcess: { fork: vi.fn() },
  webContents: { getAllWebContents: () => [] },
}))

const { mockCheckChapterTitles } = vi.hoisted(() => ({ mockCheckChapterTitles: vi.fn() }))
vi.mock('../../../src/main/fs/chapter-title-check.js', () => ({
  checkChapterTitles: mockCheckChapterTitles,
  checkWorkspaceChapterTitles: vi.fn(),
}))

import { createCheckChapterTitlesTool, setAgentIdentity } from '../../../src/main/agent/dsh-tools.js'
import { C } from '../../../src/shared/app-config.js'

const tool = createCheckChapterTitlesTool()

describe('check_chapter_titles 异常收口', () => {
  it('扫描抛错 → EAGENT_MODEL 中文失败文案（不向上抛异常）', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'inkmind-title-error-'))
    try {
      vi.spyOn(console, 'log').mockImplementation(() => {})
      mockCheckChapterTitles.mockRejectedValueOnce(new Error('EIO 读盘失败'))
      const agent = {} as Agent
      setAgentIdentity(agent, {
        agentId: 'novel-outline',
        cwd,
        agentDir: join(cwd, '.inkmind'),
        scope: { novelId: 'n-title-err', sessionId: 's1', taskId: 't1', hostSurface: 'novel' },
        allowedTools: ['check_chapter_titles'],
      })
      const text = await tool.execute(
        { scope: 'all' } as never,
        { agent, signal: new AbortController().signal } as unknown as ToolRunContext,
      ) as string
      const parsed = JSON.parse(text) as { code: string; message: string }
      expect(parsed.code).toBe('EAGENT_MODEL')
      expect(parsed.message).toBe(`${C().chapterTitleUniqueness.failureMessage}: EIO 读盘失败`)
    } finally {
      vi.restoreAllMocks()
      await rm(cwd, { recursive: true, force: true })
    }
  })
})
