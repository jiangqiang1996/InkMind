/**
 * 会话卡片渲染模型单测
 *
 * 对齐 dsh-web（@deepseek-ai/dsh-client-ui-tool / ui-conversation）的纯派生逻辑：
 * - Think 行摘要：settled 取首行、running 跟随最新非空行（ReasoningRow.firstLine/latestLine）
 * - 工具行模型：state 推导（running/ok/error）、summary 参数优先键、errorSummary 取输出首行（toolRowModel）
 * - 子代理卡片模型：状态标签、输出截断、工具计数（subAgentRowModel）
 */
import { describe, expect, it } from 'vitest'
import {
  firstLine,
  latestLine,
  thinkSummary,
  toolRowModel,
  subAgentRowModel,
  turnStatusLabel,
  formatElapsed,
  turnStatusClockAfterMs,
} from '@renderer/utils/chat-cards'

describe('firstLine / latestLine（dsh-web ReasoningRow 语义）', () => {
  it('firstLine 取首行；无换行时取全文；前导空行被跳过', () => {
    expect(firstLine('第一行\n第二行\n第三行')).toBe('第一行')
    expect(firstLine('单行文本')).toBe('单行文本')
    expect(firstLine('')).toBe('')
    // 网关内联 think 块以换行开头（标签后立即换行）
    expect(firstLine('\n思考首行\n思考第二行')).toBe('思考首行')
  })

  it('latestLine 取最新非空行；尾部空白被裁剪', () => {
    expect(latestLine('第一行\n第二行\n最新行')).toBe('最新行')
    expect(latestLine('单行')).toBe('单行')
    expect(latestLine('第一行\n第二行\n  \n')).toBe('第二行')
  })
})

describe('thinkSummary', () => {
  it('running 跟随最新行，settled 回到首行', () => {
    const text = '步骤一：分析\n步骤二：检索\n步骤三：撰写'
    expect(thinkSummary(text, true)).toBe('步骤三：撰写')
    expect(thinkSummary(text, false)).toBe('步骤一：分析')
  })
})

describe('toolRowModel', () => {
  it('loading → running 态', () => {
    const model = toolRowModel({ tool: 'read', loading: true, paramsSummary: '正文/第一章.txt' })
    expect(model.state).toBe('running')
    expect(model.title).toBe('读取文件')
    expect(model.summary).toBe('正文/第一章.txt')
    expect(model.errorSummary).toBeUndefined()
  })

  it('success=false → error 态，errorSummary 取输出首行', () => {
    const model = toolRowModel({
      tool: 'write',
      loading: false,
      success: false,
      paramsSummary: '正文/第一章.txt',
      resultSummary: 'EAGENT_PERM: 无权限写入该路径\n详情第二行',
    })
    expect(model.state).toBe('error')
    expect(model.errorSummary).toBe('EAGENT_PERM: 无权限写入该路径')
  })

  it('完成 → ok 态，携带输出', () => {
    const model = toolRowModel({
      tool: 'write',
      loading: false,
      success: true,
      paramsSummary: '正文/第一章.txt',
      resultSummary: '已写入（2 处修改）',
    })
    expect(model.state).toBe('ok')
    expect(model.title).toBe('写入文件')
    expect(model.output).toBe('已写入（2 处修改）')
    expect(model.errorSummary).toBeUndefined()
  })

  it('未知工具名回退为原名标题', () => {
    const model = toolRowModel({ tool: 'custom_tool', loading: false })
    expect(model.title).toBe('custom_tool')
  })
})

describe('subAgentRowModel', () => {
  it('running 态标签 + 等待提示', () => {
    const model = subAgentRowModel({ status: 'running', text: '', toolCount: 2 })
    expect(model.state).toBe('running')
    expect(model.stateLabel).toBe('执行中')
    expect(model.outputPreview).toBeUndefined()
    expect(model.toolCount).toBe(2)
    // 提案车道退役后模型不再承载提案计数（子代理卡片只呈现状态/输出/工具数）
    expect(model).not.toHaveProperty('proposalCount')
  })

  it('输出超过 140 字符截断预览', () => {
    const long = '长'.repeat(200)
    const model = subAgentRowModel({ status: 'done', text: long, toolCount: 3 })
    expect(model.outputPreview?.length).toBe(140) // 省略号计入预算：139 正文 + 1 省略号
    expect(model.outputPreview?.endsWith('…')).toBe(true)
    expect(model.toolCount).toBe(3)
  })

  it('error 态标签', () => {
    const model = subAgentRowModel({ status: 'error', text: '失败前的输出', toolCount: 1 })
    expect(model.stateLabel).toBe('失败')
  })
})

describe('turnStatusLabel / formatElapsed（dsh-web TurnStatus 语义）', () => {
  it('深度思考优先于工具，工具优先于通用对话', () => {
    expect(turnStatusLabel(true, false)).toBe('深度思考中')
    expect(turnStatusLabel(true, true)).toBe('深度思考中')
    expect(turnStatusLabel(false, true)).toBe('正在调用工具')
    expect(turnStatusLabel(false, false)).toBe('正在对话')
  })

  it('formatElapsed：负值钳零、整秒显示、≥1 分钟 m:ss', () => {
    expect(formatElapsed(-500)).toBe('0 秒')
    expect(formatElapsed(0)).toBe('0 秒')
    expect(formatElapsed(14_300)).toBe('14 秒')
    expect(formatElapsed(65_000)).toBe('1:05')
    expect(formatElapsed(600_000)).toBe('10:00')
  })

  it('时钟阈值 15s（dsh-web showClock）', () => {
    expect(turnStatusClockAfterMs()).toBe(15_000)
  })
})
