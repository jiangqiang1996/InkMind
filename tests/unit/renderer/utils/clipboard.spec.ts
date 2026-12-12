/**
 * 剪贴板写入单测（src/renderer/utils/clipboard.ts）
 * 覆盖三态：空串静默、写入成功、写入失败；空串不得触碰剪贴板。
 */
import { describe, it, expect, vi, afterEach } from 'vitest'
import { copyTextToClipboard } from '@/renderer/utils/clipboard'

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('copyTextToClipboard', () => {
  it('空串按 empty 返回且不调用剪贴板', async () => {
    const writeText = vi.fn(async () => undefined)
    vi.stubGlobal('navigator', { clipboard: { writeText } })
    await expect(copyTextToClipboard('')).resolves.toBe('empty')
    expect(writeText).not.toHaveBeenCalled()
  })

  it('写入成功返回 ok', async () => {
    const writeText = vi.fn(async () => undefined)
    vi.stubGlobal('navigator', { clipboard: { writeText } })
    await expect(copyTextToClipboard('ABC-123')).resolves.toBe('ok')
    expect(writeText).toHaveBeenCalledWith('ABC-123')
  })

  it('剪贴板拒绝返回 failed（不向调用方抛错）', async () => {
    const writeText = vi.fn(async () => { throw new Error('denied') })
    vi.stubGlobal('navigator', { clipboard: { writeText } })
    await expect(copyTextToClipboard('ABC-123')).resolves.toBe('failed')
  })

  it('剪贴板不可用（navigator 无 clipboard）同样返回 failed', async () => {
    vi.stubGlobal('navigator', {})
    await expect(copyTextToClipboard('ABC-123')).resolves.toBe('failed')
  })
})
