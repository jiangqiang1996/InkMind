/**
 * 会话卡片渲染模型单测
 *
 * 对齐 DeepSeek Harness ui-chat（ReasoningRow / 过程分组）的纯派生逻辑：
 * - Think 行摘要：settled 取首行、running 取最近已完成段落首行（ReasoningRow.firstLine / latestCompletedParagraphFirstLine）
 * - 工具行模型：state 推导（running/ok/error）、summary 参数优先键、errorSummary 取输出首行（toolRowModel）
 * - 子代理卡片模型：状态标签、输出截断、工具计数（subAgentRowModel）
 */
import { describe, expect, it } from 'vitest'
import {
  firstLine,
  latestCompletedParagraphFirstLine,
  reasoningDisplayText,
  thinkSummary,
  formatRunDuration,
  toolRowModel,
  subAgentRowModel,
  formatElapsed,
  turnStatusClockAfterMs,
} from '@renderer/utils/chat-cards'

describe('firstLine（Harness ReasoningRow firstLine）', () => {
  it('firstLine 取首行；无换行时取全文；前导空行被跳过', () => {
    expect(firstLine('第一行\n第二行\n第三行')).toBe('第一行')
    expect(firstLine('单行文本')).toBe('单行文本')
    expect(firstLine('')).toBe('')
    // 网关内联 think 块以换行开头（标签后立即换行）
    expect(firstLine('\n思考首行\n思考第二行')).toBe('思考首行')
  })
})

describe('thinkSummary（Harness ReasoningRow 语义）', () => {
  it('running 预览首行已换行的最近段落首行；未换行的单行无预览；settled 回首行', () => {
    const text = '步骤一：分析\n步骤二：检索\n步骤三：撰写'
    // 首行已以换行结束：运行中即可预览首行
    expect(thinkSummary(text, true)).toBe('步骤一：分析')
    expect(thinkSummary(text, false)).toBe('步骤一：分析')
    // 尚未换行的单行不生成预览
    expect(thinkSummary('未完成的单行', true)).toBe('')
    expect(thinkSummary('未完成的单行', false)).toBe('未完成的单行')
    // 多段落：取最近一个首行已换行结束的段落
    const paragraphs = '第一段首行\n第一段续行\n\n第二段首行\n第二段续行\n\n进行中的单行'
    expect(thinkSummary(paragraphs, true)).toBe('第二段首行')
    expect(thinkSummary(paragraphs, false)).toBe('第一段首行')
  })

  it('latestCompletedParagraphFirstLine 对齐 Harness 段落扫描', () => {
    expect(latestCompletedParagraphFirstLine('未完成')).toBe('')
    expect(latestCompletedParagraphFirstLine('第一行\n正文')).toBe('第一行')
    expect(latestCompletedParagraphFirstLine('首段\n\n\n次段首行\n次段续行\n\n尾行')).toBe('次段首行')
    expect(latestCompletedParagraphFirstLine('段落一\r\n续行\r\n\r\n段落二\r\n续')).toBe('段落二')
  })
})

describe('reasoningDisplayText（Harness reasoning-text.ts）', () => {
  it('普通推理原样返回；剥离 <signature> 包装；未闭合/仅前缀显示为空', () => {
    expect(reasoningDisplayText('直接思考')).toBe('直接思考')
    expect(reasoningDisplayText('<')).toBe('')
    expect(reasoningDisplayText('<x')).toBe('<x')
    expect(reasoningDisplayText('<sig')).toBe('')
    expect(reasoningDisplayText('<signature>abc')).toBe('')
    expect(reasoningDisplayText('<signature>abc</signature>\n\n真实思考')).toBe('真实思考')
    expect(reasoningDisplayText('<signature>abc</signature>\r\n真实思考')).toBe('真实思考')
    expect(reasoningDisplayText('<signature>abc</signature>真实思考')).toBe('真实思考')
  })
})

describe('formatRunDuration（Harness formatRunDuration）', () => {
  it('整秒、分、小时拼接且无空格', () => {
    expect(formatRunDuration(-500)).toBe('0秒')
    expect(formatRunDuration(999)).toBe('0秒')
    expect(formatRunDuration(5_000)).toBe('5秒')
    expect(formatRunDuration(65_000)).toBe('1分5秒')
    expect(formatRunDuration(3_665_000)).toBe('1小时1分5秒')
    expect(formatRunDuration(3_600_000)).toBe('1小时0分0秒')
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

describe('formatElapsed / turnStatusClockAfterMs（子会话视图计时沿用）', () => {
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
