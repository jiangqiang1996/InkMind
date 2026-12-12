/**
 * 角色关系图读取补充（main/fs/character-graph-store）：读盘缝失败的 fail-closed 分流。
 *
 * 真实实现里 readOutline 的失败只剩读盘竞态/守卫拒绝等极窄路径，这里以模块 mock 直达：
 * 单个卡片读取失败 → 记 broken 报告（不进节点集），不影响其余卡片聚合。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { rmWithRetry } from '../../helpers/cleanup'

const { mockReadOutline } = vi.hoisted(() => ({ mockReadOutline: vi.fn() }))

vi.mock('../../../src/main/fs/outline-store.js', () => ({
  readOutline: (...args: unknown[]) => mockReadOutline(...args),
  assertOutlineFresh: () => undefined,
  hashOutlineContent: () => 'hash',
}))

import { readCharacterGraph } from '../../../src/main/fs/character-graph-store'

let cwd: string
const GRAPH = '设计/角色设计/角色关系图.rel'

beforeEach(async () => {
  mockReadOutline.mockReset()
  cwd = await mkdtemp(join(tmpdir(), 'cgraph-store-extra-'))
  await mkdir(join(cwd, '设计', '角色设计'), { recursive: true })
  await writeFile(join(cwd, GRAPH), '{ "version": 1 }\n', 'utf-8')
  await writeFile(join(cwd, '设计', '角色设计', '好卡.md'), '---\nid: ok\nname: 好卡\n---\n正文', 'utf-8')
  await writeFile(join(cwd, '设计', '角色设计', '坏卡.md'), '---\nid: bad\nname: 坏卡\n---\n正文', 'utf-8')
})

afterEach(async () => {
  await rmWithRetry(cwd)
})

describe('readCharacterGraph 读盘失败分流', () => {
  it('单卡读取失败记 broken（中文原因），其余卡片照常聚合', async () => {
    mockReadOutline.mockImplementation(async (_cwd: string, rel: string) => {
      if (rel.endsWith('坏卡.md')) throw new Error('文件已被锁定')
      return { content: '---\nid: ok\nname: 好卡\n---\n正文', mtimeMs: 7, hash: 'h' }
    })

    const result = await readCharacterGraph(cwd, GRAPH)

    expect(result.broken).toEqual([{ path: '设计/角色设计/坏卡.md', errors: ['文件已被锁定'] }])
    expect(result.nodes.map(node => node.card.id)).toEqual(['ok'])
    expect(result.nodes[0].mtimeMs).toBe(7)
    expect(result.nodes[0].hash).toBe('h')
  })
})
