/**
 * 外部驱动模式导入的写入车道：skipVersion 仍走正文装配/完整性闸门与条件原子写，
 * 但不加载版本仓库、不产生 .inkmind/history。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

vi.mock('../../../src/main/agent/version-repository-loader', () => ({
  loadVersionRepository: vi.fn(async () => {
    throw new Error('skipVersion 不应加载版本仓库')
  }),
}))

import { C } from '../../../src/shared/app-config'
import { writeAgentFile } from '../../../src/main/agent/agent-write.js'

let root = ''

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'inkmind-agent-write-skip-'))
  await mkdir(join(root, C().dirNames.mainText), { recursive: true })
  await mkdir(join(root, '.inkmind'), { recursive: true })
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
})

describe('writeAgentFile skipVersion', () => {
  it('列表页会话把小说产物写到工作空间根即拒写（必须带 <小说目录>/ 前缀）', async () => {
    await expect(writeAgentFile({
      cwd: root,
      novelId: C().globalAssistant.sessionId,
      relPath: `${C().dirNames.design}/越界.md`,
      content: '内容',
      agentId: 'global',
      taskId: 't1',
      skipVersion: true,
    })).rejects.toThrow(C().uiMessages.novelPathNeedsPrefix)
  })

  it('正文仍按装配器落盘（标题行/空行/全角缩进/尾随换行），但不写版本历史', async () => {
    const relPath = `${C().dirNames.mainText}/0001-开端${C().dirNames.bodyFileExt}`
    const result = await writeAgentFile({
      cwd: root,
      novelId: 'n1',
      relPath,
      content: '开端\n\n第一段正文。\n第二段正文。',
      agentId: 'external-mcp',
      taskId: 't1',
      skipVersion: true,
    })

    expect(result.fileChange.versionId).toBe('')
    const disk = await readFile(join(root, ...relPath.split('/')), 'utf-8')
    expect(disk).toBe(`第1章 开端\n\n${C().writing.bodyIndent}第一段正文。\n${C().writing.bodyIndent}第二段正文。\n`)
    expect(existsSync(join(root, '.inkmind', 'history'))).toBe(false)
  })

  it('完整性闸门仍拒收：落盘前抛错，磁盘保持原样', async () => {
    const relPath = `${C().dirNames.mainText}/0001-开端${C().dirNames.bodyFileExt}`
    const path = join(root, ...relPath.split('/'))
    await writeFile(path, '原内容\n', 'utf-8')

    await expect(writeAgentFile({
      cwd: root,
      novelId: 'n1',
      relPath,
      content: '开端\uFFFD坏了',
      agentId: 'external-mcp',
      taskId: 't2',
      skipVersion: true,
    })).rejects.toThrow('完整性闸门')

    expect(await readFile(path, 'utf-8')).toBe('原内容\n')
  })

  it('baseline 条件写仍生效：磁盘已变即拒绝覆盖', async () => {
    const relPath = '资料库/笔记.md'
    await mkdir(join(root, '资料库'), { recursive: true })
    await writeFile(join(root, ...relPath.split('/')), '磁盘新内容', 'utf-8')

    await expect(writeAgentFile({
      cwd: root,
      novelId: 'n1',
      relPath,
      content: '我的旧内容',
      agentId: 'external-mcp',
      taskId: 't3',
      baseline: '我的旧内容',
      skipVersion: true,
    })).rejects.toThrow(C().uiMessages.writeConflictDetected)
    expect(await readFile(join(root, ...relPath.split('/')), 'utf-8')).toBe('磁盘新内容')
  })
})
