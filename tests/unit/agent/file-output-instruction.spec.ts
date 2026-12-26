// 文件产出规则的注入门控（main/agent/file-output-instruction）单元契约。
//
// 与「未授权工具对代理完全不可见」同一硬契约：工具名出现在系统提示里同样算模型感知，
// 因此 write 未授权即整段不注入；chapter_write 未授权即不追加整篇正文规则。
// 本组只钉门控与常量真源的一致性；实际注入时机（setup 内的 systemPrompt.context）由
// dsh-runtime-extra.spec.ts 钉住。
import { describe, expect, it } from 'vitest'
import {
  chatFileOutputInstruction,
  fileOutputInstructionFor,
  workflowFileOutputInstruction,
} from '../../../src/main/agent/file-output-instruction.js'
import { C } from '../../../src/shared/app-config.js'

describe('fileOutputInstructionFor 工具面门控', () => {
  it('write 未授权即整段不注入（连工具名都不得出现）', () => {
    expect(fileOutputInstructionFor(undefined, [])).toBe('')
    expect(fileOutputInstructionFor('workflow', ['read', 'chapter_write'])).toBe('')
  })

  it('write 已授权：聊天场景注入 chat 文案，工作流场景注入 workflow 文案', () => {
    expect(fileOutputInstructionFor(undefined, ['write'])).toBe(chatFileOutputInstruction())
    expect(fileOutputInstructionFor('chat', ['write'])).toBe(chatFileOutputInstruction())
    expect(fileOutputInstructionFor('workflow', ['write'])).toBe(workflowFileOutputInstruction())
  })

  it('chapter_write 一并授权才追加整篇正文规则（且接在场景文案之后）', () => {
    const without = fileOutputInstructionFor('workflow', ['write'])
    expect(without).not.toContain(C().fileOutputInstructions.bodyWhole)
    const withBody = fileOutputInstructionFor('workflow', ['write', 'chapter_write'])
    expect(withBody).toContain(C().fileOutputInstructions.bodyWhole)
    expect(withBody.startsWith(C().fileOutputInstructions.workflow)).toBe(true)
  })

  it('rewriteMode 下不注入通用文件产出规则（改写指令独占 write 片段契约，避免完整内容/事务冲突）', () => {
    const rewrite = fileOutputInstructionFor('chat', ['write', 'read', 'chapter_write', 'script'], { rewriteMode: true })
    expect(rewrite).toBe('')
    // 非改写会话恢复原口径
    const standard = fileOutputInstructionFor('chat', ['write', 'chapter_write', 'script'], { rewriteMode: false })
    expect(standard).toContain(C().fileOutputInstructions.chat)
    expect(standard).toContain(C().fileOutputInstructions.bodyWhole)
    expect(standard).toContain(C().fileOutputInstructions.scriptWhole)
  })

  it('工厂函数与常量真源逐字一致（chat/workflow 两段）', () => {
    expect(chatFileOutputInstruction()).toBe(C().fileOutputInstructions.chat)
    expect(workflowFileOutputInstruction()).toBe(C().fileOutputInstructions.workflow)
  })

  it('readBeforeWrite 开关与 read 授权同时成立才追加「覆写既有文件前先读」规则', () => {
    // 写入基线取模型最近一次观察到的内容：提示词必须与这道闸门同口径
    // ① 开关未开（无观察台账的车道：工作流/委派）→ 不注入
    expect(fileOutputInstructionFor('chat', ['write', 'read'])).not.toContain(C().fileOutputInstructions.readBeforeWrite)
    // ② 开关开但 read 未授权 → 其工具名不得出现
    expect(fileOutputInstructionFor('chat', ['write'], { readBeforeWrite: true })).not.toContain(C().fileOutputInstructions.readBeforeWrite)
    expect(fileOutputInstructionFor('chat', ['write'], { readBeforeWrite: true })).not.toContain('read')
    // ③ 开关开且 read 已授权 → 追加，且接在场景文案之后
    const withRead = fileOutputInstructionFor('chat', ['write', 'read'], { readBeforeWrite: true })
    expect(withRead).toContain(C().fileOutputInstructions.readBeforeWrite)
    expect(withRead.startsWith(C().fileOutputInstructions.chat)).toBe(true)
  })

  it('「覆写既有文件前先读」规则本身承载核心语义：先读、读后被改动要重读', () => {
    const text = C().fileOutputInstructions.readBeforeWrite
    expect(text).toContain('先用 read 读取该文件再写')
    expect(text).toContain('本轮没读过的既有文件会被拦下')
    expect(text).toContain('新建文件不需要先读')
  })

  it('场景文案承载核心语义：write 优先、外部文件只读、写后简述', () => {
    for (const text of [chatFileOutputInstruction(), workflowFileOutputInstruction()]) {
      expect(text).toContain('必须调用 write 工具把完整最终内容写入目标文件')
      expect(text).toContain('不得只把内容发送到对话消息中')
      expect(text).toContain('外部文件（包括上下文中的外部参考资料）只读、不得写入')
      expect(text).toContain('write 成功后只简要说明写入结果')
    }
  })

  it('场景差异句各自在场不串台：对话侧先确认路径，工作流侧无人值守按唯一可推断路径', () => {
    expect(chatFileOutputInstruction()).toContain('先向用户确认路径')
    expect(chatFileOutputInstruction()).toContain('不要猜测或覆盖文件')
    expect(workflowFileOutputInstruction()).not.toContain('先向用户确认路径')
    expect(workflowFileOutputInstruction()).toContain('若指令未给出路径但可从上下文唯一确定')
    expect(workflowFileOutputInstruction()).toContain('选择最合理的路径并在回复中简要说明')
  })
})
