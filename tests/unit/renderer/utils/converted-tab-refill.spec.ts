// 图片标签转文本标签后的磁盘回填（utils/converted-tab-refill.ts）：
// 图片标签从不持有文本缓冲与 CAS 基准，转回文本后必须读盘回填，否则键入即以无基准写盘
// 覆盖真实内容。本组钉住回填裁决的四条分支与「用户已键入」「标签已关闭」两个竞态窗口。
import { describe, it, expect, vi } from 'vitest'
import { refillConvertedTextTab, type ConvertedTabRefillIo } from '../../../../src/renderer/utils/converted-tab-refill'

interface Harness {
  io: ConvertedTabRefillIo
  buffers: Map<string, { content: string; saveState: string }>
  baselines: Map<string, string | undefined>
  filled: Array<[string, string]>
  readFileResult: { content: string } | Error
  closedTabIds: Set<string>
}

function makeHarness(overrides: Partial<Pick<Harness, 'readFileResult' | 'closedTabIds'>> = {}): Harness {
  const buffers = new Map<string, { content: string; saveState: string }>([
    ['设计/封面.md', { content: '', saveState: 'clean' }],
  ])
  const baselines = new Map<string, string | undefined>()
  const filled: Array<[string, string]> = []
  const closedTabIds = overrides.closedTabIds ?? new Set<string>()
  const readFileResult = overrides.readFileResult ?? { content: '磁盘真实内容' }
  const io: ConvertedTabRefillIo = {
    readFile: vi.fn(async () => {
      if (readFileResult instanceof Error) throw readFileResult
      return readFileResult
    }),
    tabExists: id => !closedTabIds.has(id),
    bufferState: id => buffers.get(id),
    setBufferClean: (id, content) => {
      buffers.set(id, { content, saveState: 'clean' })
    },
    setDiskBaseline: (id, content) => {
      if (content === undefined) baselines.delete(id)
      else baselines.set(id, content)
    },
    onBufferFilled: (id, content) => {
      filled.push([id, content])
    },
  }
  return { io, buffers, baselines, filled, readFileResult, closedTabIds }
}

describe('refillConvertedTextTab（图片标签转文本后的磁盘回填）', () => {
  it('读盘成功且缓冲仍是转换占位空 clean 态：落内容 + CAS 基准 + 字数基线回调', async () => {
    const h = makeHarness()
    await refillConvertedTextTab('设计/封面.md', h.io)
    expect(h.buffers.get('设计/封面.md')).toEqual({ content: '磁盘真实内容', saveState: 'clean' })
    expect(h.baselines.get('设计/封面.md')).toBe('磁盘真实内容')
    expect(h.filled).toEqual([['设计/封面.md', '磁盘真实内容']])
  })

  it('await 窗口内用户已键入（dirty）：不动缓冲，只落 CAS 基准让保存走分叉检测', async () => {
    const h = makeHarness()
    // 模拟竞态：读盘 resolve 前用户键入（占位缓冲变 dirty）
    const io = h.io
    const original = io.readFile.bind(io)
    io.readFile = vi.fn(async tabId => {
      h.buffers.set(tabId, { content: '用户键入', saveState: 'dirty' })
      return (await original(tabId))!
    })
    await refillConvertedTextTab('设计/封面.md', io)
    expect(h.buffers.get('设计/封面.md')).toEqual({ content: '用户键入', saveState: 'dirty' })
    expect(h.baselines.get('设计/封面.md')).toBe('磁盘真实内容')
    expect(h.filled).toEqual([])
  })

  it('读盘失败（文件读不到）：抹掉 CAS 基准，不落缓冲不误报被改过', async () => {
    const h = makeHarness({ readFileResult: new Error('ENOENT') })
    await refillConvertedTextTab('设计/封面.md', h.io)
    expect(h.buffers.get('设计/封面.md')).toEqual({ content: '', saveState: 'clean' })
    expect(h.baselines.has('设计/封面.md')).toBe(false)
    expect(h.filled).toEqual([])
  })

  it('await 窗口内标签被关闭：不动任何状态（防孤儿缓冲泄漏）', async () => {
    const h = makeHarness({ closedTabIds: new Set(['设计/封面.md']) })
    await refillConvertedTextTab('设计/封面.md', h.io)
    expect(h.buffers.get('设计/封面.md')).toEqual({ content: '', saveState: 'clean' })
    expect(h.baselines.size).toBe(0)
    expect(h.filled).toEqual([])
  })
})
