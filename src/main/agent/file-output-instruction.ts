// 文件产出规则提示词（会话系统提示的唯一生成点）。
// 文案取值真源 defaults/constants.json fileOutputInstructions（chat/workflow/bodyWhole 三段）；
// main 侧禁止模块顶层调用 C()，消费方经本文件的惰性函数在使用点读取。
//
// 注入纪律（与「未授权工具对代理完全不可见」同一契约）：本模块产出的文本不得提及其未授权的
// 工具——write 未授权即整段不注入；chapter_write 未授权即整篇正文规则不注入。调用方必须在
// 工具面裁决完成后才能生成文本（dsh-runtime 在 allowedTools 解析后统一注入，调用方不再自行拼装）。

import { C } from '../../shared/app-config.js'

/** 右侧对话文件产出指令：有交互用户，路径不明确时先向用户确认而非猜测。 */
export function chatFileOutputInstruction(): string {
  return C().fileOutputInstructions.chat
}

/** 工作流阶段文件产出指令：无交互用户，路径不明确时取唯一可推断路径而非回问。 */
export function workflowFileOutputInstruction(): string {
  return C().fileOutputInstructions.workflow
}

/**
 * 按会话实际工具面生成文件产出规则（空串 = 不注入）。
 * 规则：write 未授权时连「write 工具」这个名词都不得出现；chapter_write 已授权时追加
 * 整篇正文写入规则（工作流 / 右侧对话 / 浮窗三个宿主共用本出口，保证同一套写法口径）；
 * readBeforeWrite 为真且 read 已授权时追加「覆写既有文件前先读」规则——写入基线取模型
 * 最近一次观察到的内容，未读过的既有文件会被拦下（官方 FS_NOT_OBSERVED 同口径），
 * 提示词必须与这道闸门同口径；调用方只在闸门真实存在的车道（对话直写车道的观察台账）
 * 传该开关，工作流/委派车道无此闸门，注入即与事实相悖。
 * rewriteMode 为真（选区改写/文章重写会话）：改写指令（sessionPersona）已明确要求 write 一次、
 * content 只写替换片段并由宿主拼接；通用 chat 规则里的「write 完整最终内容」「不要用 write
 * 写正文/剧本」都与之冲突，注入会让推理模型在工具与输出范围之间长时间空转，故本出口不注入，
 * 由改写指令独占契约。
 */
export function fileOutputInstructionFor(
  feature: string | undefined,
  allowedTools: readonly string[],
  options: { readBeforeWrite?: boolean; rewriteMode?: boolean } = {},
): string {
  const allowed = new Set(allowedTools)
  if (!allowed.has('write')) return ''
  if (options.rewriteMode === true) return ''
  const parts: string[] = [feature === 'workflow' ? workflowFileOutputInstruction() : chatFileOutputInstruction()]
  if (options.readBeforeWrite === true && allowed.has('read')) parts.push(C().fileOutputInstructions.readBeforeWrite)
  if (allowed.has('chapter_write')) parts.push(C().fileOutputInstructions.bodyWhole)
  if (allowed.has('script')) parts.push(C().fileOutputInstructions.scriptWhole)
  return parts.join('\n')
}
