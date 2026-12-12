/**
 * search-ops 补充覆盖（-extra，不改动 search-ops.spec.ts）
 *
 * 以受控合成树替换 readTree（默认透传真实实现），覆盖真实目录树结构上不可达的
 * flattenFiles 分支：目录节点 children 缺省（undefined）时既不下钻也不产出文件。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { rmWithRetry } from '../../helpers/cleanup'
import type { FileTreeNodeData } from '../../../src/shared/types/index.js'

const ctl = vi.hoisted(() => ({
  tree: null as FileTreeNodeData[] | null,
}))

vi.mock('../../../src/main/fs/file-ops.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/main/fs/file-ops.js')>()
  return {
    ...actual,
    readTree: (async (cwd: string, options?: Parameters<typeof actual.readTree>[1]) =>
      ctl.tree ?? actual.readTree(cwd, options)) as typeof actual.readTree,
  }
})

import { searchInFiles } from '../../../src/main/fs/search-ops.js'

let root: string
let cwd: string

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'inkmind-search-x-'))
  cwd = join(root, '书')
  await mkdir(join(cwd, '正文'), { recursive: true })
  ctl.tree = null
})

afterEach(async () => {
  ctl.tree = null
  await rmWithRetry(root).catch(() => undefined)
})

describe('flattenFiles 树展平（合成树）', () => {
  it('目录节点 children 缺省时不下钻不产出，其余文本文件照常命中', async () => {
    await writeFile(join(cwd, '正文', 'a.txt'), '目标词', 'utf-8')
    ctl.tree = [
      { type: 'directory', name: '空目录', path: '空目录', expanded: false } as FileTreeNodeData,
      {
        type: 'directory', name: '正文', path: '正文', expanded: false,
        children: [{ type: 'file', name: 'a.txt', path: '正文/a.txt', text: true }],
      },
    ]
    const result = await searchInFiles(cwd, { query: '目标词', mode: 'find' })
    expect(result.files.map(f => f.path)).toEqual(['正文/a.txt'])
  })

  it('文件节点 text 标记缺省（undefined）视为文本参与搜索', async () => {
    await writeFile(join(cwd, '正文', 'b.md'), '目标词', 'utf-8')
    ctl.tree = [
      {
        type: 'directory', name: '正文', path: '正文', expanded: false,
        children: [{ type: 'file', name: 'b.md', path: '正文/b.md' }],
      },
    ]
    const result = await searchInFiles(cwd, { query: '目标词', mode: 'find' })
    expect(result.files.map(f => f.path)).toEqual(['正文/b.md'])
  })
})
