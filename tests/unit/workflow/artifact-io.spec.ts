// 工作流产物事实读取：路径归一/配置目录拒绝、缺失与目录兜底、有界读取与截断
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { rmWithRetry } from '../../helpers/cleanup.js'
import { C } from '../../../src/shared/app-config.js'

const fsControl = vi.hoisted(() => ({ statError: null as NodeJS.ErrnoException | null }))
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...actual,
    stat: async (...args: unknown[]) => {
      if (fsControl.statError) {
        const error = fsControl.statError
        fsControl.statError = null
        throw error
      }
      return (actual.stat as (...a: unknown[]) => Promise<unknown>)(...args)
    },
  }
})

import { readArtifactFacts, readWorkspaceFile, snapshotWorkspaceFiles } from '../../../src/main/workflow/artifact-io.js'

let cwd = ''

beforeEach(async () => {
  fsControl.statError = null
  cwd = await mkdtemp(join(tmpdir(), 'inkmind-wf-artifacts-'))
})

afterEach(async () => {
  fsControl.statError = null
  await rmWithRetry(cwd)
})

describe('readWorkspaceFile', () => {
  it('拒绝非法路径与配置目录（含反斜杠/大小写变体），缺失与目录返回不存在，普通文件返回内容', async () => {
    await mkdir(join(cwd, '正文'), { recursive: true })
    await writeFile(join(cwd, '正文', '001.txt'), '正文内容', 'utf-8')
    expect(await readWorkspaceFile(cwd, '../escape.txt')).toEqual({ exists: false })
    expect(await readWorkspaceFile(cwd, '.inkmind/x.json')).toEqual({ exists: false })
    expect(await readWorkspaceFile(cwd, '.INKMIND\\x.json')).toEqual({ exists: false })
    expect(await readWorkspaceFile(cwd, '正文/missing.txt')).toEqual({ exists: false })
    expect(await readWorkspaceFile(cwd, '正文')).toEqual({ exists: false })
    expect(await readWorkspaceFile(cwd, '正文/001.txt')).toEqual({ exists: true, content: '正文内容' })
  })

  it('非 ENOENT 的 stat 失败（如权限错误）原样抛出，后续调用不受影响', async () => {
    await mkdir(join(cwd, '正文'), { recursive: true })
    await writeFile(join(cwd, '正文', '001.txt'), '内容', 'utf-8')
    fsControl.statError = Object.assign(new Error('permission denied'), { code: 'EACCES' })
    await expect(readWorkspaceFile(cwd, '正文/001.txt')).rejects.toMatchObject({ code: 'EACCES' })
    expect(fsControl.statError).toBeNull()
    expect(await readWorkspaceFile(cwd, '正文/001.txt')).toEqual({ exists: true, content: '内容' })
  })
})

describe('snapshotWorkspaceFiles', () => {
  it('存在文件返回内容摘要，缺失/目录/非法路径返回 null，内容变化后摘要不同', async () => {
    await mkdir(join(cwd, '正文'), { recursive: true })
    await writeFile(join(cwd, '正文', 'a.txt'), 'v1', 'utf-8')
    const first = await snapshotWorkspaceFiles(cwd, ['正文/a.txt', '正文/missing.txt', '正文', '../escape.txt'])
    expect(first.get('正文/a.txt')).toMatch(/^[a-f0-9]{64}$/)
    expect(first.get('正文/missing.txt')).toBeNull()
    expect(first.get('正文')).toBeNull()
    expect(first.get('../escape.txt')).toBeNull()
    await writeFile(join(cwd, '正文', 'a.txt'), 'v2', 'utf-8')
    const second = await snapshotWorkspaceFiles(cwd, ['正文/a.txt'])
    expect(second.get('正文/a.txt')).not.toBe(first.get('正文/a.txt'))
  })
})

describe('readArtifactFacts', () => {
  it('汇总存在/缺失/非法/目录/空文件/大文件事实，大文件只读取上限字节', async () => {
    await mkdir(join(cwd, '正文'), { recursive: true })
    const maxBytes = C().workflow.artifactReadMaxBytes
    const large = '汉'.repeat(Math.ceil(maxBytes / 3) + 100)
    await writeFile(join(cwd, '正文', 'large.txt'), large, 'utf-8')
    await writeFile(join(cwd, '正文', 'empty.txt'), '', 'utf-8')
    await writeFile(join(cwd, '正文', 'small.txt'), '第一段\n第二段', 'utf-8')
    const facts = await readArtifactFacts(cwd, [
      '../escape.txt',
      '.inkmind\\config.json',
      '.INKMIND/case.json',
      '正文/missing.txt',
      '正文',
      '正文/empty.txt',
      '正文/small.txt',
      '正文/large.txt',
      '正文/001.txt',
    ])
    expect(facts).toEqual([
      { path: '../escape.txt', exists: false },
      { path: '.inkmind\\config.json', exists: false },
      { path: '.INKMIND/case.json', exists: false },
      { path: '正文/missing.txt', exists: false },
      { path: '正文', exists: false },
      expect.objectContaining({ path: '正文/empty.txt', exists: true, bytes: 0, chars: 0 }),
      expect.objectContaining({ path: '正文/small.txt', exists: true, chars: 6, excerpt: '第一段\n第二段' }),
      expect.objectContaining({ path: '正文/large.txt', exists: true }),
      { path: '正文/001.txt', exists: false },
    ])
    expect(facts[5]).not.toHaveProperty('excerpt')
    const largeFact = facts[7]!
    expect(largeFact.bytes).toBe(Buffer.byteLength(large, 'utf-8'))
    expect(largeFact.chars).toBeGreaterThan(0)
    expect(largeFact.chars).toBeLessThanOrEqual(Math.ceil(maxBytes / 3))
    expect(largeFact.excerpt?.length ?? 0).toBeLessThanOrEqual(C().workflow.artifactExcerptMaxChars)
  })

  it('反斜杠路径按 POSIX 归一后可正确读取', async () => {
    await mkdir(join(cwd, '正文'), { recursive: true })
    await writeFile(join(cwd, '正文', '001.txt'), '内容', 'utf-8')
    const facts = await readArtifactFacts(cwd, ['正文\\001.txt'])
    expect(facts).toEqual([expect.objectContaining({ path: '正文\\001.txt', exists: true, bytes: 6 })])
  })

  it('截断在多字节字符中间的文件不污染后续文件解码', async () => {
    await mkdir(join(cwd, '正文'), { recursive: true })
    const maxBytes = C().workflow.artifactReadMaxBytes
    await writeFile(join(cwd, '正文', 'truncated.txt'), `${'a'.repeat(maxBytes - 1)}中`, 'utf-8')
    await writeFile(join(cwd, '正文', 'next.txt'), '好', 'utf-8')
    const facts = await readArtifactFacts(cwd, ['正文/truncated.txt', '正文/next.txt'])
    expect(facts[1]).toEqual(expect.objectContaining({
      path: '正文/next.txt', exists: true, bytes: 3, chars: 1, excerpt: '好',
    }))
  })
})
