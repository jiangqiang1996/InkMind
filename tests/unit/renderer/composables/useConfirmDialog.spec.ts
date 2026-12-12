/**
 * useConfirmDialog 单元测试
 *
 * 覆盖契约：把 naive-ui 的五路回调（positive/negative/close/mask/esc）包装为可 await 的
 * Promise——confirm 的 true/false 二值、confirmUnsaved 的 save/discard/cancel 三值、
 * 以及「回调未触发前 Promise 不 settle」（回归：直接 await DialogReactive 会立即 resolve，
 * 取消分支永远走不到）。
 * node 环境不渲染组件：vi.mock('naive-ui') 注入 dialog.warning 桩，从调用实参取回调手动触发。
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'

// hoisted 稳定句柄：vi.mock 工厂被提升，须先于工厂求值存在
const warningMock = vi.hoisted(() => vi.fn())
const useDialogMock = vi.hoisted(() => vi.fn(() => ({ warning: warningMock })))

vi.mock('naive-ui', () => ({
  useDialog: useDialogMock,
}))

import { useConfirmDialog } from '@/renderer/composables/useConfirmDialog'
import { dispatchEscape, type EscapeKeyboardEvent } from '@/renderer/utils/escape-layers'

/** dialog.warning 收到的选项形状（仅列本测试关心的键） */
interface CapturedDialogOptions {
  title?: unknown
  content?: unknown
  onPositiveClick: () => void
  onNegativeClick: () => void
  onClose: () => void
  onMaskClick: () => void
  onEsc: () => void
}

/** dialog.warning 最近一次调用收到的选项（含四路回调） */
function lastDialogOptions(): CapturedDialogOptions {
  expect(warningMock).toHaveBeenCalledTimes(1)
  return warningMock.mock.calls[0][0] as CapturedDialogOptions
}

/** 断言 Promise 在当前微任务队列排空后仍未 settle（悬挂语义） */
async function expectPending(promise: Promise<unknown>): Promise<void> {
  const settled = await Promise.race([
    promise.then(() => true),
    Promise.resolve().then(() => false).then(() => false),
  ])
  expect(settled).toBe(false)
}

