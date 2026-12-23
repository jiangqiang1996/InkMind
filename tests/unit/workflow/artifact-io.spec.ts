// 工作流产物事实读取：路径归一/配置目录拒绝、缺失与目录兜底、有界读取与截断
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { rmWithRetry } from '../../helpers/cleanup.js'
import { C, setAppConstants } from '../../../src/shared/app-config.js'

const fsControl = vi.hoisted(() => ({
  statError: null as NodeJS.ErrnoException | null,
  readdirError: null as NodeJS.ErrnoException | null,
}))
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
    readdir: async (...args: unknown[]) => {
      if (fsControl.readdirError) {
        const error = fsControl.readdirError
        fsControl.readdirError = null
        throw error
      }
      return (actual.readdir as (...a: unknown[]) => Promise<unknown>)(...args)
    },
  }
})

import { readArtifactFacts, readWorkspaceFile, snapshotWorkspaceFiles } from '../../../src/main/workflow/artifact-io.js'

let cwd = ''

beforeEach(async () => {
  fsControl.statError = null
  fsControl.readdirError = null
  cwd = await mkdtemp(join(tmpdir(), 'inkmind-wf-artifacts-'))
})

afterEach(async () => {
  fsControl.statError = null
  fsControl.readdirError = null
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
    // 目录级声明形态（结尾 /）同样不是可读文件
    expect(await readWorkspaceFile(cwd, '正文/')).toEqual({ exists: false })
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
    const first = await snapshotWorkspaceFiles(cwd, ['正文/a.txt', '正文/missing.txt', '正文', '../escape.txt', '不存在/'])
    expect(first.get('正文/a.txt')).toMatch(/^[a-f0-9]{64}$/)
    expect(first.get('正文/missing.txt')).toBeNull()
    expect(first.get('正文')).toBeNull()
    expect(first.get('../escape.txt')).toBeNull()
    // 目录声明但目录不存在：不可读快照为 null（下一次出现内容即视为变化）
    expect(first.get('不存在/')).toBeNull()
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

  it('目录级声明（结尾 /）：目录存在即事实成立并带文件名摘录；缺失为不存在', async () => {
    await mkdir(join(cwd, '集纲'), { recursive: true })
    await writeFile(join(cwd, '集纲', '0001-开端.md'), 'x', 'utf-8')
    await writeFile(join(cwd, '集纲', '0002-发展.md'), 'y', 'utf-8')
    const facts = await readArtifactFacts(cwd, ['集纲/', '空目录/', '..\\escape/'])
    expect(facts[0]).toMatchObject({ path: '集纲/', exists: true })
    expect(facts[0]!.excerpt).toContain('0001-开端.md')
    expect(facts[1]).toEqual({ path: '空目录/', exists: false })
    expect(facts[2]).toEqual({ path: '..\\escape/', exists: false })
  })

  it('目录级声明的快照覆盖子树：新增与修改文件都改变摘要', async () => {
    await mkdir(join(cwd, '集纲'), { recursive: true })
    const before = await snapshotWorkspaceFiles(cwd, ['集纲/'])
    expect(before.get('集纲/')).toMatch(/^[a-f0-9]{64}$/)
    await writeFile(join(cwd, '集纲', '0001.md'), 'x', 'utf-8')
    const afterAdd = await snapshotWorkspaceFiles(cwd, ['集纲/'])
    expect(afterAdd.get('集纲/')).not.toBe(before.get('集纲/'))
    await writeFile(join(cwd, '集纲', '0001.md'), 'y', 'utf-8')
    const afterEdit = await snapshotWorkspaceFiles(cwd, ['集纲/'])
    expect(afterEdit.get('集纲/')).not.toBe(afterAdd.get('集纲/'))
  })

  it('目录级声明：stat 故障/同名文件顶替按不存在收口，子目录不可读仍产出摘要', async () => {
    await mkdir(join(cwd, '集纲', '子'), { recursive: true })
    await writeFile(join(cwd, '集纲', '子', 'a.md'), 'x', 'utf-8')
    await writeFile(join(cwd, '集纲', 'b.md'), 'y', 'utf-8')
    // 正常快照：走进子目录（排序比较器也因同级两项而执行）
    const okDigest = await snapshotWorkspaceFiles(cwd, ['集纲/'])
    expect(okDigest.get('集纲/')).toMatch(/^[a-f0-9]{64}$/)
    // stat 故障（权限）：无法确认存在 → exists:false
    fsControl.statError = Object.assign(new Error('EACCES'), { code: 'EACCES' })
    expect(await readArtifactFacts(cwd, ['集纲/'])).toEqual([{ path: '集纲/', exists: false }])
    // 同名普通文件顶替目录：不是目录 → exists:false
    await writeFile(join(cwd, '不是目录'), 'x', 'utf-8')
    expect(await readArtifactFacts(cwd, ['不是目录/'])).toEqual([{ path: '不是目录/', exists: false }])
    // readdir 失败：不抛，按 <unreadable> 参与摘要（摘要与正常快照不同，下一次仍能感知变化）
    fsControl.readdirError = Object.assign(new Error('EACCES'), { code: 'EACCES' })
    const failedDigest = await snapshotWorkspaceFiles(cwd, ['集纲/'])
    expect(failedDigest.get('集纲/')).toMatch(/^[a-f0-9]{64}$/)
    expect(failedDigest.get('集纲/')).not.toBe(okDigest.get('集纲/'))
  })

  it('目录快照受条目预算约束：预算内变化可见、预算外不再全量哈希、新增条目仍改变摘要', async () => {
    await mkdir(join(cwd, '集纲'), { recursive: true })
    for (const name of ['a.md', 'b.md', 'c.md', 'd.md']) await writeFile(join(cwd, '集纲', name), name, 'utf-8')
    const factory = C()
    setAppConstants({ ...factory, limits: { ...factory.limits, artifactDigestMaxEntries: 2, artifactDigestMaxDepth: 16 } })
    try {
      const first = await snapshotWorkspaceFiles(cwd, ['集纲/'])
      // 排序后前两个在预算内：内容修改改变摘要
      await writeFile(join(cwd, '集纲', 'a.md'), 'changed', 'utf-8')
      const afterFirstEdit = await snapshotWorkspaceFiles(cwd, ['集纲/'])
      expect(afterFirstEdit.get('集纲/')).not.toBe(first.get('集纲/'))
      // 预算外条目不再哈希：内容修改不改变摘要（有界工作的直接证据）
      await writeFile(join(cwd, '集纲', 'd.md'), 'changed-beyond-budget', 'utf-8')
      const afterBeyondEdit = await snapshotWorkspaceFiles(cwd, ['集纲/'])
      expect(afterBeyondEdit.get('集纲/')).toBe(afterFirstEdit.get('集纲/'))
      // 截断标记带该层条目数：预算外新增条目仍能被感知
      await writeFile(join(cwd, '集纲', 'e.md'), 'new', 'utf-8')
      expect((await snapshotWorkspaceFiles(cwd, ['集纲/'])).get('集纲/')).not.toBe(afterBeyondEdit.get('集纲/'))
    } finally {
      setAppConstants(factory)
    }
  })

  it('目录快照受深度预算约束：超深子树以标记收口，快照稳定不抛', async () => {
    let dir = join(cwd, '深')
    await mkdir(dir, { recursive: true })
    for (let i = 0; i < 4; i += 1) {
      dir = join(dir, `层${i}`)
      await mkdir(dir)
    }
    await writeFile(join(dir, '底部.md'), 'x', 'utf-8')
    const factory = C()
    setAppConstants({ ...factory, limits: { ...factory.limits, artifactDigestMaxDepth: 1 } })
    try {
      const first = await snapshotWorkspaceFiles(cwd, ['深/'])
      expect(first.get('深/')).toMatch(/^[a-f0-9]{64}$/)
      expect(await snapshotWorkspaceFiles(cwd, ['深/'])).toEqual(first)
    } finally {
      setAppConstants(factory)
    }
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
