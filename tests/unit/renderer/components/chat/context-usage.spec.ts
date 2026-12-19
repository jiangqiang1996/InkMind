// @vitest-environment jsdom
/**
 * ContextUsage 组件渲染契约单测（读数格式化 / 明细行 / aria 语义读数）。
 *
 * 任务用量的读数格式化（千分位、占比舍入、progressbar valuetext）原先由 model-chat-ui e2e
 * 的合成注入承载；chat store 的用量归属守卫（只收当前任务 taskId，迟到事件丢弃）收紧后，
 * 格式契约在组件层钉住——e2e 只钉守卫裁决（异任务事件被丢弃、用量条回落预览），
 * 任务期真链路（主进程装配 → SSE usage → 用量条）由 model-preview-usage.spec 承载。
 */
import { describe, it, expect, afterEach } from 'vitest'
import { createApp, h, type App , type VNodeChild } from 'vue'
import ContextUsage from '@renderer/components/chat/ContextUsage.vue'
import type { ContextUsagePayload } from '@shared/types/agent'

let app: App | null = null
let root: HTMLElement

function mount(usage: ContextUsagePayload | null): HTMLElement {
  root = document.createElement('div')
  document.body.appendChild(root)
  app = createApp(ContextUsage, { usage })
  // naive-ui 经 unplugin 按需注入（vitest 无该插件）：渲染函数桩保住插槽内容的真实渲染，
  // 未桩的其余部分（读数/明细/进度条）都是原生元素，不受影响
  app.component('NIcon', { setup: (_props: unknown, { slots }: { slots: { default?: () => VNodeChild } }) => () => h('i', slots.default?.() as never) })
  app.component('NButton', { setup: (_props: unknown, { slots, attrs }: { slots: { default?: () => VNodeChild }; attrs: Record<string, unknown> }) => () => h('button', { ...attrs } as Record<string, never>, slots.default?.() as never) })
  app.mount(root)
  return root
}

const TASK_USAGE: ContextUsagePayload = {
  taskId: 't1',
  provider: 'deepseek',
  model: 'chat',
  contextWindow: 128_000,
  inputTokens: 32_000,
  cacheReadTokens: 8_000,
  outputTokens: 1_000,
}

afterEach(() => {
  app?.unmount()
  root?.remove()
  app = null
})

describe('ContextUsage 读数格式化', () => {
  it('任务用量：头行千分位读数与占比（≥10% 取整），明细行输入/缓存/输出', () => {
    const el = mount(TASK_USAGE)
    // used = input + cacheRead = 40,000；31.25% 按 ≥10 舍入为 31%
    expect(el.querySelector('.context-usage-value')?.textContent?.replace(/\s+/g, '')).toContain('40,000/128,000·31%')
    const details = el.querySelector('.context-usage-details')!
    expect(details.textContent).toContain('输入 40,000')
    expect(details.textContent).toContain('缓存 8,000')
    expect(details.textContent).toContain('输出 1,000')
    // 供应商名缺失时回退内部 id
    expect(details.querySelector('.context-usage-model')?.textContent).toBe('deepseek / chat')
  })

  it('aria 语义读数：占比 + 已使用 + 最大窗口（千分位）', () => {
    const el = mount(TASK_USAGE)
    const bar = el.querySelector('.context-usage-track')!
    // valuenow 取原始占比（31.25），可读文本取展示舍入（31%）——两者语义分工
    expect(bar.getAttribute('aria-valuenow')).toBe('31.25')
    expect(bar.getAttribute('aria-valuemax')).toBe('100')
    expect(bar.getAttribute('aria-valuetext')).toBe('31%，已使用 40,000，最大 128,000')
  })

  it('占比 <10% 保留一位小数（3.2% 舍入契约）', () => {
    const el = mount({ ...TASK_USAGE, inputTokens: 2_096, cacheReadTokens: 2_000, outputTokens: undefined })
    // used = 4,096 / 128,000 = 3.2%
    expect(el.querySelector('.context-usage-track')?.getAttribute('aria-valuetext')).toBe('3.2%，已使用 4,096，最大 128,000')
  })

  it('会话前预览（无 token 字段）：读数 0 起步、头部不带占比段，明细行输入 0', () => {
    const el = mount({ taskId: 't2', providerName: '图形测试供应商', model: 'test-model-v2', contextWindow: 200_000 })
    // 头行占比段仅在任务用量（usedTokens 非空）时渲染；预览无 token 字段 → 语义读数走等待态
    expect(el.querySelector('.context-usage-value')?.textContent?.replace(/\s+/g, '')).toBe('0/200,000')
    const details = el.querySelector('.context-usage-details')!
    expect(details.textContent).toContain('输入 0')
    expect(details.querySelector('.context-usage-model')?.textContent).toBe('图形测试供应商 / test-model-v2')
    expect(el.querySelector('.context-usage-track')?.getAttribute('aria-valuetext')).toBe('尚无模型用量数据，占比 0%')
  })

  it('无载荷（未配置模型/加载未完成）：等待态文案与 0% 语义读数', () => {
    const el = mount(null)
    expect(el.querySelector('.context-usage-track')?.getAttribute('aria-valuetext')).toBe('尚无模型用量数据，占比 0%')
    expect(el.querySelector('.context-usage-details')?.textContent).toContain('等待模型用量')
  })

  it('provider 上报 NaN/Infinity：按 0 计不渲染出非法读数', () => {
    const el = mount({ ...TASK_USAGE, inputTokens: Number.NaN, contextWindow: Number.POSITIVE_INFINITY })
    // used = NaN + 8,000 → 非有限 → usedTokens 为 null（等待态读数 0）
    const value = el.querySelector('.context-usage-value')?.textContent?.replace(/\s+/g, '') ?? ''
    expect(value).not.toContain('NaN')
    expect(value).not.toContain('Infinity')
    expect(el.querySelector('.context-usage-track')?.getAttribute('aria-valuetext')).toContain('尚无模型用量数据')
  })
})
