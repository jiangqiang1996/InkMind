// 草稿复制进新书（main/agent/draft-copy）：源在草稿根内、目标在建书目录内；
// 目标父目录在 mkdir 之前就按最近存在祖先做包含性复核（链接父目录不得先被建出目录）。
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtemp, mkdir, writeFile, symlink, readFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { copyDraftsIntoNovel } from '../../../src/main/agent/draft-copy'
import { draftsRootDir } from '../../../src/main/agent/global-mount-registry'
import { rmWithRetry } from '../../helpers/cleanup'

let root: string
let agentDir: string
let novelPath: string

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'inkmind-draft-copy-'))
  agentDir = join(root, '.inkmind')
  novelPath = join(root, 'novel')
  await mkdir(join(draftsRootDir(agentDir), 'd1'), { recursive: true })
  await writeFile(join(draftsRootDir(agentDir), 'd1', 'a.md'), '草稿正文', 'utf-8')
  await mkdir(novelPath, { recursive: true })
})

afterEach(async () => {
  await rmWithRetry(root)
})

describe('copyDraftsIntoNovel', () => {
  it('草稿复制到目标目录（逐层创建），返回复制数', async () => {
    const copied = await copyDraftsIntoNovel(agentDir, novelPath, [
      { draftName: 'd1', fileName: 'a.md', targetPath: '正文/卷一/a.md' },
    ])
    expect(copied).toBe(1)
    expect(await readFile(join(novelPath, '正文', '卷一', 'a.md'), 'utf-8')).toBe('草稿正文')
  })

  it('目标父目录经链接指向工作空间外：mkdir 之前拒绝，且不在外部落盘目录', async () => {
    const outside = join(root, 'outside')
    await mkdir(outside, { recursive: true })
    await symlink(outside, join(novelPath, 'link'), process.platform === 'win32' ? 'junction' : 'dir')
    await expect(copyDraftsIntoNovel(agentDir, novelPath, [
      { draftName: 'd1', fileName: 'a.md', targetPath: 'link/newdir/a.md' },
    ])).rejects.toThrow()
    // 预检在建目录之前：外部目录不得被创建
    expect(existsSync(join(outside, 'newdir'))).toBe(false)
  })
})
