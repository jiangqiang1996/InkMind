import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, mkdir, realpath, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import type * as FsPromises from 'node:fs/promises'

// 目录实读失败（占用/权限/句柄故障）只能在桩里稳定复现：childrenForDirectory 对 readdir
// 失败按「快照为空」降级，这条路径与真实文件系统用例互补，故单独立一份只桩 readdir 的 spec。
const mockReaddir = vi.hoisted(() => vi.fn())

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof FsPromises>()
  return { ...actual, readdir: mockReaddir }
})

import {
  clearTaskReadGrantState,
  consumeSelectionTicket,
  createTaskReadGrant,
  issueNativeSelectionTicket,
} from '../../../src/main/agent/task-read-grant.js'
import { rmWithRetry } from '../../helpers/cleanup'

const SENDER_ID = 83
const NOVEL_ID = 'novel-grant-io'

describe('TaskReadGrant 目录快照的实读降级', () => {
  let root: string
  let workspace: string
  let external: string

  beforeEach(async () => {
    clearTaskReadGrantState()
    root = await mkdtemp(join(tmpdir(), 'inkmind-grant-io-'))
    workspace = join(root, 'workspace')
    external = join(root, 'external')
    await mkdir(workspace, { recursive: true })
    await mkdir(external, { recursive: true })
    await writeFile(join(external, '选中.txt'), '外部选中内容', 'utf8')
    mockReaddir.mockRejectedValue(Object.assign(new Error('EPERM: 目录占用'), { code: 'EPERM' }))
  })

  afterEach(async () => {
    clearTaskReadGrantState()
    await rmWithRetry(root)
  })

  it('目录实读失败：签票照常，清单退化为已选文件（无已选文件即空目录）', async () => {
    const selectionId = await issueNativeSelectionTicket({
      novelId: NOVEL_ID,
      senderId: SENDER_ID,
      cwd: workspace,
      files: [join(external, '选中.txt')],
      directoryRoots: [external],
    })
    const grant = createTaskReadGrant('task-io-root', consumeSelectionTicket(selectionId, SENDER_ID, NOVEL_ID))
    const target = await grant.resolvePath(workspace, external)
    expect(target?.kind).toBe('directory')
    // 已选文件的名字按选中路线推导，不依赖目录实读
    await expect(grant.listDirectory(target!)).resolves.toBe('选中.txt')

    const emptySelection = await issueNativeSelectionTicket({
      novelId: NOVEL_ID,
      senderId: SENDER_ID,
      cwd: workspace,
      files: [],
      directoryRoots: [await realpath(external)],
    })
    const emptyGrant = createTaskReadGrant('task-io-empty', consumeSelectionTicket(emptySelection, SENDER_ID, NOVEL_ID))
    const emptyTarget = await emptyGrant.resolvePath(workspace, external)
    await expect(emptyGrant.listDirectory(emptyTarget!)).resolves.toBe('（空目录）')
  })
})