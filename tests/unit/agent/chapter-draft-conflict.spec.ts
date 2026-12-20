// 章节草稿 CAS 冲突后的读数故障：不得伪称已 rebase，读盘错误原样上抛且提交占位释放。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const readState = vi.hoisted(() => ({ failOn: 0 }))

vi.mock('node:fs/promises', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...actual,
    readFile: async (...args: Parameters<typeof actual.readFile>) => {
      if (readState.failOn > 0) {
        readState.failOn -= 1
        if (readState.failOn === 0) throw Object.assign(new Error('EIO: 读盘失败'), { code: 'EIO' })
      }
      return actual.readFile(...args)
    },
  }
})

vi.mock('electron', () => ({ app: { getAppPath: () => process.cwd() } }))

import {
  appendChapterBlocks,
  beginChapterDraft,
  chapterDraftSnapshot,
  commitChapterDraft,
  discardDraftsForTask,
} from '../../../src/main/agent/chapter-draft.js'
import { releaseVersionRepository } from '../../../src/main/agent/version-repository.js'
import { C } from '../../../src/shared/app-config.js'
import { rmWithRetry } from '../../helpers/cleanup'

const NOVEL_ID = 'novel-draft-conflict-read'
const BODY = `${C().dirNames.mainText}/第1章.txt`

let cwd = ''

function identity(): { novelId: string; cwd: string; ownerTaskId: string } {
  return { novelId: NOVEL_ID, cwd, ownerTaskId: 't1' }
}

beforeEach(async () => {
  readState.failOn = 0
  cwd = await mkdtemp(join(tmpdir(), 'inkmind-draft-conflict-read-'))
  await mkdir(join(cwd, C().dirNames.mainText), { recursive: true })
  await writeFile(join(cwd, BODY), '第1章 旧风\n\n　　旧段。\n', 'utf-8')
})

afterEach(async () => {
  readState.failOn = 0
  discardDraftsForTask('t1')
  releaseVersionRepository(cwd, NOVEL_ID)
  await rmWithRetry(cwd)
})

describe('commitChapterDraft CAS 冲突后的重读故障', () => {
  it('冲突后重读失败：原样上抛读盘错误、不返回 rebased、草稿保留可重试', async () => {
    const begun = beginChapterDraft(identity(), identity(), BODY)
    expect(begun.ok).toBe(true)
    if (!begun.ok) return
    const appended = appendChapterBlocks(begun.draftId, ['第1章 新风', '新段。'], identity())
    expect(appended.ok).toBe(true)
    // 外部改写触发 CAS 冲突；随后冲突分支重读目标失败（第 2 次 readFile）
    await writeFile(join(cwd, BODY), '第1章 外部风\n\n　　外部段。\n', 'utf-8')
    readState.failOn = 2
    await expect(commitChapterDraft(begun.draftId, {
      agentId: 'novel-writer',
      taskId: 't1',
      owner: identity(),
    })).rejects.toThrow('读盘失败')
    expect(chapterDraftSnapshot(begun.draftId)).toMatchObject({ committing: false, hardStopped: false })
    readState.failOn = 0
    expect(await readFile(join(cwd, BODY), 'utf-8')).toContain('外部风')
  })
})