describe('useConfirmDialog', () => {
  beforeEach(() => {
    warningMock.mockReset()
    useDialogMock.mockClear()
  })

  describe('confirm 二值确认', () => {
    it('点击确认（onPositiveClick）→ resolve true', async () => {
      const { confirm } = useConfirmDialog()
      const promise = confirm({ title: '删除', content: '确定删除该章节？' })
      lastDialogOptions().onPositiveClick!()
      await expect(promise).resolves.toBe(true)
    })

    it('点击取消（onNegativeClick）→ resolve false', async () => {
      const { confirm } = useConfirmDialog()
      const promise = confirm({ title: '删除', content: '确定删除该章节？' })
      lastDialogOptions().onNegativeClick!()
      await expect(promise).resolves.toBe(false)
    })

    it('关闭按钮（onClose）与遮罩点击（onMaskClick）均视为取消 → resolve false', async () => {
      const { confirm } = useConfirmDialog()
      const viaClose = confirm({ title: 't', content: 'c' })
      lastDialogOptions().onClose!()
      await expect(viaClose).resolves.toBe(false)

      warningMock.mockReset()
      const viaMask = confirm({ title: 't', content: 'c' })
      lastDialogOptions().onMaskClick!()
      await expect(viaMask).resolves.toBe(false)
    })

    it('Esc 关闭（onEsc）→ resolve false（naive-ui 的 Esc 只派发 onEsc，缺此路 awaited Promise 永不落定）', async () => {
      const { confirm } = useConfirmDialog()
      const promise = confirm({ title: 't', content: 'c' })
      lastDialogOptions().onEsc!()
      await expect(promise).resolves.toBe(false)
    })

    it('Esc 经仲裁栈关闭最上面的确认框：销毁 naive 实例、落定 Promise，且该层随即注销', async () => {
      const destroy = vi.fn()
      warningMock.mockReturnValueOnce({ destroy })
      const { confirm } = useConfirmDialog()
      const promise = confirm({ title: 't', content: 'c' })
      const event = (): EscapeKeyboardEvent => ({
        key: 'Escape',
        preventDefault: vi.fn(),
        stopImmediatePropagation: vi.fn(),
      })

      expect(dispatchEscape(event())).toBe(true)
      await expect(promise).resolves.toBe(false)
      expect(destroy).toHaveBeenCalledTimes(1)
      // 已注销：同一确认框不会再消费第二次 Esc
      expect(dispatchEscape(event())).toBe(false)
    })

    it('回调触发前 Promise 保持悬挂（不会像直接 await DialogReactive 那样立即 resolve）', async () => {
      const { confirm } = useConfirmDialog()
      const promise = confirm({ title: 't', content: 'c' })
      await expectPending(promise)
      // 用例收尾：落定悬挂 Promise，避免遗留
      lastDialogOptions().onPositiveClick!()
      await promise
    })

    it('title/content 原样传入 dialog.warning（用户可见内容的传递契约）', async () => {
      const { confirm } = useConfirmDialog()
      const promise = confirm({ title: '放弃修改？', content: '当前章节存在未保存内容' })
      const options = lastDialogOptions()
      expect(options.title).toBe('放弃修改？')
      expect(options.content).toBe('当前章节存在未保存内容')
      lastDialogOptions().onClose!()
      await promise
    })
  })

  describe('confirmUnsaved 三值确认', () => {
    it('positive → save，negative → discard', async () => {
      const { confirmUnsaved } = useConfirmDialog()
      const savePromise = confirmUnsaved({ title: 't', content: 'c' })
      lastDialogOptions().onPositiveClick!()
      await expect(savePromise).resolves.toBe('save')

      warningMock.mockReset()
      const discardPromise = confirmUnsaved({ title: 't', content: 'c' })
      lastDialogOptions().onNegativeClick!()
      await expect(discardPromise).resolves.toBe('discard')
    })

    it('close 与 mask 均 → cancel（区别于 discard：取消关闭不丢数据）', async () => {
      const { confirmUnsaved } = useConfirmDialog()
      const viaClose = confirmUnsaved({ title: 't', content: 'c' })
      lastDialogOptions().onClose!()
      await expect(viaClose).resolves.toBe('cancel')

      warningMock.mockReset()
      const viaMask = confirmUnsaved({ title: 't', content: 'c' })
      lastDialogOptions().onMaskClick!()
      await expect(viaMask).resolves.toBe('cancel')
    })

    it('Esc 关闭 → cancel（同关闭/遮罩：取消关闭不丢数据）', async () => {
      const { confirmUnsaved } = useConfirmDialog()
      const promise = confirmUnsaved({ title: 't', content: 'c' })
      lastDialogOptions().onEsc!()
      await expect(promise).resolves.toBe('cancel')
    })

    it('Esc 经仲裁栈关闭：销毁实例并 resolve cancel', async () => {
      const destroy = vi.fn()
      warningMock.mockReturnValueOnce({ destroy })
      const { confirmUnsaved } = useConfirmDialog()
      const promise = confirmUnsaved({ title: 't', content: 'c' })
      const consumed = dispatchEscape({
        key: 'Escape',
        preventDefault: vi.fn(),
        stopImmediatePropagation: vi.fn(),
      })
      await expect(promise).resolves.toBe('cancel')
      expect(consumed).toBe(true)
      expect(destroy).toHaveBeenCalledTimes(1)
    })

    it('回调触发前 Promise 保持悬挂', async () => {
      const { confirmUnsaved } = useConfirmDialog()
      const promise = confirmUnsaved({ title: 't', content: 'c' })
      await expectPending(promise)
      lastDialogOptions().onNegativeClick!()
      await promise
    })
  })
})
