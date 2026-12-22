// @vitest-environment jsdom
/**
 * 对话助手消息过程展示契约（对齐 DeepSeek Harness 桌面端 ui-chat）：
 * - 流式短回复段每次增量立即渲染全文（不再被 48 字步长冻结在首块）；
 * - 思考/工具/子会话聚合为过程组，组头实时显示运行活动与详情，组正文默认收起；
 * - 整轮正常完成后过程折叠进「已完成 / 已完成，用时 X」控件，阶段回复与最终回复始终可见；
 * - 失败/中止保持过程展开且不可折叠；
 * - 思考行使用 Harness ReasoningRow 标题「思考」与首行预览，展开为紧凑 Markdown。
 */
import { afterEach, describe, expect, it } from 'vitest'
import { createApp, defineComponent, h, nextTick, reactive, type App, type VNodeChild } from 'vue'
import ChatMessage from '@renderer/components/chat/ChatMessage.vue'
import type { ChatMessage as ChatMessageType } from '@shared/types'

let app: App | null = null
let root: HTMLElement

function mountMessage(initial: ChatMessageType, isStreaming = false): {
  state: { message: ChatMessageType; isStreaming: boolean }
  el: HTMLElement
} {
  const state = reactive({ message: initial, isStreaming })
  const Root = defineComponent({
    setup: () => () => h(ChatMessage, { message: state.message, isStreaming: state.isStreaming }),
  })
  root = document.createElement('div')
  document.body.appendChild(root)
  app = createApp(Root)
  // naive-ui 经 unplugin 按需注入（vitest 无该插件）：渲染函数桩保住按钮插槽与属性
  app.component('NButton', {
    setup: (_props: unknown, { slots, attrs }: { slots: { default?: () => VNodeChild }; attrs: Record<string, unknown> }) =>
      () => h('button', { ...attrs } as Record<string, never>, slots.default?.() as never),
  })
  app.mount(root)
  return { state, el: root }
}

function assistantMessage(overrides: Partial<ChatMessageType> = {}): ChatMessageType {
  return {
    id: 'a1',
    role: 'assistant',
    content: '',
    timestamp: '2026-01-01T00:00:00.000Z',
    taskId: 't1',
    streamState: 'streaming',
    ...overrides,
  }
}

afterEach(() => {
  app?.unmount()
  root?.remove()
  app = null
})

describe('ChatMessage Harness ui-chat 过程展示', () => {
  it('流式短正文每次增长立即渲染最新全文（修复 48 字步长冻结）', async () => {
    const message = assistantMessage({ timeline: [{ kind: 'text', text: '我先' }] })
    const { state, el } = mountMessage(message, true)
    expect(el.querySelector('.message-content.reply')?.textContent).toBe('我先')

    state.message.timeline![0] = { kind: 'text', text: '我先读取剧本设定和角色表。' }
    await nextTick()
    expect(el.querySelector('.message-content.reply')?.textContent).toBe('我先读取剧本设定和角色表。')

    // 短正文被工具调用打断后已关闭组，仍保留完整阶段回复
    state.message.timeline!.push({ kind: 'tool', tool: { id: 'c1', tool: 'read', phase: 'start', paramsSummary: '设计/剧本设定.md', loading: true } })
    await nextTick()
    expect(el.querySelector('.message-content.reply')?.textContent).toBe('我先读取剧本设定和角色表。')
    expect(el.querySelector('.process-group-header')?.textContent).toContain('正在读取文件 · 设计/剧本设定.md')
  })

  it('运行组头实时切换活动→下一步分析；完成后整轮折叠、回复保留；展开后可逐层查看过程', async () => {
    const message = assistantMessage({
      timeline: [
        { kind: 'reasoning', reasoning: { content: '先读设定\n再读角色表', loading: false } },
        { kind: 'tool', tool: { id: 'c1', tool: 'read', phase: 'start', paramsSummary: '设计/剧本设定.md', loading: true } },
      ],
    })
    const { state, el } = mountMessage(message, true)
    // 运行中：无整轮控件；组头显示工具活动与详情，组正文默认收起（仍在 DOM 中）
    expect(el.querySelector('.turn-process')).toBeNull()
    expect(el.querySelector('.process-group-header')?.textContent).toContain('正在读取文件 · 设计/剧本设定.md')
    expect(el.querySelector('.process-group-body')?.hasAttribute('hidden')).toBe(true)
    expect(el.querySelector('.tool-row')).not.toBeNull()

    // 工具结束、模型思考下一步：仍有类别计数 → 「已读取文件，正在思考下一步」
    state.message.timeline![1] = { kind: 'tool', tool: { id: 'c1', tool: 'read', phase: 'end', paramsSummary: '设计/剧本设定.md', loading: false, success: true } }
    await nextTick()
    expect(el.querySelector('.process-group-header')?.textContent).toContain('已读取文件，正在思考下一步')

    // 阶段回复切断过程组 → 组标题切换为已结束摘要；回复完整可见
    state.message.timeline!.push({ kind: 'text', text: '设定读完了，接下来写正文。' })
    await nextTick()
    expect(el.querySelector('.process-group-header')?.textContent).toContain('已读取文件')
    expect(el.querySelector('.message-content.reply')?.textContent).toBe('设定读完了，接下来写正文。')

    // 整轮完成：顶部出现「已完成，用时」，过程组 DOM 保留但 hidden，回复保持可见
    state.message.content = '设定读完了，接下来写正文。'
    state.message.durationMs = 5000
    state.message.streamState = 'done'
    state.isStreaming = false
    await nextTick()
    const turn = el.querySelector<HTMLButtonElement>('.turn-process')!
    expect(turn.textContent).toContain('已完成，用时 5秒')
    expect(turn.getAttribute('aria-expanded')).toBe('false')
    expect(turn.disabled).toBe(false)
    expect(el.querySelector<HTMLElement>('.process-group')?.hasAttribute('hidden')).toBe(true)
    expect(el.querySelector('.message-content.reply')?.textContent).toBe('设定读完了，接下来写正文。')

    // 展开整轮：组头可见但组正文仍收起；展开组后看到思考行与工具行
    turn.click()
    await nextTick()
    expect(turn.getAttribute('aria-expanded')).toBe('true')
    expect(el.querySelector<HTMLElement>('.process-group')?.hasAttribute('hidden')).toBe(false)
    expect(el.querySelector('.process-group-body')?.hasAttribute('hidden')).toBe(true)
    const groupHeader = el.querySelector<HTMLButtonElement>('.process-group-header')!
    groupHeader.click()
    await nextTick()
    expect(groupHeader.getAttribute('aria-expanded')).toBe('true')
    expect(el.querySelector('.process-group-body')?.hasAttribute('hidden')).toBe(false)
    const think = el.querySelector('.reasoning-row')!
    expect(think.querySelector('.disclosure-title')?.textContent).toBe('思考')
    expect(think.querySelector('.disclosure-summary')?.textContent).toBe('先读设定')
    // 思考行展开为紧凑 Markdown 正文
    think.querySelector<HTMLButtonElement>('.disclosure-row')!.click()
    await nextTick()
    expect(el.querySelector('.think-body')?.textContent).toContain('再读角色表')
    expect(el.querySelector('.tool-row')).not.toBeNull()
  })

  it('失败/中止整轮保持过程展开且控件禁用', async () => {
    const failed = assistantMessage({
      streamState: 'error',
      failureReason: '网络错误',
      timeline: [{ kind: 'tool', tool: { id: 'c1', tool: 'read', phase: 'end', loading: false, success: false } }],
    })
    const { el } = mountMessage(failed, false)
    const turn = el.querySelector<HTMLButtonElement>('.turn-process')!
    expect(turn.textContent).toContain('处理失败')
    expect(turn.disabled).toBe(true)
    expect(el.querySelector<HTMLElement>('.process-group')?.hasAttribute('hidden')).toBe(false)

    app?.unmount()
    root?.remove()
    const aborted = assistantMessage({
      streamState: 'done',
      aborted: true,
      timeline: [{ kind: 'tool', tool: { id: 'c2', tool: 'write', phase: 'start', loading: true } }],
    })
    const mounted = mountMessage(aborted, false)
    const abortedTurn = mounted.el.querySelector<HTMLButtonElement>('.turn-process')!
    expect(abortedTurn.textContent).toContain('已停止')
    expect(abortedTurn.disabled).toBe(true)
    expect(mounted.el.querySelector<HTMLElement>('.process-group')?.hasAttribute('hidden')).toBe(false)
  })

  it('纯回复整轮：仅显示禁用的「已完成」控件，回复正文正常渲染', () => {
    const message = assistantMessage({
      streamState: 'done',
      content: '**答案**',
      timeline: [{ kind: 'text', text: '**答案**' }],
    })
    const { el } = mountMessage(message, false)
    const turn = el.querySelector<HTMLButtonElement>('.turn-process')!
    expect(turn.textContent).toContain('已完成')
    expect(turn.disabled).toBe(true)
    expect(el.querySelector('.message-content.reply')?.innerHTML).toContain('<strong>答案</strong>')
  })
})
